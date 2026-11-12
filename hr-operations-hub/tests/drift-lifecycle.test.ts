/**
 * Drift lifecycle (§6.6, §6.7): one pending suggestion per occurrence, always the latest candidate from the
 * effective schedule and the current calendar together; every creation, replacement and clearing is logged;
 * move, close and skip require an explicit Apply or Keep first. Neutral fixtures.
 */
import { describe, expect, it } from "vitest";
import { localDateOf, localTimeOf } from "../lib/calendar/dates";
import { DomainError } from "../lib/domain/errors";
import { applyAction, type HubAction } from "../lib/domain/reducer";
import { CURRENT_USER_ID } from "../lib/domain/seed";
import type { HistoryEvent, Occurrence, ScheduleRule, StoreV3 } from "../lib/domain/types";
import { findInvariantViolations, parseStoreV3 } from "../lib/domain/validate";
import { formatDateTime } from "../lib/format";
import { describeHistoryEvent, message } from "../lib/messages/en";
import { activeKeep } from "../lib/schedule/changes";
import { advanceSchedule, projectOccurrences } from "../lib/schedule/generation";
import { resolvePeriodKeyAnchor } from "../lib/schedule/rules";
import { monthlySchedule, recurringOperation, storeWith } from "./fixtures/schedule";

const GENERATED_AT = "2026-11-06T09:00:00.000Z";
// Tue 10.11.2026: November (anchor Mon 23.11. 12:00, five working days before month end) is active, i.e. started.
const NOW = "2026-11-10T09:00:00.000Z";
const ctx = { now: NOW, actorId: CURRENT_USER_ID };
const NOV = "op-cutoff:2026-11";
const DEC = "op-cutoff:2026-12";

// Vienna 12:00 in November is 11:00 UTC.
const ANCHOR = "2026-11-23T11:00:00.000Z";
const NOV_20 = "2026-11-20T11:00:00.000Z";
const NOV_24 = "2026-11-24T11:00:00.000Z";
const NOV_25 = "2026-11-25T11:00:00.000Z";

function base(): StoreV3 {
  const store = advanceSchedule(storeWith(GENERATED_AT, [recurringOperation("op-cutoff", monthlySchedule())]), GENERATED_AT, CURRENT_USER_ID).store;
  return advanceSchedule(store, NOW, CURRENT_USER_ID).store;
}

/** Applies actions in order; every intermediate store must parse and satisfy every invariant. */
function run(store: StoreV3, ...actions: HubAction[]): StoreV3 {
  return actions.reduce((state, action) => {
    const next = applyAction(state, action, ctx);
    expect(findInvariantViolations(next)).toEqual([]);
    expect(parseStoreV3(JSON.parse(JSON.stringify(next)))).not.toBeNull();
    return next;
  }, store);
}

const get = (store: StoreV3, id = NOV) => store.occurrences.find((occurrence) => occurrence.id === id)!;
const kinds = (occurrence: Occurrence) => occurrence.history.map((event) => event.kind);
/** History events added between two versions of the same occurrence. */
const added = (before: StoreV3, after: StoreV3, id = NOV): HistoryEvent[] => get(after, id).history.slice(get(before, id).history.length);
const drifts = (occurrence: Occurrence) => ({ scheduleDrift: occurrence.scheduleDrift, calendarDrift: occurrence.calendarDrift });
const local = (iso: string) => `${localDateOf(iso)} ${localTimeOf(iso)}`;

const wdbme = (n: number): HubAction => ({ type: "updateSchedule", operationId: "op-cutoff", change: { rule: { kind: "workingDaysBeforeMonthEnd", n } }, effectiveFrom: "2026-11-01" });
const closures = (...dates: string[]): HubAction => ({ type: "updateCalendar", change: { companyClosures: dates.map((date) => ({ date, name: "Test closure" })) } });
const decide = (kind: "schedule" | "calendar", decision: "apply" | "keep"): HubAction => ({ type: "decideDrift", occurrenceId: NOV, kind, decision });
const move = (anchorAt: string): HubAction => ({ type: "moveOccurrence", occurrenceId: NOV, anchorAt });
const close: HubAction = { type: "closeOccurrence", occurrenceId: NOV, outcome: "missed", note: "Provider closed" };
const skip: HubAction = { type: "skipOccurrence", occurrenceId: NOV, reason: "Provider closed" };

describe("creating a suggestion", () => {
  it("1. a schedule change creates scheduleDrift with exactly one drift-suggested event", () => {
    const before = base();
    const after = run(before, wdbme(3)); // L 30.11., back 27., 26., 25.
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_25, calendarDrift: undefined });
    expect(added(before, after)).toEqual([
      { id: `${NOV}#3`, at: NOW, actorId: CURRENT_USER_ID, kind: "drift-suggested", detail: { source: "schedule", anchorAt: ANCHOR, suggested: NOV_25 } },
    ]);
    expect(get(after).anchorAt).toBe(ANCHOR);
  });

  it("2. a calendar change creates calendarDrift with exactly one drift-suggested event", () => {
    const before = base();
    const after = run(before, closures("2026-11-30")); // L 27.11., back 26., 25., 24., 23., 20.
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: NOV_20 });
    expect(added(before, after)).toMatchObject([{ kind: "drift-suggested", detail: { source: "calendar", anchorAt: ANCHOR, suggested: NOV_20 } }]);
  });

  it("3. repeating the same change adds no events", () => {
    const once = run(base(), wdbme(3), closures("2026-12-15"));
    const twice = run(once, wdbme(3), closures("2026-12-15"));
    expect(get(twice).history).toEqual(get(once).history);
    expect(drifts(get(twice))).toEqual(drifts(get(once)));
  });

  it("logs nothing for occurrences whose candidate did not change", () => {
    const before = base();
    // A closure in December changes nothing for November.
    const after = run(before, closures("2026-12-15"));
    expect(get(after)).toBe(get(before));
  });
});

