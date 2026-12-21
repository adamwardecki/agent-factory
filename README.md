# agent-factory

[![CI](https://github.com/adamwardecki/agent-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/adamwardecki/agent-factory/actions/workflows/ci.yml)
[![Pages](https://github.com/adamwardecki/agent-factory/actions/workflows/pages.yml/badge.svg?branch=main)](https://github.com/adamwardecki/agent-factory/actions/workflows/pages.yml)
[![Status: pre-release](https://img.shields.io/badge/status-pre--release-ef5a24)](docs/validation/adoption-release.md#pending-gate-index)
[![Node 22.18 or newer](https://img.shields.io/badge/node-%E2%89%A522.18-2a2420)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-2a2420)](LICENSE)
[![Live demo](https://img.shields.io/badge/demo-live-ef5a24)](https://adamwardecki.github.io/agent-factory/)

[![An issue moves across a hand-drawn factory floor: queued, planned, built, sent back by review, fixed and marked ready](docs/assets/factory.gif)](https://adamwardecki.github.io/agent-factory/)

Turns GitHub issues labelled `agent:queued` into reviewed pull requests, using Claude Code agents that run in GitHub
Actions. You queue issues and merge PRs; agents plan, build, review and fix in between.

[Landing page](https://adamwardecki.github.io/agent-factory/) ·
[Quick start](docs/quick-start.md) ·
[Configuration](docs/configuration.md) ·
[Runbook](docs/runbook.md) ·
[Security](docs/security.md) ·
[Changelog](CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md)

> [!WARNING]
> **Status: pre-release quality. Start with a disposable repository.**
>
> - Since 2026-12-04, each commit on `main` that passes CI is published as a release.
> - The adoption rehearsal passed against a published release on 2026-12-04, but most live gates are still **PENDING**. See
>   [the PENDING index](docs/validation/adoption-release.md#pending-gate-index).

## How it works

```mermaid
flowchart LR
    queued(["agent:queued"]) --> planning["planning<br/>agent plans"]
    planning -- "/approve<br/>if risky" --> building["building<br/>agent opens a PR"]
    building -- "/approve<br/>if risky" --> ci["ci<br/>your checks run"]
    ci -- "pass" --> review["in-review<br/>agent reviews"]
    ci -- "fail" --> fixing["fixing<br/>agent fixes"]
    review -- "changes needed" --> fixing
    fixing --> ci
    review -- "approved" --> ready(["ready"])
    ready --> merge(["you merge"])
```

- **One comment on the issue** holds the signed state and says what is happening, what it waits for and who may act.
- **Risky changes wait for you.** A plan or diff that touches a sensitive path (workflows, agent instructions, dependency
  manifests, your own `riskyPaths`) stops at `awaiting-approval` until someone comments `/approve`.
- **The fix loop is capped** at 3 rounds by default. After that, or on any failure the factory can't recover from, the issue
  is `blocked` and its comment says what to do.
- **`ready` is not "safe to merge".** It means the factory's checks and the agent review passed for one commit. Your own CI,
  branch protection and human review are yours, and the factory never merges.

### Comment commands

Comment on the issue or its PR. Who may do what comes from `roles` in `.github/factory.json`.

| Command | Who | Does |
|---|---|---|
| `/approve` | `roles.approve` | Continues past a risky plan or diff |
| `/stop` | `roles.queue` or `roles.approve` | Blocks the issue now and cancels its run. Works while the factory is paused |
| `/retry` | `roles.queue` | Restarts a blocked issue as a new attempt |

## Requirements

| You need | Details |
|---|---|
| A GitHub repository | Admin access, GitHub Actions enabled, GitHub-hosted Ubuntu runners |
| A Node or Python project | With a test command. npm and pip are the only package managers |
| Node 22.18 or newer | Runs the CLI directly: no build step, no `npm install` |
| Git and curl | Used by the installer |
| GitHub CLI (`gh`) | Logged in with the `repo` and `workflow` scopes (`gh auth refresh -s workflow`) |
| Claude Code | With a subscription that supports `claude setup-token` |
| A macOS or Linux terminal | For the wizard. `--doctor` works without one |

## Install

The [quick start](docs/quick-start.md) has the full walk-through, the installer's options and what each step changes.

1. **Run the installer** from inside your project. The wizard opens one installation PR.

   ```bash
   curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash
   ```

2. **Merge the installation PR, then run the installer again** to finish and check the setup.

3. **Add the AI credential**, a token from `claude setup-token`.

   ```bash
   gh secret set FACTORY_AI_TOKEN --repo OWNER/REPO
   ```

4. **Verify the setup.** `--allow-model-usage` sends one minimal request per configured model, which **uses your Claude
   subscription**.

   ```bash
   FACTORY=~/.local/share/agent-factory/current/factory.mjs
   node --no-warnings "$FACTORY" verify-setup --repo OWNER/REPO --allow-model-usage
   ```

5. **Go live.** New installations start in dry run. When the readiness says `ready-dry-run`, activate it yourself:

   ```bash
   gh variable set FACTORY_DRY_RUN --body 0 --repo OWNER/REPO
   ```

6. **Queue an issue** by adding the `agent:queued` label.

The installer needs a published release of this repository; maintainers can check with
`npm run check-published -- OWNER/NAME`.

## CLI

Run commands from the installed release, as in step 4. For scripted installs, `init --plan` shows what would change and
`init --yes` applies it (flags are in the [quick start](docs/quick-start.md#1-install)).

| Command | Does |
|---|---|
| `doctor [--status]` | Checks the repository against the install contract and exits 1 on an error. `--status` adds a verified report from the control workflow (read-only, no model). |
| `verify-setup [--allow-model-usage] [--no-wait]` | Runs the setup workflow on the default branch and prints the readiness. Writes nothing to the repository. |
| `upgrade <sha\|tag> [--plan]` | Shows the upgrade plan and opens one PR that moves the pin; `--plan` opens nothing. Never merges, resumes or changes `FACTORY_DRY_RUN`. |
| `set-dry-run` | After a protocol-changing upgrade, with the factory paused: sets `FACTORY_DRY_RUN=1` and nothing else. |
| `pause [--cancel-active]`, `resume [--reseal]` | `pause` writes a signed pause record and reports whether it is confirmed; `--cancel-active` also cancels running stages. `resume` verifies a fresh status first; `--reseal` is for a rotated key. |
| `status [--issue N] [--json]` | Shows what the control workflow verified: the control record, each issue in flight and the active runs. |
| `rotate-key [--now]` | Replaces `FACTORY_SIGNING_KEY`. Refuses while issues are in flight unless `--now`, which then needs `resume --reseal`. |

Details and recovery steps are in the [runbook](docs/runbook.md): [pause and resume](docs/runbook.md#pause-stop-and-resume),
[upgrading](docs/runbook.md#upgrading-and-draining), [rotating the key](docs/runbook.md#rotating-the-signing-key).

## Limitations

Read these before a first trial.

**Scope of this release**

- Claude subscription token only, GitHub logins (not permission levels) in `roles`, and one issue at a time.
- Agents can't add or change a dependency: the factory installs from the default branch's lockfile.
- Configuration version 2 and monorepo support are parsed but **not advertised**. Stay on version 1
  ([configuration](docs/configuration.md#version-2-and-monorepos-parsed-not-advertised)).
- Runners are GitHub-hosted. Everything runs on `ubuntu-latest` unless a version-2 `factory.json` sets
  `environment.runner` to `"macos"`. Then only verification moves to `macos-15`, for Swift and Xcode projects; the agents stay
  on Ubuntu. It needs configuration version 2, so it waits with it
  ([configuration](docs/configuration.md#environmentrunner-verify-on-macos)). Self-hosted runners are not supported.

**Security**

- The build and fix stages install dependencies **unsandboxed**, as the default branch's own code. This is an open
  decision (gate 24 in `docs/validation/environment-v2.md`). Only verification runs repository commands in the
  secret-free sandbox. See [security](docs/security.md).
- Your repository's own CI runs on a factory PR only after a maintainer approves the workflow runs. Read the diff first:
  that approval runs agent-written code with whatever secrets your CI holds.

**Operations**

- On a public repository, GitHub blocks `pull_request_target` by default, so the router learns of a merged factory PR
  only at the next sweep. To allow it, add an Actions policy on `.github/workflows/factory-router.yml` that lists all six
  of the router's events (`docs/design.md`, "Adoption: agent-factory itself").

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for running the tests, the CLI and the wizard from a clone.
