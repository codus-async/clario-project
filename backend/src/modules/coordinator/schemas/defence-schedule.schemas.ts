import {
  DEFENCE_INSTRUCTIONS_MAX_LENGTH,
  DEFENCE_VENUE_MAX_LENGTH,
  DEFENCE_VENUE_MIN_LENGTH,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-49 defence scheduling request-boundary schemas (Slice 6 Step 2,
 * FR-165–FR-168). Shape only — scope fields are rejected (tenant from
 * session, programme/session from the appointment, BR-03). Lifecycle
 * gate (decision 10), session bounds, overlap rules (decision 9) and
 * state conflicts stay in the service under the lifecycle lock.
 *
 * `start_time`/`end_time` are ISO 8601 instants with an explicit
 * offset (entered in the institution timezone, FR-165/NFR-DOM, like
 * milestone deadlines) and stored UTC; `defence_date` is the
 * institution-timezone calendar date of the slot.
 */

const defenceDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "defence_date must be YYYY-MM-DD.")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "defence_date must be a real calendar date.");

const instantSchema = z.iso.datetime({ offset: true });

const venueSchema = z
  .string()
  .trim()
  .min(DEFENCE_VENUE_MIN_LENGTH)
  .max(DEFENCE_VENUE_MAX_LENGTH);

/** Blank instructions normalise to null (clearing on PATCH). */
const instructionsSchema = z
  .string()
  .trim()
  .max(DEFENCE_INSTRUCTIONS_MAX_LENGTH)
  .nullable()
  .transform((value) => (value === null || value === "" ? null : value));

/** `POST /coordinator/defence-schedules` (FR-165). */
export const createDefenceScheduleBodySchema = z.strictObject({
  project_id: z.uuid(),
  panel_id: z.uuid().nullable().default(null),
  defence_date: defenceDateSchema,
  start_time: instantSchema,
  end_time: instantSchema,
  venue_location: venueSchema,
  instructions_notes: instructionsSchema.default(null),
});
export type CreateDefenceScheduleBody = z.infer<
  typeof createDefenceScheduleBodySchema
>;

/**
 * `PATCH /coordinator/defence-schedules/{schedule_id}` (FR-167):
 * reschedule in place. At least one field; an identical patch is a
 * service-level no-op (no audit, no notification, status unchanged).
 * `panel_id: null` / `instructions_notes: null` clear those fields.
 * The project itself cannot move — `project_id` is not accepted.
 */
export const updateDefenceScheduleBodySchema = z
  .strictObject({
    panel_id: z.uuid().nullable().optional(),
    defence_date: defenceDateSchema.optional(),
    start_time: instantSchema.optional(),
    end_time: instantSchema.optional(),
    venue_location: venueSchema.optional(),
    instructions_notes: instructionsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "At least one defence schedule field must be supplied.",
      });
    }
  });
export type UpdateDefenceScheduleBody = z.infer<
  typeof updateDefenceScheduleBodySchema
>;

export const defenceScheduleIdParamsSchema = z.strictObject({
  schedule_id: z.uuid(),
});
export type DefenceScheduleIdParams = z.infer<
  typeof defenceScheduleIdParamsSchema
>;
