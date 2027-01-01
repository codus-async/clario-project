import { SubscriptionStatus } from "@clario/shared-contracts";

/**
 * F-03/F-04 subscription lifecycle state machine (FR-010–FR-017).
 *
 * Stored statuses: `PENDING_PAYMENT`, `ACTIVE`, `GRACE_PERIOD`, `EXPIRED`,
 * `CANCELLED`. `GRACE_PERIOD` and the `ACTIVE -> EXPIRED` fall-through are
 * **time-driven** (FR-016): when an active subscription passes its
 * `current_period_end` without renewal it enters grace for the effective
 * grace days (per-subscription override, else the platform default of 14),
 * or expires immediately when the effective grace is zero. This module is
 * pure: it computes the effective state for an instant; persistence (with
 * audit + outbox) lives in `subscription-reconcile.ts`.
 *
 * Grace is measured in **calendar days in the institution's timezone**
 * (BR-NEW-01, AC-F04-01): a period ending 2026-11-30 23:59:59 WAT with 14
 * grace days ends grace at 2026-12-14 23:59:59 WAT, preserving the local
 * wall-clock time across any UTC-offset change in between.
 */

export interface SubscriptionStateInput {
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  gracePeriodEnd: Date | null;
  overrideGracePeriodDays: number | null;
}

export interface EffectiveSubscriptionState {
  status: SubscriptionStatus;
  /** Grace end for the effective state; null outside grace/expired-after-grace. */
  gracePeriodEnd: Date | null;
  effectiveGracePeriodDays: number;
  /** True when the effective state differs from the stored row. */
  changed: boolean;
}

export const DEFAULT_GRACE_PERIOD_DAYS = 14;
export const MIN_GRACE_PERIOD_DAYS = 0;
export const MAX_GRACE_PERIOD_DAYS = 90;

export function effectiveGracePeriodDays(
  overrideGracePeriodDays: number | null,
  platformDefaultGracePeriodDays: number,
): number {
  return overrideGracePeriodDays ?? platformDefaultGracePeriodDays;
}

/**
 * Adds calendar days to an instant preserving the local wall-clock time in
 * `timeZone`. Implemented with `Intl` parts + a fixed-point offset solve so
 * DST transitions (not present in Africa/Lagos, but institutions may
 * configure other IANA zones) keep the local time instead of drifting by
 * the offset delta.
 */
export function addCalendarDaysInTimezone(
  instant: Date,
  days: number,
  timeZone: string,
): Date {
  if (days === 0) {
    return new Date(instant.getTime());
  }
  const parts = zonedParts(instant, timeZone);
  // Target wall-clock time expressed as if it were UTC.
  const wallAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day + days,
    parts.hour,
    parts.minute,
    parts.second,
    instant.getMilliseconds(),
  );
  // Solve instant = wallAsUtc - offset(instant) by fixed-point iteration;
  // the offset only changes at DST boundaries, so this converges quickly.
  let guess = wallAsUtc - timezoneOffsetMs(instant, timeZone);
  for (let i = 0; i < 3; i += 1) {
    const next = wallAsUtc - timezoneOffsetMs(new Date(guess), timeZone);
    if (next === guess) {
      break;
    }
    guess = next;
  }
  return new Date(guess);
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") {
      values[part.type] = Number(part.value);
    }
  }
  return {
    year: values["year"] ?? 1970,
    month: values["month"] ?? 1,
    day: values["day"] ?? 1,
    hour: (values["hour"] ?? 0) % 24,
    minute: values["minute"] ?? 0,
    second: values["second"] ?? 0,
  };
}

/** UTC offset of `timeZone` at `instant`, in milliseconds (east positive). */
function timezoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant, timeZone);
  const wallAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Truncate to seconds: Intl parts carry no milliseconds.
  const instantSeconds = Math.floor(instant.getTime() / 1000) * 1000;
  return wallAsUtc - instantSeconds;
}

