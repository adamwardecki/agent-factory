import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROUTER_LOGIN } from '../router/config.ts';
import { type ControlRun, loadControlRoles, runControl } from '../router/control-main.ts';
import { type ControlRecord, parseControlBody, readControl, recordHash, renderControlRecord } from '../router/control-record.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { check } from '../router/sign.ts';
import { type Fake, type FakeComment, fake, fakeRepo } from './fake-github.ts';

const KEY = 'k'.repeat(64);
const ISSUE = 3;
const NOW = new Date('2026-12-02T12:00:00.000Z');
const CONFIG = JSON.stringify({ version: 1, roles: { queue: ['alice', 'quentin'], approve: ['alice', 'bob'] }, commands: { test: 'make test' } });

const rec = (rev: number, prev: string | null, paused: boolean): ControlRecord => ({ version: 1, rev, prev, paused, actor: 'alice', at: '2026-12-02T10:00:00.000Z' });
const bot = (r: ControlRecord): FakeComment => ({ author: ROUTER_LOGIN, body: renderControlRecord(KEY, ISSUE, r) });

type Setup = { config?: string | null; thread?: FakeComment[]; collaborators?: Record<string, string>; issueAuthor?: string };
function world(s: Setup = {}): Fake {
  const config = s.config === undefined ? CONFIG : s.config;
  const files = new Map([['README.md', '# app\n'], ...(config === null ? [] : [['.github/factory.json', config] as [string, string]])]);
  return fake(
    fakeRepo({
      branches: new Map([['main', files]]),
      issues: [{ number: ISSUE, labels: [], author: s.issueAuthor ?? ROUTER_LOGIN, thread: s.thread ?? [bot(rec(1, null, false))] }],
      collaborators: new Map(Object.entries(s.collaborators ?? {})),
    }),
  );
}
const run = (over: Partial<ControlRun> = {}): ControlRun => ({
  mode: 'pause',
  controlIssue: String(ISSUE),
  eventName: 'workflow_dispatch',
  ref: 'refs/heads/main',
  runAttempt: '1',
  actor: 'alice',
  triggeringActor: 'alice',
  authMode: 'oauth_token',
  ...over,
});
const go = (f: Fake, over: Partial<ControlRun> = {}) => runControl(f.host.gh, KEY, run(over), NOW);
const posted = (f: Fake) => f.writes.filter((w) => /POST .*\/(comments|issues)$/.test(w));
const records = async (f: Fake) => (await readControl(f.host.gh, KEY, String(ISSUE))).records ?? [];

test('a role holder pausing appends the next signed record, chained to the one before', async () => {
  const f = world();
  const first = f.repo.issues[0]?.thread?.[0]?.body ?? '';
  const out = await go(f);
  assert.equal(out.ok, true);
  assert.match(out.lines.join('\n'), /factory-control: mode=pause result=written issue=3 rev=2 comment=2 paused=true/);
  const written = f.repo.issues[0]?.thread?.[1];
  assert.equal(written?.author, ROUTER_LOGIN);
  assert.equal(check(KEY, ISSUE, 'control', written?.body ?? ''), 'ok');
  assert.deepEqual(parseControlBody(written?.body ?? ''), { version: 1, rev: 2, prev: recordHash(first), paused: true, actor: 'alice', at: NOW.toISOString() });
  assert.deepEqual(posted(f), [`POST /repos/o/app/issues/${ISSUE}/comments`]);
});

test('resume appends a paused:false record only for the approve role; pause and status take queue or approve', async () => {
  const paused = () => world();
  const f = paused();
  assert.equal((await go(f, { mode: 'pause' })).ok, true);
  // quentin holds queue only: may pause (again: nothing to do) and read status, never resume.
  const refused = await go(f, { mode: 'resume', actor: 'quentin', triggeringActor: 'quentin' });
  assert.equal(refused.ok, false);
  assert.equal((await records(f)).length, 2, 'the refused resume wrote nothing');
  assert.equal((await go(f, { mode: 'status', actor: 'quentin', triggeringActor: 'quentin' })).ok, true);
  const g = paused();
  assert.equal((await go(g, { mode: 'pause', actor: 'quentin', triggeringActor: 'quentin' })).ok, true, 'queue may pause');
  const resumed = await go(f, { mode: 'resume', actor: 'bob', triggeringActor: 'bob' });
  assert.equal(resumed.ok, true);
  assert.match(resumed.lines.join('\n'), /mode=resume result=written issue=3 rev=3 comment=3 paused=false/);
  const state = await readControl(f.host.gh, KEY, String(ISSUE));
  assert.equal(state.record?.paused, false);
  assert.equal(state.record?.actor, 'bob');
});

