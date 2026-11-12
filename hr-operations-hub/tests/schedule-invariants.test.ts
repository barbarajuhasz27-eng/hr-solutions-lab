/**
 * Invariant sweeps over the M2 engine (§6.2, §6.2a, §6.4): every rule in every period of 2026–2027 under the
 * four December closure scenarios and a four-day working week, and a year of daily engine ticks. Deterministic:
 * fixed dates only, no clock, no random input.
 */
import { describe, expect, it } from "vitest";
import { addCalendarDays, localDateOf, localTimeOf } from "../lib/calendar/dates";
import { addPeriods, periodEnd, periodStart, type Period } from "../lib/calendar/periods";
import { addWorkingDays, isWorkingDay, workingDaysBetween } from "../lib/calendar/working-days";
import { CURRENT_USER_ID } from "../lib/domain/seed";
import type { Schedule, ScheduleRule, StoreV3, WorkCalendar } from "../lib/domain/types";
import { findInvariantViolations } from "../lib/domain/validate";
import { advanceSchedule, projectOccurrences } from "../lib/schedule/generation";
import { resolvePeriodAnchor } from "../lib/schedule/rules";
import { calendarWithClosures, monthlySchedule, recurringOperation, storeWith } from "./fixtures/schedule";

const CALENDARS: [string, WorkCalendar][] = [
  ["D1 no closures", calendarWithClosures([])],
  ["D2 24.12. + 31.12.", calendarWithClosures(["2026-12-24", "2026-12-31"])],
  ["D3 24.12. only", calendarWithClosures(["2026-12-24"])],
  ["D4 31.12. only", calendarWithClosures(["2026-12-31"])],
  ["Mon–Thu week", { ...calendarWithClosures([]), workingWeek: [1, 2, 3, 4] }],
];

const SHIFTS: Schedule["weekendShift"][] = ["none", "previous-working-day", "next-working-day"];

interface Case {
  frequency: Schedule["frequency"];
  rule: ScheduleRule;
  weekendShift: Schedule["weekendShift"];
  anchorPeriodOffset: 0 | 1;
}

function cases(): Case[] {
  const list: Case[] = [];
  for (const anchorPeriodOffset of [0, 1] as const) {
    for (const n of [1, 3, 10]) list.push({ frequency: "monthly", rule: { kind: "nthWorkingDay", n }, weekendShift: "none", anchorPeriodOffset });
    for (const n of [0, 5, 12]) list.push({ frequency: "monthly", rule: { kind: "workingDaysBeforeMonthEnd", n }, weekendShift: "none", anchorPeriodOffset });
    for (const weekendShift of SHIFTS) {
      for (const day of [1, 15, 29, 31]) list.push({ frequency: "monthly", rule: { kind: "dayOfMonth", day }, weekendShift, anchorPeriodOffset });
      for (const weekday of [1, 5, 6] as const) list.push({ frequency: "weekly", rule: { kind: "weekday", weekday }, weekendShift, anchorPeriodOffset });
      list.push({ frequency: "quarterly", rule: { kind: "monthAndDay", month: 3, day: 31 }, weekendShift, anchorPeriodOffset });
      list.push({ frequency: "annually", rule: { kind: "monthAndDay", month: 2, day: 29 }, weekendShift, anchorPeriodOffset });
      list.push({ frequency: "annually", rule: { kind: "monthAndDay", month: 12, day: 24 }, weekendShift, anchorPeriodOffset });
    }
  }
  return list;
}

function periodsOf(frequency: Schedule["frequency"]): Period[] {
  const first: Period = { frequency, year: 2026, index: 1 };
  const result: Period[] = [];
  for (let period = first; periodStart(period) <= "2027-11-30"; period = addPeriods(period, 1)) result.push(period);
  return result;
}

const label = (c: Case) => `${c.frequency} ${JSON.stringify(c.rule)} shift ${c.weekendShift} offset ${c.anchorPeriodOffset}`;

