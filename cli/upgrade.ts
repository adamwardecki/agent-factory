// `upgrade <sha|tag>`: re-renders the callers at a new pin, in a pull request, once the release is known to be safe to move to.
// The release is resolved once (cli/release.ts resolveRelease), the callers and templates come from that commit and not from the
// local clone, and what the upgrade is allowed to do is decided by cli/compatibility.ts from the two releases' manifests and a
// verified look at what is in flight (the control workflow's status report, never unsigned issue comments).
//
// Opening the pull request is not what makes a protocol-incompatible upgrade safe: the plan lists the drain procedure (pause, stop
// each active issue, cancel its runs, wait, merge, doctor while paused, FACTORY_DRY_RUN=1, resume, verify, activate). The command
// never merges, never resumes, never turns live mode on and never rewrites the repository's configuration.

import { ACTIVE_STAGES, CONFIG_PATH, isPaused, STAGE_WORKFLOW_PATH, stageLabel } from '../router/config.ts';
import { CONTROL_ISSUE_VARIABLE } from '../router/control-record.ts';
import { activeStageRuns, baseReport, type ControlReport } from '../router/control-report.ts';
import { branchHead, defaultBranch, GitHubError, openIssuesWithLabel, readRepoFile } from '../router/github.ts';
import { CALLERS, CONTROL_CALLER, callerVars, render } from '../scripts/render-callers.ts';
import { assessCompatibility, type Compatibility, configProblem, releaseAt } from './compatibility.ts';
import { type ControlEnv, fetchControlReport, realControlEnv } from './control.ts';
import { actions, neededActions } from './doctor.ts';
import type { Host } from './host.ts';
import { DRY_RUN_VARIABLE } from './inspect.ts';
import { digest, dryRunOperation, type FilesOperation, type Operation } from './install-plan.ts';
import { resolveRelease } from './release.ts';
import { aiSecretRead, changedFiles, type FileChange, getVariable, openPullFrom, proposeFiles, readCallerPins, readCallers, secretNames, setAiSecret, UPGRADE_BRANCH_PREFIX } from './repo.ts';

// Where the verified look at the repository comes from. By default the control workflow's own status run; a test hands one in.
export type UpgradeDeps = { env?: ControlEnv; report?: (h: Host) => Promise<ControlReport> };

export type UpgradePlan = {
  repo: string;
  // What was asked for, and the one commit it meant.
  ref: string;
  from: { sha: string; version: string; inferred: boolean };
  to: { sha: string; version: string; inferred: boolean };
  compatibility: Compatibility;
  // Anything that stops the upgrade: the compatibility reasons, a configuration the target does not read, a policy that does not
  // admit its pins. Empty means it can be proposed.
  blockers: string[];
  // Allowed, but worth knowing: unresolved diagnostics, states that cannot be shown, the protocol change itself.
  notes: string[];
  // The caller files the pull request would change, and one line each saying what moves.
  files: FileChange[];
  callerDiff: string[];
  // The repository's configuration is never rewritten by an upgrade: this says what it would have to be (or nothing).
  configChanges: string[];
  verification: string;
  // The operations of the plan in the order they are performed: the pull request, then (a drain) the dry-run setting.
  operations: Operation[];
  // What a person does, in order. Nothing in it is done by the upgrade command itself.
  steps: string[];
};

const short = (sha: string) => sha.slice(0, 7);

// A report for a repository whose control caller is not installed (a legacy install): no verified state exists, so it says nothing was
// inspected, and what the CLI can list with its own credential (the active stage runs) is all it holds.
async function unverifiedReport(h: Host, factorySha: string): Promise<ControlReport> {
  const paused = isPaused((await getVariable(h.gh, 'FACTORY_PAUSED')) ?? undefined);
  const facts = { mode: 'status' as const, result: 'unchanged' as const, issue: null, rev: null, commentId: null, paused };
  return { ...baseReport('', h.gh.repo, { factorySha, sourceSha: '0'.repeat(40), runId: 0, runAttempt: 0, facts }), activeRunIds: (await activeStageRuns(h.gh)).map((r) => r.id).sort((a, b) => a - b) };
}

