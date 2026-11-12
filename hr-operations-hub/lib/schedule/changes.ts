/**
 * Schedule changes (§6.6), work-calendar changes (§6.7) and drift decisions.
 *
 * Snapshot rule (§4.3): started, closed and skipped occurrences are never regenerated. Only not-started
 * occurrences are recalculated; a started occurrence whose rule now gives another date gets a drift
 * suggestion that the user applies or keeps.
 *
 * Drift lifecycle: an occurrence has at most one pending suggestion (`scheduleDrift` or `calendarDrift`). Every
 * schedule or calendar change recalculates the candidate from the currently effective schedule and the current
 * calendar together; the user always decides on the latest valid candidate. Creating, replacing and clearing a
 * suggestion is logged (`drift-suggested`, `drift-suggestion-cleared`); recalculating to the same candidate
 * logs nothing. Move, close and skip are rejected while a suggestion is pending (reducer).
 *
 * Keep (§6.7a): a kept candidate is not suggested again by later calendar recalculations, and each such
 * suppression is logged (`drift-suppressed`). A schedule change that reaches the occurrence's period under
 * D34 releases the Keep (`drift-keep-released`) and is always evaluated afresh (D38); one that leaves the
 * period on the preceding rule leaves the occurrence and its Keep alone.
 *
 * Pure: every function returns a new store and throws a `DomainError` for an invalid change.
 */
import { isIsoDate } from "../calendar/dates";
import { affectsWorkingDays, calendarProblems } from "../calendar/work-calendar";
import { DomainError } from "../domain/errors";
import { findPlaybook, historyEvent, instantiateOccurrence, isClosed, isNotStarted, isTaskResolved, resolveDueAt } from "../domain/occurrence";
import type {
  HistoryDetail,
  ISODate,
  ISODateTime,
  Occurrence,
  Operation,
  Playbook,
  PublicHoliday,
  Schedule,
  ScheduleVersion,
  StoreV3,
  WorkCalendar,
} from "../domain/types";
import { applicableVersion, resolvePeriodKeyAnchor, scheduleProblems, scheduleVersions, type PeriodAnchor } from "./rules";

export interface ChangeContext {
  now: ISODateTime;
  actorId: string;
}

export type ScheduleChange = Partial<Pick<Schedule, "rule" | "time" | "interval" | "weekendShift" | "anchorPeriodOffset">>;

export type CalendarChange = Partial<Pick<WorkCalendar, "workingWeek" | "workingHours" | "publicHolidays" | "companyClosures">>;

export type DriftKind = "calendar" | "schedule";

const driftField = (kind: DriftKind): "calendarDrift" | "scheduleDrift" => (kind === "calendar" ? "calendarDrift" : "scheduleDrift");

/** Why a pending suggestion was withdrawn. */
export const DRIFT_CLEAR_REASONS = ["superseded", "no-longer-different", "no-valid-candidate", "kept-earlier"] as const;
export type DriftClearReason = (typeof DRIFT_CLEAR_REASONS)[number];

/** The pending drift suggestion of an occurrence, if any. */
export function pendingDrift(occurrence: Occurrence): { kind: DriftKind; suggested: ISODateTime } | undefined {
  if (occurrence.scheduleDrift) return { kind: "schedule", suggested: occurrence.scheduleDrift };
  if (occurrence.calendarDrift) return { kind: "calendar", suggested: occurrence.calendarDrift };
  return undefined;
}

/** A Keep decision that still suppresses its candidate (§6.7a). */
export interface ActiveKeep {
  source: DriftKind;
  suggested: ISODateTime;
  keptAt: ISODateTime;
}

/**
 * The latest Keep decision while it still applies (§6.7a). It ends with an Apply (`calendar-drift-applied`, or
 * `moved` for a schedule change) and with a schedule change that reaches the occurrence's period
 * (`drift-keep-released`, D38).
 */
