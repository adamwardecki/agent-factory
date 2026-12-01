# Factory Setup Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove baseline environment and model access before suggesting activation.

**Architecture:** Normalize existing environment configuration first and reuse its runner across jobs. A separate setup workflow isolates baseline commands from credential probing and produces provenance-bound readiness evidence.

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

- Head changes during dispatch must yield stale evidence, not current readiness (3.2–3.3).
- A direct dispatch/rerun by an unauthorized actor cannot consume model usage (3.2).
- Tests must not forge a successful artifact by editing files in the sandbox (3.2).
- An expired artifact, missing secret timestamp or permission error must not look ready (3.3).
- An unpinned legacy pip install can pass but cannot claim reproducibility (3.1–3.3).

---

### Task 3.1: Normalize v1 environments and share execution helpers

**Files:** Create `router/environment.ts`, `scripts/run-environment.ts`, `actions/environment/action.yml`, `tests/environment.test.ts`; modify `router/repo-config.ts`, `router/prepare.ts`, `actions/prepare/action.yml`, `actions/agent-setup/action.yml`, `.github/workflows/verify.yml`, `scripts/sandboxed.sh`, `tests/workflows.test.ts`.

**Interfaces:** `Environment = {workingDirectory:string,runtimes:{node:string|null,python:string|null},packageManager:{name:"npm"|"pip",version:string}|null,setup:string[],commands:Commands,dependencyPolicy:"unchanged",legacy:boolean}`. `normalizeEnvironment(config: RepoConfig): Environment`; `environmentDigest(env: Environment): string` uses canonical sorted JSON and SHA-256. `runEnvironment(env: Environment, phase:"install"|"checks", runner: SandboxRunner): Promise<StepResult[]>`; `SandboxRunner = (input:{step:string,command:string,cwd:string}) => Promise<{exitCode:number,durationMs:number}>`; `StepResult = {step:string,status:"passed"|"failed"|"skipped",exitCode:number|null,durationMs:number}`.

- [ ] **Step 1: Add failing regression tests.** Add `v1 normalizes without behavior change`: `assert.equal(env.workingDirectory, '.'); assert.equal(env.legacy, true); assert.equal(env.commands.test, config.commands.test);`. Digest is independent of JSON key order but changes for command/runtime changes. Verify install/typecheck/lint/test ordering, optional skipped checks and first-failure stopping. Legacy pip warning must not fail otherwise passing checks.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/environment.test.ts tests/repo-config.test.ts tests/workflows.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Keep `RepoConfig` legacy fields temporarily for compatibility, but derive all workflow commands from the normalized value. Factory action handles runtime provisioning; script invokes sandbox commands by argument arrays, not shell interpolation of workflow inputs. Preserve baseline install then gated-head switch for agents and gated-head install/check for verify. The trusted parent produces step results from process exit status; command-writable files cannot declare success. Move no secrets into the shared action. Add Linux execution fixtures in task 4.3; current workflow behavior must remain covered now.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/environment.test.ts tests/repo-config.test.ts tests/workflows.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "refactor: share normalized repository environment execution"`.

### Task 3.2: Build isolated setup verification workflow

**Files:** Create `router/setup-verification.ts`, `.github/workflows/setup.yml`, `templates/factory-setup.yml`, `tests/setup-verification.test.ts`; modify `scripts/render-callers.ts`, `release.json`, `.github/workflows/ci.yml`, `tests/workflows.test.ts`.

**Interfaces:** `SetupBinding = {repo:string,sourceSha:string,factorySha:string,configDigest:string,environmentDigest:string,models:string[],credentialUpdatedAt:string|null}`. `SetupReport = {version:1,nonce:string,runId:number,runAttempt:number,binding:SetupBinding,environment:"passed"|"failed",models:"passed"|"failed"|"skipped",artifact:"passed"|"failed",failures:SetupFailure[],warnings:string[]}`. Setup reports reuse the failure category/code/step fields via `SetupFailure = Omit<StageFailure,"stage"|"attempt"> & {stage:"setup",attempt:string}` (nonce is the attempt), and `SetupReport.failures` is `SetupFailure[]`. `authorizeProbe(actor:string, triggeringActor:string, roles:Roles, allowUsage:boolean): boolean`; both actors must be configured queue users for reruns.

- [ ] **Step 1: Add failing regression tests.** Add `dispatch permission is not spending permission`: `assert.equal(authorizeProbe('admin', 'admin', queueRoles, true), false);`. Cover queue opt-in, no opt-in, changed rerun actor, pause, invalid config, missing credential, unavailable model and timeout. Assert source SHA comes from resolved default branch, not request ref. A sandbox writing a fake success JSON must not change the report; wrong/missing transferred fixture fails validation.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/setup-verification.test.ts tests/workflows.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Workflow inputs are only interface version, nonce and allow-model-usage; verify the caller run is on the default branch and resolve its current commit once. Four domains: trusted prepare, secret-free environment, credential-only probe with no target checkout/tools, factory-only reporting. Probe each distinct configured model with one minimal request, max one model turn and a fixed 5-minute job timeout; discard raw output. Validate original and rerun actors from GitHub metadata, not client input. Reporter uses trusted job outcomes and immutable bindings; never trust environment artifact claims. Pass no signing key or write token to commands. Pin action SHAs; check official current platform/Claude behavior during implementation and run an authorized sandbox probe before shipping.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/setup-verification.test.ts tests/workflows.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: verify setup in isolated workflow jobs"`.

