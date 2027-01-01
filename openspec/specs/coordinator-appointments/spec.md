# Coordinator Appointments Specification

## Purpose

Behavioral index for coordinator appointments (F-15, Slice 3 Step 5): an
Institutional Admin scopes an ACTIVE non-student user to exactly one
Programme + one Academic Session, with auto-granted Coordinator role and
mandatory MFA. The normative requirements, acceptance criteria and business
rules live in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-049] Appoint coordinator to one programme and session
The system SHALL let an Institutional Admin (verified MFA, own tenant from
session) appoint an ACTIVE non-student user to one ACTIVE Programme and one
UPCOMING/ACTIVE Academic Session via
`POST /institution/coordinator-appointments`; student, INVITED and
DEACTIVATED targets, archived programmes, CLOSED sessions and cross-tenant
references are rejected. Multiple coordinators may share one
(Programme, Session) pair; a duplicate ACTIVE appointment for the same
user+pair is rejected; separate pairs are separate records.

#### Scenario: Appointed coordinator gains scoped access (AC-F15-01)
- **WHEN** an Institutional Admin appoints a staff user to a programme/session
- **THEN** the appointment is ACTIVE, the Coordinator role is granted if
  absent, `mfa_required` is set, an audit record is created and an
  appointment notification is queued via the outbox

#### Scenario: Cross-programme/session access denied (AC-F15-02)
- **WHEN** a coordinator acts outside their appointed programme/session
- **THEN** the request is denied 403 by PEP scope enforcement / context
  switch validation

### Requirement: [FR-051] Auto-grant role, enforce MFA, notify
On appointment the system SHALL grant `PROJECT_COORDINATOR` if absent
(reactivating an archived assignment row), set sticky `mfa_required`
immediately, audit in-transaction, and queue the appointment notification
through the transactional outbox. A newly granted role or newly set MFA
flag revokes the target's sessions (FR-227), including the actor's own on
self-appointment.

### Requirement: [FR-052] Revoke appointment with immediate scope loss
The system SHALL let an Institutional Admin revoke an appointment via
`POST /institution/coordinator-appointments/{id}/revoke`, archiving the
record with reason and audit history preserved, immediately revoking
sessions bound to that appointment while the user's other appointments
remain usable. The Coordinator role is retained until removed via F-14;
already-revoked revoke is an idempotent no-op; no revocation email is sent
(FR-052 specifies none). Replacement is revoke + appoint.