describe("one pending suggestion, always the latest candidate", () => {
  it("4. a changed suggested date logs the old suggestion cleared and the new one created", () => {
    const first = run(base(), wdbme(3));
    const second = run(first, wdbme(4)); // 24.11.
    expect(drifts(get(second))).toEqual({ scheduleDrift: NOV_24, calendarDrift: undefined });
    expect(added(first, second)).toMatchObject([
      { kind: "drift-suggestion-cleared", detail: { source: "schedule", suggested: NOV_25, reason: "superseded" } },
      { kind: "drift-suggested", detail: { source: "schedule", anchorAt: ANCHOR, suggested: NOV_24 } },
    ]);
  });

  it("5. a calendar change supersedes an earlier schedule suggestion", () => {
    const scheduled = run(base(), wdbme(3));
    // New rule and new calendar together: L 27.11., back 26., 25., 24.
    const after = run(scheduled, closures("2026-11-30"));
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: NOV_24 });
    expect(added(scheduled, after)).toMatchObject([
      { kind: "drift-suggestion-cleared", detail: { source: "schedule", suggested: NOV_25, reason: "superseded" } },
      { kind: "drift-suggested", detail: { source: "calendar", suggested: NOV_24 } },
    ]);
    // The stale schedule suggestion cannot be decided on any more.
    expect(() => run(after, decide("schedule", "apply"))).toThrow(/no-drift/);
  });

  it("6. a schedule change supersedes an earlier calendar suggestion", () => {
    const calendared = run(base(), closures("2026-11-30"));
    const after = run(calendared, wdbme(3)); // with the closure: 24.11.
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_24, calendarDrift: undefined });
    expect(added(calendared, after)).toMatchObject([
      { kind: "drift-suggestion-cleared", detail: { source: "calendar", suggested: NOV_20, reason: "superseded" } },
      { kind: "drift-suggested", detail: { source: "schedule", suggested: NOV_24 } },
    ]);
  });

  it("an unrelated change of the other kind leaves the pending suggestion and its source as they are", () => {
    const scheduled = run(base(), wdbme(3));
    const after = run(scheduled, closures("2026-12-15"));
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_25, calendarDrift: undefined });
    expect(added(scheduled, after)).toEqual([]);
  });

  it("7. a change that makes the rule match the actual anchor clears the suggestion and logs it", () => {
    const scheduled = run(base(), wdbme(3));
    const after = run(scheduled, wdbme(5));
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(added(scheduled, after)).toEqual([
      { id: `${NOV}#4`, at: NOW, actorId: CURRENT_USER_ID, kind: "drift-suggestion-cleared", detail: { source: "schedule", suggested: NOV_25, anchorAt: ANCHOR, reason: "no-longer-different" } },
    ]);
    // Same for a calendar suggestion when the closure is removed again.
    const calendared = run(base(), closures("2026-11-30"));
    const reverted = run(calendared, closures());
    expect(added(calendared, reverted)).toMatchObject([{ kind: "drift-suggestion-cleared", detail: { source: "calendar", suggested: NOV_20, reason: "no-longer-different" } }]);
  });

  it("a rule that can no longer place the period clears the suggestion", () => {
    const scheduled = run(base(), wdbme(3));
    const after = run(scheduled, { type: "updateSchedule", operationId: "op-cutoff", change: { rule: { kind: "nthWorkingDay", n: 23 } }, effectiveFrom: "2026-11-01" });
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(added(scheduled, after)).toMatchObject([{ kind: "drift-suggestion-cleared", detail: { reason: "no-valid-candidate" } }]);
  });

  it("successive schedule and calendar changes before a decision: the user sees and applies only the latest candidate", () => {
    const store = run(base(), wdbme(3), closures("2026-11-30"), wdbme(4), closures("2026-11-27", "2026-11-30"));
    // Rule n=4 with closures 27. and 30.: L 26.11., back 25., 24., 23., 20.
    expect(drifts(get(store))).toEqual({ scheduleDrift: undefined, calendarDrift: NOV_20 });
    // n=3 → 25.11.; + closure 30. → 24.11.; n=4 with closure 30. → 23.11. = anchor (cleared); + closure 27. → 20.11.
    const trail = get(store).history.filter((event) => event.kind.startsWith("drift-")).map((event) => [event.kind, event.detail.source, event.detail.suggested, event.detail.reason]);
    expect(trail).toEqual([
      ["drift-suggested", "schedule", NOV_25, undefined],
      ["drift-suggestion-cleared", "schedule", NOV_25, "superseded"],
      ["drift-suggested", "calendar", NOV_24, undefined],
      ["drift-suggestion-cleared", "calendar", NOV_24, "no-longer-different"],
      ["drift-suggested", "calendar", NOV_20, undefined],
    ]);
    const applied = get(run(store, decide("calendar", "apply")));
    expect(local(applied.anchorAt)).toBe("2026-11-20 12:00");
    expect(applied.history.at(-1)).toMatchObject({ kind: "calendar-drift-applied", detail: { from: ANCHOR, to: NOV_20 } });
    expect(drifts(applied)).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
  });
});