export function activeKeep(occurrence: Pick<Occurrence, "history">): ActiveKeep | undefined {
  for (let index = occurrence.history.length - 1; index >= 0; index -= 1) {
    const event = occurrence.history[index];
    if (event.kind === "drift-kept") {
      return { source: event.detail.source === "schedule" ? "schedule" : "calendar", suggested: String(event.detail.suggested), keptAt: event.at };
    }
    if (event.kind === "calendar-drift-applied" || event.kind === "drift-keep-released" || (event.kind === "moved" && event.detail.reason === "schedule-changed")) return undefined;
  }
  return undefined;
}

/**
 * A schedule change that reaches a started occurrence's period (D34, D38) is a new, deliberate decision: an
 * earlier Keep no longer suppresses candidates. The release is logged once (`drift-keep-released`); nothing is
 * logged without a Keep. Callers check that the change reaches the period first.
 */
function releaseKeep(occurrence: Occurrence, ctx: ChangeContext): Occurrence {
  const keep = activeKeep(occurrence);
  if (!keep) return occurrence;
  const detail: HistoryDetail = { source: keep.source, suggested: keep.suggested, keptAt: keep.keptAt, reason: "schedule-changed" };
  return { ...occurrence, history: [...occurrence.history, historyEvent(occurrence, "drift-keep-released", ctx.now, ctx.actorId, detail)] };
}

/**
 * Reconciles the pending suggestion of a started occurrence with the latest candidate (§6.6, §6.7, §6.7a).
 * - Candidate equals the current anchor, or the rule date a manual move came from: no suggestion.
 * - Calendar recalculation whose candidate equals an active Keep: not suggested again. A pending suggestion
 *   is withdrawn (`drift-suggestion-cleared`, reason `kept-earlier`) and the suppression is logged
 *   (`drift-suppressed`). Schedule changes are never suppressed: they release the Keep first.
 * - Same candidate as the pending one: unchanged, nothing logged (whatever its source).
 * - Otherwise the pending suggestion is cleared (logged with its reason) and the new one set (logged).
 */
function reconcileDrift(occurrence: Occurrence, candidate: PeriodAnchor | null, source: DriftKind, ctx: ChangeContext): Occurrence {
  const pending = pendingDrift(occurrence);
  const keep = source === "calendar" ? activeKeep(occurrence) : undefined;
  let target: ISODateTime | undefined;
  let suppressed: ISODateTime | undefined;
  let reason: DriftClearReason;
  if (!candidate?.ok) reason = "no-valid-candidate";
  else if (candidate.anchorAt === occurrence.anchorAt || candidate.anchorAt === occurrence.originalAnchorAt) reason = "no-longer-different";
  else if (keep && candidate.anchorAt === keep.suggested) {
    reason = "kept-earlier";
    suppressed = candidate.anchorAt;
  } else {
    target = candidate.anchorAt;
    reason = "superseded";
  }
  if (!suppressed && target === pending?.suggested) return occurrence;

  let next = occurrence;
  if (pending && target !== pending.suggested) {
    const cleared = without(next, driftField(pending.kind));
    next = { ...cleared, history: [...next.history, historyEvent(next, "drift-suggestion-cleared", ctx.now, ctx.actorId, { source: pending.kind, suggested: pending.suggested, anchorAt: occurrence.anchorAt, reason })] };
  }
  if (suppressed && keep) {
    const detail: HistoryDetail = { source, suggested: suppressed, anchorAt: occurrence.anchorAt, keptAt: keep.keptAt, keptSource: keep.source };
    next = { ...next, history: [...next.history, historyEvent(next, "drift-suppressed", ctx.now, ctx.actorId, detail)] };
  }
  if (target) {
    next = { ...next, [driftField(source)]: target, history: [...next.history, historyEvent(next, "drift-suggested", ctx.now, ctx.actorId, { source, anchorAt: occurrence.anchorAt, suggested: target })] };
  }
  return next;
}

