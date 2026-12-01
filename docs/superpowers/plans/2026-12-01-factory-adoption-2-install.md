# Factory Installation and Distribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Install from a target checkout using the existing wizard and a reviewable, idempotent plan.

**Architecture:** Separate remote inspection, pure planning and conditional application. Both interactive and automated entry points use the same domain functions. Package the existing source launcher at immutable release SHAs.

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

- Remote edits between plan and apply require replanning, not overwrite (2.1–2.2).
- Two concurrent init attempts must converge on one branch/PR and preserve secrets (2.2).
- A piped shell with EOF or Ctrl-C must not apply unconfirmed changes (2.3).
- Multiple lockfiles or mismatched local/remote repositories must not silently select a target (2.1, 2.3).
- Archive extraction and checksum failures must not leave an executable partial installation (2.4).

---

## Prerequisite

Integrate `9bc6272` if absent, as described in the roadmap. Run its `tests/install.test.ts`, `tests/wizard*.test.ts` and the existing CLI suite before refactoring. Preserve the existing confirmation and credential handoff behavior. This is a prerequisite integration checkpoint, not permission to redesign the wizard.

### Task 2.1: Extract inspection and pure installation planning

**Files:** Create `cli/inspect.ts`, `cli/install-plan.ts`, `cli/release.ts`, `tests/install-plan.test.ts`; modify `cli/init.ts`, `cli/wizard-project.ts`, `tests/cli-fixtures.ts`.

**Interfaces:** `inspectRepository(h: Host): Promise<RepositoryInspection>` reads remote identity, default SHA, config/callers, settings, labels, secret names and open install PR. `planInstall(snapshot: RepositoryInspection, options: InitOptions, release: ResolvedRelease): InstallPlan`; reuse existing `InitOptions` from `cli/init.ts`. `InstallPlan` contains release SHA, operations, blockers, warnings and next steps; operations are discriminated setting/label/secret-create/file-PR records with stable key and expected current value. `ResolvedRelease` is defined in 2.4; during 2.1 use `{repo:string,sha:string,templates:Record<string,string>,manifest:ReleaseManifest}` fixtures.

- [ ] **Step 1: Add failing regression tests.** Add `plan is pure and preserves config`: `assert.equal(ghWrites.length, 0); assert.equal(plan.operations.some(op => op.kind === 'files' && op.files.some(f => f.path === '.github/factory.json')), false);`. Test missing install, open PR, mismatched caller pin, wrong-case labels, ambiguous lockfiles and local suggestions that disagree with remote default-branch files. Secret values never occur in `JSON.stringify(plan)`.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/install-plan.test.ts tests/cli-init.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Move inspection out of init without executing local project scripts. Existing init options remain supported. Detect unsupported/missing tests as blockers; local manifests only suggest values. Reuse `FileChange`, rendering and label helpers. Import the shared `ReleaseManifest` from task 1.3. Define `ResolvedRelease` in `cli/release.ts` now, without adding network resolution until task 2.4; do not introduce a second incompatible type.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/install-plan.test.ts tests/cli-init.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "refactor: separate repository inspection and install planning"`.

### Task 2.2: Apply plans conditionally and recover partial installs

**Files:** Create `cli/apply-install.ts`, `tests/apply-install.test.ts`; modify `cli/init.ts`, `cli/repo.ts`, `tests/fake-github.ts`.

**Interfaces:** `applyInstall(h: Host, plan: InstallPlan): Promise<ApplyResult>`; `ApplyResult = {completed:string[],pending:string[],pr:number|null,status:"done"|"replan"|"failed",error?:string}`. Consume 2.1 operation keys and preconditions.

- [ ] **Step 1: Add failing regression tests.** Add `remote edit causes replan`: `assert.equal(result.status, 'replan'); assert.equal(overwriteCalls.length, 0);`. Inject failure after each settings/secret/PR boundary and assert rerun completes without rotating a secret, changing existing dry-run, or duplicating the PR. Simulate competing PR creation and assert both converge on the same PR number. Never print a generated secret on failure.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/apply-install.test.ts tests/cli-init.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Recheck expected values before each operation; use Git ref preconditions where available and fail/replan on conflicts. Create the signing secret only if absent immediately before creation. Generate its value inside application, pass on stdin, and discard it. GitHub secret creation is not atomic create-if-absent: serialize applications with a repo-scoped install lock using a dedicated Git ref created atomically, identify the owner with a random nonce, and release only the owned lock. An abandoned lock requires explicit diagnostic/recovery, never automatic takeover of a live operation. Read existing PR after conflict and validate its files. Return partial progress without rollback.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/apply-install.test.ts tests/cli-init.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: apply installation plans with recoverable preconditions"`.