### Task 3.3: Expose verification and conservative readiness

**Files:** Create `cli/verify-setup.ts`, `cli/readiness.ts`, `tests/cli-verify-setup.test.ts`, `tests/readiness.test.ts`; modify `cli/factory.ts`, `cli/wizard.ts`, `cli/doctor.ts`, `cli/control.ts`, `cli/repo.ts`.

**Interfaces:** `Readiness = "installation-pending"|"configuration-invalid"|"credentials-missing"|"verification-required"|"verification-partial"|"verification-failed"|"ready-dry-run"|"ready-active"|"paused"`; `evaluateReadiness(input: ReadinessInput): Readiness`. `ReadinessInput = {installationPending:boolean,configErrors:string[],credentialPresent:boolean,paused:boolean,dryRun:boolean,binding:SetupBinding,report:SetupReport|null,reportCompletedAt:string|null,artifactAvailable:boolean,now:Date}`. Trust/provenance validation happens before constructing this input; only a validated report can be supplied. `verifySetup(h: Host, options:{allowModelUsage:boolean,wait:boolean}): Promise<{runUrl:string,report:SetupReport|null}>` reuses nonce/provenance handling from `fetchControlReport`.

- [ ] **Step 1: Add failing regression tests.** Add `old head cannot certify new head`: `assert.equal(evaluateReadiness(staleHead), 'verification-required');`. Test every state, expired/missing artifacts, wrong workflow/repo/run attempt, unavailable credential timestamp, model set changes, late successful old run after newer failure and partial environment-only success. Existing active router dispatch remains enabled despite stale onboarding evidence. `assert.equal(variableWrites.length, 0)` after successful verification.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/readiness.test.ts tests/cli-verify-setup.test.ts tests/wizard.test.ts tests/cli-control.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Require full binding equality and current successful run metadata for full readiness; unavailable credential timestamp yields partial evidence, not an invented epoch. Keep only the latest matching run by creation time/run attempt, not download order. Reports are usable only while Actions retains them and for at most 24 hours (a conservative implementation default); expired evidence requests a fresh run. CLI discloses model usage, automation requires explicit flag, and --no-wait returns a run link. Wizard/doctor/status render readiness but never enable live mode. Run full slice checks and authorized Node/Python baseline trials.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/readiness.test.ts tests/cli-verify-setup.test.ts tests/wizard.test.ts tests/cli-control.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: report setup readiness from verified evidence"`.
