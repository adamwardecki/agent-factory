# Signed control record

Date: 2026-12-02

Status: Draft addendum to [the adoption architecture spec](2026-11-30-factory-adoption-architecture-design.md), "Pause and stop". Authorizes no deployment.

## Why this exists

The adoption spec required proof that a factory workflow can freshly read the `FACTORY_PAUSED` repository variable, and named this follow-up if it cannot. The probe in `docs/validation/control-reader.md` (run 46970127886, 2026-12-02) failed: with `contents: read` and `actions: read`, the job's `GITHUB_TOKEN` received **403** on every read of `GET /repos/{repo}/actions/variables/FACTORY_PAUSED`. The only way a workflow sees the variable is the value captured into `vars.*` when the job started, which is exactly the stale snapshot the guards must replace. No PAT, App credential or widened permission is introduced.

## Decision

Pause and resume are recorded as **signed, chained records on a control issue**, written only by a factory control workflow. Every guard reads them fresh with the issues-read access the router already has. An independent review of the first draft drove the rules below.

### Trust assumptions

Holders of `write` can already queue work and can push a branch whose workflow reads `secrets.FACTORY_SIGNING_KEY`. The signing key therefore protects against everyone below `write` and against tampering, not against a malicious writer. This is the existing trust model (roles never grant below `write`); it is stated here so the control record claims no more.

### Storage and discovery

