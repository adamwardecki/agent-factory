import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ApplyDeps, type ApplyResult, applyInstall, LOCK_REF } from '../cli/apply-install.ts';
import type { Host } from '../cli/host.ts';
import { type InitOptions, init } from '../cli/init.ts';
import { inspectRepository } from '../cli/inspect.ts';
import { type InstallPlan, planInstall } from '../cli/install-plan.ts';
import { FACTORY_LABELS } from '../cli/repo.ts';
import { GitHubError } from '../router/github.ts';
import { factoryWith, installed, PIN, resolvedRelease, templates } from './cli-fixtures.ts';
import { type ControlWorld, controlWorld } from './control-world.ts';
import { type Fake, fake, fakeRepo } from './fake-github.ts';

const opts = (extra: Partial<InitOptions> = {}): InitOptions => ({
  factoryRef: PIN,
  sweep: '*/30 * * * *',
  templates,
  queue: ['alice'],
  node: '24.x',
  python: null,
  install: 'npm ci',
  test: 'npm test',
  lint: null,
  typecheck: null,
  ...extra,
});

const planFor = async (f: Fake, o: InitOptions = opts()): Promise<InstallPlan> => planInstall(await inspectRepository(f.host), o, resolvedRelease());
// A fresh repo that already allows Actions to open pull requests, so the only PUT or PATCH a run could make is an overwrite.
const fresh = (change: (r: ReturnType<typeof fakeRepo>) => void = () => {}): Fake => {
  const repo = fakeRepo({ workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true } });
  change(repo);
  return fake(repo, factoryWith());
};
// Waits that give the other run a turn, and cost nothing.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const patient: ApplyDeps = { lockWaitMs: 10_000, lockPollMs: 1, sleep: turn };
const impatient: ApplyDeps = { lockWaitMs: 0, lockPollMs: 1, sleep: async () => {} };

const isLock = (path: string, body: unknown) => path.includes('/git/commits') || path.includes('/git/refs/factory/') || (path.endsWith('/git/refs') && (body as { ref?: string } | undefined)?.ref === LOCK_REF);
// Writes that replace something that was there: a PATCH, a PUT, a ref delete other than the lock's. (A secret set is counted
// by the tests that care, through `setValues`.)
const overwrites = (f: Fake) => f.writes.filter((w) => /^(PATCH|PUT) /.test(w) || (w.startsWith('DELETE ') && !w.includes('/git/refs/factory/')));

// Runs `hook` before every call to the target repo; it may throw to fail that call.
function before(f: { host: Host }, hook: (method: string, path: string, body: unknown) => Promise<void> | void): void {
  const call = f.host.gh.call;
  f.host.gh.call = async (m, p, b) => {
    await hook(m, p, b);
    return call(m, p, b);
  };
}

const plans = (r: ApplyResult) => JSON.stringify(r);
const setValues = (f: Fake): string[] => {
  const values: string[] = [];
  const set = f.host.setSecret;
  f.host.setSecret = async (n, v) => {
    await set(n, v);
    values.push(v);
  };
  return values;
};

test('a fresh install is applied operation by operation: one PR, one secret, the lock released', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const plan = await planFor(f);
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.pr, 100);
  assert.deepEqual(r.completed, plan.operations.filter((op) => op.kind !== 'control-init').map((op) => op.key));
  assert.deepEqual(r.pending, ['control:init'], 'the control record waits for the merge');
  for (const l of FACTORY_LABELS) assert.ok(f.repo.labels.has(l), l);
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.match(f.secretValues.get('FACTORY_SIGNING_KEY') ?? '', /^[0-9a-f]{64}$/);
  assert.equal(f.repo.pulls.length, 1);
  assert.equal(f.repo.refs.size, 0, 'the lock is released');
  assert.ok(r.nextSteps.some((n) => n.key === 'merge-pr' && n.text === 'review and merge PR #100'), JSON.stringify(r.nextSteps));
  assert.match(r.done.join('\n'), /opened install PR #100/);
  assert.equal(f.repo.branches.get('main')?.get('.github/factory.json'), undefined, 'nothing is pushed to the default branch');
});

