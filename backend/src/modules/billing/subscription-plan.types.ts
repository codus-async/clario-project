import type { RoleCode } from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  CreateSubscriptionPlanBody,
  UpdateSubscriptionPlanBody,
} from "./schemas/subscription-plan.schemas.js";
import type { SubscriptionPlanWire } from "./subscription-plan.serializer.js";

/** The authenticated actor a platform plan operation is attributed to. */
export interface BillingActor {
  userId: string;
  activeRole: RoleCode;
  /** Source IP as seen by the API, or `null` when unavailable (audit column). */
  ip: string | null;
}

/** `POST /platform/subscription-plans` input (FR-007). */
export interface CreateSubscriptionPlanCommand {
  body: CreateSubscriptionPlanBody;
  actor: BillingActor;
  tenantContext: TenantContext;
}

export type CreateSubscriptionPlanResult = SubscriptionPlanWire;

/** `PATCH /platform/subscription-plans/{plan_id}` input (FR-008, FR-009). */
export interface UpdateSubscriptionPlanCommand {
  planId: string;
  body: UpdateSubscriptionPlanBody;
  actor: BillingActor;
  tenantContext: TenantContext;
}

export type UpdateSubscriptionPlanResult = SubscriptionPlanWire;

export type ListSubscriptionPlansResult = SubscriptionPlanWire[];