describe("move, close and skip require a decision first", () => {
  const pendingSchedule = () => run(base(), wdbme(3));
  const pendingCalendar = () => run(base(), closures("2026-11-30"));

  it("8. moveOccurrence rejects an unresolved schedule drift", () => {
    expect(() => run(pendingSchedule(), move("2026-11-26T11:00:00.000Z"))).toThrow(DomainError);
    expect(() => run(pendingSchedule(), move("2026-11-26T11:00:00.000Z"))).toThrow(/drift-decision-required/);
  });

  it("9. moveOccurrence rejects an unresolved calendar drift", () => {
    expect(() => run(pendingCalendar(), move("2026-11-26T11:00:00.000Z"))).toThrow(/drift-decision-required/);
  });

  it("10. closeOccurrence rejects either unresolved drift", () => {
    expect(() => run(pendingSchedule(), close)).toThrow(/drift-decision-required/);
    expect(() => run(pendingCalendar(), close)).toThrow(/drift-decision-required/);
  });

  it("11. skipOccurrence rejects either unresolved drift", () => {
    expect(() => run(pendingSchedule(), skip)).toThrow(/drift-decision-required/);
    expect(() => run(pendingCalendar(), skip)).toThrow(/drift-decision-required/);
  });

  it("the rejection has a message that tells the user what to do", () => {
    expect(message("error.drift-decision-required")).toBe("A schedule or calendar change suggests another date for this occurrence. Apply or keep it first.");
  });

  it("12. Keep, then close: succeeds and preserves the Keep event", () => {
    const store = run(pendingSchedule(), decide("schedule", "keep"), close);
    const november = get(store);
    expect(november.status).toBe("missed");
    expect(november.anchorAt).toBe(ANCHOR);
    expect(kinds(november).slice(-3)).toEqual(["drift-suggested", "drift-kept", "closed"]);
    expect(november.history.at(-2)).toMatchObject({ kind: "drift-kept", detail: { source: "schedule", suggested: NOV_25, anchorAt: ANCHOR } });
  });

  it("13. Apply, then close: succeeds and preserves the Apply event", () => {
    const schedule = get(run(pendingSchedule(), decide("schedule", "apply"), close));
    expect(kinds(schedule).slice(-3)).toEqual(["drift-suggested", "moved", "closed"]);
    expect(schedule.history.at(-2)).toMatchObject({ kind: "moved", detail: { from: ANCHOR, to: NOV_25, reason: "schedule-changed" } });
    const calendar = get(run(pendingCalendar(), decide("calendar", "apply"), close));
    expect(kinds(calendar).slice(-3)).toEqual(["drift-suggested", "calendar-drift-applied", "closed"]);
  });

  it("14. Apply, then a manual move: succeeds", () => {
    const november = get(run(pendingSchedule(), decide("schedule", "apply"), move("2026-11-26T11:00:00.000Z")));
    expect(november.anchorAt).toBe("2026-11-26T11:00:00.000Z");
    expect(november.originalAnchorAt).toBe(NOV_25);
    expect(kinds(november).slice(-2)).toEqual(["moved", "moved"]);
  });

  it("Keep, then skip, and decisions after Keep still work", () => {
    const november = get(run(pendingCalendar(), decide("calendar", "keep"), skip));
    expect(november.status).toBe("skipped");
  });
});

describe("Apply and Keep", () => {
  it("Apply moves to the current suggestion, recalculates unresolved tasks only and clears the field", () => {
    const store = run(base(), { type: "completeTask", occurrenceId: NOV, taskId: "collect" }, wdbme(3));
    const before = get(store);
    const applied = get(run(store, decide("schedule", "apply")));
    expect(applied.anchorAt).toBe(NOV_25);
    expect(drifts(applied)).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    const due = (occurrence: Occurrence, id: string) => occurrence.tasks.find((task) => task.id === id)!.dueAt;
    expect(due(applied, "collect")).toBe(due(before, "collect")); // done: unchanged
    expect(local(due(applied, "check"))).toBe("2026-11-23 16:00"); // −2 WD from 25.11.
  });

  it("Keep leaves anchor and task due dates unchanged and clears the field", () => {
    const store = run(base(), closures("2026-11-30"));
    const kept = get(run(store, decide("calendar", "keep")));
    expect(kept.anchorAt).toBe(ANCHOR);
    expect(kept.tasks).toEqual(get(store).tasks);
    expect(drifts(kept)).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
  });

});

/**
 * §6.7a Kept suggestions. These replace two earlier tests that pinned an unscoped Keep (any later change,
 * schedule changes included, was suppressed without a trace). The approved behaviour scopes the Keep to
 * calendar recalculations, logs every suppression and releases the Keep when a schedule change reaches the
 * occurrence.
 */
