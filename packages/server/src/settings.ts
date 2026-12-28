import { AlertPolicySchema, NtfyConfigSchema, QuietHoursSchema, ThresholdConfigSchema, type LunchMonitorConfig } from "@lunchmonitor/core";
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
    policies: z
      .array(
        z
          .object({
            id: AlertPolicySchema.shape.id,
            name: z.string().trim().min(1).max(80),
            enabled: z.boolean(),
            scope: z.object({ type: z.enum(["global", "category"]), categoryIds: z.array(z.number().int()).max(500).optional() }).strict(),
            thresholds: z
              .array(ThresholdConfigSchema.extend({ value: z.number().positive().max(10_000_000), message: z.string().max(200).optional() }).strict())
              .min(1)
              .max(10),
            cooldown: z.object({ type: z.enum(["once_per_threshold", "once_per_day", "every_check"]) }).strict(),
          })
          .strict()
      )
      .max(50),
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
  .refine((s) => new Set(s.policies.map((p) => p.id)).size === s.policies.length, { message: "Two alerts share an id", path: ["policies"] });

export type Settings = z.infer<typeof SettingsSchema>;

export function defaultSettings(): Settings {
  return {
    ntfy: { enabled: false, topic: "" },
    policies: [
      {
        id: crypto.randomUUID(),
        name: "Budget alerts",
        enabled: true,
        scope: { type: "global" },
        thresholds: [
          { type: "percentage", operator: "gte", value: 80 },
          { type: "percentage", operator: "gte", value: 100 },
        ],
        cooldown: { type: "once_per_threshold" },
      },
    ],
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
    policies: settings.policies.map((p) => ({ ...p, channels: ["ntfy"] })),
    settings: {
      checkIntervalMinutes: settings.checkIntervalMinutes,
      timezone: settings.timezone,
      currency: settings.currency,
      quietHours: settings.quietHours ?? undefined,
    },
  };
}
