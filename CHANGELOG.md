# Changelog

One entry per release, newest first. Each release lists its commit SHA so an adopter can copy it into `upgrade`, and says
whether it needs new caller files or only a new pin.

**Nothing has been published yet.** There is no tag, no GitHub release and no archive: the entry below describes an
unreleased checkout, and none of its live gates (`docs/validation/`) has passed: they are PENDING, except the pause-variable probe, which failed and was
replaced by the signed control record, and gate 24, an open decision. See
[the PENDING index](docs/validation/adoption-release.md#pending-gate-index).

**Tag convention (undefined, maintainer to decide).** The repository has no tag naming rule. `factory doctor` tries a tag
named like the pinned release's manifest `version`, with or without a leading `v` (`1.0.0-state3.1` or `v1.0.0-state3.1`), and
errors if that tag now points at a different commit. Fix a convention here before relying on that check.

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
- Documentation: [quick start](docs/quick-start.md), [configuration](docs/configuration.md), [runbook](docs/runbook.md),
  [security and trust model](docs/security.md).

### Changed

- New installations still start in dry run, and **setup is verified before activation guidance is printed**; going live
  (`FACTORY_DRY_RUN=0`) is always your own explicit step.
- A failed factory step the factory cannot name is still retried within `maxAttempts`, and its last attempt now blocks with
  the run link and the failed step; a run with no result blocks at once, and a timeout reads as a cancellation and blocks.
- `upgrade` refuses a step that would strand an issue in flight, and a protocol-changing step needs the drain procedure.

### Not in this release (see "Deferred work" in [docs/design.md](docs/design.md))

OIDC credentials, permission levels in `roles`, more than one active issue, `preset`, `triageLabels`, `commands.extra`,
`toolchain.go`, the Terraform module, configuration version 2 as a supported configuration, a signed release, and any
telemetry service.

### Known limits and open decisions

- **No live gate of the adoption work has passed.** The pause latency ("about one workflow run"), the sandbox's isolation, the control issue's
  behaviour under real GitHub limits and every setup-verification behaviour are designs, not observations.
- **The agent stages (build, fix) install dependencies unsandboxed** as the default branch's own code (gate 24, OPEN).
- `rotate-key --now` with issues in flight leaves the factory paused until `resume --reseal` (writes the first record of the new control chain,
  then resumes; states signed with the replaced key are blocked `key-rotated` afterwards): see the [runbook](docs/runbook.md#rotating-the-signing-key).
  Not run live (gate R). Planned rotation with nothing in flight is unaffected.
- The release archive's checksum is integrity, not authenticity.
- The release label and the tag convention are the maintainer's decisions.
