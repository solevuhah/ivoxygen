import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";

const IRC = {
  host: "irc.libera.chat",
  port: 6697,
  channel: "#629278487",
  nick: "ivoxygen",
  reconnectMs: 15_000,
  rotateMs: 12 * 60_000,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function cleanText(value) {
  return String(value ?? "").replace(/[\r\n\0]/g, " ").trim();
}

function splitUtf8(text, maxBytes = 340) {
  const parts = [];
  let current = "";
  for (const char of text) {
    if (encoder.encode(current + char).length > maxBytes && current) {
      parts.push(current);
      current = "";
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts.length ? parts : [""];
}

function telegramChatIds(env) {
  return [...new Set(
    [env.TELEGRAM_CHAT_ID, env.TELEGRAM_CHAT_ID2]
      .map((id) => String(id ?? "").trim())
      .filter(Boolean),
  )];
}

async function telegramSend(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Не задан TELEGRAM_BOT_TOKEN");
  }
  const chatIds = telegramChatIds(env);
  if (!chatIds.length) {
    throw new Error("Не задан TELEGRAM_CHAT_ID");
  }

  const results = await Promise.all(chatIds.map(async (chatId) => {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: String(text).slice(0, 4000),
          disable_web_page_preview: true,
        }),
      },
    );
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(`Telegram chat ${chatId}: ${result.description || response.status}`);
    }
    return result;
  }));
  return results;
}

