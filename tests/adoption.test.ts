// The adopter journey, end to end, through the fakes the rest of the suite already uses. No GitHub call, no model usage.
//
// What each part of the journey is driven through (the journey cannot be one continuous run on one fake: no fake models
// GitHub's scheduler, the model or the signing key, so each part is driven at the nearest real function boundary and the
// parts are tied together by what they hand on):
//   1. Install: the CLI's own `main(['init', '--yes', ...])` against a bare in-memory repository and a fake factory. One PR,
//      an idempotent rerun, a merge, doctor. The merged callers are compared with tests/cli-fixtures.ts `installed()`, which
//      every later world starts from, so those worlds are what an install leaves and not a second statement of it.
//   2. Readiness: `main(['verify-setup', ...])` against tests/setup-world.ts, whose reports are built by the factory's own
//      buildSetupReport. A failed baseline (verification-failed), a fix merged on the default branch, a repaired run
//      (ready-dry-run). The CLI never writes FACTORY_DRY_RUN; the person's `gh variable set` is the test's one variable write.
//   3. One reviewed PR: router/decide.ts's pure decisions (queued, planning, building, ci, in-review, ready), driven with the
//      repository's real parsed configuration for risky paths and limits. The GitHub writes those decisions would become are
//      not made here: the router's apply loop is exercised separately in step 5, and no model writes a plan or a review.
//   4. Final status: the state the decisions produced is signed and posted on an issue in tests/control-world.ts, and
//      `factory status` reads it back through the verified report, as it would for a real issue.
//   5. Pause, stop, retry: `main(['pause'|'resume'])` against the control world (variable, dispatch and report, with the
//      signed record's verification simulated by the world), and `applyActions` / `guardPublication` against
//      tests/guard-fixtures.ts, where the control record is injected (its reader is covered by tests/control-record.test.ts).
//      So "pause stops the next write" is proven at the real guard, and "the CLI's pause is what sets that record" is the
//      fakes' agreement, not a platform observation.
// What this does not show: how GitHub, the sandbox or Claude behave. Most live gates are still PENDING
// (docs/validation/adoption-release.md).
//
// The last tests check the documentation against the code: the commands and flags the docs name against the CLI's usage text,
// the capabilities and versions against release.json, and the runbook's failure codes and recovery texts against router/failure.ts
// and router/setup-verification.ts, and the PENDING index against the validation files it was generated from.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { doctor } from '../cli/doctor.ts';
import { main } from '../cli/factory.ts';
import { assessReadiness, type Io } from '../cli/verify-setup.ts';
import { createAuthority } from '../router/authority.ts';
import { readCallerPins } from '../router/caller-pins.ts';
import { attemptId, FAILURE_STEPS as S, type Stage } from '../router/config.ts';
import { ControlBlocked } from '../router/control.ts';
import { type Action, type Ctx, decideEvent, type IssueSnapshot, next, type PullSnapshot, type RunSnapshot, sweep } from '../router/decide.ts';
import { failureOf, RECOVERY_ACTIONS, RECOVERY_TEXT, type RunIdentity } from '../router/failure.ts';
import { BLOCK_REASONS, COMMANDS, type FactoryState } from '../router/markers.ts';
import { type Apply, applyActions, guardPublication } from '../router/mutations.ts';
import { newAttemptProtocol } from '../router/protocol.ts';
import { parseReleaseManifest } from '../router/release-manifest.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import type { Loaded } from '../router/snapshot.ts';
import { projectStatus, renderStatus } from '../router/status.ts';
import { CALLERS } from '../scripts/render-callers.ts';
import { factoryWith, installed, merge, messages, PIN } from './cli-fixtures.ts';
import { controlWorld } from './control-world.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { ATTEMPT, controls, world as guardWorld, ISSUE, NOT_PAUSED, PAUSED, SHA, state, stateComment } from './guard-fixtures.ts';
import { setupWorld } from './setup-world.ts';

const root = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const FLAGS = ['--repo', 'o/app', '--factory', 'o/agent-factory'];
const MIN = 60_000;

async function cli(args: string[], hostFor: Parameters<typeof main>[1], env?: Parameters<typeof main>[3], io?: Io): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const code = await main([...args, ...FLAGS], hostFor, (l) => out.push(l), env, io);
  return { code, text: out.join('\n') };
}

// ---- the journey ------------------------------------------------------------------------------------------------------------

