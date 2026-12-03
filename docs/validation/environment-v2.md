# Validation: environment configuration version 2 (parser, pinned setup files)

Task 4.1 of the environment plan (`docs/superpowers/plans/2026-12-01-factory-adoption-4-environment.md`) teaches the factory to read `version: 2` of `.github/factory.json` and adds the two filesystem checks it needs: a working directory that must be a real directory, and setup scripts copied out of the baseline commit. See [the architecture design, section 5](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md). It adds the schema (`schemas/factory-v2.schema.json`) and the parser. **It does not advertise anything**: `release.json` still lists `configVersions: [1]` and no environment capability, and the guard in `tests/release.test.ts` that refuses capability names matching `environment|v2|sidecar|structured|contract` stays. Advertising waits for the live Linux trials of Task 4.3.

## Gate status: PENDING (nothing here has been run on GitHub)

The tests prove the parser, the validators, the baseline copy (against a real `git` repository), the trusted runner (against a stand-in for `sandboxed.sh`) and `sandboxed.sh` (against a `bwrap` that only prints its arguments, since bubblewrap is Linux-only and none of this was run on one). They do not prove what bubblewrap does with the new mount, nor that a GitHub-hosted job can produce the copy. No workflow was dispatched and no repository was changed. Each row stays PENDING until an operator runs it in an explicitly designated disposable repository and records the evidence (repository, factory SHA, run URL, time, expected and observed outcome, anything done by hand) in this file. A PENDING gate is not a pass.

| # | Gate | Status |
| --- | --- | --- |
| 1 | `scripts/sandboxed.sh --setup <script>` under real bubblewrap on GitHub-hosted Ubuntu: `bwrap` accepts `--ro-bind $RUNNER_TEMP/factory-setup $RUNNER_TEMP/factory-setup` after `--tmpfs $RUNNER_TEMP` (the mount point is made inside the tmpfs, not in the read-only root) and runs the script with `bash --noprofile --norc` | PENDING |
| 2 | A setup script that tries to write into its own directory, to replace a sibling, to remount, or to write `$RUNNER_TEMP/factory-setup/...` through the workspace fails; the file the job copied is unchanged afterwards | PENDING |
| 3 | A setup script that reads `/proc/1/environ`, the parent's environment and `$RUNNER_TEMP` finds no credential, signing key or token, and sees only the factory-setup mount of the runner temp directory | PENDING |
| 4 | An install step that replaces the configured working directory (or one of its ancestors) with a symbolic link before the test step: the test step is refused by `run-environment.ts` and by `sandboxed.sh`, and nothing runs through the link | PENDING |
| 5 | `materializeSetup` in a job that has the baseline commit's objects (the verify and setup jobs check out one commit with a shallow fetch, so a full-depth or targeted fetch of the baseline is needed): the copy equals the baseline blob when the PR head rewrote the script | PENDING (Task 4.3) |
| 6 | A version-2 monorepo (`workingDirectory: packages/app`) passes setup verification and an ordinary verify run on GitHub, and a failing check in it fails only its own named step | PENDING (Task 4.3) |
| 7 | The agent stages (`build`, `fix`) install in the configured directory, run the setup scripts and provision the pinned package manager | PENDING (Task 4.3): until then `prepare` refuses these environments, see below |
| 8 | Pinned npm and pip provisioning at the configured exact versions, with no cache crossing a trust boundary | PENDING (Task 4.3) |
| 9 | The migration pull request from a version-1 file to version 2 on a disposable repository, after the compatible callers are installed | PENDING (Task 4.3 or slice 5) |

## What version 2 is

```json
{
  "version": 2,
  "roles": { "queue": ["alice"] },
  "environment": {
    "workingDirectory": "packages/app",
    "runtimes": { "node": "24.x" },
    "packageManager": { "name": "npm", "version": "10.9.2" },
    "setup": ["scripts/ci-setup.sh"],
    "commands": { "install": "npm ci", "test": "npm test" },
    "dependencyPolicy": "unchanged"
  }
}
```

Everything outside `environment` (roles, models, limits, `riskyPaths`, `defaultBranch`, `prSkill`, `maxTurns`, `concurrency`) is read as in version 1. The version-1 fields `toolchain` and `commands` are not accepted in a version-2 document, and `environment` is not accepted in a version-1 one: the two forms are never mixed, and the parser never rewrites one into the other. Moving a repository from 1 to 2 is a separate, explicit pull request that changes the file, made after the compatible callers are installed.