describe("rule invariants for every period of 2026–2027", () => {
  it.each(CALENDARS)("%s", (_name, calendar) => {
    let checked = 0;
    for (const c of cases()) {
      const schedule = monthlySchedule({ ...c, time: "10:30", startDate: "2025-01-01" });
      for (const covered of periodsOf(c.frequency)) {
        const anchor = resolvePeriodAnchor(schedule, covered, calendar);
        if (!anchor.ok) {
          // Only the working-day rules can fail, and only when the month is too short.
          expect(["nth-working-day-out-of-range", "working-days-before-month-end-out-of-range"], label(c)).toContain(anchor.issue);
          continue;
        }
        checked += 1;
        const anchorPeriod = addPeriods(covered, c.anchorPeriodOffset);
        const where = `${label(c)} ${anchor.periodKey}`;
        // The period key is the covered period, never the shifted anchor date.
        expect(anchor.periodKey, where).toBe(periodKeyOf(covered));
        // Europe/Vienna round trip: the UTC instant shows the rule date and the schedule time.
        expect([localDateOf(anchor.anchorAt), localTimeOf(anchor.anchorAt)], where).toEqual([anchor.date, "10:30"]);
        // The nominal date lies in the anchor period; a weekend shift moves it at most to the nearest working day.
        expect(anchor.nominalDate >= periodStart(anchorPeriod) && anchor.nominalDate <= periodEnd(anchorPeriod), where).toBe(true);
        if (c.rule.kind === "nthWorkingDay" || c.rule.kind === "workingDaysBeforeMonthEnd") {
          expect(isWorkingDay(calendar, anchor.date), where).toBe(true);
          expect(anchor.shifted, where).toBe(false);
          const firstDay = periodStart(anchorPeriod);
          const lastDay = periodEnd(anchorPeriod);
          if (c.rule.kind === "nthWorkingDay") {
            // The first working day of the month is number 1 (§6.2a).
            expect(workingDaysBetween(calendar, addCalendarDays(firstDay, -1), anchor.date), where).toBe(c.rule.n);
          } else {
            // Exactly n working days of the same month after it (§6.2a).
            expect(workingDaysBetween(calendar, anchor.date, lastDay), where).toBe(c.rule.n);
          }
        } else if (c.weekendShift === "none") {
          expect(anchor.date, where).toBe(anchor.nominalDate);
        } else {
          expect(isWorkingDay(calendar, anchor.date), where).toBe(true);
          expect(anchor.shifted, where).toBe(!isWorkingDay(calendar, anchor.nominalDate));
          if (anchor.shifted) {
            // No working day lies between the nominal date and the shifted one.
            const [from, to] = c.weekendShift === "previous-working-day" ? [anchor.date, anchor.nominalDate] : [anchor.nominalDate, anchor.date];
            expect(Math.abs(workingDaysBetween(calendar, from, to)), where).toBe(c.weekendShift === "previous-working-day" ? 0 : 1);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});

function periodKeyOf(period: Period): string {
  const year = String(period.year);
  if (period.frequency === "monthly") return `${year}-${String(period.index).padStart(2, "0")}`;
  if (period.frequency === "weekly") return `${year}-W${String(period.index).padStart(2, "0")}`;
  if (period.frequency === "quarterly") return `${year}-Q${period.index}`;
  return year;
}

describe("working-day offsets (§6.2a)", () => {
  it.each(CALENDARS)("%s: ±n from a working day is invertible and counts exactly n working days", (_name, calendar) => {
    for (let date = "2026-11-02"; date <= "2027-01-31"; date = addCalendarDays(date, 1)) {
      for (const n of [-10, -6, -2, -1, 0, 1, 2, 4, 10]) {
        const target = addWorkingDays(calendar, date, n);
        if (n !== 0) expect(isWorkingDay(calendar, target), `${date} ${n}`).toBe(true);
        if (isWorkingDay(calendar, date)) {
          expect(workingDaysBetween(calendar, date, target), `${date} ${n}`).toBe(n);
          expect(addWorkingDays(calendar, target, -n), `${date} ${n}`).toBe(date);
        }
      }
    }
  });
});

describe("a year of engine ticks", () => {
  const operations = [
    recurringOperation("op-monthly", monthlySchedule()),
    recurringOperation("op-report", monthlySchedule({ rule: { kind: "nthWorkingDay", n: 3 }, anchorPeriodOffset: 1, time: "10:00" })),
    recurringOperation("op-weekly", monthlySchedule({ frequency: "weekly", rule: { kind: "weekday", weekday: 1 }, weekendShift: "next-working-day", time: "09:00" })),
    recurringOperation("op-quarterly", monthlySchedule({ frequency: "quarterly", rule: { kind: "monthAndDay", month: 3, day: 31 }, weekendShift: "previous-working-day" })),
    recurringOperation("op-annual", monthlySchedule({ frequency: "annually", rule: { kind: "monthAndDay", month: 12, day: 24 }, weekendShift: "previous-working-day", endDate: "2027-12-31" })),
  ];

  function tick(store: StoreV3, day: string): StoreV3 {
    // Two ticks a day, morning and afternoon, Europe/Vienna winter or summer alike.
    const morning = advanceSchedule(store, `${day}T06:30:00.000Z`, CURRENT_USER_ID).store;
    return advanceSchedule(morning, `${day}T14:30:00.000Z`, CURRENT_USER_ID).store;
  }

  it("generates each period once, activates each occurrence once and keeps the store valid", () => {
    let store = storeWith("2026-03-01T08:00:00.000Z", operations);
    for (let day = "2026-03-01"; day <= "2027-03-01"; day = addCalendarDays(day, 1)) store = tick(store, day);

    const recurring = store.occurrences.filter((occurrence) => occurrence.periodKey !== "once");
    const ids = recurring.map((occurrence) => occurrence.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const occurrence of recurring) {
      const kinds = occurrence.history.map((event) => event.kind);
      expect(kinds.filter((kind) => kind === "generated"), occurrence.id).toHaveLength(1);
      expect(kinds.filter((kind) => kind === "activated"), occurrence.id).toHaveLength(occurrence.status === "active" ? 1 : 0);
      expect(kinds[0], occurrence.id).toBe("generated");
      // Event times never go backwards.
      const times = occurrence.history.map((event) => event.at);
      expect([...times].sort(), occurrence.id).toEqual(times);
    }
    // Every month from March 2026 to the horizon exists exactly once for the monthly operation.
    const monthly = recurring.filter((occurrence) => occurrence.operationId === "op-monthly").map((occurrence) => occurrence.periodKey).sort();
    expect(monthly[0]).toBe("2026-03");
    expect(monthly[monthly.length - 1]).toBe("2027-05");
    expect(monthly).toHaveLength(15);
    // The annual operation ends with its endDate.
    expect(recurring.filter((occurrence) => occurrence.operationId === "op-annual").map((occurrence) => occurrence.periodKey)).toEqual(["2026", "2027"]);
    expect(findInvariantViolations(store)).toEqual([]);
    expect(store.modified).toBe(false);

    // Idempotent: running again at the same instant returns the very same store.
    expect(advanceSchedule(store, "2027-03-01T14:30:00.000Z", CURRENT_USER_ID).store).toBe(store);
  });

  it("projection never changes the store and never repeats a stored occurrence", () => {
    let store = storeWith("2026-11-06T08:00:00.000Z", operations);
    store = advanceSchedule(store, "2026-11-06T08:00:00.000Z", CURRENT_USER_ID).store;
    const snapshot = JSON.stringify(store);
    const projected = projectOccurrences(store, "2026-11-01", "2027-12-31");
    expect(JSON.stringify(store)).toBe(snapshot);
    const stored = new Set(store.occurrences.map((occurrence) => occurrence.id));
    expect(projected.filter((occurrence) => stored.has(occurrence.id))).toEqual([]);
    expect(new Set(projected.map((occurrence) => occurrence.id)).size).toBe(projected.length);
    // Stored and projected together are exactly what the rules give: generating later produces the projected ids.
    const later = advanceSchedule(store, "2027-02-15T08:00:00.000Z", CURRENT_USER_ID).store;
    const newlyStored = later.occurrences.filter((occurrence) => !stored.has(occurrence.id));
    const projectedById = new Map(projected.map((occurrence) => [occurrence.id, occurrence.anchorAt]));
    for (const occurrence of newlyStored) expect(projectedById.get(occurrence.id), occurrence.id).toBe(occurrence.anchorAt);
  });
});
