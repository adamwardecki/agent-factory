# Factory Structured Outputs and Release Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove new-stage authority from Markdown and ship safe upgrade contracts and operational docs.

**Architecture:** Validate sidecars as untrusted data and persist their validated meaning in signed GitHub records. Bind expected format to trusted attempts and use explicit release compatibility for upgrades. Complete release evidence without introducing a telemetry service.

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

- Missing JSON must not trigger Markdown fallback for a new-format attempt (5.1–5.2).
- Prose/JSON disagreement and forged IDs must not change authorization or verdict (5.1).
- Historical signed records must remain readable after artifacts expire (5.2).
- A caller PR merged after an old upgrade scan must still face runtime guards (5.3).
- A ready PR must not imply repository merge requirements passed (5.4).

---

### Task 5.1: Validate structured stage outputs

**Files:** Create `router/stage-output.ts`, `schemas/stage-output.schema.json`, `tests/stage-output.test.ts`; modify `router/contract.ts`, `router/publish.ts`, `tests/contract.test.ts`, `tests/publish.test.ts`.

**Interfaces:** `PlanResult = {version:2,outcome:"ready-for-agent"|"needs-info"|"ready-for-human",touches:string[]}`; `ReviewResult = {version:2,findings:{severity:"blocking"|"nit",text:string}[]}`; `CompletionResult = {version:2,status:"complete"}`. `readPlanResult(raw:unknown): PlanResult`, `readReviewResult(raw:unknown): ReviewResult`, `readCompletionResult(raw:unknown): CompletionResult`; all reject unknown fields. Extend `PublishInput` with trusted `outputVersion:1|2` and producing release/run identity.

- [ ] **Step 1: Add failing regression tests.** Add `required JSON never falls back`: `assert.throws(() => collect(v2Input,key,markdownOnly,git), ContractError);`. Reject unsafe/empty ready touches, globs, unknown versions/fields, forged attempt/SHA, oversized sidecars and symlink files. Derived blocking count equals findings count regardless of prose. `assert.deepEqual(validatedTouchesWithDifferentMarkdown, validatedTouches)`; actual diff checks remain unchanged.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/stage-output.test.ts tests/contract.test.ts tests/publish.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Bound each JSON file to 60,000 UTF-8 bytes and total rendered text to existing MAX_TEXT, leaving room for signatures. Directory touches end in `/`, normalize no path silently. Publisher renders control markers itself, sanitizes prose, derives verdict/counts, stamps trusted SHA/attempt/run and signs. Build/fix still require a valid bundle plus their completion sidecar. Retain v1 path only for a trusted v1 attempt; no file-based feature detection.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/stage-output.test.ts tests/contract.test.ts tests/publish.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: validate structured agent stage outputs"`.

### Task 5.2: Persist protocol-bound results and migrate stage skills

**Files:** Create `router/protocol.ts`, `tests/protocol.test.ts`; modify `router/config.ts`, `router/markers.ts`, `router/snapshot.ts`, `router/prepare.ts`, `router/report.ts`, `router/decide.ts`, `router/publish.ts`, `actions/prepare/action.yml`, `actions/publish/action.yml`, `.github/workflows/stage.yml`, `skills/factory-plan/SKILL.md`, `skills/factory-build/SKILL.md`, `skills/factory-review/SKILL.md`, `skills/factory-fix/SKILL.md`, `release.json`, `tests/markers.test.ts`, `tests/snapshot.test.ts`.

**Interfaces:** `AttemptProtocol = {factorySha:string,outputVersion:1|2,stateVersion:number}` stored with new attempts in state 3. `acceptProtocol(current:ReleaseManifest,attempt:AttemptProtocol): boolean`. Persist plan/review machine data inside bounded signed comments/reviews; adapters expose existing brief/review snapshot shapes to pure decisions.

- [ ] **Step 1: Add failing regression tests.** Add `signed result survives deleted artifact`: `assert.deepEqual(snapshot.brief.touches, ['src/']);`. State 2 legacy records remain readable, state 1 upgrade requires intermediate release; tampered combined prose/JSON fails signature. Missing protocol on legacy records maps only to known legacy behavior; new attempts require explicit protocol. Stale run, wrong producing SHA or contract mismatch cannot publish or advance; upgrading a still-running v1 attempt is refused.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/protocol.test.ts tests/markers.test.ts tests/snapshot.test.ts tests/publish.test.ts tests/report.test.ts tests/workflows.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Write state 3 and read 2/3, and render deterministic structured record markers alongside human text. Carry protocol from router state through trusted prepare outputs to report/publisher; agent files cannot set it. Stage skills emit plan.json/plan.md, review.json/review.md and completion.json plus existing bundle/PR/fix files. Remove new-format orchestration dependence on Markdown headings. Preserve attempt leases, actual diff gate, signature kind and total size limits. Update release capability/output inventory only after workflows and skills agree.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/protocol.test.ts tests/markers.test.ts tests/snapshot.test.ts tests/publish.test.ts tests/report.test.ts tests/workflows.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: persist signed versioned stage results"`.

