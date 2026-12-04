# agent-factory

[![CI](https://github.com/adamwardecki/agent-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/adamwardecki/agent-factory/actions/workflows/ci.yml)
[![Pages](https://github.com/adamwardecki/agent-factory/actions/workflows/pages.yml/badge.svg?branch=main)](https://github.com/adamwardecki/agent-factory/actions/workflows/pages.yml)
[![Status: pre-release](https://img.shields.io/badge/status-pre--release-ef5a24)](docs/validation/adoption-release.md#pending-gate-index)
[![Node 22.18 or newer](https://img.shields.io/badge/node-%E2%89%A522.18-2a2420)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-2a2420)](LICENSE)
[![Live demo](https://img.shields.io/badge/demo-live-ef5a24)](https://adamwardecki.github.io/agent-factory/)

[![An issue moves across a hand-drawn factory floor: queued, planned, built, sent back by review, fixed and marked ready](docs/assets/factory.gif)](https://adamwardecki.github.io/agent-factory/)

Turns GitHub issues labelled `agent:queued` into reviewed pull requests, with Claude Code agents running in GitHub
Actions. A maintainer queues issues and merges PRs; agents plan, build, review and fix in between.

**Status:** pre-release. Nothing has been published, and **almost every live gate of the adoption work is still PENDING** (see
[the PENDING index](docs/validation/adoption-release.md#pending-gate-index)): a pre-release rehearsal on 2026-12-03 ran the adoption
journey once against an unreleased commit and passed a few gates; the one live probe of the pause variable failed and was replaced by
the signed control record; gate 24 is an open decision. Start with a disposable
repository.
Docs: [quick start](docs/quick-start.md), [configuration](docs/configuration.md), [runbook](docs/runbook.md),
[security and trust model](docs/security.md), [changelog](CHANGELOG.md).

```text
agent:queued → planning → (awaiting-approval) → building → ci → in-review → fixing ↻ → ready → you merge
```

Changes to sensitive paths, such as workflows, agent instructions and dependency manifests, wait for `/approve`.
The factory runs the repository's configured checks before review; maintainers approve the repository's own CI
runs and merge the finished PR.

## Installing

You need:

- Admin access to the target GitHub repository, with GitHub Actions enabled.
- curl, Git, Node 22.18 or newer, and GitHub CLI (`gh`) authenticated with the `repo` and `workflow` scopes.
- Claude Code and a subscription that supports `claude setup-token`.

From **inside your existing project**, run:

```bash
curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash
```

The installer needs a published release (the latest GitHub release of this repository with `agent-factory.tar.gz` and
`agent-factory.tar.gz.sha256` attached); without one it stops with "Could not find a published release". Maintainers can
check with `npm run check-published -- OWNER/NAME`. Every commit that lands on `main` and passes CI is published as a release by
`.github/workflows/release.yml`, tagged `v<release.json version>-<short sha>`, and the newest is the one installed (see the
[runbook](docs/runbook.md#publishing-a-release-maintainers)).

The interactive wizard detects your GitHub repository, username and npm scripts, then lets you edit the defaults.
It creates missing labels and settings, opens an installation PR, and guides you through adding the Claude token.
It downloads a published release archive, checks its checksum and extracts it into `$FACTORY_HOME` (default
`~/.local/share/agent-factory`); nothing is cloned into your project. The previous installation stays usable if a
download or extraction fails.

Review and merge the installation PR, then run the installer again, or `init --yes`: it creates the control issue
the signed pause record lives on, and runs the doctor checks. The wizard then offers to store the AI credential by running
`gh secret set FACTORY_AI_TOKEN --repo OWNER/REPO` (GitHub CLI reads the token at its own hidden prompt; the wizard never sees
it). Decline, or without GitHub CLI, and it prints the manual steps: `claude setup-token`, then add the token as the Actions secret
`FACTORY_AI_TOKEN` at `https://github.com/OWNER/REPO/settings/secrets/actions/new`. (An
installation pinned to a release from before the rename reads `CLAUDE_CODE_OAUTH_TOKEN` until it is upgraded; see the
[runbook](docs/runbook.md#renaming-the-ai-credential).) New installations start in **dry run**, which logs proposed actions
without starting agents, and the installer does not say how to go live until setup is verified:

```bash
FACTORY=~/.local/share/agent-factory/current/factory.mjs
node --no-warnings "$FACTORY" verify-setup --repo OWNER/REPO --allow-model-usage
```

**This uses Claude subscription usage**: one minimal request per distinct configured model (no tools, no repository
context, one turn, nothing recorded), and only a login in `roles.queue` can run it. Without `--allow-model-usage` (or a
yes at the terminal prompt) only the environment is verified and the readiness stays `verification-partial`. It also runs
your install, typecheck, lint and test commands on the default branch in the secret-free sandbox. It never changes
`FACTORY_DRY_RUN`. When the readiness says `ready-dry-run`, activate **yourself**, explicitly:

```bash
gh variable set FACTORY_DRY_RUN --body 0 --repo OWNER/REPO
```

Then label an issue `agent:queued` using your configured queue login. Remove and re-add `agent:queued` to start
immediately, or wait for the scheduled sweep (every 30 minutes by default). Re-running setup preserves existing
configuration, secrets and pins. The full walk-through, with the readiness states, is the [quick start](docs/quick-start.md).

To select a repository explicitly, install a specific revision, or check an installation:

```bash
curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- --repo OWNER/REPO
curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- --ref RELEASE_TAG
curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- --doctor --repo OWNER/REPO
```

The default is the latest published release; `--ref` takes a release tag, and `--factory OWNER/NAME` installs from a
fork. Workflows are pinned to the full commit SHA the release archive was built from, which the installer shows; a tag
is resolved once and never appears in your workflows. Use `NO_COLOR=1 bash` in place of `bash` to disable colors. The
wizard requires a macOS or Linux terminal; `--doctor` also works without one.

Trust: `install.sh` (from this repository's `main` branch) and HTTPS to GitHub are the root of trust. The archive's
checksum is published beside it, so it detects corruption and a mismatched upload; it does not prove who built the
release. See `docs/validation/release-archive.md`.

### Scripted setup and maintenance

For explicit flags or maintenance commands, use the installed release (the installer prints where it is; `current`
under `$FACTORY_HOME` points at it). Node runs the CLI directly, without `npm install` or a build step, and
`factory.mjs` checks the Node version first. `init` pins the commit the release was built from; `--ref` pins another
release (a tag or full SHA), resolved once.

```bash
FACTORY=~/.local/share/agent-factory/current/factory.mjs
node --no-warnings "$FACTORY" init --plan --repo OWNER/REPO --queue YOUR_LOGIN --node 24.x --install 'npm ci' --test 'npm test'
node --no-warnings "$FACTORY" init --yes --repo OWNER/REPO --queue YOUR_LOGIN --node 24.x --install 'npm ci' --test 'npm test'
```

Working on the factory itself? Run `node --no-warnings cli/factory.ts ...` from a clone instead; its HEAD must exist on
GitHub, and `npm run package-release` builds the release archive from a commit (it publishes nothing).

Adjust the runtime and commands for your project. A new configuration requires `--queue` and `--test`; optional flags
include `--install`, `--lint`, `--typecheck`, `--node` and `--python`. Existing `.github/factory.json` files are preserved.
`init` shows the plan (what it would change on the repository, and what blocks it) and changes nothing until you pass
`--yes`; `--plan --json` prints that plan as one JSON document. With `--yes` it applies only the plan your flags fully
specify, and exits 2 naming the flag when one is missing or the repository is ambiguous (for example two package
managers' lockfiles and no `--install`). An open installation PR is reported as `incomplete` (exit 0): nothing is
installed until it is merged. When everything is on the default branch, `init --yes` runs the doctor checks; an error
exits 1 and no instruction to go live is printed. Otherwise the CLI prints the remaining setup steps, including the
Claude secret; how to go live is printed only once setup is verified (`verify-setup`).

The other commands:

| Command | Does |
|---|---|
| `doctor [--status]` | Checks the repo against the install contract: access, the Actions policy and settings, branch rules, the config, every caller reference and its pin, labels and secrets, and the readiness. Exits 1 on an error. `--status` also asks the control workflow for a verified report (a read-only dispatch: no model, no write) and checks signatures, active runs and in-flight state against the installed release and any open upgrade PR. |
| `verify-setup [--allow-model-usage] [--no-wait]` | Runs the setup workflow on the default branch (its environment, and a minimal request to each configured model) and prints the readiness. The model probe uses Claude subscription usage; see above. Writes nothing to the repository. |
| `upgrade <sha\|tag> [--plan]` | Resolves the release once to a full SHA, shows the plan (compatibility, caller and configuration changes, what verification needs, the drain steps) and opens one pull request; `--plan` opens nothing. Never merges, resumes, changes `FACTORY_DRY_RUN` or rewrites the configuration. A step that changes the protocol is refused while anything is active or the factory is not paused: see the [runbook](docs/runbook.md#upgrading-and-draining). |
| `set-dry-run` | The reviewed step of a protocol-changing upgrade: after the merge, with the factory paused, sets `FACTORY_DRY_RUN=1` and nothing else. Then `resume`, `verify-setup`, and activate yourself. |
| `pause [--cancel-active]`, `resume [--reseal]` | `pause` sets `FACTORY_PAUSED`, then has the control workflow append a signed pause record and reports whether it is **confirmed** or **variable only**. A job that starts after `pause` stops at its first guard; a job already running stops at its next guard once the record is readable (the time until it next writes: 28 seconds in the 2026-12-03 rehearsal, for a job paused during its agent step), and a write already sent can still finish. An authorized `/stop` still works while paused; `/approve`, `/retry` and new dispatches write nothing. `--cancel-active` also cancels the factory's own queued and running stage runs and reports any that could not be cancelled. `resume` checks a fresh verified status first, writes the unpaused record, and removes the variable only after that is confirmed; if anything fails the pause stays in force. `resume --reseal` is for a rotated key: it also writes the new control chain and accepts the states signed with the replaced key, which the router then blocks `key-rotated`; everything else still stops it. |
| `status [--issue N] [--json]` | What the control workflow verified: the control record, every issue in flight with its signature status and the same words its comment shows, and the active runs. The signing key stays in GitHub, so the CLI shows only what a verified run reported, never unsigned issue text. |
| `rotate-key [--now]` | Replaces `FACTORY_SIGNING_KEY`. Refuses while issues are in flight; `--now` overrides that, and then needs `resume --reseal` (the control record is retired, so the factory stays paused until the new chain is written): see the [runbook](docs/runbook.md#rotating-the-signing-key). |

When the subscription token expires, the next stage stops before Claude's first model call: the factory blocks the
issue and comments how to renew the token. `/retry` once it's renewed.

## Commands

Comment on the issue or its PR. `roles.queue` in `.github/factory.json` may `/retry` and `/stop`; `roles.approve` (the same
people unless you list others) may `/approve` and `/stop`.

- `/approve`: continue past a risky plan or diff.
- `/stop`: block the issue now and cancel its run. It works while the factory is paused.
- `/retry`: restart a blocked issue, as a new attempt; a stopped attempt is never resumed.

## Working on this repo

```bash
npm ci
npm run typecheck && npm run lint && npm test
```

To run the wizard from this checkout against a local project:

```bash
node --no-warnings cli/wizard-main.ts --project /path/to/your-project
```

This performs real GitHub setup after you confirm the installation summary. The `curl` URL serves the version on
`main`, so a new installer change must be merged before it is available there.

This repo runs its own factory (`.github/factory.json`), pinned to a commit of `main`: a factory PR never changes the factory
that is running it, and `upgrade` moves the pin after a merge. Queue only issues you wrote, and lock each one first
(`gh issue lock N`): the planner reads the whole thread.

Node runs the TypeScript directly; there is no build step. See [the design document](docs/design.md) for architecture
and implementation details.

The landing page is `site/index.html`, a hand-inked factory drawn on a canvas; `npm run site` serves it with Vite's
dev server. Its code is ES modules in `site/ink/` (no build step): `pencil.js` draws every stroke, `iso.js` holds the
projection and shared shapes, `layout.js` places the machines, `sim.js` runs the pipeline, and `components/` has one
file per machine. Press D on the page for drawing options. Click the bin to queue an issue and the scanner to make the next review request changes. `.github/workflows/pages.yml` deploys `site/` to GitHub
Pages on every push to `main` that changes it.

## Limitations

Before a first trial:

- The repo's own required checks run on a factory PR only after a maintainer approves the workflow runs. Once
  approved, they count for the branch's rules.
- On a public repository, GitHub blocks `pull_request_target` by default, so the router learns of a merged factory PR only at
  the next sweep. Allow it with an Actions policy on `.github/workflows/factory-router.yml` that lists all six of the router's
  events (`docs/design.md`, "Adoption: agent-factory itself").
- A test that starts Chrome needs `--no-sandbox` when `CI` is set: Chrome's own sandbox can't start inside the
  factory's.
- Agents can't add a dependency: the factory installs from the default branch's lockfile.
- The build and fix stages install dependencies **unsandboxed**, as the default branch's own code (open decision, gate 24 in
  `docs/validation/environment-v2.md`); only verification and setup verification run repository commands in the secret-free
  sandbox. See [security](docs/security.md).
- Configuration version 2 and monorepo support are parsed but **not advertised**: stay on version 1 until the Linux sandbox CI
  job is green and its gates hold ([configuration](docs/configuration.md#version-2-and-monorepos-parsed-not-advertised)).
- `ready` means the factory's verification and agent review passed for one commit. The repository's own required checks, branch
  protection and human review are not assessed.
- This release supports the subscription token only, logins (not permission levels) in `roles`, and one issue at a
  time.
