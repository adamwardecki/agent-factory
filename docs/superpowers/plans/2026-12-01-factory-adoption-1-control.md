# Factory Control Recovery and Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make pause, stop, failure routing and progress trustworthy.

**Architecture:** Add fresh guards around each mutation without changing the pure decision core. Introduce a factory-only status workflow to verify signatures for CLI readers. Ship guards as a compatible bridge before new persisted state.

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

- A pause appears between two operations inside one action: suppress the second (1.2).
- A stop comment arrives before its webhook/sweep: publishers must observe it (1.2).
- CLI cancellation partially fails: report pause success and failed cancellations separately (1.3).
- A forged/rerun status artifact must not satisfy resume safety (1.3).
- A duplicated or unclassified failure must not spend a code-fix round (1.4).

---

### Task 1.1: Prove the pause control can be read

**Status: done, gate FAILED (2026-12-02).** The workflow token gets 403 reading the variable (`docs/validation/control-reader.md`). The direct-variable design is replaced by [the signed control record](../specs/2026-12-02-signed-control-record-design.md); Task 1.1b follows. `readPause`/`readPauseValue` remain only for the captured/legacy value.

**Files:** Create `router/control.ts`, `tests/fixtures/pause-probe.yml`, `scripts/probe-control.ts`, `docs/validation/control-reader.md`; test `tests/control-reader.test.ts`.

**Interfaces:** Produce `readPause(gh: Gh): Promise<boolean>` in `router/control.ts`; missing variable is false, forbidden/network/malformed response throws. Reuse existing pause truth rules.

- [ ] **Step 1: Add failing regression tests.** Add `readPause distinguishes missing from forbidden`: `assert.equal(await readPause(missingVariableGh), false); await assert.rejects(readPause(forbiddenGh));`. Cover unset, empty, `0`, `1`, typo values, malformed success payload and network errors. The workflow fixture must contain only read-only permissions and output booleans/status codes, never tokens.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/control-reader.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Add `router/control.ts` and use the exact REST variable read through `Gh`. Build a manually dispatched fixture at the intended workflow permissions. With a designated sandbox, an operator sets and changes the variable while the run reads twice; record run URL and observed values. If the workflow identity cannot read it, stop this slice for the signed-control-record design. Unit tests alone cannot pass this gate.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/control-reader.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "test: define and probe live pause control"`.

### Task 1.1b: Signed control record, reader and control workflow

**Files:** Create `router/control-record.ts`, `.github/workflows/control.yml`, `templates/factory-control.yml`, `tests/control-record.test.ts`; modify `router/sign.ts` (new kind `control`), `router/control.ts`, `scripts/render-callers.ts`, `tests/sign.test.ts`, `tests/workflows.test.ts`, `.github/workflows/ci.yml`, `tests/fake-github.ts`.

**Interfaces:** Per [the control-record spec](../specs/2026-12-02-signed-control-record-design.md): `ControlRecord = {version:1,rev:number,paused:boolean,actor:string,at:string}`; `renderControlRecord(key,issue,record): string`; `readControl(gh: Gh, key: string): Promise<ControlState>` where `ControlState = {record: ControlRecord|null, retired: boolean}` returns the valid record with the highest `rev` (ignoring unsigned/bad/wrong-issue/malformed comments), throws on any API/pagination error, and sets `retired` when the newest otherwise-valid record is signed with a retired key. `isPausedNow(control: ControlState, captured: string|undefined): boolean` is true when the record says paused, `retired` is set, or the captured `FACTORY_PAUSED` value is paused. Control workflow modes `pause`, `resume`, `status` (the last emitted by 1.3).

- [ ] **Step 1: Add failing regression tests.** `forged control comments never change state`: unsigned, `bad`, wrong-issue and non-conforming comments leave `readControl` returning the earlier valid record. `retired key yields paused`: `assert.equal(isPausedNow({record:resumeRecord,retired:true},undefined), true)`. `captured pause cannot be lifted by a resume record`. No record: not paused by the record. Revisions are strictly increasing, derived inside the concurrency group; two concurrent writes cannot share a `rev`. A non-role or bot actor dispatching writes nothing; `actor`/`triggering_actor` mismatch is refused. API/pagination errors throw (fail closed). Assert `control.yml` has no target checkout/model step, only `issues: write` and read permissions, and a serialising `concurrency` group.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/control-record.test.ts tests/sign.test.ts tests/workflows.test.ts`.
- [ ] **Step 3: Implement the change.** Add the record type, sign kind and reader (issue discovery by label `factory:control`; page comments from the last page backwards, stop at the first valid record only after confirming the paging order against the real API shape in `tests/fake-github.ts`). Add the workflow that authorizes actors via the existing authority code from GitHub metadata, creates/locks the control issue on first use, and appends the record. Resume writes the record before 1.3's CLI deletes the variable. Resolve any point the spec marks unverifiable by recording it as a live gate in `docs/validation/control-record.md` (PENDING until run on the sandbox) rather than assuming.
- [ ] **Step 4: Verify.** Run the three test files and `npm run typecheck`, `npm run lint`; expect zero failures.
- [ ] **Step 5: Commit only this task's files** with `git commit -m "feat: signed pause control record and control workflow"`.