async function setupWebhook(request, env) {
  const required = [
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
    "TELEGRAM_WEBHOOK_SECRET",
  ];
  const missing = required.filter((key) => !env[key]);
  if (missing.length) {
    return json({
      ok: false,
      message: "Добавь недостающие настройки в Cloudflare Variables/Secrets.",
      missing,
    }, 500);
  }

  const webhookUrl = new URL("/telegram", request.url).toString();
  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ["message"],
        drop_pending_updates: false,
      }),
    },
  );
  const result = await response.json();
  if (!response.ok || !result.ok) {
    return json({ ok: false, telegram: result }, 502);
  }
  return json({
    ok: true,
    message: "Webhook Telegram настроен. IRC-мост запущен.",
    webhook: webhookUrl,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const id = env.BRIDGE.idFromName("main");
    const bridge = env.BRIDGE.get(id);

    if (url.pathname === "/telegram" && request.method === "POST") {
      const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!env.TELEGRAM_WEBHOOK_SECRET ||
          suppliedSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      const message = update.message;
      const allowedChatIds = telegramChatIds(env);
      if (!message || !allowedChatIds.includes(String(message.chat?.id))) {
        return new Response("OK");
      }
      if (message.from?.is_bot) return new Response("OK");

      // Forward every text message (and media caption) from allowed Telegram groups.
      // Keep /cc compatibility, but it is no longer required.
      const rawText = typeof message.text === "string"
        ? message.text
        : typeof message.caption === "string" ? message.caption : "";
      if (!rawText.trim()) return new Response("OK");

      const ccMatch = rawText.match(/^\/cc(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/i);
      const body = ccMatch ? (ccMatch[1] || "") : rawText;
      if (!body.trim()) return new Response("OK");

      // Prefer the Telegram display name (first/last name), not the @username.
      const sender = cleanText(
        [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") ||
        message.from?.username ||
        "Telegram",
      );
      const outgoing = cleanText(`${sender}: ${body}`);

      try {
        await bridge.start();
        const result = await bridge.sendToIrc(outgoing);
        if (!result.sent) {
          ctx.waitUntil(telegramSend(env, "IRC пока не подключён. Сообщение не отправлено; попробуй ещё раз позже."));
        }
      } catch (error) {
        console.error("Telegram → IRC error:", error);
        ctx.waitUntil(telegramSend(env, "Не удалось отправить сообщение в IRC. Проверьте статус моста в Cloudflare."));
      }
      return new Response("OK");
    }

    if (url.pathname === "/health") {
      const status = await bridge.status();
      return json({ service: "ivoxygen", ...status });
    }

    if (url.pathname === "/" && request.method === "GET") {
      try {
        await bridge.start();
        const webhook = await setupWebhook(request, env);
        const webhookResult = await webhook.json();
        const status = await bridge.status();
        return new Response(`<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ivoxygen IRC ↔ Telegram</title>
<style>
body{font:16px system-ui;max-width:720px;margin:40px auto;padding:0 18px;background:#10151d;color:#e8edf4}
main{background:#1b2430;padding:24px;border-radius:16px}code{color:#9bd1ff}
.ok{color:#8ee0a1}.warn{color:#ffd27d}a{color:#9bd1ff}
</style><main>
<h1>ivoxygen IRC ↔ Telegram</h1>
<p class="${webhookResult.ok ? "ok" : "warn"}">${webhookResult.ok ? "Webhook Telegram настроен." : "Webhook не настроен."}</p>
<p>IRC: <code>irc.libera.chat:6667</code> — <code>#629278487</code></p>
<p>Ник: <code>ivoxygen</code></p>
<p>Команда из Telegram: <code>/cc текст сообщения</code></p>
<p>Проверка состояния: <a href="/health">/health</a></p>
<pre>${JSON.stringify({ webhook: webhookResult, irc: status }, null, 2).replaceAll("<","&lt;")}</pre>
<p>Если страница сообщает об ошибке, проверь Secrets и Variables в настройках Worker.</p>
</main></html>`, {
          status: webhookResult.ok ? 200 : 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      } catch (error) {
        console.error("Setup error:", error);
        return json({ ok: false, error: String(error) }, 500);
      }
    }

    return new Response("ivoxygen IRC ↔ Telegram bridge. Open / to initialize.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

export class IrcBridge extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.socket = null;
    this.writer = null;
    this.reader = null;
    this.running = false;
    this.connecting = false;
    this.lastSentAt = 0;
    this.generation = 0;
    this.statusText = "Ожидание запуска";
    this.lastIrcLine = null;
    this.saslState = "idle";
  }

  async status() {
    return {
      irc_server: `${IRC.host}:${IRC.port}`,
      channel: IRC.channel,
      nick: IRC.nick,
      status: this.statusText,
      last_server_message: this.lastIrcLine,
      sasl_authenticated: this.saslState === "success",
      connected: Boolean(this.socket && this.writer),
    };
  }

  async start() {
    if (this.running || this.connecting) return this.status();
    this.running = true;
    await this.openConnection();
    return this.status();
  }

  async openConnection() {
    if (!this.running || this.connecting) return;
    this.connecting = true;
    const generation = ++this.generation;
    this.statusText = "Подключение к IRC…";

    try {
      this.saslState = "waiting-cap";
      const socket = connect(
        { hostname: IRC.host, port: IRC.port },
        { secureTransport: "on", allowHalfOpen: false },
      );
      await socket.opened;
      if (generation !== this.generation || !this.running) {
        await socket.close();
        return;
      }

      this.socket = socket;
      this.writer = socket.writable.getWriter();
      this.reader = socket.readable.getReader();

      await this.writeRaw("CAP LS 302");
      await this.writeRaw(`NICK ${IRC.nick}`);
      await this.writeRaw(`USER ${IRC.nick} 0 * :Telegram IRC bridge`);
      this.statusText = "TLS подключён, выполняется SASL-аутентификация";
      await this.ctx.storage.setAlarm(Date.now() + IRC.rotateMs);

      this.ctx.waitUntil(this.readLoop(socket, this.reader, generation));
    } catch (error) {
      console.error("IRC connect error:", error);
      this.statusText = `Ошибка подключения: ${String(error).slice(0, 180)}`;
      await this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  async writeRaw(line) {
    if (!this.writer) throw new Error("IRC writer is not ready");
    await this.writer.write(encoder.encode(`${line}\r\n`));
  }

  async readLoop(socket, reader, generation) {
    let buffer = "";
    try {
      while (this.running && generation === this.generation) {
        const { value, done } = await reader.read();
        if (done) {
          this.statusText = "IRC закрыл TCP-соединение (EOF); выполняется переподключение";
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          this.lastIrcLine = line.slice(0, 300);
          console.log("IRC server:", this.lastIrcLine);
          await this.handleIrcLine(line);
        }
      }
    } catch (error) {
      console.error("IRC read error:", error);
      this.statusText = `Соединение потеряно: ${String(error).slice(0, 140)}`;
    } finally {
      if (generation === this.generation) {
        this.socket = null;
        this.writer = null;
        this.reader = null;
        if (this.running && !this.statusText.startsWith("IRC закрыл TCP-соединение") &&
            !this.statusText.startsWith("Соединение потеряно:") &&
            !this.statusText.startsWith("SASL-аутентификация")) {
          this.statusText = "IRC-соединение закрыто; выполняется переподключение";
        }
        try { await socket.close(); } catch {}
        if (this.running) await this.scheduleReconnect();
      }
    }
  }

  async handleIrcLine(line) {
    if (line.startsWith("PING ")) {
      await this.writeRaw(`PONG ${line.slice(5)}`);
      return;
    }

    const cap = line.match(/\sCAP\s+\S+\s+(LS|ACK|NAK)\s+(?:\*\s+)?:(.*)$/i);
    if (cap) {
      const command = cap[1].toUpperCase();
      const capabilities = cap[2].trim().split(/\s+/).map((item) => item.split("=")[0].toLowerCase());
      if (command === "LS") {
        if (!capabilities.includes("sasl")) {
          this.saslState = "failed";
          this.statusText = "SASL-аутентификация невозможна: сервер не предложил SASL";
          return;
        }
        await this.writeRaw("CAP REQ :sasl");
        return;
      }
      if (command === "ACK" && capabilities.includes("sasl")) {
        if (!this.env.IRC_SASL_PASSWORD) {
          this.saslState = "failed";
          this.statusText = "SASL-аутентификация: добавь секрет IRC_SASL_PASSWORD в Cloudflare";
          return;
        }
        this.saslState = "waiting-challenge";
        await this.writeRaw("AUTHENTICATE PLAIN");
        return;
      }
      if (command === "NAK") {
        this.saslState = "failed";
        this.statusText = "SASL-аутентификация: сервер отклонил запрос SASL";
        return;
      }
    }

    if (/^(?::\S+\s+)?AUTHENTICATE\s+\+$/i.test(line)) {
      console.log("SASL: challenge received; state:", this.saslState);
      if (this.saslState !== "waiting-challenge") {
        console.log("SASL: challenge ignored because state is not waiting-challenge");
        return;
      }
      const account = cleanText(this.env.IRC_SASL_ACCOUNT || IRC.nick);
      const password = String(this.env.IRC_SASL_PASSWORD || "");
      if (!password) {
        this.saslState = "failed";
        this.statusText = "SASL-аутентификация: отсутствует IRC_SASL_PASSWORD";
        console.error("SASL: password secret is missing");
        return;
      }
      const bytes = encoder.encode(`${account}\0${account}\0${password}`);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const encoded = btoa(binary);
      console.log("SASL: sending PLAIN response; encoded length:", encoded.length);
      try {
        for (let offset = 0; offset < encoded.length; offset += 400) {
          await this.writeRaw(`AUTHENTICATE ${encoded.slice(offset, offset + 400)}`);
        }
        if (encoded.length > 0 && encoded.length % 400 === 0) {
          await this.writeRaw("AUTHENTICATE +");
        }
        this.saslState = "authenticating";
        console.log("SASL: PLAIN response written to IRC socket");
      } catch (error) {
        this.saslState = "failed";
        this.statusText = "SASL: не удалось отправить ответ в IRC";
        console.error("SASL: failed to write PLAIN response:", String(error));
        throw error;
      }
      return;
    }

    const saslSuccess = line.match(/^:\S+\s+903\s/);
    if (saslSuccess) {
      this.saslState = "success";
      this.statusText = "SASL-аутентификация успешна";
      await this.writeRaw("CAP END");
      return;
    }

    const saslFailure = line.match(/^:\S+\s+(904|905|906|907)\s/);
    if (saslFailure) {
      this.saslState = "failed";
      this.statusText = `SASL-аутентификация не прошла (код ${saslFailure[1]}). Проверь имя аккаунта и секрет IRC_SASL_PASSWORD.`;
      return;
    }

    const welcome = line.match(/^:\S+\s+001\s+/);
    if (welcome) {
      if (this.saslState !== "success") {
        this.statusText = "IRC welcome получен, но SASL не подтверждён; вход в канал отменён";
        return;
      }
      this.statusText = "Подключено к IRC (TLS + SASL)";
      await this.writeRaw(`JOIN ${IRC.channel}`);
      return;
    }

    if (/^\S+\s+433\s/.test(line) || /^:\S+\s+433\s/.test(line)) {
      await this.writeRaw(`NICK ${IRC.nick}_`);
      return;
    }

    const parsed = line.match(/^:([^! ]+)(?:![^ ]*)?\s+PRIVMSG\s+(\S+)\s+:(.*)$/);
    if (!parsed) return;

    const nick = parsed[1];
    const target = parsed[2];
    const text = cleanText(parsed[3]);
    if (target.toLowerCase() !== IRC.channel.toLowerCase()) return;
    if (nick.toLowerCase() === IRC.nick.toLowerCase() || !text) return;

    console.log("IRC channel message received; forwarding to Telegram", { nick, target });
    try {
      await telegramSend(this.env, `[IRC] ${nick}: ${text}`);
      console.log("IRC → Telegram: message forwarded successfully");
    } catch (error) {
      console.error("IRC → Telegram error:", String(error));
    }
  }

  async sendToIrc(text) {
    const safe = cleanText(text);
    const task = (this.sendQueue || Promise.resolve()).catch(() => {}).then(async () => {
      if (!this.writer || !this.socket) return { sent: false };
      const waitMs = Math.max(0, 700 - (Date.now() - this.lastSentAt));
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (!this.writer || !this.socket) return { sent: false };
      for (const part of splitUtf8(safe, 330)) {
        await this.writeRaw(`PRIVMSG ${IRC.channel} :${part}`);
      }
      this.lastSentAt = Date.now();
      return { sent: true };
    });
    this.sendQueue = task;
    return task;
  }

  async scheduleReconnect() {
    if (!this.running) return;
    try {
      await this.ctx.storage.setAlarm(Date.now() + IRC.reconnectMs);
    } catch (error) {
      console.error("Could not schedule IRC reconnect:", error);
    }
  }

  async alarm() {
    // An alarm may wake a newly-instantiated Durable Object. In-memory flags
    // are not durable, so this always-active bridge must resume on every alarm.
    this.running = true;
    const oldSocket = this.socket;
    this.generation++;
    this.socket = null;
    this.writer = null;
    this.reader = null;
    if (oldSocket) {
      try { await oldSocket.close(); } catch {}
    }
    this.connecting = false;
    await this.openConnection();
  }
}
