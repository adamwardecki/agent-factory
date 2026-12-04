// Constants shared by the router, the prepare job and the publish job.

// The identity every factory write comes from: the workflow's GITHUB_TOKEN. No other module names it, so a later App
// mode changes these three values and the token the jobs are handed, nothing else.
export const ROUTER_LOGIN = 'github-actions[bot]';
export const BOT_NAME = 'github-actions[bot]';
export const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

export const STAGES = ['queued', 'waiting', 'planning', 'awaiting-approval', 'building', 'ci', 'in-review', 'fixing', 'ready', 'blocked', 'done'] as const;
export type Stage = (typeof STAGES)[number];

// Stages that occupy a slot. ready and awaiting-approval wait on a person, and waiting waits for a slot.
export const ACTIVE_STAGES: readonly Stage[] = ['planning', 'building', 'ci', 'in-review', 'fixing'];

// The agent stages: each runs Claude in the stage workflow.
export const STAGE_WORKFLOWS = ['plan', 'build', 'review', 'fix'] as const;
export type StageWorkflow = (typeof STAGE_WORKFLOWS)[number];
// Everything the router dispatches: the agent stages, and verify, the factory's own restricted CI.
export const RUN_WORKFLOWS = ['plan', 'build', 'verify', 'review', 'fix'] as const;
export type RunWorkflow = (typeof RUN_WORKFLOWS)[number];

// The workflow each dispatching stage runs, and back.
export const RUNNER_FOR: Partial<Record<Stage, RunWorkflow>> = { planning: 'plan', building: 'build', ci: 'verify', 'in-review': 'review', fixing: 'fix' };
export const STAGE_FOR: Record<RunWorkflow, Stage> = { plan: 'planning', build: 'building', verify: 'ci', review: 'in-review', fix: 'fixing' };

// One caller workflow per repo runs every stage; the stage is an input, and the run-name says which.
export const STAGE_WORKFLOW_FILE = 'factory-stage.yml';
export const STAGE_WORKFLOW_PATH = `.github/workflows/${STAGE_WORKFLOW_FILE}`;
export const ROUTER_WORKFLOW_FILE = 'factory-router.yml';
export const CONFIG_PATH = '.github/factory.json';
// The repository secret holding the AI provider's credential (today a Claude subscription token from `claude setup-token`). The
// name says nothing about the provider. Releases before it read CLAUDE_CODE_OAUTH_TOKEN; a repository keeps using that one until
// `upgrade` re-renders its callers (cli/repo.ts aiSecretRead).
export const AI_SECRET = 'FACTORY_AI_TOKEN';

// A new id on every entry into a stage that runs a workflow: the entry time in base 36, so an issue never sees the
// same id twice, even after /stop and a re-queue. Only the attempt the state names may publish or move the issue on.
export const attemptId = (now: Date): string => now.getTime().toString(36);
export const ATTEMPT = /^[0-9a-z]{1,16}$/;

// The run-name of a stage run. workflow_run payloads and the runs API carry it as display_title.
export const runTitle = (w: RunWorkflow, issue: number, attempt: string) => `factory-${w} #${issue} ${attempt}`;
export function parseRunTitle(title: string): { workflow: RunWorkflow; issue: number; attempt: string } | null {
  const m = /^factory-([a-z]+) #([1-9]\d{0,9}) ([0-9a-z]{1,16})$/.exec(title);
  const workflow = RUN_WORKFLOWS.find((w) => w === m?.[1]);
  return m && workflow ? { workflow, issue: Number(m[2]), attempt: m[3] ?? '' } : null;
}