test('nothing is written for an event, ref, attempt or actor the control workflow does not accept', async () => {
  const refusals: [string, Partial<ControlRun>, RegExp][] = [
    ['not a dispatch', { eventName: 'schedule' }, /workflow_dispatch/],
    ['push event', { eventName: 'push' }, /workflow_dispatch/],
    ['a branch that is not the default', { ref: 'refs/heads/feature' }, /default branch/],
    ['a tag', { ref: 'refs/tags/main' }, /default branch/],
    ['a rerun', { runAttempt: '2' }, /rerun|attempt/],
    ['an unreadable attempt', { runAttempt: '' }, /attempt/],
    ['a different triggering actor', { triggeringActor: 'bob' }, /triggering/],
    ['a bot actor', { actor: 'github-actions[bot]', triggeringActor: 'github-actions[bot]' }, /bot/],
    ['an empty actor', { actor: '', triggeringActor: '' }, /actor/],
    ['someone with no role', { actor: 'mallory', triggeringActor: 'mallory' }, /role/],
    ['a stranger re-running as a role holder', { actor: 'alice', triggeringActor: 'mallory' }, /triggering/],
    ['an unknown mode', { mode: 'delete' }, /mode/],
    ['a mode with odd casing', { mode: 'Pause' }, /mode/],
  ];
  for (const [name, over, why] of refusals) {
    const f = world();
    const out = await go(f, over);
    assert.equal(out.ok, false, name);
    assert.match(out.lines.join('\n'), why, name);
    assert.deepEqual(posted(f), [], `${name} wrote`);
  }
});

test('actor and triggering actor are compared without regard to case, and both must hold the role', async () => {
  const f = world();
  assert.equal((await go(f, { actor: 'Alice', triggeringActor: 'alice' })).ok, true);
  const g = world();
  const out = await go(g, { mode: 'resume', actor: 'alice', triggeringActor: 'ALICE' });
  assert.equal(out.ok, true, 'resume by an approver, whatever the case');
});

test('roles come from the default branch factory.json: only version and roles are read', async () => {
  assert.deepEqual(await loadControlRoles(world().host.gh, 'main', 'oauth_token'), { roles: { queue: [{ login: 'alice' }, { login: 'quentin' }], approve: [{ login: 'alice' }, { login: 'bob' }] } });
  const errors: [string, string | null, RegExp][] = [
    ['missing', null, /missing/],
    ['not JSON', '{nope', /JSON/],
    ['not an object', '[]', /object/],
    ['unknown version', JSON.stringify({ version: 3, roles: { queue: ['a'] } }), /version 3.*expected 1 or 2/],
    ['no roles', JSON.stringify({ version: 1 }), /roles/],
    ['a bot role', JSON.stringify({ version: 1, roles: { queue: ['github-actions[bot]'] } }), /bot/],
    ['levels under a subscription token', JSON.stringify({ version: 1, roles: { queue: ['@write'] } }), /oidc/],
  ];
  for (const [name, config, why] of errors) {
    const r = await loadControlRoles(world({ config }).host.gh, 'main', 'oauth_token');
    assert.match('error' in r ? r.error : '', why, name);
  }
  const ok = await loadControlRoles(world({ config: JSON.stringify({ version: 1, roles: { queue: ['@write'] } }) }).host.gh, 'main', 'oidc');
  assert.ok('roles' in ok);
  // A version-2 file keeps its roles in the same place, so a repository that moved to it can still pause and resume.
  const v2 = await loadControlRoles(world({ config: JSON.stringify({ version: 2, roles: { queue: ['alice'] }, environment: { commands: { test: 'x' } } }) }).host.gh, 'main', 'oauth_token');
  assert.deepEqual(v2, { roles: { queue: [{ login: 'alice' }], approve: [{ login: 'alice' }] } });
});