async function lookAtRepository(h: Host, base: string, factorySha: string, deps: UpgradeDeps): Promise<{ report: ControlReport; verified: boolean }> {
  const hasControl = (await readRepoFile(h.gh, `.github/workflows/${CONTROL_CALLER}`, base)) !== null;
  if (!hasControl) return { report: await unverifiedReport(h, factorySha), verified: false };
  if (deps.report) return { report: await deps.report(h), verified: true };
  try {
    return { report: (await fetchControlReport(h, (deps.env ?? realControlEnv()).nonce(), 'status', deps.env ?? realControlEnv())).report, verified: true };
  } catch (err) {
    throw new Error(`no verified status report from the control workflow (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); an upgrade needs one to show that nothing in flight would be stranded. Run \`status\` to see why`);
  }
}

export async function planUpgrade(h: Host, ref: string, deps: UpgradeDeps = {}): Promise<UpgradePlan> {
  // The release is resolved once: a tag or branch becomes a full commit here, and everything after uses the commit.
  const release = await resolveRelease(h, ref, { allowLegacy: true });
  const sha = release.sha;
  const base = await defaultBranch(h.gh);
  const reads = await readCallers(h.gh, base);
  const router = reads.find((r) => r.path.endsWith(`/${CALLERS[0]}`));
  if (router?.problem) throw new Error(`${router.path} uses syntax this CLI does not read, so the callers' pin cannot be shown: ${router.problem}`);
  const pin = router?.pins[0];
  if (!router || !pin) throw new Error(`no pinned caller on ${base}; run init first`);
  if (pin.repository !== h.factory.repo) throw new Error(`the callers pin ${pin.repository}, not ${h.factory.repo}; pass --factory ${pin.repository}`);

  // Every release the installed callers pin, not just the router's: a mixed set is what `upgrade` repairs, so it is not refused, and the
  // target is checked against each of them.
  const pinned = [...new Set(reads.flatMap((r) => r.pins.map((p) => p.sha)))];
  const releases = new Map<string, Awaited<ReturnType<typeof releaseAt>>>();
  for (const s of pinned) releases.set(s, await releaseAt(h.factory, s));
  const from = releases.get(pin.sha);
  if (!from) throw new Error(`no pinned caller on ${base}; run init first`);
  const to = { manifest: release.manifest, inferred: release.inferred === true };

  const { report, verified } = await lookAtRepository(h, base, pin.sha, deps);
  const blockers: string[] = [];
  const notes: string[] = [];
  let requiresDryRun = false;
  const drainable = new Set<string>();
  for (const [s, r] of releases) {
    const a = assessCompatibility(r.manifest, to.manifest, report, { fromSha: s, toSha: sha, activeStagesChecked: !verified });
    for (const b of a.blockers) if (!blockers.includes(b)) blockers.push(b);
    for (const b of a.drainable) drainable.add(b);
    for (const n of a.notes) if (!notes.includes(n)) notes.push(n);
    requiresDryRun ||= a.requiresDryRun;
    if (s !== pin.sha) notes.push(`some callers pin ${short(s)} (${r.manifest.version}); this upgrade moves every caller to ${short(sha)}`);
  }
  if (pinned.length === 1 && pin.sha === sha) notes.push(`the callers already pin ${sha}`);
  if (!verified) {
    // No control caller: nothing signed can be read. Only a step that changes no protocol is allowed, and only while no issue sits in an
    // active stage (labels are the CLI's own read and show where work is, not what it is).
    const active: number[] = [];
    for (const stage of ACTIVE_STAGES) for (const n of await openIssuesWithLabel(h.gh, stageLabel(stage))) if (!active.includes(n)) active.push(n);
    if (active.length > 0) blockers.push(`${active.map((n) => `#${n}`).join(', ')} ${active.length === 1 ? 'is' : 'are'} in an active stage, and this install has no control caller, so its state cannot be verified. Stop ${active.length === 1 ? 'it' : 'them'} (/stop), let the runs end, then upgrade`);
    notes.push(`the control caller is not installed on ${base}, so no signed state was inspected; this upgrade installs it`);
  }
  // The repository's own configuration against what the target reads. An upgrade never rewrites it.
  const configText = await readRepoFile(h.gh, CONFIG_PATH, base);
  const configChanges: string[] = [];
  if (configText !== null) {
    let version: unknown;
    try {
      version = (JSON.parse(configText) as { version?: unknown }).version;
    } catch {
      version = undefined;
    }
    const problem = typeof version === 'number' ? configProblem(version, to.manifest) : null;
    if (problem) {
      blockers.push(problem);
      configChanges.push(problem);
    }
  }

  // The files the target release declares (a release from before setup verification has no setup caller).
  const vars = callerVars(h.factory.repo, sha, /^\s+- cron: '([^']+)'\s*$/m.exec(router.text ?? '')?.[1] ?? '*/30 * * * *');
  const files: FileChange[] = [];
  for (const name of to.manifest.callers) {
    const template = release.templates[name];
    if (template === undefined) throw new Error(`${h.factory.repo}@${sha} has no templates/${name}`);
    files.push({ path: `.github/workflows/${name}`, content: render(template, vars) });
  }
  const changed = await changedFiles(h.gh, base, files);

  // The AI credential's secret name, before and after (releases from before the rename read CLAUDE_CODE_OAUTH_TOKEN). The callers
  // switch the moment the pull request merges, and a secret's value cannot be copied, so the new one has to exist first.
  const fromSecret = aiSecretRead(reads.find((r) => r.path === STAGE_WORKFLOW_PATH)?.text ?? null);
  const toSecret = aiSecretRead(files.find((f) => f.path === STAGE_WORKFLOW_PATH)?.content ?? null);
  if (fromSecret !== toSecret) {
    const renamed = `the callers at ${short(sha)} read the AI credential from the secret ${toSecret}, not ${fromSecret}`;
    try {
      if ((await secretNames(h.gh)).includes(toSecret)) notes.push(`${renamed}; ${toSecret} is set. Delete ${fromSecret} after the merge`);
      else blockers.push(`${renamed}, and ${toSecret} is not set. A secret's value cannot be copied: set it first (${setAiSecret(toSecret, h.gh.repo)}), run upgrade again, and delete ${fromSecret} after the merge`);
    } catch (err) {
      if (!(err instanceof GitHubError) || (err.status !== 403 && err.status !== 404)) throw err;
      notes.push(`${renamed}, and the repository's secrets could not be read: set ${toSecret} before merging (${setAiSecret(toSecret, h.gh.repo)}), or every stage fails without a credential`);
    }
  }

  // The policy against the pins this upgrade would install: refused where it admits today's and not tomorrow's.
  try {
    for (const f of (await actions(h, await neededActions(h, files.flatMap((f) => readCallerPins(f.content))))).filter((x) => !/made by GitHub/.test(x.message))) {
      if (f.level === 'error') blockers.push(`the allowed-actions policy would not admit what ${short(sha)} pins: ${f.message.replace(/^the allowed-actions policy /, '')}`);
      else if (f.level === 'info') notes.push(f.message);
    }
  } catch (err) {
    // The policy needs administration access to read. Unreadable is unresolved, not refused: a note, as doctor's `info` is.
    if (!(err instanceof GitHubError) || (err.status !== 403 && err.status !== 404)) throw err;
    notes.push(`the repository's allowed-actions policy could not be read (${err.message.split('\n')[0]}), so whether it admits what ${short(sha)} pins is unresolved`);
  }

  const callerDiff = changed.map((f) => {
    const was = reads.find((r) => r.path === f.path);
    const wasShas = [...new Set((was?.pins ?? []).map((p) => short(p.sha)))];
    return was?.text == null ? `${f.path}: added at ${short(sha)}` : `${f.path}: ${wasShas.length === 0 ? 'rewritten' : `${wasShas.join(', ')} -> ${short(sha)}`}`;
  });

  const dryRun = await getVariable(h.gh, DRY_RUN_VARIABLE);
  const operations: Operation[] = [];
  const existing = await openPullFrom(h.gh, `${UPGRADE_BRANCH_PREFIX}${short(sha)}`);
  if (changed.length > 0) {
    const baseSha = (await branchHead(h.gh, base)) ?? '';
    const digests = Object.fromEntries(files.map((f) => [f.path, digest(reads.find((r) => r.path === f.path)?.text ?? null)]));
    const op: FilesOperation = {
      kind: 'files',
      key: `files:${UPGRADE_BRANCH_PREFIX}${short(sha)}`,
      summary: existing === null ? `open a pull request moving ${changed.map((f) => f.path.split('/').pop()).join(', ')} to ${short(sha)}` : `upgrade PR #${existing} is already open`,
      branch: `${UPGRADE_BRANCH_PREFIX}${short(sha)}`,
      title: `Upgrade the agent factory to ${short(sha)}`,
      body: '',
      pr: existing,
      files: existing === null ? changed : [],
      expected: { baseBranch: base, baseSha, pr: existing, files: digests, prFiles: null },
    };
    operations.push(op);
  }
  if (requiresDryRun) operations.push(dryRunOperation(dryRun, `after the merge and the post-merge doctor, set ${DRY_RUN_VARIABLE}=1 (a command of yours: \`set-dry-run\`), so the resume runs setup verification before the factory works`));

  const verification = `setup verification binds to the factory commit: after the merge the readiness is verification-required (and activation is not offered) until \`verify-setup\` has run against ${short(sha)}; ordinary issue handling is not stopped by that`;
  const open = `upgrade ${ref}: opens the pull request, once nothing above blocks it (a command that already opened it says so, and reuses it)`;
  const stopWho = report.issues.filter((i) => i.state?.attempt && ACTIVE_STAGES.includes(i.state.stage)).map((i) => `#${i.number}`).join(', ') || 'each one that is working';
  const drainSteps = [
    'pause --cancel-active: pauses (the variable, then the signed record) and cancels the factory runs it can verify as its own',
    `stop each active issue: comment /stop on ${stopWho}; a paused attempt is not expected to finish by itself`,
    'wait until `status` shows no active factory runs: cancelling asks, it does not wait',
    open,
    `review and merge the upgrade pull request (${changed.length === 0 ? 'there is nothing to change' : `from ${UPGRADE_BRANCH_PREFIX}${short(sha)}`}); keep the factory paused`,
    'run `doctor --status` while it is still paused: it reads the merged callers, the signed state and the runs against the new release',
    `set-dry-run: sets ${DRY_RUN_VARIABLE}=1 (the reviewed operation above; it never sets 0 and never resumes)`,
    'resume: it rechecks the installed callers, the signed state and that the runs ended, and refuses if an active attempt belongs to an incompatible protocol; the factory then runs as a dry run',
    'verify-setup: setup verification (it refuses to start while paused)',
    `activate separately, when it passes: gh variable set ${DRY_RUN_VARIABLE} --body 0 --repo ${h.gh.repo}`,
    'an issue that was stopped stays stopped: re-add its label or /retry it, once, when you want it to run again',
  ];
  const plainSteps = [
    `review and merge the upgrade pull request${changed.length === 0 ? ' (there is nothing to change)' : ''}`,
    'run `doctor`: it reads the merged callers',
    'run `verify-setup`: the verification is bound to the factory commit and must be repeated for the new one',
  ];
  // What no drain cures (a version gap, a missing bridge, a state the target cannot read, a configuration or a policy) leaves nothing to
  // follow. Blockers only the drain cures keep its steps in view: that is when the person needs them.
  const uncured = blockers.filter((b) => !drainable.has(b));
  const steps = uncured.length > 0 ? [] : requiresDryRun ? drainSteps : blockers.length > 0 ? ['wait until `status` shows no active factory runs (or `pause --cancel-active` and wait), then run `upgrade` again'] : plainSteps;
  return {
    repo: h.gh.repo,
    ref,
    from: { sha: pin.sha, version: from.manifest.version, inferred: from.inferred },
    to: { sha, version: to.manifest.version, inferred: to.inferred },
    compatibility: { allowed: blockers.length === 0, reasons: blockers, requiresDryRun },
    blockers,
    notes,
    files: changed,
    callerDiff,
    configChanges,
    verification,
    operations,
    steps,
  };
}