// The agent job's step that fails when Claude refused the credential before its first model call. The router reads
// its conclusion from the jobs API, which a dispatched report can't fake.
export const CREDENTIAL_STEP = 'Claude refused the credential';
// The step after it, which fails only when the subscription's usage window had run out before the first model call.
export const LIMIT_STEP = 'Claude hit the usage limit';
// The publish job's step that fails only when the publish stopped before its writes were done (a pause, a /stop, a newer
// attempt): the factory doing what it was told, not a failed attempt. Like the two above, the router reads it from the
// jobs API, which a dispatched report can't fake.
export const STOPPED_STEP = 'Publish stopped before it finished';
// The rest of the steps the router classifies a failed run by (router/failure.ts). The names are a contract between the
// reusable workflows and the router: the jobs API lists a composite action as one step under the name given here, and
// a step it does not know is an unclassified failure, which blocks. tests/workflows.test.ts holds both sides to them.
export const FAILURE_STEPS = {
  callerInterface: 'Check the caller interface',
  prepare: 'Prepare the attempt',
  // Fails only when prepare refused to start (a pause, a moved pin, an attempt that is no longer current): no attempt is spent.
  refused: 'Prepare refused to start',
  // Fails only when an installed caller pins another factory commit than the one running: a configuration error that a
  // resume does not cure, so it blocks as environment instead of waiting.
  pinMismatch: 'Installed callers do not match this release',
  // Fails only when the dependency policy rejected the PR head, or a version-2 install that is not frozen (router/dependencies.ts):
  // nothing of the branch ran, and no resume cures it, so it blocks as environment without spending a fix round.
  dependencyChange: 'Dependency change rejected',
  // Fails only when the PR head changed no dependency input itself but the default branch did after it forked: the router
  // sends the issue to the rebase fixer (within maxRebases), spending no fix round.
  dependencyStale: 'Branch is behind a dependency change',
  setupNode: 'Set up Node',
  setupPython: 'Set up Python',
  agentSetup: 'Set up the agent environment',
  headCheck: 'Switch to the PR head the router checked',
  agent: 'Run the agent',
  publish: 'Publish the stage output',
  // Fails only when the agent's output did not meet the stage's contract; nothing was written.
  contract: 'Output failed its contract',
  // The two steps that put a Node able to run the factory's own TypeScript on the job's PATH, before the repository's
  // runtime is set up (verify.yml and setup.yml's environment job). Both fail only for a runtime reason.
  factoryRuntime: 'Set up the factory runtime',
  locateRuntime: 'Locate the factory runtime',
  sandbox: 'Install the sandbox',
  install: 'Install',
  typecheck: 'Typecheck',
  lint: 'Lint',
  test: 'Test',
} as const;

export const LABEL_PREFIX = 'agent:';
export const stageLabel = (s: Stage) => `${LABEL_PREFIX}${s}`;

// Matt Pocock's triage roles. The planner picks exactly one of these three; the publish job sets it.
export const TRIAGE_READY = 'ready-for-agent';
export const TRIAGE_STOP = ['needs-info', 'ready-for-human'] as const;

export const branchFor = (issue: number) => `factory/issue-${issue}`;
export function issueForBranch(branch: string): number | null {
  const m = /^factory\/issue-(\d+)$/.exec(branch);
  return m ? Number(m[1]) : null;
}

export const RETRY_AFTER_MS = 60 * 60 * 1000;
// A stage whose run has not shown up this long after it was entered is dispatched again.
export const DISPATCH_RETRY_AFTER_MS = 10 * 60 * 1000;
export const STUCK_AFTER_MS = 90 * 60 * 1000;
// A stage that has waited this many times in a row (a usage limit, a stopped publish, a refused prepare: each spends no
// attempt) blocks with a reason instead of waiting for ever. At RETRY_AFTER_MS apiece that is a day.
export const MAX_WAITS = 24;
// The run links a state keeps: a run is read only for the current attempt, so older links are only for people.
export const MAX_RUNS = 20;

// The version of the caller workflows' interface: the inputs and secrets they pass. The reusable workflows refuse
// any other, and `upgrade` reads it from a release to tell whether the callers can move there in one step.
export const CALLER_INTERFACE = 1;

// The newest version of the state comment's hidden data. A release reads every version up to it: a state is written with the
// lowest version that can hold what it says (markers.ts versionFor), so a state of an issue that is going well is still version 1,
// one that shows a failure or a wait is version 2, and one that carries an attempt's protocol (router/protocol.ts) is version 3. A
// bridge release reads 1; a release that writes 2 reads 1 and 2; this one reads 1, 2 and 3. `upgrade` reads this line from a
// release, so keep its exact shape.
export const STATE_VERSION = 3;

// FACTORY_DRY_RUN: anything but exactly "0" is a dry run, so a typo fails safe. FACTORY_PAUSED: anything but unset,
// empty or exactly "0" is paused, for the same reason.
export const isDryRun = (v: string | undefined): boolean => v !== '0';
export const isPaused = (v: string | undefined): boolean => v !== undefined && v !== '' && v !== '0';

// A problem in .github/factory.json. The router reports its message on the queued issue, so it names the field.
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}
