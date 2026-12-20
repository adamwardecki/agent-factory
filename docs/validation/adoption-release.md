# Validation: the adoption journey (rehearsal plan and release evidence)

Task 5.4 of the contracts plan (`docs/superpowers/plans/2026-12-01-factory-adoption-5-contracts.md`) and acceptance 10 of
[the architecture design](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md) ask for one rehearsal of the
adopter journey on a designated disposable repository, recorded as release evidence: installation, setup verification, one
normal reviewed PR, one recoverable setup failure, and stop and resume.

## Gate status: trials R1 to R5 PASSED against a published release (2026-12-04). Most per-file gates are still PENDING, and the release label is undecided.

On 2026-12-04 the owner asked for the rehearsal on a new private repository, `adamwardecki/agent-factory-validation` (a
two-function Node project with `npm ci` and `npm test`), set its `FACTORY_AI_TOKEN` and authorized the Claude subscription
usage. It ran against the release CI published for the head of `main`: `v1.0.0-state3.1-141bc69`, commit
`141bc6918ef1fa169d72dd8aa0713e86322456d0`. The evidence rows and the deviations are below; three things it found are under
[Findings](#findings-from-the-release-rehearsal). The repository was left in dry run, with PRs #4 and #6 open.

| Before the rehearsal | Evidence (2026-12-04) |
| --- | --- |
| 1 Published release | [Release run 47333925320](https://github.com/adamwardecki/agent-factory/actions/runs/47333925320) published the tag above as `github-actions[bot]`; `npm run check-published -- adamwardecki/agent-factory` is clean. Tags are `v<release.json version>-<short sha>`; the release label is still the placeholder |
| 2 Designated repository and model usage | `agent-factory-validation`, designated and authorized by the owner |
| 3 `sandbox` job and `actionlint` | both green on the release commit, [CI run 47333761532](https://github.com/adamwardecki/agent-factory/actions/runs/47333761532) |
| 4 Only publishable records | run links, SHAs and times below |

### The earlier pre-release rehearsal (2026-12-03)

On 2026-12-03 the owner designated a new private repository, `adamwardecki/factory-rehearsal` (a two-function Node project
with `npm ci` and `npm test`, created for this and holding no real work), and asked for the rehearsal there. It was run against
**an unreleased commit**, `b256b1662daa12d329a8a119b5c310e83340ba80` (the PR #3 branch), pinned with `init --ref` from a clone
of this repository, because there was no published release then: the one-line installer refuses anything but a release tag, so it
was not run. These rows are therefore not release evidence, and the gate stayed PENDING until a published release was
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
| R1 Install (release) | `adamwardecki/agent-factory-validation` (private) | `v1.0.0-state3.1-141bc69` (`141bc69`) | `1f5a0f1` (before), `0a9f7ec` (install merge) | control init [47335364667](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47335364667); status [47335466840](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47335466840); install PR #1 | 2026-12-04 12:31:25 | 12:42:36 | The one-line installer opened one installation PR (#1: four callers, `factory.json`, `.gitignore`), created 13 labels, set `FACTORY_DRY_RUN=1` and generated `FACTORY_SIGNING_KEY`. `init --yes` before the merge wrote nothing: secrets and variables (with `updated_at`), labels, PRs, refs and issues were identical. All five `uses:` lines pin the full release SHA. After the merge `init --yes` created control issue #2 (rev 1) and set `FACTORY_CONTROL_ISSUE=2`; its only error was the missing credential, and once that was set `init --yes` reported complete, `doctor --status` had no error and the readiness was `verification-required`. Deviations: not a clean machine (counted as passed because the code that ran came only from the published download into an empty `FACTORY_HOME`; the platform matrix of `release-archive.md` gate 4 stays PENDING): a maintainer's Mac with Node 22.23.4, already signed in to `gh`; the wizard was driven with `expect`; a first run answered the final confirmation with the default No (a fault in the driver script) and changed nothing | Merged PR #1; the owner set `FACTORY_AI_TOKEN` (12:41:06) | PASSED |
| R2 Environment and model verification (release) | `adamwardecki/agent-factory-validation` (private) | `v1.0.0-state3.1-141bc69` (`141bc69`) | `0a9f7ec`; later push `f628211` | without models [47336795712](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47336795712); with [47336949091](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47336949091) | 12:42:46 | 12:45:47 | Without `--allow-model-usage` (stdin not a terminal): `verification-partial`, models skipped. With it, as the queue user: the disclosure was printed before the dispatch, environment, both models and artifact passed, `ready-dry-run`. The variables and their `updated_at` were unchanged by both runs (a personal repository has no audit log, so this stands in for it). After a push to `main`, `doctor --status` read `verification-required` | The push (the trial's step) | PASSED |
| R3 A normal reviewed PR (release) | `adamwardecki/agent-factory-validation` (private) | `v1.0.0-state3.1-141bc69` (`141bc69`) | `62ffa85`; PR head `1f32101`, then `b82b408` | plan [47337776468](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47337776468), build [47338138466](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47338138466), verify [47338404785](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47338404785), review [47338564657](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47338564657); PR #4 | 12:48:39 | 12:57:27 | Issue #3 (a README usage section) went from `agent:queued` (12:48:43) through planning, building, ci and in-review to `ready` (12:56:11) with no manual step. The PR was a draft until the bot marked it ready for review (12:56:10). The state comment and `status` said "Factory checks passed", named commit `1f32101` and said repository merge requirements are not assessed. After a push to the PR, `status` said the verification ran on `1f32101` and does not cover `b82b408`; the state comment was not rewritten, and still names only `1f32101`. Not merged | Activation by hand; queueing; the push to the PR (the trial's steps) | PASSED |
| R4 Setup failure recovery (release) | `adamwardecki/agent-factory-validation` (private) | `v1.0.0-state3.1-141bc69` (`141bc69`) | `bf1c745` (broken test), `62ffa85` (revert) | failed [47337291262](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47337291262); fixed [47337510543](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47337510543) | 12:45:48 | 12:48:31 | With the baseline test broken: `verification-failed`, `failed: Test [tests-failed]`, models passed; no stage or router run, issue, PR or branch followed. After the revert: `ready-dry-run` for the new binding. Run before R3, while still in dry run | The breaking commit and its revert (the trial's steps) | PASSED |
| R5 Stop and resume (release) | `adamwardecki/agent-factory-validation` (private) | `v1.0.0-state3.1-141bc69` (`141bc69`) | `62ffa85` | plan [47339175779](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47339175779), refused build [47339486863](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47339486863), pause [47339618696](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47339618696), stop [47339864649](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47339864649), resume [47339990760](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47339990760), sweep [47340076958](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47340076958), retry [47340145870](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47340145870), build [47340208600](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47340208600), verify [47340501901](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47340501901), review [47340648779](https://github.com/adamwardecki/agent-factory-validation/actions/runs/47340648779); PR #6 | 12:57:41 | 13:09:22 | Issue #5: `pause` sent while the build agent ran was confirmed (rev 2; run concluded 13:01:10). The publish job refused its first write at 13:01:28.7, "Not writing (push): the factory is paused (paused).", with its `paused` input and `FACTORY_PAUSED` empty: **pause latency 19 seconds**. `/stop` while paused blocked the issue. `resume` (rev 3) removed `FACTORY_PAUSED` and left `FACTORY_DRY_RUN` at `0` with the same `updated_at`. A sweep started no stage run and no branch for the stopped attempt `mx8zqu0e`. `/retry` started attempt `mx8zwgso`, which reached `ready` at 13:09:22. While paused, `status` advised setting dry run before resuming (its wording for any paused live factory); the trial resumed live | `pause`, `/stop`, `resume`, `/retry` (the trial's steps); one sweep dispatched by hand | PASSED |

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

From the 2026-12-04 release rehearsal:

- Installation completed: yes, with the one-line installer.
- First install command to `ready-dry-run`: 13 minutes 21 seconds (12:31:25 to 12:44:46), about 6 of them waiting for the
  owner to set the credential.
- `agent:queued` to `ready`: 7 minutes 28 seconds for issue #3; 11 minutes 41 seconds for issue #5, with the pause, stop,
  resume and retry (5 minutes 16 seconds from `/retry`).
- Pause latency: 19 seconds, from the pause run's conclusion to the running job's refused write.
- Manual interventions: the install merge, the credential (owner), activation, the trials' own commits, pushes and
  commands, and one sweep dispatched by hand. No factory fix and no upgrade was needed.
- Failure categories seen: a missing credential (`doctor`), `tests-failed`, `publish-stopped`.

## Findings from the release rehearsal

1. **A finished setup run can be missing from the listing the CLI reads.** Run 47341743273 (`--no-wait`, a full pass) was
   still absent from `runs?status=completed&branch=main&event=workflow_dispatch` at 13:36, 21 minutes after it completed,
   though the unfiltered listing had it. `latestEvidence` already checks each run's status itself, so only the query's
   `status=completed` depends on GitHub's filter. `status` and `doctor` reported the previous run (a failure) until a newer run was dispatched.
   `latestEvidence` (`cli/verify-setup.ts`) promises never to put an older run in the newest one's place; in the reverse
   case, an omitted failure behind an older pass with the same binding would read as ready. Not fixed here
   (`setup-verification.md` gates 17 and 21).
2. **Each probe's `modelUsage` also lists `claude-haiku-5-5`** beside the configured model, with no token counts in the
   log, so whether it was billed is not shown. The disclosure speaks of one request per configured model (`setup-verification.md` gate 1).
3. **No scheduled sweep ran** in the repository between the install merge (12:33) and 13:36.

## Per-file gates run after the rehearsal (2026-12-04)

The owner then asked for every gate that disposable repositories allow. Most ran in a new private repository,
`adamwardecki/agent-factory-gates`, which holds only a dummy AI credential, so nothing there spent model usage; each result
is recorded against its gate in the file it belongs to. **Not yet run** includes the Python and
older-Node verify runs, the lint-failure run, the clean-machine installer matrix and most of configuration version 2; the
index below lists every open row. **Not possible there:** gates that need a second GitHub account, a
change to the factory repository (annotated or moved tags, a fork, injected faults), rulesets, a fine-grained token, or
waiting for a platform event.

One correction came out of it: `init` rechecks the default branch only when the plan makes the install branch. With the
install PR already open and only a label to create, a commit on `main` between plan and apply caused no replan
(`install-apply.md`, known limits).

A later batch the same day ran the control and upgrade gates that need no model, in `adamwardecki/agent-factory-gates` and a
second new private repository, `adamwardecki/agent-factory-legacy` (dummy credentials, a pre-manifest install). Two upgrade
gates **failed** when observed:

- **Allowed-actions policy** (`upgrade-compatibility.md` 6): `doctor` passed a policy under which GitHub refused the agent
  job, because it does not ask for `oven-sh/setup-bun`, which `claude-code-action` uses; and it reported the factory's own
  workflow references as refused where GitHub admits them for a repository with the same owner as the factory. Both are fixed
  (`doctor` and `upgrade` read the actions each third-party action uses, and leave out the repository owner's references);
  the row stays PENDING until a release carries the fix.
- **`set-dry-run` before the merge** (`upgrade-compatibility.md` 10): it did not refuse an unmerged upgrade, though the runbook
  and the design say it needs the callers merged; the unit test passed only by supplying a report from the new release, which a
  real unmerged upgrade cannot produce. The CLI now refuses while an upgrade pull request is open (new test; rechecked live
  2026-12-16). The row stays PENDING until a release carries the fix.

`upgrade-compatibility.md` 4 also read more loosely than the CLI behaves: after the cancelled run ends, the upgrade stays
refused until `/stop` blocks the attempt. The row now says so.

A last batch used model calls in `adamwardecki/agent-factory-validation`: planner outcomes, a blocking review and its fix,
hostile `.factory/` files, a verify run with every check, and stop, pause and cancel around real build runs. The repository
was restored and verified again afterwards (run 47442400529), in dry run. Seen on the way, and in no gate: a `factory.json`
the parser rejects made a `/retry` do nothing visible; the router run succeeded and only its log said `Config error`
(run 47438196701). Fixed: a config error now fails the router run with an error annotation, and the issue whose command,
label or review woke the run is told too, when it carries a factory label.

## Maintainer decisions needed before a release

| Decision | State |
| --- | --- |
| Publish a release with `agent-factory.tar.gz` and its checksum (`docs/validation/release-archive.md` gate 1) before merging `install.sh` to `main` | done: `.github/workflows/release.yml` publishes each green commit on `main`; gate 1 passed 2026-12-04 |
| The **tag naming convention**: `doctor` tries the manifest `version` with or without a leading `v` | `release.yml` tags `v<version>-<short sha>`, which `doctor`'s moved-tag check never reads |
| The **release label** in `release.json` (`1.0.0-state3.1`) | a placeholder |
| **Gate 24**: accept the unsandboxed agent install (and record who did), or move it into the sandbox (`docs/validation/environment-v2.md`) | OPEN |
| `setup-verification` must not ship before `docs/validation/setup-verification.md` gates 1 to 8 pass | **not held**: the published releases list the capability; of gates 1 to 8, gates 2, 4, 5 and 7 have passed |
| Advertising configuration version 2 (`configVersions: [1, 2]`) waits for the Linux sandbox job to be green and the version-2 gates to hold | not advertised |
| Whether to add a signature or an independent trust root to releases (today the checksum is integrity only) | not decided |

## PENDING gate index

Generated by reading every other file in this directory; `tests/adoption.test.ts` recomputes it from those files and fails when
this index drifts, so a gate that is later run must be updated in its own file and here. The rehearsal trials above (five, all
passed against a release on 2026-12-04) are counted separately and are not in these totals.

| File | PENDING | OPEN | Note |
| --- | --- | --- | --- |
| `control-reader.md` | 0 | 0 | gate FAILED (2026-12-02): a workflow token cannot read the variable; superseded by the signed control record, so not a PENDING gate |
| `control-record.md` | 12 | 0 | gates 1 to 5, C, D, E, G, J to N, P, Q, T, V and R (failure steps) PASSED |
| `environment-normalization.md` | 5 | 0 | gates 1, 4 and 6 PASSED |
| `environment-v2.md` | 17 | 1 | gates 1, 3 and 16 to 19 PASSED; gate 24 is OPEN: a maintainer decision (agent-stage install unsandboxed), not a live trial |
| `install-apply.md` | 3 | 0 | gates 1, 2, 4 to 8, 10 and 11 PASSED |
| `release-archive.md` | 4 | 0 | gates 1, 2, 5 and 8 PASSED |
| `setup-verification.md` | 11 | 0 | gates 2, 4, 5, 7, 9 to 14 and 16 PASSED; 17 and 21 have a failed observation |
| `structured-outputs.md` | 10 | 0 | gates 1, 2, 9 and 10 PASSED |
| `upgrade-compatibility.md` | 6 | 0 | gates 2, 5, 8 and 9 PASSED; 6 and 10 failed and are fixed, awaiting a release |
| **Total** | **68** | **1** | |

| File | Gate | What it checks | Status |
| --- | --- | --- | --- |
| `control-record.md` | A | Authority metadata in a dispatched reusable workflow is what router/control-main.ts assumes | PENDING |
| `control-record.md` | B | The collaborator permission lookup works at contents: read, issues: write (the pause fallback) | PENDING |
| `control-record.md` | F | Task 1.2: a pause and a /stop between two writes of a real stage run stop the second write (sandbox trial, below) | PENDING |
| `control-record.md` | H | Task 1.2: the request cost of one guard (control, comments, editors, three contents reads) times the writes of a stag... | PENDING |
| `control-record.md` | I | Task 1.2: job.workflow_sha as a step input of a reusable workflow equals the commit its caller pins, so a fresh insta... | PENDING |
| `control-record.md` | O | Task 1.3: pause --cancel-active cancels real queued and in-progress stage runs, and reports a cancellation failure ap... | PENDING |
| `control-record.md` | S | Task 1.4: a job that runs out of time concludes cancelled (so a timeout blocks with the run link instead of being ret... | PENDING |
| `control-record.md` | U | Task 1.4: an agent output that breaks its contract exits the publish step 0 with contract-failed=true, the Output fai... | PENDING |
| `control-record.md` | W | Task 1.4: a runner that cannot start a job fails the Set up job step (the only infrastructure signal besides the usag... | PENDING |
| `control-record.md` | X | Task 1.4: against the real bridge release, a version-2 state comment is left alone by the bridge router, refused by i... | PENDING |
| `control-record.md` | Y | Task 1.5: the authorized-sandbox stop-between-writes trial (gate F's procedure, run on the release that renders the n... | PENDING |
| `control-record.md` | R | rotate-key --now with an issue in flight, then resume --reseal (sandbox): the new control chain is written and confirmed, the unpaused record needs the approve role, the in-flight issue is blocked key-rotated, a second run writes no second chain | PENDING |
| `environment-normalization.md` | 2 | The same run with a Python-only repository and with a repository whose toolchain.node is older than 22 (for example 1... | PENDING |
| `environment-normalization.md` | 3 | A failing lint and a failing test each fail only their own named step with the command's exit status, and router/fail... | PENDING |
| `environment-normalization.md` | 5 | A version-1 pip install -r requirements.txt repository: the Install step shows the ::warning:: about reproducibility... | PENDING |
| `environment-normalization.md` | 7 | A build and a fix stage on a repository whose default branch lockfile differs from the PR branch's: the dependencies... | PENDING |
| `environment-normalization.md` | 8 | A command that writes a forged result file and exits non-zero (the case tests/environment.test.ts covers with the sta... | PENDING |
| `environment-v2.md` | 2 | A setup script that tries to write into its own directory, to replace a sibling, to remount, or to write $RUNNER_TEM... | PENDING |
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
| `environment-v2.md` | 20 | run-environment.ts install in the verify job on a hosted runner: npm install --global npm@<exact> (and python3 -m pip... | PENDING |
| `environment-v2.md` | 21 | The agent job: Set up the factory runtime and Locate the factory runtime before the repository's runtime, agent-insta... | PENDING |
| `environment-v2.md` | 22 | The verify job's gated-head checkout with fetch-depth: 0 holds base-sha, and its cost on a large repository stays wit... | PENDING |
| `environment-v2.md` | 23 | Setup verification of a version-2 repository whose install is npm install reports install-not-frozen, runs no environ... | PENDING |
| `environment-v2.md` | 24 | Open decision. | OPEN |
| `install-apply.md` | 3 | Creating the lock ref fires no workflow, is not blocked by a ruleset or branch rule that targets all refs, and does n... | PENDING |
| `install-apply.md` | 9 | gh secret set reads the value from stdin and never echoes it on failure (an invalid repository, a missing scope); | PENDING |
| `install-apply.md` | 12 | An edit to the default branch between plan and apply (a commit by another user) gives status replan with no write on... | PENDING |
| `release-archive.md` | 3 | GET https://api.github.com/repos/<repo>/commits/<tag> with Accept: application/vnd.github.sha and no credential answe... | PENDING |
| `release-archive.md` | 4 | A clean machine (no clone of this repository) with Node 22.18 and 24, macOS and Linux: curl -fsSL .../install.sh \/ b... | PENDING |
| `release-archive.md` | 6 | A fork: publish the release in a fork, run with --factory <fork>/agent-factory; | PENDING |
| `release-archive.md` | 7 | GET /repos/<factory>/commits/<tag> (the CLI's resolution) answers with the full SHA for a lightweight tag, an annotat... | PENDING |
| `setup-verification.md` | 1 | anthropics/claude-code-action (the SHA stage.yml pins) runs in the probe job with no checkout and no git directory, p... | PENDING |
| `setup-verification.md` | 3 | The action does not print or summarise the model's reply beyond what the single word "ok" is: no GITHUB_STEP_SUMMARY... | PENDING |
| `setup-verification.md` | 6 | A probe that exceeds its five minutes: how GitHub reports it. | PENDING |
| `setup-verification.md` | 8 | Rerun actors: github.actor stays the original dispatcher and github.triggering_actor is the person who reran. | PENDING |
| `setup-verification.md` | 15 | Node and Python baseline trials on disposable repositories (the slice's exit condition: fresh Node and Python sandbox... | PENDING |
| `setup-verification.md` | 17 | The runs listing filters branch=<default>&status=completed&event=workflow_dispatch and orders as the CLI assumes (it... | PENDING |
| `setup-verification.md` | 18 | GET /repos/{repo}/actions/secrets lists updated_at for CLAUDE_CODE_OAUTH_TOKEN to the CLI's credential, in the ...Z f... | PENDING |
| `setup-verification.md` | 19 | Retention: expired turns true on the report artifact at the repository's retention, a run whose artifacts were delete... | PENDING |
| `setup-verification.md` | 20 | A refused run (paused, a rerun by someone else, mixed pins) really ends with no report and the jobs API names the fai... | PENDING |
| `setup-verification.md` | 21 | factory verify-setup end to end against the designated disposable repository, as a configured queue user with --allow... | PENDING |
| `setup-verification.md` | 22 | The interactive prompt (Run the model probe too? [y/N]) at a real terminal, and a pipe or CI run without --allow-mode... | PENDING |
| `structured-outputs.md` | 3 | Build and fix under contract 2 write completion.json after the bundle; | PENDING |
| `structured-outputs.md` | 4 | A symlink named plan.json (or review.json, completion.json) in the uploaded factory-out artifact reaches the publish... | PENDING |
| `structured-outputs.md` | 5 | A rendered brief and a rendered review of the largest allowed size (60,000 characters before the attempt line and the... | PENDING |
| `structured-outputs.md` | 6 | The factory:result comment, with @ and # escaped in its JSON, notifies no one and links nothing when GitHub renders t... | PENDING |
| `structured-outputs.md` | 7 | GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT reach the publish action's step without being passed (a composite action's run s... | PENDING |
| `structured-outputs.md` | 8 | A contract failure under contract 2 changes nothing on GitHub, and the workflow's named step reads it as an output-co... | PENDING |
| `structured-outputs.md` | 11 | A v2 attempt end to end: the router saves state 3 with its protocol, the stage's prepare outputs output-version=2 and... | PENDING |
| `structured-outputs.md` | 12 | A caller PR merged by hand between dispatch and prepare: prepare sets pin-mismatch (a mismatched release or contract... | PENDING |
| `structured-outputs.md` | 13 | The verify workflow's prepare, now given factory-sha, passes on a healthy install and fails its pin step on a mixed pin | PENDING |
| `structured-outputs.md` | 14 | A 2-to-3 upgrade in a disposable repository: a healthy state-1 issue survives (the plan does not strand it), and one... | PENDING |
| `upgrade-compatibility.md` | 1 | upgrade <tag> --plan against the real GitHub resolves the tag once to a full SHA (annotated and lightweight tags, and... | PENDING |
| `upgrade-compatibility.md` | 3 | A 2-to-3 upgrade in a disposable repository, following the printed steps in order: pause, /stop each active issue, pa... | PENDING |
| `upgrade-compatibility.md` | 4 | With a run active (a real stage run in progress), upgrade refuses, naming the run; after pause --cancel-active, the... | PENDING |
| `upgrade-compatibility.md` | 6 | The allowed-actions policy of a repository that allows only the exact pinned SHAs (patterns_allowed of owner/repo/.gi... | PENDING |
| `upgrade-compatibility.md` | 7 | GET /repos/<factory>/commits/<tag> for the tag named after the pinned release's manifest version (with and without a... | PENDING |
| `upgrade-compatibility.md` | 10 | set-dry-run after the merge: with the factory paused and the callers merged it sets FACTORY_DRY_RUN=1 and nothing else; | PENDING |