// The plan in words, for a person to read before anything is opened.
export function describeUpgrade(plan: UpgradePlan): string[] {
  const label = (r: UpgradePlan['from']) => `${r.version}${r.inferred ? ' (inferred: it has no release.json)' : ''}`;
  const lines = [`Repository: ${plan.repo}`, `From ${short(plan.from.sha)} ${label(plan.from)} to ${short(plan.to.sha)} ${label(plan.to)}${plan.ref === plan.to.sha ? '' : ` (${plan.ref} resolved once to ${plan.to.sha})`}`];
  lines.push(plan.blockers.length === 0 ? `Compatibility: allowed${plan.compatibility.requiresDryRun ? ' (a protocol change: it needs the drain procedure and the dry-run transition)' : ''}` : 'Compatibility: refused');
  for (const b of plan.blockers) lines.push(`  x ${b}`);
  for (const n of plan.notes) lines.push(`  ! ${n}`);
  lines.push(plan.callerDiff.length === 0 ? 'Callers: no file changes' : 'Callers:', ...plan.callerDiff.map((d) => `  ${d}`));
  lines.push(plan.configChanges.length === 0 ? 'Configuration: nothing is rewritten, and nothing needs to change' : 'Configuration: nothing is rewritten, and it needs a change of yours:', ...plan.configChanges.map((c) => `  ${c}`));
  lines.push(`Verification: ${plan.verification}`);
  if (plan.steps.length > 0) lines.push('Then, in this order (none of it is done by this command):', ...plan.steps.map((s, i) => `  ${i + 1}. ${s}`));
  return lines;
}

