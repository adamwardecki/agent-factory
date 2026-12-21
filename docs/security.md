# Security and trust model

What the factory protects, from whom, and where it deliberately does not. Everything here describes the code and tests in
this checkout. **Most live gates of the adoption work have not passed**: rehearsals on 2026-12-03 (unreleased) and 2026-12-04 (a published release) passed some,
as did later gate runs. The probe of the pause variable failed and was replaced by the signed control record, setup-verification
gates 17 and 21 and upgrade-compatibility gates 6 and 10 failed when observed (10 is fixed, awaiting a release), the rest are PENDING, and gate 24 is an open
decision. That GitHub's platform behaves as these designs assume (token permissions, the
bubblewrap sandbox, artifact handling, the control record) is mostly unproven until the evidence is recorded in
`docs/validation/` (see [the PENDING index](validation/adoption-release.md#pending-gate-index)). Read this before installing
on a repository you care about.

## The short version

- Agents are **read-only**. They get a read-only `GITHUB_TOKEN`, no signing key and no write path. Every write to GitHub is
  made by a separate, deterministic publish job that runs only factory code, validates the agent's files first, and
  re-checks the pause, the attempt and a pending `/stop` immediately before each write.
- Repository commands (install, typecheck, lint, test) run in a secret-free bubblewrap sandbox in the **verify** and
  **setup verification** jobs. **The agent stages (build and fix) install dependencies unsandboxed, as the default
  branch's own code (open gate 24, below).**
- The signing key protects against everyone below `write` and against tampering. **It does not protect against a malicious
  writer**: holders of `write` can already queue work, and can push a branch whose workflow reads
  `secrets.FACTORY_SIGNING_KEY`. Treat everyone with write access as trusted with the factory's state.
- The release archive's checksum is **integrity, not authenticity**.
- The factory never merges. `ready` is a claim about one commit, not about the repository's merge requirements.

## Who can do what

| Actor | Can | Cannot |
|---|---|---|
| A login not named in `roles` | Open issues and comment; their commands and labels are ignored | Queue, approve, stop, pause or forge a state comment (it would not verify) |
| `roles.queue` login | `agent:queued`, `/retry`, `/stop`, request changes, dispatch `verify-setup` with model usage, dispatch `factory-control` pause/status | `/approve`, resume |
| `roles.approve` login | `/approve`, `/stop`, resume | |
| Admin (CLI credential) | Everything the CLI does: settings, secrets, variables, `pause` (variable first), `rotate-key` | Read the signing key back (GitHub never returns a secret) |
| A bot | Nothing: `github-actions[bot]` and every `[bot]` account are refused as actors | |
| Holder of `write` | (not a factory role) push a branch and a workflow that reads the signing key; replay an older, validly signed state comment (approvals are bound to a head SHA, which limits what that buys) | |

A comment command counts only from a login with the role, unedited or last edited by one.

## The jobs and what each holds

| Job | Holds | Runs repository code? |
|---|---|---|
| Router | signing key, write token; reads issues, PRs, runs | No |
| `prepare` (stage, verify, setup) | signing key, read access | No. It only reads git objects (a read-only checkout used by `git` plumbing with hooks disabled, to apply the dependency policy), and refuses to start unless the attempt is current, the pins match and the factory is not paused |
| `agent` | Claude credential, read-only token | Yes: the install (unsandboxed, below) and whatever the agent runs (build, review and fix scrub the subprocess environment); no `gh` write commands in its allowed tools |
| `publish` | write token, signing key | No. Factory code only; it never installs dependencies or runs Claude. Bundles are fetched into a bare repository and never checked out |
| `verify` | `contents: read`, **no secrets** | Yes, in the bubblewrap sandbox: clean environment, own PID namespace, runner temp directory hidden. On a macOS runner (`environment.runner: "macos"`), as a user of its own under a Seatbelt profile, with every process it started killed after each command ([design](design.md#the-macos-verify-sandbox)) |
| setup `environment` | `contents: read`, **no secrets** | Yes, in the same sandbox, on the default branch |
| setup `probe` | Claude credential, `contents: read` | **No.** No checkout, no repository code, no tools: one request per model |
| `report` jobs | read access | No |
| Control workflow (`factory-control.yml`) | signing key, `issues: write` (to append the signed record) | **No.** Factory code only; no target checkout, no model usage |

## What repository code can reach

**Can reach**, in the verify and setup jobs: the checkout of the code under test, the network (tests are arbitrary code with
network access; on a private repository a prompt-injected agent could send source out, and the factory does not address that),
and its own sandbox home for the job.

**Cannot reach there** (by design, tested against a stand-in sandbox and not yet under real bubblewrap): the Claude
credential, the signing key, the write token, `/proc/1/environ` or other processes' environments, the factory's own scripts,
the runner temp directory (empty for a command; for a setup script only a read-only mount of the copy of the script), and the
container sockets (`docker.sock`, `containerd.sock`, `podman.sock` are masked). A command's result is its exit status: a file
it writes cannot declare a step passed. A working directory (version 2) is re-validated before every command, so a step cannot
replace it with a link for the next.

**Code that is trusted as the default branch's own:** configuration, command strings, setup script files (copied from the
baseline commit into a read-only location, never resolved again on the pull request's head) and the factory itself (pinned by
SHA). Pinning a command string does not make the code it invokes trusted: install lifecycle hooks and tests run code from the
checkout, in the sandbox.

### Gate 24: the agent stages install unsandboxed (open decision)

The build and fix stages run the configured install command **outside the sandbox**, on the default branch's checkout,
before switching to the pull request's head: that is the version-1 trust model, kept because the sandbox's rebound home would
hide what an install leaves for the agent's own later commands. An unsandboxed process on a hosted runner can use
passwordless `sudo`, can read the job's other processes and the runner's own files, and can leave a background process
running into the later steps, including the Claude action. The step's own environment holds no credential, but that is how
the workflow happens to be written, not a sandbox. The only real boundary is that the code is the default branch's. So
"lifecycle scripts cannot reach credentials or the parent's environment" is true of verify and setup verification and is
**not claimed for build and fix**. This is recorded as gate 24 in `docs/validation/environment-v2.md` (status OPEN): the
maintainer must either accept it (and record who did) or move the agent install into the sandbox.

## Signatures and the control record

Every factory comment (state, brief, review, fix note, PR footer) is signed with HMAC-SHA256 under `FACTORY_SIGNING_KEY`,
bound to the issue and the kind, and carries the attempt (and, for a review, the commit it covered). The router accepts a
marker only if the signature verifies, so an edited or forged comment is ignored. Structured plan and review results are
persisted in the signed record, so they survive the expiry of the artifact that carried them. After `rotate-key`, old records
stop verifying, the control record reads as retired and the factory stays paused until a `resume` writes a new chain; with issues
in flight the way out is `resume --reseal`, which writes the first record of the new chain (paused) only through the control
workflow, requires the approve role for the unpaused record that follows, and accepts nothing but the retired-key states the
rotation caused (see the [runbook](runbook.md#rotating-the-signing-key)).

Pause is a **signed, hash-chained record on a control issue** written only by the control workflow, with the `FACTORY_PAUSED`
variable as an additive fallback that can only add protection (a workflow's own token cannot read variables through the API:
`docs/validation/control-reader.md`, gate FAILED, which is why the record exists). Limits stated, not hidden:

- Deleting or editing a record does not roll control back. An edited record fails its signature, and the record after it no
  longer links, which breaks the control (paused). A deleted factory comment leaves a `comment_deleted` event naming its
  author in the issue's timeline, and any such event for the factory's identity (or for an author GitHub no longer names)
  breaks the control too. Recovery is a new control issue (runbook). What remains: someone able to delete bot comments
  can stop the factory this way, which is a denial of service, never a way to unpause.
- Anyone who can comment on the (unlocked) control issue can push the record past the reader's page bound. That makes every
  guard fail closed (the factory stops), which is a denial of service, never a way to unpause. Whether the control issue can be
  locked is gate 2 of `docs/validation/control-record.md` (passed 2026-12-04).
- Authorisation of pause, resume and status comes from run metadata and the default branch's roles (both actor and triggering
  actor, run attempt 1, default branch). If roles cannot be loaded, only an `admin` or `maintain` permission holder can pause.

## Releases and the archive

`install.sh` (fetched from the factory repository's `main`) and TLS to GitHub are the **root of trust**. The release archive's
SHA-256 is published beside it, so it detects corruption, truncation and an asset attached to the wrong release. Whoever can
replace the release assets can replace both; there is no signature and no independent root, and none is claimed. After
extraction the bootstrap asks GitHub which commit the tag is and refuses an archive built from another commit; the callers
then pin the commit, so a tag moved later changes nothing already installed. The extractor accepts only regular files and
directories with safe names and fixed size bounds, and no archive code runs before the archive is verified and extracted. Your
environment variables (`NODE_OPTIONS`, `PATH`, `HOME`, `FACTORY_HOME`) reach the bootstrap's Node processes as they reach any
program you run. See `docs/validation/release-archive.md`.

## What an adopter must review

- **Approving the workflow runs on a factory PR runs agent-written code with your CI's secrets.** Read the diff first. The
  factory's own checks run before that, without secrets.
- "Allow GitHub Actions to create and approve pull requests" is one GitHub switch for both. The factory never approves, and
  its PRs are authored by `github-actions[bot]`, which cannot approve its own PR; the risk is your other workflows approving
  other PRs.
- Organisation rules that block the factory: Actions-created PRs locked off, an allowed-actions list that does not admit the
  factory repository, `anthropics/claude-code-action` and the actions it uses (`oven-sh/setup-bun`) (doctor evaluates this
  against the actual pinned SHAs, leaves out what GitHub admits for a repository of the same owner, and says "unresolved" for
  syntax it does not read), required signed commits on a rule covering `factory/issue-*`, a CLA or DCO check
  that rejects the bot.
- Without a rule requiring an approving review on the default branch, nothing stops someone merging unreviewed work. The
  factory never merges either way.
- The subscription credential is one person's plan: every stage run, every probe and your own sessions share its limits, and
  it is intended for the maintainer's own repositories.
- Hosted Ubuntu only. Chrome in a test needs `--no-sandbox` inside bubblewrap.

## Reporting a problem

The factory repository runs its own factory, but issues reported against it are triaged by hand, never queued as they are.
The planner reads the whole issue thread, so the maintainer queues only issues they wrote, locked before labelling, and restates
a reported problem in a new issue. A factory PR here cannot change the running factory (the callers pin a commit of `main`);
what it changes reaches adopters only through a merge the maintainer reviews.
