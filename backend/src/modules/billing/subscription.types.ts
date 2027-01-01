import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  AssignSubscriptionBody,
  ChangeSubscriptionStatusBody,
  GraceOverrideBody,
  ListSubscriptionsQuery,
  SelectPlanBody,
  UpdateBillingProfileBody,
  UpdateGracePeriodSettingsBody,
} from "./schemas/subscription.schemas.js";
import type {
  GracePeriodSettingsWire,
  PaymentTransactionWire,
  SubscriptionWire,
} from "./subscription.serializer.js";
import type { BillingActor } from "./subscription-plan.types.js";

export type { BillingActor };

export interface ListSubscriptionsCommand {
  query: ListSubscriptionsQuery;
}
export type ListSubscriptionsResult = SubscriptionWire[];

export interface AssignSubscriptionCommand {
  institutionId: string;
  body: AssignSubscriptionBody;
  actor: BillingActor;
}
export type AssignSubscriptionResult = SubscriptionWire;

export interface ChangeSubscriptionStatusCommand {
  subscriptionId: string;
  body: ChangeSubscriptionStatusBody;
  actor: BillingActor;
}
export type ChangeSubscriptionStatusResult = SubscriptionWire;

export interface UpdateBillingProfileCommand {
  /** Platform path: resolved from the subscription id. */
  subscriptionId?: string;
  /** Institution path: the caller's own tenant. */
  institutionId?: string;
  body: UpdateBillingProfileBody;
  actor: BillingActor;
}
export type UpdateBillingProfileResult = SubscriptionWire;

export interface UpdateGracePeriodSettingsCommand {
  body: UpdateGracePeriodSettingsBody;
  actor: BillingActor;
  tenantContext: TenantContext;
}
export type UpdateGracePeriodSettingsResult = GracePeriodSettingsWire;
export type GetGracePeriodSettingsResult = GracePeriodSettingsWire;

export interface GraceOverrideCommand {
  subscriptionId: string;
  body: GraceOverrideBody;
  actor: BillingActor;
}
export type GraceOverrideResult = SubscriptionWire;

export interface GetInstitutionBillingCommand {
  institutionId: string;
}
export interface GetInstitutionBillingResult {
  subscription: SubscriptionWire | null;
  payment_history: PaymentTransactionWire[];
}

export interface SelectPlanCommand {
  institutionId: string;
  body: SelectPlanBody;
  actor: BillingActor;
}
export type SelectPlanResult = SubscriptionWire;
