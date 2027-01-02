import { z } from "zod";

/**
 * F-61/F-62 boundary schemas (Slice 6 Step 7). Strict params; the
 * student is the session actor only — no student id is accepted
 * from the client, so another member's result cannot be addressed
 * (FR-121).
 */
export const studentProjectParamsSchema = z.strictObject({
  project_id: z.uuid(),
});
export type StudentProjectParams = z.infer<typeof studentProjectParamsSchema>;
