# Signed control record

Date: 2026-12-02

Status: Draft addendum to [the adoption architecture spec](2026-11-30-factory-adoption-architecture-design.md), "Pause and stop". Authorizes no deployment.

## Why this exists

The adoption spec required proof that a factory workflow can freshly read the `FACTORY_PAUSED` repository variable, and named this follow-up if it cannot. The probe in `docs/validation/control-reader.md` (run 46970127886, 2026-12-02) failed: with `contents: read` and `actions: read`, the job's `GITHUB_TOKEN` received **403** on every read of `GET /repos/{repo}/actions/variables/FACTORY_PAUSED`. The only way a workflow sees the variable is the value captured into `vars.*` when the job started, which is exactly the stale snapshot the guards must replace. No PAT, App credential or widened permission is introduced.

## Decision

Pause and resume are recorded as **signed records on a control issue**, written only by a factory control workflow. Every guard reads them fresh with the ordinary issues-read access the router already has.

- **Storage.** Each record is a comment on an issue labelled `factory:control`. Records are appended, never edited. The control workflow creates the issue on first use (title "Factory control: do not close", locked so only collaborators can comment).
- **Format.** A comment body of `<!-- factory:control -->`, a human-readable line, and one fenced JSON object, signed with the existing signing scheme (`router/sign.ts`) as a new kind `control`, bound to the issue number: `{version:1, rev:n, paused:boolean, actor:string, at:ISO8601}`. `rev` is the previous maximum valid `rev` plus 1, starting at 1.
- **Only writer.** The control workflow (`factory-control.yml` caller → reusable `control.yml`), dispatched by `factory pause`, `factory resume` and `factory status`. Factory code only: no target checkout, no model usage. It holds the signing key and `issues: write`. Before writing it verifies from GitHub metadata (not inputs) that both `github.actor` and `github.triggering_actor` currently hold the `queue` or `approve` role, using the existing authority checks (bots never qualify). Writes are serialised by a workflow `concurrency` group; `rev` is computed inside it.
- **Reading.** `readControl(gh, key): Promise<ControlState>` lists the control issue(s) and their comments and returns the valid record with the highest `rev`. Records that are unsigned, `bad`, for another issue, or non-conforming are ignored (anyone with comment access can post junk; it must not matter). Pagination errors, API errors and malformed responses throw, and callers fail closed.
- **No record** means the control was never initialised: the factory is not paused by the record. The captured `FACTORY_PAUSED` value still applies (below).
- **Newest record signed with a retired key** (after `rotate-key`): control is treated as paused, and doctor says to run `factory pause` then `factory resume` to reseal. A retired record is never read as "not paused".

### Effective pause

A guard treats the factory as paused when **either** the fresh signed record says `paused` **or** the `FACTORY_PAUSED` value captured at job start says paused (existing `isPaused` rules). The captured value only ever adds protection: it cannot lift a pause the record states. `factory pause` therefore:

1. sets the `FACTORY_PAUSED` variable (jobs that start from now on see it immediately, no workflow latency), then
2. dispatches the control workflow to write the signed `paused: true` record and waits for it, then reads the record back and reports the run link.

`factory resume` dispatches the workflow to write `paused: false`, waits and reads back, and only then deletes the variable. If the workflow fails, the variable stays set and the CLI reports pause as still in force.

### Guarantee and latency

- A new job started after `factory pause` returns the variable immediately and stops at its first guard.
- A job already running is stopped at its next guard once the signed record is readable: normally the time for one workflow run (tens of seconds). Until then it can start further mutations. `factory pause` reports whether the record has been confirmed, and states the guarantee as "no new work mutation starts after the next guard that observes the record".
- Per-issue `/stop` is unchanged and is not routed through this record: it is an authorized comment, reconciled as in the adoption spec.
- Deleting the latest record rolls control back to the previous valid one. This needs comment-delete rights (maintainer or above), is not defended against beyond the audit trail, and is documented. Rollback to an older `paused: false` is the only dangerous case; `factory status` shows the record's `rev` and author so a gap is visible.

### Cost and limits

A guard reads one issue's comment list per mutation. Records are tiny and the number is bounded by human pause/resume actions; the reader fetches comments newest-first by paging from the last page and stops at the first valid record. Rate limits are not measured yet; Task 1.2's guard caches nothing across mutations.

### Rejected alternatives

- Unsigned `/pause` comment by a role holder: immediate, but authority is evaluated at read time, so removing the pauser's role would silently lift the pause; edits by that actor would also change history.
- A Git ref or file as the record: authorship is not verifiable by readers without signing, which the CLI cannot do because GitHub never returns an Actions secret to it.
- Reading the variable with a different credential: forbidden by the non-goals.

## Effect on the plans

The slice-1 plan gains Task 1.1b (record format, signing, reader, control workflow `pause`/`resume` modes) before 1.2; Task 1.2 consumes `readControl` instead of `readPause`; Task 1.3's control workflow adds `status` mode and its CLI `pause`/`resume` use the sequence above. `readPause` stays as the reader for the captured/legacy value only if needed by doctor.

## Acceptance

1. A pause record written between two mutations stops the second at its guard; an unreadable control stops it as well.
2. Forged, unsigned, wrong-issue and retired-key comments never change the effective state; a retired-key newest record yields paused.
3. A non-role actor dispatching the control workflow writes nothing; rev numbers stay strictly increasing under two concurrent dispatches.
4. A resume whose workflow fails leaves the variable set.
5. A live sandbox trial shows a running job observing a pause record within one workflow run, recorded in `docs/validation/`.
