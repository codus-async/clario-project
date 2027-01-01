import {
  SubscriptionStatus,
  TenantStatus,
  type IANATimezone,
  type UUID,
} from "@clario/shared-contracts";

/**
 * F-01 wire serialisers (REST §3, D4/D8). Domain values are emitted
 * snake_case, matching the `/auth/*` style and the REST examples; the shared
 * `InstitutionTenantDto` remains the camelCase domain contract.
 *
 * Subscription status/capacity come from the F-03 subscription row
 * (reconciled for grace/expiry); institutions without one report honest
 * `null`s. `active_user_count` is supplied by the service from a real
 * `users` count.
 */

/** The `institutions` columns the F-01 serialisers read. */
export interface InstitutionRow {
  id: string;
  name: string;
  code_slug: string;
  country: string;
  timezone_iana: string;
  primary_contact_name: string;
  primary_contact_email: string;
  primary_contact_phone: string | null;
  account_status: string;
  created_at: Date;
}

/** Extra `institutions` columns only the detail view exposes. */
export interface InstitutionDetailRow extends InstitutionRow {
  status_change_reason: string | null;
  termination_initiated_at: Date | null;
  updated_at: Date;
}

/** Aggregate structural counts; no academic content (FR-023). */
export interface InstitutionStructureCounts {
  faculty_count: number;
  department_count: number;
  programme_count: number;
}

/** Wire shape of one tenant row for the F-01 list responses. */
export interface InstitutionTenantWire {
  id: UUID;
  name: string;
  code_slug: string;
  country: string;
  timezone_iana: IANATimezone;
  primary_contact_name: string;
  primary_contact_email: string;
  primary_contact_phone: string | null;
  account_status: TenantStatus;
  subscription_status: SubscriptionStatus | null;
  active_user_count: number;
  max_user_capacity: number | null;
  created_at_utc: string;
}

/**
 * `GET /platform/institutions/{id}` wire shape: the list row plus operational
 * metadata and aggregate structure counts. `subscription` summarises the
 * F-03 row or is an explicit `null`; no academic records are ever included
 * (FR-023, SEC-15).
 */
export interface InstitutionSubscriptionSummaryWire {
  id: UUID;
  plan_id: UUID;
  subscription_status: SubscriptionStatus;
  contracted_price_kobo: number;
  contracted_max_users: number;
  current_period_end_utc: string | null;
  grace_period_end_utc: string | null;
}

export interface InstitutionDetailWire extends InstitutionTenantWire {
  subscription: InstitutionSubscriptionSummaryWire | null;
  structure: InstitutionStructureCounts;
  status_change_reason: string | null;
  termination_initiated_at_utc: string | null;
  updated_at_utc: string;
}

/** `GET /platform/institutions` wire shape (D8). */
export interface InstitutionTenantListWire {
  items: InstitutionTenantWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

export interface InstitutionTenantSerialisationInput {
  activeUserCount: number;
  subscriptionStatus?: SubscriptionStatus | null;
  maxUserCapacity?: number | null;
}

export function serializeInstitutionTenant(
  institution: InstitutionRow,
  input: InstitutionTenantSerialisationInput,
): InstitutionTenantWire {
  return {
    id: institution.id,
    name: institution.name,
    code_slug: institution.code_slug,
    country: institution.country,
    timezone_iana: institution.timezone_iana as IANATimezone,
    primary_contact_name: institution.primary_contact_name,
    primary_contact_email: institution.primary_contact_email,
    primary_contact_phone: institution.primary_contact_phone,
    account_status: institution.account_status as TenantStatus,
    subscription_status: input.subscriptionStatus ?? null,
    active_user_count: input.activeUserCount,
    max_user_capacity: input.maxUserCapacity ?? null,
    created_at_utc: institution.created_at.toISOString(),
  };
}

export function serializeInstitutionDetail(
  institution: InstitutionDetailRow,
  input: {
    activeUserCount: number;
    structure: InstitutionStructureCounts;
    subscription?: InstitutionSubscriptionSummaryWire | null;
  },
): InstitutionDetailWire {
  return {
    ...serializeInstitutionTenant(institution, {
      activeUserCount: input.activeUserCount,
      subscriptionStatus: input.subscription?.subscription_status ?? null,
      maxUserCapacity: input.subscription?.contracted_max_users ?? null,
    }),
    subscription: input.subscription ?? null,
    structure: input.structure,
    status_change_reason: institution.status_change_reason,
    termination_initiated_at_utc:
      institution.termination_initiated_at === null
        ? null
        : institution.termination_initiated_at.toISOString(),
    updated_at_utc: institution.updated_at.toISOString(),
  };
}

export function toInstitutionListWire(
  items: InstitutionTenantWire[],
  meta: CursorPageMetaWire,
): InstitutionTenantListWire {
  return { items, ...meta };
}

/** Wire cursor meta (D8): the shared helper's camelCase fields, snake_cased. */
export interface CursorPageMetaWire {
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

/**
 * Cursor is the last row's institution id; the directory is ordered
 * `created_at DESC, id DESC` and the repository resolves the cursor row's sort
 * key. Ids are UUIDs, so lower-casing is a stable normalisation.
 */
export function encodeInstitutionCursor(institutionId: string): string {
  return institutionId.toLowerCase();
}

export function decodeInstitutionCursor(cursor: string): string {
  return cursor.trim().toLowerCase();
}

export function toCursorPageMeta(
  lastRowId: string | null,
  hasMore: boolean,
  limit: number,
): CursorPageMetaWire {
  return {
    next_cursor:
      hasMore && lastRowId !== null ? encodeInstitutionCursor(lastRowId) : null,
    has_more: hasMore,
    limit,
  };
}
