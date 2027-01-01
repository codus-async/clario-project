import { SubscriptionStatus, TenantStatus } from "@clario/shared-contracts";

import { Prisma, type role_code_enum, type tenant_status_enum } from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import {
  applyTenantContext,
  type TenantContext,
} from "../../infrastructure/database/tenant-transaction.js";
import {
  generateSingleUseToken,
  hashSingleUseToken,
} from "../auth/auth.token.js";
import { INSTITUTION_ONBOARDING_INVITATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import {
  getGraceSettings,
  reconcileSubscription,
} from "../billing/subscription-reconcile.js";
import type { PlatformDependencies } from "./deps.js";
import {
  serializeInstitutionDetail,
  serializeInstitutionTenant,
  toCursorPageMeta,
  toInstitutionListWire,
  type InstitutionRow,
  type InstitutionSubscriptionSummaryWire,
} from "./institution.serializer.js";
import type {
  ChangeInstitutionStatusCommand,
  ChangeInstitutionStatusResult,
  CreateInstitutionCommand,
  CreateInstitutionResult,
  GetInstitutionCommand,
  GetInstitutionResult,
  InitiateArchiveExportCommand,
  InitiateArchiveExportResult,
  ListInstitutionsCommand,
  ListInstitutionsResult,
  UpdateInstitutionCommand,
  UpdateInstitutionResult,
} from "./platform.types.js";

/**
 * Transactional-email request recorded when a tenant is created (F-71).
 * Recording the request inside the create transaction is what F-01 owns
 * (AGENTS.md §3.6); the Step 0 outbox relay renders and dispatches it after
 * commit (see `infrastructure/outbox/`).
 */
const ONBOARDING_EVENT_TYPE = INSTITUTION_ONBOARDING_INVITATION_EVENT;

/** Invitation lifetime before an env-configurable value exists (D3). */
const INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * `chk_platform_vs_tenant_user` requires a non-platform user to carry an
 * `institutional_id_number`, but the F-01 create contract has no field for the
 * invited admin's staff ID (D10). Issue a deterministic provisional identifier
 * from the institution code; it is unique per tenant and can be corrected when
 * institutional-user management ships.
 */
const INITIAL_ADMIN_INSTITUTIONAL_ID_SUFFIX = "ADMIN/0001";

function provisionalInstitutionalIdNumber(codeSlug: string): string {
  return `${codeSlug}/${INITIAL_ADMIN_INSTITUTIONAL_ID_SUFFIX}`;
}

/** F-01 export request event type and retention window (FR-006, D7). */
const EXPORT_EVENT_TYPE = "INSTITUTION_ARCHIVE_EXPORT_REQUESTED";
const EXPORT_TTL_MS = 24 * 60 * 60 * 1000;

/** Reason recorded on sessions revoked by an institutional suspension (FR-004). */
const TENANT_SUSPENDED_REVOKE_REASON = "TENANT_SUSPENDED";

function institutionNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Institution not found.",
  );
}

/** The metadata fields audited for an F-01 update or status transition. */
function metadataSnapshot(row: {
  name: string;
  country: string;
  timezone_iana: string;
  primary_contact_name: string;
  primary_contact_email: string;
  primary_contact_phone: string | null;
  account_status: string;
}): Record<string, AuditStateSnapshot> {
  return {
    name: row.name,
    country: row.country,
    timezone_iana: row.timezone_iana,
    primary_contact_name: row.primary_contact_name,
    primary_contact_email: row.primary_contact_email,
    primary_contact_phone: row.primary_contact_phone,
    account_status: row.account_status,
  };
}

/**
 * Collects every diagnostic string a `P2002` may carry. Prisma 7 with a driver
 * adapter leaves `meta.target` unset and nests the database error under
 * `meta.driverAdapterError.cause.originalMessage`, so inspecting `target`
 * alone misses the failing constraint.
 */
