# Interactive Installer Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Install agent-factory from an existing project using a colorful interactive curl wizard.

**Architecture:** A Bash bootstrap creates and cleans a temporary checkout. A dependency-free TypeScript wizard
collects editable defaults and reuses `init`, preflight and remote configuration readers. Terminal rendering and
local project detection are separate from the orchestration so the real installer can be tested with fake GitHub.

**Tech Stack:** Bash, Node >=22.18, built-in readline/child_process, existing node:test suite.

**Spec:** `docs/superpowers/specs/2026-11-17-install-wizard-design.md` (approved; no mascot).

## Global Constraints

- Support macOS and Linux; no runtime packages, system package installation or shell profile changes.
- Honor NO_COLOR, dumb terminals, narrow terminals and pipe-to-shell stdin.
- Preserve existing remote configuration, secrets, pins and live/dry-run settings.
- New installs use dry-run; no auto-merge, issue queuing or automatic live activation.
- Do not execute project scripts while detecting defaults.

## Review Focus

- Piped shell input must not consume prompt input; bootstrap attaches the wizard to /dev/tty.
- Unsupported package managers must not silently get npm commands; detection asks rather than guessing.
- A pending install PR must be treated as existing configuration on reruns.
- Cancellation must not falsely promise no changes after init has started.
- The temporary checkout disappears, so final follow-up commands must work independently of it.

### Task 1: Project detection and terminal presentation

Files: `cli/wizard-project.ts`, `cli/wizard-ui.ts`, `tests/wizard-project.test.ts`, `tests/wizard-ui.test.ts`.

- [x] Write and run failing tests for npm scripts/lockfile detection, malformed metadata, alternate package managers,
  and color/narrow/plain rendering.
- [x] Implement `detectProject(dir)` and `factoryBanner(options)` with the approved factory palette, no mascot.
- [x] Add built-in readline prompts, stage output and a spinner only during work. Verify the focused tests.

### Task 2: Wizard orchestration

Files: `cli/wizard.ts`, `cli/wizard-main.ts`, `tests/wizard.test.ts`.

- [x] Write failing tests using the existing fake Host for defaults, edits, cancellation, pending/existing config,
  skipping credentials, preserving credentials and dry-run behavior.
- [x] Implement `runWizard(options, ui, hostFor)` with existing preflight/config/init helpers. Validate before writes.
- [x] Wire the local entry point to gh login, repo detection, the checkout's SHA/templates and interactive credentials.
- [x] Run focused tests and typecheck.

### Task 3: Curl bootstrap and documentation

Files: `install.sh`, `tests/install.test.ts`, `README.md`.

- [x] Write failing subprocess tests for help, bad flags, prerequisites, cleanup and forwarding project/repo arguments.
- [x] Implement temporary checkout, optional ref selection, /dev/tty prompts, cleanup traps and a doctor mode.
- [x] Update README with the curl command, prerequisites, lifecycle and local development invocation.
- [x] Run Bash syntax checking, typecheck, lint, full tests and a local pseudo-terminal walkthrough with fake GitHub.
- [x] Review the complete diff, address findings and summarize verified behavior and unpublished URL limitation.