/**
 * Computes the effective subscription state at `now` (FR-016).
 *
 * - `PENDING_PAYMENT` / `CANCELLED`: terminal until a manual/payment action.
 * - `ACTIVE` within period (or with no period end): unchanged.
 * - `ACTIVE` past period end: `GRACE_PERIOD` until
 *   `period_end + effective_grace_days` (institution timezone), then
 *   `EXPIRED`; zero grace expires at period end.
 * - `GRACE_PERIOD`: recomputed from period end + effective grace, so a
 *   grace-settings/override change recalculates the end (F-04 §D) and can
 *   move the subscription back to `GRACE_PERIOD` from a stale `EXPIRED`
 *   only via manual renewal — stored `EXPIRED` is not auto-revived.
 * - `EXPIRED`: unchanged (renewal is an explicit action, F-67/manual).
 */
export function effectiveSubscriptionState(
  input: SubscriptionStateInput,
  platformDefaultGracePeriodDays: number,
  institutionTimezone: string,
  now: Date,
): EffectiveSubscriptionState {
  const graceDays = effectiveGracePeriodDays(
    input.overrideGracePeriodDays,
    platformDefaultGracePeriodDays,
  );

  const unchanged = (
    status: SubscriptionStatus,
    gracePeriodEnd: Date | null,
  ): EffectiveSubscriptionState => ({
    status,
    gracePeriodEnd,
    effectiveGracePeriodDays: graceDays,
    changed:
      status !== input.status ||
      (gracePeriodEnd?.getTime() ?? null) !==
        (input.gracePeriodEnd?.getTime() ?? null),
  });

  if (
    input.status === SubscriptionStatus.PENDING_PAYMENT ||
    input.status === SubscriptionStatus.CANCELLED ||
    input.status === SubscriptionStatus.EXPIRED
  ) {
    return unchanged(input.status, input.gracePeriodEnd);
  }

  // ACTIVE or GRACE_PERIOD from here.
  if (input.currentPeriodEnd === null) {
    return unchanged(input.status, input.gracePeriodEnd);
  }
  if (now.getTime() <= input.currentPeriodEnd.getTime()) {
    // Within the paid period; a stored GRACE_PERIOD here means the period
    // was extended (renewal) without clearing grace — normalise to ACTIVE.
    return unchanged(SubscriptionStatus.ACTIVE, null);
  }

  if (graceDays === 0) {
    return unchanged(SubscriptionStatus.EXPIRED, null);
  }

  const graceEnd = addCalendarDaysInTimezone(
    input.currentPeriodEnd,
    graceDays,
    institutionTimezone,
  );
  if (now.getTime() <= graceEnd.getTime()) {
    return unchanged(SubscriptionStatus.GRACE_PERIOD, graceEnd);
  }
  return unchanged(SubscriptionStatus.EXPIRED, graceEnd);
}

/**
 * Manual (platform-admin / offline-payment) transitions. `GRACE_PERIOD` is
 * never a manual target — it is entered only by the clock (FR-016).
 * Renewal/activation targets `ACTIVE` from any non-active state; the caller
 * supplies the new period.
 */
export const MANUAL_SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionStatus, readonly SubscriptionStatus[]>
> = {
  [SubscriptionStatus.PENDING_PAYMENT]: [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.CANCELLED,
  ],
  [SubscriptionStatus.ACTIVE]: [
    SubscriptionStatus.ACTIVE, // renewal / period extension
    SubscriptionStatus.EXPIRED,
    SubscriptionStatus.CANCELLED,
  ],
  [SubscriptionStatus.GRACE_PERIOD]: [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.EXPIRED,
    SubscriptionStatus.CANCELLED,
  ],
  [SubscriptionStatus.EXPIRED]: [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.CANCELLED,
  ],
  [SubscriptionStatus.CANCELLED]: [SubscriptionStatus.ACTIVE],
};

export function isManualTransitionAllowed(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): boolean {
  return MANUAL_SUBSCRIPTION_TRANSITIONS[from].includes(to);
}
