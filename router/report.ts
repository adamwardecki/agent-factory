// What a stage run did, read from the run and its jobs. Two callers: the router when a report dispatch arrives (the
// run's last job sends one, because workflow_run may not fire for runs GITHUB_TOKEN started), and the sweep, which
// looks the current attempt's run up itself. Anyone with write access can dispatch a report, so it counts only if
// the run it names is this repo's stage run for that stage, issue and attempt. A forged "success" still can't move
// an issue on: decide.ts then checks the stage's real output (a signed brief, PR or review).

import { parseRunTitle, type RunWorkflow } from './config.ts';
import type { RunSnapshot } from './decide.ts';
import type { Report } from './events.ts';
import { classifyFailure, conclusionOf, diagnose, findJob, type RunIdentity } from './failure.ts';
import type { Job } from './github.ts';
import { dig, isStageRun, num, str } from './json.ts';

// The run's result for decide.ts, a function of its jobs (failure.ts): for an agent stage 'success' needs prepare, agent
// and publish to have succeeded. For verify, 'success' and 'failure' are the result of the repo's checks; anything else
// means the run broke before they could tell. The last job is still running when it reports, so its own word stands in
// for its conclusion.
export const conclude = (workflow: RunWorkflow, jobs: readonly Job[], reported?: 'success' | 'failure'): string => conclusionOf(workflow, diagnose(workflow, jobs, reported));

// Who this run is, from GitHub's own record of it: the run's id and attempt number and the commit it was dispatched on.
// The attempt is the one its title names, which the caller has already matched to the issue's.
function identityOf(run: unknown, attempt: string | null): RunIdentity {
  const runId = num(dig(run, 'id'));
  const runAttempt = num(dig(run, 'run_attempt'));
  const sha = str(dig(run, 'head_sha'));
  return {
    attempt: attempt ?? '',
    runId: runId !== null && Number.isInteger(runId) && runId > 0 ? runId : 0,
    runAttempt: runAttempt !== null && Number.isInteger(runAttempt) && runAttempt > 0 ? runAttempt : 1,
    sourceSha: /^[0-9a-f]{40}$/.test(sha) ? sha : '',
  };
}

// null when the run is not a stage run of this repo. completedAt is null while the run is going, unless its last
// job has reported: then the run is as good as finished.
export function runSnapshot(run: unknown, jobs: readonly Job[], repo: string, now: Date, reported?: 'success' | 'failure'): (RunSnapshot & { issue: number }) | null {
  const title = isStageRun(run, repo) ? parseRunTitle(str(dig(run, 'display_title'))) : null;
  if (!title) return null;
  const done = dig(run, 'status') === 'completed';
  // A report counts only from the run's last job: the one that is allowed to still be running, with every job before
  // it finished. A report sent earlier is not about anything that has happened yet. Anyone with write access can
  // dispatch one, and an early forged "failure" must not burn an attempt of a run that is still going.
  const last = title.workflow === 'verify' ? 'report' : 'publish';
  const others = jobs.filter((j) => j.name !== last && !j.name.endsWith(` / ${last}`));
  const reporter = findJob(jobs, last);
  const reportable = reported !== undefined && reporter?.status === 'in_progress' && others.length > 0 && others.every((j) => j.status === 'completed');
  // Jobs can all be finished a moment before the run itself reads completed.
  const finished = done || reportable || (reporter?.status === 'completed' && jobs.every((j) => j.status === 'completed'));
  const identity = identityOf(run, title.attempt);
  const failure = finished ? classifyFailure(title.workflow, jobs, identity, reported) : null;
  return {
    issue: title.issue,
    workflow: title.workflow,
    attempt: title.attempt,
    conclusion: finished ? conclude(title.workflow, jobs, reported) : null,
    url: str(dig(run, 'html_url')),
    completedAt: done ? str(dig(run, 'updated_at')) || now.toISOString() : finished ? now.toISOString() : null,
    identity,
    ...(failure ? { failure } : {}),
  };
}

export function checkReport(r: Report, run: unknown, jobs: readonly Job[], repo: string, now: Date): RunSnapshot | null {
  const s = runSnapshot(run, jobs, repo, now, r.result);
  if (!s || s.workflow !== r.workflow || s.issue !== r.issue || s.attempt !== r.attempt) return null;
  const { issue: _issue, ...snapshot } = s;
  return snapshot;
}
