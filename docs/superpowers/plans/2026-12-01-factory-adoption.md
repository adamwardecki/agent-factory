# Factory Adoption Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the approved architectural direction in five independently testable slices.

**Architecture:** Keep the execution core and extend its control, onboarding and contract boundaries. Implement the linked plans in order; each is a release candidate after its exit checks. This document and all five plans are planning artifacts, not implementation.

**Tech Stack:** Node >=22.18, TypeScript, node:test, GitHub REST/GraphQL and Actions, Bash/bubblewrap; Python standard-library PTY harness for installer tests.

**Spec:** [../specs/2026-11-30-factory-adoption-architecture-design.md](../specs/2026-11-30-factory-adoption-architecture-design.md). Read the [roadmap](2026-12-01-factory-adoption.md) for sequencing and shared decisions.

## Global Constraints

- Node `>=22.18`, TypeScript executed directly, `node:test`, zero runtime dependencies, GitHub-hosted Ubuntu for execution.
- Preserve read-only agents, separate deterministic publication, signed state, attempt/SHA binding, PR-based installation and full-SHA caller pins.
- Repository commands receive no Claude credential, signing key or write token. No target code executes in trusted reporting/control jobs.
- Keep `maxActive: 1`, subscription authentication, Node/Python and dependency policy `unchanged`; exclude the site, App/OIDC/team expansion and automatic merges.
- Configuration comes from an immutable default-branch commit. Unknown fields/versions fail closed. No artifact or dispatch payload is authoritative without provenance checks.
- No paid probes, external repository mutations or release publication are performed merely by writing this plan. Live acceptance uses an explicitly designated disposable repository.

## Review Focus

- Missed `/stop` delivery around resume must never allow old publication (1.2–1.3).
- A stale install plan must not overwrite remote edits or leak secrets in diagnostics (2.1–2.3).
- An Actions rerun or unrelated artifact must not attest to the current setup attempt (3.2–3.3).
- Nested/symlinked setup scripts and dependency includes must not bypass baseline checks (4.1–4.2).
- Old publishers and mixed caller pins must not survive an incompatible upgrade undetected (1.3, 5.2–5.3).

---

## Execution baseline

Planning baseline: `67e78f1`; working tree was clean. The source spec remains a draft but the request to write this plan selects it as the planning basis. No product implementation is included here.

Use the existing worktree at execution time if it remains isolated; do not create a second worktree blindly. Check instructions and local changes again before execution. Preserve unrelated work. Existing tests use `tests/fake-github.ts`, `tests/cli-fixtures.ts`, dependency injection through `Host`/`Gh`, and pure decisions in `router/decide.ts`.

The wizard/bootstrap lives in `9bc627259bffabe4276e38bc5c8824a9517d086b`, absent from this branch. Before slice 2, integrate that commit if it is still missing, preserving this branch's README/site content when resolving the README overlap. If it is already present, skip integration. Do not copy a second wizard or replace it.

## Plans and release checkpoints

| Order | Plan | Depends on | Independently demonstrable outcome |
| --- | --- | --- | --- |
| 1 | [Control, recovery and status](2026-12-01-factory-adoption-1-control.md) | Existing core | Pause/stop guards and meaningful failure/status behavior |
| 2 | [Installation and distribution](2026-12-01-factory-adoption-2-install.md) | 1; wizard integration | Reviewed, idempotent install plan from a target checkout |
| 3 | [Environment normalization and setup verification](2026-12-01-factory-adoption-3-verify.md) | 1–2 | Default-branch environment and model checks before activation |
| 4 | [Environment v2 and monorepos](2026-12-01-factory-adoption-4-environment.md) | 3 | One configured working directory, pinned setup and dependency policy |
| 5 | [Structured outputs and release migration](2026-12-01-factory-adoption-5-contracts.md) | 1–4 | JSON stage contracts, safe upgrades and adopter documentation |

Tasks within each plan are sequential. Their files overlap at trust boundaries; do not parallelize mutations merely because the subject names differ.

## Shared architectural decisions