- **Control issue.** One issue, authored by `github-actions[bot]` (the factory's `GITHUB_TOKEN`), whose number is stored in the repository variable `FACTORY_CONTROL_ISSUE`. The variable is static after init, so the job-start snapshot of it is fine. **Never discover by label or title.**
- **Init.** The `init` mode of the control workflow creates the issue, writes record `rev 1, paused:false, prev:null`, and the CLI then sets the variable. Installing/upgrading runs init. If locking is possible with the Actions token it locks the issue; the design does not depend on locking (see "Live gates").
- **Fail closed on structure.** If `FACTORY_CONTROL_ISSUE` is set but the issue is missing, is not bot-authored, or has zero valid records, control is **paused**. The reader uses `state=all`, so closing the issue changes nothing. If the variable is unset the factory has no control record: it is not paused by the record (legacy installs and installs that have not upgraded) and doctor reports "control not initialised".

### Record

A comment by `github-actions[bot]` containing `<!-- factory:control -->`, a human line, and one fenced JSON object, signed with `router/sign.ts` as new kind `control` bound to the issue number:

`{version:1, rev:n, prev:string|null, paused:boolean, actor:string, at:ISO8601}`

`prev` is the SHA-256 of the previous record's canonical body (null for rev 1). `at` is informational and never read for decisions. Only bot-authored comments count (the same filter `stateFrom` uses); everyone else's comments are ignored whatever they contain. Records are appended, never edited.

### Reading

`readControl(gh, key)` fetches comments newest-first with GraphQL `comments(last:100, before:cursor)` (the repo already calls `/graphql`; REST issue comments have no direction parameter and `Gh.call` drops `Link` headers), with a bounded page count; exceeding the bound or any API/GraphQL/pagination error throws and callers fail closed.

- The candidate is the newest valid (`ok`) bot-authored record. It counts only if its `prev` matches the canonical hash of the nearest older valid record, back to rev 1. A replayed old body (including an old `paused:false`) fails the chain and is ignored; if no chain-valid record exists the control is **paused**. On equal `rev` (a retried write), `paused:true` wins.
- A well-formed bot-authored comment signed with another key id (`retired-key`) means the key was rotated: it yields **paused only when no `ok` record is newer**; a newer `ok` record supersedes it. Non-bot comments never count, so nobody can pause the factory by posting a retired-key-looking comment.
- Editing or deleting the newest record would make it `bad`/absent and roll control back to the previous valid record, so it is defended (revised after review): the reader reads the issue's `COMMENT_DELETED_EVENT` timeline items, and any deletion of a comment by the factory's identity (or by an author GitHub no longer names, or past the first hundred events) marks the control `broken`, which is paused. A signed record that does not link to the record before it (its predecessor deleted or edited) also marks it `broken`. Recovery is a new control issue. The run summary still lists each record's `rev` and comment id.

### Effective pause

A guard treats the factory as paused when **either** the fresh record says paused (or the structural rules above) **or** the captured `FACTORY_PAUSED` value is paused (existing `isPaused`). The captured value only ever adds protection. Control-plane operations (the control workflow itself, `/stop` persistence and run cancellation) must **not** depend on a throwing `readControl`; pause/resume authority never requires parsing `factory.json`'s optional fields beyond what roles need.

### Writer: the control workflow

`factory-control.yml` caller → reusable `control.yml`, modes `init`, `pause`, `resume`, `status`. Factory code only: no target checkout, no model usage; `issues: write` is used only to append records. Authorization, all derived from GitHub metadata and the default-branch commit, never from inputs:

- `event_name == workflow_dispatch`, `github.ref` is the default branch, `run_attempt == 1` (a rerun cannot replay a stale `resume`).
- Both `github.actor` and `github.triggering_actor` hold the `approve` role for `resume` and `queue` or `approve` for `pause`/`status`/`init`, with roles loaded from the default-branch `factory.json`. Bots never qualify. Note `createAuthority.check` does not look up permission for logins listed by name, so a removed collaborator who is still named in the config is still authorised until the config is edited; this is stated, not hidden.
- Pause authorization does not require a valid `factory.json`: if roles cannot be loaded, `pause` is authorised for `admin` and `maintain` permission holders only (the variable-first CLI step already covers a broken config).
- Writes are serialised with `concurrency` using `queue: max` (as `router.yml` does) so a pause is never dropped by a newer pending run; `rev` and `prev` are recomputed inside it, so a retry after a lost response either duplicates harmlessly or collides on `rev` (paused wins).

### CLI

The CLI never holds the signing key, so it cannot verify a record itself. It trusts **the workflow's verified outcome**: run conclusion `success` for the exact dispatch (title nonce, workflow path, default-branch ref, run attempt 1, expected actor) plus a job-summary line with `rev` and comment id. `cancelled` or `failure` is not confirmation.

- `factory pause`: set the `FACTORY_PAUSED` variable (new jobs stop at once), dispatch `pause`, wait; report **confirmed** or "variable only: the record is not confirmed, running jobs may continue until it is" with the run link. If the workflow fails the variable stays set.
- `factory resume`: dispatch `resume` (requires `approve`), wait for success, and only then delete the variable. If the workflow fails the variable stays set and the CLI reports pause as still in force.
- `factory status` reports the last confirmed rev/author from the workflow's output and the live variable.

### Guarantee and latency

A job started after `factory pause` returns the variable immediately and stops at its first guard. A running job is stopped at its next guard once the record is readable, normally one workflow run (tens of seconds); the CLI says which of the two states was reached. Per-issue `/stop` is unchanged and not routed through this record.

### Live gates (record in `docs/validation/control-record.md`; PENDING until run on the sandbox)

1. `GITHUB_TOKEN` with `issues: write` can create the issue and comments, and set/read a repository variable only via the CLI credential (the variable is written by the CLI, not the workflow).
2. Whether the Actions token can comment on a locked issue, and lock one. If not, do not lock.
3. A running job observes a pause record within one workflow run.
4. GraphQL `comments(last:100,before:)` paging against a real issue with more than 100 comments.
5. Comment-listing rate use per guard.

### Rejected alternatives

- Discovery by label, and "no record means not paused" for an initialised repo: a triager removing the label would silently unpause.
- Unsigned `/pause` comment by a role holder: authority is evaluated at read time, so removing the pauser's role would lift the pause.
- A Git ref or file as the record: readers cannot verify authorship without signing, which the CLI cannot do.
- Reading the variable with another credential: forbidden by the non-goals.

## Effect on the plans

The slice-1 plan gains Task 1.1b (record format, signing, reader, control workflow `pause`/`resume` modes) before 1.2; Task 1.2 consumes `readControl` instead of `readPause`; Task 1.3's control workflow adds `status` mode and its CLI `pause`/`resume` use the sequence above. `readPause` stays as the reader for the captured/legacy value only if needed by doctor.

## Acceptance

1. A pause record written between two mutations stops the second at its guard; an unreadable control stops it as well.
2. Forged, unsigned, wrong-issue, non-bot and replayed-old-body comments never change the effective state; a missing/closed/foreign control issue, or a bot retired-key newest record with no newer `ok` one, yields paused; a non-bot retired-key-looking comment does nothing.
3. A non-role actor dispatching the control workflow writes nothing; rev numbers stay strictly increasing under two concurrent dispatches.
4. A resume whose workflow fails, is cancelled or is a rerun leaves the variable set and writes nothing.
5. A live sandbox trial shows a running job observing a pause record within one workflow run, recorded in `docs/validation/`.
