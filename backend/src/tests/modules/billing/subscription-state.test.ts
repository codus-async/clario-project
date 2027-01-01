import { SubscriptionStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  addCalendarDaysInTimezone,
  effectiveSubscriptionState,
  isManualTransitionAllowed,
} from "../../../modules/billing/subscription-state.js";

const LAGOS = "Africa/Lagos";
// 2026-11-30 23:59:59 WAT = 22:59:59 UTC.
const PERIOD_END = new Date("2026-11-30T22:59:59.000Z");

function state(
  overrides: Partial<Parameters<typeof effectiveSubscriptionState>[0]> = {},
) {
  return {
    status: SubscriptionStatus.ACTIVE,
    currentPeriodEnd: PERIOD_END,
    gracePeriodEnd: null,
    overrideGracePeriodDays: null,
    ...overrides,
  };
}

describe("effectiveSubscriptionState (FR-016)", () => {
  it("stays ACTIVE within the paid period", () => {
    const result = effectiveSubscriptionState(
      state(),
      14,
      LAGOS,
      new Date("2026-11-15T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.ACTIVE);
    expect(result.changed).toBe(false);
  });

  it("AC-F04-01: 14 grace days from 2026-11-30 23:59:59 WAT ends 2026-12-14 23:59:59 WAT", () => {
    const result = effectiveSubscriptionState(
      state(),
      14,
      LAGOS,
      new Date("2026-12-01T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.GRACE_PERIOD);
    expect(result.gracePeriodEnd?.toISOString()).toBe(
      "2026-12-14T22:59:59.000Z",
    );
    expect(result.changed).toBe(true);
  });

  it("expires after the grace end, keeping the grace timestamp", () => {
    const result = effectiveSubscriptionState(
      state({ status: SubscriptionStatus.GRACE_PERIOD }),
      14,
      LAGOS,
      new Date("2026-12-15T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.EXPIRED);
    expect(result.gracePeriodEnd?.toISOString()).toBe(
      "2026-12-14T22:59:59.000Z",
    );
  });

  it("zero grace expires immediately at period end", () => {
    const result = effectiveSubscriptionState(
      state(),
      0,
      LAGOS,
      new Date("2026-12-01T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.EXPIRED);
    expect(result.gracePeriodEnd).toBeNull();
  });

  it("per-subscription override beats the platform default", () => {
    const result = effectiveSubscriptionState(
      state({ overrideGracePeriodDays: 30 }),
      14,
      LAGOS,
      new Date("2026-12-20T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.GRACE_PERIOD);
    expect(result.effectiveGracePeriodDays).toBe(30);
    expect(result.gracePeriodEnd?.toISOString()).toBe(
      "2026-12-30T22:59:59.000Z",
    );
  });

  it("grace recalculation can extend a stored grace end (F-04 §D)", () => {
    const result = effectiveSubscriptionState(
      state({
        status: SubscriptionStatus.GRACE_PERIOD,
        gracePeriodEnd: new Date("2026-12-07T22:59:59.000Z"),
        overrideGracePeriodDays: 14,
      }),
      7,
      LAGOS,
      new Date("2026-12-05T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.GRACE_PERIOD);
    expect(result.gracePeriodEnd?.toISOString()).toBe(
      "2026-12-14T22:59:59.000Z",
    );
    expect(result.changed).toBe(true);
  });

  it("PENDING_PAYMENT, CANCELLED and EXPIRED are not clock-driven", () => {
    for (const status of [
      SubscriptionStatus.PENDING_PAYMENT,
      SubscriptionStatus.CANCELLED,
      SubscriptionStatus.EXPIRED,
    ]) {
      const result = effectiveSubscriptionState(
        state({ status }),
        14,
        LAGOS,
        new Date("2027-06-01T00:00:00.000Z"),
      );
      expect(result.status).toBe(status);
      expect(result.changed).toBe(false);
    }
  });

  it("normalises a stale GRACE_PERIOD inside an extended period to ACTIVE", () => {
    const result = effectiveSubscriptionState(
      state({
        status: SubscriptionStatus.GRACE_PERIOD,
        gracePeriodEnd: new Date("2026-12-14T22:59:59.000Z"),
      }),
      14,
      LAGOS,
      new Date("2026-11-15T00:00:00.000Z"),
    );
    expect(result.status).toBe(SubscriptionStatus.ACTIVE);
    expect(result.gracePeriodEnd).toBeNull();
  });
});

describe("addCalendarDaysInTimezone (BR-NEW-01)", () => {
  it("preserves wall-clock time across a DST transition", () => {
    // 2026-03-07 12:00 EST (UTC-5); +2 days crosses US spring-forward.
    const start = new Date("2026-03-07T17:00:00.000Z");
    const result = addCalendarDaysInTimezone(start, 2, "America/New_York");
    // 2026-03-09 12:00 EDT (UTC-4) = 16:00 UTC, not 17:00.
    expect(result.toISOString()).toBe("2026-03-09T16:00:00.000Z");
  });

  it("zero days is identity", () => {
    expect(addCalendarDaysInTimezone(PERIOD_END, 0, LAGOS).getTime()).toBe(
      PERIOD_END.getTime(),
    );
  });
});

describe("manual transitions", () => {
  it("GRACE_PERIOD is never a manual target", () => {
    for (const from of Object.values(SubscriptionStatus)) {
      expect(
        isManualTransitionAllowed(from, SubscriptionStatus.GRACE_PERIOD),
      ).toBe(false);
    }
  });

  it("allows activation/renewal and cancellation paths", () => {
    expect(
      isManualTransitionAllowed(
        SubscriptionStatus.PENDING_PAYMENT,
        SubscriptionStatus.ACTIVE,
      ),
    ).toBe(true);
    expect(
      isManualTransitionAllowed(
        SubscriptionStatus.EXPIRED,
        SubscriptionStatus.ACTIVE,
      ),
    ).toBe(true);
    expect(
      isManualTransitionAllowed(
        SubscriptionStatus.CANCELLED,
        SubscriptionStatus.EXPIRED,
      ),
    ).toBe(false);
  });
});
