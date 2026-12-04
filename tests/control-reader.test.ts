import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readPause, readPauseValue } from '../router/control.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { probe } from '../scripts/probe-control.ts';

const PATH = '/repos/o/r/actions/variables/FACTORY_PAUSED';

// A Gh whose one variable answers as given: a payload, or a failure to throw.
function variableGh(answer: unknown | (() => never), seen: string[] = []): Gh {
  return {
    repo: 'o/r',
    call: async (method, path) => {
      seen.push(`${method} ${path}`);
      if (typeof answer === 'function') return answer();
      return answer;
    },
  };
}
const status = (code: number) => () => {
  throw new GitHubError(`GitHub GET ${PATH} failed with ${code}`, code);
};
const missingVariableGh = variableGh(status(404));
const forbiddenGh = variableGh(status(403));

test('readPause distinguishes missing from forbidden', async () => {
  assert.equal(await readPause(missingVariableGh), false);
  await assert.rejects(readPause(forbiddenGh));
});

test('readPause reads the exact repository variable through GET', async () => {
  const seen: string[] = [];
  await readPause(variableGh({ name: 'FACTORY_PAUSED', value: '1' }, seen));
  assert.deepEqual(seen, [`GET ${PATH}`]);
});

test('readPause applies the existing pause truth rules to the value', async () => {
  const paused = async (value: unknown) => readPause(variableGh({ name: 'FACTORY_PAUSED', value }));
  assert.equal(await paused(''), false, 'empty is not paused');
  assert.equal(await paused('0'), false);
  assert.equal(await paused('1'), true);
  assert.equal(await paused('true'), true, 'a typo value fails safe: paused');
  assert.equal(await paused('o'), true);
  assert.equal(await paused(' 0'), true, 'only exactly 0 resumes');
});

test('readPauseValue returns null for a missing variable and the raw value otherwise', async () => {
  assert.equal(await readPauseValue(missingVariableGh), null);
  assert.equal(await readPauseValue(variableGh({ value: '0' })), '0');
});

test('readPause fails closed on every other failure', async () => {
  for (const code of [401, 403, 429, 500, 502]) await assert.rejects(readPause(variableGh(status(code))), (e) => e instanceof GitHubError && e.status === code, `status ${code}`);
  const network = variableGh(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(readPause(network), /fetch failed/);
});

test('readPause throws on a malformed success payload instead of reading it as unpaused', async () => {
  for (const payload of [undefined, null, 'x', [], {}, { name: 'FACTORY_PAUSED' }, { value: 1 }, { value: null }, { value: ['1'] }]) {
    await assert.rejects(readPause(variableGh(payload)), /malformed/i, JSON.stringify(payload));
  }
});

test('probe records a status and a boolean per read, never the value', async () => {
  const answers: unknown[] = [{ value: '0' }, { value: '1' }];
  const gh: Gh = { repo: 'o/r', call: async () => answers.shift() };
  const waits: number[] = [];
  const out = await probe(gh, { reads: 2, intervalMs: 5, contextValue: '0', wait: async (ms) => void waits.push(ms) });
  assert.deepEqual(out.reads, [
    { read: 1, status: 200, paused: false },
    { read: 2, status: 200, paused: true },
  ]);
  assert.equal(out.contextPaused, false);
  assert.deepEqual(waits, [5], 'waits between reads only');
  assert.doesNotMatch(JSON.stringify(out), /"value"/);
});

test('probe reports a forbidden read as a status, not as unpaused', async () => {
  const out = await probe(forbiddenGh, { reads: 1, intervalMs: 0, contextValue: '', wait: async () => {} });
  assert.deepEqual(out.reads, [{ read: 1, status: 403, paused: null }]);
  const missing = await probe(missingVariableGh, { reads: 1, intervalMs: 0, contextValue: '', wait: async () => {} });
  assert.deepEqual(missing.reads, [{ read: 1, status: 404, paused: false }]);
});

test('the probe workflow fixture only reads, and outputs only booleans and status codes', () => {
  const yml = readFileSync(new URL('./fixtures/pause-probe.yml', import.meta.url), 'utf8');
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m, 'manually dispatched only');
  assert.doesNotMatch(yml, /^ {2}(push|pull_request\w*|schedule|issues|issue_comment):/m);
  assert.match(yml, /permissions: \{ contents: read, actions: read \}/);
  assert.doesNotMatch(yml, /: write\b/, 'no write permission anywhere');
  assert.doesNotMatch(yml, /secrets\.(?!GITHUB_TOKEN)/, 'no secret but the job token');
  assert.doesNotMatch(yml, /FACTORY_SIGNING_KEY|CLAUDE_CODE_OAUTH_TOKEN/);
  assert.doesNotMatch(yml, /echo[^\n]*(token|TOKEN)/, 'the token is never echoed');
  assert.match(yml, /node --no-warnings scripts\/probe-control\.ts/);
  for (const m of yml.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(m[1] ?? '', /@[0-9a-f]{40}$/, 'actions pinned to a full SHA');
});

test('probe reports each read as it happens, so an operator can change the variable between reads', async () => {
  const seen: string[] = [];
  const gh: Gh = { repo: 'o/r', call: async () => ({ value: '0' }) };
  await probe(gh, { reads: 2, intervalMs: 0, contextValue: '', wait: async () => void seen.push('wait'), onRead: (r) => seen.push(`read${r.read}`) });
  assert.deepEqual(seen, ['read1', 'wait', 'read2']);
});