### Task 1.2: Guard every mutation and preserve stop during pause

**Files:** Create `router/mutations.ts`, `tests/control.test.ts`, `tests/mutations.test.ts`; modify `router/control.ts`, `router/main.ts`, `router/publish.ts`, `router/github.ts`, `router/snapshot.ts`, `actions/prepare/action.yml`, `actions/publish/action.yml`, `.github/workflows/stage.yml`, `tests/publish.test.ts`, `tests/decide.test.ts`.

**Interfaces:** Produce `MutationGuard = () => Promise<void>`, `guardedGh(gh: Gh, guard: MutationGuard): Gh`, and `guardPublication(input: PublishInput, deps: ControlDeps): Promise<void>`. `ControlDeps` contains `gh`, `key`, `roles`, `readControl` (Task 1.1b) and the captured `FACTORY_PAUSED` value; effective pause is `isPausedNow(await readControl(gh,key), captured)` and an unreadable control fails closed; fresh signed state plus authorized commands are read with existing snapshot/authority helpers. `ControlBlocked` carries a stable reason. Add trusted `factorySha:string` to `PublishInput`, sourced from the executing reusable workflow commit. Every runtime guard compares this SHA to all installed factory caller pins; any mismatch blocks work until reconciliation. This conservative bridge guard precedes the richer protocol checks in slice 5.

- [ ] **Step 1: Add failing regression tests.** Add `pause between label writes stops the second`: `assert.deepEqual(writes, ['first-label']);`; `new authorized stop rejects publication before sweep`: `await assert.rejects(guardPublication(input, deps), /stop/);`; unauthorized stop is ignored. Add stale-attempt, unreadable-state, pause-during-PR-update, push-after-stop, installed-pin change during a run, and duplicate replay fixtures. With pause set (by the signed record or the captured value), authorized stop persists blocked state and cancels, but `/approve`, `/retry` and normal dispatch write nothing.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/control.test.ts tests/mutations.test.ts tests/publish.test.ts tests/decide.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Extract mutation application from main into importable `router/mutations.ts`; guard immediately before each REST/GraphQL mutation, including helper-internal label writes, and immediately before Git push after remote reads. Classify GraphQL operations explicitly rather than treating every POST as a write. Guard fetches use the raw client to avoid recursion. For router transitions compare fresh state with the expected prior state; after its own successful save, advance the expected state so follow-on dispatch is allowed. Stop-only mutation context bypasses pause but still verifies actor and attempt; it cannot publish/dispatch. Remove the startup pause return before command reconciliation. Do not introduce retries; any later retry must repeat its guard.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/control.test.ts tests/mutations.test.ts tests/publish.test.ts tests/decide.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "fix: enforce fresh control at mutation boundaries"`.

### Task 1.3: Provide trusted control inspection and safe CLI pause/resume

**Files:** Create `router/control-report.ts`, `.github/workflows/control.yml`, `templates/factory-control.yml`, `cli/control.ts`, `tests/control-report.test.ts`, `tests/cli-control.test.ts`, `router/release-manifest.ts`, `release.json`; modify `cli/keys.ts`, `cli/factory.ts`, `scripts/render-callers.ts`, `cli/doctor.ts`, `.github/workflows/ci.yml`, `tests/workflows.test.ts`.

**Interfaces:** Produce `ControlReport = {version:1, nonce:string, repo:string, factorySha:string, sourceSha:string, paused:boolean, issues:ControlIssue[], activeRunIds:number[]}`; `ControlIssue` contains issue number, signature status, parsed state only when valid, PR head and run links. `inspectControl(gh: Gh, key: string, nonce: string): Promise<ControlReport>` verifies signatures remotely. `fetchControlReport(h: Host, nonce: string): Promise<ControlReport>` dispatches/waits and validates exact workflow/path/ref/run attempt/actor/nonce. After a successful remote report, re-read the signed control record and the variable with the CLI credential before displaying them; report any change since inspection. A report for resume must be from the current invocation and no older than five minutes.

- [ ] **Step 1: Add failing regression tests.** Add `status never trusts forged state`: `assert.equal(report.issues[0].signature, 'bad'); assert.equal(report.issues[0].state, undefined);`. Refuse missing/expired/wrong-run artifacts, mismatched nonce and manual reruns. Test paused=true with one failed cancellation returns both facts, and resume rejects unknown signature or incompatible active runs. Assert control workflow has no target checkout/model invocation or repository-write permission.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/control-report.test.ts tests/cli-control.test.ts tests/cli-keys.test.ts tests/workflows.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Use a caller nonce in the run title to locate the exact dispatch; validate artifacts against run metadata rather than whichever run is newest. Poll boundedly and return a run link on timeout. Add `factory status [--issue N] [--json]` and `pause --cancel-active`. `pause` sets the `FACTORY_PAUSED` variable, dispatches the control workflow in `pause` mode, waits for and reads back the signed record, and reports whether it is confirmed; `resume` writes the `paused:false` record first and deletes the variable only after the record is confirmed (if the workflow fails the variable stays set). Resume obtains a fresh report and installed pins before removing pause; runtime guards remain authoritative after its snapshot. The workflow can run while paused and only emits Actions artifacts/summary. Extend installation inventory for this caller; legacy installs receive an upgrade diagnostic, never unsigned trusted status. Define the shared `ReleaseManifest` type and validator in `router/release-manifest.ts` with the fields listed in task 2.4; consumers import it there. Bridge manifest declares interface/state/output 1 and `fresh-control` capability. Stop here for bridge release validation before enabling state 2.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/control-report.test.ts tests/cli-control.test.ts tests/cli-keys.test.ts tests/workflows.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: add trusted status and safe control commands"`.

