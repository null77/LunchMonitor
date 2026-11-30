import { describe, test, expect, afterEach } from "bun:test";
import { NtfySender } from "./ntfy";
import { NotificationDispatcher } from "./index";
import { formatNtfyNotification } from "./templates";
import { NtfyConfigSchema } from "../config/schema";
import type { LunchMonitorConfig } from "../config/schema";
import type { AlertNotification } from "../alerts/types";

const alert = (overrides: Partial<AlertNotification> = {}): AlertNotification => ({
  policyId: "p1",
  policyName: "Global",
  categoryId: 7,
  categoryName: "Restaurants",
  budgetAmount: 400,
  spentAmount: 340,
  percentUsed: 85,
  remaining: 60,
  highestThreshold: 80,
  message: "Restaurants is at 85% of budget",
  channels: ["ntfy"],
  ...overrides,
});

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(response: () => Response): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return response();
  }) as typeof fetch;
  return calls;
}

describe("formatNtfyNotification", () => {
  test("warning: default priority, warning tag, amount left", () => {
    const n = formatNtfyNotification(alert());
    expect(n.title).toBe("Budget warning: Restaurants");
    expect(n.message).toBe("Restaurants is at 85% of budget\n$340.00 of $400.00 (85%), $60.00 left");
    expect(n.priority).toBe(3);
    expect(n.tags).toEqual(["warning"]);
  });

  test("exceeded: high priority, amount over", () => {
    const n = formatNtfyNotification(
      alert({ spentAmount: 450, percentUsed: 112.5, remaining: -50, message: "Over budget" })
    );
    expect(n.title).toBe("Budget exceeded: Restaurants");
    expect(n.message).toBe("Over budget\n$450.00 of $400.00 (113%), $50.00 over");
    expect(n.priority).toBe(4);
    expect(n.tags).toEqual(["rotating_light"]);
  });
});

describe("NtfySender", () => {
  test("publishes JSON to the default server", async () => {
    const calls = mockFetch(() => Response.json({ id: "abc123" }));
    const sender = new NtfySender({ enabled: true, topic: "budget-alerts-xyz" });

    const [result] = await sender.send(alert());

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://ntfy.sh");
    expect(calls[0].headers.get("content-type")).toBe("application/json");
    expect(calls[0].headers.has("authorization")).toBe(false);
    expect(calls[0].body).toMatchObject({
      topic: "budget-alerts-xyz",
      title: "Budget warning: Restaurants",
      priority: 3,
      tags: ["warning"],
    });
    expect(result).toEqual({
      success: true,
      channel: "ntfy",
      recipient: "https://ntfy.sh/bud…",
      messageId: "abc123",
    });
  });

  test("uses a custom server and bearer token", async () => {
    const calls = mockFetch(() => Response.json({ id: "x" }));
    const sender = new NtfySender({
      enabled: true,
      server: "https://ntfy.example.com/",
      topic: "alerts",
      token: "tk_test",
    });

    await sender.send(alert());

    expect(calls[0].url).toBe("https://ntfy.example.com");
    expect(calls[0].headers.get("authorization")).toBe("Bearer tk_test");
  });

  test("reports HTTP errors without throwing", async () => {
    mockFetch(() => new Response('{"error":"unauthorized"}', { status: 401 }));
    const sender = new NtfySender({ enabled: true, topic: "alerts" });

    const [result] = await sender.send(alert());

    expect(result.success).toBe(false);
    expect(result.error).toBe('ntfy returned 401: {"error":"unauthorized"}');
  });

  test("reports network errors without throwing", async () => {
    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const sender = new NtfySender({ enabled: true, topic: "alerts" });

    const [result] = await sender.send(alert());

    expect(result).toMatchObject({ success: false, channel: "ntfy", error: "connect ECONNREFUSED" });
  });

  test("sendAll sends one push per alert", async () => {
    const calls = mockFetch(() => Response.json({ id: "x" }));
    const sender = new NtfySender({ enabled: true, topic: "alerts" });

    const results = await sender.sendAll([alert(), alert({ categoryName: "Groceries" })]);

    expect(results).toHaveLength(2);
    expect(calls.map((c) => c.body.title)).toEqual([
      "Budget warning: Restaurants",
      "Budget warning: Groceries",
    ]);
  });
});

describe("NotificationDispatcher with ntfy", () => {
  const config = (ntfyEnabled: boolean): LunchMonitorConfig => ({
    version: "1.0",
    lunchmoney: { apiToken: "test" },
    notifications: { ntfy: { enabled: ntfyEnabled, topic: "alerts" } },
    policies: [],
    settings: { checkIntervalMinutes: 360, timezone: "UTC" },
  });

  test("routes only ntfy-channel alerts to ntfy", async () => {
    const calls = mockFetch(() => Response.json({ id: "x" }));
    const dispatcher = new NotificationDispatcher(config(true));

    const result = await dispatcher.sendAll([
      alert(),
      alert({ categoryName: "Groceries", channels: ["email"] }),
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].body.title).toBe("Budget warning: Restaurants");
    expect(result).toMatchObject({ sent: 1, failed: 0 });
  });

  test("sends nothing when ntfy is disabled", async () => {
    const calls = mockFetch(() => Response.json({ id: "x" }));
    const dispatcher = new NotificationDispatcher(config(false));

    const result = await dispatcher.sendAll([alert()]);

    expect(calls).toHaveLength(0);
    expect(result.sent).toBe(0);
  });
});

describe("NtfyConfigSchema", () => {
  test("accepts a minimal config", () => {
    expect(NtfyConfigSchema.safeParse({ enabled: true, topic: "abc_DEF-123" }).success).toBe(true);
  });

  test("rejects topics ntfy would not accept", () => {
    for (const topic of ["", "has space", "slash/topic", "x".repeat(65)]) {
      expect(NtfyConfigSchema.safeParse({ enabled: true, topic }).success).toBe(false);
    }
  });

  test("rejects a server that is not a URL", () => {
    expect(NtfyConfigSchema.safeParse({ enabled: true, topic: "a", server: "ntfy.sh" }).success).toBe(false);
  });
});
