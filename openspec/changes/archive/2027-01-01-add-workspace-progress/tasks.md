# Tasks — add-workspace-progress

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: topic-status-or-none, pending actions, deadline indicators, milestone progress, progress summary, project summary
- [x] 1.2 Strict query schemas: supervisor dashboard + coordinator monitoring filters, scope smuggling rejected

## 2. Read-model service
- [x] 2.1 Batch assembly: projects, roster, supervisor, topic, milestones/states, versions, extensions, shared drafts
- [x] 2.2 Workspace by relationship with coordinator metadata-only redaction, defence/result present-but-null
- [x] 2.3 Supervisor dashboard: ACTIVE-history only, pending actions/counts, filters, cursor pagination
- [x] 2.4 Coordinator monitoring: scope aggregates + bottleneck filters, metadata only

## 3. Wiring
- [x] 3.1 Controller handlers, coordinator/projects routes, supervisor router + app mount

## 4. Tests and verification
- [x] 4.1 Schema unit + deadline-indicator tests
- [x] 4.2 Integration: AC-F28-01/03, AC-F31-02, AC-F36-01/02, AC-F38-01/02 read side, former-supervisor + IA denial, coordinator redaction
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
