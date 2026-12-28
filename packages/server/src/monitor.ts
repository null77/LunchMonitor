import {
  AlertStateSchema,
  LunchMoneyApiError,
  LunchMoneyClient,
  NtfySender,
  alertsToNotifications,
  calculateBudgetUtilization,
  createEmptyAlertState,
  evaluateBudgets,
  shouldSendNotifications,
  updateAlertState,
  withoutRedundantGroups,
  type AlertNotification,
  type Budget,
  type LunchMonitorConfig,
} from "@lunchmonitor/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, readLoose, writePrivate } from "./files";
import { SettingsSchema, defaultSettings, toConfig, type Settings } from "./settings";

const HISTORY_LIMIT = 100;
const BUDGET_CACHE_MS = 60_000;
const RETRY_MS = 15 * 60_000;
const STALE_MS = 24 * 3600_000;

export interface HistoryEntry {
  at: string;
  kind: "alert" | "error" | "test";
  text: string;
}

export interface CheckOutcome {
  sent: number;
  failed: number;
  /** Alerts that would go out, for a preview or during quiet hours. */
  pending: { category: string; percent: number }[];
  quiet: boolean;
}

/** What touches the network, replaceable in tests. */
export interface Outside {
  budgets(config: LunchMonitorConfig): Promise<Budget[]>;
  send(config: LunchMonitorConfig, alert: AlertNotification): Promise<boolean>;
  sendTest(config: LunchMonitorConfig): Promise<boolean>;
  warn(config: LunchMonitorConfig, message: string): Promise<boolean>;
}

export const realOutside: Outside = {
  budgets: (config) => new LunchMoneyClient(config.lunchmoney).getCurrentMonthBudgets(config.settings.timezone),
  send: async (config, alert) => (await new NtfySender(config.notifications.ntfy!, config.settings.currency).send(alert)).every((r) => r.success),
  sendTest: async (config) => (await new NtfySender(config.notifications.ntfy!, config.settings.currency).sendTest()).every((r) => r.success),
  warn: async (config, message) => (await new NtfySender(config.notifications.ntfy!).push({ title: "LunchMonitor needs attention", message, priority: 4 })).success,
};

interface Schedule {
  since?: string;
  lastCheck?: string;
  lastTry?: string;
  lastWarning?: string;
}

/** An error whose text is safe and useful to show on the page. */
export class UserError extends Error {}

export class Monitor {
  private readonly files: Record<"settings" | "state" | "history" | "token" | "schedule", string>;
  private running: Promise<unknown> = Promise.resolve();
  private times?: Schedule;
  private cache?: { at: number; key: string; budgets: Budget[] };

  constructor(folder: string, private readonly outside: Outside = realOutside) {
    this.files = {
      settings: join(folder, "settings.json"),
      state: join(folder, "state.json"),
      history: join(folder, "history.json"),
      schedule: join(folder, "schedule.json"),
      token: join(folder, "lunchmoney-token"),
    };
  }

  settings(): Settings {
    const saved = readJson(this.files.settings);
    if (saved !== undefined) return SettingsSchema.parse(saved);
    const fresh = defaultSettings();
    this.saveSettings(fresh);
    return fresh;
  }

  saveSettings(settings: Settings): void {
    writePrivate(this.files.settings, JSON.stringify(SettingsSchema.parse(settings), null, 2));
  }

  setToken(token: string): void {
    writePrivate(this.files.token, token);
  }

  hasToken(): boolean {
    return existsSync(this.files.token);
  }

  private config(): LunchMonitorConfig {
    if (!this.hasToken()) throw new UserError("No Lunch Money token is set on the server yet.");
    return toConfig(this.settings(), readFileSync(this.files.token, "utf-8").trim());
  }

  history(): HistoryEntry[] {
    return readLoose<HistoryEntry[]>(this.files.history, []);
  }

  private record(kind: HistoryEntry["kind"], text: string): void {
    const history = this.history();
    if (kind === "error" && history[0]?.text === text) history.shift(); // a repeated failure is one line, not a hundred
    const entries = [{ at: new Date().toISOString(), kind, text }, ...history];
    this.save("history", entries.slice(0, HISTORY_LIMIT));
  }

  /** Save what must not stop a check if it cannot be written, on a full disk for example. */
  private save(name: "history" | "schedule" | "state", value: unknown): void {
    try {
      writePrivate(this.files[name], JSON.stringify(value));
    } catch (error) {
      console.error(`could not write ${name}:`, (error as { code?: string }).code ?? "unknown error");
    }
  }

  schedule(): Schedule {
    return (this.times ??= readLoose<Schedule>(this.files.schedule, {}));
  }

  private async budgets(config: LunchMonitorConfig, fresh = false): Promise<Budget[]> {
    const key = config.settings.timezone;
    if (!fresh && this.cache && this.cache.key === key && Date.now() - this.cache.at < BUDGET_CACHE_MS) return this.cache.budgets;
    try {
      const budgets = await this.outside.budgets(config);
      this.cache = { at: Date.now(), key, budgets };
      return budgets;
    } catch (error) {
      // Lunch Money's own words can hold account details: they go no further than this.
      if (error instanceof LunchMoneyApiError) {
        throw new UserError(
          error.status === 401 ? "Lunch Money refused the token. Set a new one on the server." : `Lunch Money answered with an error (${error.status}).`
        );
      }
      if (error instanceof Error && error.message.startsWith("Lunch Money budget periods")) throw new UserError(error.message);
      throw new UserError("Could not reach Lunch Money.");
    }
  }

