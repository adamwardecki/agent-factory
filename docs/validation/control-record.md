# Validation: the signed control record

Task 1.1b of the control plan (`docs/superpowers/plans/2026-12-01-factory-adoption-1-control.md`) implements [the signed control record](../superpowers/specs/2026-12-02-signed-control-record-design.md): pause and resume as hash-chained, signed comments on a control issue, written only by the factory control workflow and read fresh by every guard. It exists because a workflow's own token cannot read the `FACTORY_PAUSED` variable (`docs/validation/control-reader.md`, gate FAILED).

## Gate status: PENDING (nothing here has been run live)

Unit tests cover the format, the reader and the control workflow's decisions against an in-memory GitHub (`tests/control-record.test.ts`, `tests/control-main.test.ts`, `tests/control-record-probe.test.ts`, `tests/workflows.test.ts`). They cannot show how the real platform behaves. **No live gate below has been run.** Each row stays PENDING until an operator runs it on the designated sandbox repository and fills in the evidence. A PENDING gate is not a pass: do not ship the guards of Task 1.2, or the CLI of Task 1.3, on an assumption listed here.

| # | Gate | Status |
| --- | --- | --- |
| 1 | `GITHUB_TOKEN` with `issues: write` creates the control issue and its comments; the variable is set only by the CLI | PENDING |
| 2 | Whether the Actions token can comment on a locked issue, and lock one | PENDING |
| 3 | A running job observes a pause record within one workflow run | PASSED (2026-12-03, `adamwardecki/factory-rehearsal` at factory `10f2d5d`, unreleased: run 47190903008, paused mid-agent by record rev 4, refused its first write 28 seconds after the pause run concluded, with the job's `paused` input and `FACTORY_PAUSED` both empty) |
| 4 | GraphQL `comments(last:100, before:)` paging on a real issue with more than 100 comments | PENDING |
| 5 | Comment-listing rate use per guard | PENDING |
| A | Authority metadata in a dispatched reusable workflow is what `router/control-main.ts` assumes | PENDING |
| B | The collaborator permission lookup works at `contents: read, issues: write` (the pause fallback) | PENDING |
| C | GraphQL returns the bot's author as `github-actions` / `Bot` under the Actions token | PENDING |
| D | A refused or failed request concludes the run `failure`, and a rerun is refused | PENDING |
| E | Two quick dispatches are serialised and their revisions strictly increase | PENDING |
| F | Task 1.2: a pause and a `/stop` between two writes of a real stage run stop the second write (sandbox trial, below) | PENDING |
| G | Task 1.2: the router reads its own state comment back right after writing it (the expected-state compare depends on it) | PENDING |
| H | Task 1.2: the request cost of one guard (control, comments, editors, three contents reads) times the writes of a stage fits the token's limits | PENDING |
| I | Task 1.2: `job.workflow_sha` as a step input of a reusable workflow equals the commit its caller pins, so a fresh install passes the pin check | PENDING |
| J | Task 1.2: while paused, a router run woken by a real `/stop` comment persists the blocked state and cancels; a `/approve` writes nothing | PENDING |
| K | Task 1.3: the report artifact uploads from the reusable workflow, lists on the caller's run, and the zip the CLI downloads holds exactly `control-report.json` | PENDING |
| L | Task 1.3: the run object has the fields `fetchControlReport` checks, with these values (`display_title` = the caller's `run-name`, `path`, `event`, `head_branch`, `head_sha` = the report's `sourceSha`, `run_attempt`, `actor`, `triggering_actor`, `head_repository.full_name`) | PENDING |
| M | Task 1.3: `actions: read` is enough for the status report's run listing, and `contents: read` for the PR branch heads, at the caller's permissions | PENDING |
| N | Task 1.3: dispatch to run-visible latency under `queue: max`, against the CLI's bounds (2 minutes to appear, 15 to finish) | PENDING |
| O | Task 1.3: `pause --cancel-active` cancels real queued and in-progress stage runs, and reports a cancellation failure apart from the pause | PENDING |
| Q | Task 1.3 follow-up: a publish stopped by a pause leaves a failed `Publish stopped before it finished` step in the jobs API (the router reads it as `stopped`), no report is sent, and after resume the sweep restarts the stage without spending an attempt | PASSED (2026-12-03, `adamwardecki/factory-rehearsal` at factory `10f2d5d`, unreleased: run 47190903008 failed that step, no router run was dispatched by it, the router recorded `publish-stopped`, and the first sweep after `RETRY_AFTER_MS` (run 47202467440 onward) took issue #8 to `ready` with 0 failed runs) |
| R | Task 1.4: the jobs API lists exactly the named top-level steps `router/failure.ts` reads (a composite action is one step, under the name the workflow gives it), in the jobs `prepare`, `agent`, `publish` (stage) and `prepare`, `verify` (verify) | PENDING |
| S | Task 1.4: a job that runs out of time concludes `cancelled` (so a timeout blocks with the run link instead of being retried), and a run cancelled by `pause --cancel-active` does too | PENDING |
| T | Task 1.4: a prepare that exits 0 with `refused=true` exposes it as the composite output, the `Prepare refused to start` step fails the job, `agent` and `publish` are skipped, no report is sent, and the sweep after the resume classifies the run `prepare-refused` without spending an attempt | PENDING |
| U | Task 1.4: an agent output that breaks its contract exits the publish step 0 with `contract-failed=true`, the `Output failed its contract` step fails the job, no report is sent, and the sweep classifies the run `output-contract` (one attempt spent, never a fix round) | PENDING |
| V | Task 1.4: the run object carries `id`, `run_attempt` and `head_sha` as `runSnapshot` reads them; a rerun of a stage run keeps the run URL (so it changes no counters) and reports `run_attempt` 2 | PENDING |
| W | Task 1.4: a runner that cannot start a job fails the `Set up job` step (the only infrastructure signal besides the usage limit and a moved PR head); every other unexplained failure of a step blocks as `unclassified` | PENDING |
| X | Task 1.4: against the real bridge release, a version-2 state comment is left alone by the bridge router, refused by its publisher's guard (`stale-attempt`), and `upgrade` refuses a pin without `fresh-control` | PENDING |
| Y | Task 1.5: the authorized-sandbox stop-between-writes trial (gate F's procedure, run on the release that renders the new status text), plus the status checks below | PENDING |
| R | `rotate-key --now` with an issue in flight, then `resume --reseal` (sandbox): the status says the record is retired; the control workflow writes rev 1 / no prev / paused under the new key and the CLI confirms it; the ordinary resume writes the unpaused record only for an approve-role actor (a queue-only actor leaves the new paused chain in place and the variable set); the next router run blocks the in-flight issue `key-rotated`; a second `resume --reseal` writes no second chain | PENDING |
| P | Task 1.3: a legacy install upgraded through `upgrade` gets the control caller at the same pin, and a release that guards writes refuses to write on a legacy install without it | PENDING |

Evidence to record per gate (no secrets, no tokens, no signing key, no comment bodies): sandbox repository, factory commit SHA, run URLs, timestamps, expected and observed outcome, manual interventions.

| Item | Value |
| --- | --- |
| Designated sandbox repository | `adamwardecki/agent-factory-sandbox` (private), as for the earlier probe; confirm it is still the designated one |
| Factory commit under test | PENDING: the full SHA of the commit that contains this task, pushed to a repository the sandbox's job token can check out |
| Run date and operator | PENDING |

## What was built

| File | Purpose |
| --- | --- |
| `router/control-record.ts` | The record (`{version, rev, prev, paused, actor, at}`), its exact rendering and strict parsing, `recordHash`, the chain/rotation analysis, and `readControl(gh, key, variable)` over GraphQL, newest page first, bounded at `CONTROL_MAX_PAGES` (10 pages of 100). |
| `router/control.ts` | `isPausedNow(state, captured)`. The older `readPause` and `readPauseValue` read the variable with the CLI's credential only. |
| `router/control-main.ts` | The control workflow's entry: authorisation from run metadata, then `init`, `pause`, `resume` or `status`. |
| `.github/workflows/control.yml` | The reusable control workflow: `permissions: { contents: read, actions: read, issues: write }` (Task 1.3 added `actions: read` for the run listing), factory checkout only, one secret, `queue: max` concurrency. |
| `templates/factory-control.yml` | The caller: `workflow_dispatch` only, `mode` choice, `nonce` in the run name, the issue number from `vars.FACTORY_CONTROL_ISSUE`. |
| `scripts/probe-control-record.ts`, `tests/fixtures/control-record-probe.yml` | A read-only probe workflow for gates 3 to 5 and C. |

The run summary's first line is the contract the CLI (Task 1.3) will read from a run that concluded `success`:

```
factory-control: mode=<init|pause|resume|status> result=<written|unchanged> issue=<n|none> rev=<n|none> comment=<id|none> paused=<true|false>[ retired=true]
```

Records follow, one per line: `record: rev=<n> comment=<id> paused=<bool>`, so a record deleted to roll the control back is visible. `rev=none` with `paused=true` means the control is paused for a structural reason and no record was written. A refused or failed request exits non-zero, so the run concludes `failure`.

## Interpretation choices (read these before reviewing)

- **Chain rule.** A record is chain-valid if it is rev 1 with `prev: null`, or its `prev` is the hash of an older chain-valid record with the previous rev. The effective record is the chain-valid one with the highest rev; two with the same rev (a retried write) resolve to `paused: true`. This is the spec's "nearest older valid record" rule restated so that a retried write, which leaves two records with the same `prev`, does not invalidate the second. A replayed old body can never reach the highest rev, so it cannot change the state.
- **Key rotation.** After the key is rotated every old record is `retired-key`. The first record written with the new key restarts the chain at rev 1 (`prev: null`) and supersedes the retired ones, so `resume` is the recovery path. A retired-key record newer than every chain-valid one keeps the factory paused. The status head line says `retired=true` in that case (the workflow verified it); `resume --reseal` (CLI) uses it to decide whether to write the new chain's first record with `pause` before the ordinary resume, and accepts retired-key issue states for that one resume. No control workflow mode or caller change was needed.
- **`readControl` takes the variable's value** as a third argument (`vars.FACTORY_CONTROL_ISSUE` as the caller captured it). Unset or empty means "no control record": not paused by the record. A set value that is not a positive whole number, an issue that is missing or not authored by the factory, or an issue with no chain-valid record, is a structural failure and is paused. API, GraphQL, malformed-page, cursor and page-bound failures throw.
- **Actor rules.** The run must be a `workflow_dispatch` on `refs/heads/<default branch>` with `run_attempt` 1. `actor` and `triggering_actor` must be equal (case-insensitively) and both must hold the role. Roles come from `version` and `roles` of `.github/factory.json` on the default branch only; any other field is not read, so an unrelated config error cannot block a pause. If the roles cannot be loaded (the file is missing or invalid, or the contents API fails), only `pause` is possible, and only for `admin` and `maintain` permission holders.
- **Unreadable control and `pause`.** Authorisation runs before any read of the record, so a broken or oversized control issue never decides who may pause. But a `pause` cannot append a chain-linked record it cannot read, so with an API error, a malformed page or an exceeded page bound it fails the run (no record, `could not read` in the summary) rather than guess a `rev`. Guards fail closed on the same errors, so the factory is already stopped; the CLI keeps `FACTORY_PAUSED` set and reports the pause as variable-only.
- **No locking.** `init` does not lock the control issue. Gate 2 decides whether it may.
- **`init` and a rotated key.** `init` with the variable set and no record that counts with the current key (a rotation) refuses and writes nothing; `resume` is the recovery path, and a rev-1 record then starts the new chain.
- **`status` mode** reads and prints the summary; since Task 1.3 it also verifies every in-flight issue's signed state and uploads the report artifact (see "Task 1.3" below).

## Known limits (stated, not defended)

- **Page bound.** Anyone who can comment on an unlocked control issue can push the chain past ten pages. That makes every guard throw, which stops the factory (fail closed). It is a denial of service, not a way to unpause. Locking (gate 2) or a higher bound are the mitigations; neither is assumed.
- **Rollback** (revised after review). Deleting a factory comment from the control issue breaks the control (paused): the reader counts the issue's `comment_deleted` timeline events whose `deletedCommentAuthor` is the factory's identity or unnamed, and every event past the first hundred. An edited or deleted record in the middle cuts the chain, and a signed record that does not link breaks the control too. So a rollback becomes a pause, never an unpause. **Gate PASSED** (2026-12-03, `adamwardecki/agent-factory-sandbox`, factory `4e1c57b55fcd6f971ff7757356876c0aa46ee275`, control caller added by hand and removed afterwards): `init` wrote rev 1 on issue #26 (run 47111528170); `pause` wrote rev 2, paused (run 47111622162), and `status` read rev 2, paused (run 47111691380). With `FACTORY_PAUSED` unset, the rev 2 comment was deleted with the operator's credential. GitHub's timeline then held one `CommentDeletedEvent` with `deletedCommentAuthor { login: "github-actions", __typename: "Bot" }`, which the reader maps to the factory's identity. `status` read the control as broken and paused (`rev=none paused=true`, run 47111841454), and `resume` was refused with "1 comment(s) by the factory were deleted from the control issue #26, which could have rolled its record back" (run 47111922816). Before the fix the same thread would have read as rev 1, not paused. The issue was closed and the variable removed afterwards.
- **Named logins.** A login named in `factory.json` is authorised without a permission lookup (`createAuthority.check`), so a removed collaborator who is still named stays authorised until the config is edited.
- **Writers.** Holders of `write` can push a branch whose workflow reads `secrets.FACTORY_SIGNING_KEY`. The record protects against everyone below `write` and against tampering, not against a malicious writer.

## Setup (once, for every gate)

1. On the factory repository, push the commit under test. Note its full SHA as `<factory-sha>`.
2. Render the callers and copy the control caller to the sandbox's default branch (since Task 1.3 `init` and `upgrade` install it with the others, so on an installed sandbox this is already done; the render step is for a hand-built sandbox):
   ```
   node --no-warnings scripts/render-callers.ts <factory owner>/agent-factory <factory-sha> '*/30 * * * *' /tmp/callers
   ```
   Add `/tmp/callers/factory-control.yml` as `.github/workflows/factory-control.yml` on the sandbox's default branch.
3. The sandbox needs the secret `FACTORY_SIGNING_KEY` (at least 32 characters) and `.github/factory.json` on the default branch whose roles name the operator's login in `queue` and `approve`. A minimal valid file is `{"version":1,"roles":{"queue":["<operator>"]},"commands":{"test":"true"}}`.
4. Record `<sandbox>` as `adamwardecki/agent-factory-sandbox` unless another repository was designated.

## Gate 1: the Actions token creates the issue and comments

1. `gh workflow run factory-control.yml -R <sandbox> -f mode=init -f nonce=g1`, then `gh run watch -R <sandbox>`.
2. Expected: the run succeeds and the summary's first line is `factory-control: mode=init result=written issue=<N> rev=1 comment=1 paused=false`, followed by `next: set the repository variable FACTORY_CONTROL_ISSUE to <N>`.
3. `gh api repos/<sandbox>/issues/<N> --jq .user.login` prints `github-actions[bot]`, and `gh api repos/<sandbox>/issues/<N>/comments --jq '.[].user.login'` prints it for the record.
4. Set the variable with the operator's own credential, as the CLI will: `gh variable set FACTORY_CONTROL_ISSUE --body <N> -R <sandbox>`.
5. Dispatch `-f mode=status -f nonce=g1s`: expected `result=unchanged issue=<N> rev=1 ... paused=false`.
6. Failure signs: HTTP 403 creating the issue or the comment (the token lacks `issues: write` here, for example because the repository's default workflow permissions are restrictive and the caller's `permissions` block is not honoured); an issue not authored by `github-actions[bot]`.
7. Confirm the workflow never writes the variable: the run's log contains no variable call and `grep -n "actions/variables" router/control-main.ts router/control-record.ts` finds nothing.

## Gate 2: locked issues

Do this on the issue from gate 1, then undo it.

1. As an administrator, lock it: `gh issue lock <N> -R <sandbox>`.
2. Dispatch `-f mode=pause -f nonce=g2a`. Record whether the run succeeded (the Actions token can comment on a locked issue) or failed with 403/422 (it cannot).
3. Also record whether the Actions token can lock an issue at all: in a throwaway workflow step with `permissions: { issues: write }`, run `gh api -X PUT repos/$GITHUB_REPOSITORY/issues/<N>/lock -f lock_reason=resolved` with `GH_TOKEN: ${{ github.token }}`. Record the status.
4. Unlock (`gh issue unlock <N> -R <sandbox>`) and dispatch `-f mode=resume -f nonce=g2b` to leave the record unpaused.
5. Decision: if the token cannot comment on a locked issue, the control issue must stay unlocked (init already does not lock it). If it can, locking becomes an optional hardening against the page-bound denial of service; it is still not required for correctness.

## Gate 3: a running job observes a pause within one workflow run

This uses the probe, because the guards (Task 1.2) do not exist yet.

1. Copy `tests/fixtures/control-record-probe.yml` to `.github/workflows/control-record-probe.yml` on the sandbox's default branch; replace `OWNER/agent-factory` and the commit SHA.
2. Make sure the control is unpaused (`mode=resume` if needed) and `FACTORY_PAUSED` is unset.
3. `gh workflow run control-record-probe.yml -R <sandbox> -f reads=12 -f interval_seconds=15`.
4. After `read2` appears in the log (`gh run watch`), dispatch `gh workflow run factory-control.yml -R <sandbox> -f mode=pause -f nonce=g3`. Note the time the pause run concluded.
5. Expected: the probe's reads switch from `paused_now false, rev N` to `paused_now true, rev N+1` at a read that starts after the pause run concluded, while the captured `CONTEXT_PAUSED` stays what it was at job start. The gap between the pause record and the first read that sees it is the latency. The spec's expectation is that a job sees the record within one workflow run (tens of seconds); record the observed number.
6. Dispatch `-f mode=resume -f nonce=g3r` afterwards and remove the probe workflow when all gates are done.

## Gate 4: GraphQL paging beyond 100 comments

1. Create a scratch control issue (a second `init` with the variable temporarily unset, or use the gate 1 issue) and post 130 comments as the operator: `for i in $(seq 1 130); do gh issue comment <N> -R <sandbox> -b "noise $i"; done`.
2. Run the probe with `reads=1`. Expected: `graphql_requests 2` (two pages), the correct `rev` and `flags none`; the record written before the noise is found.
3. Optional: continue to more than 1000 comments and run again. Expected: the read fails with the page-bound message and the probe run fails, not "unpaused". Do not do this against a thread you need afterwards.
4. Confirm the order assumption on the real API: newest page first, nodes in a page oldest to newest. If the probe reports `rev none` or `flags broken` with a healthy chain, the page order or `startCursor` semantics differ from the fake and `router/control-record.ts` must change before shipping.

## Gate 5: rate use per guard

1. Run the probe with `reads=12 interval_seconds=5` on a short thread (gate 1) and on the long thread (gate 4).
2. Record `graphql_requests` per read and the `graphql_used_delta` line (GraphQL points used by the token over the whole probe).
3. Every guard reads the full thread, up to ten pages, because the chain is verified back to rev 1: a thread of N comments costs ceil(N/100) GraphQL requests per guard. Expected: one request per read on a short thread. A guard before each mutation is one read, so multiply by the largest number of mutations in a stage. Compare with the token's GraphQL allowance (shared with `commentEditors`) and record whether it is comfortable.

## Gate A: authority metadata

1. `gh workflow run` the caller from the default branch as the operator and confirm the pause run succeeds: `github.event_name` is `workflow_dispatch`, `github.ref` equals `refs/heads/<default>`, `github.run_attempt` is `1`, and `github.actor` equals `github.triggering_actor`, as seen by the reusable workflow.
2. From a non-default branch that has the caller file: `gh workflow run factory-control.yml -R <sandbox> --ref <branch> -f mode=pause`. Expected: the run fails with "not the default branch" and no new record.
3. As a collaborator who is not named in `factory.json` (and holds no level there): dispatch `pause`. Expected: failure, "does not hold the queue or approve role", no new record.
4. As a `queue`-only login: `resume` fails, `pause` succeeds.

## Gate B: the permission lookup at `contents: read, issues: write`

1. Temporarily break `.github/factory.json` on the sandbox's default branch (for example `{"version": 2}`).
2. As an administrator, dispatch `mode=pause`. Expected: success; the run used `GET /repos/<sandbox>/collaborators/<login>/permission` with the Actions token. As a `write`-only collaborator, expected: failure.
3. Dispatch `mode=resume`. Expected: failure ("the roles could not be loaded").
4. Restore `factory.json`. If the permission lookup returns 403 for the Actions token, the fallback does not work and `pause` while the config is broken is refused for everyone: record that, and the CLI's variable-first step is then the only pause path.

## Gate C: the bot author shape

The probe in gate 3 already depends on it: a healthy chain read as `flags none` with a `rev` and `comment` proves GraphQL returned the author `github-actions` with type `Bot` and the reader normalised it. If the probe reports `broken(... no valid control record)` with comments present, record the actual author shape (`gh api graphql` on the issue's comments) and fix the normalisation.

## Gate D: failure conclusion and reruns

1. Dispatch as the unauthorised collaborator from gate A. Expected: the run `conclusion` is `failure`, not `success` and not `skipped`.
2. Re-run a finished `pause` run (`gh run rerun <id> -R <sandbox>`). Expected: attempt 2 fails with "run attempt \"2\" is not 1", and no record is written.

## Gate E: serialisation

1. Dispatch `mode=pause` and, within a second or two, `mode=resume` as an approver.
2. Expected: the runs queue under `factory-control-<repo>` (the second shows as pending, not cancelled), both conclude, the pause is `rev N+1` and the resume `rev N+2`, in that order. Record the order and revisions from the summaries.

## Break-glass: an unreadable control

If the control record is unreadable, or the thread exceeds the page bound, `pause` cannot compute `rev` and `prev` and fails (see "Unreadable control and `pause`" above). Guards fail closed on the same errors, so the factory is already stopped; the CLI keeps `FACTORY_PAUSED` set and reports the pause as variable-only. Once gate 2 passes (and only if the Actions token can still comment on a locked issue), `init` should lock the control issue to remove the comment-flood route to this state; until then it stays unlocked. Operator recovery is to repair or recreate the control issue: unset `FACTORY_CONTROL_ISSUE`, run `init` (a fresh issue and a rev-1 record), set the variable to the new number, and only then remove `FACTORY_PAUSED`.

## Acceptance (from the spec)

| # | Criterion | Unit tests | Live |
| --- | --- | --- | --- |
| 1 | A pause record between two mutations stops the second; an unreadable control stops it too | Task 1.2 | gate 3 |
| 2 | Forged, unsigned, wrong-issue, non-bot and replayed-old-body comments never change state; missing, closed or foreign issues and a retired-key bot record yield paused | `tests/control-record.test.ts` | gate C |
| 3 | A non-role actor writes nothing; revisions strictly increase under concurrent dispatches | `tests/control-main.test.ts`, `tests/workflows.test.ts` | gates A, E |
| 4 | A failed, cancelled or rerun resume leaves the variable set and writes nothing | workflow side: `tests/control-main.test.ts`; variable side: Task 1.3 | gate D |
| 5 | A live trial shows a running job observing a pause record within one workflow run | n/a | gate 3 |

## Task 1.2: guards at every mutation (what the unit tests cannot show)

`router/mutations.ts` puts a guard immediately before every REST mutation, every GraphQL mutation (classified by operation: only a document that is a `query` and holds no `mutation` or `subscription` is a read) and the git push of the publish job (after its `ls-remote`). The guard re-reads the signed control record (`readControl` bound to the captured `FACTORY_CONTROL_ISSUE`) and the captured `FACTORY_PAUSED` value, the issue's signed state, any authorized `/stop` that is newer than the stage and not yet reconciled (issue thread and PR thread, with the edit history read for each candidate), and all installed caller pins on the default branch against `job.workflow_sha`. It never retries. A guard that cannot read what it needs refuses. A request already sent finishes; nothing is rolled back.

Interpretation choices to review:

- **Publisher.** Authority lost (paused, stale attempt, newer attempt, pending `/stop`) makes `publish` return `stopped`: the job's publish step still succeeds and sets the action output `stopped=true`. The stage workflow then runs a step named `Publish stopped before it finished` (`STOPPED_STEP`) that fails, and no report is sent for that run. The router reads the failed step from the jobs API (`router/report.ts`, like the credential and usage-limit steps) as the conclusion `stopped`; `decide.ts` treats it like a usage limit: the run is recorded, `failedAt` is set, **no attempt is spent**, and the sweep starts the stage again an hour later (`RETRY_AFTER_MS`), so after a resume the stage runs again with the count it had. A guard that could not tell (control or state unreadable, a caller pin that is not this release, an unreadable caller) throws, so the publish step fails with `::error::`; that is a failed attempt. Either way the write it guarded was not sent. `cancelled` cannot be a reported result (`report_result` accepts only `success` and `failure`), which is why the signal is a job step and not a report. The early-report race is avoided by sending no report for a stopped publish.
- **Roles for `/stop`.** The publisher loads `version` and `roles` of `factory.json` once, when it starts (`loadControlRoles`, the same loader the control workflow uses); permission levels are looked up once per login per run (the authority is cached for the run's guards; a demotion mid-run is seen by the next run). If the roles cannot be loaded nothing is published, because a `/stop` could not be recognised.
- **Router while paused.** The startup return is gone. Paused (the record, a retired key, a broken control issue or the captured value) or with an unreadable control, the router still reads, and processes an authorized `/stop` from its event or from a comment no event delivered (`IssueSnapshot.lastStop`, whatever command followed it). It writes only the blocked state with its label, and the cancellation. The "Factory stopped" comment is work and is not written while paused. It never dispatches, approves, retries, queues or reacts to a run report. An unreadable control also fails the run so that someone looks.
- **Stop context cannot do work.** The stop guard never reads the control and skips the pin check (a stop only invalidates; an upgrade in flight must not prevent one). Its client allows only an issue comment, an issue label and a run cancellation: anything else is `stop-only`. It still verifies that the issue's signed state is the one the router loaded, and that an authorized stop is pending (or, after its own save, that the saved blocked-by-stop state is current).
- **Cancellation** goes through the raw client, not behind the pause, but is skipped when an earlier action for the same issue was blocked: a stop that was withdrawn must not cancel a run.
- **Expected state.** The router compares the freshly read signed state with the one it loaded for every write, and advances it after each of its own successful saves, so the label writes and the dispatch that follow a save are allowed. Another run or a person changing the issue in between makes the rest of that issue's actions `state-changed`. This relies on GitHub listing a comment right after it was written (gate G).
- **Installed pins.** Every `uses: <owner>/<repo>/.github/workflows/<file>@<ref>` line of `factory-router.yml`, `factory-stage.yml` (two) and `factory-control.yml` on the default branch must equal the commit of the running reusable workflow. Since Task 1.3 the control caller is required like the others: a missing required caller (a legacy install), a caller with no pin or a moving ref blocks, and `doctor` names `upgrade`. Preparation refuses early on the same checks (and on a pause) when its caller passes the commit; the verify workflow does not, because it writes nothing the guards protect.
- **Prepare refusal costs an attempt.** A refused prepare fails the job, so no report goes out; after resume the sweep sees a failed run and spends an attempt on it, as it does for any failed run. Acceptable for the bridge, flagged for Task 1.4.
- **Callers.** Router and stage callers pass `vars.FACTORY_CONTROL_ISSUE` as the new optional input `control_issue`; interface, state and output versions stay 1. The key reaches the same steps as before (router, prepare, publish); the agent job gets none of the new values.

### Gate F: stop and pause between two writes of a real stage run

Needs the sandbox from the setup above, with the callers rendered from this commit (`control_issue` passed), dry-run off and a plan that takes long enough to act in (a build stage is best).

1. Queue an issue and let it reach `building`. While the agent job runs, comment `/stop` as a role holder. When the publish job starts, expected: its log says `Not writing (...)` with reason `stop-requested` or `stale-attempt`, no PR is opened, and the issue is blocked by the router's own run.
2. Repeat, dispatching `mode=pause` on the control workflow instead while the agent runs. Expected: the publish job logs reason `paused` before its first write; the router run woken by the report processes nothing; a `/stop` comment is still reconciled while paused (gate J).
3. To catch a pause between two writes, dispatch `mode=pause` as soon as the plan stage's brief comment appears (its label write follows within seconds). Record whether the label was refused, and any write that landed after the pause run concluded, with the time difference. A request already in flight finishing is expected and is not a failure.
4. Record repository, factory commit, run URLs, timestamps, expected and observed outcomes.

### Gate G: read-after-write

Comment-list immediately after the router's own state comment write, a hundred times in a loop on the sandbox: the newest signed state must be the one just written every time. Any miss would make a router write block itself with `state-changed` (a safe failure, but one that stops work).

### Gate H: request cost

Run one full plan, build, verify, review stage cycle and count API requests per guard from the run logs (`GITHUB_TOKEN` rate limit headers): control thread (one GraphQL request per page of 100 comments), issue thread, PR thread, editors (one GraphQL request only when a `/stop` is present), three contents reads. Multiply by the writes of the largest stage (the build publish: push, PR, plus the comment idempotency reads that are not guarded). Record whether the secondary rate limit is comfortable.

### Gate I: the running commit

In a freshly installed sandbox, run any stage and confirm the prepare and publish logs show no `pin-mismatch`: `job.workflow_sha` in a step `with:` input is the called workflow's commit and equals the caller's pin. Then merge an upgrade PR (callers move to another commit) while a stage runs and confirm the publish job fails with `pin-mismatch` and writes nothing.

### Gate J: stop while paused

Pause with `mode=pause`, then comment `/stop` on an active issue, then `/approve` on another waiting issue. Expected: the router run for the stop writes the blocked state and label and cancels the stage run; the `/approve` run writes nothing and dispatches nothing. Resume afterwards and confirm the issue stays blocked and the stopped attempt is not republished.

## Task 1.3: trusted status and safe CLI pause/resume (what the unit tests cannot show)

`cli/control.ts` is the CLI's side. The CLI never holds the signing key and never reads unsigned issue JSON. It dispatches the control workflow, finds the one run whose `display_title` is `factory-control <mode> <nonce>` (the nonce is 128 random bits, fresh per request), and believes its outcome only after both checks below. `router/control-report.ts` is the report; `router/control-main.ts` writes it and the workflow uploads it as the artifact `factory-control-report` (one file, `control-report.json`, only after a successful request).

**What `fetchControlReport` checks on the run** (from the run API with the CLI's own credential): exactly one run with the title; `path` is `.github/workflows/factory-control.yml`; `event` is `workflow_dispatch`; `head_branch` is the default branch and `head_repository` is this repo; `run_attempt` is 1; `actor` and `triggering_actor` both equal the CLI's login (`GET /user`); created no earlier than the dispatch (five minutes of clock slack); `status: completed` and `conclusion: success`; finished no more than five minutes ago (the freshness a resume requires). **On the artifact**: exactly one artifact, named `factory-control-report`, not expired, whose `workflow_run.id` is the run's, at most 1 MiB. **On the report, strictly parsed** (unknown fields refused): its nonce, repo, run id, run attempt and mode are this request's; its `sourceSha` is the run's `head_sha`; and its `factorySha` equals the commit the control caller pins on the commit the run ran from. A forged, replayed, rerun or foreign artifact fails one of these; none of them is believed because of what the report says about itself.

**Pause** sets `FACTORY_PAUSED` first, then runs `--cancel-active` if asked (before the wait: the control run can queue for minutes), and only then dispatches `pause`; any error from the wait, a 5xx included, becomes "variable only" with the error named. Confirmed means the report's `rev` is a number, `paused` is true and the result is `written` or `unchanged`. `rev=none` (a structural pause that wrote nothing), a failed or cancelled run, a rerun, a forged artifact and a missing `FACTORY_CONTROL_ISSUE` all print "variable only" and exit 1; the variable stays set. `--cancel-active` lists queued and in-progress runs of `factory-stage.yml` (dispatch-triggered, this repo, title parses as a stage run) and cancels only those; failures are printed as `cancel failed:` lines and exit 1, apart from the pause line.

**Resume** takes a fresh `status` report, refuses (and dispatches nothing) when an in-flight issue's signature is `bad`, `unsigned` or `retired-key`, when a state is from a newer release, when an active stage run is not the current attempt of any issue in flight, or when the installed callers are not all pinned to the commit the control workflow ran from. Then it dispatches `resume`, requires a confirmed unpaused record, and only then deletes the variable. Afterwards it compares the newest control comment (read with the CLI's own credential) with what the workflow confirmed: its id, and the rev and paused flag its body claims, which the CLI cannot verify and shows only as a hint that the record moved. That check never throws: a failed re-read is a note, and cannot hide a resume that succeeded. The variable is deleted only if the status report and the resume report are each no older than five minutes at that moment; a completion time more than a minute in the future is refused. With no `FACTORY_CONTROL_ISSUE` there is no record: the variable is removed and that is said.

**Interpretation choices to review**

- **Report in an artifact, not the job summary** (a summary has no REST endpoint). The head line of the summary is still the contract; `parseHead` reads it for the report's facts.
- **The report's `paused` is the record's only.** The CLI reads the variable itself and shows both.
- **`inspectControl` takes the run's context** as a fourth argument (factory SHA, source SHA, run id and attempt, the facts of the request); the plan's three-argument form cannot know them. `fetchControlReport` takes the mode and an injectable `ControlEnv` for the clock and polling, and returns the run alongside the report.
- **"Active runs that are incompatible"** is defined as an active stage run that is not the current attempt of an in-flight issue. A run of the current attempt is compatible: its publish is legitimate once the guards read the unpaused record.
- **Control init** (`init` after the callers are merged, or `controlInit`) dispatches `init`, requires a new unpaused rev-1 record, reads the issue with the CLI's credential to confirm it is authored by `github-actions[bot]` and is not a PR, and only then sets `FACTORY_CONTROL_ISSUE`. A failure becomes a `next:` step; it never fails an install.
- **`init` never adds a caller at a pin the installed ones do not have.** On a legacy install it says to run `upgrade` instead, which moves all three together; `upgrade` also proceeds when the callers already pin the target but the control caller is missing.
- **Resume without a record.** With `FACTORY_CONTROL_ISSUE` unset and the control caller installed, `resume` still takes a verified status and applies the same refusals, then removes the variable (there is no record to write). With neither, it removes the variable alone: a release that guards writes blocks every write on such an install (`pin-unreadable`), so that enables nothing until `upgrade`.
- **`--cancel-active` no longer spends an attempt (Task 1.4).** A cancelled current-attempt run is classified `cancelled` (`router/failure.ts`): the issue is blocked with the run link (`blockedFor: cancelled`), no attempt and no fix round is spent, and a person comments `/retry` after the resume. A refused `prepare` (a pause, a moved pin, an attempt that is no longer current) and a stopped publish are `prepare-refused` and `publish-stopped`: no attempt, retried by the sweep after the usual delay. Gates R to W below are the live checks of this.
- **Known limit: a crash of the CLI process between the control run and the variable leaves an orphan.** `controlInit` creates the variable with POST only (an existing one answers 409 and is never overwritten). Losing that race, or any failure to set it after the run, closes the control issue it created, except one the variable names (it re-reads first, so a lost 5xx answer cannot close the real one). A process killed in between cannot clean up: the next `init` creates another issue and the earlier one is an extra authored by the factory, visible and harmless; close it.
- **The publish job fails when it stopped** (Task 1.2 follow-up, see the Publisher note above).

**Gate K to P: how to run them**

1. K, L, M: on the sandbox with the callers from this commit, run `node --no-warnings cli/factory.ts status --repo <sandbox> --factory <factory>`. Expected: the verified report prints. Then, with `gh run view <id> --json databaseId,displayTitle,path,event,headBranch,headSha,attempt,actor,triggeringActor` and `gh api repos/<sandbox>/actions/runs/<id>/artifacts`, record the values of every field the CLI checks and the artifact shape. A mismatch of field name or value (for example `path` carrying a ref suffix, or a different `head_branch` for a dispatch on the default branch) is a defect in `wrongRun`, to fix before shipping. Download with `gh api repos/<sandbox>/actions/artifacts/<id>/zip > /tmp/r.zip && unzip -l /tmp/r.zip`: expected a single `control-report.json`.
2. N: run `pause` and `resume` twice in quick succession and while another control run is queued; record dispatch-to-visible and queue-to-finish times. If either exceeds the CLI's bounds, raise them in `realControlEnv`.
3. O: with real queued and in-progress stage runs (gate F's setup), `pause --cancel-active`; record which runs were cancelled, and force one failure (a run that has already finished answers 409, which counts as done; a revoked scope is the failure case).
4. P: upgrade a legacy sandbox (router and stage only) with `upgrade <sha>`; confirm the PR adds `factory-control.yml` at the same pin. Before merging it, trigger a stage with the new release pinned on the old callers only and confirm the publish job logs `pin-unreadable` (control caller missing). `doctor` before the merge: expected the `predates signed control` error.

**Artifact download hardening (Task 1.3 follow-up).** `Host.downloadArtifact` has a 30 second timeout and stops reading once more than 1 MiB has arrived, whatever the headers said. `cli/zip.ts` requires the local header to name the same file as the central directory and to agree with it on crc and sizes, or, for a streaming zip with a data descriptor, the descriptor to agree. Gate K covers the real shape (whether the real zip has a descriptor is exactly what it records).

## Task 1.4: failure classification and recovery (what the unit tests cannot show)

`router/failure.ts` classifies a finished stage run from its jobs and nothing else: which job concluded how, and which of the factory's own named steps failed (`FAILURE_STEPS`, `CREDENTIAL_STEP`, `LIMIT_STEP` and `STOPPED_STEP` in `router/config.ts`). It never reads an agent-written file, a log or a dispatched report's text; a report can only say `success` or `failure`. `tests/workflows.test.ts` holds the workflow files to the same step names. Everything below is derived from what the factory's workflows are specified to do; none of it has been run.

| Evidence (trusted job metadata) | Category / code | What the router does |
| --- | --- | --- |
| any job `cancelled` | status `cancelled`, `cancelled` | block `cancelled` with the run link; nothing spent |
| agent job step `Claude refused the credential` failed | `authentication` / `credential-refused` | block `credential` with the renewal steps |
| agent job step `Claude hit the usage limit` failed | `infrastructure` / `usage-limit` | no attempt spent; the sweep retries after `RETRY_AFTER_MS` |
| prepare step `Prepare refused to start` failed | status `cancelled`, `prepare-refused` | no attempt spent; retried after the delay |
| publish step `Publish stopped before it finished` failed (prepare and agent passed) | status `cancelled`, `publish-stopped` | the existing stopped path, unchanged |
| prepare step `Check the caller interface` failed | `environment` / `caller-interface` | block `environment`; re-render the callers |
| `Set up Node`, `Set up Python`, `Set up the agent environment`, verify `Install the sandbox`, `Install` failed | `environment` | block `environment`, naming the step; round unchanged |
| verify `Typecheck`, `Lint` or `Test` failed (the first failing step names it) | `tests` / `typecheck-failed`, `lint-failed`, `tests-failed` | the only route into the code fixer (`toFix(ci)`) |
| publish step `Output failed its contract` failed | `output-contract` | retry the producer, one attempt spent, never a fix round; the last attempt blocks |
| step `Set up job` failed; step `Switch to the PR head the router checked` failed | `infrastructure` / `runner-setup`, `head-moved` | retry the stage, one attempt spent |
| any other failing step, the agent step, the publish step | `unknown` / `step-failed`, `agent-failed`, `publish-failed` | retry the stage, one attempt spent, never a fix round; the last attempt blocks `attempts` with the run link |
| a job with no step data, a run with no result | `unknown` / `no-result` | block `unclassified` with the run link; nothing spent |

**Interpretation choices (read these before reviewing)**

- **Classified by the router from the jobs API, not emitted as a result file.** The plan says to emit structured results in trusted final reporting jobs; the router already reads the jobs API for the same run, which an agent cannot write, so a result artifact would add a second, forgeable carrier. The persisted record is the signed state's `failure` (version 1 of the Failure contract), rebuilt field by field on read.
- **A failed factory step that the factory cannot name retries within `maxAttempts`** (revised after review): a failed agent step that is not a credential or a usage limit, a failed publish step (a guard that could not read the control, a lost push lease) and any other failed step (a checkout) are `unknown` but `retryable`, as every non-success run was before this slice. The last allowed attempt blocks with the run link, so a person still decides on a failure that persists. Only a run with no result blocks at once as `unclassified`. Blocking on the first occurrence turned every transient GitHub error into a manual `/retry`.
- **A timeout reads as `cancelled`** and now blocks (it used to be retried as a failed attempt). Gate S records whether the platform reports it that way.
- **The configured install command is not echoed** in the block comment (the router does not have the config when it classifies); it names the failed step. Task 1.5 does not add it either: the state holds no command, and the status names the failed step and says the configured install command is in `.github/factory.json`.
- **Waits are bounded.** A wait (usage limit, stopped publish, refused prepare) spends no attempt but is counted in `waits`, carried across the sweep's retries and cleared when the stage is entered afresh or passes; after `MAX_WAITS` (24, about a day at `RETRY_AFTER_MS`) the issue blocks as `waits` with the run link. The state keeps at most `MAX_RUNS` (20) run links. A refused prepare caused by a pin mismatch is not a wait: the `Installed callers do not match this release` step fails, and the issue blocks as `environment` with the `reconcile-callers` recovery.
- **Diagnostics are the run link, not copied text.** An output-contract failure's validation message stays in the run log; nothing derived from agent output or logs enters the state.
- **State version 2** (`STATE_VERSION = 2`): `renderState` writes 2 only for a state that holds `failure`, `latestResult` or a block reason the bridge does not know (`environment`, `cancelled`, `unclassified`), and 1 otherwise, so an issue that is going well keeps a bridge-readable state. `latestResult` is the latest run that did not pass (failed, stopped or cancelled), not the latest run: a run that passes clears it and the `failure`, and the state is version 1 again. A pass is read from the stage and `verifiedSha`, not from `latestResult`. The reader takes 1 and 2 and refuses anything else, including a version that is not a whole number. Interface, output and config versions stay 1.
- **Bridge requirement.** `upgrade` refuses to move a pin to a release with a newer state version unless the pinned release's `release.json` declares `fresh-control`. It does not check for active runs; that is the upgrade-plan step of slice 5.
- **A rerun of a stage run changes no counters:** the router counts a run once by its URL, which a rerun shares. `runAttempt` is recorded, not enforced.

**Gate X: how to run it** (sandbox, with a bridge release (tasks 1.1 to 1.3) and this release both in the factory repo): pin the bridge on the sandbox and put an issue at `building`; pin this release only after the upgrade has been refused for a pin without `release.json` (record the message). With this release, fail one stage with an environment failure so a version-2 state is written; pin the bridge again on the callers (in a throwaway branch, not through `upgrade`) and confirm its router logs "left alone" and its publisher's guard refuses. Record run URLs.

**Gates R to W: how to run them** (sandbox, this release pinned, dry-run off for one issue). R: `gh api repos/<sandbox>/actions/runs/<id>/jobs --jq '.jobs[] | {name, conclusion, steps: [.steps[] | {name, conclusion}]}'` on a passing stage run and a passing verify run; every `FAILURE_STEPS` name must appear under the job the table names. S: let an agent job exceed a deliberately short timeout in a throwaway copy of the workflow, and cancel one run with `pause --cancel-active`; record the job and run conclusions. T: set `FACTORY_PAUSED=1` after a stage's dispatch and before its prepare starts (or edit the attempt), and record the job list. U: have an agent write an empty `pr.md`; record the publish step, the named step and that no report dispatch appears. V: record `run_attempt` and `head_sha` from the run object and re-run a failed run from the UI. W: not reproducible on demand; record any runner startup failure seen during the other gates, and otherwise leave the gate PENDING.

## Task 1.5: issue status and CLI projection (what the unit tests cannot show)

`router/status.ts` projects a signed state into the words under the state comment and into `factory status`. `tests/status.test.ts` covers the wording, the claim bound to one commit, marker injection, determinism and the sign round trip against an in-memory GitHub; none of it has been run on a real repository.

### Gate Y: the release trial (PENDING; nothing here has been run)

Run on the designated sandbox with the factory commit that contains Task 1.5 pinned on all three callers (record the full SHA), dry-run off for one issue, and the operator holding the `queue` and `approve` roles. The trial before release is gate F's, repeated here because the comment text and the state comment now change on every save, so the guards' read-after-write compare (gate G) runs against the new rendering.

1. **Stop between two writes.** Queue an issue and let it reach `building`. While the agent job runs, comment `/stop` as a role holder. Expected: the publish job logs `Not writing (...)` with reason `stop-requested` or `stale-attempt` before its first write, no PR is opened, and the router run persists the blocked state. Record the run URLs and timestamps.
2. **Pause between two writes.** Repeat with `mode=pause` (or `factory pause`) dispatched as soon as the plan stage's brief comment appears, before its label write. Record whether the label write was refused and every write that landed after the pause run concluded, with the time difference. A request already in flight finishing is expected and is not a failure. Then `resume` and confirm the stage restarts under a new attempt without spending one.
3. **Status after the stop.** The blocked state comment must (a) show the title `Stopped`, the reason, `/retry` as the next step and the `queue` role, with no person named and no `@`; (b) still verify: `factory status` lists the issue as `ok`, not `bad`, so the render and the signature round trip on the real API (GitHub may normalise the body: the comment must still be what the router signed); (c) show in `factory status` the same title and next step as the comment.
4. **Claim and head.** Take an issue to `ready`: the comment says `Factory checks passed` for the commit, says repository merge requirements are not assessed, and `factory status` agrees. Push one more commit to the PR branch: `factory status` must no longer say checks passed (it names the old commit), while the comment still names the commit it covered.
5. **Cancelled after pause.** Run `factory pause --cancel-active` with one stage run active, then `resume`. Expected: after the next sweep the issue is blocked as `cancelled`, its comment says each cancelled issue needs its own `/retry`, and it does not restart on its own. Comment `/retry` and confirm it starts.
6. **Environment failure.** Break the install command on a throwaway branch of the default config; expected: `Environment setup failed`, the failed step named, no code-fix round spent, and no command text in the comment.
7. Record repository, factory commit, run URLs, timestamps, expected and observed outcomes, and any manual intervention. No secrets, comment bodies or signing key. Until this table row is filled in with evidence, the gate stays PENDING.
