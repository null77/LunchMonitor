import { calculateBudgetUtilization, withoutRedundantGroups, type Budget } from "@lunchmonitor/core";

/**
 * Compares the share of each budget spent with the share of the month gone, and
 * decides what to send:
 *  - a check-in on every budget a quarter, half and three quarters of the way
 *    through the month, and a recap of the last month on the 1st
 *  - in between, a warning when a budget passes 25%, 50% or 75% too early, or runs out
 */

export type Status = "on track" | "overspending" | "far overspending" | "over budget";
export const ICONS: Record<Status, string> = { "on track": "🟢", overspending: "🟡", "far overspending": "🔴", "over budget": "🔴" };

export interface Margins {
  /** Points over the share of the month gone before a budget counts as overspending. */
  overspending: number;
  farOverspending: number;
}

export interface MonthProgress {
  month: string; // YYYY-MM
  day: number;
  days: number;
  /** Share of the month gone, in percent, with today counted. */
  percent: number;
}

export interface Line {
  id: number;
  name: string;
  budget: number;
  spent: number;
  percent: number;
  status: Status;
}

/** What has been handled. Levels are the highest quarter each budget has passed this month. */
export interface AlertLog {
  month: string;
  checkIn: number;
  levels: Record<string, { level: number; budget: number }>;
  /** The last month that got its recap. */
  recap?: string;
}

export interface Push {
  title: string;
  message: string;
  priority: number;
}

/** A push, and the log as it stands once it is delivered. */
export interface Step {
  push: Push;
  done(log: AlertLog): AlertLog;
}

const QUARTERS = [25, 50, 75];
const LATE_DAYS = 2; // how long a missed check-in or recap is still worth sending
const ESTIMATE_FROM_DAY = 5; // before that, one purchase makes the month's estimate absurd
const MAX_LINES = 40; // ntfy turns a longer message into an attachment

export function monthProgress(now: Date, timezone: string): MonthProgress {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [year, month, day] = date.split("-").map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { month: date.slice(0, 7), day, days, percent: (day / days) * 100 };
}

export function previousMonth(month: string): string {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 2, 1)).toISOString().slice(0, 7);
}

export function monthRange(month: string): [start: string, end: string] {
  const [year, number] = month.split("-").map(Number);
  return [`${month}-01`, new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10)];
}

const monthName = (month: string) => new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

export function statusOf(percent: number, monthPercent: number, margins: Margins): Status {
  if (percent > 100) return "over budget";
  const over = percent - monthPercent;
  return over > margins.farOverspending ? "far overspending" : over > margins.overspending ? "overspending" : "on track";
}

/** The watched budgets that have an amount, furthest over first. */
export function budgetLines(budgets: Budget[], watched: number[] | null, monthPercent: number, margins: Margins): Line[] {
  const usable = budgets.filter((b) => !b.is_income && !b.exclude_from_budget && !b.archived && calculateBudgetUtilization(b).budgetAmount > 0);
  // A group is the sum of its children: when watching everything, do not report the same money twice.
  const chosen = watched ? usable.filter((b) => watched.includes(b.category_id)) : withoutRedundantGroups(usable);
  return chosen
    .map((b) => {
      const { budgetAmount, spentAmount, percentUsed } = calculateBudgetUtilization(b);
      return { id: b.category_id, name: b.category_name, budget: budgetAmount, spent: spentAmount, percent: percentUsed, status: statusOf(percentUsed, monthPercent, margins) };
    })
    .sort((a, b) => b.percent - a.percent);
}

export function newLog(month: string, recap?: string): AlertLog {
  return { month, checkIn: 0, levels: {}, recap };
}

const levelOf = (line: Line) => (line.percent > 100 ? 100 : (QUARTERS.filter((q) => line.percent >= q).pop() ?? 0));

/** A changed budget keeps its level only as far as it still applies, so raising one does not set off an old warning. */
function passed(line: Line, log: AlertLog): number {
  const before = log.levels[line.id];
  if (!before) return 0;
  return before.budget === line.budget ? before.level : Math.min(before.level, levelOf(line));
}

const withLevels = (log: AlertLog, lines: Line[]): AlertLog => ({
  ...log,
  levels: { ...log.levels, ...Object.fromEntries(lines.map((l) => [l.id, { level: Math.max(levelOf(l), passed(l, log)), budget: l.budget }])) },
});

/** What to send now, and the log with everything noted that needs no push. */
export function plan(lines: Line[], progress: MonthProgress, log: AlertLog, currency: string): { log: AlertLog; steps: Step[] } {
  const money = moneyFormat(currency);
  const through = `through ${monthName(progress.month)}`;

  const quarter = QUARTERS.filter((q) => progress.day >= dueDay(q, progress.days)).pop();
  if (lines.length && quarter && quarter > log.checkIn && progress.day <= dueDay(quarter, progress.days) + LATE_DAYS) {
    const share = progress.day === dueDay(quarter, progress.days) ? quarter : Math.round(progress.percent);
    const push = { title: `${share}% ${through}`, message: list(lines, money, (l) => l.status), priority: 3 };
    // It covers every budget, so none needs a warning of its own as well.
    return { log, steps: [{ push, done: (now) => withLevels({ ...now, checkIn: quarter }, lines) }] };
  }

  const rising = lines.filter((l) => levelOf(l) > passed(l, log));
  const warned = rising.filter((l) => l.status !== "on track");
  return {
    log: withLevels(log, lines.filter((l) => !warned.includes(l))),
    steps: warned.map((l) => ({ push: warning(l, progress, through, money), done: (now) => withLevels(now, [l]) })),
  };
}

export const recapDue = (progress: MonthProgress, log: AlertLog) => progress.day <= 1 + LATE_DAYS && log.recap !== previousMonth(progress.month);

/** `lines` are the finished month's. */
export function recap(lines: Line[], month: string, currency: string): Push {
  return { title: `${monthName(month)} recap`, message: list(lines, moneyFormat(currency), (l) => (l.percent > 100 ? "over budget" : "within budget")), priority: 3 };
}

const dueDay = (quarter: number, days: number) => Math.ceil((days * quarter) / 100);

function moneyFormat(currency: string) {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 });
  return (amount: number) => format.format(amount);
}

function list(lines: Line[], money: (n: number) => string, label: (line: Line) => string): string {
  const rows = lines.slice(0, MAX_LINES).map((l) => `${ICONS[l.status]} ${l.name} ${Math.round(l.percent)}%: ${money(l.spent)} of ${money(l.budget)}, ${label(l)}`);
  if (lines.length > MAX_LINES) rows.push(`and ${lines.length - MAX_LINES} more`);
  return rows.join("\n");
}

function warning(line: Line, progress: MonthProgress, through: string, money: (n: number) => string): Push {
  const { name, spent, budget, percent, status } = line;
  const title = status === "over budget" ? `${name} is over budget` : `${status === "overspending" ? "Overspending" : "Far overspending"} on ${name}`;
  let message = `${money(spent)} of ${money(budget)} spent (${Math.round(percent)}%), ${Math.round(progress.percent)}% ${through}.`;
  const estimate = Number((spent / (progress.percent / 100)).toPrecision(2));
  if (progress.day >= ESTIMATE_FROM_DAY && estimate > spent) message += ` At this rate you'd finish around ${money(estimate)}.`;
  return { title: `${ICONS[status]} ${title}`, message, priority: ICONS[status] === "🔴" ? 4 : 3 };
}
