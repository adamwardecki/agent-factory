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
- `dependencyPolicy` is `unchanged` or absent, and nothing else. Enforcing it is Task 4.2.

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

- Version-2 dependency reproducibility is **not enforced yet**: `pip --require-hashes` and npm's frozen install belong to Task 4.2. `environmentWarnings` returns nothing for a non-legacy environment, so the version-1 unpinned-pip warning does not cover version 2 either; 4.2 must either enforce hashes or warn.