describe("§6.7a kept suggestions", () => {
  const NOV_19 = "2026-11-19T11:00:00.000Z";
  const dayOfMonth = (day: number, effectiveFrom = "2026-11-01"): HubAction => ({ type: "updateSchedule", operationId: "op-cutoff", change: { rule: { kind: "dayOfMonth", day } }, effectiveFrom });
  const shiftOnly: HubAction = { type: "updateSchedule", operationId: "op-cutoff", change: { weekendShift: "next-working-day" }, effectiveFrom: "2026-11-01" };
  const pending = (store: StoreV3) => [get(store).scheduleDrift, get(store).calendarDrift].filter(Boolean);
  // Keep 23.11. against the calendar candidate 20.11. (closure 30.11.: L = 27.11., back 26., 25., 24., 23., 20.).
  const keptCalendar = () => run(base(), closures("2026-11-30"), decide("calendar", "keep"));

  it("a kept candidate followed by an unrelated calendar change: not suggested again, the suppression is logged", () => {
    const kept = run(base(), wdbme(3), decide("schedule", "keep"));
    const keptAt = get(kept).history.at(-1)!.at;
    const later = run(kept, closures("2026-12-15"));
    expect(drifts(get(later))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(added(kept, later)).toEqual([
      expect.objectContaining({ kind: "drift-suppressed", detail: { source: "calendar", suggested: NOV_25, anchorAt: ANCHOR, keptAt, keptSource: "schedule" } }),
    ]);
    expect(get(later).anchorAt).toBe(ANCHOR);
    // Repeating the same calendar is no change and logs nothing more.
    expect(get(run(later, closures("2026-12-15")))).toBe(get(later));
  });

  it("a kept candidate followed by a deliberate schedule change to the same date: released and suggested again", () => {
    const kept = keptCalendar();
    const after = run(kept, dayOfMonth(20));
    expect(added(kept, after).map((event) => [event.kind, event.detail.source, event.detail.suggested])).toEqual([
      ["drift-keep-released", "calendar", NOV_20],
      ["drift-suggested", "schedule", NOV_20],
    ]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_20, calendarDrift: undefined });
  });

  it("a kept schedule candidate followed by another schedule change: released, the new candidate is suggested", () => {
    const kept = run(base(), wdbme(3), decide("schedule", "keep"));
    const changed = run(kept, wdbme(4));
    expect(added(kept, changed).map((event) => event.kind)).toEqual(["drift-keep-released", "drift-suggested"]);
    expect(get(changed).scheduleDrift).toBe(NOV_24);
    // Back to the date that was kept before: a deliberate schedule change is suggested, never suppressed.
    const back = run(changed, wdbme(3));
    expect(added(changed, back).map((event) => [event.kind, event.detail.suggested])).toEqual([
      ["drift-suggestion-cleared", NOV_24],
      ["drift-suggested", NOV_25],
    ]);
  });

  it("a schedule change that leaves the date as it is still releases the Keep, so a later calendar candidate is suggested", () => {
    const kept = keptCalendar();
    const restored = run(kept, closures());
    expect(get(restored)).toBe(get(kept)); // the rule gives the current date again: nothing to log
    const released = run(restored, shiftOnly);
    expect(added(restored, released).map((event) => event.kind)).toEqual(["drift-keep-released"]);
    expect(pending(released)).toEqual([]);
    const again = run(released, closures("2026-11-30"));
    expect(added(released, again)).toMatchObject([{ kind: "drift-suggested", detail: { source: "calendar", suggested: NOV_20 } }]);
  });

  it("a schedule change that does not reach the occurrence (anchor before effectiveFrom) leaves the Keep in place", () => {
    const notReaching: HubAction = { type: "updateSchedule", operationId: "op-cutoff", change: { rule: { kind: "workingDaysBeforeMonthEnd", n: 3 } }, effectiveFrom: "2026-11-24" };
    const unaffected = run(keptCalendar(), closures(), notReaching);
    expect(kinds(get(unaffected))).not.toContain("drift-keep-released");
    const again = run(unaffected, closures("2026-11-30"));
    expect(added(unaffected, again).map((event) => event.kind)).toEqual(["drift-suppressed"]);
    expect(pending(again)).toEqual([]);
  });

  it("a pending suggestion that leads back to a kept date is withdrawn and the suppression logged", () => {
    const kept = keptCalendar();
    // Closures 27.11. and 30.11.: L = 26.11., back 25., 24., 23., 20., 19.
    const other = run(kept, closures("2026-11-27", "2026-11-30"));
    expect(get(other).calendarDrift).toBe(NOV_19);
    const back = run(other, closures("2026-11-30"));
    expect(added(other, back).map((event) => [event.kind, event.detail.suggested, event.detail.reason])).toEqual([
      ["drift-suggestion-cleared", NOV_19, "kept-earlier"],
      ["drift-suppressed", NOV_20, undefined],
    ]);
    expect(pending(back)).toEqual([]);
  });

  it("Apply ends the Keep; later candidates are evaluated afresh", () => {
    const store = run(keptCalendar(), closures("2026-11-27", "2026-11-30"), decide("calendar", "apply"));
    expect(get(store).anchorAt).toBe(NOV_19);
    const after = run(store, closures("2026-11-30"));
    expect(added(store, after)).toMatchObject([{ kind: "drift-suggested", detail: { suggested: NOV_20 } }]);
  });

  it("never more than one pending suggestion, and no differing candidate is left without a suggestion or a logged suppression", () => {
    let store = base();
    // "keep" and "apply" decide on whichever suggestion is pending at that point.
    const steps: (HubAction | "keep" | "apply")[] = [
      wdbme(3), "keep", closures("2026-12-15"), closures("2026-11-30"), wdbme(4),
      closures("2026-11-27", "2026-11-30"), "keep", closures(), closures("2026-11-27", "2026-11-30"), closures("2026-12-15"),
      dayOfMonth(20), "apply",
    ];
    for (const entry of steps) {
      const open = get(store).scheduleDrift ? "schedule" : "calendar";
      const step = typeof entry === "string" ? decide(open, entry) : entry;
      const next = run(store, step);
      expect(pending(next).length).toBeLessThanOrEqual(1);
      if (step.type === "updateCalendar" || step.type === "updateSchedule") {
        const operation = next.operations.find((item) => item.id === "op-cutoff")!;
        const occurrence = get(next);
        const candidate = resolvePeriodKeyAnchor(operation.schedule!, occurrence.periodKey, next.calendar);
        if (candidate?.ok && candidate.anchorAt !== occurrence.anchorAt && !pending(next).includes(candidate.anchorAt)) {
          expect(added(store, next).map((event) => event.kind), JSON.stringify(step)).toContain("drift-suppressed");
        }
      }
      store = next;
    }
    expect(get(store).anchorAt).toBe(NOV_20);
  });
});

