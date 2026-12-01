# Factory Environment Version Two Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Support a single monorepo working directory and enforce reproducible dependencies and trusted setup.

**Architecture:** Extend the normalized environment with an opt-in config version. Pin preparation files to the baseline while allowing approved head code to run only in the sandbox. Gate dependency changes before any head execution.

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

- Symlinks and traversal through a working directory or setup path must fail (4.1).
- Python requirement includes and npm resolution settings can hide dependency changes (4.2).
- A branch-modified setup file must not replace the baseline copy (4.1, 4.3).
- A dependency change in an intermediate bundle commit cannot evade checks via a final revert (4.2).
- Private credentials or parent process environments must remain inaccessible from lifecycle scripts (4.3).

---

### Task 4.1: Parse environment v2 and pin setup files

**Files:** Create `schemas/factory-v2.schema.json`, `tests/environment-v2.test.ts`; modify `router/repo-config.ts`, `router/environment.ts`, `router/prepare.ts`, `scripts/sandboxed.sh`, `tests/repo-config.test.ts`, `release.json`.

**Interfaces:** Extend parser to accept version 2 with `environment:{workingDirectory,runtimes,packageManager,setup,commands,dependencyPolicy}` using the 3.1 Environment names. `setup` is a list of relative executable script file paths, not arbitrary shell fragments. `validateWorkingDirectory(root:string,relative:string): string`; `materializeSetup(git:Git,baseSha:string,paths:readonly string[],outDir:string): string[]` copies plain baseline blobs to a protected mount.

- [ ] **Step 1: Add failing regression tests.** Add `v2 rejects mixed legacy fields`: `assert.throws(() => parseRepoConfig({...v2,toolchain:{node:'24.x'}}));`. Test absolute paths, `..`, control characters, symlink ancestors, changed head setup script, missing script, executable flags, unsupported manager and unknown fields. `assert.equal(materializedContents, baselineContents)` despite a modified head. Version-1 fixtures still parse unchanged.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/environment-v2.test.ts tests/repo-config.test.ts tests/environment.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Use existing bounded command validators; v2 test remains required, default directory `.`, dependencyPolicy only `unchanged`. Require exact package-manager version. Start with npm/pip only. Resolve/validate directory immediately before each command. Copy setup files into a read-only sandbox mount at a fixed path outside head writes; no symlinks/submodules. Scripts execute under Bash from the protected path with configured cwd and cannot redefine factory tooling. Document that their repository reads still see gated code, requiring sandbox isolation; they are not privileged hooks. Migration is a separate explicit file PR, never implicit parser rewriting.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/environment-v2.test.ts tests/repo-config.test.ts tests/environment.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: add versioned environment configuration"`.

### Task 4.2: Gate dependency changes before branch execution

**Files:** Create `router/dependencies.ts`, `tests/dependencies.test.ts`; modify `router/prepare.ts`, `router/publish.ts`, `router/contract.ts`, `router/environment.ts`, `skills/factory-plan/SKILL.md`, `skills/factory-build/SKILL.md`, `skills/factory-fix/SKILL.md`.

**Interfaces:** `checkDependencyPolicy(git:Git,baseSha:string,headSha:string,env:Environment): {ok:true}|{ok:false,paths:string[],reason:string}`. Inspect npm dependency/resolution fields and complete lockfiles; conservatively block changed unsupported Python dependency formats. No process executes files being inspected.

- [ ] **Step 1: Add failing regression tests.** Add `npm scripts-only change follows risk gate`: `assert.equal(checkDependencyPolicy(git, baseSha, scriptOnlySha, env).ok, true);`; dependency/overrides/optional/peer fields, lockfile, `.npmrc` and workspace dependency changes return false. Python `-r`/`-c` includes are recursively checked, traversal/cycles/remote includes block; v2 unhashed/unpinned inputs block. Iterate each bundle commit so dependency addition then removal still fails publication. Existing plan/diff approval does not override this policy.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/dependencies.test.ts tests/contract.test.ts tests/environment-v2.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Implement manifest parsing as data, never import setup.py or execute a manager for detection. npm permits only known non-resolution metadata/script differences; unsupported changed fields conservatively block. Enumerate tracked nested manifests/lockfiles plus workspace declarations. For Python, permit v1 unchanged inputs; v2 supports local requirements with exact pins and hashes and `pip --require-hashes`; block editable/VCS inputs and unrecognized resolution directives. Validate gated head before prepare releases execution outputs, each bundle commit before publish, and head again before verify/fix. Keep existing risky-path gate for script-only changes.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/dependencies.test.ts tests/contract.test.ts tests/environment-v2.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "feat: enforce unchanged dependency policy before execution"`.

### Task 4.3: Exercise all environments in the real Linux sandbox

**Files:** Create `tests/environment-integration.test.ts`, `tests/fixtures/environments/` (Node, Python, monorepo and hostile-process fixtures); modify `actions/environment/action.yml`, `actions/agent-setup/action.yml`, `.github/workflows/verify.yml`, `.github/workflows/setup.yml`, `.github/workflows/ci.yml`, `scripts/run-environment.ts`, `scripts/sandboxed.sh`.

**Interfaces:** Use 3.1 `runEnvironment`, 4.1 path/setup materialization and 4.2 gate. Existing agent credential scrubbing remains mandatory. Add Linux-only npm/pip manager provisioning at explicit configured versions without cross-boundary caches.

- [ ] **Step 1: Add failing regression tests.** Add integration assertions `assert.equal(checks.exitCode, 0)` for npm locked fixture, hashed local Python wheel fixture and one monorepo directory. A hostile command tests `/proc/1/environ`, parent process access, runner-temp and protected setup writes; assert secret sentinels cannot be read and setup is immutable. Environment-only fixture executes with no real credentials. Verify the baseline-to-head agent sequence and gated-head verifier sequence separately.
- [ ] **Step 2: Run the tests and confirm the new assertions fail on the old behavior.** `node --no-warnings --test tests/environment-integration.test.ts tests/workflows.test.ts`. Failure must identify the missing behavior, not a broken fixture; new-module import failure is acceptable only on the first run.
- [ ] **Step 3: Implement the change.** Use fixtures with offline/local dependencies where possible. Provision bubblewrap in an explicit Linux CI job; record local platform skips. Expose only the minimal read-only setup mount, preserve clean environment/PID isolation, and verify no tokens in output. Install and commands use the configured cwd. Run full slice checks and authorized monorepo setup/failure trials before advertising v2 capability.
- [ ] **Step 4: Verify.** Run `node --no-warnings --test tests/environment-integration.test.ts tests/workflows.test.ts` and `npm run typecheck`; expect zero failures. For workflow changes also run the workflow checks described in the roadmap. Preserve existing tests; update assertions only where this spec intentionally changes behavior.
- [ ] **Step 5: Commit only this task's files.** Stage the listed production/test files and use `git commit -m "test: verify environment contracts across sandbox jobs"`.