function uniqueViolationHaystack(
  error: Prisma.PrismaClientKnownRequestError,
): string {
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const driverAdapterError = meta["driverAdapterError"] as
    | Record<string, unknown>
    | undefined;
  const cause = driverAdapterError?.["cause"] as
    | Record<string, unknown>
    | undefined;
  const rawTarget = meta["target"];
  const target = Array.isArray(rawTarget)
    ? rawTarget.map(String).join(",")
    : String(rawTarget ?? "");

  return [
    target,
    String(cause?.["originalMessage"] ?? ""),
    error.message,
  ]
    .join(" ")
    .toLowerCase();
}

/**
 * Builds the `400 VALIDATION_ERROR` for a unique-constraint violation raised
 * by the `code_slug` CITEXT unique index or the `LOWER(name)` unique index.
 * The tenant is addressed by name/code, so a duplicate is a field error rather
 * than a 409.
 */
function uniqueViolationToFieldError(error: unknown): AppError | null {
  if (
    !(
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
  ) {
    return null;
  }

  const haystack = uniqueViolationHaystack(error);

  if (haystack.includes("code_slug")) {
    return new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "An institution with this code already exists.",
      [{ field: "code_slug", message: "code_slug is already in use." }],
    );
  }

  if (haystack.includes("name")) {
    return new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "An institution with this name already exists.",
      [{ field: "name", message: "name is already in use." }],
    );
  }

  return null;
}

export interface InstitutionServiceDeps {
  dependencies: PlatformDependencies;
}

export class InstitutionService {
  private readonly deps: PlatformDependencies;

  constructor(deps: InstitutionServiceDeps) {
    this.deps = deps.dependencies;
  }