test('adopter journey survives failure and retry', async () => {
  // 1. Install: one installation PR, an idempotent rerun, a merge, and a doctor with no error.
  const bare = fake(fakeRepo(), factoryWith());
  const install = ['init', '--yes', '--ref', PIN, '--queue', 'alice', '--test', 'npm test'];
  const first = await cli(install, () => bare.host);
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /^incomplete: install PR #100 is open/m, 'a pending install PR is an incomplete state, not a success');
  assert.equal(bare.repo.pulls.length, 1, 'exactly one installation PR');
  assert.equal(bare.repo.pulls[0]?.head, 'factory/install');
  assert.doesNotMatch(first.text, /--body 0|go live/, 'nothing says how to go live before setup is verified');
  assert.equal(bare.repo.variables.get('FACTORY_DRY_RUN'), '1', 'a new install is in dry run');
  const written = bare.writes.length;
  const again = await cli(install, () => bare.host);
  assert.equal(again.code, 0, again.text);
  assert.equal(bare.writes.length, written, 'a rerun writes nothing');
  assert.equal(bare.repo.pulls.length, 1, 'and opens no second PR');
  const branch = bare.repo.branches.get('factory/install');
  for (const n of CALLERS) {
    const pins = readCallerPins(branch?.get(`.github/workflows/${n}`) ?? '');
    assert.ok(pins.length > 0 && pins.every((p) => p.sha === PIN), `${n} pins the full release commit, no tag or branch`);
  }
  merge(bare);
  bare.repo.secrets.set('FACTORY_AI_TOKEN', '***');
  assert.equal(messages(await doctor(bare.host), 'error'), '', 'doctor is clean once the PR is merged and the credential set');

  // The world every later step starts from is what that install left: the same callers, the same configuration.
  const left = installed().repo.branches.get('main');
  const merged = bare.repo.branches.get('main');
  for (const n of CALLERS) assert.equal(left?.get(`.github/workflows/${n}`), merged?.get(`.github/workflows/${n}`), `${n} is what init writes`);
  // (init spells an unset toolchain as an empty object; the configuration both parse to is the same.)
  assert.deepEqual(parseRepoConfig(JSON.parse(left?.get('.github/factory.json') ?? 'null')), parseRepoConfig(JSON.parse(merged?.get('.github/factory.json') ?? 'null')));

  // 2. A failed baseline, then a repaired one. Verification never touches FACTORY_DRY_RUN.
  let dispatched = 0;
  const w = setupWorld({
    plan: () => (dispatched++ === 0 ? { results: { environment: 'failure', probe: 'success' }, jobs: [{ name: 'setup / environment', conclusion: 'failure', status: 'completed', steps: [{ name: S.test, conclusion: 'failure' }] }] } : {}),
  });
  const verify = ['verify-setup', '--allow-model-usage'];
  const failed = await cli(verify, () => w.host, w.env);
  assert.equal(failed.code, 1, failed.text);
  assert.match(failed.text, /The model probe sends one minimal request per distinct configured model|sends one minimal request per configured model/, 'the usage is disclosed before the dispatch');
  assert.match(failed.text, /readiness: verification-failed/);
  assert.match(failed.text, /tests-failed/);
  assert.doesNotMatch(failed.text, /--body 0/, 'a failed verification offers no way to go live');
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  // Someone fixes the default branch and merges. The old failure says nothing about the new commit.
  w.moveHead('d'.repeat(40), (files) => files.set('src/fixed.txt', 'the baseline passes now\n'));
  assert.equal((await assessReadiness(w.host, w.env)).readiness, 'verification-required', 'a new commit is not covered by the failed run');
  const repaired = await cli(verify, () => w.host, w.env);
  assert.equal(repaired.code, 0, repaired.text);
  assert.match(repaired.text, /readiness: ready-dry-run/);
  assert.equal(dispatched, 2);
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '1', 'ready is not live: verification never activates');
  assert.deepEqual(w.f.writes.filter((x) => /variables/.test(x)), [], 'the CLI wrote no variable at any point');

  // Activation is the person's own, explicit step (`gh variable set FACTORY_DRY_RUN --body 0`).
  assert.match(repaired.text, /gh variable set FACTORY_DRY_RUN --body 0 --repo o\/app/);
  w.f.repo.variables.set('FACTORY_DRY_RUN', '0');
  assert.equal((await assessReadiness(w.host, w.env)).readiness, 'ready-active');

  // 3. One reviewed PR through the router's decision core, with the repository's own parsed configuration.
  const config = parseRepoConfig(JSON.parse(merged?.get('.github/factory.json') ?? 'null'));
  const authority = createAuthority(config.roles, async () => null);
  const start = Date.parse('2026-12-03T09:00:00.000Z');
  let clock = start;
  // Each decision happens a minute after the last, so every attempt id (a time) is different.
  const ctx = (): Ctx => {
    clock += MIN;
    return context(new Date(clock));
  };
  const context = (now: Date): Ctx => ({ now, risky: config.riskyPaths, limits: config.limits, can: (role, login) => authority.known(role, login), fallbackReviewer: authority.reviewer, defaultBranch: 'main', reserved: 0, protocol: newAttemptProtocol(PIN) });
  const HEAD = 'head-of-factory/issue-7'; // the head the fake GitHub reports for the issue's branch (step 4 reads it back)
  let issue: IssueSnapshot = { number: 7, state: null, retiredKey: false, labels: [], queuedBy: null, brief: null, pr: null, review: null, lastCommand: null, lastChangesRequested: null, lastRun: null };
  const trail: { stages: Stage[]; dispatches: string[]; ready: Action[] } = { stages: [], dispatches: [], ready: [] };
  const take = (actions: Action[]): void => {
    for (const a of actions) {
      if (a.kind === 'save') {
        issue = { ...issue, state: a.state };
        trail.stages.push(a.state.stage);
      }
      if (a.kind === 'dispatch') trail.dispatches.push(a.workflow);
      if (a.kind === 'pr-ready') trail.ready.push(a);
    }
  };
  const attempt = () => issue.state?.attempt ?? '';
  const pull = (over: Partial<PullSnapshot> = {}): PullSnapshot => ({ number: 51, headSha: HEAD, open: true, draft: true, conflicting: false, files: ['src/feature.ts'], signed: true, attempt: attempt(), base: 'main', ...over });
  const run = (workflow: RunSnapshot['workflow']): RunSnapshot => ({ workflow, attempt: attempt(), conclusion: 'success', url: `https://github.com/o/app/actions/runs/${trail.stages.length}`, completedAt: new Date(clock).toISOString() });

  take(decideEvent({ kind: 'queued', issue: 7, actor: 'alice' }, issue, ctx()));
  take(next([issue], ctx()));
  assert.equal(issue.state?.stage, 'planning');
  issue = { ...issue, labels: ['ready-for-agent'], brief: { id: 900, touches: ['src/feature.ts'], at: new Date(clock).toISOString(), attempt: attempt() } };
  take(decideEvent({ kind: 'run-finished', issue: 7, run: run('plan') }, issue, ctx()));
  assert.equal(issue.state?.stage, 'building', 'a plan on safe paths goes straight to building');
  issue = { ...issue, pr: pull() };
  take(decideEvent({ kind: 'run-finished', issue: 7, run: run('build') }, issue, ctx()));
  assert.equal(issue.state?.stage, 'ci');
  take(decideEvent({ kind: 'run-finished', issue: 7, run: run('verify') }, issue, ctx()));
  assert.equal(issue.state?.stage, 'in-review');
  issue = { ...issue, review: { blocking: 0, at: new Date(clock).toISOString(), sha: HEAD, attempt: attempt() } };
  take(decideEvent({ kind: 'run-finished', issue: 7, run: run('review') }, issue, ctx()));
  assert.deepEqual(trail.stages, ['queued', 'planning', 'building', 'ci', 'in-review', 'ready']);
  assert.deepEqual(trail.dispatches, ['plan', 'build', 'verify', 'review']);
  assert.equal(trail.ready.length, 1, 'exactly one PR is made ready, for review by a person');
  assert.equal(trail.ready[0]?.kind === 'pr-ready' ? trail.ready[0].reviewer : null, 'alice');
  const readyState = issue.state as FactoryState;
  assert.equal(readyState.verifiedSha, HEAD, 'ready is a claim about one commit');

  // 4. The final status says the factory's checks passed and does not claim the PR may be merged.
  const view = renderStatus(projectStatus(readyState, HEAD), 'text');
  assert.match(view, /^Factory checks passed/);
  assert.match(view, /merge requirements.*not assessed/i);
  assert.doesNotMatch(view, /mergeable|eligible to merge|safe to merge|can be merged|ready to merge/i);
  const cw = controlWorld({
    change: (f) => {
      f.repo.branches.set('factory/issue-7', new Map());
      f.repo.issues.push({ number: 7, labels: ['agent:ready'], author: 'alice', thread: [stateComment(readyState, 7)] });
    },
  });
  const status = await cli(['status', '--issue', '7'], () => cw.host, cw.env);
  assert.equal(status.code, 0, status.text);
  assert.match(status.text, /Factory checks passed/);
  assert.match(status.text, /merge requirements.*not assessed/i);
  assert.doesNotMatch(status.text, /mergeable|eligible to merge|safe to merge|can be merged|ready to merge/i);
  // A push to the PR makes the claim stop covering it.
  assert.doesNotMatch(renderStatus(projectStatus(readyState, 'a-newer-head'), 'text'), /^Factory checks passed/);

  // 5a. Pause stops further writes. The router's apply loop runs against the real guard; the signed record is injected, and
  // the CLI's `pause` is what makes it exist (the control world's confirmation).
  let paused = false;
  const gw = guardWorld(state('queued', { attempt: undefined }));
  const control = controls(gw, () => (paused ? PAUSED : NOT_PAUSED));
  const apply: Apply = { ref: 'main', dry: false, control: control.deps, factorySha: SHA };
  const snapshot = (st: FactoryState, labels: string[] = []): IssueSnapshot => ({ number: ISSUE, state: st, retiredKey: false, labels, queuedBy: { login: 'alice', at: st.since }, brief: null, pr: null, review: null, lastCommand: null, lastChangesRequested: null, lastRun: null });
  const loadedOf = (s: IssueSnapshot): Map<number, Loaded> => new Map([[s.number, { snap: s, stateCommentId: null, prNodeId: 'PR_node', newerState: false }]]);
  const queued = snapshot(state('queued', { attempt: undefined }), ['agent:queued']);
  const started = next([queued], ctx());
  assert.deepEqual(await applyActions(apply, loadedOf(queued), started), [], 'while the factory is not paused the router writes');
  assert.ok(gw.writes.length > 0);

  const pausing = await cli(['pause'], () => cw.host, cw.env);
  assert.equal(pausing.code, 0, pausing.text);
  assert.match(pausing.text, /^confirmed: /m);
  assert.equal(cw.f.repo.variables.get('FACTORY_PAUSED'), '1');
  paused = true; // the record the control workflow signed
  const before = gw.writes.length;
  const planning = snapshot(state('planning'), []);
  const blocked = await applyActions(apply, loadedOf(planning), decideEvent({ kind: 'run-finished', issue: ISSUE, run: { workflow: 'plan', attempt: ATTEMPT, conclusion: 'success', url: 'https://github.com/o/app/actions/runs/1', completedAt: new Date(clock).toISOString() } }, { ...planning, brief: { id: 1, touches: ['src/a.ts'], at: new Date(clock).toISOString(), attempt: ATTEMPT }, labels: ['ready-for-agent'] }, ctx()));
  assert.deepEqual(blocked.map((b) => b.reason), ['paused']);
  assert.equal(gw.writes.length, before, 'a paused factory makes no further write');
  await assert.rejects(guardPublication({ stage: 'plan', issue: ISSUE, attempt: ATTEMPT, baseSha: 'b'.repeat(40), branchSha: null, gatedSha: null, pr: null, fixReason: null, defaultBranch: 'main', factorySha: SHA, preparedSha: SHA, outputVersion: 1, runId: '9', runAttempt: 1 }, control.deps), (e: unknown) => e instanceof ControlBlocked && e.reason === 'paused');

  // 5b. A stopped attempt is never resurrected; an explicit retry is a new attempt. /stop works while paused.
  const building = { ...issue, number: 8, state: { stage: 'building', since: new Date(clock).toISOString(), round: 0, attempts: 0, runs: [], attempt: attemptId(new Date(clock)), protocol: newAttemptProtocol(PIN) } satisfies FactoryState };
  const old = building.state.attempt;
  const stopped = decideEvent({ kind: 'command', issue: 8, command: 'stop', actor: 'alice' }, building, ctx());
  const blockedState = stopped.flatMap((a) => (a.kind === 'save' ? [a.state] : []))[0];
  assert.equal(blockedState?.stage, 'blocked');
  assert.equal(blockedState?.blockedFor, 'stop');
  assert.ok(stopped.some((a) => a.kind === 'cancel' && a.attempt === old), 'its run is cancelled');
  const afterStop: IssueSnapshot = { ...building, state: blockedState ?? null };
  assert.deepEqual(decideEvent({ kind: 'run-finished', issue: 8, run: { workflow: 'build', attempt: old, conclusion: 'success', url: 'https://github.com/o/app/actions/runs/77', completedAt: new Date(clock).toISOString() } }, afterStop, ctx()), [], 'a late report of the stopped attempt changes nothing');
  assert.deepEqual(sweep([afterStop], ctx()).filter((a) => a.kind === 'dispatch'), [], 'a sweep never restarts a stopped issue');
  // The publisher of the old attempt is refused by the guard, whatever the pause says.
  const sw = guardWorld(blockedState ?? state('blocked'), {});
  const oldInput = { stage: 'build' as const, issue: ISSUE, attempt: old ?? '', baseSha: 'b'.repeat(40), branchSha: null, gatedSha: null, pr: null, fixReason: null, defaultBranch: 'main', factorySha: SHA, preparedSha: SHA, outputVersion: 1 as const, runId: '9', runAttempt: 1 };
  await assert.rejects(guardPublication(oldInput, controls(sw, NOT_PAUSED).deps), (e: unknown) => e instanceof ControlBlocked && e.reason === 'stale-attempt');

  // Resume removes the pause and nothing else: the stopped issue stays stopped, and the dry-run setting is untouched.
  const dry = cw.f.repo.variables.get('FACTORY_DRY_RUN');
  const resumed = await cli(['resume'], () => cw.host, cw.env);
  assert.equal(resumed.code, 0, resumed.text);
  assert.equal(cw.f.repo.variables.has('FACTORY_PAUSED'), false);
  assert.equal(cw.f.repo.variables.get('FACTORY_DRY_RUN'), dry);
  assert.deepEqual(sweep([afterStop], ctx()).filter((a) => a.kind === 'dispatch'), [], 'resume does not resurrect it');

  // Only an explicit /retry starts it again, as a NEW attempt that the old one cannot publish under.
  const retried = decideEvent({ kind: 'command', issue: 8, command: 'retry', actor: 'alice' }, afterStop, ctx());
  const dispatch = retried.find((a) => a.kind === 'dispatch');
  assert.ok(dispatch && dispatch.kind === 'dispatch');
  assert.notEqual(dispatch.attempt, old, 'a retry creates a new attempt');
  const fresh = retried.flatMap((a) => (a.kind === 'save' ? [a.state] : []))[0];
  assert.equal(fresh?.attempt, dispatch.attempt);
  assert.equal(fresh?.stage, 'building');
  const rw = guardWorld(fresh ?? state('building'), {});
  await assert.rejects(guardPublication(oldInput, controls(rw, NOT_PAUSED).deps), (e: unknown) => e instanceof ControlBlocked && e.reason === 'stale-attempt', 'the old attempt still cannot publish');
  assert.deepEqual(retried.filter((a) => a.kind === 'save' && a.state.stage !== 'building'), []);
  // A reviewed PR was never merged by the factory: nothing in the journey wrote a merge.
  assert.ok(![...bare.writes, ...w.f.writes, ...gw.writes, ...cw.f.writes].some((x) => /\/merge\b/.test(x)));
});