test('a broken factory.json does not stop a pause: admin and maintain may, nobody else', async () => {
  const collaborators = { carol: 'admin', dave: 'maintain', erin: 'write', frank: 'triage' };
  const broken = { config: '{nope', collaborators };
  for (const [login, allowed] of [['carol', true], ['dave', true], ['erin', false], ['frank', false], ['nobody', false]] as const) {
    const f = world(broken);
    const out = await go(f, { mode: 'pause', actor: login, triggeringActor: login });
    assert.equal(out.ok, allowed, login);
    assert.equal(posted(f).length, allowed ? 1 : 0, login);
  }
  // Every other mode needs roles, and a bot never qualifies on permission either.
  for (const mode of ['resume', 'status', 'init']) {
    const f = world(broken);
    assert.equal((await go(f, { mode, actor: 'carol', triggeringActor: 'carol' })).ok, false, mode);
    assert.deepEqual(posted(f), [], mode);
  }
  const f = world({ ...broken, collaborators: { 'github-actions[bot]': 'admin' } });
  assert.equal((await go(f, { actor: 'github-actions[bot]', triggeringActor: 'github-actions[bot]' })).ok, false);
});

test('a factory.json that cannot be fetched (the API failing) leaves pause to admin and maintain, and refuses the rest', async () => {
  const f = world({ collaborators: { carol: 'admin', erin: 'write' } });
  const gh: Gh = { repo: f.host.gh.repo, call: async (m, p, b) => (p.includes('/contents/') ? Promise.reject(new GitHubError('GitHub GET contents failed with 502', 502)) : f.host.gh.call(m, p, b)) };
  assert.equal((await runControl(gh, KEY, run({ actor: 'carol', triggeringActor: 'carol' }), NOW)).ok, true);
  assert.equal((await runControl(gh, KEY, run({ actor: 'erin', triggeringActor: 'erin' }), NOW)).ok, false);
  for (const mode of ['resume', 'status', 'init']) assert.equal((await runControl(gh, KEY, run({ mode, actor: 'carol', triggeringActor: 'carol' }), NOW)).ok, false, mode);
  assert.equal((await records(f)).length, 2, 'only carol\'s pause wrote');
});

test('a pause or resume that is already in force writes nothing and says so', async () => {
  const f = world({ thread: [bot(rec(1, null, false))] });
  const noResume = await go(f, { mode: 'resume' });
  assert.equal(noResume.ok, true);
  assert.match(noResume.lines.join('\n'), /result=unchanged .* rev=1 /);
  await go(f, { mode: 'pause' });
  const again = await go(f, { mode: 'pause' });
  assert.equal(again.ok, true);
  assert.match(again.lines.join('\n'), /result=unchanged .* rev=2 .*paused=true/);
  assert.equal((await records(f)).length, 2);
});

test('revisions keep increasing across serialised runs, and each record names the hash of the one before', async () => {
  const f = world();
  for (const mode of ['pause', 'resume', 'pause', 'resume']) assert.equal((await go(f, { mode })).ok, true, mode);
  const entries = await records(f);
  assert.deepEqual(entries.map((e) => e.rev), [1, 2, 3, 4, 5]);
  assert.deepEqual(entries.map((e) => e.paused), [false, true, false, true, false]);
});

test('two runs that raced past the queue both append the same rev: a harmless duplicate, and the chain goes on', async () => {
  // Both read rev 1 before either writes: the interleaving queue: max exists to prevent.
  const f = world();
  const [a, b] = await Promise.all([go(f, { mode: 'pause' }), go(f, { mode: 'pause', actor: 'bob', triggeringActor: 'bob' })]);
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual((await records(f)).map((e) => e.rev), [1, 2, 2]);
  const state = await readControl(f.host.gh, KEY, String(ISSUE));
  assert.equal(state.record?.rev, 2);
  assert.equal(state.record?.paused, true);
  assert.equal((await go(f, { mode: 'resume', actor: 'bob', triggeringActor: 'bob' })).ok, true);
  const after = await readControl(f.host.gh, KEY, String(ISSUE));
  assert.equal(after.record?.rev, 3);
  assert.equal(after.record?.paused, false);
});

test('a resume that loses a same-rev collision to a pause is a failure, not a success', async () => {
  const f = world({ thread: [bot(rec(1, null, true))] });
  const prev = recordHash(f.repo.issues[0]?.thread?.[0]?.body ?? '');
  // Between this resume's read and its read-back, a pause with the same rev lands (a retried write after a lost response).
  let injected = false;
  const gh: Gh = {
    repo: f.host.gh.repo,
    call: async (m, p, b) => {
      const res = await f.host.gh.call(m, p, b);
      if (m === 'POST' && p.endsWith('/comments') && !injected) {
        injected = true;
        f.repo.issues[0]?.thread?.push(bot({ ...rec(2, prev, true), actor: 'carol' }));
      }
      return res;
    },
  };
  const resume = await runControl(gh, KEY, run({ mode: 'resume', actor: 'bob', triggeringActor: 'bob' }), NOW);
  assert.equal(resume.ok, false);
  assert.match(resume.lines.join('\n'), /not confirmed/);
  assert.equal((await readControl(f.host.gh, KEY, String(ISSUE))).record?.paused, true);
});