- `workingDirectory` defaults to `.`. It is one relative directory of plain components: no absolute path, no `..` or `.` component, no control character or space, nothing under `.git`, `.factory` or `.factory-src`. It must exist, and no component of it may be a symbolic link (one that stays inside the workspace is refused as well as one that leaves it): `validateWorkingDirectory(root, relative)` resolves it below the real root and is called again immediately before every command, because install and test are separate commands and the code of the first can replace a directory with a link before the second. `scripts/sandboxed.sh` repeats the check on its own.
- `runtimes.node` and `runtimes.python` are the same strings as version 1's `toolchain`. They also drive the risky paths (node and python manifests and lockfiles).
- `packageManager` is optional. When given it names npm or pip with an exact version of two or three numeric parts (`10.9.2`, `24.0`): no range, tag or wildcard. npm needs `runtimes.node`, pip needs `runtimes.python`. No other manager is supported until it has a declared capability and fixtures.
- `setup` is a list of at most ten **relative paths of script files**, never shell fragments (a value that has a space, a pipe or any shell syntax fails the parse). They run, in order, as part of the install step (so a failing script is a failed install, under the same step name the router classifies), before the install command. Each path is added to the risky paths: a branch that changes one waits for `/approve`.
- `commands` are version 1's, with `test` required. They run in `workingDirectory`.
- `dependencyPolicy` is `unchanged` or absent, and nothing else. Task 4.2 enforces it (below).

### Why every field changes the digest

`normalizeEnvironment(config)` (router/environment.ts) is the one place a configuration becomes an environment. Setup verification's binding (`deriveSetup`, shared by the workflow and the CLI), `prepare` and the jobs all go through it, so there is no second derivation to keep in step. A version-2 environment has `legacy: false`, so it never has the digest of a version-1 one, and any field of it changes `environmentDigest`: changing a working directory, a runtime, a setup path or a command invalidates the setup evidence for that commit. That is intended. The shape of `Environment` is unchanged, so every version-1 digest is the same as before; `tests/environment-v2.test.ts` pins one.

## Pinned setup files

`materializeSetup(git, baseSha, paths, outDir)` reads each path from the **baseline commit's tree** (never the checkout, never the head) and writes it under `outDir`, keeping its relative path. Each must be a regular file with mode `100755`; a symbolic link, a submodule, a directory, a non-executable file and a path through a linked directory (the tree has nothing there) are refused, and nothing is written unless every script is acceptable. `outDir` must be absent or an empty real directory, never a symbolic link. Files are `0555` and the directories are made `0555` afterwards.

The `Git` reader (`gitIn`) trims its output, so the content it returns is reconstructed (its edge newlines put back) and **proved against the blob's own object id**; a copy is byte-for-byte the baseline or it is refused (a script that starts with whitespace, ends with whitespace other than line ends, or is not UTF-8 cannot be copied and is reported as such). The tree is listed by revision path (`<commit>:<dir>`), not by pathspec, because git's own settings (such as `GIT_GLOB_PATHSPECS`) change how pathspecs are read.