### Task 2.3: Connect wizard and automation and test the terminal path

**Files:** Create `tests/installer-pty.test.ts`, `tests/fixtures/installer-pty.py`; modify `cli/wizard.ts`, `cli/wizard-main.ts`, `cli/wizard-ui.ts`, `cli/factory.ts`, `tests/wizard.test.ts`, `tests/cli-main.test.ts`, `install.sh`.

**Interfaces:** Existing wizard entry point consumes `planInstall`/`applyInstall`; preserve its UI injection. CLI adds `--plan`, `--json`, `--yes`. `main(argv, hostFor, out): Promise<number>` retains its existing injected signature; pending PR has an explicit incomplete result, doctor errors exit 1, missing automation input exits 2.

- [ ] **Step 1: Add failing regression tests.** Add `doctor errors suppress activation`: `assert.equal(exitCode, 1); assert.doesNotMatch(output, /go live:|--body 0/);`. PTY scenarios assert confirmation precedes first write, Ctrl-C/EOF before confirmation writes nothing, credential stdin is redacted, piped bootstrap still reads prompts from terminal, and paths with spaces work. `--plan --json` must parse as one JSON value with no mutation or progress text.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/wizard.test.ts tests/cli-main.test.ts tests/installer-pty.test.ts tests/install.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Route every init path through shared planning/application; no hidden second installation implementation. For `--yes`, refuse ambiguity even if a default could be guessed. Python harness drives a real PTY with fake binaries and a bounded timeout; Node invokes it and asserts exit/output. Do not add a runtime PTY dependency. Include the harness in Linux CI and fail CI if it cannot run.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/wizard.test.ts tests/cli-main.test.ts tests/installer-pty.test.ts tests/install.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: guide installation through a shared plan"`.

### Task 2.4: Ship immutable source archives and release metadata

**Files:** Create `scripts/package-release.ts`, `schemas/release.schema.json`, `tests/release.test.ts`, `tests/package-release.test.ts`; modify `cli/release.ts`, `router/release-manifest.ts`, `release.json`, `install.sh`, `cli/factory.ts`, `cli/repo.ts`, `package.json`.

**Interfaces:** `ReleaseManifest` fields: manifestVersion=1, version, minimumNode, configVersions, callerInterface, stateReadVersions, stateWriteVersion, outputVersions, capabilities, callers. `resolveRelease(h: Host, ref: string): Promise<ResolvedRelease>` resolves a SHA/tag once and loads manifest/templates at that SHA. `packageRelease(repoRoot: string, sha: string, outDir: string): Promise<{archive:string,checksum:string}>` packages only an allowlist from that commit.

- [ ] **Step 1: Add failing regression tests.** Add `target checkout does not set factory pin`: `assert.equal(resolved.sha, archiveMetadata.sourceSha);`. Assert every generated caller uses the resolved SHA even if the tag moves; fork repository is retained. Archive excludes `.git`, `.context`, credentials and site; checksum mismatch, traversal members and interrupted extraction leave the previous installation usable. Reject unsupported Node version before executing CLI source.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/release.test.ts tests/package-release.test.ts tests/install.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Package source, schemas, manifest, templates and launcher from immutable git objects; write source SHA in archive metadata, not inside its own commit. Download/extract into a fresh temp directory, validate paths/checksum then atomically replace installation. Keep bootstrap trust assumptions explicit. Extend the bridge manifest with exact capabilities; do not claim v2 environment or sidecar support yet. Add release packaging script but do not publish artifacts. Run full slice checks.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/release.test.ts tests/package-release.test.ts tests/install.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: distribute a versioned immutable factory CLI"`.