test('a write that does not come back as the effective record is not confirmed', async () => {
  const f = world();
  // The comment API accepts the write, but the record never shows up when read back.
  const gh: Gh = { repo: f.host.gh.repo, call: async (m, p, b) => (m === 'POST' && p.endsWith('/comments') ? { id: 99 } : f.host.gh.call(m, p, b)) };
  const out = await runControl(gh, KEY, run(), NOW);
  assert.equal(out.ok, false);
  assert.match(out.lines.join('\n'), /not confirmed/);
});

test('control not initialised: pause and resume refuse, init creates the issue and the first record', async () => {
  const f = world();
  for (const mode of ['pause', 'resume', 'status']) {
    const out = await go(f, { mode, controlIssue: undefined });
    assert.equal(out.ok, mode === 'status', mode);
    assert.deepEqual(posted(f), [], mode);
  }
  assert.match((await go(f, { mode: 'pause', controlIssue: '' })).lines.join('\n'), /init/);

  const out = await go(f, { mode: 'init', controlIssue: undefined });
  assert.equal(out.ok, true);
  const created = f.repo.issues.at(-1);
  assert.equal(created?.number, 4);
  assert.match(out.lines.join('\n'), /mode=init result=written issue=4 rev=1 comment=1 paused=false/);
  assert.match(out.lines.join('\n'), /FACTORY_CONTROL_ISSUE/);
  assert.deepEqual(
    f.writes.filter((w) => w.startsWith('POST')),
    ['POST /repos/o/app/issues', 'POST /repos/o/app/issues/4/comments'],
  );
  const state = await readControl(f.host.gh, KEY, '4');
  assert.equal(state.record?.rev, 1);
  assert.equal(state.record?.prev, null);
  assert.equal(state.record?.paused, false);
  assert.equal(state.broken, undefined);
});

test('init with the variable unset finds the issue an earlier init created instead of opening a second one', async () => {
  const f = world();
  const first = await go(f, { mode: 'init', controlIssue: undefined });
  assert.match(first.lines.join('\n'), /result=written issue=4 rev=1/);
  // The CLI failed before it set the variable, so init runs again.
  const again = await go(f, { mode: 'init', controlIssue: undefined });
  assert.equal(again.ok, true);
  assert.match(again.lines.join('\n'), /mode=init result=unchanged issue=4 rev=1 comment=\d+ paused=false/);
  assert.match(again.lines.join('\n'), /FACTORY_CONTROL_ISSUE to 4/);
  assert.equal(f.repo.issues.length, 2, 'no second control issue');
  assert.deepEqual(f.writes.filter((w) => w.startsWith('POST')), ['POST /repos/o/app/issues', 'POST /repos/o/app/issues/4/comments']);
  // One under the same title that has moved on (paused) is not reused, and nothing new is opened either.
  const moved = world();
  await go(moved, { mode: 'init', controlIssue: undefined });
  await go(moved, { mode: 'pause', controlIssue: '4' });
  const refused = await go(moved, { mode: 'init', controlIssue: undefined });
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join('\n'), /#4/);
  assert.equal(moved.repo.issues.length, 2);
  // A person's issue with the title is not the factory's.
  const spoof = world();
  spoof.repo.issues.push({ number: 9, labels: [], author: 'mallory', title: 'Factory control record', thread: [] });
  assert.match((await go(spoof, { mode: 'init', controlIssue: undefined })).lines.join('\n'), /result=written issue=10 rev=1/);
});

test('init with the variable already set does not create a second issue: it checks and reports', async () => {
  const f = world();
  const out = await go(f, { mode: 'init' });
  assert.equal(out.ok, true);
  assert.match(out.lines.join('\n'), /result=unchanged issue=3 rev=1/);
  assert.deepEqual(posted(f), []);
  const broken = world({ issueAuthor: 'mallory' });
  const bad = await go(broken, { mode: 'init' });
  assert.equal(bad.ok, false, 'a foreign issue is not blessed by init');
  assert.deepEqual(posted(broken), []);
});

