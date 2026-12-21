# Changelog

One entry per release, newest first. Each release lists its commit SHA so an adopter can copy it into `upgrade`, and says
whether it needs new caller files or only a new pin.

**Releases are published since 2026-12-04**, one per commit on `main` that passes CI. Most live gates
(`docs/validation/`) are still PENDING. The exceptions: the pause-variable probe, which failed and was replaced by the signed
control record; gate 24, an open decision; and the gates marked PASSED in their files, from the 2026-12-03 pre-release
rehearsal and the 2026-12-04 rehearsal against release `v1.0.0-state3.1-141bc69`. See
[the PENDING index](docs/validation/adoption-release.md#pending-gate-index).

**Tag convention.** Every commit on `main` that passes CI is released by `.github/workflows/release.yml` under the tag
`v<release.json version>-<short sha>`; tags are never moved. `factory doctor`'s moved-tag check reads only a tag named exactly
like the manifest `version`, which this convention never creates.

## Unreleased (manifest label `1.0.0-state3.1`, a placeholder)

Commit SHA: to be filled in at publication (callers pin it). Upgrading from an earlier install needs the **bridge**: see
[the runbook](docs/runbook.md#upgrading-and-draining). New caller files: `factory-control.yml` and `factory-setup.yml`
(`upgrade` adds them); the caller interface stays 1.

### Added

- **Control and recovery.** Pause and resume are a signed, hash-chained record on a control issue, written only by the
  control workflow (`factory-control.yml`); every write is guarded immediately before it by a fresh read of that record, the
  issue's signed state, a pending `/stop` and the installed caller pins. `factory pause [--cancel-active]` says whether the
  pause is *confirmed* or *variable only*; `resume` verifies a fresh status first. `/stop` works while paused.
- **Failure classification and status.** A failed run is classified from the jobs API (code, category, recovery action);
  environment failures never spend a code-fix round. Each issue's state comment says what is happening, why, the next action
  and who may take it; `factory status [--issue N] [--json]` shows the same text from a verified report. "Factory checks
  passed" is claimed for one commit only, and never says the repository's merge requirements are satisfied.
- **Installation as inspect, plan, apply.** `factory init --plan [--json]` and `--yes`; one installation pull request; reruns
  are idempotent; the install lock is a Git ref that is never removed automatically.
- **A versioned release archive** (`agent-factory.tar.gz` plus a checksum) installed by `install.sh`, and `scripts/package-release.ts`
  to build it. Callers pin the full commit SHA; a tag is resolved once.
- **Setup verification.** `factory verify-setup [--allow-model-usage] [--no-wait]` runs the default branch's environment in the
  secret-free sandbox and one minimal request per configured model, and derives a readiness from remote facts. It never
  changes `FACTORY_DRY_RUN`.
- **A normalized environment** shared by verify, setup verification and the agent install; configuration version 2 (one
  working directory, pinned setup scripts, pinned package managers) is **parsed but not advertised**.
- **A dependency policy** (`unchanged`): a branch that changes dependency inputs is rejected before any of its code runs; a
  branch that is only behind a dependency change on the default branch goes to the rebase fixer instead.
- **Structured stage outputs** (output contract 2): plan, review and completion results are validated JSON, persisted in signed
  state version 3, bound to the release and attempt that started them. Missing JSON never falls back to Markdown.
- **Release and caller compatibility.** `release.json` (capabilities `fresh-control`, `failure-classification`,
  `install-plan`, `release-archive`, `setup-verification`, `structured-outputs`); `upgrade <sha|tag> [--plan]`, `doctor
  --status`, `set-dry-run`; every caller reference is read, and the runtime pin guard shares the CLI's reader so a quoted or
  templated reference blocks instead of being skipped.
- **Verify on a macOS runner** (configuration version 2, `environment.runner: "macos"`). The verify job and setup
  verification's environment job run on `macos-15`, in a new sandbox (`scripts/sandboxed-macos.sh`: a user of its own plus a
  Seatbelt profile). Prepare, publish, report, the router and the **agent stages stay on Ubuntu**: on macOS the agent's
  environment scrub keeps nothing out of reach (platform check, `docs/design.md` "macOS runners"). `swift build` and
  `swift test` need `--disable-sandbox`. `doctor` reports the runner and warns that macOS minutes cost about 10x. The callers
  don't change.
- Documentation: [quick start](docs/quick-start.md), [configuration](docs/configuration.md), [runbook](docs/runbook.md),
  [security and trust model](docs/security.md).

### Fixed

- **`set-dry-run` refuses while an upgrade pull request is open.** It only checked the pause, the pins and the runs, so with the upgrade
  unmerged it set dry run anyway, against the runbook. Found live on 2026-12-04.
- **The allowed-actions check reads the actions a third-party action uses.** `doctor` and `upgrade` passed a policy under which
  GitHub refused the agent job, because `claude-code-action` runs `oven-sh/setup-bun`; they now read each action's definition at
  its pinned commit. They also no longer report the factory's references as refused in a repository with the factory's owner,
  which GitHub admits under any policy. Found live on 2026-12-04.
- **A broken `factory.json` fails the router run** with an error annotation, and the issue whose `/retry` (or other command,
  label or review) woke the run is told why, when it carries a factory label. Before, the run succeeded and only its log said
  `Config error`. Found live on 2026-12-04.

### Changed

- New installations still start in dry run, and **setup is verified before activation guidance is printed**; going live
  (`FACTORY_DRY_RUN=0`) is always your own explicit step.
- A failed factory step the factory cannot name is still retried within `maxAttempts`, and its last attempt now blocks with
  the run link and the failed step; a run with no result blocks at once, and a timeout reads as a cancellation and blocks.
- `upgrade` refuses a step that would strand an issue in flight, and a protocol-changing step needs the drain procedure.

### Fixed by the pre-release rehearsal

- The setup probe passed `--tools ""`, which claude-code-action turns into a flag with no value, so every probe failed; it
  passes `--tools=` (the agent SDK's own form for no tools).
- A token Claude does not accept now answers "Not logged in" with status 401, which the probe and the agent job did not
  recognise; both read a 401 before the first model call as `credential-refused`.
- The agent job failed after a successful agent at "Post Set up the agent environment": the runner reads the local
  `agent-setup` action again for its post step, after the job had moved `.factory-src` out of the workspace (and would have
  read whatever the agent left there). The job's last step puts the factory's own copy back.

### Not in this release (see "Deferred work" in [docs/design.md](docs/design.md))

OIDC credentials, permission levels in `roles`, more than one active issue, `preset`, `triageLabels`, `commands.extra`,
`toolchain.go`, the Terraform module, configuration version 2 as a supported configuration, a signed release, and any
telemetry service.

### Known limits and open decisions

- **Most live gates of the adoption work are still PENDING.** A pre-release rehearsal (2026-12-03, unreleased commit, disposable
  repository) ran install, setup verification with models, a reviewed PR to `ready`, a setup failure and its recovery, and
  pause, `/stop`, resume and `/retry`; it measured a pause latency of 28 seconds (to the running job's next write) and found
  and fixed three bugs (below). Gate runs on 2026-12-04 against a published release passed more of them; setup-verification
  gates 17 and 21 and upgrade-compatibility gate 6 failed when observed (gate 10 too, since fixed). See [the rehearsal evidence](docs/validation/adoption-release.md#evidence).
- **GitHub did not run the router's schedule** in the rehearsal repository for more than five hours. Anything that waits for
  the sweep (a retry, a wait after a pause) waits until another event wakes the router. Not yet decided: a shorter path that
  does not depend on `schedule`.
- **The agent stages (build, fix) install dependencies unsandboxed** as the default branch's own code (gate 24, OPEN).
- `rotate-key --now` with issues in flight leaves the factory paused until `resume --reseal` (writes the first record of the new control chain,
  then resumes; states signed with the replaced key are blocked `key-rotated` afterwards): see the [runbook](docs/runbook.md#rotating-the-signing-key).
  Not run live (gate R). Planned rotation with nothing in flight is unaffected.
- The release archive's checksum is integrity, not authenticity.
- The release label and the tag convention are the maintainer's decisions.
