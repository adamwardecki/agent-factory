# Agent Factory adoption architecture

Date: 2026-11-30

Status: Draft for review; authorizes no implementation or deployment.

Scope: Factory CLI, router, workflows, contracts and operational documentation. The site is excluded.

## Intent

Make the path from installing Agent Factory in a repository to receiving the first reviewed PR predictable. Maintainers should discover compatibility problems during setup, understand progress from the issue, and recover without interpreting workflow internals.

Preserve the existing execution architecture: pure decisions, GitHub-backed orchestration, signed state, attempt and SHA binding, agents with read-only GitHub access, and deterministic publication in a separate job. Improve the adoption and operation layers around it.

This specifies the seven changes proposed in the architecture review and incorporates the subsequent CLI review. The existing installer/wizard is the starting point for distribution and guided setup, not work to replace. That review found two remaining requirements: doctor failures must fail setup rather than lead to activation instructions, and the real interactive terminal flow needs coverage. The previously reviewed workspace is no longer present, but its wizard/bootstrap changes are preserved in `754ba81` and the squash merge `9bc6272` (PR #1). Havana does not contain that merge; reconcile against `9bc6272` before implementing the CLI slices.

## Goals and boundaries

Success means a maintainer can install from their own checkout, see the exact changes before applying them, verify the environment before queueing work, follow one issue status comment, and distinguish code failures from setup failures. Stopping must have an explicit, testable guarantee. Upgrades must preserve in-flight work or refuse with an actionable explanation.

Non-goals for this release are a hosted control plane, GitHub App identity, automatic merges, a new agent harness, OIDC/team expansion, increased issue concurrency, Terraform expansion, dependency-changing agents, and arbitrary custom Actions. Keep Node and Python as the supported runtime families. A later phase adds one configured monorepo working directory; multi-project scheduling is not included.

Anti-goals: silently activating after failed setup, advertising merge readiness solely from factory checks, sending infrastructure failures to a code fixer, interpreting agent prose as authority, or gaining usability by exposing write credentials to repository code.

## Approaches

| Approach | Benefits | Tradeoffs |
| --- | --- | --- |
| Improve documentation and wizard prompts only | Small scope; reuses all current behavior | Cannot fix stale pause checks, environment divergence or ambiguous failures |
| Extend the existing architecture with shared contracts and guided operations | Retains tested trust boundaries and deployment model; can ship incrementally | Requires workflow, state and config migration discipline |
| Replace orchestration with a hosted service or GitHub App | Could centralize status and execution control | Introduces hosting, identity and migration work beyond the adoption problem |

Use the second approach, as proposed in the review and requested for specification. Detailed defaults below are design proposals, not previously approved user decisions. Deliver it in ordered slices under this common architecture rather than as one replacement release.

## Current implementation and ownership

The baseline for this document is the Havana checkout at `3dd4f51`.

| Current surface | Change |
| --- | --- |
| `cli/factory.ts`, `cli/init.ts`, `cli/doctor.ts`, `cli/upgrade.ts` | Shared inspection, installation planning, application, verification and status |
| `router/repo-config.ts`, `actions/agent-setup/action.yml`, `.github/workflows/verify.yml` | One normalized environment contract with explicit execution policies |
| `router/publish.ts`, `router/main.ts`, GitHub write helpers | Fresh control checks at each mutation boundary |
| `router/report.ts`, `router/decide.ts`, `router/markers.ts` | Trusted failure classification, recovery policy and human status projection |
| `router/contract.ts`, stage skills, prepare/publish paths | Versioned structured outputs alongside prose |
| `templates/`, reusable workflows, `cli/repo.ts` | Setup verification caller and release compatibility metadata |

Today, the publisher checks a startup `paused` boolean before each planned write; it does not refresh the pause variable. Verification reduces the whole verify job to success/failure, including failures before tests. Plan touches and review counts are parsed from Markdown. The CLI derives installation pins from a local factory checkout. Configuration version, caller interface and state version are currently 1. Some features described in `docs/design.md` are aspirations rather than implemented capabilities; this document does not implicitly enable them.

## Architecture and invariants

```mermaid
flowchart TD
  CLI[CLI or setup wizard] --> Inspect[Repository inspection]
  Inspect --> Plan[Installation plan]
  Plan --> Apply[Apply settings and propose files]
  Apply --> Setup[Setup verification]
  Setup --> Ready[Ready to queue]
  Issue[Issue commands] --> Router[Pure decision engine]
  Router --> Prepare[Trusted preparation]
  Prepare --> Agent[Read-only agent and sandbox]
  Agent --> Validate[Deterministic output validation]
  Validate --> Guard[Fresh control and attempt checks]
  Guard --> Publish[GitHub mutation]
  Publish --> State[Signed state and human status]
  State --> Router
  Env[Normalized environment contract] --> Setup
  Env --> Agent
  Env --> Verify[Restricted verification]
  Router --> Verify
  Verify --> Router
```

Repository configuration is read from the default branch and pinned to a resolved commit for each run. Branch code cannot replace configuration, commands, workflow implementation or factory scripts. Environment reuse shares configuration and execution semantics, never credentials. The signing key and write token remain outside every job that executes repository code. No new service or database is introduced.

Machine state remains authoritative only after signature validation and current-attempt validation. User-facing prose is a projection. Duplicate reports, late artifacts and retries must remain idempotent. Runtime schema validators reject unsupported versions and unknown fields. JSON Schema is documentation/editor support, not a substitute for runtime validation.

## 1. Trustworthy control and recovery

### Pause and stop

Replace captured control values with a control reader. Immediately before each external mutation, reread pause and the relevant signed issue state. This includes each API mutation inside a compound publisher operation, Git pushes, and router mutations and dispatches. A check at the start of a multi-write operation is insufficient. API retries repeat the guard; a failed guard read fails closed.

The guarantee is: after a guard observes pause, that operation starts no further work mutations. A request already authorized or in flight can finish. Pause is not transactional rollback, and the CLI must not promise zero writes after its command returns. Completed partial work stays in place and is reconciled idempotently.

The CLI sets pause, verifies it can read back the setting, and reports the active run links. Cancellation is an explicit `factory pause --cancel-active` option, limited to verified factory runs; failure to cancel is reported separately from successful pause. Cancellation and writing the pause control are control-plane exceptions to the work-mutation guard. They must not be blocked by the pause they establish. No issue status mutation is required while paused; `factory status` shows repository pause directly.

Preserve `/stop` as issue-scoped invalidation of the current attempt, with best-effort cancellation. It must work while paused: process authorized stop commands before the router pause short-circuit. Signed stop-state persistence, its status/label update and cancellation are narrowly scoped control-plane exceptions; they may not dispatch or publish stage output. Resume reconciles any authorized stop comments received while paused before considering a restart, including comments whose event delivery was missed. Publication guards also reject a current attempt when a newer authorized stop command is present but not yet reconciled; they must not rely on the first post-resume sweep winning that race. Resume removes pause but does not restore authority to stale attempts or unblock stopped issues. A sweep reconciles the surviving current attempt and creates a fresh attempt when the previous run must restart. An old artifact is never republished under a new attempt. Deliberately, a run cancelled by `pause --cancel-active` is a cancellation, which blocks its issue with the run link (spending no attempt and no fix round) and needs an explicit `/retry` after resume; it is not restarted automatically, and the status text says so.

**Outcome (2026-12-02):** the sandbox probe failed with 403, so the signed control record is specified in [2026-12-02-signed-control-record-design.md](2026-12-02-signed-control-record-design.md) and supersedes the direct variable read. The original requirement follows for history.

Before implementation, prove in the sandbox that the workflow identity can freshly read the repository variable with the intended permissions. Do not assume CLI administrator access implies workflow access. If that is unavailable, use a per-repository signed control record readable by the workflow identity, with pause/resume as its only writers; specify its storage and monotonic revision in a small follow-up design before shipping this slice. No PAT or App credential is introduced implicitly. This platform check is a release gate, not permission to keep the stale snapshot.

### Failure contract

Trusted workflow/reporting code emits a versioned result containing:

```text
version, stage, attempt, runId, runAttempt, sourceSha,
status: passed | failed | cancelled,
category: authentication | environment | tests | output-contract | infrastructure | unknown,
code, failedStep, retryable, summary, recoveryAction
```

`code` is a stable machine identifier; `summary` is bounded, sanitized text. `recoveryAction` is an allowlisted action identifier rendered by factory code, not an arbitrary command supplied by an agent. The router verifies repository, workflow, run attempt, stage, issue attempt and source SHA using GitHub data. Dispatch payloads only identify a result to inspect. Missing or malformed results become `unknown`, never success. Agent-written claims cannot certify credentials, verification success or retry policy.

| Failure | Next behavior |
| --- | --- |
| Authentication rejected | Block; show credential renewal steps, then `/retry` |
| Usage limit | Infrastructure code `usage-limit`; wait/retry with a documented delay and bounded attempts |
| Runtime, sandbox or install failure | Block as environment; name the failed setup step and configured command |
| Configured test/lint/typecheck failure on PR head | Enter the existing bounded fix loop |
| Output validation failure | Retry the producing stage within its attempt limit, with validation diagnostics; never advance |
| Confirmed transient runner/API failure | Retry the same stage within attempt limits, without consuming a code-fix round |
| Cancellation, or a run with no result | Block with run link; no automatic code fix |
| Unknown failure of a factory step | Retry within `maxAttempts`, then block with run link; no automatic code fix |

A failing command proves that step failed, not why. Only known structured signals justify infrastructure classification; do not infer causes from unrestricted log text. The same test failure on the default branch during setup blocks onboarding, rather than starting a fixer. A repository with no configured required test is not verified. Existing attempt, fix-round and rebase limits remain separate.

## 2. Issue status as the operational interface

Extend the existing signed state comment rather than adding a second competing status record. Render these fields deterministically: activity and start time, latest completed result, wait/failure reason, required action and authorized role, named links to plan/run/PR, and what happens next. Derive action authority from the existing roles; never grant it through displayed prose.

Examples:

> **Waiting for approval** — The plan touches `AGENTS.md`. A configured approver can review the linked plan and comment `/approve`; an authorized operator can `/stop`.

> **Environment setup failed** — Dependency installation failed before tests ran. Correct the installation configuration, rerun setup verification, then comment `/retry`. No code-fix round was spent.

> **Factory checks passed** — Verification and agent review passed for the linked commit. Repository checks and human review still determine whether it can merge.

Retain compact machine state and named links, not full logs. `factory status [--issue N] [--json]` reads the same state and live pause setting. Unknown or invalid signatures produce a diagnostic rather than a trustworthy-looking status. A new PR head invalidates the displayed verification claim for the previous head. Do not call GitHub merge requirements satisfied unless independently checked; otherwise display them as not assessed.

## 3. Installation as inspect, plan, apply

Expose three reusable layers with no prompt logic in the domain layer:

1. **Inspect:** read repository identity/default branch, installed callers, config, settings, secret names and project manifests. Never execute project scripts during detection. Local files may supply suggestions; installation uses remote default-branch state as its authority.
2. **Plan:** a pure transformation producing the release pin, file diffs, required settings/labels, missing secret names, blockers, warnings and follow-up steps. Preserve existing config and pins unless an explicit repair/upgrade targets them. Every proposed mutation has a stable operation key and expected current value.
3. **Apply:** recheck preconditions and apply approved operations idempotently. Repository files go through a PR. Settings changes are individually reported. On partial failure, return completed/pending operations and rerun instructions; do not roll back unrelated user changes. Changed preconditions require replanning.

The existing wizard and noninteractive flags call these layers. `factory init --plan --json` is read-only; `factory init --yes` applies only a fully specified plan and errors when ambiguity requires input. Normal interactive init shows the concrete plan before its existing confirmation. Credentials are passed through protected input, never JSON plans or logs. Secret existence means only that it is configured, not valid.

The released CLI runs from a target checkout without a factory source clone. Reuse the reviewed bootstrap/launcher and ship a versioned release archive containing CLI source, schemas, templates and release metadata. Require the declared Node runtime and `gh`, preserving zero runtime dependencies. The release archive records the immutable source SHA; maintainers can choose another full SHA or supported release version explicitly. Archive checksums detect corruption; they do not establish an independent trust root.

Detection proposes package manager, runtime and scripts. Ambiguous lockfiles, multiple roots or missing tests require explicit choices; never silently choose the first file. Noninteractive flags provide the same choices. Failed final doctor checks return nonzero and suppress activation instructions. Installation PR pending is a legitimate incomplete state, not a successful environment verification.

## 4. Setup verification and readiness

Add `factory verify-setup`, backed by a dedicated manually dispatched caller workflow installed by PR and pinned with the other callers. It runs only the resolved default-branch commit; no user-supplied branch/ref or issue input permits testing unapproved code. It can run while normal work is in dry-run mode. A paused factory refuses new setup verification until resumed.

The run has separate trust domains:

- **Prepare:** validate release/config/caller compatibility; resolve immutable source SHA and environment digest.
- **Environment:** provision runtimes, install dependencies and run configured checks in the existing secret-free sandbox. Exercise the same runner helpers as ordinary verification.
- **Credential/model probe:** separate job with the Claude credential, no target checkout or repository code. Make one minimal, bounded request per distinct configured model, with no tools or repository context. Report model access without recording the credential or raw response.
- **Artifact validation/report:** transfer a harmless fixture through the artifact path and validate it with factory code. Hold no code-publishing authority; create no branch, PR, issue or review. Produce a structured report and Actions summary.

The reusable workflow enforces model-spending authorization independently of the CLI: the original dispatch actor must be a configured `roles.queue` login from default-branch config. Repository Actions permission alone is insufficient. Verify that actor and the explicit model-usage input in trusted preparation before exposing the credential to the probe job. A non-queue administrator may install and run environment-only verification but must ask a configured queue user to run the model probe. Before dispatch, show that the model probe consumes usage. Interactive execution requires acceptance; automation requires `--allow-model-usage`. A run without this opt-in may test the environment but remains partially verified. Timeouts and failed steps fail the run. Artifact provenance is checked against the exact run/workflow; artifact contents alone cannot assert success. Fixture transfer validates plumbing, not every behavior of a live agent.

Readiness is derived from remote facts, not an installer-local success flag:

| State | Meaning / next action |
| --- | --- |
| Installation PR pending | Merge the proposed callers/config |
| Configuration invalid | Fix specified doctor findings |
| Credentials missing | Configure the named secret |
| Verification required or partial | Run/complete setup verification |
| Verification failed | Fix the named failed step and rerun |
| Ready to queue, dry run enabled | Explicitly activate when satisfied |
| Ready to queue, active | Queue an issue |
| Paused | Resume when appropriate |

Persist verification as a workflow result plus a bounded versioned artifact, indexed through Actions runs. Bind it to repository, default-branch SHA, factory SHA, config/environment digest, model set, and observed credential update timestamp when available. Report expiration or unavailable evidence means verification required. Any default-branch SHA change invalidates setup readiness conservatively; issue status still records the original verification result. A new successful run supersedes a failure only for the same current binding.

Setup readiness gates the CLI's activation guidance, not every subsequent issue dispatch. Established installations keep working if setup evidence expires or normal default-branch development advances. Router safety checks remain independent. Verification never automatically changes `FACTORY_DRY_RUN`.

## 5. Shared repository environment

Introduce configuration version 2 with an `environment` section. Its normalized contract contains `workingDirectory`, Node/Python runtime versions, optional package-manager name/version, `setup` commands, install/check commands and dependency policy. Exact JSON field layout is left to implementation, but these semantics are fixed:

- Default working directory is `.`. A single repository-relative directory applies to install and checks; reject absolute paths, `..` traversal and symlink escapes. A monorepo may install at root and invoke a workspace script as its check; no implicit package graph is introduced.
- All configured command strings come from the resolved default branch. Explicit environment setup script files are copied from that commit into a factory-controlled read-only location and executed from there, not resolved anew on the PR head. Their supported scope is environment preparation, not loading alternate head scripts. Install lifecycle hooks and tests may execute code from the current checkout inside the secret-free sandbox: baseline for agent dependency installation and setup verification, gated head for ordinary verification. This distinction preserves meaningful tests of proposed code; pinning a command string does not make the code it invokes trusted. Version-1 configuration normalizes to the current root behavior without a file rewrite.
- Version-2 config uses `environment` instead of top-level `toolchain`/`commands`; mixing both forms is rejected. Migration is an explicit PR, after the compatible callers are installed.
- Setup commands run only within the secret-free repository sandbox. Runtime/package-manager provisioning is factory-owned. Arbitrary custom Actions and privileged system setup are deferred; unsupported requirements fail with instructions.
- Package managers must have a pinned version where supported. Version-2 npm uses a lockfile-compatible frozen install. Version-2 pip uses a fully pinned, hash-checked requirements file with `--require-hashes`; unresolved constraints, editable installs and unpinned VCS inputs are unsupported. Version-1 pip commands retain their existing behavior and can pass setup verification, but the report explicitly says dependency resolution is not reproducible when inputs are unpinned. Do not silently rewrite those commands or claim frozen installation. Migrating to v2 requires the maintainer to supply the pinned requirements. Additional package managers require declared capability and verification fixtures before detection offers them.
- Dependency policy is `unchanged`. Dependency-resolution inputs must match the pinned default-branch baseline before branch execution; reject changes to lockfiles and dependency-bearing manifest fields. Script-only manifest changes remain subject to the existing risky-path approval gate. If a format cannot be compared safely, block it for human handling.
- Build/fix installs from the trusted baseline before switching to the gated branch; verification installs on the gated head only after the dependency-policy gate. Setup verification exercises baseline install/check behavior. Document these intentional differences instead of hiding them behind one helper.

Factory-owned environment helpers are shared by setup verification, build/fix and verify. Keep the existing agent credential isolation; repository command subprocesses receive no Claude credential, signing key or write token. No dependency or executable cache crosses a trust boundary in this release.

## 6. Structured agent outputs

Replace orchestration parsing of new agent prose with versioned JSON sidecars. Stage output bundles remain untrusted input.

| Stage | Machine output | Human output |
| --- | --- | --- |
| Plan | `plan.json`: version, outcome, touches | `plan.md`: rationale, scope and checks |
| Review | `review.json`: version, findings with severity and text | `review.md`: explanation |
| Build/fix | Existing validated git bundle; versioned result envelope declaring completion | Existing PR/fix text |

The plan outcome uses the existing triage values. Touches use repository-root-relative paths, with a trailing slash for a directory; no absolute paths, traversal, controls or globs. Empty touches are invalid for `ready-for-agent`. Preserve directory-aware risky-path checks. Actual commit/diff inspection remains mandatory; declared touches cannot authorize hidden changes.

Review severities are `blocking` and `nit`; factory code derives counts and verdict from findings so they cannot disagree. The publisher stamps source SHA, run identity and attempt from trusted preparation, ignoring/rejecting agent identity fields. Missing, mismatched or unsupported sidecars fail the output contract. Human prose need not follow headings or contain control markers. The publisher owns all markers, sanitizes prose, limits sizes, and signs the combined machine payload and rendered document.

Do not keep essential structured results only in expiring artifacts: persist validated plan/review data in the signed GitHub record that later stages read. Keep bounded JSON and text within the existing comment/body limits. JSON cannot introduce file reads, commands or GitHub mutations beyond the existing allowlisted output contract.

During migration, readers accept historical signed legacy records as well as new records. The expected agent output format is fixed by the producing release/attempt. Missing JSON from an attempt that requires it is an error, never a fallback to Markdown parsing. Old in-flight attempts may finish under their original contract; incompatible upgrades drain active attempts first.

## 7. Releases and compatibility

Ship `release.json` with manifest version, release version, minimum Node version, supported config versions, caller interface version, readable/writable state versions, output contract versions, supported capabilities and the required caller inventory. Release artifact metadata binds this manifest to the source SHA without requiring a commit to contain its own hash.

Resolve friendly release versions once, display the resulting full SHA, and pin every caller to that SHA. Fetch templates and schemas from that exact commit. No moving tag appears in generated callers. Keep fork/mirror support through the configured factory repository.

Doctor inspects every factory reusable-workflow reference, not merely the first. It verifies repository, SHA, required callers (including setup verification), interface and supported config capabilities. Allowed-actions checks evaluate the actual proposed pins. Unknown policy constructs produce an explicit unresolved diagnostic rather than guessed compatibility.

Upgrade plans show compatibility, caller/config diffs, verification invalidation and any required intermediate release. Retain the current adjacent-version constraint and additionally check explicit manifest compatibility ranges. Refuse downgrades that cannot read persisted state and upgrades that would strand active attempts. For a protocol-incompatible upgrade, opening a PR is insufficient to establish safety: the operator must pause, explicitly stop each remaining active issue and cancel its verified factory runs, then wait for those runs to terminate before applying the upgrade plan. Paused attempts are not expected to complete naturally. Leave the repository paused through merge and post-merge doctor. Once no active attempts remain and compatibility checks pass, explicitly set dry-run to `1`, then resume into dry-run to run setup verification (which refuses to start while paused). Activation is a separate explicit step after successful verification; stopped issues require explicit retry after resume. Before the first incompatible protocol change, ship an intermediate release containing these stop/publication guards. Installations whose outgoing release lacks them must first upgrade to that compatible bridge release; a new release cannot protect already-running old publisher code. The CLI refuses such an upgrade plan while active attempts exist. On resume, reread installed caller pins and signed state; refuse to resume if any active attempt belongs to an incompatible protocol. At runtime, preparation/report/publication reject incompatible producing-release contracts even if the caller PR was merged manually outside this process. This makes the runtime check the safety boundary and the drain procedure the normal upgrade path. An upgrade never automatically resumes work. Do not automatically rewrite user configuration to enable new capabilities.

Ship schema, quick start, security/trust model, recovery runbook and changelog with each release. Separate currently supported features from deferred design in `docs/design.md`. Add no telemetry service: measure sandbox trial installation completion, time to first reviewed PR, manual interventions and failure categories from CLI/workflow timestamps and reports.

## Delivery sequence

| Slice | Deliverable | Exit condition |
| --- | --- | --- |
| 1 | Fresh pause guards, trusted failure classification, actionable status | Stop race and recovery tests pass; live variable-read feasibility proven |
| 2 | Reconcile existing wizard; inspect/plan/apply; release archive and minimal manifest | Real terminal setup works; rerun is idempotent; failed doctor cannot imply activation readiness |
| 3 | Normalize current environment, setup verification workflow, readiness reporting | Fresh Node and Python sandbox repos verify before first issue |
| 4 | Config v2, one working directory, pinned package managers and restricted setup commands | Representative monorepo verifies; dependency-policy enforcement precedes branch execution |
| 5 | Structured stage outputs, migration readers, complete capability/schema/release documentation | Legacy active-state migration and stale-result rejection pass; no prose-derived authority for new attempts |

Minimal metadata and environment normalization arrive before their dependent slices; full capabilities and schema evolve with each slice. Keep protocol changes versioned and small enough that one release reads its own state format and its immediate predecessor. Approving this design is followed by a separate implementation plan; it is not authorization to run paid probes or publish a release.

## Acceptance and verification

Use existing unit tests for pure planning, decisions and schemas, plus integration fixtures at trust boundaries. Required scenarios:

1. Pause changes between two mutations, including within a compound operation. The next guard prevents the second write; unreadable control fails closed. An in-flight request may finish and is reported as such.
2. Stop/new attempt arrives while old output uploads. Neither the old result nor its completion report advances state. Resume cannot resurrect it.
3. Install or sandbox failure spends no code-fix round; PR test failure does. Duplicate failure reports do not increment counters twice. Unknown failure never becomes passing verification.
4. Clean install, pending installation PR, partial settings failure and repeat install preserve user state. Noninteractive missing input fails with a specific argument name. Use PTY tests for piped bootstrap, prompt input, cancellation, credential handoff and nonzero doctor exit; assert secrets are absent from captured output.
5. Setup verification covers valid/invalid credentials, unavailable model, failing baseline tests, missing artifact, wrong run artifact and timed-out jobs. No code change is published; no repository process sees the credential or signing key.
6. Changed source/config/factory/model binding, expired artifact and unreadable credential metadata cannot masquerade as fresh full verification. Existing active factories are not globally disabled by stale onboarding evidence.
7. Shared environment fixtures exercise Node, Python and the configured monorepo directory. Traversal/symlink escapes and dependency changes block before branch execution; script-only manifest changes follow approval policy.
8. Structured contracts reject malformed/oversized JSON, unsupported versions, unsafe paths and forged identity. Prose formatting changes do not alter approved touches or review verdict. Actual diff inspection still catches undeclared risky changes.
9. Upgrade fixtures cover mixed caller pins, missing setup caller, actual-SHA policy allowlists, legacy signed records, incompatible active attempts and required intermediate releases.
10. A disposable repository goes through installation, setup verification, one normal reviewed PR, one recoverable setup failure and stop/resume. Record manual interventions and run links as release evidence.

For implementation, run repository typecheck, lint and the relevant test suites; run the full suite before integration. This spec itself changes no runtime behavior. Live GitHub and model behavior must be validated during the release work; local mocks do not prove platform permissions or credential isolation.

## Builder discretion and review decisions

The builder may choose module names, internal TypeScript types, exact config JSON spelling within the specified semantics, human copy, bounded size limits no larger than existing GitHub limits, and fixture organization.

The defaults to review are: retain the existing bootstrap distribution; conservatively invalidate onboarding evidence on any default-branch change without gating ordinary dispatch; make pause best-effort at request boundaries; keep dependency changes unsupported; and defer arbitrary custom Actions and multi-project scheduling. The pause control storage fallback requires a follow-up decision only if the platform probe disproves direct variable reads.
