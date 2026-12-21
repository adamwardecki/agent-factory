# Configuration

What the factory reads, what it keeps in GitHub, and what this release supports. The code that decides all of this is
`router/repo-config.ts`; this page follows it, and `tests/adoption.test.ts` checks the parts it can check mechanically
(the capability list, the versions and the commands named here).

## Where configuration lives

| What | Where | Who changes it |
|---|---|---|
| Repository configuration | `.github/factory.json` on the **default branch** | You, by pull request. `init` writes a first one and never overwrites it. |
| The release in use | the full commit SHA in every `uses:` line of the four caller workflows | `init` (first install) and `upgrade` (moves every caller together). No tag or branch is ever written. |
| `FACTORY_SIGNING_KEY` (secret) | Actions secret | `init` generates it (64 hex characters); `rotate-key` replaces it |
| `FACTORY_AI_TOKEN` (secret) | Actions secret | You: `claude setup-token`, then `gh secret set FACTORY_AI_TOKEN`. The wizard offers to run `gh secret set` (gh reads the value; the wizard never does) and otherwise prints the manual steps |
| `FACTORY_DRY_RUN` (variable) | Actions variable | `init` creates it as `1`; **you** set `0` to go live; `set-dry-run` sets `1` (upgrade procedure only) |
| `FACTORY_PAUSED` (variable) | Actions variable | `pause` sets it, `resume` removes it |
| `FACTORY_CONTROL_ISSUE` (variable) | Actions variable | `init` sets it once, to the control issue's number |

Configuration is read from the default branch through the API, never from a pull request's branch, and is pinned to a
resolved commit for each run. An unknown field or version is an error, never ignored: a mistyped `riskyPaths` would
otherwise silently remove a protection. Editor support: `schemas/factory-v1.schema.json` (and `schemas/factory-v2.schema.json`)
describe the shape; they are not the validator, `router/repo-config.ts` is.

## Version 1 (the supported configuration)

```json
{
  "$schema": "https://raw.githubusercontent.com/adamwardecki/agent-factory/main/schemas/factory-v1.schema.json",
  "version": 1,
  "roles": { "queue": ["your-github-login"], "approve": ["your-github-login"] },
  "defaultBranch": "main",
  "toolchain": { "node": "24.x" },
  "commands": { "install": "npm ci", "test": "npm test", "lint": "npm run lint", "typecheck": "npm run typecheck" },
  "riskyPaths": ["src/payments/**"],
  "models": { "plan": "claude-opus-5-5", "build": "claude-sonnet-5-5", "review": "claude-opus-5-5", "fix": "claude-sonnet-5-5" },
  "maxTurns": { "plan": 60, "build": 150, "review": 60, "fix": 100 },
  "limits": { "maxRounds": 3, "maxRebases": 2, "maxAttempts": 2 }
}
```

Required: `version`, `roles.queue` and `commands.test`. Everything else has a default.

| Field | Meaning | Default and limits |
|---|---|---|
| `roles.queue` | Logins that may start and steer work | required, at least one |
| `roles.approve` | Logins that may `/approve` a risky plan or diff | the `queue` list |
| `defaultBranch` | The branch the factory's PRs target | `main` |
| `toolchain.node`, `toolchain.python` | Runtime versions (for example `24.x`, `3.12`); also decide which manifests are risky paths | none |
| `commands.install` | Runs first, in the sandbox (verify) or on the default branch's checkout (build and fix) | none |
| `commands.test` | Required: the check every PR must pass | required |
| `commands.lint`, `commands.typecheck` | Optional checks; an unset one is skipped with a notice | none |
| `commands.testFile` | A command for a single test file | none |
| `riskyPaths` | Globs, added to the built-in baseline, whose change waits for `/approve` | baseline below |
| `prSkill` | A repository skill the builder follows for PR conventions | the factory's own |
| `models.<stage>` (`plan`, `build`, `review`, `fix`) | Claude model names (letters, digits and `. _ : / -`, at most 100 characters). **Each distinct name is probed once by `verify-setup`** | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-sonnet-5-5` |
| `maxTurns.<stage>` | Agent turn cap per stage | 60, 150, 60, 100; 1 to 500 |
| `limits.maxRounds` | Fix rounds from failing checks or review findings | 3; 1 to 10 |
| `limits.maxRebases` | Automatic rebases of a conflicting ready PR | 2; 1 to 10 |
| `limits.maxAttempts` | Attempts of one stage after a failed run | 2; 1 to 5 |
| `concurrency.maxActive` | Issues in an active stage at once | only `1` is accepted |

A command is one line of at most 200 characters with no control characters, and may not contain `"`, `\`, `,`, `(` or `)`
(they would end an allow-list entry): put such a command in a script and run that. There is no CI setting: the factory runs
the commands itself, and your own CI waits for a maintainer to approve the workflow runs.