test('a plan with blockers is refused before anything is written, the lock included', async () => {
  const f = fake(fakeRepo({ labels: new Set(['Ready-For-Agent']) }), factoryWith());
  const plan = await planFor(f);
  assert.ok(plan.blockers.length > 0);
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /Ready-For-Agent/);
  assert.deepEqual(f.writes, []);
  assert.deepEqual([r.completed, r.pending], [[], []]);
});

test('a plan for another repository is refused', async () => {
  const f = fresh();
  const other = fake(fakeRepo(), factoryWith(), 'o/other');
  const r = await applyInstall(other.host, await planFor(f));
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /o\/app.*o\/other|plan is for o\/app/);
  assert.deepEqual(other.writes, []);
});

test('remote edit causes replan', async () => {
  const f = fresh();
  const plan = await planFor(f);
  // Someone commits to the default branch between the plan and the apply.
  f.repo.branches.get('main')?.set('.gitignore', 'node_modules/\n');
  const result = await applyInstall(f.host, plan);
  assert.equal(result.status, 'replan');
  const overwriteCalls = overwrites(f);
  assert.equal(overwriteCalls.length, 0);
  assert.deepEqual(f.writes, [], 'a stale plan writes nothing at all: every precondition is read before the first write');
  assert.match(result.error ?? '', /main moved/);
  assert.deepEqual(result.completed, []);
  assert.deepEqual(result.pending, plan.operations.map((op) => op.key));
  assert.equal(f.repo.branches.has('factory/install'), false);
});

test('a dry-run value set after the plan is not overwritten: replan', async () => {
  const f = fresh();
  const plan = await planFor(f);
  f.repo.variables.set('FACTORY_DRY_RUN', '0');
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'replan');
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '0');
  assert.deepEqual(f.writes, []);
  assert.match(r.error ?? '', /FACTORY_DRY_RUN/);
});

test('a label renamed to another case after the plan is a replan, not a failed create', async () => {
  const f = fresh();
  const plan = await planFor(f);
  f.repo.labels.add('Ready-For-Agent');
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'replan');
  assert.match(r.error ?? '', /Ready-For-Agent/);
  assert.deepEqual(overwrites(f), []);
});