### Task 5.3: Validate all pins and enforce upgrade/resume compatibility

**Files:** Create `cli/compatibility.ts`, `tests/compatibility.test.ts`, `schemas/factory-v1.schema.json`; modify `cli/doctor.ts`, `cli/repo.ts`, `cli/upgrade.ts`, `cli/keys.ts`, `cli/control.ts`, `router/control-report.ts`, `cli/release.ts`, `tests/cli-doctor.test.ts`, `tests/cli-upgrade.test.ts`, `release.json`.

**Interfaces:** `checkCompatibility(from:ReleaseManifest,to:ReleaseManifest,control:ControlReport): {allowed:boolean,reasons:string[],requiresDryRun:boolean}`. `readCallerPins(text:string): {workflow:string,repository:string,sha:string}[]` enumerates every known factory workflow reference, rejecting unsupported syntax rather than assuming it parses. Upgrade uses 2.1/2.2 planning/preconditions and 1.3 control report.

- [ ] **Step 1: Add failing regression tests.** Add `second caller reference has different pin`: `assert.equal(doctorHasErrors, true);`. Exercise absent required callers, actual-SHA allowlists, unknown policy syntax, moved version tags, downgrade/state gaps, invalid signatures, bridge missing, active run after PR creation, and manual PR merge. Upgrade refuses active runs and cannot auto-resume. Post-merge doctor runs paused; explicit dry-run transition precedes resume/verification. Scripts never change user config silently.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/compatibility.test.ts tests/cli-doctor.test.ts tests/cli-upgrade.test.ts tests/cli-control.test.ts tests/protocol.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Carry-over from slice 1 review: `cli/upgrade.ts` compares in-flight state versions with `v < from.state`; plain states stay at version 1 (`versionFor`), so a v2-to-v3 upgrade would refuse forever and its message is wrong. Compare each in-flight state's version with the target manifest's `stateReadVersions` instead, and test a healthy v1 state across the 2-to-3 upgrade. Check manifest ranges plus existing adjacent state/interface constraint. For pre-manifest releases infer only existing constants and absent capabilities; require compatible bridge first. Inspect all known references, required caller inventory and actual proposed pin policies. Upgrade plan includes stop/cancel instructions, verification invalidation and dry-run setting as a reviewed operation. Resume rechecks current caller pins, signed state and terminated runs; runtime protocol guards protect later races. Publish v1/v2 editor schemas aligned with runtime validators using shared positive/negative fixtures.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/compatibility.test.ts tests/cli-doctor.test.ts tests/cli-upgrade.test.ts tests/cli-control.test.ts tests/protocol.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: enforce release and caller compatibility across upgrades"`.

### Task 5.4: Document and rehearse the adopter journey

**Files:** Create `docs/quick-start.md`, `docs/security.md`, `docs/runbook.md`, `docs/configuration.md`, `CHANGELOG.md`, `docs/validation/adoption-release.md`; modify `README.md`, `docs/design.md`; create `tests/adoption.test.ts`.

**Interfaces:** Consume CLI plan/apply/readiness/control functions and manifest capabilities. Test a complete journey through `Host` fakes without actual GitHub/model usage; release evidence records independent live observations when authorized.

- [ ] **Step 1: Add failing regression tests.** Add `adopter journey survives failure and retry`: assert one install PR, failed baseline readiness, repaired successful readiness, explicit activation, one reviewed PR, paused writes stopped, stopped attempt never resurrected and explicit retry creates a new attempt. Assert final status says factory checks passed but does not claim merge eligibility. Cross-check documented commands/capabilities against CLI help and manifest fixtures.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/adoption.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Write actual supported setup/runtime/config instructions, model-usage disclosure, failure remedies, pause limitations, bridge migration and operator recovery for abandoned install locks. Move aspirational features in docs/design.md under deferred work without erasing history. Run full typecheck/lint/test, actionlint and Linux sandbox jobs. In the designated disposable repo, rehearse install, environment/model verification, normal PR, setup failure recovery and stop/resume; record immutable pins/run URLs/timing/manual interventions. Mark unrun live trials as pending. Do not tag/publish automatically.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/adoption.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "docs: document and validate the factory adoption journey"`.