// ---- the documentation matches the code ------------------------------------------------------------------------------------

const DOCS = ['README.md', 'CHANGELOG.md', 'docs/quick-start.md', 'docs/configuration.md', 'docs/runbook.md', 'docs/security.md'];
const usage = async (): Promise<string> => {
  const out: string[] = [];
  assert.equal(await main(['--help'], () => fake().host, (l) => out.push(l)), 0);
  return out.join('\n');
};
const collapse = (s: string): string => s.replace(/\s+/g, ' ');

test('the documented CLI commands and flags exist in the usage text', async () => {
  const text = await usage();
  const firstLine = text.split('\n')[0] ?? '';
  const names = firstLine
    .replace(/<sha\|tag>/g, 'RELEASE')
    .replace(/<n>/g, 'N')
    .match(/<([^>]+)> --repo/)?.[1]
    ?.split('|')
    .map((c) => c.trim().split(/\s+/)[0] ?? '');
  assert.ok(names && names.length >= 9, firstLine);
  const commands = new Set(names);
  assert.deepEqual([...commands].sort(), ['doctor', 'init', 'pause', 'resume', 'rotate-key', 'set-dry-run', 'status', 'upgrade', 'verify-setup']);
  const invoke = /(?:"\$FACTORY"|\$FACTORY|factory\.mjs|cli\/factory\.ts)[ \t]+([a-z][a-z-]*)([^\n`|]*)/g;
  let seen = 0;
  for (const file of DOCS) {
    const doc = read(file);
    for (const m of doc.matchAll(invoke)) {
      const [, name = '', rest = ''] = m;
      if (name === '--help') continue;
      assert.ok(commands.has(name), `${file}: \`${name}\` is not a factory command`);
      for (const flag of rest.match(/--[a-z][a-z-]*/g) ?? []) assert.ok(text.includes(flag), `${file}: ${name} ${flag} is not in the usage text`);
      seen++;
    }
  }
  assert.ok(seen >= 15, `only ${seen} invocations were checked`);
  // The README's command table names each command (init is described above it) with flags the usage text has.
  const table = read('README.md').split('\n').filter((l) => /^\| `[a-z]/.test(l));
  const cells = table.flatMap((l) => (l.split(/(?<!\\)\|/)[1] ?? '').match(/`[^`]+`/g) ?? []).map((c) => c.slice(1, -1).replaceAll('\\|', '|'));
  assert.ok(cells.length >= 8);
  for (const cell of cells) {
    assert.ok(commands.has(cell.split(/\s+/)[0] ?? ''), `README table: ${cell}`);
    for (const flag of cell.match(/--[a-z][a-z-]*/g) ?? []) assert.ok(text.includes(flag), `README table: ${flag}`);
  }
  const tabled = new Set(cells.map((c) => c.split(/\s+/)[0]));
  for (const c of commands) assert.ok(c === 'init' || tabled.has(c), `the README table omits ${c}`);
  assert.match(read('README.md'), /`init --yes`|`--yes`/);
  // Every command the usage text offers is described somewhere an adopter reads.
  const guide = DOCS.map(read).join('\n');
  for (const c of commands) assert.ok(guide.includes(`\`${c}`) || guide.includes(` ${c} `), `no doc mentions ${c}`);
});