1. **Control reader: resolved by the signed control record.** The Task 1.1 sandbox probe failed (workflow token gets 403 on the variable API; `docs/validation/control-reader.md`). Pause is now a signed record on a control issue, written only by the control workflow, per [the control-record spec](../specs/2026-12-02-signed-control-record-design.md) (Task 1.1b). The captured `FACTORY_PAUSED` value remains an additive, never-lifting fallback. Do not improvise a PAT or weaken pause.
2. **CLI signature verification stays remote.** GitHub cannot return an Actions secret to the CLI. Add a minimal `factory-control.yml` caller/reusable workflow: factory code only, no model usage, no target checkout; `issues: write` and the signing key are used only to append the signed control record (pause/resume) and otherwise it verifies read-only. It emits a validated status artifact. The CLI trusts authenticated run provenance, never an unsigned copy of issue JSON. This extra caller is a concrete implementation choice supporting spec sections 1–2, not a new service.
3. **Protocol rollout has a bridge.** Tasks 1.1–1.3 form the bridge release: keep caller interface/state/output writes at 1, add guards and control capability. State-1 stops remain the normal stop format. Task 1.4 may introduce state 2 for failures/status, reading 1 and 2, only after adopters install the bridge and stop/cancel active runs. Slice 5 writes state 3, reads 2 and 3, and upgrades through the state-2 release. Config v2 and sidecar-v2 are independent of caller interface numbering; do not bump a protocol solely because another changed.
4. **Upgrade verification ordering.** The spec both forbids setup verification while paused and asks for verification before resume. Resolve this by retaining pause through merge and doctor, verifying there are no active attempts, setting dry-run to `1` as an explicit upgrade-plan operation, then resuming into dry-run for setup verification. Activation remains a separate explicit action after success. This clarification is reflected in the spec. Never restore the old live setting automatically.
5. **Bootstrap compatibility.** Maintain Node >=22.18 and `gh`; ship source in an immutable archive with no runtime dependencies. Existing v1 configuration retains npm/pip behavior; new strict behavior is opt-in via a v2 config PR.
6. **No silent readiness claim.** Missing provenance, missing credential update metadata, expired reports or unknown workflow policies are diagnostics. They may require verification but never disable ordinary dispatch in an established install solely because onboarding evidence is stale.

## Verification conventions

Every task has its own failing assertion, implementation, focused passing check and commit. Test snippets describe assertions to place in the named test file; the implementer owns fixture construction using the existing fakes. Introduced fixtures must represent real boundaries, not reimplement the function under test. Run `npm run typecheck`, `npm run lint`, and `npm test` once per completed slice and before integration. A targeted run uses `node --no-warnings --test tests/<name>.test.ts`.

Workflow verification: extend `tests/workflows.test.ts` to cover job permissions/secret routing and include new files in `.github/workflows/ci.yml`'s existing pinned actionlint invocation. CI must pass that same actionlint job; on a machine with actionlint installed, run `actionlint -ignore 'unexpected.key..queue.' -ignore 'property..workflow_(sha|repository)..is.not.defined' .github/workflows/*.yml`. Static YAML assertions complement, not replace, disposable-repository dispatch tests.

Keep Linux-only sandbox tests in a dedicated CI job and mark local skips explicitly on macOS; a skip is not sandbox validation. PTY tests use Python's standard `pty` module, a fake `gh`, isolated HOME and mocked network/release fixtures; they never consume a real credential. CI continues its existing Node 22.18/24 matrix.

For externally authorized trials, record repository, release SHA, source SHA, run URLs, timestamps, expected outcome, observed outcome and manual interventions. Preserve observations in a release-evidence document without secrets. Do not publish a release or change another repo as part of this planning task.

## Spec coverage

| Spec | Owning tasks |
| --- | --- |
| 1: pause/stop, failure categories and recovery | 1.1–1.4 |
| 2: issue interface and CLI status | 1.3–1.5 |
| 3: inspect/plan/apply, wizard, archive | 2.1–2.4 |
| 4: verification, actor authorization, readiness | 3.1–3.3 |
| 5: normalized environment, v2, dependency policy | 3.1, 4.1–4.3 |
| 6: sidecars, signed persistence and legacy records | 5.1–5.2 |
| 7: manifests, pins, doctor and upgrades | 1.3, 2.4, 5.3–5.4 |
| Acceptance 1–3 | Slice 1 regression/integration checks |
| Acceptance 4 | Slice 2 fake-GitHub and PTY checks |
| Acceptance 5–6 | Slice 3 workflow/provenance checks |
| Acceptance 7 | Slice 4 Linux fixture checks |
| Acceptance 8–9 | Slice 5 contract/migration checks |
| Acceptance 10 | Task 5.4 disposable-repository rehearsal |

## Completion and handoff

The implementation is complete only when all slice exit checks pass and any live platform gate has recorded evidence. Before building, review the plan and choose native execution or subagent-driven implementation. Recommended: subagent-driven execution, because changes span credentials, signed protocols and workflow boundaries and benefit from an independent review per task.