function without<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * Due dates of unresolved tasks recalculated for a new anchor (§6.5 move semantics). Resolved tasks keep
 * theirs. A task without a template in the playbook keeps its distance to the anchor.
 */
export function rescheduleTasks(occurrence: Occurrence, playbook: Playbook | undefined, anchorAt: ISODateTime, calendar: WorkCalendar): Occurrence["tasks"] {
  const delta = new Date(anchorAt).getTime() - new Date(occurrence.anchorAt).getTime();
  return occurrence.tasks.map((task) => {
    if (isTaskResolved(task)) return task;
    const template = playbook?.tasks.find((item) => item.id === task.id);
    const dueAt = template ? resolveDueAt(anchorAt, template, calendar) : new Date(new Date(task.dueAt).getTime() + delta).toISOString();
    return { ...task, dueAt };
  });
}

/** A not-started occurrence regenerated from its operation and playbook with a new anchor and/or calendar. */
function regenerate(occurrence: Occurrence, operation: Operation, playbook: Playbook, anchorAt: ISODateTime, calendar: WorkCalendar, ctx: ChangeContext, reason: string): Occurrence {
  return instantiateOccurrence({
    operation,
    playbook,
    periodKey: occurrence.periodKey,
    anchorAt,
    location: occurrence.eventDetails?.location,
    calendar,
    now: ctx.now,
    actorId: ctx.actorId,
    generatedDetail: { reason },
  });
}

const sameTimeline = (a: Occurrence, b: Occurrence) =>
  a.anchorAt === b.anchorAt && a.tasks.length === b.tasks.length && a.tasks.every((task, index) => task.dueAt === b.tasks[index].dueAt);

// ---------------------------------------------------------------------------
// §6.6 Schedule change
// ---------------------------------------------------------------------------

/** The schedule after a change effective from `effectiveFrom`, with a new `ScheduleVersion`. */
export function scheduleWithChange(schedule: Schedule, change: ScheduleChange, effectiveFrom: ISODate): Schedule {
  if (!isIsoDate(effectiveFrom)) throw new DomainError("invalid-date", effectiveFrom);
  const next = { ...schedule, ...structuredClone(change) };
  const version: ScheduleVersion = {
    effectiveFrom,
    frequency: next.frequency,
    interval: next.interval,
    rule: next.rule,
    anchorPeriodOffset: next.anchorPeriodOffset,
    time: next.time,
    weekendShift: next.weekendShift,
  };
  // A change effective on or before an earlier version's date replaces that version.
  const versions = [...scheduleVersions(schedule).filter((item) => item.effectiveFrom < effectiveFrom), version];
  const result: Schedule = { ...next, versions };
  const problems = scheduleProblems(result);
  if (problems.length) throw new DomainError("invalid-schedule", problems.join(", "));
  return result;
}

/**
 * Whether a schedule change reaches a period (D34, D38, D40): the new version takes over the period (both the
 * anchor under the preceding versions and the new rule's anchor are on or after `effectiveFrom`), or the
 * change replaced the version that governed the period, so another version governs it now. Both are decided
 * on the anchors under the current calendar, never on the stored date: a stored date on or after
 * `effectiveFrom` does not mean the period is reached, and one before it does not mean it is not.
 */
function reachesPeriod(before: Schedule, after: Schedule, effectiveFrom: ISODate, key: string, calendar: WorkCalendar): boolean {
  const governing = applicableVersion(after, key, calendar);
  if (!governing) return false;
  return governing.effectiveFrom === effectiveFrom || governing.effectiveFrom !== applicableVersion(before, key, calendar)?.effectiveFrom;
}

/**
 * Applies a schedule change (§6.6):
 * - closed and skipped occurrences, and occurrences whose period the change does not reach (D34, D38, D40):
 *   untouched, an active Keep included;
 * - reached, not-started occurrences: regenerated with the version that now applies (or kept as they are
 *   when it cannot place the period, D39);
 * - reached, started occurrences: kept; an active Keep is released and the suggestion is reconciled with the
 *   new candidate.
 * Later periods are generated with the new rule by the next engine step.
 */
