import { NtfyConfigSchema, QuietHoursSchema, type LunchMonitorConfig } from "@lunchmonitor/core";
import { z } from "zod";

const MIN_TOPIC_LENGTH = 16;

function works(make: () => unknown): boolean {
  try {
    make();
    return true;
  } catch {
    return false;
  }
}

/**
 * What the web page may change. Deliberately narrower than the CLI's config file:
 *  - no Lunch Money token or API address, so the page can neither read the token nor send it elsewhere
 *  - no ${ENV_VAR} substitution, which could copy a server secret into an alert
 *  - no server addresses (ntfy, SMTP), so it cannot be used to reach other machines
 */
export const SettingsSchema = z
  .object({
    ntfy: z.object({ enabled: z.boolean(), topic: NtfyConfigSchema.shape.topic.or(z.literal("")) }).strict(),
    /** Category ids to watch, or null for every budget. */
    watched: z.array(z.number().int()).max(500).nullable(),
    margins: z.object({ overspending: z.number().min(0).max(100), farOverspending: z.number().min(0).max(100) }).strict(),
    checkIntervalMinutes: z.number().int().min(15).max(1440),
    timezone: z.string().max(64).refine((tz) => works(() => new Intl.DateTimeFormat("en", { timeZone: tz })), "Unknown timezone"),
    currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter code such as USD"),
    quietHours: QuietHoursSchema.strict().nullable(),
  })
  .strict()
  .refine((s) => !s.ntfy.enabled || s.ntfy.topic !== "", { message: "Enter a topic before turning ntfy on", path: ["ntfy", "topic"] })
  .refine((s) => s.ntfy.topic === "" || s.ntfy.topic.length >= MIN_TOPIC_LENGTH, {
    message: `Use at least ${MIN_TOPIC_LENGTH} characters with a random ending: anyone who guesses it can read your alerts`,
    path: ["ntfy", "topic"],
  })
  .refine((s) => s.margins.farOverspending > s.margins.overspending, { message: "Red must start above yellow", path: ["margins"] });

export type Settings = z.infer<typeof SettingsSchema>;

/**
 * Settings from before spending was compared with the date had a list of
 * alerts with fixed levels. What they watched carries over. The file itself
 * is left alone until the next save, so the previous version can still read it.
 */
export function upgrade(saved: unknown): unknown {
  if (saved === null || typeof saved !== "object" || !("policies" in saved)) return saved;
  const { policies, ...rest } = saved as { policies: { enabled: boolean; scope: { type: string; categoryIds?: number[] } }[] };
  const scopes = policies.filter((p) => p.enabled).map((p) => p.scope);
  const watched = scopes.some((s) => s.type === "global") ? null : [...new Set(scopes.flatMap((s) => s.categoryIds ?? []))];
  return { ...rest, watched, margins: defaultSettings().margins };
}

export function defaultSettings(): Settings {
  return {
    ntfy: { enabled: false, topic: "" },
    watched: null,
    margins: { overspending: 10, farOverspending: 25 },
    checkIntervalMinutes: 360,
    timezone: "America/New_York",
    currency: "USD",
    quietHours: { start: "22:00", end: "08:00" },
  };
}

/** The core's config for these settings. */
export function toConfig(settings: Settings, apiToken: string): LunchMonitorConfig {
  return {
    version: "1.0",
    lunchmoney: { apiToken },
    notifications: { ntfy: { enabled: settings.ntfy.enabled, topic: settings.ntfy.topic } },
    policies: [], // this app has its own alerts: see spending.ts
    settings: {
      checkIntervalMinutes: settings.checkIntervalMinutes,
      timezone: settings.timezone,
      currency: settings.currency,
      quietHours: settings.quietHours ?? undefined,
    },
  };
}