test('an edit that lands in the middle of the apply stops at the file operation: what was done stays, nothing is overwritten', async () => {
  const f = fresh();
  const plan = await planFor(f);
  let edited = false;
  before(f, (m, p) => {
    if (!edited && m === 'POST' && p.endsWith('/labels')) {
      edited = true;
      f.repo.branches.get('main')?.set('.github/factory.json', '{ "version": 1, "roles": { "queue": ["bob"] }, "commands": { "test": "make test" } }\n');
    }
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'replan');
  assert.equal(overwrites(f).length, 0, overwrites(f).join('\n'));
  assert.deepEqual(r.completed, plan.operations.filter((op) => op.kind === 'label' || op.key.startsWith('setting:') || op.kind === 'secret-create').map((op) => op.key));
  assert.deepEqual(r.pending, ['files:factory/install', 'control:init']);
  assert.equal(f.repo.pulls.length, 0);
  assert.equal(f.repo.branches.has('factory/install'), false, 'no branch was made from a base the plan did not describe');
  assert.equal(f.repo.refs.size, 0, 'and the lock is released');
  assert.equal(f.repo.branches.get('main')?.get('.github/factory.json')?.includes('bob'), true, 'their edit is theirs');
});

test('a signing secret that appeared after the plan is kept: not set again, not rotated', async () => {
  const f = fresh();
  const plan = await planFor(f);
  f.repo.secrets.set('FACTORY_SIGNING_KEY', '***');
  const values = setValues(f);
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.deepEqual(values, []);
  assert.ok(r.completed.includes('secret:FACTORY_SIGNING_KEY'));
});

test('a secret that appears between the last look and the write is not replaced', async () => {
  const f = fresh();
  const plan = await planFor(f);
  const values = setValues(f);
  // Reads of the secret list: the check of every precondition, the loop's look under the lock, then the one immediately
  // before the write. Another run sets the secret just before that last read.
  let reads = 0;
  before(f, (m, p) => {
    if (m === 'GET' && p.includes('/actions/secrets') && ++reads === 3) f.repo.secrets.set('FACTORY_SIGNING_KEY', '***');
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.equal(reads, 3);
  assert.deepEqual(values, [], 'the secret is not set over the one that appeared');
  assert.ok(r.completed.includes('secret:FACTORY_SIGNING_KEY'));
});

test('a second apply of the same plan writes nothing', async () => {
  const f = fresh();
  const plan = await planFor(f);
  assert.equal((await applyInstall(f.host, plan)).status, 'done');
  const before = f.writes.length;
  const again = await applyInstall(f.host, plan);
  assert.equal(again.status, 'done', again.error);
  assert.equal(again.pr, 100);
  assert.equal(f.writes.length, before, f.writes.slice(before).join('\n'));
  assert.match(again.done.join('\n'), /install PR #100 is already open/);
});

test('a reused PR that was edited after the plan is not trusted: replan, nothing written', async () => {
  const f = fresh();
  await init(f.host, opts());
  const plan = await planFor(f, opts({ test: null, queue: [] }));
  assert.equal(plan.operations.find((op) => op.kind === 'files')?.kind, 'files');
  f.repo.branches.get('factory/install')?.set('.gitignore', 'something else\n');
  const writes = f.writes.length;
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'replan');
  assert.match(r.error ?? '', /install PR #100 changed/);
  assert.equal(f.writes.length, writes);
  // A PR that was closed in the meantime is not reused either.
  const g = fresh();
  await init(g.host, opts());
  const planG = await planFor(g, opts({ test: null, queue: [] }));
  for (const p of g.repo.pulls) p.state = 'closed';
  assert.equal((await applyInstall(g.host, planG)).status, 'replan');
});

// ---- failure at every boundary ----------------------------------------------------------------------------------------

// Fails the nth write that is not the lock's: before it reaches GitHub, or after it has happened (a response that was lost).
async function failAt(n: number, when: 'before' | 'after', f: Fake): Promise<{ hit: boolean; setValues: string[] }> {
  let seen = 0;
  const values = setValues(f);
  const call = f.host.gh.call;
  const hit = () => ++seen === n;
  f.host.gh.call = async (m, p, b) => {
    const write = m !== 'GET' && !isLock(p, b);
    const fail = write && hit();
    if (fail && when === 'before') throw new Error(`injected failure before ${m} ${p}`);
    const r = await call(m, p, b);
    if (fail) throw new Error(`injected failure after ${m} ${p}`);
    return r;
  };
  const set = f.host.setSecret;
  f.host.setSecret = async (name, value) => {
    const fail = hit();
    if (fail && when === 'before') throw new Error(`injected failure before secret ${name} ${value}`);
    await set(name, value);
    if (fail) throw new Error(`injected failure after secret ${name} ${value}`);
  };
  return {
    get hit() {
      return seen >= n;
    },
    setValues: values,
  };
}

for (const live of [false, true]) {
  for (const when of ['before', 'after'] as const) {
    test(`a failure ${when} each write, ${live ? 'on a live factory' : 'on a fresh repo'}: the rerun completes without rotating the secret, changing dry-run or duplicating the PR`, async () => {
      let boundaries = 0;
      for (let n = 1; n < 100; n++) {
        const f = fake(fakeRepo({ variables: new Map(live ? [['FACTORY_DRY_RUN', '0']] : []), workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false } }), factoryWith());
        const injected = await failAt(n, when, f);
        const first = await applyInstall(f.host, await planFor(f));
        if (!injected.hit) {
          assert.equal(first.status, 'done', `n=${n}: ${first.error}`);
          boundaries = n - 1;
          break;
        }
        assert.equal(first.status, 'failed', `n=${n}`);
        assert.match(first.error ?? '', /injected failure/);
        assert.equal(f.repo.refs.size, 0, `n=${n}: the lock is released after the failure`);
        for (const v of [...injected.setValues, ...f.secretValues.values()]) assert.ok(!plans(first).includes(v) || v === '***', `n=${n}: the secret is not in the result`);
        assert.ok(first.completed.length + first.pending.length > 0);
        // A new run: inspect again, plan again, apply.
        const second = await applyInstall(f.host, await planFor(f));
        assert.equal(second.status, 'done', `n=${n} ${when}: ${second.error}\n${f.writes.join('\n')}`);
        assert.equal(f.repo.pulls.length, 1, `n=${n}: one PR`);
        assert.equal(second.pr, 100, `n=${n}`);
        assert.equal(f.repo.refs.size, 0);
        assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), live ? '0' : '1', `n=${n}: dry-run is as it was or the default`);
        assert.ok(f.repo.secrets.has('FACTORY_SIGNING_KEY'), `n=${n}`);
        const generated = [...injected.setValues];
        assert.ok(generated.length <= 1, `n=${n}: the signing secret was set ${generated.length} times`);
        assert.equal(f.secretValues.get('FACTORY_SIGNING_KEY'), generated[0] ?? f.secretValues.get('FACTORY_SIGNING_KEY'));
        // The install is complete: a third run has nothing to do.
        const writes = f.writes.length;
        const third = await applyInstall(f.host, await planFor(f));
        assert.equal(third.status, 'done');
        assert.equal(f.writes.length, writes, `n=${n}: ${f.writes.slice(writes).join('\n')}`);
        const branch = f.repo.branches.get('factory/install');
        assert.ok(branch?.has('.github/factory.json') && branch.has('.gitignore') && branch.has('.github/workflows/factory-router.yml'), `n=${n}: the PR holds every file`);
      }
      assert.ok(boundaries >= 12, `only ${boundaries} write boundaries were exercised`);
    });
  }
}

test('a failing secret set never puts the generated value in the result or the thrown message', async () => {
  const f = fresh();
  let value = '';
  f.host.setSecret = async (name, v) => {
    value = v;
    throw new Error(`gh secret set ${name} failed: rejected ${v}`);
  };
  const r = await applyInstall(f.host, await planFor(f));
  assert.equal(r.status, 'failed');
  assert.match(value, /^[0-9a-f]{64}$/);
  assert.ok(!plans(r).includes(value));
  assert.match(r.error ?? '', /\[redacted\]/);
  assert.equal(f.repo.refs.size, 0);
  // The same through init.
  const g = fresh();
  let again = '';
  g.host.setSecret = async (name, v) => {
    again = v;
    throw new Error(`gh secret set ${name} failed: rejected ${v}`);
  };
  await assert.rejects(init(g.host, opts()), (err: Error) => {
    assert.ok(!err.message.includes(again) && !(err.stack ?? '').includes(again));
    assert.match(err.message, /Run init again/);
    return true;
  });
});

// ---- competing and concurrent runs --------------------------------------------------------------------------------

test('competing PR creation converges: the PR another run opened is the one used, if it holds what the plan would', async () => {
  const f = fresh();
  const plan = await planFor(f);
  before(f, (m, p) => {
    // Another init gets its pull request in just before this one's request.
    if (m === 'POST' && p.endsWith('/pulls')) f.repo.pulls.push({ number: 500, head: 'factory/install', base: 'main', title: 'Install the agent factory', body: '', state: 'open' });
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.pr, 500);
  assert.equal(f.repo.pulls.length, 1);
  assert.match(r.done.join('\n'), /install PR #500 was opened by another init/);
  assert.ok(r.nextSteps.some((n) => n.text === 'review and merge PR #500'));
  assert.deepEqual(overwrites(f).filter((w) => !w.startsWith('PUT /repos/o/app/contents')), []);
});

test('a competing PR that holds something else is not adopted: replan, and nothing of it is overwritten', async () => {
  const f = fresh();
  const plan = await planFor(f);
  before(f, (m, p) => {
    if (m === 'POST' && p.endsWith('/pulls')) {
      f.repo.branches.get('factory/install')?.set('.gitignore', 'their own content\n');
      f.repo.pulls.push({ number: 500, head: 'factory/install', base: 'main', title: 'theirs', body: '', state: 'open' });
    }
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'replan');
  assert.match(r.error ?? '', /PR #500/);
  assert.equal(f.repo.branches.get('factory/install')?.get('.gitignore'), 'their own content\n');
  assert.equal(r.pr, null);
});

test('two inits at once converge on one branch, one PR and one secret, and keep the dry-run value', async () => {
  // Both plans are made before either apply starts, so both see a repository with no secret and no PR.
  const both = async (f: Fake) => {
    const [p1, p2] = [await planFor(f), await planFor(f)];
    for (const p of [p1, p2]) {
      assert.ok(p.operations.some((op) => op.key === 'secret:FACTORY_SIGNING_KEY'));
      assert.equal(p.operations.find((op) => op.kind === 'files')?.kind === 'files' && p.operations.find((op) => op.kind === 'files')?.pr, null);
    }
    let waits = 0;
    const waiting: ApplyDeps = {
      ...patient,
      sleep: async (ms) => {
        waits++;
        await patient.sleep?.(ms);
      },
    };
    const results = await Promise.all([applyInstall(f.host, p1, waiting), applyInstall(f.host, p2, waiting)]);
    assert.ok(waits > 0, 'one of them had to wait for the other');
    return { results, p1 };
  };
  const f = fresh();
  const values = setValues(f);
  const { results } = await both(f);
  for (const r of results) {
    assert.equal(r.status, 'done', r.error);
    assert.equal(r.pr, 100);
  }
  assert.equal(f.repo.pulls.length, 1);
  assert.equal(values.length, 1, 'the signing key was set once');
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.equal(f.repo.refs.size, 0);
  assert.deepEqual(overwrites(f).filter((w) => !w.startsWith('PUT /repos/o/app/contents')), []);
  // The same with a live factory: its mode is kept by both, and neither plan had a variable to set.
  const live = fresh((r) => r.variables.set('FACTORY_DRY_RUN', '0'));
  assert.equal((await planFor(live)).operations.some((op) => op.key === 'setting:variable:FACTORY_DRY_RUN'), false);
  const liveValues = setValues(live);
  const { results: liveResults } = await both(live);
  assert.deepEqual(liveResults.map((r) => r.status), ['done', 'done']);
  assert.equal(live.repo.variables.get('FACTORY_DRY_RUN'), '0');
  assert.equal(liveValues.length, 1);
  assert.equal(live.repo.pulls.length, 1);
});

// ---- the install lock ---------------------------------------------------------------------------------------------

const heldBy = (f: Fake, nonce = 'deadbeef') => {
  f.repo.madeCommits.set('c0ffee'.padEnd(40, '0'), JSON.stringify({ lock: 'agent-factory install', nonce, at: '2026-12-01T10:00:00.000Z' }));
  f.repo.refs.set(LOCK_REF, 'c0ffee'.padEnd(40, '0'));
};

test('a held lock is never taken over: nothing is written, and the diagnostic says who holds it and how to clear an abandoned one', async () => {
  const f = fresh();
  heldBy(f);
  const r = await applyInstall(f.host, await planFor(f), impatient);
  assert.equal(r.status, 'failed');
  assert.deepEqual(f.writes, []);
  assert.match(r.error ?? '', /another install is running|holds the install lock/);
  assert.match(r.error ?? '', /deadbeef/);
  assert.match(r.error ?? '', /2026-12-01T10:00:00/);
  assert.match(r.error ?? '', /gh api -X DELETE repos\/o\/app\/git\/refs\/factory\/install-lock/);
  assert.equal(f.repo.refs.get(LOCK_REF), 'c0ffee'.padEnd(40, '0'), 'the lock is still there');
  assert.equal(r.pr, null);
});

test('a held lock that is released while a run waits lets it proceed', async () => {
  const f = fresh();
  heldBy(f);
  let polls = 0;
  const r = await applyInstall(f.host, await planFor(f), {
    lockWaitMs: 10_000,
    lockPollMs: 1,
    sleep: async () => {
      if (++polls === 3) f.repo.refs.delete(LOCK_REF);
    },
  });
  assert.equal(r.status, 'done', r.error);
  assert.equal(polls, 3);
});

test('the wait for a lock is bounded', async () => {
  const f = fresh();
  heldBy(f);
  let polls = 0;
  const r = await applyInstall(f.host, await planFor(f), { lockWaitMs: 50, lockPollMs: 10, sleep: async () => void polls++ });
  assert.equal(r.status, 'failed');
  assert.ok(polls >= 1 && polls <= 6, `${polls} polls`);
});

test('a run that finds nothing to write never touches the lock, even when one is held', async () => {
  const f = installed();
  heldBy(f);
  const r = await applyInstall(f.host, await planFor(f), impatient);
  assert.equal(r.status, 'done', r.error);
  assert.deepEqual(f.writes, []);
});

test('only the owner releases: a lock that was replaced during the run is left alone and the run stops', async () => {
  const f = fresh();
  const plan = await planFor(f);
  let swapped = false;
  before(f, (m, p) => {
    if (!swapped && m === 'POST' && p.endsWith('/labels')) {
      swapped = true;
      heldBy(f, 'intruder');
    }
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /install lock/);
  assert.match(r.error ?? '', /intruder|no longer yours|taken over/);
  assert.equal(f.repo.refs.get(LOCK_REF), 'c0ffee'.padEnd(40, '0'), 'the other owner\'s lock is untouched');
  assert.equal(f.writes.filter((w) => w.startsWith('DELETE ')).length, 0);
  assert.equal(f.repo.pulls.length, 0, 'no operation ran after the lock was lost');
});

test('a lock that cannot be released is reported with the way to clear it, and does not turn a finished install into a failure', async () => {
  const f = fresh();
  const call = f.host.gh.call;
  f.host.gh.call = async (m, p, b) => {
    if (m === 'DELETE' && p.includes('/git/refs/factory/')) throw new Error('boom');
    return call(m, p, b);
  };
  const r = await applyInstall(f.host, await planFor(f));
  assert.equal(r.status, 'done', r.error);
  assert.ok(r.nextSteps.some((n) => n.key === 'install-lock' && /gh api -X DELETE repos\/o\/app\/git\/refs\/factory\/install-lock/.test(n.text)), JSON.stringify(r.nextSteps));
  // The next run is stopped by it, with the diagnostic, rather than by a silent takeover.
  const g = await applyInstall(f.host, await planFor(f), impatient);
  assert.equal(g.status, 'done', 'there was nothing left to write, so the lock was not needed');
});

test('a lock that GitHub accepts but cannot read back is not a lock: the run removes its own ref and stops', async () => {
  const f = fresh();
  f.repo.unreadableRefs.add(LOCK_REF);
  const r = await applyInstall(f.host, await planFor(f), impatient);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /cannot be read back/);
  assert.equal(f.repo.refs.size, 0, 'its own unreadable ref was deleted');
  assert.deepEqual(f.writes.filter((w) => !w.includes('/git/commits') && !w.includes('/git/refs')), [], 'nothing else was written');
  // If even the delete fails, the message gives the command.
  const g = fresh();
  g.repo.unreadableRefs.add(LOCK_REF);
  const call = g.host.gh.call;
  g.host.gh.call = async (m, p, b) => {
    if (m === 'DELETE') throw new Error('boom');
    return call(m, p, b);
  };
  const stuck = await applyInstall(g.host, await planFor(g), impatient);
  assert.equal(stuck.status, 'failed');
  assert.match(stuck.error ?? '', /gh api -X DELETE repos\/o\/app\/git\/refs\/factory\/install-lock/);
});

test('an existing lock ref that cannot be read is reported with the clear command, not as a GitHub refusal', async () => {
  const f = fresh();
  heldBy(f);
  f.repo.unreadableRefs.add(LOCK_REF);
  const r = await applyInstall(f.host, await planFor(f), impatient);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /gh api -X DELETE repos\/o\/app\/git\/refs\/factory\/install-lock/);
  assert.ok(f.repo.refs.has(LOCK_REF), 'it is not removed automatically');
  assert.equal(f.repo.pulls.length, 0);
  assert.deepEqual(f.writes.filter((w) => !w.includes('/git/commits') && !w.includes('/git/refs')), []);
  // A read that errors rather than answering 404 is treated the same.
  const g = fresh();
  heldBy(g);
  const call = g.host.gh.call;
  g.host.gh.call = async (m, p, b) => {
    if (m === 'GET' && p.includes('/git/ref/factory/')) throw new GitHubError('GitHub GET failed with 500', 500);
    return call(m, p, b);
  };
  const broken = await applyInstall(g.host, await planFor(g), impatient);
  assert.equal(broken.status, 'failed');
  assert.match(broken.error ?? '', /cannot be read.*gh api -X DELETE/s);
});

test('the lock is checked again before the branch is made, before each file and before the PR is opened', async () => {
  const lose = async (trigger: (m: string, p: string, puts: number) => boolean) => {
    const f = fresh();
    const plan = await planFor(f);
    const files = plan.operations.find((op) => op.kind === 'files');
    let puts = 0;
    before(f, (m, p) => {
      if (m === 'PUT' && p.includes('/contents/')) puts++;
      if (trigger(m, p, puts)) heldBy(f, 'intruder');
    });
    const r = await applyInstall(f.host, plan);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /no longer yours/);
    assert.equal(f.repo.refs.get(LOCK_REF), 'c0ffee'.padEnd(40, '0'), 'the other owner\'s lock is untouched');
    assert.equal(f.repo.pulls.length, 0);
    return { f, puts, files: files?.kind === 'files' ? files.files.length : 0 };
  };
  // Lost just before the branch is made.
  const early = await lose((m, p) => m === 'GET' && p.endsWith('/git/ref/heads/factory/install'));
  assert.equal(early.f.repo.branches.has('factory/install'), false);
  // Lost during the first file: the second is not written.
  const mid = await lose((m, _p, puts) => m === 'PUT' && puts === 1);
  assert.equal(mid.puts, 1);
  // Lost during the last file: every file is there, the PR is not opened.
  const last = await lose((m, _p, puts) => m === 'PUT' && puts === 5);
  assert.equal(last.files, 5);
  assert.equal(last.puts, 5);
});

test('a default branch that moves while the PR is opened is a next step, not a failure', async () => {
  const f = fresh();
  const plan = await planFor(f);
  before(f, (m, p) => {
    if (m === 'POST' && p.endsWith('/pulls')) f.repo.branches.get('main')?.set('README.md', '# app, edited\n');
  });
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.pr, 100);
  const moved = r.nextSteps.find((n) => n.key === 'base-moved');
  assert.match(moved?.text ?? '', /main moved from head-of.*PR #100|main moved from .* to .*PR #100/);
  // Not moved: no such step.
  const g = fresh();
  assert.equal((await applyInstall(g.host, await planFor(g))).nextSteps.some((n) => n.key === 'base-moved'), false);
});

// ---- partial state and the install branch -------------------------------------------------------------------------

test('a branch left by an interrupted run is resumed: what it holds is kept, the rest is written, nothing is reset', async () => {
  const f = fresh();
  const plan = await planFor(f);
  // The first run got as far as two files.
  const files = plan.operations.find((op) => op.kind === 'files');
  assert.equal(files?.kind, 'files');
  if (files?.kind !== 'files') return;
  const [one, two] = files.files;
  f.repo.branches.set('factory/install', new Map([...(f.repo.branches.get('main') ?? []), [one?.path ?? '', one?.content ?? ''], [two?.path ?? '', two?.content ?? '']]));
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.equal(f.repo.pulls.length, 1);
  assert.ok(!f.writes.some((w) => w.startsWith('PATCH ')), 'the branch was not reset');
  for (const file of files.files) assert.equal(f.repo.branches.get('factory/install')?.get(file.path), file.content);
});

test('a branch that holds other content and has no PR is not reset: the run stops and says how to clear it', async () => {
  const f = fresh();
  const plan = await planFor(f);
  f.repo.branches.set('factory/install', new Map([...(f.repo.branches.get('main') ?? []), ['.gitignore', 'somebody\'s work\n']]));
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /factory\/install/);
  assert.match(r.error ?? '', /git\/refs\/heads\/factory\/install/);
  assert.equal(f.repo.branches.get('factory/install')?.get('.gitignore'), 'somebody\'s work\n');
  assert.equal(f.repo.pulls.length, 0);
  assert.ok(!f.writes.some((w) => w.startsWith('PATCH ') || w.startsWith('PUT /repos/o/app/contents')));
  assert.equal(f.repo.refs.size, 0);
});

// ---- the control record --------------------------------------------------------------------------------------------

test('a control record that is due now but has no way to run is a next step, and stays pending', async () => {
  const f = installed((r) => r.variables.delete('FACTORY_CONTROL_ISSUE'));
  const plan = await planFor(f);
  assert.deepEqual(plan.operations.map((op) => op.key), ['control:init']);
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.deepEqual(r.pending, ['control:init']);
  assert.match(r.nextSteps.map((n) => n.text).join('\n'), /run init again to create the control record/);
  assert.deepEqual(f.writes, []);
});

// The factory as installed and merged, short of its labels and its control record.
const needsLabelsAndControl = (plan?: ControlWorld['plan']) =>
  controlWorld({
    plan,
    change: (f) => {
      f.repo.variables.delete('FACTORY_CONTROL_ISSUE');
      f.repo.labels.clear();
    },
  });

test('the control record is created once its caller is merged, after the lock is released', async () => {
  const w = needsLabelsAndControl();
  let lockHeldAtDispatch: boolean | null = null;
  before(w, (m, p) => {
    if (m === 'POST' && p.endsWith('/dispatches')) lockHeldAtDispatch = w.f.repo.refs.has(LOCK_REF);
  });
  const plan = await planFor(w.f);
  assert.equal(plan.operations.at(-1)?.key, 'control:init');
  const r = await applyInstall(w.host, plan, { control: w.env });
  assert.equal(r.status, 'done', r.error);
  assert.equal(lockHeldAtDispatch, false, 'a run that waits minutes for a workflow does not hold the install lock');
  assert.ok(r.completed.includes('control:init'));
  assert.deepEqual(r.pending, []);
  assert.match(r.done.join('\n'), /created control issue #4/);
  assert.equal(w.f.repo.variables.get('FACTORY_CONTROL_ISSUE'), '4');
});

test('control init failing does not fail the install: it is a next step, and the operation stays pending', async () => {
  const w = needsLabelsAndControl(() => ({ conclusion: 'failure' }));
  const r = await applyInstall(w.host, await planFor(w.f), { control: w.env });
  assert.equal(r.status, 'done', r.error);
  assert.deepEqual(r.pending, ['control:init']);
  assert.match(r.nextSteps.map((n) => n.text).join('\n'), /control init did not finish.*run init again/s);
  assert.equal(w.f.repo.variables.has('FACTORY_CONTROL_ISSUE'), false);
  assert.equal(w.f.repo.refs.size, 0);
});

test('an aborted run stops before the next operation, releases the lock it owns and keeps what it did', async () => {
  const f = fresh();
  const plan = await planFor(f);
  const stop = new AbortController();
  before(f, (m, p) => {
    if (m === 'POST' && p.endsWith('/labels') && !stop.signal.aborted) stop.abort();
  });
  const r = await applyInstall(f.host, plan, { ...patient, signal: stop.signal });
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /interrupted/);
  assert.equal(f.repo.refs.has(LOCK_REF), false);
  assert.ok(r.completed.length > 0 && r.pending.length > 0);
  assert.equal(f.repo.pulls.length, 0);
  assert.equal(f.writes.filter((w) => w.startsWith('POST') && w.endsWith('/labels')).length, 1, 'the write that had begun finished; no other started');
  // Nothing was done twice by finishing: the rest completes.
  const again = await applyInstall(f.host, await planFor(f), patient);
  assert.equal(again.status, 'done');
  assert.equal(f.repo.pulls.length, 1);
});

test('an abort while waiting for another install leaves that install\'s lock alone', async () => {
  const f = fresh();
  f.repo.madeCommits.set('c0ffee', '{}');
  f.repo.refs.set(LOCK_REF, 'c0ffee');
  const stop = new AbortController();
  const r = await applyInstall(f.host, await planFor(f), { lockWaitMs: 60_000, lockPollMs: 1, sleep: async () => stop.abort(), signal: stop.signal });
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /interrupted/);
  assert.equal(f.repo.refs.get(LOCK_REF), 'c0ffee');
  assert.equal(f.writes.filter((w) => !w.includes('/git/')).length, 0);
});
