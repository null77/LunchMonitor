import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { LunchMoneyApiError, type Budget } from "@lunchmonitor/core";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COOKIE, createApp, type Handler } from "./app";
import { Auth, clientKey } from "./auth";
import { Monitor, type Outside } from "./monitor";
import { SettingsSchema, defaultSettings } from "./settings";

const ORIGIN = "https://lunch.example.com";
const PASSWORD = "correct horse battery";
const TOKEN = "secret-lunchmoney-token";

let folder: string, auth: Auth, monitor: Monitor, app: Handler;
let sent: string[], accept: boolean, spent: number, fetches: number, failWith: Error | undefined;

const budget = (): Budget => ({
  category_name: "Restaurants", category_id: 7, category_group_name: null, group_id: null, is_group: false, is_income: false,
  exclude_from_budget: false, exclude_from_totals: false, archived: false, order: 0, config: null, recurring: null,
  data: [{ budget_month: "2026-12-01", budget_to_base: 100, budget_amount: 100, budget_currency: null, spending_to_base: spent }],
});
const outside: Outside = {
  budgets: async (_, month) => { fetches++; if (failWith) throw failWith; return month === "2026-12" ? [budget()] : []; },
  push: async (_, push) => { if (accept) sent.push(push.title); return accept; },
};

beforeEach(async () => {
  setSystemTime(new Date("2026-12-28T17:00:00Z")); // noon in New York
  folder = mkdtempSync(join(tmpdir(), "lunchmonitor-"));
  [sent, accept, spent, fetches, failWith] = [[], true, 120, 0, undefined];
  auth = new Auth(folder);
  await auth.setPassword(PASSWORD);
  monitor = new Monitor(folder, outside);
  monitor.setToken(TOKEN);
  monitor.saveSettings({ ...defaultSettings(), ntfy: { enabled: true, topic: "topic-0123456789" } });
  app = createApp({ origin: ORIGIN, publicFolder: join(import.meta.dir, "../public"), version: "abc", auth, monitor, behindProxy: true });
});
afterEach(() => { setSystemTime(); rmSync(folder, { recursive: true }); });

function call(method: string, path: string, options: { body?: string; headers?: Record<string, string>; ip?: string } = {}) {
  const headers = { ...(options.body !== undefined && { "content-length": String(options.body.length) }), host: "lunch.example.com", origin: ORIGIN, "x-forwarded-for": options.ip ?? "203.0.113.5", ...options.headers };
  return app(new Request(`http://internal${path}`, { method, headers, body: options.body }), "172.18.0.2");
}
const signIn = (password: string, ip?: string) => call("POST", "/login", { body: new URLSearchParams({ password }).toString(), ip });
async function session() {
  const cookie = (await signIn(PASSWORD)).headers.get("set-cookie")!;
  return { cookie: cookie.split(";")[0] };
}