  /**
   * Creates an isolated tenant, its invited Institutional Admin, the role
   * assignment, the onboarding outbox event and the `INSTITUTION_CREATED`
   * audit entry in **one** transaction (D3, FR-001/002).
   *
   * The transaction starts under the platform-admin scope the PEP validated;
   * after the new `institutions` row exists the helper rebinds
   * `app.current_institution_id` to the new tenant so the RLS-protected
   * `user_role_assignments` insert is within scope. Any failure rolls the
   * whole provisioning back.
   */
  async createInstitution(
    command: CreateInstitutionCommand,
  ): Promise<CreateInstitutionResult> {
    const { body, actor, tenantContext } = command;
    const now = new Date();
    const invitationExpiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
    const rawInvitationToken = generateSingleUseToken();
    const invitationTokenHash = hashSingleUseToken(rawInvitationToken);

    let institution: InstitutionRow;
    try {
      institution = await this.deps.runInTenantTransaction(
        tenantContext,
        async (tx) => {
          const created = await tx.institutions.create({
            data: {
              name: body.name,
              code_slug: body.code_slug,
              country: body.country,
              timezone_iana: body.timezone_iana,
              primary_contact_name: body.primary_contact_name,
              primary_contact_email: body.primary_contact_email,
              primary_contact_phone: body.primary_contact_phone ?? null,
              account_status: body.initial_status as tenant_status_enum,
              created_by_actor_id: actor.userId,
              updated_by_actor_id: actor.userId,
              created_at: now,
              updated_at: now,
            },
          });

          // Bind the new tenant so the RLS-protected role-assignment write is
          // in scope. The session stops being a platform-admin context for the
          // remainder of the transaction; the institution GUC is what RLS
          // reads (D3 step 2).
          await applyTenantContext(tx, {
            institutionId: created.id,
            isPlatformAdmin: false,
            activeRole: actor.activeRole,
            coordinatorAppointmentId: null,
          });

          const invitedAdmin = await tx.users.create({
            data: {
              institution_id: created.id,
              is_platform_admin: false,
              full_name: body.primary_contact_name,
              email: body.primary_contact_email,
              institutional_id_number: provisionalInstitutionalIdNumber(
                created.code_slug,
              ),
              account_status: "INVITED",
              is_under_18: false,
              invitation_token_hash: invitationTokenHash,
              invitation_expires_at: invitationExpiresAt,
              created_at: now,
              updated_at: now,
            },
          });

          await tx.user_role_assignments.create({
            data: {
              institution_id: created.id,
              user_id: invitedAdmin.id,
              role_code: "INSTITUTIONAL_ADMIN" as role_code_enum,
              assigned_by_user_id: actor.userId,
            },
          });

          // The invitation token is a live credential: store only its digest
          // on the user and carry the encrypted envelope in the outbox. The
          // envelope is bound to the user + event type so it cannot be
          // replayed against another account or event (F-71, D3 step 5).
          const tokenEnvelope = this.deps.payloadCipher.encrypt(
            rawInvitationToken,
            `${invitedAdmin.id}|${ONBOARDING_EVENT_TYPE}`,
          );

          await tx.transactional_outbox_events.create({
            data: {
              institution_id: created.id,
              event_type: ONBOARDING_EVENT_TYPE,
              aggregate_type: "user",
              aggregate_id: invitedAdmin.id,
              payload_jsonb: {
                institution_id: created.id,
                email: body.primary_contact_email,
                full_name: body.primary_contact_name,
                token_encrypted: tokenEnvelope,
                expires_at_utc: invitationExpiresAt.toISOString(),
              } satisfies Prisma.InputJsonObject,
            },
          });

          await this.deps.auditWriter.appendAuditRecord(tx, {
            actorUserId: actor.userId,
            actorRole: actor.activeRole,
            actorIp: actor.ip,
            institutionId: created.id,
            actionCode: AUDIT_ACTIONS.INSTITUTION_CREATED,
            targetEntityType: "institutions",
            targetEntityId: created.id,
            resultingState: {
              id: created.id,
              name: created.name,
              code_slug: created.code_slug,
              account_status: created.account_status,
            },
            outcome: "SUCCESS",
          });

          return created;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }

    return serializeInstitutionTenant(institution, {
      // The only user is INVITED; the directory counts ACTIVE users (D4).
      activeUserCount: 0,
    });
  }

  /**
   * `GET /platform/institutions` (FR-005, D8). Keyset pagination over
   * `created_at DESC, id DESC`; the cursor is the last institution's id, whose
   * sort key is resolved to keep the tuple comparison correct. Active-user
   * counts are fetched for the page only.
   */
  async listInstitutions(
    command: ListInstitutionsCommand,
  ): Promise<ListInstitutionsResult> {
    const { query } = command;
    const filters: Prisma.institutionsWhereInput[] = [];

    if (query.status !== undefined) {
      filters.push({ account_status: query.status as tenant_status_enum });
    }
    if (query.search !== undefined) {
      filters.push({
        OR: [
          { name: { contains: query.search, mode: "insensitive" } },
          { code_slug: { contains: query.search, mode: "insensitive" } },
        ],
      });
    }

    if (query.cursor !== undefined) {
      const cursorRow = await this.deps.prisma.institutions.findUnique({
        where: { id: query.cursor },
        select: { id: true, created_at: true },
      });
      if (cursorRow === null) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          "cursor does not reference an institution.",
          [
            {
              field: "cursor",
              message: "cursor does not reference an institution.",
            },
          ],
        );
      }
      filters.push({
        OR: [
          { created_at: { lt: cursorRow.created_at } },
          { created_at: cursorRow.created_at, id: { lt: cursorRow.id } },
        ],
      });
    }

    const rows = await this.deps.prisma.institutions.findMany({
      where: filters.length === 0 ? {} : { AND: filters },
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      take: query.limit + 1,
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const counts = await this.activeUserCounts(page.map((row) => row.id));
    const subscriptions = await this.subscriptionSummaries(page);
    const items = page.map((row) =>
      serializeInstitutionTenant(row, {
        activeUserCount: counts.get(row.id) ?? 0,
        subscriptionStatus:
          subscriptions.get(row.id)?.subscription_status ?? null,
        maxUserCapacity:
          subscriptions.get(row.id)?.contracted_max_users ?? null,
      }),
    );
    const last = page.at(-1) ?? null;

    return toInstitutionListWire(
      items,
      toCursorPageMeta(last?.id ?? null, hasMore, query.limit),
    );
  }

  /**
   * `GET /platform/institutions/{id}` (FR-005, FR-023). The institution row is
   * read before rebinding the policy context to the target tenant, so the
   * structure counts run under forced RLS scoped to exactly that tenant. No
   * academic content is ever read (SEC-15).
   */
  async getInstitution(
    command: GetInstitutionCommand,
  ): Promise<GetInstitutionResult> {
    const { institutionId, tenantContext } = command;

    return this.deps.runInTenantTransaction(tenantContext, async (tx) => {
      const institution = await tx.institutions.findUnique({
        where: { id: institutionId },
      });
      if (institution === null) {
        throw institutionNotFound();
      }

      const activeUserCount = await tx.users.count({
        where: { institution_id: institutionId, account_status: "ACTIVE" },
      });

      await applyTenantContext(tx, {
        institutionId,
        isPlatformAdmin: false,
        activeRole: tenantContext.activeRole,
        coordinatorAppointmentId: null,
      });

      const [facultyCount, departmentCount, programmeCount] = await Promise.all(
        [
          tx.faculties.count(),
          tx.departments.count(),
          tx.programmes.count(),
        ],
      );

      const subscriptionRow =
        await tx.institutional_subscriptions.findUnique({
          where: { institution_id: institutionId },
        });
      let subscription: InstitutionSubscriptionSummaryWire | null = null;
      if (subscriptionRow !== null) {
        const settings = await getGraceSettings(tx);
        const plan = await tx.subscription_plans.findUnique({
          where: { id: subscriptionRow.plan_id },
          select: { plan_name: true },
        });
        const reconciled = await reconcileSubscription(
          tx,
          subscriptionRow,
          settings,
          institution.timezone_iana,
          new Date(),
          {
            institutionName: institution.name,
            planName: plan?.plan_name ?? "Clario subscription",
          },
          this.deps.auditWriter,
        );
        subscription = toSubscriptionSummary(reconciled.row);
      }

      return serializeInstitutionDetail(institution, {
        activeUserCount,
        structure: {
          faculty_count: facultyCount,
          department_count: departmentCount,
          programme_count: programmeCount,
        },
        subscription,
      });
    });
  }

  /**
   * `PATCH /platform/institutions/{id}` (FR-001). The stable `code_slug` is
   * immutable here; a duplicate name (case-insensitive) is reported as a field
   * error. The before/after metadata is captured in the audit entry.
   */
  async updateInstitution(
    command: UpdateInstitutionCommand,
  ): Promise<UpdateInstitutionResult> {
    const { institutionId, body, actor, tenantContext } = command;
    const now = new Date();

    let updated;
    try {
      updated = await this.deps.runInTenantTransaction(
        tenantContext,
        async (tx) => {
          const existing = await tx.institutions.findUnique({
            where: { id: institutionId },
          });
          if (existing === null) {
            throw institutionNotFound();
          }

          const data: Prisma.institutionsUpdateInput = {
            updated_at: now,
            updated_by_actor_id: actor.userId,
          };
          if (body.name !== undefined) data.name = body.name;
          if (body.country !== undefined) data.country = body.country;
          if (body.timezone_iana !== undefined) {
            data.timezone_iana = body.timezone_iana;
          }
          if (body.primary_contact_name !== undefined) {
            data.primary_contact_name = body.primary_contact_name;
          }
          if (body.primary_contact_email !== undefined) {
            data.primary_contact_email = body.primary_contact_email;
          }
          if (body.primary_contact_phone !== undefined) {
            data.primary_contact_phone = body.primary_contact_phone;
          }

          const result = await tx.institutions.update({
            where: { id: institutionId },
            data,
          });

          await this.deps.auditWriter.appendAuditRecord(tx, {
            actorUserId: actor.userId,
            actorRole: actor.activeRole,
            actorIp: actor.ip,
            institutionId,
            actionCode: AUDIT_ACTIONS.INSTITUTION_METADATA_UPDATED,
            targetEntityType: "institutions",
            targetEntityId: institutionId,
            previousState: metadataSnapshot(existing),
            resultingState: metadataSnapshot(result),
            outcome: "SUCCESS",
          });

          return result;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }

    const counts = await this.activeUserCounts([institutionId]);
    const subscriptions = await this.subscriptionSummaries([updated]);
    return serializeInstitutionTenant(updated, {
      activeUserCount: counts.get(institutionId) ?? 0,
      subscriptionStatus:
        subscriptions.get(institutionId)?.subscription_status ?? null,
      maxUserCapacity:
        subscriptions.get(institutionId)?.contracted_max_users ?? null,
    });
  }

  /**
   * `POST /platform/institutions/{id}/status` (FR-003, FR-004, D5). All
   * transitions among `PENDING_ACTIVATION`/`ACTIVE`/`SUSPENDED`/
   * `PENDING_TERMINATION` are permitted except a same-status no-op;
   * `TERMINATED` is rejected at validation. Suspension revokes active sessions
   * in the same transaction; `termination_initiated_at` is stamped on entry and
   * cleared on rescind.
   */
  async changeInstitutionStatus(
    command: ChangeInstitutionStatusCommand,
  ): Promise<ChangeInstitutionStatusResult> {
    const { institutionId, body, actor, tenantContext } = command;
    const now = new Date();
    const targetStatus = body.target_status as tenant_status_enum;

    const updated = await this.deps.runInTenantTransaction(
      tenantContext,
      async (tx) => {
        const existing = await tx.institutions.findUnique({
          where: { id: institutionId },
        });
        if (existing === null) {
          throw institutionNotFound();
        }

        if (existing.account_status === targetStatus) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            `Institution is already ${body.target_status}.`,
            [
              {
                field: "target_status",
                message: "target_status must differ from the current status.",
              },
            ],
          );
        }

        const result = await tx.institutions.update({
          where: { id: institutionId },
          data: {
            account_status: targetStatus,
            status_change_reason: body.reason ?? null,
            termination_initiated_at:
              body.target_status === TenantStatus.PENDING_TERMINATION
                ? (existing.termination_initiated_at ?? now)
                : null,
            updated_by_actor_id: actor.userId,
            updated_at: now,
          },
        });

        if (body.target_status === TenantStatus.SUSPENDED) {
          await tx.user_sessions.updateMany({
            where: { institution_id: institutionId, is_revoked: false },
            data: {
              is_revoked: true,
              revoked_reason: TENANT_SUSPENDED_REVOKE_REASON,
            },
          });
        }

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId,
          actionCode: AUDIT_ACTIONS.INSTITUTION_STATUS_CHANGED,
          targetEntityType: "institutions",
          targetEntityId: institutionId,
          previousState: {
            account_status: existing.account_status,
            termination_initiated_at:
              existing.termination_initiated_at?.toISOString() ?? null,
          },
          resultingState: {
            account_status: result.account_status,
            status_change_reason: result.status_change_reason,
            termination_initiated_at:
              result.termination_initiated_at?.toISOString() ?? null,
          },
          justificationReason: body.reason ?? null,
          outcome: "SUCCESS",
        });

        return result;
      },
    );

    const counts = await this.activeUserCounts([institutionId]);
    const subscriptions = await this.subscriptionSummaries([updated]);
    return serializeInstitutionTenant(updated, {
      activeUserCount: counts.get(institutionId) ?? 0,
      subscriptionStatus:
        subscriptions.get(institutionId)?.subscription_status ?? null,
      maxUserCapacity:
        subscriptions.get(institutionId)?.contracted_max_users ?? null,
    });
  }