export function applyScheduleChange(store: StoreV3, operationId: string, change: ScheduleChange, effectiveFrom: ISODate, ctx: ChangeContext): { store: StoreV3; touched: string[] } {
  const operation = store.operations.find((item) => item.id === operationId);
  if (!operation) throw new DomainError("operation-not-found", operationId);
  if (!operation.schedule) throw new DomainError("not-recurring", operationId);
  const previous = operation.schedule;
  const schedule = scheduleWithChange(previous, change, effectiveFrom);
  const updated: Operation = { ...operation, schedule };
  const playbook = findPlaybook(store, operation.playbookId, operation.playbookVersion);
  const touched: string[] = [];

  const occurrences = store.occurrences.map((occurrence) => {
    if (occurrence.operationId !== operationId || isClosed(occurrence)) return occurrence;
    // A change that does not reach the period (D34, D38, D40) leaves the occurrence, and an active Keep, as they
    // are. Reach is decided on the period's anchors under the current calendar, never on the stored date alone.
    if (!reachesPeriod(previous, schedule, effectiveFrom, occurrence.periodKey, store.calendar)) return occurrence;
    const anchor = resolvePeriodKeyAnchor(schedule, occurrence.periodKey, store.calendar);
    if (isNotStarted(occurrence)) {
      // A period the applicable rule cannot place (rule issue, off the interval) keeps its occurrence as it
      // is: never deleted, moved or closed automatically (D39). The engine reports it as an issue.
      if (!anchor?.ok || !playbook || anchor.anchorAt === occurrence.anchorAt) return occurrence;
      touched.push(occurrence.id);
      return regenerate(occurrence, updated, playbook, anchor.anchorAt, store.calendar, ctx, "schedule-changed");
    }
    // A deliberate schedule change that reaches the period is never suppressed by an earlier Keep (§6.7a).
    const next = reconcileDrift(releaseKeep(occurrence, ctx), anchor, "schedule", ctx);
    if (next !== occurrence) touched.push(occurrence.id);
    return next;
  });

  return {
    store: { ...store, modified: true, operations: store.operations.map((item) => (item.id === operationId ? updated : item)), occurrences },
    touched,
  };
}

// ---------------------------------------------------------------------------
// §6.7 Work-calendar change
// ---------------------------------------------------------------------------

/**
 * The calendar after a change. A holiday keeps its `verified` flag only when the same date and name were
 * already verified; new or edited entries are unverified (§6.1: verification is an explicit, separate step).
 */
