import type { RoleCode } from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  ListCoordinatorTopicProposalsQuery,
  ListTopicProposalsQuery,
  SubmitTopicProposalBody,
  TopicAlternativeResponseBody,
  TopicDecisionBody,
} from "./schemas/topic-proposals.schemas.js";
import type {
  CoordinatorTopicMonitoringListWire,
  TopicProposalListWire,
  TopicProposalWire,
} from "./topic-proposal.serializer.js";

/**
 * F-20 commands. Per-project commands carry the session's tenant and
 * actor; access is resolved by relationship via `loadProjectAccess`
 * (SEC-11/SEC-12) — `appointmentId` is set only for coordinator callers
 * (their session-bound appointment, BR-03). The monitoring command is a
 * coordinator command like Steps 1–3: tenant + appointment from the
 * session, scope re-loaded in-transaction.
 */
interface ProjectCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor & { activeRole: RoleCode };
  appointmentId: string | null;
  projectId: string;
}

export interface SubmitTopicProposalCommand extends ProjectCommand {
  body: SubmitTopicProposalBody;
}
export type SubmitTopicProposalResult = TopicProposalWire;

export interface ListTopicProposalsCommand extends ProjectCommand {
  query: ListTopicProposalsQuery;
}
export type ListTopicProposalsResult = TopicProposalListWire;

export interface DecideTopicProposalCommand extends ProjectCommand {
  proposalId: string;
  body: TopicDecisionBody;
}
export type DecideTopicProposalResult = TopicProposalWire;

export interface RespondTopicAlternativeCommand extends ProjectCommand {
  proposalId: string;
  body: TopicAlternativeResponseBody;
}
/** ACCEPT returns the new revised iteration; DECLINE the rejected proposal. */
export type RespondTopicAlternativeResult = TopicProposalWire;

export interface ListCoordinatorTopicProposalsCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  query: ListCoordinatorTopicProposalsQuery;
}
export type ListCoordinatorTopicProposalsResult =
  CoordinatorTopicMonitoringListWire;