describe("sign-in", () => {
  test("nothing but the sign-in page, its style and the health check is open", async () => {
    for (const [method, path] of [["GET", "/app.js"], ["GET", "/api/settings"], ["GET", "/api/overview"], ["PUT", "/api/settings"], ["POST", "/api/check"], ["POST", "/api/preview"], ["POST", "/api/test"], ["POST", "/logout"], ["GET", "/nope"], ["DELETE", "/api/settings"]]) {
      expect([path, (await call(method, path)).status]).toEqual([path, 401]);
    }
    expect((await call("GET", "/")).headers.get("location")).toBe("/login");
    expect((await call("GET", "/login")).status).toBe(200);
    expect(await (await call("GET", "/healthz", { headers: { host: "x" } })).text()).toBe("ok abc\n");
    expect(fetches).toBe(0);
  });

  test("the right password gives a locked-down cookie that works until sign-out", async () => {
    const response = await signIn(PASSWORD);
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toMatch(new RegExp(`^${COOKIE}=[\\w-]{43}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600$`));
    const headers = { cookie: cookie.split(";")[0] };
    expect((await call("GET", "/", { headers })).status).toBe(200);
    await call("POST", "/logout", { headers });
    expect((await call("GET", "/api/settings", { headers })).status).toBe(401);
  });

  test("sessions expire, and a new password ends them", async () => {
    const headers = await session();
    setSystemTime(new Date("2027-01-12T17:00:00Z"));
    expect((await call("GET", "/api/settings", { headers })).status).toBe(401);
    const again = await session();
    await auth.setPassword("another long password");
    expect((await call("GET", "/api/settings", { headers: again })).status).toBe(401);
  });

  test("made-up session tokens are refused", async () => {
    for (const value of ["", "x", "__proto__", "constructor"]) {
      expect((await call("GET", "/api/settings", { headers: { cookie: `${COOKIE}=${value}` } })).status).toBe(401);
    }
  });

  test("five wrong tries block that address, right password included, for 15 minutes", async () => {
    const tries = await Promise.all(Array.from({ length: 5 }, () => signIn("wrong")));
    expect(tries.every((r) => r.status === 401)).toBe(true);
    expect((await signIn(PASSWORD)).status).toBe(429);
    expect((await signIn(PASSWORD, "198.51.100.9")).status).toBe(303);
    // Caddy appends the real address last; a visitor's own header must not help.
    expect((await signIn(PASSWORD, "198.51.100.77, 203.0.113.5")).status).toBe(429);
    setSystemTime(new Date("2026-12-28T17:16:00Z"));
    expect((await signIn(PASSWORD)).status).toBe(303);
  });

  test("a flood of guesses from many addresses is turned away, not queued", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn("wrong", `198.51.100.${i}`)));
    expect(results.filter((r) => r.status === 503).length).toBeGreaterThan(0);
  });

  test("one IPv6 network cannot keep guessing from new addresses", async () => {
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await signIn("wrong", `2001:db8:1:${i.toString(16)}::5`)).status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  test("a stranger's body must be small, state its length and arrive promptly", async () => {
    expect((await signIn("x".repeat(5000))).status).toBe(413);
    expect((await call("POST", "/login", { body: "password=x", headers: { "content-length": "" } })).status).toBe(413);
  });

  test("a damaged session file only means signing in again", async () => {
    const headers = await session();
    writeFileSync(join(folder, "sessions.json"), "{");
    expect((await call("GET", "/api/settings", { headers })).status).toBe(401);
    expect((await call("GET", "/api/settings", { headers: await session() })).status).toBe(200);
  });

  test("with no password set, nobody gets in", async () => {
    rmSync(join(folder, "password.json"));
    expect((await signIn("")).status).toBe(401);
  });

  test("short passwords are refused, and files are private and hold no secrets in the clear", async () => {
    expect(auth.setPassword("short")).rejects.toThrow("12");
    const { cookie } = await session();
    for (const name of readdirSync(folder)) expect([name, statSync(join(folder, name)).mode & 0o777]).toEqual([name, 0o600]);
    expect(readFileSync(join(folder, "sessions.json"), "utf-8")).not.toContain(cookie.split("=")[1]);
    expect(readFileSync(join(folder, "password.json"), "utf-8")).toContain("$argon2id$");
  });

  test("IPv6 visitors are counted per /64", () => {
    expect(clientKey("2001:db8:1:2::5")).toBe(clientKey("2001:0db8:1:2:ffff::9"));
    expect(clientKey("2001:db8:1:3::5")).not.toBe(clientKey("2001:db8:1:2::5"));
    expect(clientKey("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(clientKey("junk")).toBe("unknown");
  });
});

describe("requests", () => {
  test("another site cannot make changes, and other host names are refused", async () => {
    const headers = await session();
    for (const origin of ["https://evil.example", "null", ""]) {
      expect((await call("POST", "/api/check", { headers: { ...headers, origin } })).status).toBe(403);
      expect((await call("POST", "/login", { headers: { origin } })).status).toBe(403);
    }
    expect((await call("GET", "/", { headers: { ...headers, host: "evil.example" } })).status).toBe(403);
    expect(sent).toEqual([]);
  });

  test("every answer carries the security headers", async () => {
    const headers = await session();
    for (const path of ["/", "/login", "/app.js", "/api/settings", "/healthz", "/nope"]) {
      const response = await call("GET", path, { headers });
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("the token is never sent to the browser", async () => {
    const headers = await session();
    for (const path of ["/", "/app.js", "/api/settings", "/api/overview", "/lunchmoney-token", "/../lunchmoney-token", "/%2e%2e/lunchmoney-token"]) {
      expect(await (await call("GET", path, { headers })).text()).not.toContain(TOKEN);
    }
    failWith = new LunchMoneyApiError(401, `bad token ${TOKEN}`);
    monitor = new Monitor(folder, outside);
    const response = await call("POST", "/api/check", { headers });
    expect(response.status).toBe(409);
    expect(await response.text()).toBe('{"error":"Lunch Money refused the token. Set a new one on the server."}');
  });

  test("settings are checked: unknown fields, addresses and bad values are refused", async () => {
    const headers = { ...(await session()), "content-type": "application/json" };
    const put = async (body: string, extra = {}) => (await call("PUT", "/api/settings", { headers: { ...headers, ...extra }, body })).status;
    const good = monitor.settings();
    expect(await put(JSON.stringify(good))).toBe(200);
    for (const bad of [
      { ...good, lunchmoney: { baseUrl: "https://evil.example" } },
      { ...good, ntfy: { ...good.ntfy, server: "http://forgejo:3000" } },
      { ...good, ntfy: { enabled: true, topic: "" } },
      { ...good, ntfy: { enabled: true, topic: "easy-to-guess" } },
      { ...good, ntfy: { enabled: true, topic: "${LUNCHMONEY_TOKEN}" } },
      { ...good, timezone: "Mars/Base" },
      { ...good, currency: "dollars" },
      { ...good, checkIntervalMinutes: 1 },
      { ...good, policies: [] },
      { ...good, margins: { overspending: 25, farOverspending: 10 } },
      { ...good, watched: ["7"] },
    ]) expect(await put(JSON.stringify(bad))).toBe(400);
    expect(await put("{")).toBe(400);
    expect(await put(" ".repeat(70_000))).toBe(413);
    expect(await put(JSON.stringify(good), { "content-type": "text/plain" })).toBe(415);
    expect(monitor.settings()).toEqual(good);
  });
});

const OVER = "🔴 Restaurants is over budget";

describe("checks", () => {
  test("a preview sends and records nothing; a check sends once", async () => {
    expect((await monitor.check({ preview: true })).pending).toEqual([OVER]);
    expect(sent).toEqual([]);
    const [a, b] = await Promise.all([monitor.check(), monitor.check()]);
    expect([a.sent, b.sent]).toEqual([1, 0]);
    expect(monitor.history()[0].text).toBe(OVER);
  });

  test("an alert that did not go out is tried again", async () => {
    accept = false;
    expect(await monitor.check()).toMatchObject({ sent: 0, failed: 1 });
    accept = true;
    expect(await monitor.check()).toMatchObject({ sent: 1, failed: 0 });
  });

  test("the schedule waits for the interval, retries failures and sits out quiet hours", async () => {
    expect(await monitor.tick()).toBe(true);
    expect(await monitor.tick()).toBe(false);
    setSystemTime(new Date("2026-12-28T23:01:00Z"));
    failWith = new Error("offline");
    expect(await monitor.tick()).toBe(true);
    expect(monitor.history()[0]).toMatchObject({ kind: "error", text: "Could not reach Lunch Money." });
    expect(await monitor.tick()).toBe(false);
    failWith = undefined;
    setSystemTime(new Date("2026-12-28T23:17:00Z"));
    expect(await monitor.tick()).toBe(true);
    setSystemTime(new Date("2026-12-29T07:00:00Z")); // 2 AM
    expect(await monitor.tick()).toBe(false);
    setSystemTime(new Date("2026-12-29T13:01:00Z")); // 8:01 AM
    expect(await monitor.tick()).toBe(true);
  });

  test("damaged or future schedule and history files do not stop checks", async () => {
    writeFileSync(join(folder, "schedule.json"), "{");
    writeFileSync(join(folder, "history.json"), "");
    expect(await monitor.tick()).toBe(true);
    expect(sent).toEqual([OVER]);
    writeFileSync(join(folder, "schedule.json"), JSON.stringify({ lastCheck: "2030-01-01T00:00:00Z" }));
    expect(await new Monitor(folder, outside).tick()).toBe(true);
  });

  test("a day without a working check sends one warning a day", async () => {
    failWith = new Error("offline");
    for (let hour = 0; hour < 60; hour++) {
      setSystemTime(new Date(Date.parse("2026-12-28T17:00:00Z") + hour * 3600_000));
      await monitor.tick();
    }
    expect(sent).toEqual(["LunchMonitor needs attention", "LunchMonitor needs attention"]);
  });

  test("the 1st brings a recap of last month, once, even if this month has no budgets yet", async () => {
    setSystemTime(new Date("2027-01-01T13:00:00Z"));
    expect((await monitor.check()).sent).toBe(1);
    expect((await monitor.check()).sent).toBe(0);
    expect(sent).toEqual(["December recap"]);
  });

  test("a failed recap does not hold back this month", async () => {
    setSystemTime(new Date("2026-12-02T17:00:00Z"));
    const flaky = { ...outside, budgets: async (c: never, month: string) => { if (month !== "2026-12") throw new Error("x"); return [budget()]; } };
    expect((await new Monitor(folder, flaky).check()).sent).toBe(1);
    expect(sent).toEqual([OVER]);
  });

  test("settings from the previous version keep their categories, and the file is left for it to read", () => {
    const { watched, margins, ...rest } = defaultSettings();
    const policy = (enabled: boolean, scope: object) => ({ id: "x", name: "x", enabled, scope, thresholds: [], cooldown: {} });
    const load = (...policies: object[]) => {
      const text = JSON.stringify({ ...rest, policies });
      writeFileSync(join(folder, "settings.json"), text);
      const settings = monitor.settings();
      expect(readFileSync(join(folder, "settings.json"), "utf-8")).toBe(text);
      return settings;
    };
    const some = policy(true, { type: "category", categoryIds: [1, 2] });
    expect(load(some, policy(true, { type: "category", categoryIds: [2, 3] }), policy(false, { type: "global" }))).toEqual({ ...rest, watched: [1, 2, 3], margins });
    expect(load(some, policy(true, { type: "global" })).watched).toBeNull();
  });

  test("damaged settings stop the app instead of being replaced", () => {
    writeFileSync(join(folder, "settings.json"), "{");
    expect(() => new Monitor(folder, outside).settings()).toThrow();
    expect(SettingsSchema.safeParse(defaultSettings()).success).toBe(true);
  });
});
