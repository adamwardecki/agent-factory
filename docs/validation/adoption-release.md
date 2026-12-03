# Validation: the adoption journey (rehearsal plan and release evidence)

Task 5.4 of the contracts plan (`docs/superpowers/plans/2026-12-01-factory-adoption-5-contracts.md`) and acceptance 10 of
[the architecture design](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md) ask for one rehearsal of the
adopter journey on a designated disposable repository, recorded as release evidence: installation, setup verification, one
normal reviewed PR, one recoverable setup failure, and stop and resume.

## Gate status: PENDING. A pre-release rehearsal ran in part; no trial has passed against a release.

On 2026-12-03 the owner designated a new private repository, `adamwardecki/factory-rehearsal` (a two-function Node project
with `npm ci` and `npm test`, created for this and holding no real work), and asked for the rehearsal there. It was run against
**an unreleased commit**, `b256b1662daa12d329a8a119b5c310e83340ba80` (the PR #3 branch), pinned with `init --ref` from a clone
of this repository, because there is no published release: the one-line installer refuses anything but a release tag, so it
was not run. These rows are therefore not release evidence, and the gate stays PENDING until a published release is
rehearsed. The first rows (no credential yet) left the model steps BLOCKED; the owner then set `CLAUDE_CODE_OAUTH_TOKEN`, and
the rows marked "with the credential" ran R2 to R5 again; for R1, `doctor` showed no error once the credential was set
(15:07), which was its only deviation. The rehearsal found three factory bugs, each fixed on this branch and
the repository moved onto the fix with `upgrade` before the trial went on: the probe's `--tools ""` (`ec4f571`), a 401 the
probe could not classify (`826cc25`), and the agent job failing at agent-setup's post step after a successful agent
(`10f2d5d`). Final pin: `10f2d5d3e7a19ac776d07a5bacff2d7bc9cdbcd5`.

One observation needs a decision rather than a fix: GitHub ran **none** of the router's `*/30` schedules in the repository
for more than five hours (the sandbox shows about one scheduled run a day). Everything that waits for the sweep (a retryable
failure, a `wait` after a pause, a dispatch to retry) waits until something else wakes the router; the sweeps in these
trials were dispatched by hand.

The local journey test (`tests/adoption.test.ts`) drives install, failed and repaired readiness, activation, a reviewed PR
through the router's decision core, pause, stop and retry through in-memory fakes. It proves the logic and the wording, and
nothing about GitHub's behaviour; it is not a substitute for any trial here.

## Before the rehearsal (all required)

1. A **published release** of the factory repository (`npm run package-release`, assets attached,
   `npm run check-published -- OWNER/NAME` clean). Record its tag and the full release SHA. Decide the **tag convention** and the
   **release label** first (see the maintainer decisions below).
2. A repository the owner has **explicitly designated** as disposable (it holds no real work; the previous trials used
   `adamwardecki/agent-factory-sandbox`, private: confirm it is still the designated one), and the owner's authorization for
   **Claude subscription usage** by the model probe and by stage runs.
3. The sandbox CI job (`sandbox` in `.github/workflows/ci.yml`) green on the release commit, and `actionlint` clean.
4. Record only what is safe to publish: no tokens, no signing key, no comment bodies. Run links, SHAs and timestamps only.

## Trials

Fill the evidence table below as each trial is run; replace `PENDING` with what happened, and keep failed observations.

| Trial | Steps | Expected |
| --- | --- | --- |
| R1 Install | On a clean machine with Node 22.18+ and `gh`, run the one-line installer in the disposable repository's checkout. Run `init --yes` again before merging. Merge the PR, run `init --yes` again, then `doctor --status`. | Exactly one installation PR; the second run writes nothing; no moving tag in any caller (all four pin the release SHA); after the merge the control issue exists, `FACTORY_CONTROL_ISSUE` is set, `FACTORY_DRY_RUN` is `1`, `doctor` has no error, and the readiness is `verification-required` |
| R2 Environment and model verification | `verify-setup` without `--allow-model-usage`, then with it as a configured queue user; then push one commit to the default branch and read the readiness again | The first is `verification-partial` (models skipped); the second reaches `ready-dry-run`; **no variable is written by the CLI** (check the audit log); after the commit the readiness is `verification-required`; the disclosure was printed before the dispatch |
| R3 A normal reviewed PR | Activate by hand (`gh variable set FACTORY_DRY_RUN --body 0`), queue one small docs issue as a queue login, follow it to `ready`, read `factory status` and the state comment | plan, build, verify, review and `ready` with no manual step; a PR opened as a draft; the state comment names the commit (architecture design, section 2), says "Factory checks passed" for that commit and says repository merge requirements are not assessed; a push to the PR makes the claim stop covering it. A human merges, or does not: the factory never does |
| R4 Setup failure recovery | Merge a change that makes the baseline test (or the install command) fail on the default branch; run `verify-setup`; fix; run it again | `verification-failed` naming the failed step and the code (`tests-failed` or `install`); no fixer starts, nothing is published; after the fix the readiness returns to `ready-dry-run` for the new binding |
| R5 Stop and resume | With an issue building, `pause` (note confirmed or variable only), watch the stage's next write; `/stop` the issue; `resume`; `/retry` | The pause reaches confirmed; the stage's next write is refused with reason `paused` (record the time from the pause run's conclusion to the first refusal: this is the pause latency); the stopped attempt is not republished after `resume`; `/retry` starts a **new** attempt id; `resume` does not change `FACTORY_DRY_RUN` |

## Evidence

One row per trial (add a row for each rerun). Times are UTC.

| Trial | Repository | Release SHA | Source SHA | Run URLs | Started | Finished | Expected vs observed | Manual interventions | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 Install | `adamwardecki/factory-rehearsal` (private) | `b256b16` (unreleased, PR #3 branch) | `e580d59` (before), `7fe516d` (install merge) | control init [47114464393](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47114464393), control [47114586925](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47114586925); install PR #1 | 13:17:22 | 13:20:43 | One installation PR (#1: four callers, `factory.json`, `.gitignore`), 13 labels, `FACTORY_DRY_RUN=1`, `FACTORY_SIGNING_KEY` generated. The second `init --yes` before the merge wrote nothing: secrets and variables (with `updated_at`), labels, PRs, refs and issues were identical before and after, the signing key's `updated_at` unchanged (13:18:00Z), and no `factory/install-lock` ref was left. All five `uses:` lines in the merged callers pin the full `b256b166…` SHA; no other action is referenced. After the merge, `init --yes` created control issue #2 (record rev 1, verified by the control run) and set `FACTORY_CONTROL_ISSUE=2`. Deviation: `doctor --status` has one error, the missing `CLAUDE_CODE_OAUTH_TOKEN`, so the readiness is "not assessed while the errors above remain" rather than `verification-required`. The installer was not run (no release) | Merged PR #1 by hand (the trial's step) | PARTIAL (installer not run; credential missing) |
| R2 Environment and model verification | `adamwardecki/factory-rehearsal` | `b256b16` (unreleased) | `7fe516d` | setup [47114746402](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47114746402) | 13:20:49 | 13:21:41 | `verify-setup` without `--allow-model-usage` (stdin not a terminal): the CLI printed that the probe is not requested before the dispatch; the run passed with "environment passed, models skipped, artifact passed". The readiness is `credentials-missing`, not `verification-partial`, because a missing credential precedes the report in `cli/readiness.ts` (by design). The variables and their `updated_at` were unchanged after the run (a personal repository has no audit log API, so this is the evidence that the CLI wrote no variable). The model half, `ready-dry-run`, and the readiness after a push were not observable: `credentials-missing` hides them | None | PARTIAL; model half BLOCKED (no credential) |
| R2 Environment and model verification (rerun with the credential) | `adamwardecki/factory-rehearsal` | `826cc25` (unreleased, PR #3 branch; upgraded from `b256b16` through upgrade PRs #3 and #4) | `2827a97` (the passing run); `47893a5` (the later push) | failed probes [47117661935](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47117661935), [47118565792](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47118565792), [47119786020](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47119786020), [47130531959](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47130531959); passed [47134465861](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47134465861) | 13:37:27 | 15:07:39 | The first run with `--allow-model-usage` failed both probes: the action drops the empty value of `--tools ""`, so the CLI exited "option '--tools <tools...>' argument missing". Fixed in `ec4f571` (`--tools=`). The next runs failed with a 401 "Not logged in" that the probe could not classify; fixed in `826cc25` (a 401 before the first model call is `credential-refused`), confirmed live in [47119786020](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47119786020). The cause was the secret: the pasted token held a line break (the same probe answered with the sandbox's token). With the token reset, the run passed (environment, both models, artifact) and the readiness was `ready-dry-run`; the disclosure was printed before the dispatch; the variables and their `updated_at` were unchanged by every run. After a push to `main` (`47893a5`), `doctor` read `verification-required` | Reset the credential twice (owner); two upgrade PRs merged by hand; a temporary diagnostic workflow in the repository (removed in `47893a5`) and one diagnostic run on the sandbox (removed, its tree unchanged) | PARTIAL (every expectation held, against an unreleased commit; two factory bugs found and fixed) |
| R3 A normal reviewed PR | `adamwardecki/factory-rehearsal` | `b256b16` (unreleased) | n/a | none | n/a | n/a | Not run: every stage needs `CLAUDE_CODE_OAUTH_TOKEN` | n/a | BLOCKED (no credential) |
| R3 A normal reviewed PR (with the credential) | `adamwardecki/factory-rehearsal` | `10f2d5d` (unreleased; first attempt on `826cc25`) | `37152c9` (queue), `3e37d6b` (after upgrade PR #6) | first plan [47135726702](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47135726702) (failed); `/stop` router [47187124078](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47187124078); plan [47187718046](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47187718046), build [47188094041](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47188094041), verify [47188510642](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47188510642), review [47188813847](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47188813847); PR #7 | 15:11:45 | 19:52 | `FACTORY_DRY_RUN=0` set by hand, issue #5 (a README usage section) queued. The first plan run's agent succeeded, but the job failed at "Post Set up the agent environment": the runner re-reads the local `agent-setup` action for its post step after the job has moved `.factory-src` out of the workspace (fixed in `10f2d5d`: the agent job puts the factory's copy back last, `if: always()`, so the post step never reads what the agent left there). The router recorded `step-failed`, retryable, but no scheduled sweep ran in the repository for more than four hours (GitHub ran none of the `*/30` schedules; the sandbox shows about one a day), so the retry never came. `upgrade` to the fix was refused while #5's attempt was bound to `826cc25`, as designed; `/stop` blocked it, the upgrade PR #6 merged, `verify-setup` said `ready-active`, and `/retry` started attempt `mx7ypa9g` (the first was `mx7p1026`). From `/retry` (19:40:43) to `ready` (19:49:48) with no manual step: planning, building, ci, in-review, ready. The PR was opened as a draft and marked ready for review by the bot at `ready`; its body does not name the commit, the state comment and `status` do: "**Factory checks passed** … This covers commit `002f416` only. Repository merge requirements (required checks, branch protection, human review) are not assessed by the factory." After a push to the PR (`104b97e`), `status` said "The factory's verification ran on commit `002f416`; the head is now `104b97e`, so that result does not cover it." PR #7 stays open: the factory did not merge it. The PR body does not name the commit (the expectation's text said it should; the design puts it in the state comment, which does) | Activation; `/stop`, the upgrade merge and `/retry` (to move onto the fix); the push to the PR (the trial's step) | PARTIAL (every expectation held on the fixed commit, against an unreleased commit, with the expectation corrected to the design: the commit is named in the state comment; one factory bug found and fixed; the sweep's reliability on GitHub is an open observation) |
| R4 Setup failure recovery | `adamwardecki/factory-rehearsal` | `b256b16` (unreleased) | `319d883` (broken test), `746feeb` (revert) | failed [47114987627](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47114987627), fixed [47115197913](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47115197913) | 13:21:50 | 13:24:29 | With the baseline test broken on `main`, the run concluded failure and `verify-setup` printed `failed: Test [tests-failed]: The configured tests fail on the default branch itself.`; no issue, PR, branch or router run was created (only issue #2, PR #1, the `main` and `factory/install` branches). After the revert the run passed (environment passed, models skipped). The headline readiness was `credentials-missing` both times (it precedes `verification-failed`), so `ready-dry-run` for the new binding was not reachable | Pushed the breaking commit and its revert (the trial's steps) | PARTIAL: failure half observed; recovery to `ready-dry-run` BLOCKED (no credential) |
| R4 Setup failure recovery (rerun with the credential) | `adamwardecki/factory-rehearsal` | `826cc25` (unreleased) | `ff2b7ca` (broken test), `37152c9` (revert) | failed [47134833863](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47134833863), fixed [47135325536](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47135325536) | 15:07:50 | 15:11:36 | `verify-setup --allow-model-usage` with the test broken on `main`: `verification-failed`, `failed: Test [tests-failed]`, models passed, nothing published (issues, PRs and branches unchanged). After the revert: `ready-dry-run` for the new binding | The two commits the trial calls for | PARTIAL (every expectation held, against an unreleased commit) |
| R5 Stop and resume | `adamwardecki/factory-rehearsal` | `b256b16` (unreleased) | n/a | none | n/a | n/a | Not run: it needs an issue building, which needs `CLAUDE_CODE_OAUTH_TOKEN` | n/a | BLOCKED (no credential) |
| R5 Stop and resume (with the credential) | `adamwardecki/factory-rehearsal` | `10f2d5d` (unreleased) | `3e37d6b` | pause [47190097603](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190097603), refused build [47190086468](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190086468), `/stop` router [47190242855](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190242855), resume [47190489912](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190489912), sweep [47190703973](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190703973), `/retry` build [47190903008](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47190903008), second pause [47191037989](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47191037989), resume [47191389989](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47191389989), sweep [47191483481](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47191483481) | 19:51:41 | 21:08:33 | Issue #8 queued; `pause` ran the moment it showed `agent:building` (19:54:13) and reached **confirmed** (record rev 2). The build run had started at 19:54:13 with `FACTORY_PAUSED` already set, so it stopped at its first guard: prepare refused at 19:54:23, "the factory is paused", before the pause run concluded (19:54:32). `/stop` while paused blocked #8. `resume` (record rev 3) removed `FACTORY_PAUSED` and left `FACTORY_DRY_RUN` at `0` (its `updated_at` unchanged, 15:11:46); a sweep after it started no stage run for the stopped attempt. `/retry` started a **new** attempt, `mx7z9b1w` (the stopped one was `mx7z0rr1`). A second `pause`, sent while that attempt's agent step was running (confirmed, record rev 4, run concluded 19:59:45), stopped its publish at the first write: "Not writing (push): the factory is paused (paused)." at 20:00:13.9, although the job's `paused` input and `FACTORY_PAUSED` were both empty (read before the pause): the signed record stopped it. **Pause latency: 28 seconds** from the pause run's conclusion to the refusal, which is the time until the job's next write. The jobs API showed the failed `Publish stopped before it finished` step, the router read it as `publish-stopped` (nothing spent) and waited `RETRY_AFTER_MS` (one hour); the sweep dispatched at 21:02:42 restarted the build ([47202467440](https://github.com/adamwardecki/factory-rehearsal/actions/runs/47202467440)), and #8 reached `ready` at 21:08:33 with 0 failed runs (PR #9, not merged) | `pause`, `/stop`, `resume`, `/retry`, a second `pause` and `resume`, two sweeps dispatched by hand (the trial's steps; the schedule did not fire) | PARTIAL (every expectation held, against an unreleased commit) |

Measured from the trial's own timestamps and reports (the factory has no telemetry service): installation completion
(yes or no), minutes from first install command to `ready-dry-run`, minutes from `agent:queued` to `ready`, the number of
manual interventions, and the failure categories seen. From the 2026-12-03 pre-release run:

- Installation completed: yes, from an unreleased commit, without the installer.
- First install command to `ready-dry-run`: about 110 minutes (13:17:22 to 15:07:03). The install itself took 3 minutes; the
  rest went to two probe bugs, a token pasted with a line break, and waiting for the owner. From setting a working credential
  to `ready-dry-run`: 1 minute 20 seconds.
- `agent:queued` to `ready` for issue #5: about 4 hours 38 minutes (15:11:56 to 19:49:48). The first plan run failed at the
  agent-setup post step (a bug, fixed), and no scheduled sweep ran to retry it. On the fixed release, from `/retry` to
  `ready`: 9 minutes. Issue #8 (with a pause, a stop, a retry and the one-hour wait after a stopped publish): 77 minutes.
- Pause latency: 28 seconds, from the pause run's conclusion to the running job's refused write.
- Manual interventions: the install merge, activation, the credential (owner, twice), three upgrade merges with a `/stop` and
  `/retry` to move an issue onto a fix, and sweeps dispatched by hand because the schedule did not fire.
- Failure categories seen: `tests-failed`, `probe-failed`, `credential-refused`, `step-failed`, `prepare-refused`,
  `publish-stopped`.

## Maintainer decisions needed before a release

| Decision | State |
| --- | --- |
| Publish a release with `agent-factory.tar.gz` and its checksum (`docs/validation/release-archive.md` gate 1) before merging `install.sh` to `main` | not done |
| The **tag naming convention**: `doctor` tries the manifest `version` with or without a leading `v`; nothing else defines it | undefined |
| The **release label** in `release.json` (`1.0.0-state3.1`) | a placeholder |
| **Gate 24**: accept the unsandboxed agent install (and record who did), or move it into the sandbox (`docs/validation/environment-v2.md`) | OPEN |
| `setup-verification` must not ship before `docs/validation/setup-verification.md` gates 1 to 8 pass | not run |
| Advertising configuration version 2 (`configVersions: [1, 2]`) waits for the Linux sandbox job to be green and the version-2 gates to hold | not advertised |
| Whether to add a signature or an independent trust root to releases (today the checksum is integrity only) | not decided |

## PENDING gate index

Generated by reading every other file in this directory; `tests/adoption.test.ts` recomputes it from those files and fails when
this index drifts, so a gate that is later run must be updated in its own file and here. The rehearsal trials above (five, none
passed against a release) are counted separately and are not in these totals.

| File | PENDING | OPEN | Note |
| --- | --- | --- | --- |
| `control-reader.md` | 0 | 0 | gate FAILED (2026-12-02): a workflow token cannot read the variable; superseded by the signed control record, so not a PENDING gate |
| `control-record.md` | 29 | 0 | gates 3 and Q PASSED (2026-12-03 rehearsal) |
| `environment-normalization.md` | 8 | 0 |  |
| `environment-v2.md` | 23 | 1 | gate 24 is OPEN: a maintainer decision (agent-stage install unsandboxed), not a live trial |
| `install-apply.md` | 12 | 0 |  |
| `release-archive.md` | 8 | 0 |  |
| `setup-verification.md` | 20 | 0 | gates 2 and 16 PASSED (2026-12-03 rehearsal) |
| `structured-outputs.md` | 14 | 0 |  |
| `upgrade-compatibility.md` | 10 | 0 |  |
| **Total** | **124** | **1** | |

| File | Gate | What it checks | Status |
| --- | --- | --- | --- |
| `control-record.md` | 1 | GITHUB_TOKEN with issues: write creates the control issue and its comments; | PENDING |
| `control-record.md` | 2 | Whether the Actions token can comment on a locked issue, and lock one | PENDING |
| `control-record.md` | 4 | GraphQL comments(last:100, before:) paging on a real issue with more than 100 comments | PENDING |
| `control-record.md` | 5 | Comment-listing rate use per guard | PENDING |
| `control-record.md` | A | Authority metadata in a dispatched reusable workflow is what router/control-main.ts assumes | PENDING |
| `control-record.md` | B | The collaborator permission lookup works at contents: read, issues: write (the pause fallback) | PENDING |
| `control-record.md` | C | GraphQL returns the bot's author as github-actions / Bot under the Actions token | PENDING |
| `control-record.md` | D | A refused or failed request concludes the run failure, and a rerun is refused | PENDING |
| `control-record.md` | E | Two quick dispatches are serialised and their revisions strictly increase | PENDING |
| `control-record.md` | F | Task 1.2: a pause and a /stop between two writes of a real stage run stop the second write (sandbox trial, below) | PENDING |
| `control-record.md` | G | Task 1.2: the router reads its own state comment back right after writing it (the expected-state compare depends on it) | PENDING |
| `control-record.md` | H | Task 1.2: the request cost of one guard (control, comments, editors, three contents reads) times the writes of a stag... | PENDING |
| `control-record.md` | I | Task 1.2: job.workflow_sha as a step input of a reusable workflow equals the commit its caller pins, so a fresh insta... | PENDING |
| `control-record.md` | J | Task 1.2: while paused, a router run woken by a real /stop comment persists the blocked state and cancels; | PENDING |
| `control-record.md` | K | Task 1.3: the report artifact uploads from the reusable workflow, lists on the caller's run, and the zip the CLI down... | PENDING |
| `control-record.md` | L | Task 1.3: the run object has the fields fetchControlReport checks, with these values (display_title = the caller's ru... | PENDING |
| `control-record.md` | M | Task 1.3: actions: read is enough for the status report's run listing, and contents: read for the PR branch heads, at... | PENDING |
| `control-record.md` | N | Task 1.3: dispatch to run-visible latency under queue: max, against the CLI's bounds (2 minutes to appear, 15 to finish) | PENDING |
| `control-record.md` | O | Task 1.3: pause --cancel-active cancels real queued and in-progress stage runs, and reports a cancellation failure ap... | PENDING |
| `control-record.md` | R | Task 1.4: the jobs API lists exactly the named top-level steps router/failure.ts reads (a composite action is one ste... | PENDING |
| `control-record.md` | S | Task 1.4: a job that runs out of time concludes cancelled (so a timeout blocks with the run link instead of being ret... | PENDING |
| `control-record.md` | T | Task 1.4: a prepare that exits 0 with refused=true exposes it as the composite output, the Prepare refused to start s... | PENDING |
| `control-record.md` | U | Task 1.4: an agent output that breaks its contract exits the publish step 0 with contract-failed=true, the Output fai... | PENDING |
| `control-record.md` | V | Task 1.4: the run object carries id, run_attempt and head_sha as runSnapshot reads them; | PENDING |
| `control-record.md` | W | Task 1.4: a runner that cannot start a job fails the Set up job step (the only infrastructure signal besides the usag... | PENDING |
| `control-record.md` | X | Task 1.4: against the real bridge release, a version-2 state comment is left alone by the bridge router, refused by i... | PENDING |
| `control-record.md` | Y | Task 1.5: the authorized-sandbox stop-between-writes trial (gate F's procedure, run on the release that renders the n... | PENDING |
| `control-record.md` | R | rotate-key --now with an issue in flight, then resume --reseal (sandbox): the new control chain is written and confirmed, the unpaused record needs the approve role, the in-flight issue is blocked key-rotated, a second run writes no second chain | PENDING |
| `control-record.md` | P | Task 1.3: a legacy install upgraded through upgrade gets the control caller at the same pin, and a release that guard... | PENDING |
| `environment-normalization.md` | 1 | A verify run on a Node repository (version 1 config, install, typecheck, lint, test): the job's steps are named Set u... | PENDING |
| `environment-normalization.md` | 2 | The same run with a Python-only repository and with a repository whose toolchain.node is older than 22 (for example 1... | PENDING |
| `environment-normalization.md` | 3 | A failing lint and a failing test each fail only their own named step with the command's exit status, and router/fail... | PENDING |
| `environment-normalization.md` | 4 | A repository with no lint or typecheck command: those steps pass with a ::notice:: saying they were skipped | PENDING |
| `environment-normalization.md` | 5 | A version-1 pip install -r requirements.txt repository: the Install step shows the ::warning:: about reproducibility... | PENDING |
| `environment-normalization.md` | 6 | The composite ./.factory-src/actions/environment step in the verify job and in the agent job's agent-setup (scrub sta... | PENDING |
| `environment-normalization.md` | 7 | A build and a fix stage on a repository whose default branch lockfile differs from the PR branch's: the dependencies... | PENDING |
| `environment-normalization.md` | 8 | A command that writes a forged result file and exits non-zero (the case tests/environment.test.ts covers with the sta... | PENDING |
| `environment-v2.md` | 1 | scripts/sandboxed.sh --setup <script> under real bubblewrap on GitHub-hosted Ubuntu: bwrap accepts --ro-bind $RUNNER_... | PENDING |
| `environment-v2.md` | 2 | A setup script that tries to write into its own directory, to replace a sibling, to remount, or to write $RUNNER_TEMP... | PENDING |
| `environment-v2.md` | 3 | A setup script that reads /proc/1/environ, the parent's environment and $RUNNER_TEMP finds no credential, signing key... | PENDING |
| `environment-v2.md` | 4 | An install step that replaces the configured working directory (or one of its ancestors) with a symbolic link before... | PENDING |
| `environment-v2.md` | 5 | materializeSetup in a job that has the baseline commit's objects: the copy equals the baseline blob when the PR head... | PENDING |
| `environment-v2.md` | 6 | A version-2 monorepo (workingDirectory: packages/app) passes setup verification and an ordinary verify run on GitHub,... | PENDING |
| `environment-v2.md` | 7 | The agent stages (build, fix) install in the configured directory, run the setup scripts and provision the pinned pac... | PENDING |
| `environment-v2.md` | 8 | Pinned npm and pip provisioning at the configured exact versions, with no cache crossing a trust boundary | PENDING |
| `environment-v2.md` | 9 | The migration pull request from a version-1 file to version 2 on a disposable repository, after the compatible caller... | PENDING |
| `environment-v2.md` | 10 | actions/checkout with path: target, fetch-depth: 0 in the prepare job of verify.yml and (for fix) stage.yml has the g... | PENDING |
| `environment-v2.md` | 11 | A PR whose head changes package.json dependencies (and, separately, a lockfile, .npmrc, a requirements file) is rejec... | PENDING |
| `environment-v2.md` | 12 | The same for a fix stage (prepare rejects before the agent starts), and for a build whose bundle adds a dependency in... | PENDING |
| `environment-v2.md` | 13 | A version-2 repository with npm install (and with unhashed pip) as its install command is rejected by prepare for bui... | PENDING |
| `environment-v2.md` | 14 | The prepare job's runtime and size on a large repository with fetch-depth: 0 stays within its 10 minute limit | PENDING |
| `environment-v2.md` | 15 | The environment output of the prepare job reaches the publish action intact (a one-line JSON value of the size of a r... | PENDING |
| `environment-v2.md` | 16 | The sandbox job of .github/workflows/ci.yml is green: bubblewrap provisioned by actions/environment on ubuntu-latest,... | PENDING |
| `environment-v2.md` | 17 | The hostile fixture's assertions hold under real bubblewrap: /proc/1/environ holds at most PATH; | PENDING |
| `environment-v2.md` | 18 | --ro-bind /dev/null <socket> over /var/run/docker.sock, /run/docker.sock, /run/containerd/containerd.sock and /run/po... | PENDING |
| `environment-v2.md` | 19 | actions/setup-node v7.1.0 accepts package-manager-cache: false (actionlint 1.7.12 accepts the input; | PENDING |
| `environment-v2.md` | 20 | run-environment.ts install in the verify job on a hosted runner: npm install --global npm@<exact> (and python3 -m pip... | PENDING |
| `environment-v2.md` | 21 | The agent job: Set up the factory runtime and Locate the factory runtime before the repository's runtime, agent-insta... | PENDING |
| `environment-v2.md` | 22 | The verify job's gated-head checkout with fetch-depth: 0 holds base-sha, and its cost on a large repository stays wit... | PENDING |
| `environment-v2.md` | 23 | Setup verification of a version-2 repository whose install is npm install reports install-not-frozen, runs no environ... | PENDING |
| `environment-v2.md` | 24 | Open decision. | OPEN |
| `install-apply.md` | 1 | POST /git/commits with parents: [] and the default branch's tree is accepted, and POST /git/refs with ref: refs/facto... | PENDING |
| `install-apply.md` | 2 | Creating the same ref again answers 422, and GET /git/ref/factory/install-lock (no heads/) returns the ref and its co... | PENDING |
| `install-apply.md` | 3 | Creating the lock ref fires no workflow, is not blocked by a ruleset or branch rule that targets all refs, and does n... | PENDING |
| `install-apply.md` | 4 | DELETE /git/refs/factory/install-lock removes it (204), and the recovery command in the diagnostic, gh api -X DELETE... | PENDING |
| `install-apply.md` | 5 | POST /pulls for a head that already has an open PR answers 422, after which GET /pulls?head=<owner>:factory/install&s... | PENDING |
| `install-apply.md` | 6 | GET /pulls/{n} returns state and head.ref, and GET /pulls/{n}/files returns filename for each changed path, paged | PENDING |
| `install-apply.md` | 7 | PUT /contents/{path} with a stale blob sha answers 409 or 422, and without a sha for a path that exists answers 422 (... | PENDING |
| `install-apply.md` | 8 | A branch created at the default branch's commit from the plan (POST /git/refs with that sha) is accepted whether or n... | PENDING |
| `install-apply.md` | 9 | gh secret set reads the value from stdin and never echoes it on failure (an invalid repository, a missing scope); | PENDING |
| `install-apply.md` | 10 | Two init runs started together on a repository with no install converge: one branch, one PR, one FACTORY_SIGNING_KEY... | PENDING |
| `install-apply.md` | 11 | A run killed (Ctrl-C) while it holds the lock leaves the ref; | PENDING |
| `install-apply.md` | 12 | An edit to the default branch between plan and apply (a commit by another user) gives status replan with no write on... | PENDING |
| `release-archive.md` | 1 | npm run package-release on the release commit, then a GitHub release for its tag with exactly the two files attached... | PENDING |
| `release-archive.md` | 2 | https://github.com/<repo>/releases/latest answered by curl -fsSLI -o /dev/null -w '%{url_effective}' ends in /release... | PENDING |
| `release-archive.md` | 3 | GET https://api.github.com/repos/<repo>/commits/<tag> with Accept: application/vnd.github.sha and no credential answe... | PENDING |
| `release-archive.md` | 4 | A clean machine (no clone of this repository) with Node 22.18 and 24, macOS and Linux: curl -fsSL .../install.sh \/ b... | PENDING |
| `release-archive.md` | 5 | --ref <older release tag> installs that release and current moves to it; | PENDING |
| `release-archive.md` | 6 | A fork: publish the release in a fork, run with --factory <fork>/agent-factory; | PENDING |
| `release-archive.md` | 7 | GET /repos/<factory>/commits/<tag> (the CLI's resolution) answers with the full SHA for a lightweight tag, an annotat... | PENDING |
| `release-archive.md` | 8 | Full disposable-repository install from the published archive (roadmap acceptance 4 and 10): installation PR opened,... | PENDING |
| `setup-verification.md` | 1 | anthropics/claude-code-action (the SHA stage.yml pins) runs in the probe job with no checkout and no git directory, p... | PENDING |
| `setup-verification.md` | 3 | The action does not print or summarise the model's reply beyond what the single word "ok" is: no GITHUB_STEP_SUMMARY... | PENDING |
| `setup-verification.md` | 4 | The error text for an unavailable model (a name in factory.json models that does not exist, or that the credential ca... | PENDING |
| `setup-verification.md` | 5 | An invalid credential, and a repository with no CLAUDE_CODE_OAUTH_TOKEN secret: with the secret unset in the caller's... | PENDING |
| `setup-verification.md` | 6 | A probe that exceeds its five minutes: how GitHub reports it. | PENDING |
| `setup-verification.md` | 7 | Matrix job names inside a reusable workflow: the report reads the probe legs as <caller job> / probe (<model>) and th... | PENDING |
| `setup-verification.md` | 8 | Rerun actors: github.actor stays the original dispatcher and github.triggering_actor is the person who reran. | PENDING |
| `setup-verification.md` | 9 | A non-queue administrator dispatches with allow_model_usage=true: the probe does not start, the report carries probe-... | PENDING |
| `setup-verification.md` | 10 | Paused: with a signed pause record, a setup dispatch fails prepare at The factory is paused and uploads no report. | PENDING |
| `setup-verification.md` | 11 | A baseline repository whose test fails on the default branch: Test is the failed step, the report says tests-failed,... | PENDING |
| `setup-verification.md` | 12 | The default branch moves between dispatch and the report: the report's binding.sourceSha is the commit prepare resolv... | PENDING |
| `setup-verification.md` | 13 | The credentialUpdatedAt field: the workflow's token cannot read GET /repos/{repo}/actions/secrets/CLAUDE_CODE_OAUTH_T... | PENDING |
| `setup-verification.md` | 14 | The report job's Download the fixture step with continue-on-error: a deleted or missing fixture artifact yields artif... | PENDING |
| `setup-verification.md` | 15 | Node and Python baseline trials on disposable repositories (the slice's exit condition: fresh Node and Python sandbox... | PENDING |
| `setup-verification.md` | 17 | The runs listing filters branch=<default>&status=completed&event=workflow_dispatch and orders as the CLI assumes (it... | PENDING |
| `setup-verification.md` | 18 | GET /repos/{repo}/actions/secrets lists updated_at for CLAUDE_CODE_OAUTH_TOKEN to the CLI's credential, in the ...Z f... | PENDING |
| `setup-verification.md` | 19 | Retention: expired turns true on the report artifact at the repository's retention, a run whose artifacts were delete... | PENDING |
| `setup-verification.md` | 20 | A refused run (paused, a rerun by someone else, mixed pins) really ends with no report and the jobs API names the fai... | PENDING |
| `setup-verification.md` | 21 | factory verify-setup end to end against the designated disposable repository, as a configured queue user with --allow... | PENDING |
| `setup-verification.md` | 22 | The interactive prompt (Run the model probe too? [y/N]) at a real terminal, and a pipe or CI run without --allow-mode... | PENDING |
| `structured-outputs.md` | 1 | A real planner, started under contract 2, writes plan.json and plan.md that the publisher accepts, for each of the th... | PENDING |
| `structured-outputs.md` | 2 | A real reviewer under contract 2 writes review.json and review.md; | PENDING |
| `structured-outputs.md` | 3 | Build and fix under contract 2 write completion.json after the bundle; | PENDING |
| `structured-outputs.md` | 4 | A symlink named plan.json (or review.json, completion.json) in the uploaded factory-out artifact reaches the publish... | PENDING |
| `structured-outputs.md` | 5 | A rendered brief and a rendered review of the largest allowed size (60,000 characters before the attempt line and the... | PENDING |
| `structured-outputs.md` | 6 | The factory:result comment, with @ and # escaped in its JSON, notifies no one and links nothing when GitHub renders t... | PENDING |
| `structured-outputs.md` | 7 | GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT reach the publish action's step without being passed (a composite action's run s... | PENDING |
| `structured-outputs.md` | 8 | A contract failure under contract 2 changes nothing on GitHub, and the workflow's named step reads it as an output-co... | PENDING |
| `structured-outputs.md` | 9 | A repository that commits .factory/output-contract (a file holding the other value, a symlink, a directory) and .fact... | PENDING |
| `structured-outputs.md` | 10 | The plan job downloads factory-in now (it did not before): the artifact exists for every stage, including one whose p... | PENDING |
| `structured-outputs.md` | 11 | A v2 attempt end to end: the router saves state 3 with its protocol, the stage's prepare outputs output-version=2 and... | PENDING |
| `structured-outputs.md` | 12 | A caller PR merged by hand between dispatch and prepare: prepare sets pin-mismatch (a mismatched release or contract... | PENDING |
| `structured-outputs.md` | 13 | The verify workflow's prepare, now given factory-sha, passes on a healthy install and fails its pin step on a mixed pin | PENDING |
| `structured-outputs.md` | 14 | A 2-to-3 upgrade in a disposable repository: a healthy state-1 issue survives (the plan does not strand it), and one... | PENDING |
| `upgrade-compatibility.md` | 1 | upgrade <tag> --plan against the real GitHub resolves the tag once to a full SHA (annotated and lightweight tags, and... | PENDING |
| `upgrade-compatibility.md` | 2 | The real control workflow's status report includes recordVersion for each in-flight issue (this release's inspectIssu... | PENDING |
| `upgrade-compatibility.md` | 3 | A 2-to-3 upgrade in a disposable repository, following the printed steps in order: pause, /stop each active issue, pa... | PENDING |
| `upgrade-compatibility.md` | 4 | With a run active (a real stage run in progress), upgrade refuses, naming the run; | PENDING |
| `upgrade-compatibility.md` | 5 | A caller PR merged by hand while a state-3 attempt runs: the next prepare of the old or the new release stops it with... | PENDING |
| `upgrade-compatibility.md` | 6 | The allowed-actions policy of a repository that allows only the exact pinned SHAs (patterns_allowed of owner/repo/.gi... | PENDING |
| `upgrade-compatibility.md` | 7 | GET /repos/<factory>/commits/<tag> for the tag named after the pinned release's manifest version (with and without a... | PENDING |
| `upgrade-compatibility.md` | 8 | A downgrade from this release to the state-2 release is refused while a state-3 attempt exists, and accepted once non... | PENDING |
| `upgrade-compatibility.md` | 9 | A pre-manifest pin (a release with no release.json) is read as inferred, and an upgrade from it to a release that wri... | PENDING |
| `upgrade-compatibility.md` | 10 | set-dry-run after the merge: with the factory paused and the callers merged it sets FACTORY_DRY_RUN=1 and nothing else; | PENDING |