### Roles

`queue` may add `agent:queued`, `/retry` and `/stop`, and request changes on a ready PR. `approve` may `/approve` and
`/stop`. Entries are **GitHub logins only** in this release (the subscription credential is one person's plan, so permission
levels such as `@maintain` are rejected). Bots never count. The check runs on the actor at the time of the event.
A login named in `factory.json` is authorised without a permission lookup, so a removed collaborator who is still named stays
authorised until the file is edited.

### Risky paths

The baseline is `.github/**`, `**/.claude/**`, `AGENTS.md`, `**/CLAUDE.md`, `**/CLAUDE.local.md`, `.mcp.json`,
`.claude.json`, `docs/agents/**`, `GLOSSARY*.md`, `CONTEXT*.md`, `**/docs/adr/**`, `.factory/**`, `.gitignore`,
`.gitmodules`, plus the lockfiles and manifests of the configured toolchain (`package.json` and friends for Node,
`pyproject.toml`, `requirements*.txt` and friends for Python), plus your `riskyPaths`. A plan that touches one waits for
`/approve` before building, and a diff that changes one waits before verify runs anything from the branch.

### Dependencies

The dependency policy is `unchanged`: agents cannot add or change a dependency, and a branch that changes dependency inputs is
rejected before any of its code runs (blocked as an `environment` failure with the `resolve-dependencies` recovery, and no fix
round is spent). Version 1 keeps your commands as written: `npm ci` or `npm install`, and `pip install -r requirements.txt`.
An unpinned `pip install` passes, with a warning in the setup report that the install is not reproducible.

### Settings the parser rejects ("not supported by this factory release yet")

`preset`, `triageLabels`, `commands.extra`, `toolchain.go`, `concurrency.maxActive` above 1, permission levels in `roles`, and
the old `ci` field. The OIDC credential mode and the Terraform module are designed but not shipped; they are listed under
"Deferred work" in [the design document](design.md).

## Version 2 and monorepos: parsed, not advertised

The parser also reads `"version": 2`, which replaces `toolchain` and `commands` with one `environment` section (one
repository-relative `workingDirectory`, `runtimes`, an exactly pinned `packageManager`, pinned `setup` script files, `commands`
and `dependencyPolicy: "unchanged"`; the two forms are never mixed, and nothing rewrites one into the other). The schema is
`schemas/factory-v2.schema.json` and the behaviour is documented in `docs/validation/environment-v2.md`.

**Do not move to version 2 yet.** This release's `release.json` lists `configVersions: [1]` and no environment capability, on
purpose. Advertising it waits for the `sandbox` job of `.github/workflows/ci.yml` (the Linux bubblewrap tests) to run green
and for the live gates in `docs/validation/environment-v2.md` to hold; neither has happened. Consequently: an `upgrade` to this release
is refused for a repository whose configuration is version 2 ("change the configuration first"), `doctor` warns about it, the hostile
sandbox fixture has never run under real bubblewrap, and the agent stages install **unsandboxed** (see [security](security.md),
gate 24). A monorepo can use version 1 today only by installing at the root and calling a workspace script from `commands`.

