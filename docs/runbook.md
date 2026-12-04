# Runbook

What to do when the factory stops, fails or needs maintenance. Commands use `$FACTORY` for the installed CLI
(`node --no-warnings ~/.local/share/agent-factory/current/factory.mjs`) and `OWNER/REPO` for your repository. Every
procedure here is derived from the code and tests; only the adoption journey (install, setup verification, a reviewed PR, a setup failure, pause, `/stop`, resume and `/retry`) has
been run live, once, in a pre-release rehearsal against an unreleased commit; the other live gates that would show it are PENDING (see [the PENDING index](validation/adoption-release.md#pending-gate-index)). Where this page states how
long something takes, it is a design expectation, not an observation.

## Seeing what is happening

| To see | Run |
|---|---|
| One issue's state, in words | Read its state comment: it says what the factory is doing, why it is waiting, the next action, which role may take it, and links. `$FACTORY status --issue N` shows the same text from a verified report. |
| Every issue in flight, the pause, active runs | `$FACTORY status --repo OWNER/REPO` (`--json` prints the verified report). It shows only what the control workflow verified; an issue whose signature is not `ok` is listed as not trusted, with no state. |
| Is the install healthy? | `$FACTORY doctor --repo OWNER/REPO` (reads only; exit 1 on an error). Add `--status` for a verified look at signatures, active runs and in-flight state against the installed release and any open upgrade PR. |
| Is setup verified? | `$FACTORY verify-setup --repo OWNER/REPO` (this uses model usage unless you omit `--allow-model-usage`); `status` and `doctor` print the readiness too. |

"Factory checks passed" means verification and the agent review passed **for the commit the comment names, while it is the
PR head**. It does not say the repository's required checks, branch protection or human review are satisfied: the status says
"Repository merge requirements ... are not assessed by the factory." A new push to the PR makes the claim stop covering it.

## Failures and their recoveries

A failed run is classified by the router from the run's jobs and from the factory's own named steps, never from agent files,
logs or a dispatched report's text. A step the factory does not know is an `unknown` failure: a failing command proves the
step failed, not why. It is **retried within `maxAttempts`** (a transient API error, a lost push lease or a failed checkout
clears on its own), and the last attempt **blocks with the run link**. A run with no result blocks at once. Only red
typecheck, lint or tests on the PR head reach the code fixer. The text in the last column is the factory's own sentence for that recovery action (`router/failure.ts`).

| Code | Category | What the router does | What it means | Recovery action and text |
|---|---|---|---|---|
| `cancelled` | unknown | blocks | The run was cancelled before it finished (a person, a pause, or a job that ran out of time). | `inspect-run`: Read the linked run to see what happened. |
| `publish-stopped` | unknown | waits and retries, nothing spent | The publish stopped because the factory was paused, stopped or superseded; no attempt was spent. | `resume-factory`: Resume the factory; the stage runs again without spending an attempt. |
| `prepare-refused` | unknown | waits and retries, nothing spent | The run refused to start because the factory was paused, stopped or superseded; no attempt was spent. | `resume-factory`: Resume the factory; the stage runs again without spending an attempt. |
| `credential-refused` | authentication | blocks | Claude refused the credential before its first model call. | `renew-credential`: Renew the Claude credential: run `claude setup-token`, then `gh secret set FACTORY_AI_TOKEN` for this repo. |
| `usage-limit` | infrastructure | waits and retries, nothing spent | The Claude subscription's usage limit was reached; the stage runs again later without spending an attempt. | `wait-and-retry`: The factory runs the stage again after the usual delay. |
| `runner-setup` | infrastructure | retries, one attempt spent | The runner failed to set the job up. | `retry-stage`: The factory runs the stage again. |
| `head-moved` | infrastructure | retries, one attempt spent | The PR head moved after the router checked it; the stage runs again on the new head. | `retry-stage`: The factory runs the stage again. |
| `pin-mismatch` | environment | blocks | An installed caller workflow pins a different factory commit than the release that is running. | `reconcile-callers`: Make every installed caller workflow pin the same factory commit (`upgrade` re-renders them together), then the stage can run. |
| `caller-interface` | environment | blocks | The installed caller workflows speak a different interface than this release. | `upgrade-callers`: Re-render the caller workflows for the release this repo pins (`upgrade`). |
| `dependency-stale` | environment | goes to the rebase fixer (within `maxRebases`), no attempt or fix round spent | The default branch changed a dependency input after the branch forked, so the head was not run; the factory rebases the branch next. | `await-rebase`: The fixer rebases the branch onto the default branch next; no fix round is spent. |
| `dependency-policy` | environment | blocks | The branch changes dependency inputs (or the install is not frozen), which the factory rejects before running any of its code. | `resolve-dependencies`: The factory does not change dependencies, and rejected this before running any of the branch's code. Remove the dependency change (manifest dependency fields, lockfiles, registry settings, requirements files) from the pull request or land it in a separate change on the default branch. For configuration version 2 keep the install frozen (`npm ci`, or `pip install --require-hashes -r <file>`). No code fix was attempted and no fix round was spent. |
| `runtime-setup` | environment | blocks | Setting up the language runtime failed. | `fix-environment`: Correct the repository's setup (the install command and runtimes in `.github/factory.json`, or what they install). No code fix was attempted and no fix round was spent. |
| `agent-setup` | environment | blocks | Installing dependencies or setting up the agent failed before the agent started. | `fix-environment`: Correct the repository's setup (the install command and runtimes in `.github/factory.json`, or what they install). No code fix was attempted and no fix round was spent. |
| `sandbox-install` | environment | blocks | Installing the sandbox failed before any check ran. | `fix-environment`: Correct the repository's setup (the install command and runtimes in `.github/factory.json`, or what they install). No code fix was attempted and no fix round was spent. |
| `install` | environment | blocks | Dependency installation failed before any check ran. | `fix-environment`: Correct the repository's setup (the install command and runtimes in `.github/factory.json`, or what they install). No code fix was attempted and no fix round was spent. |
| `typecheck-failed` | tests | goes to the fixer | The configured typecheck failed on the PR head. | `await-fixer`: The fixer runs next. |
| `lint-failed` | tests | goes to the fixer | The configured lint failed on the PR head. | `await-fixer`: The fixer runs next. |
| `tests-failed` | tests | goes to the fixer | The configured tests failed on the PR head. | `await-fixer`: The fixer runs next. |
| `output-contract` | output-contract | retries, one attempt spent | The agent's output did not meet the stage's contract, so nothing was published. | `retry-stage`: The factory runs the stage again. |
| `agent-failed` | unknown | retries, one attempt spent | The agent step failed for a reason the factory cannot classify. | `retry-stage`: The factory runs the stage again. |
| `publish-failed` | unknown | retries, one attempt spent | The publish step failed before it finished. | `retry-stage`: The factory runs the stage again. |
| `step-failed` | unknown | retries, one attempt spent | A step failed that the factory does not classify. | `retry-stage`: The factory runs the stage again. |
| `no-result` | unknown | blocks | The run ended without a result the factory can verify. | `inspect-run`: Read the linked run to see what happened. |

After you have acted, comment `/retry` on a blocked issue. **A retry is a new attempt**: it gets a new attempt id, and
nothing from the old attempt (an artifact, a late run report, a publish still in flight) can advance or publish under it.

### Why an issue is blocked

| Block reason | Cause | Do |
|---|---|---|
| `credential` | Claude refused the credential | Renew it (`claude setup-token`, `gh secret set FACTORY_AI_TOKEN`), then `/retry` |
| `environment` | Setup failed (install, runtime, sandbox, caller pins or interface, dependency policy) | Fix what the failed step names; no code-fix round was spent. Then `/retry` |
| `cancelled` | A person, a pause with `--cancel-active`, or a timeout cancelled the run | Read the run link; `/retry` after `resume`. A cancelled run is never restarted automatically |
| `unclassified` | A run with no result, or a failure that names another attempt or stage | Read the run link; `/retry` once understood |
| `waits` | The stage waited 24 times in a row (about a day) without a run getting through | Renew or wait for the subscription, or find why the run is refused, then `/retry` |
| `rounds`, `rebases`, `attempts` | A cap was reached (`limits` in `factory.json`) | Read the last run or review; `/retry` gives the fixer a fresh set of rounds |
| `stuck` | A stage made no progress for 90 minutes, or a waiting issue lost what it was waiting to run | Read the issue's state comment and the last run link; `/retry` restarts it as a new attempt |
| `no-pr` | A verify, review or fix round found no open PR from the factory branch to the default branch whose diff could be checked | Open or reopen the PR (or close the issue and queue it again), then `/retry` |
| `human` | The planner needs a person (`needs-info` or `ready-for-human`) | Answer on the issue, then `/retry` |
| `stop` | `/stop` | `/retry` when you want it started again |
| `key-rotated` | `rotate-key` replaced the signing key | Add `agent:queued` again to start over (after `rotate-key --now` with issues in flight, first `resume --reseal`: see [rotating the signing key](#rotating-the-signing-key)) |

### Setup verification failures

`verify-setup` reports the same kind of record for the setup run, with its own codes. A baseline failure (`tests-failed`,
`lint-failed`, `typecheck-failed`, `install`) means the **default branch itself** fails: fix it and merge; the factory never
starts a fixer for it. Nothing here is retried by the factory: run `verify-setup` again.

| Code | Category | What it means | Recovery action |
|---|---|---|---|
| `config-invalid` | environment | The default branch's .github/factory.json is missing or invalid, so nothing was run. | `fix-environment` |
| `install-not-frozen` | environment | Configuration version 2 needs a frozen install, and the default branch's install command is not one, so nothing was run. | `fix-environment` |
| `runner-setup` | infrastructure | The runner failed to set a job up; run setup verification again. | `inspect-run` |
| `runtime-setup` | environment | Setting up the language runtime failed. | `fix-environment` |
| `sandbox-install` | environment | Installing the sandbox failed before any check ran. | `fix-environment` |
| `install` | environment | Dependency installation failed on the default branch before any check ran. | `fix-environment` |
| `typecheck-failed` | tests | The configured typecheck fails on the default branch itself. | `fix-environment` |
| `lint-failed` | tests | The configured lint fails on the default branch itself. | `fix-environment` |
| `tests-failed` | tests | The configured tests fail on the default branch itself. | `fix-environment` |
| `environment-timeout` | environment | The environment job ran out of time before its checks finished. | `fix-environment` |
| `probe-unauthorized` | authentication | Model usage was requested by someone who is not a configured queue user; ask one to run the model probe. | `inspect-run` |
| `credential-missing` | authentication | The Claude credential is not configured for this repository. | `renew-credential` |
| `credential-refused` | authentication | Claude refused the credential before its first model call. | `renew-credential` |
| `usage-limit` | infrastructure | The Claude subscription's usage limit was reached; run the model probe again later. | `inspect-run` |
| `model-unavailable` | environment | A model named in factory.json is not available to this credential. | `fix-environment` |
| `probe-timeout` | infrastructure | A model probe ran out of its five minutes without an answer. | `inspect-run` |
| `probe-failed` | unknown | A model probe failed for a reason the factory cannot classify. | `inspect-run` |
| `artifact-invalid` | output-contract | The fixture that crossed the artifact path was missing or not the one prepare wrote. | `inspect-run` |
| `step-failed` | unknown | A step failed that the factory does not classify. | `inspect-run` |
| `no-result` | unknown | A job ended without a result the factory can verify. | `inspect-run` |

A run that did not start (paused, a rerun by someone else, the callers not pinned to one release) leaves no report: the CLI
prints the failed step's name. A rerun of only the failed jobs by the same person keeps the original authorisation, commit
and models; to get a fresh one dispatch a new run.

## Pause, stop and resume

`$FACTORY pause --repo OWNER/REPO [--cancel-active]` and `$FACTORY resume --repo OWNER/REPO`.

**What `pause` guarantees.** It sets the `FACTORY_PAUSED` variable first, then asks the control workflow to append a signed
pause record, and says which of two states it reached:

- **confirmed**: the record is verified (the run concluded `success` for this exact dispatch, and its report matches the run).
- **variable only**: the record is not confirmed. Running jobs may continue until it is. The variable stays set.

A job that **starts** after `pause` returns sees the variable and stops at its first guard. A job **already running** stops
at its next guard once the record is readable: in the 2026-12-03 rehearsal a job paused during its agent step refused its next
write 28 seconds after the pause run concluded (control-record gate 3). The latency is the time until the job next writes. Every write is guarded immediately before it, and a guard that cannot
read the control stops the write too.

**What it does not guarantee.**

- It is not a rollback. A write already authorised or in flight can finish, and completed partial work stays; it is
  reconciled idempotently later. The CLI never promises zero writes after it returns.
- Within a compound publish, the next guard stops the next write, not the one already sent.
- A pause that is "variable only" is weaker than one that is confirmed, and `status` shows which.
- Deleting a factory comment from the control issue, or editing a record, breaks the control: the factory reads as paused
  (fail closed) until the control issue is replaced (below). A deletion is read from the issue's `comment_deleted` timeline
  events, and an edited or deleted record in the middle cuts the chain; neither can roll the record back to "unpaused".

**`--cancel-active`** also cancels the factory's own queued and in-progress stage runs (verified to be its own), and reports a
cancellation that failed apart from the pause. A cancelled run blocks its issue as `cancelled`, spends no attempt and no fix
round, and needs its own `/retry` after `resume`.

**`/stop`** is per issue, is not routed through the record, and works while the factory is paused (it persists the blocked
state and cancels the run; it does not dispatch or publish anything). While paused, `/approve`, `/retry` and new dispatches
write nothing. A stop that the router has not yet reconciled still rejects a publish, even if its event was missed; resume
reconciles it before anything restarts.

**`resume`** first takes a fresh verified status. It refuses, and dispatches nothing, when an in-flight issue's signature is
bad, unsigned or from a retired key, when a state is from a newer release, when an active stage run belongs to no issue's
current attempt, when the installed callers are not all pinned to one release, or when an active attempt belongs to an
incompatible protocol. (`resume --reseal` is the one variant, for a rotated key: see below.) Then it writes the unpaused record and removes the variable **only after that is confirmed**. If
anything fails the pause stays in force. Resume removes the pause; it never restores authority to a stopped or stale attempt,
and never changes `FACTORY_DRY_RUN`.

**A stopped attempt is never resurrected.** A late run report, an old artifact or a publish that was in flight carries the old
attempt id and is ignored; the guard rejects publication with `stale-attempt`. `/retry` creates a fresh attempt.

## Rotating the signing key

`$FACTORY rotate-key --repo OWNER/REPO` replaces `FACTORY_SIGNING_KEY`. Every signed record stops verifying, **including the
control record**: its newest record then reads as "retired key", which **keeps the factory paused** until the control workflow
writes the first record of a new chain with the new key (a `resume`). It refuses while issues are in flight.

**Planned rotation** (nothing in flight): `pause`, wait until `doctor` shows no issue in flight, `rotate-key`, `resume`.

**`rotate-key --now` with issues in flight** needs `resume --reseal`. Rotating retires the control record, so the factory stays
paused; every in-flight state is signed with the replaced key, which a plain `resume` refuses (it cannot trust or advance them);
and the router's `key-rotated` block is a write a paused factory does not make. `$FACTORY resume --reseal --repo OWNER/REPO`
is the way out, and it only relaxes the one refusal the rotation causes:

1. It takes a fresh verified status and refuses, writing nothing, on anything `resume` refuses except states signed with the
   replaced key: a bad or unsigned state, a state from a newer release, an active run that belongs to no issue's current
   attempt (the runs of the retired issues are such runs: cancel them and wait, as for any drain), callers that are not one
   release, an attempt of an incompatible protocol.
2. If the control record is retired, the control workflow writes the first record of the new chain (rev 1, no previous record,
   **paused**) under the new key, and the CLI requires it confirmed. Whoever may `pause` (the queue or approve role) can cause
   this write; it only adds a verifiable pause to a factory that is already paused.
3. The ordinary resume follows: a fresh status, the control workflow's `resume` (**approve role only**, decided by GitHub's
   metadata for the run, not by the CLI), its confirmation, and only then the variable's removal. Without the approve role
   the factory stays paused with the new chain in place.

Then the router blocks each issue whose state is signed with the replaced key as `key-rotated` on its next run, and adding
`agent:queued` again starts it over. It is safe to run again after any refusal: once the record is no longer retired no second
chain is written. Nothing else changes: the pause is lifted only by a confirmed unpaused record, `FACTORY_DRY_RUN` is untouched,
and no state is rewritten by the CLI. This path has not been run live (gate R in `docs/validation/control-record.md`).

## Upgrading and draining

`$FACTORY upgrade <sha|tag> --repo OWNER/REPO --plan` resolves the release **once** to a full SHA, shows it, and prints the
plan: compatibility, the caller diff, that the configuration is never rewritten, that setup verification is invalidated
(its binding contains the factory commit), and the ordered steps. Without `--plan` it opens one pull request. It never
merges, never resumes, never changes `FACTORY_DRY_RUN`, and never rewrites `.github/factory.json`. It refuses a step of more
than one caller-interface or state version, a downgrade that cannot read what is stored, and a release that would strand an
issue in flight.

**The bridge.** A release that writes a newer signed state (failures, latest result, protocol) or a new output contract can
only be installed from a **bridge** release: one whose `release.json` declares `fresh-control`, whose guards refuse to write
on a state they cannot read, so an old publisher never runs against new state. A new release cannot protect code that is
already running. An install whose release has no `fresh-control` capability first upgrades to the bridge. A pin whose
`release.json` is missing is read as a pre-manifest release with no capabilities, so a protocol-changing step from it is refused until the bridge is installed.

**The drain procedure** (a protocol-changing upgrade, which is refused while anything is active or the factory is not
paused):

1. `$FACTORY pause --cancel-active`; wait for **confirmed**.
2. Comment `/stop` on each active issue, and wait until `$FACTORY status` shows no active run (a paused attempt is not
   expected to finish by itself).
3. `$FACTORY upgrade <sha|tag>`; review the PR and merge it. **Leave the factory paused.**
4. `$FACTORY doctor --status` while paused: no errors.
5. `$FACTORY set-dry-run`: sets `FACTORY_DRY_RUN=1` and nothing else. It refuses unless the factory is paused (variable and
   verified record), the callers are merged at one release, nothing is running and doctor finds no error. The old live
   setting is never restored automatically.
6. `$FACTORY resume`: it resumes into dry run.
7. `$FACTORY verify-setup --allow-model-usage` (setup verification refuses while paused, which is why this comes after resume).
8. **Activate by hand**, when satisfied: `gh variable set FACTORY_DRY_RUN --body 0 --repo OWNER/REPO`.
9. Comment `/retry` on each stopped issue: stopped and cancelled issues restart only on an explicit retry, as new attempts.

Safety does not rest on this procedure: if a caller PR is merged by hand, the runtime guards (prepare, publish, the router)
still reject a mixed caller set, a release or output contract that does not match the attempt (`pin-mismatch`,
`protocol-mismatch`), and `resume` re-reads the installed callers and the signed state before it removes the pause.

**Rolling back** to the bridge is safe for an issue whose state is still version 1 (an issue going well). A version-2 or
version-3 state comment is left alone by the older router and refused by its publisher's guard, so roll back only after those
issues are stopped or finished. A downgrade is also refused while any state-3 attempt exists.

## Renaming the AI credential

The AI credential's secret is `FACTORY_AI_TOKEN`. Releases before the rename read `CLAUDE_CODE_OAUTH_TOKEN`, and an installation
keeps reading that one until `upgrade` re-renders its callers: the installed stage caller decides, so `doctor`, `verify-setup` and
`init` check the name it passes. A secret's value cannot be copied, so the move is yours:

1. `claude setup-token`, then `gh secret set FACTORY_AI_TOKEN --repo OWNER/REPO` and paste the token.
2. `upgrade <sha>`: it refuses while `FACTORY_AI_TOKEN` is missing, since every stage would fail without a credential after the
   merge. Review and merge its pull request.
3. `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/REPO`. `doctor` says when it is no longer read.

## Abandoned install lock

`init` and `upgrade` serialise writes with a Git ref, `refs/factory/install-lock`, created only when something is to be
written and released when the run ends. A run killed at the wrong moment (Ctrl-C during the write, a lost network) can leave
it. The next run waits a bounded time, then stops and names the owner and the time:

```text
another install is running, or was abandoned: it holds the install lock refs/factory/install-lock (owner ..., since ...)
```

**It is never removed automatically**, and nothing takes it over. If you are sure no `init` or `upgrade` is running (ask your
teammates; check your other terminals), clear it and run `init` again. The run that stopped on the lock changed nothing; whatever the run that left it had finished
stays, and `init` plans from what is there.

```bash
gh api -X DELETE repos/OWNER/REPO/git/refs/factory/install-lock
```

Look first, if you want to: `gh api repos/OWNER/REPO/git/ref/factory/install-lock`, then the commit it points at (its message
is the owner and the time). Whether GitHub accepts this ref and deletion exactly as the code assumes is unproven
(`docs/validation/install-apply.md` gates 1 to 4 and 11 are PENDING). If the lock ref cannot be read at all, the same
command applies.

## The control issue (break-glass)

Pause lives on one issue, authored by `github-actions[bot]`, whose number is in the `FACTORY_CONTROL_ISSUE` variable.
Never find it by label or title. If it is missing, not bot-authored, or has no valid record, **the factory is treated as
paused**; if it cannot be read (an API error, or more than ten pages of 100 comments), every guard fails closed and `pause`
cannot compute the next revision, so the pause stays "variable only". Other consequences:

- A comment on the control issue by anyone else is ignored. Closing the issue changes nothing (it is read with `state=all`).
- After `rotate-key`, a bot record signed with the old key keeps the factory paused until a `resume` writes a new record.

**Recovery when the control record is broken and cannot be repaired.** (Derived from the validation notes; not yet run.)

1. Keep the factory stopped with the variable, which needs no workflow: `gh variable set FACTORY_PAUSED --body 1 --repo OWNER/REPO`.
2. Unset the pointer: `gh variable delete FACTORY_CONTROL_ISSUE --repo OWNER/REPO`. With no pointer there is no record, so
   only the variable pauses. Close the old control issue (`gh issue close N --repo OWNER/REPO`): `init` offers an open
   factory issue titled "Factory control record" back only when it holds exactly one unpaused first record, and refuses
   while a broken one is open.
3. Run `$FACTORY init --yes --repo OWNER/REPO`: it dispatches the control workflow's `init`, requires a new unpaused revision-1
   record, checks the new issue was authored by the bot, and only then sets `FACTORY_CONTROL_ISSUE`. If it cannot set it,
   set the printed issue number by hand.
4. `$FACTORY status` to confirm, then `$FACTORY resume` (it removes `FACTORY_PAUSED` only after a confirmed unpaused record).

`gh variable set FACTORY_PAUSED --body 1` always works to stop new jobs, whatever state the record is in; any value other than
`0`, empty or unset pauses.

## Publishing a release (maintainers)

The one-line installer and `init` need a **published release** of the factory repository; nothing in this checkout has
published one, and this checkout does not tag or publish anything.

- **Build.** `npm run package-release` builds `agent-factory.tar.gz` and `agent-factory.tar.gz.sha256` from one commit
  (only an allowlist ships; the archive is the commit's content, not the working tree's). Attach exactly those two files, under
  those names, to a GitHub release for a tag that points at that commit.
- **Check.** `npm run check-published -- OWNER/NAME` reads GitHub's API (changes nothing) and fails unless the latest release
  is not a draft and has both assets, fully uploaded, downloading from where `install.sh` looks. **Publish before merging
  `install.sh` changes to `main`**, or the README's one-liner stops working.
- **The release label** in `release.json` (`version`, currently `1.0.0-state3.1`) is a placeholder. It is not derived from a
  tag; the maintainer confirms it at publication.
- **Tag naming is undefined.** The repository has no tag convention. The one thing that reads it is `doctor`: it treats a tag
  named like the pinned release's manifest `version`, **with or without a leading `v`** (so `1.0.0-state3.1` or
  `v1.0.0-state3.1`), as that release's tag, and errors if that tag now points at a different commit. A release process that
  tags differently is not checked at all. The maintainer must fix a convention and state it in `CHANGELOG.md`; until then this
  check is an assumption, not a guarantee (`docs/validation/upgrade-compatibility.md` gate 7).
- **Before publishing**, the gates the validation notes name must pass on a designated disposable repository, with the
  evidence recorded: at least `docs/validation/setup-verification.md` gates 1 to 8 (the `setup-verification` capability must
  not ship before then), `docs/validation/release-archive.md` gate 1, and the open decision in
  `docs/validation/environment-v2.md` gate 24. The whole list is in
  [the PENDING index](validation/adoption-release.md#pending-gate-index); the rehearsal plan is in the same file.
- Callers pin the full commit SHA; a fork keeps its own repository through `--factory OWNER/NAME`. Pins of a tag you later
  move change nothing already installed.

## Running the factory on `agent-factory` itself (maintainers)

This repository runs its own factory. The reasoning is in the design document's
["The factory develops itself"](design.md#adoption-by-others) entry; these are the operating rules.

- **Moving the pin.** The callers pin one commit of `main`, and only `upgrade <sha>` moves it. A merged factory PR changes
  nothing in the running factory until you do. `$FACTORY init` adds a plan step to run `upgrade <sha>` whenever the callers
  pin a different commit from the release being installed, so on this repo expect it after every merge: that is normal, not
  a fault. `$FACTORY doctor` suggests `upgrade <sha>` only for missing callers (or a missing control or setup-verification
  file) and for callers that pin different commits from each other. It does not flag a pin that is merely older than `main`.
- **What to queue.** Queue only issues you wrote, and lock each one (`gh issue lock N`) before adding the queue label. The
  planner reads the whole issue thread, and anyone can comment on a public repo. Something someone else reports is triaged
  by hand; if it is worth fixing, restate it in a new issue.
- **Adding a workflow file.** Add it to the actionlint invocation in `.github/workflows/ci.yml`. CI lints an explicit list,
  and the workflows test fails if a file in the workflows directory is missing from it. The four `factory-*.yml` callers
  are already listed.