export function calendarWithChange(calendar: WorkCalendar, change: CalendarChange, now: ISODateTime): WorkCalendar {
  const next: WorkCalendar = { ...calendar, ...structuredClone(change), updatedAt: now };
  if (change.publicHolidays) {
    const verified = new Set(calendar.publicHolidays.filter((holiday) => holiday.verified).map((holiday) => `${holiday.date}|${holiday.name}`));
    next.publicHolidays = change.publicHolidays
      .map((holiday): PublicHoliday => ({ ...holiday, verified: verified.has(`${holiday.date}|${holiday.name}`) }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
  if (change.companyClosures) next.companyClosures = [...next.companyClosures].sort((a, b) => a.date.localeCompare(b.date));
  if (change.workingWeek) next.workingWeek = [...next.workingWeek].sort((a, b) => a - b);
  const problems = calendarProblems(next);
  if (problems.length) throw new DomainError("invalid-calendar", problems.join(", "));
  return next;
}

/**
 * Applies a work-calendar change (§6.7):
 * - working hours only: dates are not recalculated (§6.1a, T21);
 * - not-started occurrences: anchor (from the rule, unless moved manually) and task due dates recalculated;
 * - started recurring occurrences: their suggestion is reconciled with the new candidate;
 * - closed and skipped occurrences: never recalculated.
 */
export function applyCalendarChange(store: StoreV3, change: CalendarChange, ctx: ChangeContext): { store: StoreV3; touched: string[] } {
  const calendar = calendarWithChange(store.calendar, change, ctx.now);
  const touched: string[] = [];
  if (!affectsWorkingDays(store.calendar, calendar)) return { store: { ...store, modified: true, calendar }, touched };
  const operations = new Map(store.operations.map((operation) => [operation.id, operation] as const));

  const occurrences = store.occurrences.map((occurrence) => {
    const operation = operations.get(occurrence.operationId);
    if (!operation || isClosed(occurrence)) return occurrence;
    const ruleAnchor = operation.schedule ? resolvePeriodKeyAnchor(operation.schedule, occurrence.periodKey, calendar) : null;
    if (isNotStarted(occurrence)) {
      const playbook = findPlaybook(store, occurrence.playbookId, occurrence.playbookVersion);
      if (!playbook) return occurrence;
      const anchorAt = !occurrence.originalAnchorAt && ruleAnchor?.ok ? ruleAnchor.anchorAt : occurrence.anchorAt;
      const regenerated = regenerate(occurrence, operation, playbook, anchorAt, calendar, ctx, "calendar-changed");
      if (sameTimeline(regenerated, occurrence)) return occurrence;
      touched.push(occurrence.id);
      // A manually moved anchor stays moved; the rule date it came from is kept.
      return occurrence.originalAnchorAt ? { ...regenerated, originalAnchorAt: occurrence.originalAnchorAt } : regenerated;
    }
    if (!operation.schedule) return occurrence;
    const next = reconcileDrift(occurrence, ruleAnchor, "calendar", ctx);
    if (next !== occurrence) touched.push(occurrence.id);
    return next;
  });

  return { store: { ...store, modified: true, calendar, occurrences }, touched };
}

// ---------------------------------------------------------------------------
// Drift decisions
// ---------------------------------------------------------------------------

/**
 * Apply: moves the anchor to the suggested date with the move semantics of §6.5 (unresolved tasks get new
 * due dates) and logs `calendar-drift-applied` (calendar) or `moved` (schedule). Keep: clears the suggestion
 * without moving and logs `drift-kept`.
 */
export function decideDrift(store: StoreV3, occurrenceId: string, kind: DriftKind, decision: "apply" | "keep", ctx: ChangeContext): StoreV3 {
  const occurrence = store.occurrences.find((item) => item.id === occurrenceId);
  if (!occurrence) throw new DomainError("occurrence-not-found", occurrenceId);
  if (isClosed(occurrence)) throw new DomainError("occurrence-closed", occurrenceId);
  const field = driftField(kind);
  const suggested = occurrence[field];
  if (!suggested) throw new DomainError("no-drift", occurrenceId);
  const base = without(occurrence, field);

  let next: Occurrence;
  if (decision === "keep") {
    next = { ...base, history: [...occurrence.history, historyEvent(occurrence, "drift-kept", ctx.now, ctx.actorId, { source: kind, suggested, anchorAt: occurrence.anchorAt })] };
  } else {
    const playbook = findPlaybook(store, occurrence.playbookId, occurrence.playbookVersion);
    const detail: HistoryDetail = kind === "calendar" ? { from: occurrence.anchorAt, to: suggested } : { from: occurrence.anchorAt, to: suggested, reason: "schedule-changed" };
    // The anchor now equals the rule date, so there is no manual move left to remember.
    const moved = without(base, "originalAnchorAt");
    next = {
      ...moved,
      anchorAt: suggested,
      tasks: rescheduleTasks(occurrence, playbook, suggested, store.calendar),
      history: [...occurrence.history, historyEvent(occurrence, kind === "calendar" ? "calendar-drift-applied" : "moved", ctx.now, ctx.actorId, detail)],
    };
  }
  return { ...store, modified: true, occurrences: store.occurrences.map((item) => (item.id === occurrenceId ? next : item)) };
}