  /**
   * `POST /platform/institutions/{id}/exports` (FR-006, FR-024, D7). Records
   * the asynchronous export request through the transactional outbox and an
   * immutable audit entry carrying the support reference and justification;
   * returns `202` with the outbox id.
   */
  async initiateArchiveExport(
    command: InitiateArchiveExportCommand,
  ): Promise<InitiateArchiveExportResult> {
    const { institutionId, body, actor, tenantContext } = command;
    const requestedAt = new Date();
    const expiresAt = new Date(requestedAt.getTime() + EXPORT_TTL_MS);

    return this.deps.runInTenantTransaction(tenantContext, async (tx) => {
      const existing = await tx.institutions.findUnique({
        where: { id: institutionId },
        select: { id: true },
      });
      if (existing === null) {
        throw institutionNotFound();
      }

      const event = await tx.transactional_outbox_events.create({
        data: {
          institution_id: institutionId,
          event_type: EXPORT_EVENT_TYPE,
          aggregate_type: "institution",
          aggregate_id: institutionId,
          payload_jsonb: {
            institution_id: institutionId,
            support_request_reference: body.support_request_reference,
            justification: body.justification,
            requested_by_user_id: actor.userId,
            requested_at_utc: requestedAt.toISOString(),
            expires_at_utc: expiresAt.toISOString(),
          } satisfies Prisma.InputJsonObject,
        },
      });

      await this.deps.auditWriter.appendAuditRecord(tx, {
        actorUserId: actor.userId,
        actorRole: actor.activeRole,
        actorIp: actor.ip,
        institutionId,
        actionCode: AUDIT_ACTIONS.INSTITUTION_ARCHIVE_EXPORT_REQUESTED,
        targetEntityType: "institutions",
        targetEntityId: institutionId,
        resultingState: {
          export_request_id: event.id,
          support_request_reference: body.support_request_reference,
          expires_at_utc: expiresAt.toISOString(),
        },
        justificationReason: body.justification,
        outcome: "SUCCESS",
      });

      return {
        export_request_id: event.id,
        requested_at_utc: requestedAt.toISOString(),
        expires_at_utc: expiresAt.toISOString(),
      };
    });
  }

