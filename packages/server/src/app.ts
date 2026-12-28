import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_SECONDS, clientKey, type Auth } from "./auth";
import { UserError, type Monitor } from "./monitor";
import { SettingsSchema } from "./settings";

export const COOKIE = "__Host-lunchmonitor";
const MAX_BODY = 64 * 1024;
const MAX_LOGIN_BODY = 4 * 1024; // the only body a stranger can send
const MAX_LOGINS_READING = 30;
const BODY_TIMEOUT_MS = 5_000;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin", // "no-referrer" would drop the Origin header that sign-in checks
  "X-Robots-Tag": "noindex, nofollow",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cache-Control": "no-store",
};

export interface AppOptions {
  /** Exactly where the browser finds the app, such as https://lunch.example.com */
  origin: string;
  publicFolder: string;
  version: string;
  auth: Auth;
  monitor: Monitor;
  /** Behind a proxy that sets X-Forwarded-For itself (Caddy does, and drops what the visitor sent). */
  behindProxy: boolean;
}

export type Handler = (request: Request, address: string) => Promise<Response>;

export function createApp({ origin, publicFolder, version, auth, monitor, behindProxy }: AppOptions): Handler {
  const host = new URL(origin).host;
  const file = (name: string) => readFileSync(join(publicFolder, name), "utf-8");
  const pages = { index: file("index.html"), login: file("login.html"), script: file("app.js"), style: file("style.css") };

  const reply = (body: string, type = "text/plain", status = 200, headers: Record<string, string> = {}) =>
    new Response(body, { status, headers: { ...SECURITY_HEADERS, "Content-Type": `${type}; charset=utf-8`, ...headers } });
  const json = (value: unknown, status = 200) => reply(JSON.stringify(value), "application/json", status);
  const redirect = (to: string, headers: Record<string, string> = {}) => reply("", "text/plain", 303, { Location: to, ...headers });
  const cookie = (value: string, seconds: number) => ({
    "Set-Cookie": `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`,
  });
  const loginPage = (message = "", status = 200, headers: Record<string, string> = {}) =>
    reply(pages.login.replace("<!--message-->", message && `<p class="error" role="alert">${message}</p>`), "text/html", status, headers);

  const sessionToken = (request: Request) =>
    request.headers
      .get("cookie")
      ?.split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);

  let loginsReading = 0;

  async function signIn(request: Request, address: string): Promise<Response> {
    const forwarded = behindProxy ? request.headers.get("x-forwarded-for")?.split(",").pop() : undefined;
    const client = clientKey(forwarded ?? address);
    // Refuse what can be refused before reading anything a stranger sent.
    const hangUp = { Connection: "close" };
    if (auth.blocked(client)) return loginPage("Too many tries. Wait 15 minutes, then try again.", 429, hangUp);
    if (loginsReading >= MAX_LOGINS_READING) return loginPage("The server is busy. Try again in a moment.", 503, hangUp);
    loginsReading++;
    const body = await readBody(request, MAX_LOGIN_BODY).finally(() => loginsReading--);
    if (body === undefined) return reply("Not accepted.", "text/plain", 413, hangUp);
    const result = await auth.signIn(new URLSearchParams(body).get("password") ?? "", client);
    if ("token" in result) return redirect("/", cookie(result.token, SESSION_SECONDS));
    console.log(`sign-in refused (${result.refused}) for ${client}`);
    if (result.refused === "wrong") return loginPage("That password is not right.", 401);
    if (result.refused === "busy") return loginPage("The server is busy. Try again in a moment.", 503);
    return loginPage("Too many tries. Wait 15 minutes, then try again.", 429);
  }

  async function api(request: Request, route: string): Promise<Response> {
    switch (route) {
      case "GET /api/overview":
        return json(await monitor.overview());
      case "GET /api/settings":
        return json({ settings: monitor.settings(), history: monitor.history(), lastCheck: monitor.schedule().lastCheck ?? null, version });
      case "PUT /api/settings": {
        if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return json({ error: "Send JSON." }, 415);
        const body = await readBody(request, MAX_BODY);
        if (body === undefined) return json({ error: "Too large." }, 413);
        let value: unknown;
        try {
          value = JSON.parse(body);
        } catch {
          return json({ error: "That is not valid JSON." }, 400);
        }
        const parsed = SettingsSchema.safeParse(value);
        if (!parsed.success) return json({ error: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
        monitor.saveSettings(parsed.data);
        return json({ ok: true });
      }
      case "POST /api/preview":
        return json(await monitor.check({ preview: true }));
      case "POST /api/check":
        return json(await monitor.check());
      case "POST /api/test":
        await monitor.sendTest();
        return json({ ok: true });
      default:
        return json({ error: "Not found." }, 404);
    }
  }

  return async (request, address) => {
    if (!URL.canParse(request.url)) return reply("Bad request.", "text/plain", 400);
    const { pathname } = new URL(request.url);
    const { method } = request;
    if (method === "GET" && pathname === "/healthz") return reply(`ok ${version}\n`);
    if (request.headers.get("host") !== host) return reply("Not available.", "text/plain", 403);
    // A change must come from this app's own page, never from another website.
    if (method !== "GET" && request.headers.get("origin") !== origin) return reply("Not available.", "text/plain", 403);

    const token = sessionToken(request);
    const signedIn = auth.valid(token);
    if (method === "GET" && pathname === "/style.css") return reply(pages.style, "text/css");
    if (method === "GET" && pathname === "/login") return signedIn ? redirect("/") : loginPage();
    if (method === "POST" && pathname === "/login") return signIn(request, address);

    // Everything below needs the password.
    if (!signedIn) return method === "GET" && pathname === "/" ? redirect("/login") : json({ error: "Sign in first." }, 401);
    if (method === "POST" && pathname === "/logout") {
      auth.signOut(token);
      return redirect("/login", cookie("", 0));
    }
    if (method === "GET" && pathname === "/") return reply(pages.index, "text/html");
    if (method === "GET" && pathname === "/app.js") return reply(pages.script, "text/javascript");
    try {
      return await api(request, `${method} ${pathname}`);
    } catch (error) {
      if (error instanceof UserError) return json({ error: error.message }, 409);
      console.error("request failed:", error instanceof Error ? error.name : "unknown error");
      return json({ error: "Something went wrong on the server." }, 500);
    }
  };
}

/** The body as text, or undefined if it states no length, is over the limit or arrives too slowly. */
async function readBody(request: Request, limit: number): Promise<string | undefined> {
  const length = request.headers.get("content-length");
  if (!length || !/^\d{1,9}$/.test(length) || Number(length) > limit) return undefined;
  let timer: Timer | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, BODY_TIMEOUT_MS, undefined)));
  try {
    const body = await Promise.race([request.arrayBuffer(), late]);
    return body && body.byteLength <= limit ? Buffer.from(body).toString("utf-8") : undefined;
  } catch {
    return undefined; // the visitor hung up
  } finally {
    clearTimeout(timer);
  }
}