/**
 * A Keep is released only when the schedule change actually takes over the period under D34 (6.6): both the
 * anchor under the preceding versions and the new rule's anchor are on or after `effectiveFrom`. The stored
 * date being on or after `effectiveFrom` is not enough (D38).
 */
describe("§6.7a Keep release follows the D34 takeover", () => {
  const ruleChange = (rule: ScheduleRule, effectiveFrom: string): HubAction => ({ type: "updateSchedule", operationId: "op-cutoff", change: { rule }, effectiveFrom });
  const schedule = (store: StoreV3) => store.operations.find((item) => item.id === "op-cutoff")!.schedule!;
  const candidate = (store: StoreV3) => resolvePeriodKeyAnchor(schedule(store), "2026-11", store.calendar);
  // Closure 30.11.: the rule gives 20.11.; 23.11. is kept (stored anchor after every effectiveFrom used below).
  const keptCalendar = () => run(base(), closures("2026-11-30"), decide("calendar", "keep"));

  it("existing anchor before effectiveFrom, stored date after it: the new version does not take over and the Keep stays", () => {
    const kept = keptCalendar();
    // wdbme(3) gives 24.11. (≥ 21.11.), but the period's anchor under the preceding rule is 20.11. (< 21.11.).
    const after = run(kept, ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-21"));
    expect(localDateOf(get(after).anchorAt)).toBe("2026-11-23");
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: NOV_20, version: { effectiveFrom: "2026-01-01" } });
    expect(get(after)).toBe(get(kept)); // no release, no re-suggestion of the kept date, nothing logged
    expect(activeKeep(get(after))).toEqual(activeKeep(get(kept)));
  });

  it("new rule's anchor before effectiveFrom (6.6 example): no release event, no suggestion, the Keep stays", () => {
    const kept = keptCalendar();
    // dayOfMonth(5) effective 10.11. would give 05.11.: November keeps the preceding rule (20.11. with the closure).
    const after = run(kept, ruleChange({ kind: "dayOfMonth", day: 5 }, "2026-11-10"));
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: NOV_20, version: { effectiveFrom: "2026-01-01" } });
    expect(added(kept, after)).toEqual([]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(activeKeep(get(after))).toBeDefined();
    // December is reached: its not-started occurrence follows the new rule.
    expect(localDateOf(get(after, DEC).anchorAt)).not.toBe(localDateOf(get(kept, DEC).anchorAt));
  });

  it("an unrelated calendar change after a schedule change that did not take over: suppressed once, logged with the original Keep", () => {
    const kept = keptCalendar();
    const keptAt = get(kept).history.at(-1)!.at;
    const unaffected = run(kept, ruleChange({ kind: "dayOfMonth", day: 5 }, "2026-11-10"));
    const later = run(unaffected, closures("2026-11-30", "2026-12-15"));
    expect(added(unaffected, later)).toEqual([
      expect.objectContaining({ kind: "drift-suppressed", detail: { source: "calendar", suggested: NOV_20, anchorAt: ANCHOR, keptAt, keptSource: "calendar" } }),
    ]);
    expect(drifts(get(later))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    // The same calendar again is no change: nothing more is logged.
    expect(get(run(later, closures("2026-11-30", "2026-12-15")))).toBe(get(later));
  });

  it("both anchors on or after effectiveFrom (boundary: equal): the new version takes over and the Keep is released", () => {
    const kept = keptCalendar();
    const keptAt = get(kept).history.at(-1)!.at;
    // Preceding rule 20.11. = effectiveFrom; wdbme(3) with the closure: L 27.11., back 26., 25., 24.
    const after = run(kept, ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-20"));
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: NOV_24, version: { effectiveFrom: "2026-11-20" } });
    expect(added(kept, after)).toEqual([
      expect.objectContaining({ kind: "drift-keep-released", detail: { source: "calendar", suggested: NOV_20, keptAt, reason: "schedule-changed" } }),
      expect.objectContaining({ kind: "drift-suggested", detail: { source: "schedule", anchorAt: ANCHOR, suggested: NOV_24 } }),
    ]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_24, calendarDrift: undefined });
    expect(activeKeep(get(after))).toBeUndefined();
  });

  it("a takeover that gives exactly the kept date still releases the Keep and suggests it", () => {
    const kept = keptCalendar();
    const after = run(kept, ruleChange({ kind: "dayOfMonth", day: 20 }, "2026-11-20"));
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: NOV_20, version: { effectiveFrom: "2026-11-20" } });
    expect(added(kept, after).map((event) => [event.kind, event.detail.source, event.detail.suggested])).toEqual([
      ["drift-keep-released", "calendar", NOV_20],
      ["drift-suggested", "schedule", NOV_20],
    ]);
    expect(activeKeep(get(after))).toBeUndefined();
  });

  it("a change that replaces the version governing the period reaches it, although the new version does not take over", () => {
    // v1 (wdbme 3, from 20.11.) takes over November: 25.11. is suggested and kept.
    const kept = run(base(), ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-20"), decide("schedule", "keep"));
    expect(activeKeep(get(kept))).toMatchObject({ source: "schedule", suggested: NOV_25 });
    // From 15.11. replaces v1; dayOfMonth(5) cannot take over November, which falls back to the original rule (23.11.).
    const after = run(kept, ruleChange({ kind: "dayOfMonth", day: 5 }, "2026-11-15"));
    expect(schedule(after).versions.map((version) => version.effectiveFrom)).toEqual(["2026-01-01", "2026-11-15"]);
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: ANCHOR, version: { effectiveFrom: "2026-01-01" } });
    expect(added(kept, after)).toEqual([
      expect.objectContaining({ kind: "drift-keep-released", detail: expect.objectContaining({ source: "schedule", suggested: NOV_25, reason: "schedule-changed" }) }),
    ]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(activeKeep(get(after))).toBeUndefined();
    // Unlike a calendar recalculation, which never releases a Keep, the release is final: a later calendar change
    // that gives the formerly kept 25.11. again (seven-day week: L 30.11., back 29., 28., 27., 26., 25.) is
    // suggested, not suppressed.
    const later = run(after, { type: "updateCalendar", change: { workingWeek: [1, 2, 3, 4, 5, 6, 7] } });
    expect(added(after, later)).toEqual([expect.objectContaining({ kind: "drift-suggested", detail: { source: "calendar", anchorAt: ANCHOR, suggested: NOV_25 } })]);
  });

  /*
   * D40: reach is decided by D34 alone. With a six-day week the original rule gives 24.11. (L 30.11., back
   * 28., 27., 26., 25., 24.), so the stored 23.11. is before effectiveFrom 24.11. while the period's anchor
   * under the preceding rule is not. wdbme(3) gives 26.11. (L 30.11., back 28., 27., 26.): a takeover.
   */
  const sixDayWeek: HubAction = { type: "updateCalendar", change: { workingWeek: [1, 2, 3, 4, 5, 6] } };
  const NOV_26 = "2026-11-26T11:00:00.000Z";

  it("D40: a takeover reaches a started occurrence whose stored date is before effectiveFrom; its stale suggestion is replaced", () => {
    const calendared = run(base(), sixDayWeek);
    expect(drifts(get(calendared))).toEqual({ scheduleDrift: undefined, calendarDrift: NOV_24 });
    const after = run(calendared, ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-24"));
    expect(candidate(after)).toMatchObject({ ok: true, anchorAt: NOV_26, version: { effectiveFrom: "2026-11-24" } });
    expect(added(calendared, after).map((event) => [event.kind, event.detail.source, event.detail.suggested, event.detail.reason])).toEqual([
      ["drift-suggestion-cleared", "calendar", NOV_24, "superseded"],
      ["drift-suggested", "schedule", NOV_26, undefined],
    ]);
    // Apply uses the latest candidate, never the stale one.
    expect(get(run(after, decide("schedule", "apply"))).anchorAt).toBe(NOV_26);
  });

  it("D40: the same takeover releases a Keep made against the preceding rule", () => {
    const kept = run(base(), sixDayWeek, decide("calendar", "keep"));
    const after = run(kept, ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-24"));
    expect(added(kept, after).map((event) => [event.kind, event.detail.source, event.detail.suggested])).toEqual([
      ["drift-keep-released", "calendar", NOV_24],
      ["drift-suggested", "schedule", NOV_26],
    ]);
  });

  it("history ids stay unique and events are never duplicated across these sequences", () => {
    const store = run(
      keptCalendar(),
      ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-21"),
      ruleChange({ kind: "dayOfMonth", day: 5 }, "2026-11-10"),
      closures("2026-11-30", "2026-12-15"),
      ruleChange({ kind: "workingDaysBeforeMonthEnd", n: 3 }, "2026-11-20"),
    );
    const ids = get(store).history.map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(kinds(get(store)).filter((kind) => kind === "drift-keep-released")).toHaveLength(1);
    expect(kinds(get(store)).filter((kind) => kind === "drift-suppressed")).toHaveLength(1);
    expect([get(store).scheduleDrift, get(store).calendarDrift].filter(Boolean)).toHaveLength(1);
  });
});

