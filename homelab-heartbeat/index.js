// Dead man's switch for the homelab. Gatus POSTs /ping every minute. Each ping
// pushes an alarm 10 minutes out; if the alarm ever fires, pings have stopped
// (docker1, Gatus or the home internet is down) and an email goes out through
// Zoho SMTP. The next ping after that sends a recovery email.
//
// Routes (all need the x-api-key header):
//   POST /ping   record a ping
//   GET  /status last ping time and state
//   POST /test   send a test email
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";

const STALE_MS = 10 * 60 * 1000;

const denver = (ms) =>
  new Date(ms).toLocaleString("en-US", { timeZone: "America/Denver", dateStyle: "medium", timeStyle: "short" });

export class Watch extends DurableObject {
  async ping() {
    const now = Date.now();
    await this.ctx.storage.put("last", now);
    await this.ctx.storage.setAlarm(now + STALE_MS);
    if (await this.ctx.storage.get("down")) {
      // Mark recovered only once the email has gone, so a failed send is retried on the next ping.
      await sendMail(this.env, "Homelab heartbeat recovered", `Gatus is pinging again as of ${denver(now)}.`);
      await this.ctx.storage.put("down", false);
    }
  }

  async status() {
    const last = await this.ctx.storage.get("last");
    return {
      last_ping: last ? new Date(last).toISOString() : null,
      down: Boolean(await this.ctx.storage.get("down")),
    };
  }

  async alarm() {
    const last = await this.ctx.storage.get("last");
    // A throw here makes Cloudflare retry the alarm, so the email is retried too.
    await sendMail(
      this.env,
      "Homelab heartbeat missed",
      `No ping from Gatus since ${last ? denver(last) : "never"}.\n\n` +
        "docker1, Gatus or the home internet connection may be down.\n" +
        "You will get a recovery email when pings resume."
    );
    await this.ctx.storage.put("down", true);
  }
}

export default {
  async fetch(request, env) {
    // Trimmed, so a stray space or newline pasted into the secret doesn't lock us out.
    const sent = (request.headers.get("x-api-key") || "").trim();
    const expected = (env.API_KEY || "").trim();
    if (!expected || sent !== expected) {
      // Lengths only, never the values: enough to tell a missing secret from a mismatch.
      console.log(`Forbidden: API_KEY ${expected ? `set (${expected.length} chars)` : "missing"}, header ${sent.length} chars; env has: ${Object.keys(env).map((k) => JSON.stringify(k)).join(", ")}`);
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }
    const watch = env.WATCH.get(env.WATCH.idFromName("homelab"));
    const { pathname } = new URL(request.url);

    try {
      if (pathname === "/ping" && request.method === "POST") {
        await watch.ping();
        return Response.json({ ok: true });
      }
      if (pathname === "/status" && request.method === "GET") {
        return Response.json(await watch.status());
      }
      if (pathname === "/test" && request.method === "POST") {
        await sendMail(env, "Homelab heartbeat test", "Test email from the homelab-heartbeat Worker.");
        return Response.json({ ok: true });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      return Response.json({ error: String(err) }, { status: 500 });
    }
  },
};

// Minimal SMTP client: implicit TLS on 465, AUTH LOGIN, one plain-text message.
async function sendMail(env, subject, text) {
  const socket = connect({ hostname: env.SMTP_HOST, port: 465 }, { secureTransport: "on" });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";

  // Read one reply; multi-line replies end with "NNN " (a space after the code).
  const expect = async (...codes) => {
    for (;;) {
      const lines = buffer.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          buffer = lines.slice(i + 1).join("\r\n");
          const code = Number(lines[i].slice(0, 3));
          if (!codes.includes(code)) throw new Error(`SMTP: ${lines[i]}`);
          return;
        }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SMTP: connection closed");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const send = (line) => writer.write(encoder.encode(line + "\r\n"));

  try {
    await expect(220);
    await send("EHLO homelab-heartbeat");
    await expect(250);
    await send("AUTH LOGIN");
    await expect(334);
    await send(btoa(env.SMTP_USER));
    await expect(334);
    await send(btoa(env.SMTP_PASSWORD));
    await expect(235);
    await send(`MAIL FROM:<${env.MAIL_FROM}>`);
    await expect(250);
    await send(`RCPT TO:<${env.MAIL_TO}>`);
    await expect(250, 251);
    await send("DATA");
    await expect(354);
    const body = text.split("\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n");
    await send(
      [
        `From: Homelab heartbeat <${env.MAIL_FROM}>`,
        `To: ${env.MAIL_TO}`,
        `Subject: ${subject}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${crypto.randomUUID()}@homelab-heartbeat>`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        body,
        ".",
      ].join("\r\n")
    );
    await expect(250);
    await send("QUIT");
  } finally {
    await socket.close().catch(() => {});
  }
}
