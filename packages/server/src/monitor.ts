import { LunchMoneyApiError, LunchMoneyClient, NtfySender, shouldSendNotifications, type Budget, type LunchMonitorConfig } from "@lunchmonitor/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, readLoose, writePrivate } from "./files";
import { SettingsSchema, defaultSettings, toConfig, upgrade, type Settings } from "./settings";
import { ICONS, budgetLines, monthProgress, monthRange, newLog, plan, previousMonth, recap, recapDue, type AlertLog, type MonthProgress, type Push, type Step } from "./spending";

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
  /** Titles of what would go out, for a preview or during quiet hours. */
  pending: string[];
  quiet: boolean;
}

/** What touches the network, replaceable in tests. */
export interface Outside {
  budgets(config: LunchMonitorConfig, month: string): Promise<Budget[]>;
  push(config: LunchMonitorConfig, push: Push): Promise<boolean>;
}

export const realOutside: Outside = {
  budgets: (config, month) => new LunchMoneyClient(config.lunchmoney).getBudgets(...monthRange(month)),
  push: async (config, push) => (await new NtfySender(config.notifications.ntfy!).push(push)).success,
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
  private readonly files: Record<"settings" | "alerts" | "history" | "token" | "schedule", string>;
  private running: Promise<unknown> = Promise.resolve();
  private times?: Schedule;
  private cache?: { at: number; month: string; budgets: Budget[] };

  constructor(folder: string, private readonly outside: Outside = realOutside) {
    this.files = {
      settings: join(folder, "settings.json"),
      alerts: join(folder, "alerts.json"),
      history: join(folder, "history.json"),
      schedule: join(folder, "schedule.json"),
      token: join(folder, "lunchmoney-token"),
    };
  }

  settings(): Settings {
    const saved = readJson(this.files.settings);
    if (saved !== undefined) return SettingsSchema.parse(upgrade(saved));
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
  private save(name: "history" | "schedule" | "alerts", value: unknown): void {
    try {
      writePrivate(this.files[name], JSON.stringify(value));
    } catch (error) {
      console.error(`could not write ${name}:`, (error as { code?: string }).code ?? "unknown error");
    }
  }

  schedule(): Schedule {
    return (this.times ??= readLoose<Schedule>(this.files.schedule, {}));
  }

  private async budgets(config: LunchMonitorConfig, month: string, fresh = false): Promise<Budget[]> {
    if (!fresh && this.cache && this.cache.month === month && Date.now() - this.cache.at < BUDGET_CACHE_MS) return this.cache.budgets;
    try {
      const budgets = await this.outside.budgets(config, month);
      this.cache = { at: Date.now(), month, budgets };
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
    const settings = this.settings();
    const progress = monthProgress(new Date(), settings.timezone);
    const budgets = await this.budgets(this.config(), progress.month);
    const shown = budgets.filter((b) => !b.is_income && !b.exclude_from_budget && !b.archived);
    return {
      monthPercent: progress.percent,
      budgets: budgetLines(budgets, null, progress.percent, settings.margins).map((l) => ({
        ...l,
        icon: ICONS[l.status],
        watched: !settings.watched || settings.watched.includes(l.id),
      })),
      categories: shown.map((b) => ({ id: b.category_id, name: b.category_name, group: b.category_group_name })),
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
      const settings = this.settings();
      const progress = monthProgress(new Date(), settings.timezone);
      const lines = budgetLines(await this.budgets(config, progress.month, true), settings.watched, progress.percent, settings.margins);
      const planned = plan(lines, progress, this.alertLog(progress.month), settings.currency);
      const steps = [...(await this.recapStep(config, settings, progress)), ...planned.steps];
      const quiet = !shouldSendNotifications(config);
      const pending = steps.map((s) => s.push.title);
      if (options.preview) return { sent: 0, failed: 0, pending, quiet };
      if (steps.length && !config.notifications.ntfy?.enabled) throw new UserError("An alert is due, but ntfy is turned off.");
      if (quiet && steps.length) return { sent: 0, failed: 0, pending, quiet };

      let log = planned.log;
      this.save("alerts", log);
      let sent = 0;
      let failed = 0;
      for (const { push, done } of steps) {
        // Only a delivered push counts, so a failed one is tried again at the next check.
        if (await this.outside.push(config, push)) {
          log = done(log);
          this.save("alerts", log);
          this.record("alert", push.title);
          sent++;
        } else {
          this.record("error", `Could not send: ${push.title}`);
          failed++;
        }
      }
      if (!failed) this.markSchedule({ lastCheck: new Date().toISOString() });
      return { sent, failed, pending: [], quiet };
    });
  }

  /** Last month's recap, if it is due. A month that had no budgets gets none. */
  private async recapStep(config: LunchMonitorConfig, settings: Settings, progress: MonthProgress): Promise<Step[]> {
    if (!recapDue(progress, this.alertLog(progress.month))) return [];
    const month = previousMonth(progress.month);
    try {
      const lines = budgetLines(await this.outside.budgets(config, month), settings.watched, 100, settings.margins);
      return lines.length ? [{ push: recap(lines, month, settings.currency), done: (log) => ({ ...log, recap: month }) }] : [];
    } catch {
      return []; // this month's alerts matter more; the next check tries again
    }
  }

  private alertLog(month: string): AlertLog {
    const saved = readLoose<Partial<AlertLog>>(this.files.alerts, {});
    return saved.month === month && saved.levels ? (saved as AlertLog) : newLog(month, saved.recap);
  }

  private markSchedule(update: Schedule): void {
    this.times = { ...this.schedule(), ...update };
    this.save("schedule", this.times);
  }

  async sendTest(): Promise<void> {
    const config = this.config();
    if (!config.notifications.ntfy?.enabled) throw new UserError("Turn ntfy on and save first.");
    if (!(await this.outside.push(config, { title: "LunchMonitor test", message: "Your alerts will show up here.", priority: 3 }))) throw new UserError("ntfy did not accept the test.");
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
    const sent = await this.outside
      .push(config, { title: "LunchMonitor needs attention", message: "Budgets have not been checked for over a day, so alerts are not working. Open LunchMonitor to see why.", priority: 4 })
      .catch(() => false);
    if (sent) this.markSchedule({ lastWarning: new Date(now).toISOString() });
  }
}
