# Quick start

From an existing GitHub repository to its first reviewed pull request. This describes what the code does today. **These steps
have run on GitHub once:** a pre-release rehearsal on 2026-12-03, against an unreleased commit, on a disposable repository.
Almost every other live gate is still PENDING (the one probe of the pause variable failed and was replaced by the signed control
record). See
[docs/validation/adoption-release.md](validation/adoption-release.md) for the list and the rehearsal plan. Treat a first
install as a trial on a disposable repository.

## Before you start

| You need | Why |
|---|---|
| Admin access to the repository, GitHub Actions enabled | `init` sets repository settings, labels, a variable and secrets |
| Node 22.18 or newer, Git, curl | The CLI is TypeScript that Node runs directly; there is no build step and no runtime dependency |
| GitHub CLI (`gh`), logged in with the `repo` and `workflow` scopes (`gh auth refresh -s workflow`) | Every GitHub call goes through `gh` |
| A Claude subscription that supports `claude setup-token` | The stages run Claude Code with your subscription's credential (the only credential mode this release supports) |
| A Node or Python project with a test command | Node and Python are the only supported runtimes; npm and pip the only package managers |
| GitHub-hosted Ubuntu runners | The sandbox is bubblewrap, which is Linux only; self-hosted runners and GitHub Enterprise Server are not supported |

The one-line installer needs a **published release** of the factory repository (a GitHub release that has
`agent-factory.tar.gz` and `agent-factory.tar.gz.sha256` attached). Without one it stops with "Could not find a published
release". A maintainer can check with `npm run check-published -- OWNER/NAME`. Every commit on `main` that passes CI is published as one (`.github/workflows/release.yml`).

## 1. Install

Run this from inside your project:

```bash
curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash
```

The installer takes options after `bash -s --`, for example `... | bash -s -- --repo OWNER/REPO`:

| Option | Does |
|---|---|
| `--repo OWNER/REPO` | Selects the target repository instead of detecting it |
| `--ref RELEASE_TAG` | Installs that release instead of the latest |
| `--factory OWNER/NAME` | Installs from a fork of the factory |
| `--doctor --repo OWNER/REPO` | Checks an existing installation, with no prompts and no terminal needed |

It downloads the release archive, checks its checksum (integrity, not authenticity: see [security](security.md)), installs
it under `$FACTORY_HOME` (default `~/.local/share/agent-factory`) and starts the wizard. The wizard detects the repository,
your login and your npm scripts, shows the plan, and on your confirmation:

- creates the missing `agent:*` and triage labels, sets `FACTORY_DRY_RUN` to `1` (dry run) if it is unset, generates the
  `FACTORY_SIGNING_KEY` secret, and turns on "Actions may create pull requests";
- opens **one installation pull request** from `factory/install` with four caller workflows
  (`factory-router.yml`, `factory-stage.yml`, `factory-control.yml`, `factory-setup.yml`), a first
  `.github/factory.json` if you have none, and a `.factory/` line in `.gitignore`. Every caller pins the full commit SHA the
  release was built from; no tag or branch appears in a workflow.

Without the wizard (scripts, CI, a fork of the factory), use the installed release's CLI. `init --plan` changes nothing and
`--yes` applies exactly the plan your flags specify; a flag it needs and does not have is exit code 2 naming the flag:

```bash
FACTORY=~/.local/share/agent-factory/current/factory.mjs
node --no-warnings "$FACTORY" init --plan --repo OWNER/REPO --queue YOUR_LOGIN --node 24.x --install 'npm ci' --test 'npm test'
node --no-warnings "$FACTORY" init --yes  --repo OWNER/REPO --queue YOUR_LOGIN --node 24.x --install 'npm ci' --test 'npm test'
```