test('a structurally broken control: pause succeeds without a record, resume refuses and changes nothing', async () => {
  for (const setup of [{ issueAuthor: 'mallory' }, { thread: [] as FakeComment[] }]) {
    const f = world(setup);
    const pause = await go(f, { mode: 'pause' });
    assert.equal(pause.ok, true);
    assert.match(pause.lines.join('\n'), /result=unchanged .* rev=none .*paused=true/);
    assert.match(pause.lines.join('\n'), /already paused/);
    const resume = await go(f, { mode: 'resume', actor: 'bob', triggeringActor: 'bob' });
    assert.equal(resume.ok, false);
    assert.deepEqual(posted(f), []);
  }
  const missing = world();
  const out = await go(missing, { mode: 'resume', controlIssue: '999', actor: 'bob', triggeringActor: 'bob' });
  assert.equal(out.ok, false);
  assert.deepEqual(posted(missing), []);
});

test('a control that cannot be read stops every mode and writes nothing', async () => {
  for (const mode of ['pause', 'resume', 'status', 'init']) {
    const f = world();
    const gh: Gh = { repo: f.host.gh.repo, call: async (m, p, b) => (p === '/graphql' ? Promise.reject(new GitHubError('GitHub POST /graphql failed with 403', 403)) : f.host.gh.call(m, p, b)) };
    const out = await runControl(gh, KEY, run({ mode, actor: 'alice', triggeringActor: 'alice' }), NOW);
    assert.equal(out.ok, false, mode);
    assert.match(out.lines.join('\n'), /could not read/, mode);
    assert.deepEqual(posted(f), [], mode);
  }
});

test('after a key rotation a resume starts a new chain and supersedes the retired records', async () => {
  const retired = ['x'.repeat(64)].map((other) => ({ author: ROUTER_LOGIN, body: renderControlRecord(other, ISSUE, rec(1, null, true)) }));
  const f = world({ thread: retired });
  assert.equal((await readControl(f.host.gh, KEY, String(ISSUE))).retired, true);
  const out = await go(f, { mode: 'resume', actor: 'bob', triggeringActor: 'bob' });
  assert.equal(out.ok, true);
  const state = await readControl(f.host.gh, KEY, String(ISSUE));
  assert.equal(state.retired, false);
  assert.equal(state.record?.rev, 1);
  assert.equal(state.record?.prev, null);
  assert.equal(state.record?.paused, false);
});

test('after a key rotation, status says the record is retired and a pause starts the new chain: rev 1, no prev, paused, under the new key', async () => {
  const retired = [{ author: ROUTER_LOGIN, body: renderControlRecord('x'.repeat(64), ISSUE, rec(4, null, false)) }];
  const f = world({ thread: retired });
  const status = await go(f, { mode: 'status' });
  assert.match(status.lines[0] ?? '', /mode=status result=unchanged issue=3 rev=none comment=none paused=true retired=true$/);
  assert.deepEqual(posted(f), []);
  // Queue or approve may write the paused record (any pause does); it is chained from nothing, and it is signed with the current key.
  const out = await go(f, { mode: 'pause', actor: 'quentin', triggeringActor: 'quentin' });
  assert.equal(out.ok, true, out.lines.join('\n'));
  assert.doesNotMatch(out.lines[0] ?? '', /retired/);
  const state = await readControl(f.host.gh, KEY, String(ISSUE));
  assert.deepEqual([state.retired, state.record?.rev, state.record?.prev, state.record?.paused], [false, 1, null, true]);
  // Nobody can supersede a retired record by anything but a record of the current key: a replay of the old body changes nothing.
  const replay = world({ thread: [...retired, { author: 'mallory', body: renderControlRecord(KEY, ISSUE, rec(1, null, false)) }] });
  assert.equal((await readControl(replay.host.gh, KEY, String(ISSUE))).retired, true, 'a comment by anyone but the factory counts for nothing');
});

test('status reads and reports the effective record and writes nothing', async () => {
  const f = world();
  const out = await go(f, { mode: 'status' });
  assert.equal(out.ok, true);
  assert.match(out.lines.join('\n'), /mode=status result=unchanged issue=3 rev=1 comment=1 paused=false/);
  assert.deepEqual(posted(f), []);
  assert.match(out.lines.join('\n'), /record: rev=1 comment=1 paused=false/, 'every chain record is listed, so a rollback shows');
});

test('the summary never carries the signing key or a token', async () => {
  const f = world();
  const out = await go(f);
  assert.doesNotMatch(out.lines.join('\n'), new RegExp(KEY));
});

test('status names why a broken control is paused', async () => {
  const f = world({ thread: [] });
  const out = await go(f, { mode: 'status' });
  assert.equal(out.ok, true);
  assert.match(out.lines.join('\n'), /effective now: paused by the record \(broken: the control issue holds no valid control record\)/);
});
