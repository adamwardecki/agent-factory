import assert from 'node:assert/strict';
import { test } from 'node:test';
import { doctor, hasErrors, preflight, report } from '../cli/doctor.ts';
import { aiSecretRead, CALLER_PATHS } from '../cli/repo.ts';
import { ROUTER_LOGIN } from '../router/config.ts';
import { inspectControl } from '../router/control-report.ts';
import { type FactoryState, renderState } from '../router/markers.ts';
import { sign } from '../router/sign.ts';
import { factoryWith, installed, messages, NEXT, PIN } from './cli-fixtures.ts';
import { ATTEMPT, type ControlWorld, controlWorld, HEAD, stageRun } from './control-world.ts';
import type { Fake, FakeRepo } from './fake-github.ts';
import { KEY, SINCE } from './guard-fixtures.ts';
import { setupWorld } from './setup-world.ts';

test('doctor on a fully installed repo reports no errors or warnings', async () => {
  const findings = await doctor(installed().host);
  assert.equal(messages(findings, 'error'), '');
  assert.equal(messages(findings, 'warning'), '');
  assert.match(messages(findings, 'info'), /dry run \(FACTORY_DRY_RUN is "1"\)/);
  assert.match(messages(findings, 'info'), /no issues in flight/);
});

test('each doctor check fires on its fixture', async () => {
  const set = (path: string, text: string) => (r: FakeRepo) => r.branches.get('main')?.set(path, text);
  const edit = (path: string, from: string, to: string) => (r: FakeRepo) => r.branches.get('main')?.set(path, (r.branches.get('main')?.get(path) ?? '').replaceAll(from, to));
  const cases: [string, (r: FakeRepo) => void, 'error' | 'warning' | 'info', RegExp][] = [
    ['no admin', (r) => { r.admin = false; }, 'error', /no admin access/],
    ['no workflow scope', (r) => { r.scopes = ['repo']; }, 'error', /gh auth refresh -s workflow/],
    ['fine-grained token', (r) => { r.scopes = null; }, 'warning', /reports no scopes/],
    ['Actions off', (r) => { r.actionsEnabled = false; }, 'error', /Actions is turned off/],
    ['local actions only', (r) => { r.allowedActions = 'local_only'; }, 'error', /only allows actions from this repo/],
    ['policy without GitHub\'s actions', (r) => { r.allowedActions = 'selected'; r.selected = { github_owned_allowed: false, patterns_allowed: ['o/agent-factory/*', 'anthropics/*'] }; }, 'error', /actions made by GitHub/],
    ['PR setting off', (r) => { r.workflow.can_approve_pull_request_reviews = false; }, 'error', /create and approve pull requests" is off/],
    ['organisation lock', (r) => { r.orgOwned = true; r.orgAllowsPrs = false; }, 'error', /organisation o doesn't let Actions/],
    ['organisation unreadable', (r) => { r.orgOwned = true; r.orgAllowsPrs = 'unreadable'; }, 'info', /couldn't read the organisation's/],
    ['pull request rule on factory branches', (r) => { r.branchRules = { ...r.branchRules, 'factory/issue-1': [{ type: 'pull_request' }] }; }, 'error', /requires a pull request/],
    ['label differs in case', (r) => { r.labels.delete('ready-for-agent'); r.labels.add('Ready-For-Agent'); }, 'error', /Ready-For-Agent.*ready-for-agent/],
    ['signed commits', (r) => { r.branchRules = { ...r.branchRules, 'factory/issue-1': [{ type: 'required_signatures' }] }; }, 'error', /requires signed commits/],
    ['no force push', (r) => { r.branchRules = { ...r.branchRules, 'factory/issue-1': [{ type: 'non_fast_forward' }] }; }, 'error', /blocks force pushes/],
    ['rules unreadable', (r) => { r.branchRules = null; }, 'info', /couldn't read the rules for factory\/issue-\*/],
    ['bad config', set('.github/factory.json', '{ "version": 1, "riskypaths": [] }'), 'error', /unknown field "riskypaths"/],
    ['version 2 mixed with version 1 fields', set('.github/factory.json', '{ "version": 2, "roles": { "queue": ["alice"] }, "toolchain": { "node": "24.x" }, "environment": { "commands": { "test": "npm test" } } }'), 'error', /factory\.json: toolchain is a version 1 field/],
    ['version 2 setup that is a command', set('.github/factory.json', '{ "version": 2, "roles": { "queue": ["alice"] }, "environment": { "setup": ["npm ci && make"], "commands": { "test": "npm test" } } }'), 'error', /environment\.setup\[0\] must be a relative path to a script file/],
    ['version 3', set('.github/factory.json', '{ "version": 3, "roles": { "queue": ["alice"] } }'), 'error', /version 3.*expected 1 or 2/],
    ['config not JSON', set('.github/factory.json', '{'), 'error', /\.github\/factory\.json: /],
    ['no config', (r) => { r.branches.get('main')?.delete('.github/factory.json'); }, 'error', /factory\.json is missing on main; run init/],
    ['unknown pin', edit('.github/workflows/factory-stage.yml', PIN, 'c'.repeat(40)), 'error', /isn't a commit of o\/agent-factory/],
    ['other factory', edit('.github/workflows/factory-stage.yml', 'o/agent-factory', 'x/fork'), 'warning', /pins x\/fork, not o\/agent-factory/],
    ['other interface', edit('.github/workflows/factory-router.yml', 'interface: 1', 'interface: 2'), 'error', /caller interface 2/],
    ['no pin', set('.github/workflows/factory-router.yml', 'name: factory-router\n'), 'error', /no pinned/],
    ['legacy install without the control caller', (r) => { r.branches.get('main')?.delete('.github/workflows/factory-control.yml'); }, 'error', /factory-control\.yml is missing on main; this install predates signed control: run `upgrade <sha>`/],
    ['legacy install without the setup caller', (r) => { r.branches.get('main')?.delete('.github/workflows/factory-setup.yml'); }, 'error', /factory-setup\.yml is missing on main; this install predates setup verification: run `upgrade <sha>`/],
    ['control not initialised', (r) => { r.variables.delete('FACTORY_CONTROL_ISSUE'); }, 'warning', /control not initialised \(FACTORY_CONTROL_ISSUE is unset\)/],
    ['control issue variable is not an issue number', (r) => { r.variables.set('FACTORY_CONTROL_ISSUE', 'x'); }, 'error', /FACTORY_CONTROL_ISSUE is "x", not an issue number/],
    ['no labels', (r) => { r.labels.delete('agent:queued'); }, 'error', /missing labels: agent:queued/],
    ['no signing key', (r) => { r.secrets.delete('FACTORY_SIGNING_KEY'); }, 'error', /FACTORY_SIGNING_KEY secret is missing/],
    ['no Claude token', (r) => { r.secrets.delete('FACTORY_AI_TOKEN'); }, 'error', /claude setup-token/],
    ['no .gitignore line', set('.gitignore', 'dist/\n'), 'warning', /doesn't list \.factory\//],
    ['required checks', (r) => { r.branchRules = { main: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } }, { type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }; }, 'info', /main requires test: on a factory PR/],
    ['no review rule', (r) => { r.branchRules = {}; }, 'warning', /doesn't require an approving review/],
    ['CLA', (r) => { r.protection = { required_status_checks: { contexts: ['license/cla'] }, required_pull_request_reviews: { required_approving_review_count: 1 } }; }, 'warning', /license\/cla is required/],
    ['live', (r) => { r.variables.set('FACTORY_DRY_RUN', '0'); }, 'info', /^live/m],
    ['paused', (r) => { r.variables.set('FACTORY_PAUSED', '1'); }, 'info', /paused \(FACTORY_PAUSED is "1"\)/],
    ['in flight', (r) => { r.issues.push({ number: 7, labels: ['agent:building'] }); }, 'info', /in flight: #7/],
  ];
  for (const [name, change, level, re] of cases) assert.match(messages(await doctor(installed(change).host), level), re, name);
});

test('a valid version-2 configuration passes the config check', async () => {
  const f = installed((r) => r.branches.get('main')?.set('.github/factory.json', JSON.stringify({ version: 2, roles: { queue: ['alice'] }, environment: { workingDirectory: 'packages/app', setup: ['scripts/setup.sh'], commands: { test: 'npm test' } } })));
  const findings = await doctor(f.host);
  assert.equal(findings.filter((x) => x.check === 'config').length, 0, messages(findings));
});

test('doctor reports the runner, and for macOS warns about the cost, says the agents stay on Ubuntu, and flags SwiftPM without --disable-sandbox', async () => {
  const at = (environment: Record<string, unknown>) => installed((r) => r.branches.get('main')?.set('.github/factory.json', JSON.stringify({ version: 2, roles: { queue: ['alice'] }, environment })));
  const ubuntu = (await doctor(at({ commands: { test: 'npm test' } }).host)).filter((f) => f.check === 'runner');
  assert.deepEqual(ubuntu, [{ level: 'info', check: 'runner', message: "verify runs the repository's commands on ubuntu-latest" }]);
  // Version 1 reads the same: it has no runner, and runs on Ubuntu.
  assert.match(messages((await doctor(installed().host)).filter((f) => f.check === 'runner')), /on ubuntu-latest/);
  const mac = (await doctor(at({ runner: 'macos', commands: { typecheck: 'swift build', test: 'swift test --disable-sandbox' } }).host)).filter((f) => f.check === 'runner');
  assert.match(messages(mac, 'warning'), /on macos-15 \(environment\.runner "macos"\): macOS runner minutes cost about 10x Linux minutes on private repositories/);
  assert.match(messages(mac, 'info'), /agent stages \(plan, build, review, fix\) stay on ubuntu-latest/);
  assert.match(messages(mac, 'warning'), /environment\.commands\.typecheck runs SwiftPM without --disable-sandbox/);
  assert.doesNotMatch(messages(mac), /commands\.test runs SwiftPM/);
  assert.equal(hasErrors(mac), false, 'a choice that costs more is not an error');
});

test('without admin access doctor says so and stops, instead of failing on the settings it can\'t read', async () => {
  const findings = await doctor(installed((r) => { r.admin = false; }).host);
  assert.match(messages(findings, 'error'), /no admin access/);
  assert.equal(findings.filter((f) => f.level === 'error').length, 1, messages(findings));
});

test('doctor checks the callers\' interface against the release they pin, not against this clone', async () => {
  const f = installed((r) => {
    for (const p of CALLER_PATHS) r.branches.get('main')?.set(p, (r.branches.get('main')?.get(p) ?? '').replaceAll('interface: 1', 'interface: 2'));
  });
  f.factory.commits = factoryWith({ [PIN]: [2, 1] }).commits;
  assert.doesNotMatch(messages(await doctor(f.host), 'error'), /interface/);
});

test('doctor names an open install PR instead of reporting its files missing', async () => {
  const f = installed((r) => {
    r.branches.get('main')?.delete('.github/factory.json');
    r.pulls.push({ number: 9, head: 'factory/install', base: 'main', title: 'Install', body: '', state: 'open' });
  });
  const findings = await doctor(f.host);
  assert.match(messages(findings, 'info'), /\.github\/factory\.json is in install PR #9, not yet merged/);
  assert.doesNotMatch(messages(findings, 'error'), /factory\.json/);
});

test('the preflight leaves out what init sets up itself', async () => {
  const f = installed((r) => {
    r.workflow.can_approve_pull_request_reviews = false;
    r.labels.clear();
    r.secrets.clear();
  });
  assert.equal(messages(await preflight(f.host), 'error'), '');
});

test('the report lists errors first, then warnings, then the rest', () => {
  const text = report([
    { level: 'info', check: 'a', message: 'three' },
    { level: 'error', check: 'b', message: 'one' },
    { level: 'warning', check: 'c', message: 'two' },
  ]);
  assert.deepEqual(text.split('\n').map((l) => l.split(' ').pop()), ['one', 'two', 'three']);
});

test('doctor says how to go live only when it found no error and setup is verified', async () => {
  // Everything is in place, but setup has never been verified: it says to verify, and does not say how to go live.
  const clean = await doctor(installed().host);
  assert.match(messages(clean, 'info'), /readiness: verification-required/);
  assert.match(messages(clean, 'info'), /verify-setup --repo o\/app/);
  assert.doesNotMatch(report(clean), /--body 0/);
  assert.equal(hasErrors(clean), false, 'unverified setup is information, not an error');
  // A verification of this exact repository state, within the day: now it is ready, and the way to go live is a command for the person.
  const w = setupWorld();
  w.seed({ startedAt: new Date(w.clock.t - 30 * 60_000).toISOString() });
  const ready = await doctor(w.host, { now: w.env.now });
  assert.match(messages(ready, 'info'), /readiness: ready-dry-run/);
  assert.match(messages(ready, 'info'), /gh variable set FACTORY_DRY_RUN --body 0 --repo o\/app/);
  const broken = await doctor(installed((r) => { r.secrets.delete('FACTORY_AI_TOKEN'); }).host);
  assert.match(messages(broken, 'error'), /FACTORY_AI_TOKEN/);
  assert.match(messages(broken, 'info'), /dry run \(FACTORY_DRY_RUN is "1"\)/);
  assert.match(messages(broken, 'info'), /not assessed while the errors above remain/);
  assert.doesNotMatch(report(broken), /go live|--body 0/);
});



// ---- every reference, every caller, the real pins ----------------------------------------------------------------------------

const OTHER = 'c'.repeat(40);
const make = (...edits: ((f: Fake) => void)[]): Fake => makeAt('o/app', ...edits);
// A repository whose owner is not the factory's: GitHub's policy admits nothing of the factory's without a pattern.
const makeAt = (name: string, ...edits: ((f: Fake) => void)[]): Fake => {
  const f = installed(() => {}, name);
  for (const e of edits) e(f);
  return f;
};
const main = (f: Fake) => f.repo.branches.get('main');
const editCaller = (name: string, from: string | RegExp, to: string) => (f: Fake) => main(f)?.set(`.github/workflows/${name}`, (main(f)?.get(`.github/workflows/${name}`) ?? '').replace(from, to));
const errors = async (f: Fake, o = {}) => messages(await doctor(f.host, { readiness: false, ...o }), 'error');

test('a second reference in a caller with a different pin is an error, and so are mixed pins across callers', async () => {
  // The stage caller carries two references (stage and verify): the second one moved to another commit.
  const f = installed();
  f.factory.commits.set(OTHER, new Map(f.factory.commits.get(PIN) ?? []));
  editCaller('factory-stage.yml', /(verify\.yml@)a{40}/, `$1${OTHER}`)(f);
  const text = await errors(f);
  assert.match(text, /factory-stage\.yml references different pins \(.*stage\.yml@aaaaaaa, .*verify\.yml@ccccccc\)/);
  assert.match(text, /the installed callers pin different commits \(.*aaaaaaa.*ccccccc/);
  assert.equal(hasErrors(await doctor(f.host, { readiness: false })), true);
  // The same pin everywhere but in another caller: mixed across files.
  const g = installed();
  g.factory.commits.set(NEXT, new Map(g.factory.commits.get(PIN) ?? []));
  editCaller('factory-control.yml', PIN, NEXT)(g);
  assert.match(await errors(g), /the installed callers pin different commits \(aaaaaaa: factory-router\.yml, factory-stage\.yml, factory-setup\.yml; bbbbbbb: factory-control\.yml\)/);
});

test('syntax the reader does not understand is an error naming the line, never a guess, and a tag or branch is not a pin', async () => {
  const cases: [string, string | RegExp, string, RegExp][] = [
    ['a quoted reference', /uses: (\S+)/, 'uses: "$1"', /factory-router\.yml uses syntax doctor does not read.*line \d+ is not a reference this CLI reads/],
    ['a tag', /(router\.yml@)a{40}/, '$1v1', /references v1, which is not a full commit SHA/],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, written into a caller
    ['an expression', /uses: \S+/, 'uses: ${{ vars.FACTORY_REF }}', /does not read/],
    ['a flow mapping', /uses: (\S+)/, '{ uses: $1 }', /does not read/],
  ];
  for (const [name, from, to, re] of cases) {
    const f = make(editCaller('factory-router.yml', from, to));
    assert.match(await errors(f), re, name);
  }
  // A comment that mentions uses: is not a reference.
  const note = make(editCaller('factory-router.yml', 'name: factory-router', 'name: factory-router\n# uses: o/x/.github/workflows/router.yml@v1'));
  assert.equal(await errors(note), '');
  // A caller with another factory workflow name is not one of the factory's.
  const odd = make(editCaller('factory-router.yml', 'router.yml@', 'surprise.yml@'));
  assert.match(await errors(odd), /references surprise\.yml, which is not a workflow of the factory/);
});

test('every interface line is checked, not the first', async () => {
  const f = make(editCaller('factory-stage.yml', /(verify:[\s\S]*?interface: )1/, '$12'));
  assert.match(await errors(f), /factory-stage\.yml speaks caller interface 2; the release it pins speaks 1/);
});

const STAGE_YML = (sha: string) => `jobs:\n  agent:\n    steps:\n      - uses: anthropics/claude-code-action@${sha} # v1\n      - uses: actions/checkout@${'e'.repeat(40)}\n`;
const CLAUDE = 'f'.repeat(40);
const selected = (patterns: string[]) => (f: Fake) => {
  f.repo.allowedActions = 'selected';
  f.repo.selected = { github_owned_allowed: true, patterns_allowed: patterns };
  f.factory.commits.get(PIN)?.set('.github/workflows/stage.yml', STAGE_YML(CLAUDE));
};

test('the allowed-actions policy is evaluated against the actual pins, not a placeholder', async () => {
  // A policy that allows exactly the real pins: the old placeholder (a zero SHA) refused it.
  const exact = makeAt('u/app', selected([`o/agent-factory/.github/workflows/router.yml@${PIN}`, `o/agent-factory/.github/workflows/stage.yml@${PIN}`, `o/agent-factory/.github/workflows/verify.yml@${PIN}`, `o/agent-factory/.github/workflows/control.yml@${PIN}`, `o/agent-factory/.github/workflows/setup.yml@${PIN}`, `anthropics/claude-code-action@${CLAUDE}`]));
  assert.equal(await errors(exact), '');
  // The same policy with one workflow pinned to another commit refuses that reference, naming it with its commit.
  const stale = makeAt('u/app', selected([`o/agent-factory/.github/workflows/*@${OTHER}`, `anthropics/claude-code-action@${CLAUDE}`]));
  assert.match(await errors(stale), new RegExp(`doesn't admit o/agent-factory/\\.github/workflows/router\\.yml@${PIN}`));
  // The third-party action is the release's own pin, read from its files.
  const wrongAction = makeAt('u/app', selected(['o/agent-factory/*', `anthropics/claude-code-action@${OTHER}`]));
  assert.match(await errors(wrongAction), new RegExp(`doesn't admit anthropics/claude-code-action@${CLAUDE}`));
  const admitted = makeAt('u/app', selected(['o/agent-factory/*', 'anthropics/*']));
  assert.equal(await errors(admitted), '');
  const none = makeAt('u/app', selected(['anthropics/*']));
  assert.match(await errors(none), /doesn't admit o\/agent-factory\/\.github\/workflows\/router\.yml@/);
});

test('the factory\'s own references are admitted when the repository has the factory\'s owner, as GitHub admits them', async () => {
  // Gate 6, observed: with only the third-party actions listed, GitHub ran the factory's workflows of the same owner.
  assert.equal(await errors(make(selected(['anthropics/*']))), '');
  // Owners compare without case, as GitHub logins do.
  assert.equal(await errors(makeAt('O/app', selected(['anthropics/*']))), '');
  const bare = makeAt('o/new', selected(['anthropics/*']));
  bare.repo.branches.set('main', new Map([['README.md', '#']]));
  assert.equal(messages(await preflight(bare.host), 'error'), '');
  const other = makeAt('u/new', selected(['anthropics/*']));
  other.repo.branches.set('main', new Map([['README.md', '#']]));
  assert.match(messages(await preflight(other.host), 'error'), /doesn't admit o\/agent-factory\/\.github\/workflows\/stage\.yml/);
});

const BUN = '9'.repeat(40);
const COMPOSITE = `runs:\n  using: "composite"\n  steps:\n    - name: Install Bun\n      uses: oven-sh/setup-bun@${BUN} # v2\n    - uses: actions/cache@${'e'.repeat(40)}\n`;
const withComposite = (f: Fake) => {
  f.factory.actions = new Map([[`anthropics/claude-code-action/action.yml@${CLAUDE}`, COMPOSITE]]);
};

test('the actions a composite action uses are needed too, read at the commit it pins', async () => {
  // Gate 6, observed: GitHub refused the agent job because the policy did not admit oven-sh/setup-bun, which claude-code-action uses.
  const refused = make(selected(['anthropics/*']), withComposite);
  assert.match(await errors(refused), new RegExp(`doesn't admit oven-sh/setup-bun@${BUN}`));
  assert.equal(await errors(make(selected(['anthropics/*', `oven-sh/setup-bun@${BUN}`]), withComposite)), '');
  // An action whose definition cannot be read is unresolved, said as such, not passed in silence.
  const unread = make(selected(['anthropics/*']));
  assert.equal(await errors(unread), '');
  assert.match(messages(await doctor(unread.host, { readiness: false }), 'info'), new RegExp(`the definition of anthropics/claude-code-action@${CLAUDE} could not be read, so whether the policy admits the actions it uses is unresolved`));
  // Before anything is pinned, only the stand-ins can be named, and the preflight says what it cannot check yet.
  const bare = make(selected(['anthropics/*']));
  bare.repo.branches.set('main', new Map([['README.md', '#']]));
  assert.match(messages(await preflight(bare.host), 'info'), /the actions claude-code-action itself uses \(such as oven-sh\/setup-bun\) are checked once the callers pin a release/);
});

test('policy syntax this does not evaluate is an unresolved diagnostic: neither admitted nor refused', async () => {
  for (const odd of ['!o/agent-factory/bad', 'o/agent-?factory/*', 'o/[a]/*']) {
    const f = make(selected(['o/agent-factory/*', odd]));
    const findings = await doctor(f.host, { readiness: false });
    assert.equal(hasErrors(findings), false, odd);
    assert.match(messages(findings, 'info'), /the allowed-actions policy uses syntax doctor does not evaluate .* is unresolved, so none is reported as admitted or refused/, odd);
  }
  // A policy that names the action only at some other commit before anything is pinned is unresolved, not refused: the real pin is not known yet.
  const bare = make(selected([]));
  bare.repo.branches.set('main', new Map([['README.md', '#']]));
  assert.equal(messages(await preflight(bare.host), 'error').includes('doesn\'t admit'), true, 'a policy with nothing in it refuses');
  const pinned = make(selected(['o/agent-factory/*', `anthropics/claude-code-action@${CLAUDE}`]));
  assert.equal(messages(await preflight(pinned.host), 'error'), '');
  assert.match(messages(await preflight(pinned.host), 'info'), /only at specific commits/);
});

test('a version tag that now points at another commit is an error; a missing tag, or one that agrees, is not', async () => {
  const f = installed();
  f.factory.tags = new Map([['v1.0.0-test.1', NEXT]]);
  f.factory.commits.set(NEXT, new Map(f.factory.commits.get(PIN) ?? []));
  assert.match(await errors(f), /the tag v1\.0\.0-test\.1 of o\/agent-factory now points at bbbbbbb, but the callers pin aaaaaaa \(release 1\.0\.0-test\.1\)/);
  f.factory.tags.set('v1.0.0-test.1', PIN);
  assert.equal(await errors(f), '');
  assert.equal(await errors(installed()), '', 'no tag at all');
});

test('a pinned release without the guards is an error that names the bridge; a configuration it does not read is a warning', async () => {
  const none = installed();
  none.factory.commits = factoryWith({ [PIN]: [1, 1] }, { [PIN]: null }).commits;
  assert.match(await errors(none), /the pinned release aaaaaaa predates release manifests and does not carry the fresh-control guards.*bridge release/);
  const old = installed();
  old.factory.commits = factoryWith({ [PIN]: [1, 1] }, { [PIN]: { manifestVersion: 1, version: '0.9.0', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: [], callers: ['factory-router.yml'] } }).commits;
  assert.match(await errors(old), /\(0\.9\.0\) does not carry the fresh-control guards/);
  const broken = installed();
  broken.factory.commits = factoryWith({ [PIN]: [1, 1] }, { [PIN]: '{ nope' }).commits;
  assert.match(await errors(broken), /has a release\.json this CLI cannot read/);
});

// What a verified status report shows, built by the real inspector over real signed comments.
const signed = (n: number, s: FactoryState) => ({ author: ROUTER_LOGIN, body: sign(KEY, n, 'state', renderState(s)), at: s.since });
const bound = (sha: string): FactoryState => ({ stage: 'building', since: SINCE, round: 0, attempts: 0, runs: [], attempt: ATTEMPT, protocol: { factorySha: sha, outputVersion: 2, stateVersion: 3 } });
const READS_3 = { manifestVersion: 1, version: '1.0.0-state3', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: ['fresh-control'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml', 'factory-setup.yml'] };
const reportOf = (w: ControlWorld, paused = false) => inspectControl(w.host.gh, KEY, '', { factorySha: PIN, sourceSha: HEAD, runId: 1, runAttempt: 1, facts: { mode: 'status', result: 'unchanged', issue: 3, rev: 1, commentId: 1, paused } });
const withState = (...states: [number, string, FactoryState | FakeComment][]) => (f: Fake) => {
  f.factory.commits = factoryWith({ [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_3, [NEXT]: READS_3 }).commits;
  for (const [n, label, s] of states) f.repo.issues.push({ number: n, labels: [label], author: ROUTER_LOGIN, thread: ['stage' in s ? [signed(n, s)][0] as never : (s as never)] });
};
type FakeComment = { author: string; body: string; at?: string };

test('a verified report: invalid signatures, state the installed release cannot read, an attempt the callers moved away from, and an active run after the upgrade PR', async () => {
  // Opt-in: without a report doctor reads only, and says nothing about signatures.
  const quiet = controlWorld({ change: withState([7, 'agent:ready', { author: ROUTER_LOGIN, body: renderState({ stage: 'ready', since: SINCE, round: 0, attempts: 0, runs: [] }), at: SINCE }]) });
  assert.equal(await errors(quiet.f), '');
  assert.equal(quiet.dispatches.length, 0, 'doctor does not dispatch by itself');
  assert.match(await errors(quiet.f, { control: { report: await reportOf(quiet) } }), /#7: its state is signed "unsigned", so it is not trusted/);
  // A report that could not be had is a diagnostic, not a pass and not an error.
  const missing = await doctor(quiet.f.host, { readiness: false, control: { error: 'the run timed out' } });
  assert.match(messages(missing, 'info'), /no verified status report \(the run timed out\); signatures, active runs and in-flight state were not checked/);
  // The callers moved to another release while an attempt of the old one lived: the manual merge.
  const moved = controlWorld({ change: (f) => { withState([7, 'agent:building', bound(OTHER)])(f); f.repo.variables.set('FACTORY_PAUSED', '1'); } });
  const text = await errors(moved.f, { control: { report: await reportOf(moved, true) } });
  assert.match(text, /#7 has a running attempt \(mhs1abc\) started by release ccccccc, but the callers pin aaaaaaa: the pull request that moved them was merged before the attempt ended/);
  assert.doesNotMatch(text, /pause it now/, 'already paused');
  assert.match(await errors(moved.f, { control: { report: await reportOf(moved, false) } }), /the factory is not paused: pause it now/);
  // A state the installed release does not read: a downgrade merged by hand.
  const down = controlWorld({ change: (f) => { withState([7, 'agent:building', bound(PIN)])(f); f.factory.commits = factoryWith({ [PIN]: [1, 2] }, { [PIN]: { ...READS_3, stateReadVersions: [1, 2], stateWriteVersion: 2 } }).commits; } });
  assert.match(await errors(down.f, { control: { report: await reportOf(down, true) } }), /#7 holds state version 3, which the installed release 1\.0\.0-state3 does not read \(it reads 1 and 2\)/);
  // An upgrade PR is open and a factory run is active: merging it now would strand the run.
  const open = controlWorld({ change: (f) => {
    withState()(f);
    f.repo.branches.set('factory/upgrade-bbbbbbb', new Map([...(f.repo.branches.get('main') ?? [])].map(([p, c]) => [p, c.replaceAll(PIN, NEXT)])));
    f.repo.pulls.push({ number: 9, head: 'factory/upgrade-bbbbbbb', base: 'main', title: 'Upgrade', body: '', state: 'open' });
    f.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_3 }).commits;
  } });
  open.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  const unsafe = await errors(open.f, { control: { report: await reportOf(open, true) } });
  assert.match(unsafe, /merging upgrade PR #9 \(to 1\.0\.0-state3\) now would be unsafe: factory runs are active \(100\)/);
  // Without a report the open upgrade PR is only named for its policy; the merge's safety is not judged on a guess.
  assert.equal(await errors(open.f), '');
});

test('a verified report with a healthy install and nothing active finds nothing', async () => {
  const w = controlWorld({ change: withState([7, 'agent:building', bound(PIN)]) });
  assert.equal(await errors(w.f, { control: { report: await reportOf(w) } }), '');
});

test('doctor checks the AI credential under the name the installed stage caller passes', async () => {
  const legacy = (keep: string[]) => (r: FakeRepo) => {
    const main = r.branches.get('main');
    for (const p of CALLER_PATHS) main?.set(p, (main.get(p) ?? '').replaceAll('FACTORY_AI_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'));
    r.secrets.delete('FACTORY_AI_TOKEN');
    for (const k of keep) r.secrets.set(k, '***');
  };
  // Pinned before the rename, with its old secret: nothing is missing.
  assert.equal(messages(await doctor(installed(legacy(['CLAUDE_CODE_OAUTH_TOKEN'])).host), 'error'), '');
  // Pinned before the rename, with only the new secret: the old one is what its callers read.
  assert.match(messages(await doctor(installed(legacy(['FACTORY_AI_TOKEN'])).host), 'error'), /the CLAUDE_CODE_OAUTH_TOKEN secret is missing/);
  // Current callers, only the old secret: the error says the old one is no longer read.
  const onlyOld = await doctor(installed((r) => { r.secrets.delete('FACTORY_AI_TOKEN'); r.secrets.set('CLAUDE_CODE_OAUTH_TOKEN', '***'); }).host);
  assert.match(messages(onlyOld, 'error'), /FACTORY_AI_TOKEN secret is missing.*CLAUDE_CODE_OAUTH_TOKEN is set, but the installed callers no longer read it/);
  // Current callers, both secrets: an info line to delete the old one.
  const both = await doctor(installed((r) => { r.secrets.set('CLAUDE_CODE_OAUTH_TOKEN', '***'); }).host);
  assert.equal(messages(both, 'error'), '');
  assert.match(messages(both, 'info'), /gh secret delete CLAUDE_CODE_OAUTH_TOKEN/);
});

test('aiSecretRead: a caller rendered before the rename passes the old secret; anything else, or nothing installed, the new one', () => {
  assert.equal(aiSecretRead(null), 'FACTORY_AI_TOKEN');
  assert.equal(aiSecretRead('      CLAUDE_CODE_OAUTH_TOKEN: $$ secrets.CLAUDE_CODE_OAUTH_TOKEN'), 'CLAUDE_CODE_OAUTH_TOKEN');
  assert.equal(aiSecretRead('      FACTORY_AI_TOKEN: $$ secrets.FACTORY_AI_TOKEN'), 'FACTORY_AI_TOKEN');
});
