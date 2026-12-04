# Validation: can a workflow read the pause control?

Task 1.1 of the control plan (`docs/superpowers/plans/2026-12-01-factory-adoption-1-control.md`) asks one question before anything else in the slice is built on it: **can the identity a factory workflow runs as freshly read the `FACTORY_PAUSED` repository variable, with only the permissions we intend to grant?** The CLI's administrator access proves nothing about this. Every guard in task 1.2 and the status workflow in task 1.3 depend on the answer.

## Gate status: FAILED (2026-12-02)

**A workflow's own `GITHUB_TOKEN` cannot read the `FACTORY_PAUSED` repository variable through the REST API.** The direct-variable design (`readPause` inside factory workflows) is blocked, so this slice stops here and the signed-control-record follow-up applies (see "Failing result and stop condition" below).

| Item | Value |
| --- | --- |
| Designated sandbox repository | `adamwardecki/agent-factory-sandbox` (private) |
| Code under test | `scripts/probe-control.ts` + `router/{config,control,github,json,util}.ts` at factory commit `a6e8ff7`, copied into the sandbox under `probe/` (the sandbox's token could have checked out the public factory repo, but the commit was unpushed) |
| Workflow permissions | `contents: read`, `actions: read`, job token only |
| Run URL | https://github.com/adamwardecki/agent-factory-sandbox/actions/runs/46970127886 |
| Run date and operator | 2026-12-02, operator-driven by the implementing agent with the repository owner's authorization |
| Result | **FAILED** |

Observed (variable existed and was changed by the operator at +22s, +67s, +111s after the step started: `1`, `0`, deleted):

```
read1: status 403, paused null
read2: status 403, paused null
read3: status 403, paused null
read4: status 403, paused null
context_paused: false
```

Every read was refused, so freshness could not be assessed. An earlier run (46969717496) failed only because `router/util.ts` was not copied into the probe; it says nothing about the gate. The sandbox was restored afterwards: the probe workflow and files removed, and `FACTORY_PAUSED` deleted (it did not exist before). Manual interventions: none beyond the scripted variable changes.

## What was built

| File | Purpose |
| --- | --- |
| `router/control.ts` | `readPause(gh)`: `GET /repos/{repo}/actions/variables/FACTORY_PAUSED` through `Gh`. A 404 (unset) is `false`; unset, empty and exactly `0` are not paused, any other value is paused (the existing `isPaused` rule). A 401/403/other status, a network error or a payload without a string `value` throws. `readPauseValue(gh)` returns the raw value (or `null`) for the probe. |
| `tests/fixtures/pause-probe.yml` | A manually dispatched workflow with `permissions: { contents: read, actions: read }`, no secret but the job token, and outputs of booleans and status codes only. It checks out factory code only. |
| `scripts/probe-control.ts` | What the fixture runs: reads the variable several times, a configurable interval apart, logging `status` and `paused` for each read, never the value or the token. Exits non-zero if any read is refused. |

## Operator procedure (needs a designated disposable repository)

Use only a repository explicitly designated for this trial, one that holds no real work. Do not run it against a production install.

1. Copy `tests/fixtures/pause-probe.yml` to `.github/workflows/pause-probe.yml` on the sandbox repository's **default branch** (a `workflow_dispatch` workflow must be there to be dispatched). Replace `OWNER/agent-factory` with the factory repository and `FULL_40_CHARACTER_COMMIT_SHA` with the full commit under test.
2. Set the variable so it exists at the first read: `gh variable set FACTORY_PAUSED --body 0 --repo <sandbox>`.
3. Dispatch with a long enough interval to act between reads: `gh workflow run pause-probe.yml --repo <sandbox> -f reads=4 -f interval_seconds=60`.
4. Follow the run (`gh run watch`). The step logs `read1: status ..., paused ...` as each read completes. After each read appears, change the variable before the next one:
   - after `read1`: `gh variable set FACTORY_PAUSED --body 1 --repo <sandbox>`
   - after `read2`: `gh variable set FACTORY_PAUSED --body 0 --repo <sandbox>`
   - after `read3`: `gh variable delete FACTORY_PAUSED --repo <sandbox>`
5. Compare with the expected log below, and record the run URL, factory SHA, timestamps and observed lines in the table above. Record any manual intervention. Do not record the token or the variable's value beyond what the log shows.
6. Clean up: remove the probe workflow file and restore the sandbox's variables.

### Expected result (gate passes)

```
read1: status 200, paused false
read2: status 200, paused true
read3: status 200, paused false
read4: status 404, paused false
context_paused: false
```

The reads track the operator's changes within one interval, and `context_paused` (the value a caller workflow would have captured when the job started) stays `false` throughout, which shows the reads are fresh and the captured value is stale. The run succeeds.

### Failing result and stop condition

If any read is refused (`status 403`, `401` or `error`), or returns `404` while the variable is known to exist, the workflow token **cannot** read the variable with these permissions. In that case:

- **Stop this slice.** The direct-variable design is blocked: do not build task 1.2's guards, or the control workflow in task 1.3, on `readPause`.
- Do **not** improvise a personal access token, GitHub App credential, widened token permissions or any other credential, and do not weaken pause to the stale captured value.
- The signed-control-record follow-up applies: a small design, per spec section 1 (Pause and stop), for a per-repository signed control record readable by the workflow identity, with pause and resume as its only writers, plus its storage and monotonic revision. It must be written and reviewed before this slice ships.

Also stop and re-examine if the reads succeed but do not follow the operator's changes (stale answers): a cached or captured value does not satisfy the "fresh read" requirement either.

## Caveats the unit tests cannot cover

- A `404` is ambiguous in principle: GitHub can answer 404 where a resource is hidden from the caller. The reader follows the plan (404 is "unset"), so the probe's step 2 requires the variable to exist, and any 404 for a variable known to exist counts as failure.
- The fixture grants `contents: read` and `actions: read`. If the real gate needs a different read-only permission, record it and re-run; do not add a write permission.
- The factory repository must be checkoutable with the sandbox's job token (a public repository, or one the sandbox's token can read). If the checkout step fails, the probe never ran: that is a setup problem, not the gate failing.
- The probe observes the read-only identity (`contents: read, actions: read`) that task 1.3's control workflow will use. The router and publish jobs that task 1.2 guards run with other permission sets: record that the result was observed at these permissions, and do not assume it carries over to them unexamined.
- Rate limits and secondary limits on the REST variable read have not been measured. Task 1.2 guards read once per mutation.