test('the documented slash commands are the ones the router reads, and each is documented', () => {
  const guide = read('docs/quick-start.md');
  const mentioned = new Set([...DOCS.map(read).join('\n').matchAll(/`\/([a-z]+)`/g)].map((m) => m[1]));
  assert.deepEqual([...mentioned].sort(), [...COMMANDS].sort());
  for (const c of COMMANDS) assert.ok(guide.includes(`\`/${c}\``), `the quick start omits /${c}`);
});

test('the capabilities and versions the docs state are release.json\'s, and configuration version 2 is not advertised', () => {
  const manifest = parseReleaseManifest(JSON.parse(read('release.json')));
  const config = read('docs/configuration.md');
  const section = config.slice(config.indexOf('## Release capabilities'), config.indexOf('## Version numbers'));
  const rows = [...section.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...rows].sort(), [...manifest.capabilities].sort(), 'configuration.md lists the manifest\'s capabilities, no more and no fewer');
  const prose = collapse(section);
  assert.ok(prose.includes(`minimum Node ${manifest.minimumNode}`));
  assert.ok(prose.includes(`configuration versions read: ${manifest.configVersions.join(', ')}`));
  assert.ok(prose.includes(`caller interface ${manifest.callerInterface}`));
  assert.ok(prose.includes('1, 2 and 3, written 3') && manifest.stateReadVersions.join(',') === '1,2,3' && manifest.stateWriteVersion === 3);
  assert.ok(prose.includes('agent output contracts 1 and 2') && manifest.outputVersions.join(',') === '1,2');
  const log = collapse(read('CHANGELOG.md'));
  for (const c of manifest.capabilities) assert.ok(log.includes(`\`${c}\``), `CHANGELOG.md omits ${c}`);
  for (const c of manifest.callers) assert.ok(read('docs/quick-start.md').includes(c), `the quick start omits the ${c} caller`);
  assert.deepEqual([...manifest.callers].sort(), [...CALLERS].sort());
  // Version 2 is parsed but not advertised, and the docs say so: advertising it must change them in the same commit.
  assert.deepEqual(manifest.configVersions, [1]);
  assert.ok(!manifest.capabilities.some((c) => /environment|v2|monorepo|working-directory/.test(c)));
  assert.match(collapse(config), /parsed, not advertised/);
  assert.match(collapse(config), /Do not move to version 2 yet/);
  assert.match(read('README.md'), /not advertised/);
  const node = JSON.parse(read('package.json')).engines.node as string;
  assert.equal(node, `>=${manifest.minimumNode.split('.').slice(0, 2).join('.')}`);
  for (const f of ['docs/quick-start.md', 'README.md']) assert.ok(read(f).includes(node.slice(2)), `${f} names Node ${node.slice(2)}`);
});

