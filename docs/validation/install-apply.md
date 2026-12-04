# Validation: applying an installation plan

Task 2.2 of the installation plan (`docs/superpowers/plans/2026-12-01-factory-adoption-2-install.md`) adds `cli/apply-install.ts`: it carries out an `InstallPlan` after rereading every precondition, serialises installs with a lock that is a Git ref, and returns what it completed. See [the architecture design, section 3](../superpowers/specs/2026-11-30-factory-adoption-architecture-design.md).

## Gate status: PENDING (nothing here has been run live)

The unit tests run against the in-memory GitHub of `tests/fake-github.ts`. It was written to answer with the status codes this code relies on, so the tests prove the logic, not that GitHub answers that way. **No live gate below has been run.** Each row stays PENDING until an operator runs it on the designated disposable repository and records the evidence here. A PENDING gate is not a pass. Until gates 1 to 4 pass, treat the install lock as unproven: if GitHub refuses the lock ref, every install that needs to write fails with a diagnostic and writes nothing (it fails closed, it does not install without the lock).

| # | Gate | Status |
| --- | --- | --- |
| 1 | `POST /git/commits` with `parents: []` and the default branch's tree is accepted, and `POST /git/refs` with `ref: refs/factory/install-lock` pointing at that commit is accepted by a token with the CLI's scopes (a ref outside `refs/heads` and `refs/tags`) | PENDING |
| 2 | Creating the same ref again answers 422, and `GET /git/ref/factory/install-lock` (no `heads/`) returns the ref and its commit sha. If GitHub only resolves `heads/` and `tags/` there, the lock must move to `GET /git/matching-refs/factory/install-lock` | PENDING |
| 3 | Creating the lock ref fires no workflow, is not blocked by a ruleset or branch rule that targets all refs, and does not show in the branch list | PENDING |
| 4 | `DELETE /git/refs/factory/install-lock` removes it (204), and the recovery command in the diagnostic, `gh api -X DELETE repos/<repo>/git/refs/factory/install-lock`, works verbatim | PENDING |
| 5 | `POST /pulls` for a head that already has an open PR answers 422, after which `GET /pulls?head=<owner>:factory/install&state=open` returns that PR (the converge path of a competing init) | PENDING |
| 6 | `GET /pulls/{n}` returns `state` and `head.ref`, and `GET /pulls/{n}/files` returns `filename` for each changed path, paged | PENDING |
| 7 | `PUT /contents/{path}` with a stale blob `sha` answers 409 or 422, and without a `sha` for a path that exists answers 422 (both are read as "changed while writing": replan) | PENDING |
| 8 | A branch created at the default branch's commit from the plan (`POST /git/refs` with that sha) is accepted whether or not the default branch has moved on since | PENDING |
| 9 | `gh secret set` reads the value from stdin and never echoes it on failure (an invalid repository, a missing scope); the CLI also scrubs its own copy from any error | PENDING |
| 10 | Two `init` runs started together on a repository with no install converge: one branch, one PR, one `FACTORY_SIGNING_KEY` set once, `FACTORY_DRY_RUN` unchanged if it already existed, and the lock gone afterwards | PENDING |
| 11 | A run killed (Ctrl-C) while it holds the lock leaves the ref; the next run waits its bounded time, stops with the owner, the time and the clear command, and takes nothing over; after the command, init completes | PENDING |
| 12 | An edit to the default branch between plan and apply (a commit by another user) gives status `replan` with no write on the repository, with the CLI's real credential | PENDING |

## What the tests cover

`tests/apply-install.test.ts`:

- A stale plan (default branch moved, dry-run changed, a label now in another case, a reused PR edited or closed) is `replan` with no write at all; an edit that lands mid-run stops at the files operation with no overwrite and the lock released.
- A failure before and after each of the write boundaries (settings, every label, dry-run, signing secret, branch, each file, PR), on a fresh repository and a live one: the rerun completes, sets the signing secret at most once, leaves an existing dry-run value alone, opens exactly one PR, and a further run writes nothing.
- A competing PR created between the last check and the PR request converges on its number if it holds the planned files, and is `replan` (untouched) if it holds anything else. Two concurrent applies converge on one PR and one secret.
- A held lock is never taken over, waiting is bounded, only the owner releases, a replaced lock stops the run, a lock that cannot be released is reported with its clear command, and a run with nothing to write never touches the lock.
- A generated secret is not in the result, its messages, or what `init` throws, including when the host's own error carries it.
- An install branch left without a PR is continued when it holds what the plan writes, and refused (never reset) when it holds anything else.

## Known limits

- Releasing the lock is check-then-delete: the ref is read, compared with the owner's commit, then deleted. The REST API has no conditional ref delete, so between the read and the delete another party could clear the lock and a third create it, and the delete would remove that one. A lock is only ever cleared by its owner or by a person, so this needs a person clearing a lock by hand at the same moment a run finishes; the window is two requests wide and nothing here closes it.
- Acquiring the lock reads the ref back after creating it. If the read-back does not show the owner's own commit (GitHub accepted the create but answers 404, or errors), the run deletes its own ref and stops rather than proceed on a lock it cannot check or release; if an existing lock ref cannot be read, the run stops with the clear command and does not remove it.
- The lock excludes other runs of this CLI, not a person editing settings by hand: such a person is caught by the expected-value rechecks, not by the lock.
- Between rechecking a value and writing it there is a window GitHub gives no condition for (labels, the variable PATCH, the secret). The lock closes it against other installs; the Git ref and contents `sha` preconditions close it for files.
- A plan is stale when the default branch moves at all, even by an unrelated commit; the cost is a replan. A caller (Task 2.3) must bound how many times it replans automatically.