### Task 1.4: Classify failures and route recovery without wasting fixes

**Files:** Create `router/failure.ts`, `tests/failure.test.ts`; modify `router/report.ts`, `router/decide.ts`, `router/markers.ts`, `router/config.ts`, `.github/workflows/stage.yml`, `.github/workflows/verify.yml`, `tests/report.test.ts`, `tests/decide.test.ts`, `tests/markers.test.ts`.

**Interfaces:** Produce `StageFailure` with version 1, stage, attempt, runId/runAttempt, sourceSha, status, category, code, failedStep, retryable, summary and allowlisted recoveryAction per spec. `classifyFailure(workflow: RunWorkflow, jobs: readonly Job[], identity: RunIdentity): StageFailure | null`; `RunIdentity` is `{attempt:string,runId:number,runAttempt:number,sourceSha:string}` from trusted GitHub/preparation data. Extend `RunSnapshot` with optional failure and `FactoryState` with optional failure/latestResult.

- [ ] **Step 1: Add failing regression tests.** Add `install failure blocks without fix`: `assert.equal(saved.stage, 'blocked'); assert.equal(saved.round, previous.round);`; `test failure enters fixing`: `assert.equal(saved.fixReason, 'ci');`; repeated same run attempt changes no counters. Cover every spec category, usage limit delay (`RETRY_AFTER_MS`), cancellation, unknown step, forged dispatch and missing report. Malformed or absent result cannot produce success.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/failure.test.ts tests/report.test.ts tests/decide.test.ts tests/markers.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Use job/step metadata and factory-owned step outcomes as evidence; never infer authority from an agent-written result file or arbitrary log text. Emit structured results in trusted final reporting jobs; preserve the existing signed output checks for successful stages. Persist bounded failure details in state 2, read states 1/2, retain existing attempt/fix/rebase limits. Require the guard-capable bridge for rollout. Authentication/environment/unknown block; infrastructure retries same stage; output-contract retries producer; only PR checks enter code fixing.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/failure.test.ts tests/report.test.ts tests/decide.test.ts tests/markers.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: classify stage failures and recovery actions"`.

### Task 1.5: Render useful issue status and CLI projections

**Files:** Create `router/status.ts`, `tests/status.test.ts`; modify `router/markers.ts`, `router/main.ts`, `cli/control.ts`, `tests/markers.test.ts`, `docs/design.md`.

**Interfaces:** Produce `StatusView = {title:string,since:string,latestResult:string|null,reason:string|null,nextAction:string|null,actorRole:string|null,links:{name:string,url:string}[]}` and `projectStatus(state: FactoryState, prHead: string|null): StatusView`; `renderStatus(view: StatusView): string`.

- [ ] **Step 1: Add failing regression tests.** Add `new head invalidates passed claim`: `assert.doesNotMatch(renderStatus(projectStatus(verifiedState, otherSha)), /checks passed/i);`; waiting approval names the correct role and plan link; blocked setup names the failed step. Assert rendered ready status says repository merge requirements are not assessed. Signature verification still succeeds after deterministic render/sign roundtrip; untrusted text cannot inject factory markers.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/status.test.ts tests/markers.test.ts tests/cli-control.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Keep one signed state comment, replace generic machine-stage copy with the projection, retain bounded machine fields. CLI consumes the validated ControlReport and the same projector. No log dumps or arbitrary recovery command text. Add documented pause race/partial-write semantics and bridge upgrade instructions. Run full slice checks and an authorized sandbox stop-between-writes trial before release.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/status.test.ts tests/markers.test.ts tests/cli-control.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: explain factory progress and required actions"`.
