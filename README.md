# agent-factory

Turns GitHub issues labelled `agent:queued` into reviewed pull requests, with Claude Code agents running in GitHub
Actions. A maintainer queues issues and merges PRs; agents plan, build, review and fix in between.

**Status:** pre-release.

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
check with `npm run check-published -- OWNER/NAME` before merging anything that depends on it.

The interactive wizard detects your GitHub repository, username and npm scripts, then lets you edit the defaults.
It creates missing labels and settings, opens an installation PR, and guides you through adding the Claude token.
It downloads a published release archive, checks its checksum and extracts it into `$FACTORY_HOME` (default
`~/.local/share/agent-factory`); nothing is cloned into your project. The previous installation stays usable if a
download or extraction fails.

Review and merge the installation PR, then label an issue `agent:queued` using your configured queue login.
Check the `factory-router` run in the Actions tab: new installations start in dry-run mode, which logs proposed
actions without starting agents. When it looks right, enable processing:

```bash
gh variable set FACTORY_DRY_RUN --body 0 --repo OWNER/REPO
```

Replace `OWNER/REPO` with your repository. Remove and re-add `agent:queued` to start immediately, or wait for the
scheduled sweep (every 30 minutes by default). Re-running setup preserves existing configuration, secrets and pins.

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
Claude secret and dry-run activation.

The other commands:

| Command | Does |
|---|---|
| `doctor` | Checks the repo against the install contract: access, the Actions policy and settings, branch rules, the config, the callers' pin, labels and secrets. Exits 1 on an error. |
| `upgrade <sha>` | Opens a pull request that moves the callers to another commit of this repo. Refuses one more than one interface or state version away. |
| `pause [--cancel-active]`, `resume` | `pause` sets `FACTORY_PAUSED`, then has the control workflow append a signed pause record and reports whether it is **confirmed** or **variable only**. A job that starts after `pause` stops at its first guard; a job already running stops at its next guard once the record is readable (normally one workflow run, tens of seconds), and a write already sent can still finish. An authorized `/stop` still works while paused; `/approve`, `/retry` and new dispatches write nothing. `--cancel-active` also cancels the factory's own queued and running stage runs and reports any that could not be cancelled. `resume` checks a fresh verified status first, writes the unpaused record, and removes the variable only after that is confirmed; if anything fails the pause stays in force. |
| `status [--issue N] [--json]` | What the control workflow verified: the control record, every issue in flight with its signature status, and the active runs. The signing key stays in GitHub, so the CLI shows only what a verified run reported, never unsigned issue text. |
| `rotate-key` | Replaces `FACTORY_SIGNING_KEY`. Refuses while issues are in flight; `--now`, after a leak, blocks them with `key-rotated`. |

When the subscription token expires, the next stage stops before Claude's first model call: the factory blocks the
issue and comments how to renew the token. `/retry` once it's renewed.

## Commands

Comment on the issue or its PR. `roles.queue` in `.github/factory.json` may `/retry` and `/stop`; `roles.approve` (the same
people unless you list others) may `/approve` and `/stop`.

- `/approve`: continue past a risky plan or diff.
- `/stop`: block the issue now and cancel its run.
- `/retry`: restart a blocked issue.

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
- A test that starts Chrome needs `--no-sandbox` when `CI` is set: Chrome's own sandbox can't start inside the
  factory's.
- Agents can't add a dependency: the factory installs from the default branch's lockfile.
- This release supports the subscription token only, logins (not permission levels) in `roles`, and one issue at a
  time.
