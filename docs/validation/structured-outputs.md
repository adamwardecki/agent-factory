# Validation: structured stage outputs (output contract 2, publisher side)

Task 5.1 of the contracts plan (`docs/superpowers/plans/2026-12-01-factory-adoption-5-contracts.md`) teaches the publish job to validate JSON sidecars instead of parsing Markdown for a stage's machine output. See [the architecture design, section 6](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md). **It advertises nothing and turns nothing on**: `release.json` still lists `outputVersions: [1]` and no structured-output capability (the capability-name guard in `tests/release.test.ts` that refuses names matching `environment|v2|sidecar|structured|contract` stays), `PublishInput.outputVersion` defaults to 1 when `OUTPUT_VERSION` is unset, and nothing in a workflow or in `prepare` passes it yet. Task 5.2 plumbs the protocol; the release step after it advertises.

## Gate status: PENDING (nothing here has been run on GitHub or with a model)

The tests prove the readers, the schema, the renderers and `collect` against fixtures, a real temporary directory (`fsFiles`) and a real `git` repository (the base commit that says whether a touch is a directory). They do not prove what a model writes, what an uploaded artifact does with a symlink, or how GitHub renders and limits the records. No workflow was dispatched, no model was used and no repository was changed. Each row stays PENDING until an operator runs it in an explicitly designated disposable repository and records the evidence (repository, factory SHA, run URL, time, expected and observed outcome, anything done by hand) in this file. A PENDING gate is not a pass.

| # | Gate | Status |
| --- | --- | --- |
| 1 | A real planner, started under contract 2, writes `plan.json` and `plan.md` that the publisher accepts, for each of the three outcomes, and the posted brief's Touches are `plan.json`'s | PENDING (needs 5.2 to tell the agent its contract) |
| 2 | A real reviewer under contract 2 writes `review.json` and `review.md`; a review with a blocking finding sends the PR to the fixer, and the fixer reads the finding text from the posted review | PENDING |
| 3 | Build and fix under contract 2 write `completion.json` after the bundle; the same stage with the file removed fails as an output-contract failure and is retried within its attempts | PENDING |
| 4 | A symlink named `plan.json` (or `review.json`, `completion.json`) in the uploaded `factory-out` artifact reaches the publish job as a symlink (or not at all) and is refused, never followed | PENDING (`download-artifact` behaviour on a symlink is platform behaviour) |
| 5 | A rendered brief and a rendered review of the largest allowed size (60,000 characters before the attempt line and the signature) are accepted by the issue-comment and pull-request-review APIs | PENDING |
| 6 | The `factory:result` comment, with `@` and `#` escaped in its JSON, notifies no one and links nothing when GitHub renders the comment or review; finding text with a mention or a closing keyword is inert in the rendered list | PENDING |
| 7 | `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT` reach the publish action's step without being passed (a composite action's `run` step inherits them), and a re-run of the publish job stamps the new run attempt | PENDING |
| 8 | A contract failure under contract 2 changes nothing on GitHub, and the workflow's named step reads it as an output-contract failure | PENDING |

## What the publisher does under contract 2