  async overview() {
    const rows = (await this.budgets(this.config())).filter((b) => !b.is_income && !b.exclude_from_budget && !b.archived);
    const budgeted = withoutRedundantGroups(rows.filter((b) => calculateBudgetUtilization(b).budgetAmount !== 0));
    return {
      budgets: budgeted
        .map((b) => {
          const { budgetAmount, spentAmount, percentUsed } = calculateBudgetUtilization(b);
          return { id: b.category_id, name: b.category_name, budget: budgetAmount, spent: spentAmount, percent: percentUsed };
        })
        .sort((a, b) => b.percent - a.percent),
      categories: rows.map((b) => ({ id: b.category_id, name: b.category_name, group: b.category_group_name })),
    };
  }

  /** One check at a time, so two cannot send the same alert. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.running.then(work);
    this.running = next.catch(() => {});
    return next;
  }

  check(options: { preview?: boolean } = {}): Promise<CheckOutcome> {
    return this.exclusive(async () => {
      const config = this.config();
      if (!options.preview) this.markSchedule({ lastTry: new Date().toISOString() });
      const budgets = await this.budgets(config, true);
      let state = this.state();
      const { triggeredAlerts } = evaluateBudgets(budgets, config, state);
      const quiet = !shouldSendNotifications(config);
      const pending = triggeredAlerts.map((a) => ({ category: a.categoryName, percent: a.percentUsed }));
      if (options.preview) return { sent: 0, failed: 0, pending, quiet };
      if (triggeredAlerts.length && !config.notifications.ntfy?.enabled) throw new UserError("An alert is due, but ntfy is turned off.");
      if (quiet && triggeredAlerts.length) return { sent: 0, failed: 0, pending, quiet };

      let sent = 0;
      let failed = 0;
      for (const alert of triggeredAlerts) {
        const [notification] = alertsToNotifications([alert]);
        const summary = `${alert.categoryName}: ${alert.percentUsed.toFixed(0)}% of budget`;
        // Only a delivered alert counts as sent, so a failed one is tried again at the next check.
        if (await this.outside.send(config, notification)) {
          state = updateAlertState(state, [alert], config.settings.timezone);
          this.save("state", state);
          this.record("alert", summary);
          sent++;
        } else {
          this.record("error", `Could not send an alert. ${summary}`);
          failed++;
        }
      }
      if (!failed) this.markSchedule({ lastCheck: new Date().toISOString() });
      return { sent, failed, pending: [], quiet };
    });
  }

  private state() {
    const saved = readJson(this.files.state);
    return saved === undefined ? createEmptyAlertState() : AlertStateSchema.parse(saved);
  }

  private markSchedule(update: Schedule): void {
    this.times = { ...this.schedule(), ...update };
    this.save("schedule", this.times);
  }

  async sendTest(): Promise<void> {
    const config = this.config();
    if (!config.notifications.ntfy?.enabled) throw new UserError("Turn ntfy on and save first.");
    if (!(await this.outside.sendTest(config))) throw new UserError("ntfy did not accept the test.");
    this.record("test", "Test push sent");
  }

  /** Called every minute. Waits out quiet hours, so an alert goes out right after them. */
  async tick(now = Date.now()): Promise<boolean> {
    if (!this.hasToken()) return false;
    const { lastCheck, lastTry, since } = this.schedule();
    const interval = this.settings().checkIntervalMinutes * 60_000;
    // A time in the future (the clock was wrong) or unreadable never holds a check back.
    const within = (iso: string | undefined, ms: number) => {
      const age = now - Date.parse(iso ?? "");
      return age >= 0 && age < ms;
    };
    if (within(lastCheck, interval) || within(lastTry, Math.min(RETRY_MS, interval))) return false;
    if (!shouldSendNotifications(this.config())) return false;
    if (!since) this.markSchedule({ since: new Date(now).toISOString() });
    try {
      await this.check();
    } catch (error) {
      this.record("error", error instanceof UserError ? error.message : "The check failed.");
      if (!(error instanceof UserError)) console.error("check failed:", error instanceof Error ? error.name : "unknown error");
      await this.warnIfStale(now);
    }
    return true;
  }

  /** Alerts that silently stop are worse than none: say so on the phone, once a day. */
  private async warnIfStale(now: number): Promise<void> {
    const { lastCheck, since, lastWarning } = this.schedule();
    const old = (iso: string | undefined) => !(now - Date.parse(iso ?? "") < STALE_MS);
    if (!old(lastCheck ?? since) || !old(lastWarning)) return;
    const config = this.config();
    if (!config.notifications.ntfy?.enabled) return;
    const sent = await this.outside.warn(config, "Budgets have not been checked for over a day, so alerts are not working. Open LunchMonitor to see why.").catch(() => false);
    if (sent) this.markSchedule({ lastWarning: new Date(now).toISOString() });
  }
}