// The upgrade was refused: the message is the reasons, and the plan holds the rest of what was worked out.
export class UpgradeRefused extends Error {
  readonly plan: UpgradePlan;
  constructor(plan: UpgradePlan) {
    super(`${plan.blockers.join('\n')}\nnothing was changed`);
    this.name = 'UpgradeRefused';
    this.plan = plan;
  }
}

export async function upgrade(h: Host, ref: string, deps: UpgradeDeps = {}): Promise<{ pr: number | null; message: string; plan: UpgradePlan }> {
  const plan = await planUpgrade(h, ref, deps);
  if (plan.blockers.length > 0) throw new UpgradeRefused(plan);
  const sha = plan.to.sha;
  if (plan.files.length === 0) return { pr: null, message: plan.from.sha === sha ? `the callers already pin ${sha}` : `the callers already match ${sha}`, plan };
  const files = plan.operations.find((o): o is FilesOperation => o.kind === 'files');
  const resolved = plan.ref === sha ? '' : ` (${plan.ref})`;
  const body = [
    `Moves the agent factory's callers from \`${plan.from.sha}\` (${plan.from.version}) to \`${sha}\`${resolved} (${plan.to.version}, ${h.factory.repo}). Generated by \`cli/factory.ts upgrade\`.`,
    '',
    ...plan.callerDiff.map((d) => `- ${d}`),
    '',
    plan.compatibility.requiresDryRun
      ? 'This changes the protocol. Opening this pull request is not enough to make merging it safe: pause, stop each active issue, cancel its runs and wait for them to end before merging, keep the factory paused through the merge and `doctor --status`, then `set-dry-run`, `resume` and `verify-setup`. The factory never resumes itself.'
      : 'Merging changes the pin only; setup verification is bound to the commit and has to be run again.',
    '',
    'Read the release\'s changelog before merging.',
  ].join('\n');
  const r = await proposeFiles(h.gh, files?.branch ?? `${UPGRADE_BRANCH_PREFIX}${short(sha)}`, plan.files, `Upgrade the agent factory to ${short(sha)}`, body);
  // The control caller arrives with this PR; the record it writes can only be created after the merge.
  const control = (await getVariable(h.gh, CONTROL_ISSUE_VARIABLE)) === null ? '; once it is merged, run init again to create the control record' : '';
  return { pr: r.pr, message: `${r.created ? `opened upgrade PR #${r.pr}` : `upgrade PR #${r.pr} is already open`}${control}`, plan };
}