  /**
   * F-03 subscription summaries for a page of institutions (FR-005), each
   * read/reconciled inside its own RLS scope (no platform read policy on
   * `institutional_subscriptions`).
   */
  private async subscriptionSummaries(
    rows: readonly InstitutionRow[],
  ): Promise<Map<string, InstitutionSubscriptionSummaryWire>> {
    const summaries = new Map<string, InstitutionSubscriptionSummaryWire>();
    for (const institution of rows) {
      const summary = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        async (tx) => {
          const row = await tx.institutional_subscriptions.findUnique({
            where: { institution_id: institution.id },
          });
          if (row === null) {
            return null;
          }
          const settings = await getGraceSettings(tx);
          const plan = await tx.subscription_plans.findUnique({
            where: { id: row.plan_id },
            select: { plan_name: true },
          });
          const reconciled = await reconcileSubscription(
            tx,
            row,
            settings,
            institution.timezone_iana,
            new Date(),
            {
              institutionName: institution.name,
              planName: plan?.plan_name ?? "Clario subscription",
            },
            this.deps.auditWriter,
          );
          return toSubscriptionSummary(reconciled.row);
        },
      );
      if (summary !== null) {
        summaries.set(institution.id, summary);
      }
    }
    return summaries;
  }

  /** Active-user counts for a page of institutions (`account_status = ACTIVE`). */
  private async activeUserCounts(
    institutionIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (institutionIds.length === 0) {
      return counts;
    }

    const grouped = await this.deps.prisma.users.groupBy({
      by: ["institution_id"],
      where: {
        institution_id: { in: institutionIds },
        account_status: "ACTIVE",
      },
      _count: { _all: true },
    });

    for (const group of grouped) {
      if (group.institution_id !== null) {
        counts.set(group.institution_id, group._count._all);
      }
    }

    return counts;
  }
}

/** Exported for the route/controller tests. */
export const INSTITUTION_ONBOARDING_EVENT_TYPE = ONBOARDING_EVENT_TYPE;
export const INSTITUTION_INVITATION_TTL_MS = INVITATION_TTL_MS;
export const INSTITUTION_EXPORT_EVENT_TYPE = EXPORT_EVENT_TYPE;
export const INSTITUTION_EXPORT_TTL_MS = EXPORT_TTL_MS;

export type { TenantContext };

function toSubscriptionSummary(row: {
  id: string;
  plan_id: string;
  subscription_status: string;
  contracted_price_kobo: bigint;
  contracted_max_users: number;
  current_period_end: Date | null;
  grace_period_end: Date | null;
}): InstitutionSubscriptionSummaryWire {
  return {
    id: row.id,
    plan_id: row.plan_id,
    subscription_status: row.subscription_status as SubscriptionStatus,
    contracted_price_kobo: Number(row.contracted_price_kobo),
    contracted_max_users: row.contracted_max_users,
    current_period_end_utc: row.current_period_end?.toISOString() ?? null,
    grace_period_end_utc: row.grace_period_end?.toISOString() ?? null,
  };
}