Where the copy lives is fixed: `$RUNNER_TEMP/factory-setup`. `sandboxed.sh --setup <path>` mounts it read-only at the same path inside the sandbox, after the workspace, into the runner temp directory that the sandbox has just hidden with a tmpfs (the sandbox's root is read-only, so a mount point elsewhere could not be made; gate 1 checks this on real bubblewrap). The directory is outside the workspace, so the branch's code cannot write it, and read-only inside, so no script can. A script is started as `bash --noprofile --norc <that path>`, from the configured working directory, never as a command string. `run-environment.ts` refuses to run setup when the copy is missing or is a link.

### What setup scripts are, and are not

Only the files listed in `setup` are pinned. A script that `source`s or `exec`s another file of the repository runs the checkout's version of that file (the gated head's, or the baseline's, depending on the job), not a pinned copy. List every script that must be pinned, each as its own entry, and have none of them reach for another repository file.

They are environment preparation. They are **not privileged hooks**. They run in the same secret-free sandbox as any repository command, with the same clean environment, no credential and no write token. Pinning the script means the file that runs is the default branch's, not the branch's; it does not make what the script *reads* trusted. A script that reads the repository (a `package.json`, a Makefile, a requirements file) sees the **gated head's code** for ordinary verification, and the baseline for agent installation and setup verification, exactly as an install command does. A script cannot replace the factory's tooling: the factory's scripts live in the runner temp directory, which the sandbox hides, and the only part of it that is visible is the read-only setup copy. The spec's distinction applies: pinning a command string does not make the code it invokes trusted.

## What this release deliberately refuses until Task 4.3

The parser accepts version 2, and the shared runner (`run-environment.ts`, used by verify and by setup verification) runs a configured working directory and setup scripts. These pieces are not wired yet, and each fails closed rather than apply half an environment:

- **The agent stages** (`build`, `fix`) install on the default branch with `bash -c "$INSTALL"` at the repository root, outside the shared runner. `prepare` therefore fails (the job fails before the agent starts, which blocks the issue with the run's link, as any other prepare error does) for a version-2 environment that has a working directory other than `.`, setup scripts or a package manager: `agentBlockers` in `router/environment.ts`. A version-2 environment with none of those behaves as version 1.
- **Pinned package managers** are not provisioned yet, so `run-environment.ts` refuses an environment with `packageManager` (exit status 2, before anything runs): the runner image's own npm would run in its place, and a pass would not show the pinned one.
- **Setup scripts** need the copy at `$RUNNER_TEMP/factory-setup`, which no workflow creates yet (the jobs check out one commit, without the baseline's objects). `run-environment.ts install` refuses (exit 2) when it is missing, so a setup script never runs from anywhere else and is never skipped silently.

Setup verification of a version-2 repository without those three is expected to work (gate 6 is where that is shown); with them it should report an environment failure with the reason above.

One reader was widened rather than refused: `router/control-main.ts` reads only the roles, which are the same in version 2, so it accepts versions 1 and 2 and a repository that has moved can still pause, resume and read status.

## Handoff to Tasks 4.2 and 4.3

- `normalizeEnvironment` is the single derivation. Do not parse `factory.json` anywhere else. `config.version` and `config.environment` say which form it was.
- Dependency gating (4.2) takes an `Environment`; `workingDirectory` is where an npm project's own manifest lives, but workspace declarations and tracked nested manifests must be enumerated from the tree (the plan says so). Setup scripts read the gated head, so a dependency change must be rejected before a script runs.
- Wiring (4.3): materialize the copy in the job that runs `run-environment.ts` (`materializeSetup(gitIn(checkout), baseSha, env.setup, join(RUNNER_TEMP, SETUP_DIRECTORY))`, with `SETUP_DIRECTORY` from `router/environment.ts`) before the first command, from a checkout that has the baseline commit; give the agent-setup action the same environment and cwd; then shrink `agentBlockers` and the package-manager refusal in `run-environment.ts` as each piece is provisioned. Add the capability to `release.json` (and its proof in `tests/release-manifest.test.ts`, and a relaxed guard for the new name) and `configVersions: [1, 2]` only when gates 1 to 9 hold.
- `SandboxRunner` now receives `script` for a setup script; `runEnvironment`'s fifth parameter carries `setupAvailable` and `beforeCommand`. A job-level runner other than `run-environment.ts` must pass the same.

- Version-2 dependency reproducibility is enforced by Task 4.2 (below), as a rejection and not a warning. `environmentWarnings` now returns, for a version-2 environment, the reasons its install is not frozen (`frozenInstallProblems`), so that a setup verification that passes an unfrozen version-2 install says that every build, fix and verify run will be rejected; the version-1 unpinned-pip warning stays for version 1. It is report text and `::warning::` only (it is not part of the evidence digest, and never fails a step).

# Task 4.2: the dependency policy `unchanged`

`router/dependencies.ts` (`checkDependencyPolicy(git, baseSha, headSha, env)`) rejects a branch that changes what gets installed, before any code of the branch runs. Dependency-changing agents are a non-goal (spec section 5), and approval of a plan or a diff never overrides it: those are risky-path decisions, and this is not one. Nothing is executed to decide: manifests and requirements files are read as data from git objects (no checkout, no `import` of `setup.py`, no package manager).

## Where it runs

| Where | What is checked | A rejection |
| --- | --- | --- |
| `prepare` for **verify** and **fix** (`dependencyGate` in `router/prepare.ts`) | the gated PR head against the baseline, in a read-only clone at `REPO_DIR` that the prepare job makes (`fetch-depth: 0`, no credentials kept) | no output is released and no context is written; the output `dependency-change=true` fails the named step `Dependency change rejected` |
| `prepare` for **build** | no head exists; only the install command's rules (`checkInstallPolicy`) | the same step |
| `publish` for **build** and **fix** (`checkBundle`, `router/contract.ts`) | **every** commit of the bundle, each against the default branch's baseline and never against its parent, so adding a dependency in one commit and removing it in the next still fails | a `ContractError`: nothing is published; the step `Output failed its contract` fails, which the router reads as `output-contract` (retry the producer within its attempts, never a fix round) |

`plan` and `review` run no repository command and are not checked. A commit that cannot be read, a missing `REPO_DIR` and a git failure are **errors** (a failed prepare or publish job), never `ok:false` and never a pass: "could not check" must not look like either.

## What counts as a change

The head is compared with the commit it forked from the baseline (the merge base, falling back to the baseline when there is none), so that a default branch that moved a lockfile does not make every open branch look as if it had. A bundle commit forks from the baseline by construction, so for a bundle this is exact. The cost of the rule: a branch that deliberately reverts a dependency file to an older state of the default branch looks unchanged only if it forked from that older commit; one that merely differs from the tip is judged by what it did, not by what main did since.

**npm.** Any change to, addition of, or removal of: a lockfile of any manager (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `.pnp.*`), a registry or workspace setting (`.npmrc`, `.yarnrc*`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `lerna.json`, anything under `.yarn/`) in **any directory**, and any `package.json` at any depth (every tracked manifest is an input, so workspace declarations are not resolved from globs). A lockfile is not parsed, so whitespace alone counts. A manifest may differ in `scripts` and descriptive metadata only (a short allowlist in `dependencies.ts`: `description`, `keywords`, `license`, `files`, `exports`, tool configuration and similar); every other field, including `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies*`, `overrides`, `resolutions`, `workspaces`, `bundle(d)Dependencies`, `pnpm`, `packageManager`, `engines`, `name`, `version` and any field not listed, blocks. A manifest that does not parse, is not an object, or is a symbolic link or submodule blocks; an added or removed manifest blocks. Scripts are the risky-path gate's: a script-only change passes this check and still waits for `/approve` (when the environment declares Node, `**/package.json` is a risky path at any depth; a Python-only repository's `package.json` is not, which is as it was before this task).

**Python.** Any change to a requirements or constraints file (by name: `requirements*.txt|in|pip`, `*requirements*`, `constraints*`, files under `requirements/`, `constraints/`, `reqs/`), to a file those include, and to a format that is not read (`setup.py`, `setup.cfg`, `pyproject.toml`, `Pipfile[.lock]`, `poetry.lock`, `pdm.lock`, `uv.lock`, `pylock*.toml`, `pip.conf|ini`, conda `environment.yml`, `conda-lock`). `pyproject.toml` is refused on **any** change, tool tables included: there is no TOML reader and the policy does not guess. The files the install command names with `-r` or `-c` count too. Includes (`-r`, `-c`, `--requirement`, `--constraint`, with `=`, a space or attached) are followed recursively, relative to the including file, through the commit's tree. Refused, changed or not: a remote or URL include, an absolute, `~`, variable (`$`) or backslash path, a path that leaves the repository or goes up after going down (a leading `../` that stays inside is allowed), a missing file or one reached through a symbolic link, a cycle, more than 32 levels or 1000 files, and a file over 2 MiB. Version 1 permits unchanged inputs and nothing more (its commands and unpinned requirements keep working, and still carry the report's non-reproducible warning).

**Version 2 additionally** (these hold even when the head changed nothing):

- an npm install must be `npm ci` (or `clean-install` and aliases); `npm install`, `i`, `add`, `update`, `config`, an unknown subcommand, `--registry`, `--userconfig`, `--package-lock=false` and similar flags are refused;
- a pip install must be `pip install --require-hashes -r <file>` (also `python -m pip`, `pip3`): no package named on the command line, no `.`, no `-e`, no index, no unlisted option;
- the requirements files that command reads (and what they include, constraints too) hold only `name[extras]==version [; marker] --hash=sha256|sha384|sha512:<digest>` lines, `--require-hashes`, `--only-binary`, `--no-binary`, `--prefer-binary`, comments and includes. Ranges, `===`, wildcards, direct references (`name @ url`), VCS and URL lines, paths, editables, `--index-url`, `--extra-index-url`, `-f`, `--trusted-host`, `--pre` and any other directive are refused; a marker may not carry an option;
- an install command that uses another manager (`yarn`, `pnpm`, `bun`, `poetry`, `pipenv`, `uv`, `conda`...) or that mentions npm or pip in a form that cannot be read with confidence (quotes, `$`, subshells, a wrapper such as `sudo`) is refused: a pass would claim a frozen install the factory has not seen.
- Setup scripts are not read. Only the files listed in `setup` are pinned, and what such a script installs is its own business; a version-2 repository that installs through a script cannot rely on this check for it.

A `pyproject.toml` or `setup.py` that reads other files (setuptools `dynamic = {dependencies = {file = ...}}`, a `setup.py` that opens a requirements file) is not followed: only requirements-named files and the `-r`/`-c` closures are, so such a file stays an input only when its own name makes it one (the formats above are refused on any change, the files they read are not). Prefer a requirements-named file.

Other ecosystems (Go modules, Cargo, Gemfile, composer...) are out of scope for the supported runtime families (Node and Python) and are not examined.

## Classification

A rejection in `prepare` has its own step (`FAILURE_STEPS.dependencyChange`, `Dependency change rejected`, in the prepare job of `stage.yml` and `verify.yml`) and its own code `dependency-policy`: category `environment`, not retryable, recovery action `resolve-dependencies`. The router blocks the issue (`blockedFor: environment`) with the factory's own text (`RECOVERY_TEXT['resolve-dependencies']`) and the run link; no wait (nothing resumes it), no retry attempt, and **no fix round**: it is not `tests`, the only category that reaches the code fixer. It is deliberately not `refused=true` (that is a wait, and would loop). The rejection reason (paths and why) is in the job log as an `::error::` line, one line of printable ASCII, and is never copied into an issue comment. In `publish` the rejection is an output-contract failure by design: the producer is retried within its attempt limit (the skills tell it not to change dependencies, so a retry can succeed), and the attempts bound the cost; it spends an attempt, never a fix round.

## Gate status: PENDING (nothing here was run on GitHub)

The tests use real git repositories (trees, blobs, modes, merge bases, bundles) and the real classifier/decider, but no workflow was dispatched and no repository was changed.

| # | Gate | Status |
| --- | --- | --- |
| 10 | `actions/checkout` with `path: target`, `fetch-depth: 0` in the prepare job of `verify.yml` and (for `fix`) `stage.yml` has the gated PR head's commit and the baseline: `git cat-file -e <gated>^{commit}` succeeds and `git merge-base` finds the fork point. A head that is on no branch (a force-pushed-away commit) must fail the prepare job, not pass | PENDING |
| 11 | A PR whose head changes `package.json` dependencies (and, separately, a lockfile, `.npmrc`, a requirements file) is rejected by verify: the `Dependency change rejected` step fails, the issue blocks as `environment`, `round` is unchanged and no fix is dispatched; a scripts-only change is not rejected by this check | PENDING |
| 12 | The same for a fix stage (prepare rejects before the agent starts), and for a build whose bundle adds a dependency in one commit and removes it in the next (publish fails `Output failed its contract`, nothing pushed) | PENDING |
| 13 | A version-2 repository with `npm install` (and with unhashed pip) as its install command is rejected by prepare for build, fix and verify | PENDING |
| 14 | The prepare job's runtime and size on a large repository with `fetch-depth: 0` stays within its 10 minute limit | PENDING |
| 15 | The `environment` output of the prepare job reaches the publish action intact (a one-line JSON value of the size of a real configuration) and `parseEnvironment` accepts it | PENDING |

## What Task 4.3 must know

- The policy is a pure reader of git objects. It never installs: the agent and verify jobs still install and run in the sandbox, now only after prepare has passed the head. Wiring the baseline and head installs to the shared runner changes nothing here.
- `agentBlockers` and the pinned-package-manager refusal of 4.1 are untouched. Version-2 `pip` and `npm` provisioning at the configured exact versions is 4.3's; this task only made the *install command and its inputs* frozen.
- Setup verification (`router/setup-verification.ts`) verifies the baseline against itself and is not gated by this policy; it now *warns* (`environmentWarnings`) that a version-2 install is not frozen. It does not fail: a failure would need a new failure code in the setup report. A version-2 repository whose install is not frozen is therefore reported ready-with-a-warning and rejected at the first build, fix or verify. If 4.3 wants setup verification to fail instead, map `checkInstallPolicy(env)` (no git needed) to an environment failure in `deriveSetup`'s caller.
- `gitIn` now allows 128 MiB of output (it was Node's 1 MiB default): lockfiles and large trees exceeded it. Any new reader that streams a blob should still check its size first (`readBlob` does, with a 2 MiB cap).
- Both `verify.yml` and `stage.yml` (fix only) check the target repository out in the prepare job. The prepare job holds the signing key, so that checkout is only ever read by `git`, with hooks disabled (`gitIn`); do not add a step that runs anything from it.