`router/stage-output.ts` is the contract; `schemas/stage-output.schema.json` is its shape for editors, and `tests/stage-output.test.ts` runs both against the same fixtures (a rule the schema cannot say is marked runtime-only and named in the schema's description).

| Stage | Files the agent writes | What the publisher posts |
| --- | --- | --- |
| plan | `plan.json`, `plan.md` | For `ready-for-agent`, a signed brief: the brief marker, the stamped result marker, the AI line, the sanitized prose, then a `**Touches:**` section rendered from `plan.json` (the last section, as the router reads it). Otherwise a signed note. The label is `plan.json`'s outcome. |
| review | `review.json`, `review.md` | A signed review: the review marker first (counts derived from the findings, the reviewed commit and the attempt from prepare), the stamped result marker, the prose, and every finding with its severity. |
| build, fix | `completion.json` beside the bundle and `pr.md` / `fix.md` | What a v1 build or fix posts. The completion is required and read first; the bundle is still checked as before. |

- **Result shapes.** `PlanResult = {version:2, outcome, touches}`, `ReviewResult = {version:2, findings:[{severity:"blocking"|"nit", text}]}`, `CompletionResult = {version:2, status:"complete"}`. The readers reject unknown fields (an own `__proto__` key included), unknown versions, and the identity fields `attempt`, `sha`, `run`, `runId`, `runAttempt`, `release`, `factorySha`, `sourceSha` and `stage` by name.
- **Touches.** Repository-root-relative, written exactly: no absolute or drive-letter start, no `.` or `..` segment, no empty segment, no control character, backslash, backtick (it would break the rendered list), `*` or `?`, no space at either end, at most 500 characters, at most 200, no repeats. Nothing is normalized. A directory ends in `/`: the publisher also asks the commit the stage started from (`git cat-file -t <base>:<path>`), and refuses a bare name that is a directory there (the router's risky-path check would read it as a file) and a slashed name that is a file there. If the base commit is not in the publish job's clone the check cannot run, and the job fails (a plain error, not a contract failure) instead of letting every touch through; the stage workflow's publish job checks out the full history (`fetch-depth: 0`), so the commit is there unless the default branch was rewritten. `ready-for-agent` needs at least one touch. Other outcomes may carry paths (they are validated) but a note never lists them. The actual diff gate is unchanged: declared touches authorize nothing the diff does not.
- **Review counts and verdict** are the number of `blocking` findings and the rest, whatever the prose says. A marker in the prose is refused, not overwritten.
- **Sizes.** Each JSON file is at most 60,000 UTF-8 bytes: checked from the file's size before it is read, and again in bytes after (the in-memory fakes count characters, so the test uses multibyte text). The rendered text (marker, prose, touches or findings) is at most `MAX_TEXT` (60,000) characters, which leaves room under GitHub's 65,536 for the attempt line and the signature. A finding is at most 4,000 characters, there are at most 50.
- **Prose** is checked as v1 text is (not empty, within the limit, no factory marker), and additionally may contain no HTML comment that opens with `factory:` in any spacing or case, nor a `Touches:` heading of its own. It is then made inert (mentions, closing keywords).
- **Files** are read through `fsFiles`: a symlink, a directory or any non-regular file is refused before it is read.
- **No fallback.** `PublishInput.outputVersion` selects the contract; which files exist never does. A version 2 attempt with only the Markdown files fails with a `ContractError` (so the workflow retries the producer); a version 1 attempt ignores sidecars. v1 output is byte-for-byte what it was.
- **Identity.** `PublishInput.outputVersion` comes from `OUTPUT_VERSION` (absent or empty is 1; `1` and `2` only), `runId` and `runAttempt` from `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`, the producing release is the existing `factorySha` (`FACTORY_SHA`, from `job.workflow_sha`). The stamp is written into the signed `factory:result` marker before the attempt line, so the attempt line stays last and the signature covers all of it.

## The record, for Task 5.2

```
<!-- factory:brief v1 -->                      (plan, ready-for-agent only; the router reads it unchanged)
<!-- factory:result {"v":2,"stage":"plan","release":"<sha>","run":"<id>","runAttempt":1,"sha":"<base>","attempt":"<id>","result":{"version":2,"outcome":"ready-for-agent","touches":["src/"]}} -->
```

A review begins `<!-- factory:review {"blocking":1,"nits":1,"sha":"<head>","attempt":"<id>"} -->` (exactly what `stampReview` writes) followed by `<!-- factory:result {...,"stage":"review","result":{"version":2,"blocking":1,"nits":1}} -->`. In the result marker `<`, `>`, `@` and `#` are written as `\u` escapes, so the payload can neither end its comment nor read as a mention or a reference; `JSON.parse` returns the original text. The review's result carries the counts, not the finding text, which is in the body.

## What Task 5.2 must know

- `outputVersion`, `runId`, `runAttempt` are required fields of `PublishInput`. `inputFromEnv` reads `OUTPUT_VERSION` (default 1). `actions/publish/action.yml` is unchanged: 5.2 adds an `output-version` input (from a trusted prepare output) mapped to `OUTPUT_VERSION`, and must never source it from the artifact. `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT` need no wiring.
- The stage skills pick the contract from `.factory/output-contract` (a file holding `1` or `2`; absent means 1). Nothing writes that file yet: prepare must write it for every stage, plan included (plan has no `context.md`), from the same trusted value as `OUTPUT_VERSION`. If 5.2 chooses another channel, change the one sentence in each of the four `SKILL.md` files and the skills test in `tests/stage-output.test.ts`.
- Prepare must write `.factory/output-contract` for every stage, always including the value `1`, and overwrite whatever is there: a repository can commit that path on its default branch (nothing refuses `.factory/` in a checkout), and a stale or planted file would otherwise send an attempt down the wrong contract and into a loop of contract failures. The publisher is unaffected (it trusts `OUTPUT_VERSION` only).
- The v2 plan publish job needs the commit the plan started from in its `target/` clone (`base-sha`). The stage workflow's publish job already does a full clone; keep it so.
- The publisher's check that a stage's output matches its attempt is the contract selection above; the cross-check that the *producing release* (the SHA that ran prepare) equals the publishing one belongs to `acceptProtocol`. The stamp already carries `release` from `factorySha`.
- The `factory:result` marker is new. 5.2 decides whether to read it (it carries the validated touches and counts with the trusted identity) or keep reading `parseBriefTouches` and `parseReview`, which still work on v2 records because the publisher renders the markers they read.
- No capability was added to `release.json`, and `outputVersions` is still `[1]`.