### `environment.runner`: verify on macOS

`environment.runner` is `"ubuntu"` (the default) or `"macos"`. Any other value fails validation and names the two. With `"macos"`,
the verify job and setup verification's environment job run the repository's commands on a GitHub-hosted `macos-15` runner, in a
macOS sandbox (a user of its own plus Seatbelt; [design](design.md#macos-runners)). Use it for code that only builds on a Mac:
Swift packages, SwiftUI or AppKit apps, Xcode projects.

```json
{
  "version": 2,
  "roles": { "queue": ["alice"] },
  "environment": {
    "runner": "macos",
    "commands": {
      "typecheck": "swift build --disable-sandbox",
      "lint": "xcodebuild -scheme MyApp -destination platform=macOS build",
      "test": "swift test --disable-sandbox"
    }
  }
}
```

- **It needs version 2, which this release does not advertise yet** (see the section above: `release.json` lists
  `configVersions: [1]`, so `upgrade` refuses and `doctor` warns for a version-2 repository). Until version 2 is advertised, a
  repository can use `runner` only with callers pinned by hand, as the trial in the design did.
- It is read from the default branch: a branch cannot change the runner of its own verify run.
- **The agent stages stay on Ubuntu.** On macOS the agent's environment scrub contains nothing, so plan, build, review and fix
  run on `ubuntu-latest`: the builder can't compile macOS-only code, and verify is what catches its mistakes (the fixer gets the
  log). `commands.install`, which the build and fix stages run before the agent starts, has to work on Ubuntu too.
- `swift build`, `swift test` and `swift run` need `--disable-sandbox`: SwiftPM's own sandbox can't start inside the verify sandbox.
  `xcodebuild` needs nothing extra. `doctor` warns about a SwiftPM command without the flag.
- The runner image's default Xcode is 16.4 (Swift 6.1). Verify runs headless builds and tests only: no GUI or UI tests that need a
  signed-in session, and no code signing (verify has no secrets).
- macOS minutes cost about 10x Linux minutes on private repositories; `doctor` warns. `init` never asks about the runner.
- Self-hosted runners (including your own Mac) and Windows are not supported.

## Release capabilities

`release.json` in the release you pin declares what that release does. For this checkout:

| Capability | What it declares |
|---|---|
| `fresh-control` | Every write is guarded by a fresh read of the signed control record, the issue's signed state and the caller pins (the "bridge" guards) |
| `failure-classification` | Failed runs are classified from the jobs API into a code, a category and a recovery action; the issue state shows them |
| `install-plan` | `init` inspects, plans and applies idempotently (`--plan`, `--yes`) |
| `release-archive` | The release is an immutable archive with a checksum, installed by `install.sh` |
| `setup-verification` | The `factory-setup.yml` caller and `verify-setup`, with readiness derived from remote facts |
| `structured-outputs` | Plan, review and completion results are validated JSON, persisted in signed records |

It also declares: minimum Node 22.18.0; configuration versions read: 1; caller interface 1; signed state versions read
1, 2 and 3, written 3; agent output contracts 1 and 2. A capability in a release is a statement about code and tests, not
that its live gates ran: `setup-verification` is declared by a release that **must not be published** until
`docs/validation/setup-verification.md` gates 1 to 8 have passed.

## Version numbers

| Number | Where | Rule |
|---|---|---|
| Configuration version | `.github/factory.json` | 1 is supported; 2 is parsed but not advertised; any other is an error |
| Caller interface | `interface:` in the caller workflows | An upgrade moves one step at a time, never back |
| Signed state version | the state comment | A release reads its own and the one before; `upgrade` refuses a step that would strand an issue in flight |
| Output contract | agent output format | Fixed per attempt by the release that started it; JSON never falls back to Markdown |
| Release label | `version` in `release.json` | Currently `1.0.0-state3.1`, a **placeholder** the maintainer confirms at publication |