Running `init` again is safe: it plans from what is there, never overwrites your `factory.json`, and keeps an open install
PR. A stale plan (the default branch moved, or a setting changed while it ran) is replanned, never applied over the change.
Only one install runs at a time: an abandoned lock is cleared by hand, see the [runbook](runbook.md#abandoned-install-lock).

## 2. Merge the installation PR, then finish

Review the PR (it is the only change to your default branch) and merge it. Then run the installer again, or `init --yes`:
with the callers merged it creates the **control issue** the signed pause record lives on, and runs the doctor
checks. An installation PR that is still open is reported as `incomplete` (exit 0), not as success. A doctor error exits 1 and
no activation instruction is printed. `doctor` on its own only reads and reports (`doctor --status` also asks the control
workflow for a verified status report: a read-only dispatch, no model).

## 3. Add the AI credential

The wizard offers to do this by running `gh secret set FACTORY_AI_TOKEN --repo OWNER/REPO`: GitHub CLI asks for the token at its
own hidden prompt, and the wizard never sees it. If you decline, or GitHub CLI can't, it prints these steps instead:

```bash
claude setup-token
gh secret set FACTORY_AI_TOKEN --repo OWNER/REPO   # paste the token at the hidden prompt
```

Or, in the browser: open `https://github.com/OWNER/REPO/settings/secrets/actions/new`, name it `FACTORY_AI_TOKEN`, paste the
token and add the secret.

The secret's name is provider-neutral; today the only provider is a Claude subscription. The credential reaches only the agent job (and the setup-verification probe job). It is never passed to repository
commands. It does not renew itself: when it expires, the next stage blocks the issue with the renewal steps, and you comment
`/retry`.

## 4. Verify the setup (this uses Claude usage)

A fresh install says `readiness: verification-required`. Verification runs the default branch's install, typecheck, lint
and test commands in the secret-free sandbox, and sends a minimal request to each configured model:

```bash
node --no-warnings "$FACTORY" verify-setup --repo OWNER/REPO --allow-model-usage
```

**Model-usage disclosure.** The model probe sends one minimal request per distinct configured model (by default
`claude-opus-5-5` for plan and review and `claude-sonnet-5-5` for build and fix), one turn, no tools and no repository
context, using your Claude subscription's usage. Nothing the model answers is recorded. Only a login listed in
`roles.queue` can run it: the workflow checks the person who dispatched it, so repository admin rights are not enough.
At a terminal the CLI asks first (`Run the model probe too? [y/N]`); a script or pipe that omits `--allow-model-usage`
verifies the environment only and the readiness stays `verification-partial`. `--no-wait` prints the run link and returns.
Verification never changes `FACTORY_DRY_RUN`, publishes nothing and creates no branch, PR, issue or review. Besides
this probe, the only thing that spends model usage is a stage run (plan, build, review, fix) on a queued issue; `doctor`,
`status`, `pause`, `resume`, `upgrade` and `set-dry-run` never do.

| Readiness | Meaning and next step |
|---|---|
| `installation-pending` | Merge the proposed callers and configuration |
| `configuration-invalid` | Fix what `doctor` reports |
| `credentials-missing` | Set the Claude secret (step 3) |
| `verification-required` | Run `verify-setup`: nothing verifies this commit, configuration, models and credential, or the evidence is over 24 hours old |
| `verification-partial` | Complete it with `--allow-model-usage` as a queue user |
| `verification-failed` | Fix the failed step it names (a failing baseline test is yours to fix on the default branch, the factory never starts a fixer for it), merge, run again |
| `ready-dry-run` | Verified; the factory is in dry run. Activate yourself (step 5) |
| `ready-active` | Verified and live: queue an issue |
| `paused` | `resume` it, then verify (a paused factory refuses setup verification) |

Verification binds to the default-branch commit, the factory release, the configuration, the models and the credential's
last update. Any change makes it `verification-required` again. That is only a CLI diagnostic: an established install
whose evidence went stale keeps handling issues.

## 5. Activate, explicitly

New installations are in dry run: the router logs what it would do and starts no agent. Once verification says
`ready-dry-run` and the dry-run log looks right, go live yourself:

```bash
gh variable set FACTORY_DRY_RUN --body 0 --repo OWNER/REPO
```

Nothing in the factory does this for you: not `init`, not `verify-setup`, not `upgrade`, not `resume`. Any value other than
exactly `0` is dry run, so a typo fails safe.

## 6. Queue an issue

Add the `agent:queued` label as a login listed in `roles.queue` (remove and re-add it to start at once, or wait for the sweep,
every 30 minutes by default). The issue then moves through
`planning → (awaiting-approval) → building → ci → in-review → fixing ↻ → ready`. One issue comment holds the signed
state and says in words what is happening, what it is waiting for and who may act. `ready` means: the factory's verification
and agent review passed **for the commit named**. It does not say the repository's own required checks, branch protection or
human review are satisfied; those are yours (the factory never merges, and never assesses them).

Comment commands, on the issue or its PR (see [configuration](configuration.md#roles)):

| Command | Who | Does |
|---|---|---|
| `/approve` | `roles.approve` | Continue past a risky plan or diff |
| `/stop` | `roles.queue` or `roles.approve` | Block this issue now and cancel its run (it works while the factory is paused) |
| `/retry` | `roles.queue` | Restart a blocked issue, as a **new** attempt |

Your repository's own CI runs on a factory PR only after a maintainer approves the workflow runs. Read the diff first: that
approval runs agent-written code with whatever secrets your CI holds.

## Next

- Something failed or stopped: [runbook](runbook.md).
- Every setting: [configuration](configuration.md). Do not move to configuration version 2 yet.
- What repository code can and cannot reach, and what to review: [security](security.md).
- Upgrading: [runbook, upgrades](runbook.md#upgrading-and-draining).
