# Validation: normalized v1 environment and shared execution

Task 3.1 of the verification plan (`docs/superpowers/plans/2026-12-01-factory-adoption-3-verify.md`) derives every runtime and command a workflow runs from one normalized value (`router/environment.ts`) and moves the verify job's checks onto a shared trusted runner (`scripts/run-environment.ts`). See [the architecture design, section 5](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md). It is version 1 only: no `environment` section, no pinned package manager, no new release capability.

## Gate status: PENDING (nothing here has been run on GitHub)

The tests prove the logic and the workflow text, and run the trusted script against a stand-in for `sandboxed.sh` (bubblewrap is Linux-only) and the real `sandboxed.sh` against a stand-in for `bwrap`. They do not prove that GitHub-hosted Ubuntu runs the new steps. No workflow was dispatched and no repository was changed. Each row stays PENDING until an operator runs it in an explicitly designated disposable repository and records the evidence (repository, factory SHA, run URL, time, expected and observed outcome, anything done by hand) in this file. A PENDING gate is not a pass.

| # | Gate | Status |
| --- | --- | --- |
| 1 | A verify run on a Node repository (version 1 config, `install`, `typecheck`, `lint`, `test`): the job's steps are named `Set up the factory runtime`, `Locate the factory runtime`, `Install the sandbox`, `Set up Node`, `Install`, `Typecheck`, `Lint`, `Test`; the checks run through `run-environment.ts` under bubblewrap and pass | PENDING |
| 2 | The same run with a Python-only repository and with a repository whose `toolchain.node` is older than 22 (for example `18.x`): the script still starts (it runs on the factory Node), and the repository's commands see the configured runtime | PENDING |
| 3 | A failing `lint` and a failing `test` each fail only their own named step with the command's exit status, and `router/failure.ts` classifies them as `lint-failed` and `tests-failed`; a failing `install` is classified `install` | PENDING |
| 4 | A repository with no `lint` or `typecheck` command: those steps pass with a `::notice::` saying they were skipped | PENDING |
| 5 | A version-1 `pip install -r requirements.txt` repository: the `Install` step shows the `::warning::` about reproducibility and the run still passes | PENDING |
| 6 | The composite `./.factory-src/actions/environment` step in the verify job and in the agent job's `agent-setup` (`scrub` stages): no "action.yml not found" error at the end of the job, bubblewrap and socat are present, the agent starts | PENDING |
| 7 | A build and a fix stage on a repository whose default branch lockfile differs from the PR branch's: the dependencies installed for the agent are the default branch's, and the switch to the gated head follows (unchanged behavior) | PENDING |
| 8 | A command that writes a forged result file and exits non-zero (the case `tests/environment.test.ts` covers with the stand-in sandbox) fails its verify step on a real runner | PENDING |

## Decisions and limits

- **Runtimes stay job-level steps.** `setup-node` and `setup-python` have post steps, and the runner reads a composite action's `action.yml` again for those after the job has moved the factory directory out of the workspace (the failure recorded in the sandbox trial and pinned by `tests/workflows.test.ts`). `actions/environment` therefore provisions only what has no post step: the sandbox (and socat for the agent). The versions the steps use come from the normalized environment, through prepare's `node` and `python` outputs.
- **A factory Node runs the factory's script.** `run-environment.ts` is TypeScript run directly, which needs Node 22.18 or later, whatever runtime the repository configures. The verify job sets up Node 24.x first and records its path in `FACTORY_NODE` (a workflow environment variable the sandbox does not pass on). Failure of these two steps is not classified by `router/failure.ts` and reads as `step-failed`.
- **The agent's baseline install is unchanged.** It still runs `bash -c "$INSTALL"` unsandboxed in the real home before the switch to the gated head: a sandboxed install would leave its tool caches in a throwaway home. Its command is the normalized environment's `commands.install`, handed over by prepare. It does not yet go through `run-environment.ts`.
- **Prepare keeps the per-command outputs** (`install`, `typecheck`, `lint`, `test`, `node`, `python`) for the agent stages, derived from the same normalized value. Verify uses only the `environment` and `environment-digest` outputs.
- **`packageManager` is `null` for version 1.** The config pins no version, so none is invented; `environmentWarnings` reports an unpinned `pip install` (version 1, no `--require-hashes`) as not reproducible.
- **The script produces no result file.** It exits with the command's own status; a later setup-verification job that needs per-step results should call `runEnvironment` in the trusted parent directly.
- **Node 24 is on the verify job's PATH.** The factory runtime step puts Node 24.x there for the whole job. A repository with `toolchain.node` is unaffected (its own setup runs later and wins). A repository without one, a Python-only repository or an npm repository relying on the image's default, now sees Node 24 instead of the image's default `node` and `npm` inside the sandbox. This is a small version-1 behavior change; gate 2 covers it.
