/**
 * Mirror console output to a dev server, for devices without an attached
 * inspector (see devLog() in vite.config.ts):
 *  - dev builds with ?devlog or ?fakestt: to this dev server (/__devlog);
 *  - dev or staging builds with ?devlog=https://<name>.ngrok-free.dev: to a dev
 *    server exposed through ngrok, so a real phone on the staging site can be
 *    debugged live. Only ngrok hosts are accepted.
 */
import { isStagingMode } from "./env/getSpeechTokenUrl";

const params = new URLSearchParams(location.search);
const remote = params.get("devlog") ?? "";
const NGROK = /^https:\/\/[a-z0-9-]+\.(ngrok-free\.dev|ngrok-free\.app|ngrok\.app|ngrok\.io)\/?$/i;

const endpoint =
  NGROK.test(remote) && (import.meta.env.DEV || isStagingMode())
    ? `${remote.replace(/\/$/, "")}/__devlog`
    : import.meta.env.DEV && (params.has("devlog") || params.has("fakestt"))
      ? "/__devlog"
      : null;

if (endpoint) {
  const isRemote = endpoint.startsWith("http");
  const session = Math.random().toString(36).slice(2, 6);
  const queue: string[] = [`=== ${session} ${location.href} ${navigator.userAgent}`];
  // On a bad connection a send can fail: put its lines back and try again
  // (one send at a time, so lines stay in order), keeping the newest 2000.
  let sending = false;
  const send = () => {
    if (sending || !queue.length) return;
    sending = true;
    // keepalive bodies are capped at 64 KB.
    const batch = queue.splice(0, 200);
    void fetch(endpoint, {
      method: "POST",
      body: batch.join("\n"),
      keepalive: true,
      // ngrok shows browsers an interstitial page unless asked not to.
      headers: isRemote ? { "Content-Type": "text/plain", "ngrok-skip-browser-warning": "1" } : undefined,
    })
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
      })
      .catch(() => {
        queue.unshift(...batch);
        if (queue.length > 2000) queue.splice(1, queue.length - 2000);
      })
      .finally(() => {
        sending = false;
      });
  };
  const fmt = (a: unknown) => {
    if (typeof a === "string") return a;
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  };
  for (const level of ["log", "warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      const t = new Date().toISOString().slice(11, 23);
      queue.push(`${session} ${t} ${level === "log" ? "" : level.toUpperCase() + " "}${args.map(fmt).join(" ")}`);
    };
  }
  window.addEventListener("error", (e) => console.error("uncaught", e.message, `${e.filename}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => console.error("unhandled rejection", String(e.reason)));
  document.addEventListener("visibilitychange", () => console.log("[page]", document.visibilityState));
  window.addEventListener("pagehide", () => {
    console.log("[page] pagehide");
    send();
  });
  setInterval(send, 500);
}