/**
 * Periods the applicable rule cannot place (D39). Generation flags them and creates nothing (6.2). A stored
 * occurrence for such a period is never deleted, moved or closed automatically: it keeps its anchor until the
 * rule can place the period again, the engine keeps flagging the period, and projection never shows a second,
 * calculated occurrence for it.
 */
describe("periods the rule cannot place (D39)", () => {
  const nth = (n: number): HubAction => ({ type: "updateSchedule", operationId: "op-cutoff", change: { rule: { kind: "nthWorkingDay", n } }, effectiveFrom: "2026-11-01" });
  const JAN = "op-cutoff:2027-01";
  const ofOperation = (store: StoreV3) => store.occurrences.filter((occurrence) => occurrence.operationId === "op-cutoff");
  const flagged = (store: StoreV3) => advanceSchedule(store, NOW, CURRENT_USER_ID).issues.filter((issue) => issue.operationId === "op-cutoff");
  const projected = (store: StoreV3) => projectOccurrences(store, "2026-11-01", "2027-03-31").filter((item) => item.operationId === "op-cutoff");

  it("initial generation: an unplaceable period is flagged and not generated; placeable ones are generated and projected", () => {
    // nthWorkingDay(20). Working days in the seed calendar: 21 (Nov), 19 (Dec, closures 24. and 31.), 19 (Jan), 20 (Feb), 22 (Mar).
    const fresh = storeWith(GENERATED_AT, [recurringOperation("op-cutoff", monthlySchedule({ rule: { kind: "nthWorkingDay", n: 20 } }))]);
    const result = advanceSchedule(fresh, NOW, CURRENT_USER_ID);
    expect(result.generated.filter((id) => id.startsWith("op-cutoff:"))).toEqual([NOV]);
    expect(result.issues.filter((issue) => issue.operationId === "op-cutoff")).toEqual([
      { operationId: "op-cutoff", periodKey: "2026-12", issue: "nth-working-day-out-of-range" },
      { operationId: "op-cutoff", periodKey: "2027-01", issue: "nth-working-day-out-of-range" },
    ]);
    // Not stored, not projected: an unplaceable period never appears as a calculated date the rule cannot give.
    expect(projected(result.store).map((item) => [item.periodKey, item.anchorDate])).toEqual([["2027-02", "2027-02-26"], ["2027-03", "2027-03-26"]]);
    expect(findInvariantViolations(result.store)).toEqual([]);
    // Idempotent: the next step generates nothing and flags the same periods again.
    const again = advanceSchedule(result.store, NOW, CURRENT_USER_ID);
    expect(again.store).toBe(result.store);
    expect(again.issues.filter((issue) => issue.operationId === "op-cutoff").map((issue) => issue.periodKey)).toEqual(["2026-12", "2027-01"]);
  });

  it("a schedule change to an unplaceable rule keeps not-started occurrences as they are, flagged, and never projected twice", () => {
    const before = base();
    const after = run(before, nth(23)); // no month has 23 working days here
    expect(ofOperation(after).map((occurrence) => occurrence.id)).toEqual(ofOperation(before).map((occurrence) => occurrence.id));
    expect(get(after, DEC)).toBe(get(before, DEC)); // same anchor, tasks and history: not deleted, moved or regenerated
    expect(get(after, JAN)).toBe(get(before, JAN));
    expect(resolvePeriodKeyAnchor(after.operations.find((item) => item.id === "op-cutoff")!.schedule!, "2026-12", after.calendar)).toMatchObject({ ok: false, issue: "nth-working-day-out-of-range" });
    expect(flagged(after).map((issue) => [issue.periodKey, issue.issue])).toEqual([
      ["2026-11", "nth-working-day-out-of-range"],
      ["2026-12", "nth-working-day-out-of-range"],
      ["2027-01", "nth-working-day-out-of-range"],
    ]);
    expect(advanceSchedule(after, NOW, CURRENT_USER_ID).store).toBe(after);
    expect(projected(after)).toEqual([]);
    // The stored occurrence follows the rule again as soon as the rule can place its period.
    const placeable = run(after, nth(19));
    expect(localDateOf(get(placeable, DEC).anchorAt)).toBe("2026-12-30");
    expect(get(placeable, DEC).history).toMatchObject([{ kind: "generated", detail: { reason: "schedule-changed" } }]);
  });

  it("the engine reports every open stored occurrence the rule cannot place, with its id, also outside the horizon", () => {
    const after = run(base(), nth(23));
    expect(flagged(after)).toEqual([
      { operationId: "op-cutoff", periodKey: "2026-11", issue: "nth-working-day-out-of-range", occurrenceId: NOV },
      { operationId: "op-cutoff", periodKey: "2026-12", issue: "nth-working-day-out-of-range", occurrenceId: DEC },
      { operationId: "op-cutoff", periodKey: "2027-01", issue: "nth-working-day-out-of-range", occurrenceId: JAN },
    ]);
    // 10.12.: November (still open, carried over) is outside the horizon (December–February) but still reported.
    const december = advanceSchedule(after, "2026-12-10T09:00:00.000Z", CURRENT_USER_ID);
    const reported = december.issues.filter((issue) => issue.operationId === "op-cutoff");
    expect(reported.find((issue) => issue.periodKey === "2026-11")).toEqual({ operationId: "op-cutoff", periodKey: "2026-11", issue: "nth-working-day-out-of-range", occurrenceId: NOV });
    expect(reported.map((issue) => issue.periodKey)).toEqual([...new Set(reported.map((issue) => issue.periodKey))]); // each period once
    // A skipped occurrence is no longer linked: the horizon period is still flagged (§6.2), without an occurrence.
    const skipped = run(after, { type: "skipOccurrence", occurrenceId: NOV, reason: "Rule changed" });
    expect(flagged(skipped)[0]).toEqual({ operationId: "op-cutoff", periodKey: "2026-11", issue: "nth-working-day-out-of-range" });
    // Outside the horizon a closed or skipped occurrence is not reported at all: nothing is left to resolve.
    const decemberSkipped = advanceSchedule(skipped, "2026-12-10T09:00:00.000Z", CURRENT_USER_ID).issues;
    expect(decemberSkipped.some((issue) => issue.periodKey === "2026-11")).toBe(false);
  });

  it("an interval change that takes a stored occurrence's period off the interval keeps it and reports it", () => {
    // Interval 2 from December: counting from January 2026, December is off the interval, January 2027 on it.
    const before = base();
    const after = run(before, { type: "updateSchedule", operationId: "op-cutoff", change: { interval: 2 }, effectiveFrom: "2026-12-01" });
    expect(get(after, DEC)).toBe(get(before, DEC)); // not deleted, moved, skipped or regenerated
    expect(flagged(after)).toEqual([{ operationId: "op-cutoff", periodKey: "2026-12", issue: "interval-skip", occurrenceId: DEC }]);
    expect(projected(after).map((item) => item.periodKey)).toEqual(["2027-03"]);
  });

  it("a started occurrence with a Keep and a schedule change to an unplaceable rule: the change reaches it, the Keep is released, nothing is suggested", () => {
    const kept = run(base(), closures("2026-11-30"), decide("calendar", "keep"));
    const after = run(kept, nth(23));
    expect(added(kept, after).map((event) => [event.kind, event.detail.source, event.detail.suggested])).toEqual([["drift-keep-released", "calendar", NOV_20]]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(get(after).anchorAt).toBe(ANCHOR);
  });

  it("a calendar change that makes the rule unplaceable: started ones lose their suggestion, not-started ones keep their anchor", () => {
    const scheduled = run(base(), nth(19)); // November: scheduleDrift 26.11.; December regenerated to 30.12.
    expect(local(get(scheduled).scheduleDrift!)).toBe("2026-11-26 12:00");
    const decemberBefore = get(scheduled, DEC);
    expect(localDateOf(decemberBefore.anchorAt)).toBe("2026-12-30");
    // Closures 25.–27.11. leave 18 working days in November; 29.12. (with 24. and 31.) leaves 18 in December.
    const after = run(scheduled, closures("2026-11-25", "2026-11-26", "2026-11-27", "2026-12-24", "2026-12-29", "2026-12-31"));
    expect(added(scheduled, after)).toMatchObject([{ kind: "drift-suggestion-cleared", detail: { source: "schedule", reason: "no-valid-candidate" } }]);
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    const december = get(after, DEC);
    expect(december.anchorAt).toBe(decemberBefore.anchorAt);
    expect(december.originalAnchorAt).toBeUndefined();
    // Task due dates follow the new calendar from the kept anchor, as for a manually moved anchor (6.7).
    const due = (occurrence: Occurrence, id: string) => localDateOf(occurrence.tasks.find((task) => task.id === id)!.dueAt);
    expect([due(decemberBefore, "collect"), due(december, "collect")]).toEqual(["2026-12-18", "2026-12-17"]);
    expect(december.history).toMatchObject([{ kind: "generated", detail: { reason: "calendar-changed" } }]);
    expect(flagged(after).map((issue) => issue.periodKey)).toEqual(["2026-11", "2026-12"]);
    // Stored periods (November to January) are never projected; later ones the rule can place are.
    expect(projected(after).map((item) => item.periodKey)).toEqual(["2027-02", "2027-03"]);
    // Removing the closures restores the rule date: November is suggested again, December keeps 31.12.
    const restored = run(after, closures("2026-12-24", "2026-12-31"));
    expect(added(after, restored)).toMatchObject([{ kind: "drift-suggested", detail: { source: "calendar", suggested: get(scheduled).scheduleDrift } }]);
    expect(get(restored, DEC).anchorAt).toBe(decemberBefore.anchorAt);
    expect(due(get(restored, DEC), "collect")).toBe("2026-12-18");
  });
});

describe("closed occurrences and working hours", () => {
  it("15. closed or skipped occurrences never retain drift fields and get no drift events", () => {
    const skipped = run(base(), skip);
    const after = run(skipped, wdbme(3), closures("2026-11-30"));
    expect(get(after)).toBe(get(skipped));
    expect(drifts(get(after))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    // A store that has one anyway is rejected by validation.
    const broken: StoreV3 = { ...after, occurrences: after.occurrences.map((occurrence) => (occurrence.id === NOV ? { ...occurrence, calendarDrift: NOV_20 } : occurrence)) };
    expect(findInvariantViolations(broken)).toContain(`occurrence ${NOV}: closed occurrence with a drift suggestion`);
  });

  it("two pending suggestions at once are an invariant violation", () => {
    const store = run(base(), wdbme(3));
    const broken: StoreV3 = { ...store, occurrences: store.occurrences.map((occurrence) => (occurrence.id === NOV ? { ...occurrence, calendarDrift: NOV_20 } : occurrence)) };
    expect(findInvariantViolations(broken)).toContain(`occurrence ${NOV}: more than one pending drift suggestion`);
  });

  it("17. working-hours-only changes leave dates, drift flags and drift history unchanged", () => {
    const store = run(base(), wdbme(3));
    const after = run(store, { type: "updateCalendar", change: { workingHours: { 1: [{ start: "07:00", end: "12:00" }], 2: [{ start: "09:00", end: "11:00" }] } } });
    expect(after.occurrences).toBe(store.occurrences);
    expect(drifts(get(after))).toEqual({ scheduleDrift: NOV_25, calendarDrift: undefined });
  });

  it("not-started occurrences are regenerated, never given a suggestion", () => {
    const after = run(base(), closures());
    expect(drifts(get(after, DEC))).toEqual({ scheduleDrift: undefined, calendarDrift: undefined });
    expect(kinds(get(after, DEC))).toEqual(["generated"]);
  });
});

describe("history messages", () => {
  const context = { taskTitle: (id: string) => id, assigneeName: (ref: string) => ref, playbookTitle: (id: string) => id, formatInstant: formatDateTime };

  it("describes suggested and cleared events", () => {
    const history = get(run(base(), wdbme(3), closures("2026-11-30"))).history;
    expect(history.slice(-3).map((event) => describeHistoryEvent(event, context))).toEqual([
      "Schedule changed: the rule now gives 25.11.2026 12:00 instead of 23.11.2026 12:00. Apply or keep the current date.",
      "Schedule suggestion for 25.11.2026 12:00 withdrawn: a newer change gives another date.",
      "Calendar changed: the rule now gives 24.11.2026 12:00 instead of 23.11.2026 12:00. Apply or keep the current date.",
    ]);
  });

  it("describes suppressed and released Keep events", () => {
    const history = get(run(base(), wdbme(3), decide("schedule", "keep"), closures("2026-12-15"), wdbme(4))).history;
    expect(history.slice(-4, -1).map((event) => describeHistoryEvent(event, context))).toEqual([
      "Schedule change reviewed: kept the current date; the rule would give 25.11.2026 12:00.",
      "Calendar changed: the rule gives 25.11.2026 12:00 again, which was reviewed and kept on 10.11.2026 10:00. Not suggested again.",
      "Schedule changed: the earlier decision to keep the current date instead of 25.11.2026 12:00 no longer applies.",
    ]);
  });
});
