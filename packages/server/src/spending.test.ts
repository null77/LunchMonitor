import { describe, expect, test } from "bun:test";
import { monthProgress, monthRange, newLog, plan, previousMonth, recap, recapDue, statusOf, type AlertLog, type Line } from "./spending";

const margins = { overspending: 10, farOverspending: 25 };
const on = (day: number) => ({ month: "2027-01", day, days: 31, percent: (day / 31) * 100 });
const line = (day: number, percent: number, name = "Shopping", budget = 2000): Line => ({
  id: name.length, name, budget, spent: (budget * percent) / 100, percent, status: statusOf(percent, on(day).percent, margins),
});
/** Check once a day with these percentages, as if every push arrives. */
function run(days: Record<number, number>, log: AlertLog = newLog("2027-01")) {
  const titles: string[] = [];
  for (const [day, percent] of Object.entries(days)) {
    const planned = plan([line(+day, percent)], on(+day), log, "USD");
    log = planned.steps.reduce((l, s) => (titles.push(`${day}: ${s.push.title}`), s.done(l)), planned.log);
  }
  return { titles, log };
}

test("the color is how far over the share of the month gone, and a spent budget is always red", () => {
  expect([10, 60, 60.1, 75, 75.1, 100.1].map((p) => statusOf(p, 50, margins))).toEqual(
    ["on track", "on track", "overspending", "overspending", "far overspending", "over budget"]);
  expect(statusOf(100, 100, margins)).toBe("on track");
});

test("months: length, share gone, timezone and the year's end", () => {
  expect(monthProgress(new Date("2027-01-01T03:00:00Z"), "America/New_York")).toEqual({ month: "2026-12", day: 31, days: 31, percent: 100 });
  expect(monthProgress(new Date("2028-02-14T17:00:00Z"), "UTC").days).toBe(29);
  expect(previousMonth("2027-01")).toBe("2026-12");
  expect(monthRange("2027-02")).toEqual(["2027-02-01", "2027-02-28"]);
});

describe("check-ins", () => {
  test("come once at each quarter, worst first, with totals", () => {
    const lines = [line(16, 80, "Food Delivery", 400), line(16, 63), line(16, 45, "Restaurants", 1500)];
    const { steps } = plan(lines, on(16), newLog("2027-01"), "USD");
    expect(steps.map((s) => s.push)).toEqual([{ title: "50% through January", priority: 3, message:
      "🔴 Food Delivery 80%: $320 of $400, far overspending\n🟡 Shopping 63%: $1,260 of $2,000, overspending\n🟢 Restaurants 45%: $675 of $1,500, on track" }]);
    expect(run({ 7: 10, 8: 20, 9: 21, 16: 40, 24: 60, 31: 90 }).titles).toEqual(["8: 25% through January", "16: 50% through January", "24: 75% through January"]);
  });

  test("a late one says the real share, and one missed by days is skipped", () => {
    expect(run({ 10: 20 }).titles).toEqual(["10: 32% through January"]);
    expect(run({ 11: 20 }).titles).toEqual([]);
  });

  test("an undelivered one is still due", () => {
    const first = plan([line(8, 20)], on(8), newLog("2027-01"), "USD");
    expect(plan([line(8, 20)], on(8), first.log, "USD").steps).toHaveLength(1);
  });

  test("none without budgets", () => expect(plan([], on(8), newLog("2027-01"), "USD").steps).toEqual([]));
});

describe("warnings", () => {
  test("say the totals and the estimate", () => {
    const { steps } = plan([line(11, 50)], on(11), newLog("2027-01"), "USD");
    expect(steps[0].push).toEqual({ title: "🟡 Overspending on Shopping", priority: 3,
      message: "$1,000 of $2,000 spent (50%), 35% through January. At this rate you'd finish around $2,800." });
    expect(plan([line(2, 50)], on(2), newLog("2027-01"), "USD").steps[0].push).toEqual({ title: "🔴 Far overspending on Shopping", priority: 4,
      message: "$1,000 of $2,000 spent (50%), 6% through January." });
  });

  test("come once for each quarter passed too early, and when the budget runs out", () => {
    expect(run({ 3: 26, 4: 30, 5: 51, 6: 60, 11: 101, 12: 120 }).titles).toEqual(
      ["3: 🟡 Overspending on Shopping", "5: 🔴 Far overspending on Shopping", "11: 🔴 Shopping is over budget"]);
  });

  test("do not come for a quarter passed on time, or for one the check-in already showed", () => {
    expect(run({ 7: 26, 13: 50, 21: 76, 31: 100 }).titles).toEqual([]);
    expect(run({ 8: 52, 9: 53 }).titles).toEqual(["8: 25% through January"]);
  });

  test("a refund does not make the same warning come twice", () => {
    expect(run({ 5: 51, 6: 40, 7: 52 }).titles).toHaveLength(1);
  });

  test("raising the budget brings no old warning back; lowering it can bring a new one", () => {
    const { log } = run({ 5: 101 });
    const raised = plan([line(5, 51, "Shopping", 4000)], on(5), log, "USD");
    expect(raised.steps).toEqual([]);
    expect(plan([line(5, 76, "Shopping", 4000)], on(5), raised.log, "USD").steps).toHaveLength(1);
    expect(plan([line(5, 101, "Shopping", 1000)], on(5), run({ 5: 51 }).log, "USD").steps).toHaveLength(1);
  });
});

test("the recap is due for three days, once, and says within or over budget", () => {
  expect([1, 3, 4].map((d) => recapDue(on(d), newLog("2027-01")))).toEqual([true, true, false]);
  expect(recapDue(on(1), newLog("2027-01", "2026-12"))).toBe(false);
  expect(recap([line(31, 104), line(31, 100, "Edith", 1200)], "2027-01", "USD")).toEqual({ title: "January recap", priority: 3,
    message: "🔴 Shopping 104%: $2,080 of $2,000, over budget\n🟢 Edith 100%: $1,200 of $1,200, within budget" });
});