// The keys of a `const CODES = { ... } as const satisfies` table, read from the source: the table is not exported, and exporting
// it would change a file this task does not own. A key that does not resolve through the real function is a test failure.
function codesOf(file: string): string[] {
  const src = read(file);
  const block = src.slice(src.indexOf('const CODES = {'), src.indexOf('} as const satisfies'));
  return [...block.matchAll(/^\s+'?([a-z][a-z-]*)'?: (?:fail|stop|spec)\(/gm)].map((m) => m[1] ?? '');
}
const cells = (line: string): string[] => line.split('|').slice(1, -1).map((c) => c.trim());

test('the runbook covers every failure code with its recovery action text, and every block reason', () => {
  const runbook = read('docs/runbook.md');
  const codes = codesOf('router/failure.ts');
  assert.ok(codes.length >= 22 && codes.includes('tests-failed') && codes.includes('pin-mismatch'), codes.join(','));
  const id: RunIdentity = { attempt: 'a', runId: 1, runAttempt: 1, sourceSha: 'b'.repeat(40) };
  const failures = runbook.slice(runbook.indexOf('## Failures and their recoveries'), runbook.indexOf('### Why an issue is blocked'));
  const rows = new Map(failures.split('\n').filter((l) => /^\| `[a-z-]+` \|/.test(l)).map((l) => [cells(l)[0]?.replaceAll('`', '') ?? '', l] as const));
  for (const code of codes) {
    const f = failureOf('build', { code: code as never, failedStep: '' }, id);
    const row = rows.get(code);
    assert.ok(row, `the runbook has no row for ${code}`);
    assert.ok(row.includes(f.summary), `${code}: the row does not say what it means`);
    assert.ok(row.includes(`\`${f.recoveryAction}\`: ${RECOVERY_TEXT[f.recoveryAction]}`), `${code}: the row does not carry the recovery text of ${f.recoveryAction}`);
    assert.ok(row.includes(f.category), `${code}: category ${f.category}`);
  }
  for (const action of RECOVERY_ACTIONS) assert.ok(runbook.includes(RECOVERY_TEXT[action]), `no recovery text for ${action}`);
  for (const reason of BLOCK_REASONS) assert.ok(runbook.includes(`\`${reason}\``), `the runbook does not explain the block reason ${reason}`);
  // Setup verification has its own codes; each is listed with the factory's own summary and an allowlisted recovery action.
  const setup = read('router/setup-verification.ts');
  const block = setup.slice(setup.indexOf('const CODES = {'), setup.indexOf('} as const satisfies'));
  const specs = [...block.matchAll(/^\s+'?([a-z][a-z-]*)'?: spec\('([a-z-]+)', '([a-z-]+)', (?:"([^"]*)"|'([^']*)')\)/gm)];
  assert.equal(specs.length, codesOf('router/setup-verification.ts').length, 'every setup code was read');
  const setupSection = runbook.slice(runbook.indexOf('### Setup verification failures'), runbook.indexOf('## Pause, stop and resume'));
  for (const [, code, category, action, a, b] of specs) {
    const row = setupSection.split('\n').find((l) => l.startsWith(`| \`${code}\` |`));
    assert.ok(row, `the runbook has no setup row for ${code}`);
    assert.ok(row.includes(a ?? b ?? '\u0000') && row.includes(`\`${action}\``) && row.includes(category ?? ''), code);
    assert.ok((RECOVERY_ACTIONS as readonly string[]).includes(action ?? ''), `${code}: ${action} is not an allowlisted action`);
  }
});

test('the docs do not claim a live gate passed, and no rehearsal trial claims a pass without a release', () => {
  const plan = read('docs/validation/adoption-release.md');
  assert.match(plan, /Gate status: trials R1 to R5 PASSED against a published release \(2026-12-04\)\. Most per-file gates are still PENDING/);
  const evidence = plan.slice(plan.indexOf('## Evidence'), plan.indexOf('## Maintainer decisions'));
  const trials = evidence.split('\n').filter((l) => /^\| R[1-9] /.test(l));
  // One row per trial, and one more per rerun.
  assert.deepEqual([...new Set(trials.map((t) => t.slice(2, 4)))], ['R1', 'R2', 'R3', 'R4', 'R5'], 'install, verification, a normal PR, a setup failure, stop and resume');
  for (const t of trials) {
    const c = cells(t);
    assert.equal(c.length, 10, `${c[0]}: ten cells`);
    const [, , release = '', , runs = '', , , , , status = ''] = c;
    // A trial run against an unreleased commit is at most PARTIAL; a PASS needs a published release.
    assert.match(status, /^(PENDING|PARTIAL|BLOCKED|PASSED)\b/, `${c[0]}: ${status}`);
    if (status.startsWith('PASSED')) {
      assert.match(release, /`v[0-9][^`]*-[0-9a-f]{7}`/, `${c[0]}: a passed trial names its release tag`);
      assert.doesNotMatch(release, /unreleased/, `${c[0]}: a passed trial ran against a release`);
      assert.match(runs, /https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/, `${c[0]}: a passed trial links its runs`);
    }
    if (status.startsWith('PARTIAL')) {
      assert.match(release, /unreleased/, `${c[0]}: a partial trial names its unreleased commit`);
      assert.match(runs, /https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/, `${c[0]}: a partial trial links its runs`);
    }
  }
  for (const col of ['Repository', 'Release SHA', 'Source SHA', 'Run URLs', 'Started', 'Finished', 'Expected vs observed', 'Manual interventions']) assert.ok(evidence.includes(col), col);
  // Prose that says a gate passed, unqualified. ("No gate has passed" and "until gates 1 to 8 have passed" are the true statements.)
  for (const f of DOCS) assert.doesNotMatch(collapse(read(f)), /\b(?:all|every|each) (?:live )?gates?\b(?:(?!\b(?:not|no|never|until|before|if|when)\b)[^.])*\b(?:passed|green|verified|succeeded)\b/i, `${f} appears to claim a gate passed`);
  for (const f of ['docs/quick-start.md', 'docs/runbook.md', 'docs/security.md', 'README.md', 'CHANGELOG.md']) assert.match(collapse(read(f)), /no live gate|not been run|none has been run|PENDING/i, `${f} should say nothing has run live`);
});

type Row = { file: string; id: string; status: string };
// Every gate row of a validation file: a three-cell table row whose first cell is a gate id and whose status is PENDING or OPEN.
function gatesOf(file: string): Row[] {
  const out: Row[] = [];
  for (const line of read(`docs/validation/${file}`).split('\n')) {
    const c = line.split(/(?<!\\)\|/).map((x) => x.trim());
    if (c.length !== 5 || c[0] !== '' || c[4] !== '') continue;
    const [, id = '', , status = ''] = c;
    if (!/^[A-Za-z0-9]+$/.test(id) || !/^(PENDING|OPEN)/.test(status)) continue;
    out.push({ file, id, status: status.startsWith('OPEN') ? 'OPEN' : 'PENDING' });
  }
  return out;
}

test('the PENDING gate index equals the validation files it was generated from', () => {
  const files = readdirSync(new URL('docs/validation/', root)).filter((f) => f.endsWith('.md') && f !== 'adoption-release.md').sort();
  assert.equal(files.length, 9);
  const plan = read('docs/validation/adoption-release.md');
  const index = plan.slice(plan.indexOf('## PENDING gate index'));
  const counts = new Map(index.split('\n').filter((l) => /^\| `[a-z0-9-]+\.md` \| \d+ \| \d+ \|/.test(l)).map((l) => [cells(l)[0]?.replaceAll('`', '') ?? '', cells(l)] as const));
  let pending = 0;
  let open = 0;
  for (const f of files) {
    const gates = gatesOf(f);
    const p = gates.filter((g) => g.status === 'PENDING').length;
    const o = gates.filter((g) => g.status === 'OPEN').length;
    const row = counts.get(f);
    assert.ok(row, `the index has no count row for ${f}`);
    assert.deepEqual([Number(row[1]), Number(row[2])], [p, o], `${f}: the index counts drifted from the file`);
    // Every gate is listed once, with its id, and nothing else is.
    const listed = index.split('\n').filter((l) => l.startsWith(`| \`${f}\` | `) && cells(l).length === 4 && /^(PENDING|OPEN)$/.test(cells(l)[3] ?? ''));
    assert.deepEqual(listed.map((l) => cells(l)[1]), gates.map((g) => g.id), `${f}: the listed gate ids drifted`);
    for (const [i, l] of listed.entries()) assert.equal(cells(l)[3], gates[i]?.status);
    pending += p;
    open += o;
  }
  assert.match(index, new RegExp(`\\| \\*\\*Total\\*\\* \\| \\*\\*${pending}\\*\\* \\| \\*\\*${open}\\*\\* \\|`), 'the totals row');
  // Every gate row is PENDING or OPEN except the few a live run passed, and those are exactly these, each with the run that
  // shows it. When one is run, its file, the index and this list change together.
  assert.ok(pending > 50, 'a large record of unrun gates');
  assert.equal(open, 1, 'gate 24 of environment-v2.md is the one open decision');
  assert.match(plan, /control-reader\.md. \| 0 \| 0 \| gate FAILED/);
  const PASSED = [
    ...['1', '2', '3', '4', '5', 'C', 'D', 'E', 'G', 'J', 'K', 'L', 'M', 'N', 'P', 'Q', 'R', 'T', 'V'].map((g) => `control-record.md ${g}`),
    ...['1', '4', '6'].map((g) => `environment-normalization.md ${g}`),
    ...['1', '3', '16', '17', '18', '19'].map((g) => `environment-v2.md ${g}`),
    ...['1', '2', '4', '5', '6', '7', '8', '10', '11'].map((g) => `install-apply.md ${g}`),
    ...['1', '2', '5', '8'].map((g) => `release-archive.md ${g}`),
    ...['2', '4', '5', '7', '9', '10', '11', '12', '13', '14', '16'].map((g) => `setup-verification.md ${g}`),
    ...['1', '2', '9', '10'].map((g) => `structured-outputs.md ${g}`),
    ...['2', '5', '8', '9'].map((g) => `upgrade-compatibility.md ${g}`),
  ];
  const passed: string[] = [];
  for (const f of files) {
    const text = read(`docs/validation/${f}`);
    if (gatesOf(f).length > 0) assert.match(collapse(text), /PENDING/);
    for (const line of text.split('\n')) {
      const c = line.split(/(?<!\\)\|/).map((x) => x.trim());
      if (c.length !== 5 || c[0] !== '' || c[4] !== '' || !/^[A-Za-z0-9]+$/.test(c[1] ?? '')) continue;
      const status = c[3] ?? '';
      // Any status that claims a pass, however it is spelled.
      if (!/^(pass|done)/i.test(status)) continue;
      assert.match(status, /^PASSED\b/, `${f} gate ${c[1]}: a pass is written PASSED`);
      // A call the CLI makes has no workflow run: such a pass says so and names the commit GitHub showed.
      assert.match(status, /\b\d{11}\b|^PASSED \(observed from the CLI\b.*\b[0-9a-f]{40}\b/, `${f} gate ${c[1]}: a passed gate names the run that shows it`);
      passed.push(`${f} ${c[1]}`);
    }
  }
  assert.deepEqual(passed.sort(), [...PASSED].sort(), 'the passed gates are exactly the ones listed here');
});

test('every relative link in the documentation resolves, anchors included', () => {
  const slug = (heading: string): string =>
    heading
      .replace(/`/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 _-]/g, '')
      .replace(/ /g, '-');
  const anchors = (file: string): Set<string> => new Set(read(file).split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => slug(l.replace(/^#+ /, ''))));
  let checked = 0;
  for (const file of [...DOCS, 'docs/design.md', 'docs/validation/adoption-release.md']) {
    for (const m of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      const [target = '', hash = ''] = (m[1] ?? '').split('#');
      if (/^[a-z]+:/.test(target)) continue;
      const path = target === '' ? file : join(dirname(file), target).replaceAll('\\', '/');
      assert.ok(existsSync(new URL(path, root)), `${file}: ${m[1]} does not exist`);
      if (hash && path.endsWith('.md')) assert.ok(anchors(path).has(hash), `${file}: ${m[1]} has no such heading`);
      checked++;
    }
  }
  assert.ok(checked > 30, `${checked} links checked`);
});
