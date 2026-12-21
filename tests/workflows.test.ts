// The workflows' safety properties, read as text: who holds which permission and secret, what is pinned, what the
// caller interface is, and what the rendered caller files contain. YAML parsing would need a dependency; these are
// properties of the text.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CALLER_INTERFACE, CREDENTIAL_STEP, FAILURE_STEPS as FS, LIMIT_STEP, STOPPED_STEP } from '../router/config.ts';
import { RUNNER_LABELS } from '../router/environment.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import { PROBE_TIMEOUT_MINUTES, SETUP_STEPS } from '../router/setup-verification.ts';
import { allowedTools } from '../router/tools.ts';
import { CALLERS, CONTROL_CALLER, callerVars, render, SETUP_CALLER } from '../scripts/render-callers.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const WORKFLOWS = readdirSync(new URL('../.github/workflows', import.meta.url)).map((f) => `.github/workflows/${f}`);
const ACTIONS = ['prepare', 'agent-setup', 'publish', 'environment'].map((a) => `actions/${a}/action.yml`);
const SKILLS = ['plan', 'build', 'review', 'fix'].map((s) => `skills/factory-${s}/SKILL.md`);
const REUSABLE = ['router', 'stage', 'verify', 'control', 'setup'].map((w) => `.github/workflows/${w}.yml`);

// One job's block in a workflow: from "  <name>:" to the next job at the same indent.
function section(yml: string, name: string): string {
  const start = yml.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name} not found`);
  const rest = yml.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

test('every action is pinned to a full commit SHA, and every image to a digest', () => {
  for (const f of [...WORKFLOWS, ...ACTIONS]) {
    for (const m of read(f).matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = m[1] ?? '';
      if (ref.startsWith('./')) continue;
      // A container image is pinned the same way, by its digest.
      if (ref.startsWith('docker://')) assert.match(ref, /@sha256:[0-9a-f]{64}$/, `${f}: ${ref}`);
      else assert.match(ref, /@[0-9a-f]{40}$/, `${f}: ${ref}`);
    }
  }
});

test('the agent job only reads and never sees the signing key', () => {
  const agent = section(read('.github/workflows/stage.yml'), 'agent');
  assert.match(agent, /permissions: \{ contents: read, issues: read, pull-requests: read, actions: read \}/);
  assert.doesNotMatch(agent, /: write/);
  assert.doesNotMatch(agent, /FACTORY_SIGNING_KEY|signing-key/);
  assert.doesNotMatch(read('actions/agent-setup/action.yml'), /signing-key|FACTORY_SIGNING_KEY/);
  assert.match(agent, /persist-credentials: false/);
});

test('the signing key reaches only the router, prepare and publish', () => {
  const stage = read('.github/workflows/stage.yml');
  for (const job of ['prepare', 'publish']) assert.match(section(stage, job), /signing-key: \$\{\{ secrets\.FACTORY_SIGNING_KEY \}\}/, job);
  const verify = read('.github/workflows/verify.yml');
  assert.match(section(verify, 'prepare'), /signing-key/);
  for (const job of ['verify', 'report']) assert.doesNotMatch(section(verify, job), /signing-key|FACTORY_SIGNING_KEY|secrets\./, job);
});

test('the publish job runs factory code only, and the agent\'s output reaches it as data', () => {
  const publish = section(read('.github/workflows/stage.yml'), 'publish');
  assert.doesNotMatch(publish, /npm|INSTALL|claude-code-action|setup-python/);
  const action = read('actions/publish/action.yml');
  assert.match(action, /node --no-warnings \.factory-src\/router\/publish\.ts/);
  assert.doesNotMatch(action, /bash -c|npm/);
  // The immutable inputs come from prepare's job outputs, never from an artifact the agent job could replace.
  for (const input of ['attempt', 'base-sha', 'branch-sha', 'gated-sha', 'pr', 'fix-reason', 'default-branch']) {
    assert.match(publish, new RegExp(`${input}: \\$\\{\\{ needs\\.prepare\\.outputs\\.${input} \\}\\}`), input);
  }
});

test('the verify job has a read-only token, no secrets and no caches, and runs every check through the environment script', () => {
  const verify = section(read('.github/workflows/verify.yml'), 'verify');
  assert.match(verify, /permissions: \{ contents: read \}/);
  assert.doesNotMatch(verify, /secrets\.|github\.token|GH_TOKEN|GITHUB_TOKEN/);
  // The only mention of a cache is the switch that turns setup-node's automatic one off.
  assert.doesNotMatch(verify.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n').replaceAll('package-manager-cache: false', ''), /cache/);
  assert.match(verify, /persist-credentials: false/);
  // One job step per check, so the router can name the failed one: each runs the trusted script for exactly one step, which
  // starts the sandbox with an argument array. The command is in the environment the script reads, never on a command line.
  const steps = verify.split(/\n {6}- /).slice(1);
  const checks = steps.filter((st) => st.includes('run-environment.ts'));
  assert.deepEqual(
    checks.map((st) => /name: (\w+)\n/.exec(st)?.[1]),
    [FS.install, FS.typecheck, FS.lint, FS.test],
    'install, typecheck, lint and test, in that order',
  );
  for (const [i, st] of checks.entries()) {
    const step = ['install', 'typecheck', 'lint', 'test'][i];
    assert.match(st, new RegExp(`\\n {8}run: '"\\$FACTORY_NODE" --no-warnings "\\$RUNNER_TEMP/factory-src/scripts/run-environment\\.ts" ${step}'(?:\\n|$)`), step);
    assert.match(st, /ENVIRONMENT: '\$\{\{ needs\.prepare\.outputs\.environment \}\}'/, step);
    assert.match(st, /ENVIRONMENT_DIGEST: '\$\{\{ needs\.prepare\.outputs\.environment-digest \}\}'/, step);
  }
  // No workflow value is interpolated into a script, and no step runs the sandbox script by hand.
  for (const st of steps) {
    const run = /\n {8}run: ([\s\S]*)$/.exec(st)?.[1];
    if (run !== undefined) assert.ok(!run.includes('${{'), `an expression inside a run: ${run.slice(0, 60)}`);
  }
  assert.doesNotMatch(verify, /sandboxed\.sh|\$CMD|outputs\.(install|typecheck|lint|test)\b/);
  // The trusted script needs a Node that can run TypeScript, whatever the repository's own runtime is: it is set up first.
  assert.ok(verify.indexOf('- name: Set up the factory runtime') < verify.indexOf(`- name: ${FS.setupNode}`));
  assert.match(verify, /echo "FACTORY_NODE=\$\(command -v node\)" >> "\$GITHUB_ENV"/);
  assert.match(verify, /name: Set up the factory runtime\n\s+uses: actions\/setup-node@[0-9a-f]{40} # [^\n]+\n\s+with:\n\s+node-version: 24\.x/);
  // The script is out of the workspace before the branch is checked out, so the branch can't replace it.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  const branchCheckout = "ref: '${{ needs.prepare.outputs.gated-sha }}'";
  assert.ok(verify.indexOf('mv .factory-src "$RUNNER_TEMP/factory-src"') < verify.indexOf(branchCheckout));
  const sandbox = read('scripts/sandboxed.sh');
  // env -i: pid 1 inside the PID namespace is bwrap itself, and /proc/1/environ would show the step's environment.
  for (const flag of ['exec env -i PATH="$PATH" bwrap', '--clearenv', '--unshare-pid', '--tmpfs "$RUNNER_TEMP"', '--ro-bind / /']) assert.ok(sandbox.includes(flag), flag);
  // Install and test are separate calls: what the install puts in the home (pip --user, tool caches) must still be
  // there for the test. The home is a directory of its own that lives as long as the job, never the real one.
  assert.ok(sandbox.includes('SANDBOX_HOME="$RUNNER_TEMP/sandbox-home"'));
  assert.ok(sandbox.includes('--bind "$SANDBOX_HOME" "$HOME"'));
  assert.doesNotMatch(sandbox, /--bind "\$HOME"/);
  assert.ok(sandbox.indexOf('--bind "$SANDBOX_HOME" "$HOME"') < sandbox.indexOf('--bind "$GITHUB_WORKSPACE"'), 'the workspace is bound back in after the home');
  assert.ok(sandbox.indexOf('--tmpfs "$RUNNER_TEMP"') > sandbox.indexOf('--bind "$SANDBOX_HOME" "$HOME"'), 'the temp directory (which holds the home on the host) is hidden last');
});

test('the reusable workflows check out their own pinned commit from the job context, not from inputs', () => {
  for (const f of REUSABLE) {
    const yml = read(f);
    assert.doesNotMatch(yml, /inputs\.factory_(repo|ref)/, f);
  }
  const selfCheckouts = (f: string) => [...read(f).matchAll(/repository: '\$\{\{ job\.workflow_repository \}\}', ref: '\$\{\{ job\.workflow_sha \}\}'/g)].length;
  assert.equal(selfCheckouts('.github/workflows/router.yml'), 1);
  assert.equal(selfCheckouts('.github/workflows/stage.yml'), 3);
  assert.equal(selfCheckouts('.github/workflows/verify.yml'), 2);
  assert.equal(selfCheckouts('.github/workflows/control.yml'), 1);
  assert.equal(selfCheckouts('.github/workflows/setup.yml'), 3, 'prepare, the environment job\'s scripts and the report job; the probe checks out nothing');
});

test('git is set up for the agent with the bot identity and no interactive editor', () => {
  const setup = read('actions/agent-setup/action.yml');
  assert.match(setup, /git config user\.name 'github-actions\[bot\]'/);
  assert.match(setup, /git config user\.email '41898282\+github-actions\[bot\]@users\.noreply\.github\.com'/);
  assert.match(setup, /git config core\.editor true/, 'git rebase --continue must not open an editor');
  assert.match(setup, /mkdir -p \.factory\/out/, 'git bundle create does not make its directory');
});

test('every rule in a skill carries its reason', () => {
  for (const p of SKILLS) {
    const text = read(p);
    const start = text.indexOf('## Rules');
    assert.ok(start >= 0, `${p} has a Rules section`);
    const end = text.indexOf('\n## ', start + 1);
    const rules = text.slice(start, end === -1 ? undefined : end).split(/\n(?=- )/).slice(1);
    assert.ok(rules.length >= 3, p);
    for (const rule of rules) assert.match(rule, /Why:/, `${p}: "${rule.slice(0, 60)}" has no Why`);
  }
});

test('packages are installed only when missing, and apt never starts with an update', () => {
  for (const f of [...WORKFLOWS, ...ACTIONS]) {
    const lines = read(f).split('\n');
    const code = lines.filter((l) => !l.trim().startsWith('#'));
    assert.ok(!code.some((l) => l.includes('apt-get update')), `${f}: apt-get update hung for minutes on mirror DNS failures`);
    // The install has a timeout: in a workflow, on its step, a few lines above the command; in a composite action,
    // whose steps can't take timeout-minutes, on the command itself.
    const composite = f.startsWith('actions/');
    lines.forEach((l, n) => {
      if (l.includes('apt-get install') && !l.trim().startsWith('#')) {
        const timed = composite ? /\btimeout \d+ apt-get install/.test(l) : lines.slice(Math.max(0, n - 6), n).some((x) => x.includes('timeout-minutes: 5'));
        assert.ok(timed, `${f}:${n + 1}: an apt install needs a timeout`);
      }
    });
  }
  // The sandbox is installed by one shared action, only when missing.
  assert.match(read('actions/environment/action.yml'), /command -v bwrap >\/dev\/null \|\| missing=/);
  assert.doesNotMatch(read('.github/workflows/verify.yml'), /apt-get/);
});

test('the router can mark a PR ready, and checks out only the factory repo', () => {
  const route = section(read('.github/workflows/router.yml'), 'route');
  assert.match(route, /permissions: \{ contents: write, issues: write, pull-requests: write, actions: write \}/);
  const checkouts = [...route.matchAll(/uses: actions\/checkout@[^\n]*\n\s+with: ([^\n]*)/g)].map((m) => m[1] ?? '');
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0] ?? '', /repository: '\$\{\{ job\.workflow_repository \}\}'/, 'never the target repo, whose code an agent wrote');
  const caller = render(read('templates/factory-router.yml'), vars);
  assert.match(caller, /permissions:\n {2}contents: write\n/, 'a reusable workflow gets at most what its caller grants');
});

test('the report job can only read and dispatch', () => {
  // gh workflow run looks up the default branch first, which needs contents: read (sandbox trial, verify run 1).
  assert.match(section(read('.github/workflows/verify.yml'), 'report'), /permissions: \{ contents: read, actions: write \}/);
});

// pages.yml publishes site/ and is the one exception: actions/deploy-pages proves itself to GitHub Pages with the job's
// OIDC token. It is not reusable, no caller references it, and it holds no secret.
test('no factory workflow asks for an OIDC token in this release', () => {
  const factory = WORKFLOWS.filter((f) => f !== '.github/workflows/pages.yml');
  for (const f of [...factory, ...ACTIONS, ...[...CALLERS, CONTROL_CALLER].map((c) => `templates/${c}`)]) assert.doesNotMatch(read(f), /id-token/, f);
});

test('only the Pages deploy job holds id-token, and it runs no repo code', () => {
  const pages = read('.github/workflows/pages.yml');
  assert.match(pages, /^permissions:\n {2}contents: read\n/m);
  assert.equal(pages.match(/id-token: write/g)?.length, 1);
  assert.doesNotMatch(pages, /\brun:/);
  assert.doesNotMatch(pages, /secrets\./);
});

test('the router serialises per repo, and its trigger filter names no login', () => {
  const router = read('.github/workflows/router.yml');
  assert.match(router, /concurrency: \{ group: 'factory-router-\$\{\{ github\.repository \}\}', cancel-in-progress: false, queue: max \}/);
  assert.doesNotMatch(router, /workflow_run/, 'workflow_run never fires for runs GITHUB_TOKEN dispatched');
  assert.doesNotMatch(router, /github\.actor == '/);
  for (const command of ['/approve', '/stop', '/retry']) assert.ok(router.includes(`startsWith(github.event.comment.body, '${command}')`), command);
  assert.match(router, /FACTORY_PAUSED: \$\{\{ inputs\.paused \}\}/);
});

test('the control issue and the running commit reach only the steps that guard writes, and never the agent job', () => {
  // The caller's vars.FACTORY_CONTROL_ISSUE (a workflow cannot read variables through the API) and this workflow's own
  // commit are what the guards compare with the control record and the installed callers.
  const router = read('.github/workflows/router.yml');
  assert.match(router, /FACTORY_CONTROL_ISSUE: \$\{\{ inputs\.control_issue \}\}/);
  assert.match(router, /FACTORY_SHA: \$\{\{ job\.workflow_sha \}\}/);
  const stage = read('.github/workflows/stage.yml');
  for (const job of ['prepare', 'publish']) {
    const text = section(stage, job);
    assert.match(text, /control-issue: \$\{\{ inputs\.control_issue \}\}/, job);
    assert.match(text, /factory-sha: \$\{\{ job\.workflow_sha \}\}/, job);
    assert.match(text, /paused: \$\{\{ inputs\.paused \}\}/, job);
  }
  assert.doesNotMatch(section(stage, 'agent'), /control_issue|control-issue|FACTORY_CONTROL|factory-sha|FACTORY_SHA|paused/);
  // The commit comes from the job context: no input, no output of another job, nothing the agent wrote.
  assert.doesNotMatch(stage, /factory-sha: \$\{\{ (?!job\.workflow_sha)/);
  const publish = read('actions/publish/action.yml');
  assert.match(publish, /FACTORY_SHA: \$\{\{ inputs\.factory-sha \}\}/);
  assert.match(publish, /FACTORY_CONTROL_ISSUE: \$\{\{ inputs\.control-issue \}\}/);
  assert.match(publish, /factory-sha: \{ required: true \}/);
  const prepare = read('actions/prepare/action.yml');
  assert.match(prepare, /FACTORY_SHA: \$\{\{ inputs\.factory-sha \}\}/);
  assert.match(prepare, /FACTORY_CONTROL_ISSUE: \$\{\{ inputs\.control-issue \}\}/);
  assert.doesNotMatch(read('actions/agent-setup/action.yml'), /control|FACTORY_SHA|factory-sha/);
});

// The caller interface: the names and required flags of each reusable workflow's inputs and secrets. Within one
// interface version an input may only be added, and only as optional. Changing this snapshot any other way needs a
// new interface number, a major version, and upgrade notes.
const INTERFACE_1: Record<string, string[]> = {
  router: ['interface!', 'dry_run', 'paused', 'control_issue', 'FACTORY_SIGNING_KEY!'],
  stage: ['interface!', 'stage!', 'issue!', 'attempt!', 'paused', 'control_issue', 'FACTORY_SIGNING_KEY!', 'FACTORY_AI_TOKEN!'],
  verify: ['interface!', 'issue!', 'attempt!', 'paused', 'control_issue', 'FACTORY_SIGNING_KEY!'],
  control: ['interface!', 'mode!', 'control_issue', 'nonce', 'FACTORY_SIGNING_KEY!'],
  setup: ['interface!', 'nonce', 'allow_model_usage', 'paused', 'control_issue', 'FACTORY_SIGNING_KEY!', 'FACTORY_AI_TOKEN'],
};

test('the reusable workflows keep caller interface 1', () => {
  for (const f of REUSABLE) {
    const yml = read(f);
    const call = yml.slice(yml.indexOf('workflow_call:'), yml.indexOf('\njobs:'));
    const names = [...call.matchAll(/^ {6}(\w+): \{ (?:type: \w+, )?required: (true|false)/gm)].map((m) => `${m[1]}${m[2] === 'true' ? '!' : ''}`);
    const name = f.replace(/^.*\/(\w+)\.yml$/, '$1');
    assert.deepEqual(names, INTERFACE_1[name], f);
    assert.match(yml, /\[\[ "\$INTERFACE" == "1" \]\]/, `${f} checks the interface it was called with`);
  }
});

const vars = callerVars('adamwardecki/agent-factory', 'a'.repeat(40), '*/30 * * * *');

test('the rendered stage caller pins one commit everywhere and passes the attempt through', () => {
  const stage = render(read('templates/factory-stage.yml'), vars);
  assert.equal(stage.match(/a{40}/g)?.length, 2, 'one pin per job, and nothing else to keep in step with it');
  assert.match(stage, /run-name: 'factory-\$\{\{ inputs\.stage \}\} #\$\{\{ inputs\.issue \}\} \$\{\{ inputs\.attempt \}\}'/);
  assert.equal(stage.match(/group: 'factory-stage-\$\{\{ inputs\.issue \}\}', cancel-in-progress: false/g)?.length, 2);
  assert.match(section(stage, 'stage'), /if: inputs\.stage != 'verify'/);
  assert.match(section(stage, 'verify'), /if: inputs\.stage == 'verify'/);
  assert.doesNotMatch(section(stage, 'verify'), /FACTORY_AI_TOKEN/, 'verify never gets the Claude credential');
  assert.equal(stage.match(/interface: 1/g)?.length, 2);
  assert.match(section(stage, 'stage'), /paused: \$\{\{ vars\.FACTORY_PAUSED \}\}\n\s+control_issue: \$\{\{ vars\.FACTORY_CONTROL_ISSUE \}\}/);
  // Verify runs the PR head's code, which is work: a pause must stop it at prepare as it stops every other stage.
  assert.match(section(stage, 'verify'), /paused: \$\{\{ vars\.FACTORY_PAUSED \}\}\n\s+control_issue: \$\{\{ vars\.FACTORY_CONTROL_ISSUE \}\}/);
  assert.doesNotMatch(stage, /\$\$\{|[^$]\{factory/);
});

test('the rendered router caller accepts reports, has no workflow_run trigger, and names no login', () => {
  const router = render(read('templates/factory-router.yml'), vars);
  assert.doesNotMatch(router, /workflow_run/);
  assert.equal(router.match(/a{40}/g)?.length, 1);
  for (const input of ['report_stage', 'report_issue', 'report_attempt', 'report_run_id', 'report_result']) assert.ok(router.includes(`${input}:`), input);
  assert.match(router, /cron: '\*\/30 \* \* \* \*'/);
  assert.match(router, /router\.yml@a{40}/);
  assert.match(router, /paused: \$\{\{ vars\.FACTORY_PAUSED \}\}/);
  assert.match(router, /control_issue: \$\{\{ vars\.FACTORY_CONTROL_ISSUE \}\}/);
  assert.doesNotMatch(router, /github\.actor/);
});

test('the render script refuses a moving ref and unknown variables', () => {
  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: templatefile() syntax under test
  assert.equal(render('a ${x} $${{ z }}', { x: '1' }), 'a 1 ${{ z }}');
  assert.throws(() => render('${missing}', {}), /unknown variable/);
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: templatefile() syntax under test
  assert.throws(() => callerVars('adamwardecki/agent-factory', 'v1.0.0', '*/30 * * * *'), /commit SHA/);
  assert.throws(() => callerVars('not a repo', 'a'.repeat(40), '*/30 * * * *'), /owner\/repo/);
  assert.throws(() => callerVars('o/r', 'a'.repeat(40), 'hourly'), /cron/);
});

test('skills never ask for command substitution or a write to GitHub', () => {
  for (const p of SKILLS) {
    const text = read(p);
    assert.doesNotMatch(text, /\$\(/, `${p}: headless runs refuse command substitution`);
    assert.doesNotMatch(text, /gh (issue comment|issue edit|pr create|pr review|pr comment)|git push|git fetch origin/, p);
  }
});

test('every git subcommand the build and fix skills use is one the agent is allowed to run', () => {
  const config = parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, commands: { test: 'make test' } });
  for (const stage of ['build', 'fix'] as const) {
    const tools = allowedTools(stage, config);
    const used = [...read(`skills/factory-${stage}/SKILL.md`).matchAll(/`git ([a-z-]+)/g)].map((m) => m[1] ?? '');
    assert.ok(used.length > 0, stage);
    for (const sub of used) assert.ok(tools.includes(`Bash(git ${sub}:*)`), `${stage}: the skill runs git ${sub}, which the agent may not`);
  }
});

test('skills name no package manager, default branch or repo of their own', () => {
  for (const p of SKILLS) {
    assert.doesNotMatch(read(p), /\bnpm\b|\bpnpm\b|\byarn\b|\bpip\b|origin\/main|\bmain\b|create-pr|job-tracker|plugin\/|docs\/factory\.md|adamwardecki/i, p);
  }
});

test('the write identity is named in one place', () => {
  for (const f of readdirSync(new URL('../router', import.meta.url))) {
    if (f === 'config.ts') continue;
    assert.doesNotMatch(read(`router/${f}`), /github-actions\[bot\]'|41898282/, `router/${f}: use the constants in config.ts`);
  }
});

test('the last job of a stage run reports unless the run itself was cancelled', () => {
  // The router cancels the run of an attempt it has left; a report from that run would be about nothing. A job that
  // timed out is not a cancelled run, so its report still goes out.
  for (const f of ['.github/workflows/stage.yml', '.github/workflows/verify.yml']) {
    // The one exception is a step, not a job: the agent job puts the factory's code back for the runner's post steps even
    // when the run is cancelled (they run then too).
    const yml = read(f).replace(/(- name: Restore the factory code for the post steps\n\s+if: )always\(\)/, '$1RESTORE');
    assert.doesNotMatch(yml, /always\(\)/, f);
    assert.match(yml, /if: \$\{\{ !cancelled\(\) && needs\.prepare\.result == 'success' \}\}/, f);
  }
});

test('composite action steps use only the keys a composite action supports', () => {
  // GitHub refuses to load a composite action with a job-step-only key such as timeout-minutes (sandbox trial, run 1).
  const allowed = new Set(['name', 'id', 'if', 'run', 'shell', 'uses', 'with', 'env', 'working-directory', 'continue-on-error']);
  for (const f of ['actions/prepare/action.yml', 'actions/agent-setup/action.yml', 'actions/publish/action.yml', 'actions/environment/action.yml']) {
    const steps = read(f).split(/^ {4}- /m).slice(1);
    for (const step of steps) {
      const keys = [...`  ${step}`.matchAll(/^ {6}([a-z-]+):/gm)].map((m) => m[1] ?? '');
      for (const k of keys) assert.ok(allowed.has(k), `${f}: ${k}`);
    }
  }
});

test('agent-setup uses no action with a post step: its directory has left the workspace by then', () => {
  // The runner reads a composite action's action.yml again for its post steps. The agent job moves .factory-src out
  // before Claude starts, so a nested setup-node there failed the job after Claude had finished (sandbox trial, run 2).
  const uses = [...read('actions/agent-setup/action.yml').matchAll(/uses: ([^@\s]+)@/g)].map((m) => m[1]);
  assert.deepEqual(uses, ['actions/download-artifact']);
  const stage = read('.github/workflows/stage.yml');
  const at = (s: string) => stage.indexOf(s);
  for (const setup of ['actions/setup-node@', 'actions/setup-python@']) {
    assert.ok(at(setup) > 0 && at(setup) < at('uses: ./.factory-src/actions/agent-setup'), `${setup} runs in the job, before agent-setup's install`);
  }
});

test('Claude Code adds no co-author trailer to the agent\'s commits, and the skills say why', () => {
  // Claude Code's default attribution adds a Co-Authored-By trailer, which the publish job refuses (sandbox trial,
  // build run 1). Both settings: `attribution` is the current one, `includeCoAuthoredBy` the older one.
  const stage = read('.github/workflows/stage.yml');
  const settings = /settings: >-\n\s+\$\{\{ inputs\.stage == 'plan' && '(.+)' \|\| '(.+)' \}\}/.exec(stage);
  assert.ok(settings?.[1] && settings[2], 'settings depend on the stage');
  const plan = JSON.parse(settings[1]);
  const other = JSON.parse(settings[2]);
  for (const s of [plan, other]) {
    assert.deepEqual(s.attribution, { commit: '', pr: '' });
    assert.equal(s.includeCoAuthoredBy, false);
  }
  // The planner reads the issue with gh. Build and fix run the repo's tests, which have network: the job's token must
  // not be in their environment (sandbox trial, containment probe). Review needs no gh either.
  // Every stage keeps Bash in the workspace root after each command, so a `cd` into the configured working directory cannot move
  // where later commands, git or the .factory/out files land.
  assert.deepEqual(plan.env, { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' });
  assert.deepEqual(other.env, { GITHUB_TOKEN: '', GH_TOKEN: '', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' });
  assert.match(stage, /CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' \}\n\s+with:\n\s+claude_code_oauth_token/, 'and in the agent step\'s own environment');
  for (const skill of ['skills/factory-build/SKILL.md', 'skills/factory-fix/SKILL.md']) {
    assert.match(read(skill), /no Co-authored-by trailer/, skill);
  }
});

test('no plain YAML value in a workflow holds ": " (sandbox trial: GitHub refused stage.yml for one)', () => {
  for (const f of [...WORKFLOWS, ...ACTIONS, 'templates/factory-router.yml', 'templates/factory-stage.yml', 'templates/factory-control.yml', 'templates/factory-setup.yml']) {
    read(f).split('\n').forEach((line, n) => {
      const m = /^\s*(?:- )?[\w-]+: (\$\{\{.*)$/.exec(line);
      if (m?.[1]) assert.ok(!m[1].includes(': '), `${f}:${n + 1}: quote it or fold it`);
    });
  }
});

test('the agent job says when Claude refused the credential, in a step the router reads from the jobs API', () => {
  const stage = read('.github/workflows/stage.yml');
  assert.match(stage, /- name: Run the agent\n\s+id: claude\n\s+uses: anthropics\/claude-code-action@/);
  const at = stage.indexOf(`- name: ${CREDENTIAL_STEP}\n`);
  assert.ok(at > stage.indexOf('uses: anthropics/claude-code-action@'), 'after the Claude step');
  const step = stage.slice(at, stage.indexOf('\n      - ', at + 1));
  assert.match(step, /if: \$\{\{ !cancelled\(\) && steps\.claude\.outcome == 'failure' \}\}/);
  // Only a refusal before any model call: an error result at no cost, with the API's authentication message
  // (sandbox trial: "Failed to authenticate. API Error: 401 OAuth access token is invalid.").
  assert.match(step, /\.is_error == true/);
  assert.match(step, /total_cost_usd \/\/ 0\) == 0/);
  assert.match(step, /failed to authenticate\|authentication_error/);
  assert.match(step, /EXECUTION_FILE: '\$\{\{ steps\.claude\.outputs\.execution_file \}\}'/);
  assert.match(step, /exit 1/);
});

test('the reusable workflows and the templates speak the interface the CLI reads from a release', () => {
  // upgrade reads CALLER_INTERFACE from a release's router/config.ts; the workflows' own check has to agree with it.
  for (const f of ['.github/workflows/router.yml', '.github/workflows/stage.yml', '.github/workflows/verify.yml', '.github/workflows/control.yml', '.github/workflows/setup.yml']) {
    assert.match(read(f), new RegExp(`\\[\\[ "\\$INTERFACE" == "${CALLER_INTERFACE}" \\]\\]`), f);
  }
  for (const f of ['templates/factory-router.yml', 'templates/factory-stage.yml', 'templates/factory-control.yml', 'templates/factory-setup.yml']) {
    const lines = [...read(f).matchAll(/^\s+interface: (\d+)$/gm)].map((m) => Number(m[1]));
    assert.ok(lines.length > 0 && lines.every((n) => n === CALLER_INTERFACE), f);
  }
});

test('the publish job fails a named step when the publish stopped, which the router reads from the jobs API', () => {
  const stage = read('.github/workflows/stage.yml');
  const publish = section(stage, 'publish');
  assert.match(publish, /- name: Publish the stage output\n\s+id: publish\n\s+uses: \.\/\.factory-src\/actions\/publish/);
  const at = publish.indexOf(`- name: ${STOPPED_STEP}\n`);
  assert.ok(at > publish.indexOf('uses: ./.factory-src/actions/publish'), 'after the publish action');
  const step = publish.slice(at);
  assert.match(step, /if: \$\{\{ !cancelled\(\) && steps\.publish\.outputs\.stopped == 'true' \}\}/);
  assert.match(step, /exit 1/);
});

test('the agent job says when Claude hit the subscription\'s usage limit, right after the credential step', () => {
  const stage = read('.github/workflows/stage.yml');
  const at = stage.indexOf(`- name: ${LIMIT_STEP}\n`);
  assert.ok(at > stage.indexOf(`- name: ${CREDENTIAL_STEP}\n`), 'after the credential step');
  const step = stage.slice(at, stage.indexOf('\n      - ', at + 1));
  assert.match(step, /if: \$\{\{ !cancelled\(\) && steps\.claude\.outcome == 'failure' \}\}/);
  assert.match(step, /EXECUTION_FILE: '\$\{\{ steps\.claude\.outputs\.execution_file \}\}'/);
  assert.match(step, /hit your .*limit/);
  assert.match(step, /exit 1/);
});

test('guarded files: the planner lists agent instructions and manifest edits for /approve, and keeps .github/ and dependencies for a person', () => {
  // Sandbox trial: the planner refused a one-line package.json script, so the /approve gate could never be reached
  // for the baseline risky paths. Now only .github/ and dependency changes go to a person.
  const plan = read('skills/factory-plan/SKILL.md');
  const human = plan.slice(plan.indexOf('`ready-for-human`'), plan.indexOf('Other changes to agent instructions'));
  assert.match(human, /a change under `\.github\/`/);
  assert.match(human, /adds, removes or changes a dependency/);
  assert.doesNotMatch(human, /agent instructions/, 'agent instructions are no longer a reason by themselves');
  assert.match(plan, /list them under \*\*Touches\*\*.*\/approve/s);
  for (const skill of ['skills/factory-build/SKILL.md', 'skills/factory-fix/SKILL.md']) {
    const text = read(skill);
    assert.match(text, /Change nothing under `\.github\/`/, skill);
    assert.match(text, /only if the brief's Touches list (it|them)/, skill);
    assert.match(text, /never add, remove or change a dependency/i, skill);
  }
});

test('the stage skills say dependency changes are unsupported and will be rejected, whatever was approved', () => {
  for (const stage of ['plan', 'build', 'fix']) {
    const text = read(`skills/factory-${stage}/SKILL.md`).replace(/\s+/g, ' ');
    assert.match(text, /dependency changes are unsupported/i, stage);
    assert.match(text, /reject/i, stage);
  }
  // A lockfile is never a script or a version number: the planner no longer offers it to /approve.
  assert.doesNotMatch(read('skills/factory-plan/SKILL.md'), /lockfile \(a script, a version number\)/);
  assert.match(read('skills/factory-plan/SKILL.md').replace(/\s+/g, ' '), /never a lockfile/);
});

// The control workflow writes the signed pause record. It is factory code with one narrow write, and the checks that
// decide who may use it are in router/control-main.ts, driven by this run's own metadata.
test('the control workflow holds issues: write and read permissions only, and runs factory code only', () => {
  const yml = read('.github/workflows/control.yml');
  const job = section(yml, 'control');
  assert.match(job, /permissions: \{ contents: read, actions: read, issues: write \}/);
  assert.doesNotMatch(job, /pull-requests|actions: write|contents: write|id-token/);
  const checkouts = [...job.matchAll(/uses: actions\/checkout@[^\n]*\n\s+with: ([^\n]*)/g)].map((m) => m[1] ?? '');
  assert.equal(checkouts.length, 1, 'one checkout');
  assert.match(checkouts[0] ?? '', /repository: '\$\{\{ job\.workflow_repository \}\}'/, 'the factory repo, never the target');
  assert.match(checkouts[0] ?? '', /persist-credentials: false/);
  const code = yml.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /claude|CLAUDE|anthropic|npm |pip |apt-get|setup-python|\.factory-src|workflow_run/i, 'no model, no installs, no target code');
  assert.deepEqual([...code.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), ['FACTORY_SIGNING_KEY']);
  assert.deepEqual([...yml.matchAll(/^ {2}(\w+):\n {4}runs-on/gm)].map((m) => m[1]), ['control'], 'one job');
});

test('the control workflow serialises per repo and keeps every waiting request', () => {
  assert.match(read('.github/workflows/control.yml'), /concurrency: \{ group: 'factory-control-\$\{\{ github\.repository \}\}', cancel-in-progress: false, queue: max \}/);
});

test('the control workflow takes who and what only from run metadata, and never puts an input in a script', () => {
  const yml = read('.github/workflows/control.yml');
  const step = yml.slice(yml.indexOf('- name: Run the control request'));
  for (const [name, value] of [
    ['FACTORY_EVENT_NAME', 'github.event_name'],
    ['FACTORY_REF', 'github.ref'],
    ['FACTORY_RUN_ATTEMPT', 'github.run_attempt'],
    ['FACTORY_ACTOR', 'github.actor'],
    ['FACTORY_TRIGGERING_ACTOR', 'github.triggering_actor'],
    ['FACTORY_CONTROL_MODE', 'inputs.mode'],
    ['FACTORY_CONTROL_ISSUE', 'inputs.control_issue'],
    ['FACTORY_NONCE', 'inputs.nonce'],
    ['FACTORY_SHA', 'job.workflow_sha'],
  ]) {
    assert.match(step, new RegExp(`${name}: \\$\\{\\{ ${(value ?? '').replace('.', '\\.')} \\}\\}`), name);
  }
  assert.match(step, /run: node --no-warnings router\/control-main\.ts/);
  // An input is data in an environment variable, never text the shell or a script parses.
  for (const m of yml.matchAll(/^\s+run: (.*)$/gm)) assert.doesNotMatch(m[1] ?? '', /\$\{\{ *(inputs|github)\./, `run: ${m[1]}`);
  assert.doesNotMatch(yml, /inputs\.factory_(repo|ref)/);
});

test('the rendered control caller is dispatch-only, pinned once, and takes the issue number from vars, not an input', () => {
  const caller = render(read(`templates/${CONTROL_CALLER}`), vars);
  const on = caller.slice(caller.indexOf('\non:'), caller.indexOf('\npermissions:'));
  assert.match(on, /^\s{2}workflow_dispatch:$/m);
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch'], 'no other trigger');
  assert.match(caller, /^permissions:\n {2}contents: read\n {2}actions: read\n {2}issues: write\n\njobs:/m, 'a reusable workflow gets at most what its caller grants');
  assert.equal(caller.match(/a{40}/g)?.length, 1);
  assert.match(caller, /control\.yml@a{40}/);
  assert.match(caller, /control_issue: \$\{\{ vars\.FACTORY_CONTROL_ISSUE \}\}/);
  assert.match(caller, /mode: \{ type: choice, options: \[init, pause, resume, status\], required: true \}/);
  assert.match(caller, /run-name: 'factory-control \$\{\{ inputs\.mode \}\} \$\{\{ inputs\.nonce \}\}'/);
  assert.equal(caller.match(/interface: 1/g)?.length, 1);
  assert.doesNotMatch(caller, /dispatch.*control_issue|inputs\.control_issue|github\.actor|id-token|\$\$\{/);
  assert.doesNotMatch(caller, /[^$]\{factory/);
  assert.match(caller, /FACTORY_SIGNING_KEY: \$\{\{ secrets\.FACTORY_SIGNING_KEY \}\}/);
});

test('the control and setup callers are part of the installed inventory, after the router and stage callers', () => {
  assert.deepEqual([...CALLERS], ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml', 'factory-setup.yml']);
  assert.equal(CONTROL_CALLER, 'factory-control.yml');
  assert.equal(SETUP_CALLER, 'factory-setup.yml');
  assert.equal(CALLERS[0], 'factory-router.yml', 'upgrade reads the router caller first');
});

test('a successful control request uploads its report as an artifact, and nothing else is uploaded or downloaded', () => {
  const yml = read('.github/workflows/control.yml');
  const uploads = [...yml.matchAll(/uses: actions\/upload-artifact@([0-9a-f]{40}) # (v[\d.]+)\n\s+with: ([^\n]*)/g)];
  assert.equal(uploads.length, 1);
  assert.match(uploads[0]?.[3] ?? '', /name: factory-control-report, path: '\$\{\{ runner\.temp \}\}\/factory-control-report\/control-report\.json'/);
  assert.match(uploads[0]?.[3] ?? '', /if-no-files-found: error/);
  // The same pin the stage workflow uses; the step has no `if:`, so it runs only after the request step succeeded.
  assert.match(read('.github/workflows/stage.yml'), new RegExp(`upload-artifact@${uploads[0]?.[1]}`));
  assert.doesNotMatch(yml, /download-artifact|if: always\(\)|if: failure\(\)/);
  assert.match(yml, /FACTORY_REPORT_DIR: \$\{\{ runner\.temp \}\}\/factory-control-report/);
  assert.match(render(read(`templates/${CONTROL_CALLER}`), vars), /nonce: \$\{\{ inputs\.nonce \}\}/);
});

test('CI lints every workflow with actionlint, including control', () => {
  const args = read('.github/workflows/ci.yml').split('\n').find((l) => l.includes('args: -color')) ?? '';
  for (const f of WORKFLOWS) assert.ok(args.includes(f), `${f} is in the actionlint invocation`);
});

test('CI runs the installer terminal tests in a job that fails when the harness cannot run', () => {
  const ci = read('.github/workflows/ci.yml');
  const job = section(ci, 'installer-pty');
  assert.match(job, /runs-on: ubuntu-latest/);
  assert.match(job, /FACTORY_PTY_REQUIRED: '1'/);
  assert.match(job, /python3 -I -c 'import os, pty, select, termios/);
  assert.match(job, /run: node --no-warnings --test tests\/installer-pty\.test\.ts\s*$/);
  assert.match(job, /timeout-minutes: \d+/);
  assert.doesNotMatch(job, /continue-on-error|if: always\(\)/);
  // The ordinary test job runs the same file, and also must not skip it silently.
  assert.match(section(ci, 'test'), /FACTORY_PTY_REQUIRED: '1'/);
  // Nothing in the harness or its fakes reaches for a credential or the network.
  for (const f of ['tests/fixtures/installer-pty.py', 'tests/fixtures/pty-bin/gh']) assert.doesNotMatch(read(f), /GH_TOKEN|GITHUB_TOKEN|curl |https?:\/\/api\./, f);
  // The fake curl answers three github URLs from files and never runs a real curl or reads a credential.
  assert.doesNotMatch(read('tests/fixtures/pty-bin/curl'), /GH_TOKEN|GITHUB_TOKEN|authorization|\bexec\b|command curl|\/usr\/bin\/curl|\bwget\b/i);
});

test('CI runs the environment contracts in the real sandbox, in a job that fails when bubblewrap cannot run', () => {
  const ci = read('.github/workflows/ci.yml');
  const job = section(ci, 'sandbox');
  assert.match(job, /runs-on: ubuntu-latest/);
  // The same condition is a skip on a developer's machine and a failure here.
  assert.match(job, /FACTORY_SANDBOX_REQUIRED: '1'/);
  assert.match(job, /timeout-minutes: \d+/);
  assert.doesNotMatch(job, /continue-on-error|if: always\(\)|cache/);
  // Provisioned by the same action the jobs use (apt only when missing, with its timeout, and the user-namespace setting that a
  // newer Ubuntu image blocks), then proved by running bubblewrap before any test.
  assert.match(job, /- name: Install the sandbox\n\s+timeout-minutes: 5\n\s+uses: \.\/actions\/environment\n/);
  assert.match(job, /- name: Run a command in a namespace\n\s+run: bwrap --ro-bind \/ \/ --dev \/dev --proc \/proc --tmpfs \/tmp --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --clearenv true\n/);
  assert.ok(job.indexOf('uses: ./actions/environment') < job.indexOf('bwrap --ro-bind'));
  assert.ok(job.indexOf('bwrap --ro-bind') < job.indexOf('tests/environment-integration.test.ts'));
  assert.match(job, /python-version: '3\.12'/);
  assert.match(job, /run: node --no-warnings --test tests\/environment-integration\.test\.ts\s*$/);
  assert.match(job, /persist-credentials: false/);
  // The matrix job runs the file too, and records its skip when it cannot make namespaces: it never claims the sandbox.
  assert.doesNotMatch(section(ci, 'test'), /FACTORY_SANDBOX_REQUIRED/);
  // The test skips with a recorded reason, and the required switch is read by the test itself.
  const test = read('tests/environment-integration.test.ts');
  assert.match(test, /FACTORY_SANDBOX_REQUIRED/);
  assert.match(test, /skip: problem === null \? false : `no sandbox: \$\{problem\}`/);
});

test('CI runs the environment contracts through the macOS sandbox on the factory\'s macOS label, in a job that fails when the sandbox cannot run', () => {
  const ci = read('.github/workflows/ci.yml');
  const job = section(ci, 'sandbox-macos');
  assert.ok(job.includes(`runs-on: ${RUNNER_LABELS.macos}\n`), 'the label repositories get, not macos-latest');
  assert.match(job, /FACTORY_SANDBOX_REQUIRED: '1'/);
  assert.match(job, /timeout-minutes: \d+/);
  assert.doesNotMatch(job, /continue-on-error|if: always\(\)|cache|secrets\./);
  assert.match(job, /- name: Install the sandbox\n\s+timeout-minutes: 5\n\s+uses: \.\/actions\/environment\n/);
  assert.ok(job.indexOf('uses: ./actions/environment') < job.indexOf('sudo -n -u factory-sbx /usr/bin/sandbox-exec'));
  assert.ok(job.indexOf('sudo -n -u factory-sbx /usr/bin/sandbox-exec') < job.indexOf('tests/environment-integration.test.ts'));
  assert.match(job, /run: node --no-warnings --test tests\/environment-integration\.test\.ts\s*$/);
  assert.match(job, /persist-credentials: false/);
  // The real runner too, found from its processes: the integration tests only see a runner of their own.
  assert.match(job, /- name: The real runner is out of reach of a sandboxed command\n/);
  assert.match(job, /ps -axww -o comm= \| grep -E '\/Runner\\\.\(Listener\|Worker\)\$'/);
  assert.match(job, /if scripts\/sandboxed-macos\.sh "\$try/);
  // It runs beside the Ubuntu jobs, not instead of them.
  assert.match(section(ci, 'sandbox'), /runs-on: ubuntu-latest/);
});

test('the runner label is set in one place; only the verify job and setup verification\'s environment job follow it', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, quoted from the workflows
  const FOLLOW = '${{ needs.prepare.outputs.runner }}';
  const follows: string[] = [];
  for (const f of REUSABLE) {
    const yml = read(f);
    for (const m of yml.matchAll(/^ {2}([a-z-]+):\n(?: {4}.*\n)*? {4}runs-on: (.*)$/gm)) {
      const [, job, label] = m;
      if (label === FOLLOW) follows.push(`${f.replace(/^.*\//, '')}:${job}`);
      else assert.equal(label, 'ubuntu-latest', `${f} ${job} runs on Ubuntu`);
    }
  }
  assert.deepEqual(follows.sort(), ['setup.yml:environment', 'verify.yml:verify']);
  // The agent job is not one of them: on macOS its environment scrub contains nothing (docs/design.md, macOS runners).
  assert.match(section(read('.github/workflows/stage.yml'), 'agent'), /\n {4}runs-on: ubuntu-latest\n/);
  // The label comes from prepare's outputs, which prepare takes from the default branch's factory.json.
  assert.match(read('actions/prepare/action.yml'), /runner: \{ value: '\$\{\{ steps\.prep\.outputs\.runner \}\}' \}/);
  assert.match(section(read('.github/workflows/verify.yml'), 'prepare'), /runner: \$\{\{ steps\.prep\.outputs\.runner \}\}/);
  assert.match(section(read('.github/workflows/setup.yml'), 'prepare'), /runner: \$\{\{ steps\.prep\.outputs\.runner \}\}/);
  // No workflow, action or router file names a macOS label of its own: the one in router/environment.ts is the label.
  const files = [...WORKFLOWS.filter((f) => !f.endsWith('/ci.yml')), ...ACTIONS, ...readdirSync(new URL('../router', import.meta.url)).map((f) => `router/${f}`)];
  for (const f of files) {
    const text = read(f);
    if (f === 'router/environment.ts') assert.equal([...text.matchAll(/macos-\d+|macos-latest/g)].length, 1, 'one label');
    else assert.doesNotMatch(text, /macos-\d+|macos-latest/, f);
  }
  // The callers do not change: no input carries the runner.
  for (const t of ['templates/factory-stage.yml', 'templates/factory-setup.yml']) assert.doesNotMatch(read(t), /runner/, t);
});

test('the environment action provisions the macOS sandbox without a package manager, and bubblewrap only on Linux', () => {
  const action = read('actions/environment/action.yml');
  assert.match(action, /- if: runner\.os == 'Linux'\n\s+shell: bash\n\s+env:\n\s+SOCAT:/);
  assert.match(action, /- if: runner\.os == 'macOS'\n\s+shell: bash\n\s+run: '"\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/scripts\/sandboxed-macos\.sh" --provision'\n/);
  assert.deepEqual(action.split('\n').filter((l) => /\bbrew\b/.test(l) && !/^\s*#/.test(l)), [], 'no Homebrew command, so never a brew update');
  assert.match(action, /runner\.os != 'Linux' && runner\.os != 'macOS'[\s\S]*exit 1/, 'any other platform is an error, never an unsandboxed run');
  // The trusted parent picks the platform's script, next to itself.
  assert.match(read('scripts/run-environment.ts'), /process\.platform === 'darwin' \? 'sandboxed-macos\.sh' : 'sandboxed\.sh'/);
});

test('source-text check only: sandboxed-macos.sh runs every command as its own user, with a clean environment, and reaps it', () => {
  const s = read('scripts/sandboxed-macos.sh');
  assert.match(s, /^#!\/bin\/bash\n/);
  assert.match(s, /\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin \/usr\/bin\/sudo -n -u "\$SANDBOX_USER" --/);
  assert.match(s, /\/usr\/bin\/env -i PATH="\$PATH" HOME="\$SANDBOX_HOME" TMPDIR="\$SANDBOX_HOME\/tmp\/" LANG=en_US\.UTF-8 CI=true/);
  assert.match(s, /\/usr\/bin\/sandbox-exec -p "\$profile"/);
  // Killed before the directory is checked, and after the command: nothing it started outlives it.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, quoted from the script
  assert.ok(s.indexOf('\nreap\n') < s.indexOf('workdir="${2-.}"'));
  assert.match(s, /if ! reap; then/);
  for (const rule of ['(deny process-info* (target others))', '(deny appleevent-send)', '(deny lsopen)', '(deny file-write*)']) assert.ok(s.includes(rule), rule);
  // The runner temp directory is denied last of the file rules, over the workspace and tool cache, before the setup copy.
  assert.ok(s.indexOf('(deny file-read* file-write* (subpath \\"$temp\\"))') > s.indexOf('(allow file-read* file-write* (subpath \\"$root\\"))'));
  assert.ok(s.indexOf('$setup_rule\n') > s.indexOf('(deny file-read* file-write* (subpath \\"$temp\\"))'));
});

test('source-text check only: sandboxed.sh names the container sockets it masks (the behavior is the integration test\'s hostile fixture, under real bubblewrap)', () => {
  const sandbox = read('scripts/sandboxed.sh');
  for (const sock of ['/var/run/docker.sock', '/run/docker.sock', '/run/containerd/containerd.sock']) assert.ok(sandbox.includes(sock), sock);
  assert.ok(sandbox.includes('masks+=(--ro-bind /dev/null "$real")'), 'each socket once, by its real path');
  assert.ok(sandbox.includes('case "$masked" in *" $real "*) continue ;; esac'));
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, quoted from the script
  const expansion = '${masks[@]+"${masks[@]}"}';
  assert.ok(sandbox.includes(expansion));
  assert.ok(sandbox.indexOf(expansion) > sandbox.indexOf('--bind "$GITHUB_WORKSPACE"'), 'masks go on last');
  assert.ok(sandbox.includes('FACTORY_SANDBOX_EXTRA_MASKS:-'));
});

test('CI runs the bootstrap and terminal tests on macOS, where Bash is 3.2, and fails when they cannot run', () => {
  const job = section(read('.github/workflows/ci.yml'), 'installer-macos');
  assert.match(job, /runs-on: macos-latest/);
  assert.match(job, /FACTORY_PTY_REQUIRED: '1'/);
  assert.match(job, /\/bin\/bash --version/);
  assert.match(job, /run: node --no-warnings --test tests\/install\.test\.ts tests\/installer-pty\.test\.ts\s*$/);
  assert.match(job, /timeout-minutes: \d+/);
  assert.doesNotMatch(job, /continue-on-error|if: always\(\)/);
});

test('every step the router classifies a failed run by exists, under that name, in the job it reads', () => {
  // router/failure.ts reads the jobs API: a composite action is one step there, and a step it does not know is an
  // unclassified failure. These names are the contract between the two sides; renaming one without the other turns a
  // clear failure into a block with no explanation.
  const stage = read('.github/workflows/stage.yml');
  const verify = read('.github/workflows/verify.yml');
  const has = (yml: string, job: string, name: string) => assert.match(section(yml, job), new RegExp(`- name: ${name}\\n`), `${job}: ${name}`);
  for (const name of [FS.callerInterface, FS.prepare, FS.refused, FS.pinMismatch, FS.dependencyChange, FS.dependencyStale]) has(stage, 'prepare', name);
  for (const name of [FS.setupNode, FS.setupPython, FS.agentSetup, FS.headCheck, FS.agent, CREDENTIAL_STEP, LIMIT_STEP]) has(stage, 'agent', name);
  for (const name of [FS.publish, FS.contract, STOPPED_STEP]) has(stage, 'publish', name);
  for (const name of [FS.callerInterface, FS.prepare, FS.refused, FS.pinMismatch, FS.dependencyChange, FS.dependencyStale]) has(verify, 'prepare', name);
  for (const name of [FS.setupNode, FS.setupPython, FS.sandbox, FS.install, FS.typecheck, FS.lint, FS.test]) has(verify, 'verify', name);
});

test('a prepare that refused fails a named step, after which no later job runs', () => {
  for (const f of ['stage', 'verify']) {
    const prepare = section(read(`.github/workflows/${f}.yml`), 'prepare');
    const at = prepare.indexOf(`- name: ${FS.refused}\n`);
    assert.ok(at > prepare.indexOf('uses: ./.factory-src/actions/prepare'), `${f}: after the prepare action`);
    const step = prepare.slice(at);
    assert.match(step, /if: \$\{\{ steps\.prep\.outputs\.refused == 'true' \}\}/, f);
    assert.match(step, /exit 1/, f);
  }
  // A pin mismatch is a configuration error, not a pause: its own step, so the router can block it as environment.
  const pin = section(read('.github/workflows/stage.yml'), 'prepare');
  const pinStep = pin.slice(pin.indexOf(`- name: ${FS.pinMismatch}\n`));
  assert.match(pinStep, /if: \$\{\{ steps\.prep\.outputs\.pin-mismatch == 'true' \}\}/);
  assert.match(pinStep, /exit 1/);
  assert.match(read('actions/prepare/action.yml'), /pin-mismatch:\s*\{ value: '\$\{\{ steps\.prep\.outputs\.pin-mismatch \}\}' \}/);
  const prepare = read('actions/prepare/action.yml');
  assert.match(prepare, /refused:\s*\{ value: '\$\{\{ steps\.prep\.outputs\.refused \}\}' \}/);
  // Agent and publish run only after a prepare that succeeded.
  assert.match(section(read('.github/workflows/stage.yml'), 'agent'), /needs: prepare\n/);
  assert.match(section(read('.github/workflows/stage.yml'), 'publish'), /needs\.prepare\.result == 'success'/);
});

test('a dependency change fails its own named step after prepare, with the clone it was judged in and no output released', () => {
  for (const f of ['stage', 'verify']) {
    const prepare = section(read(`.github/workflows/${f}.yml`), 'prepare');
    // The gated head is read in a clone of the target repository: full history (a merge base), no credentials left behind, and
    // before the prepare action, which is the one that reads it.
    const checkout = prepare.indexOf('path: target');
    assert.ok(checkout > 0 && checkout < prepare.indexOf('uses: ./.factory-src/actions/prepare'), `${f}: the target clone comes first`);
    const clone = prepare.slice(prepare.lastIndexOf('- uses:', checkout), prepare.indexOf('\n      - ', checkout));
    assert.match(clone, /fetch-depth: 0/, f);
    assert.match(clone, /persist-credentials: false/, f);
    const at = prepare.indexOf(`- name: ${FS.dependencyChange}\n`);
    assert.ok(at > prepare.indexOf('uses: ./.factory-src/actions/prepare'), `${f}: after the prepare action`);
    const step = prepare.slice(at, prepare.indexOf('\n      - ', at + 1) === -1 ? undefined : prepare.indexOf('\n      - ', at + 1));
    assert.match(step, /if: \$\{\{ steps\.prep\.outputs\.dependency-change == 'true' \}\}/, f);
    assert.match(step, /exit 1/, f);
    // A head that is only behind a dependency change fails its own step, which the router answers with the rebase fixer.
    const staleAt = prepare.indexOf(`- name: ${FS.dependencyStale}\n`);
    assert.ok(staleAt > prepare.indexOf('uses: ./.factory-src/actions/prepare'), `${f}: the stale step is after the prepare action`);
    const staleStep = prepare.slice(staleAt, prepare.indexOf('\n      - ', staleAt + 1) === -1 ? undefined : prepare.indexOf('\n      - ', staleAt + 1));
    assert.match(staleStep, /if: \$\{\{ steps\.prep\.outputs\.dependency-stale == 'true' \}\}/, f);
    assert.match(staleStep, /exit 1/, f);
  }
  // Only a fix reads the head in a stage run (verify always does); the planner, builder and reviewer need no clone.
  assert.match(section(read('.github/workflows/stage.yml'), 'prepare'), /if: \$\{\{ inputs\.stage == 'fix' \}\}\n\s+with: \{ path: target/);
  const action = read('actions/prepare/action.yml');
  assert.match(action, /dependency-change:\s*\{ value: '\$\{\{ steps\.prep\.outputs\.dependency-change \}\}' \}/);
  assert.match(action, /REPO_DIR: \$\{\{ github\.workspace \}\}\/target/);
  // The inputs of a rejected stage are never uploaded for an agent to read.
  assert.match(action, /dependency-stale:\s*\{ value: '\$\{\{ steps\.prep\.outputs\.dependency-stale \}\}' \}/);
  assert.match(action, /if: steps\.prep\.outputs\.refused != 'true' && steps\.prep\.outputs\.pin-mismatch != 'true' && steps\.prep\.outputs\.dependency-change != 'true' && steps\.prep\.outputs\.dependency-stale != 'true'/);
});

test('the publish job judges a bundle by the environment prepare derived, not one it re-derives', () => {
  const stage = read('.github/workflows/stage.yml');
  assert.match(section(stage, 'prepare'), /environment: \$\{\{ steps\.prep\.outputs\.environment \}\}/);
  assert.match(section(stage, 'publish'), /environment: \$\{\{ needs\.prepare\.outputs\.environment \}\}/);
  const action = read('actions/publish/action.yml');
  assert.match(action, /\n {2}environment: \{ required: false, default: '' \}/);
  assert.match(action, /ENVIRONMENT: \$\{\{ inputs\.environment \}\}/);
});

test('an output that failed its contract fails a named step; the report that would race it is not sent', () => {
  const publish = section(read('.github/workflows/stage.yml'), 'publish');
  const at = publish.indexOf(`- name: ${FS.contract}\n`);
  assert.ok(at > publish.indexOf('uses: ./.factory-src/actions/publish'), 'after the publish action');
  const step = publish.slice(at, publish.indexOf('\n      - ', at + 1) === -1 ? undefined : publish.indexOf('\n      - ', at + 1));
  assert.match(step, /if: \$\{\{ !cancelled\(\) && steps\.publish\.outputs\.contract-failed == 'true' \}\}/);
  assert.match(step, /exit 1/);
  const action = read('actions/publish/action.yml');
  assert.match(action, /contract-failed:\s*\n\s+description: .*\n\s+value: \$\{\{ steps\.publish\.outputs\.contract-failed \}\}/);
  // The report is sent from inside the action, before the named step runs, so for a contract failure the sweep reads the
  // finished run instead (as it does for a stopped publish).
  assert.match(action, /if: \$\{\{ always\(\) && steps\.publish\.outputs\.stopped != 'true' && steps\.publish\.outputs\.contract-failed != 'true' \}\}/);
});

test('the shared environment action provisions the sandbox, holds no secret and starts no action with a post step', () => {
  const action = read('actions/environment/action.yml');
  assert.doesNotMatch(action, /secret|TOKEN|SIGNING|CLAUDE|github\.token|signing-key/i);
  assert.doesNotMatch(action, /\buses:/, 'a nested action with a post step fails once the factory directory has left the workspace');
  assert.match(action, /using: composite/);
  assert.match(action, /sudo DEBIAN_FRONTEND=noninteractive timeout 300 apt-get install/);
  // Both consumers use it: verify's sandbox step (which the router names), and the agent's scrub setup.
  const verify = read('.github/workflows/verify.yml');
  assert.match(verify, new RegExp(`- name: ${FS.sandbox}\\n\\s+timeout-minutes: 5\\n\\s+uses: \\./\\.factory-src/actions/environment\\n`));
  assert.ok(verify.indexOf('uses: ./.factory-src/actions/environment') < verify.indexOf('mv .factory-src "$RUNNER_TEMP/factory-src"'), 'the action runs before the factory directory leaves the workspace');
  assert.match(read('actions/agent-setup/action.yml'), /uses: \.\/\.factory-src\/actions\/environment\n\s+with:\n\s+socat: '1'/);
  assert.doesNotMatch(read('actions/agent-setup/action.yml'), /apt-get/);
});

test('prepare hands the normalized environment to the jobs that run repository commands', () => {
  const prepare = read('actions/prepare/action.yml');
  const verify = section(read('.github/workflows/verify.yml'), 'prepare');
  for (const name of ['environment', 'environment-digest']) {
    assert.match(prepare, new RegExp(`${name}: \\{ value: '\\$\\{\\{ steps\\.prep\\.outputs\\.${name} \\}\\}' \\}`), name);
    assert.match(verify, new RegExp(`${name}: \\$\\{\\{ steps\\.prep\\.outputs\\.${name} \\}\\}`), name);
  }
});

test('agents still install from the default branch before the switch to the gated head, through the environment script', () => {
  const stage = read('.github/workflows/stage.yml');
  const at = (s: string) => stage.indexOf(s);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  assert.ok(at('ref: \'${{ needs.prepare.outputs.base-sha }}\'') < at('uses: ./.factory-src/actions/agent-setup'));
  assert.ok(at('uses: ./.factory-src/actions/agent-setup') < at(`- name: ${FS.headCheck}`));
  const action = read('actions/agent-setup/action.yml');
  // The install is the environment's (the configured directory, the pinned setup scripts and package manager, then the install
  // command), taken from prepare's digested environment: never from a command string the workflow interpolates into a script.
  assert.doesNotMatch(action, /bash -c "\$INSTALL"|INSTALL:/);
  const install = action.slice(action.indexOf("- if: inputs.stage == 'build'"));
  assert.match(install, /ENVIRONMENT: \$\{\{ inputs\.environment \}\}/);
  assert.match(install, /ENVIRONMENT_DIGEST: \$\{\{ inputs\.environment-digest \}\}/);
  assert.match(install, /BASELINE_SHA: \$\{\{ inputs\.base-sha \}\}/);
  assert.match(install, /run: '"\$FACTORY_NODE" --no-warnings \.factory-src\/scripts\/run-environment\.ts agent-install'/);
  assert.match(install, /if: inputs\.stage == 'build' \|\| inputs\.stage == 'fix'/);
  for (const input of ['environment', 'environment-digest', 'base-sha']) assert.match(stage.slice(at('uses: ./.factory-src/actions/agent-setup')), new RegExp(`${input}: \\$\\{\\{ needs\\.prepare\\.outputs\\.${input} \\}\\}`), input);
  assert.match(section(stage, 'prepare'), /environment-digest: \$\{\{ steps\.prep\.outputs\.environment-digest \}\}/);
  // The factory's TypeScript needs a Node that can run it before the repository's runtime replaces the one on the PATH.
  const agent = section(stage, 'agent');
  assert.ok(agent.indexOf(`- name: ${FS.factoryRuntime}\n`) < agent.indexOf(`- name: ${FS.locateRuntime}\n`));
  assert.ok(agent.indexOf(`- name: ${FS.locateRuntime}\n`) < agent.indexOf(`- name: ${FS.setupNode}\n`));
  assert.match(agent, /echo "FACTORY_NODE=\$\(command -v node\)" >> "\$GITHUB_ENV"/);
  assert.match(read('.github/workflows/verify.yml'), /ref: '\$\{\{ needs\.prepare\.outputs\.gated-sha \}\}'/);
});

test('every job that runs repository code copies the setup scripts from the baseline commit and takes no automatic package-manager cache', () => {
  const verify = read('.github/workflows/verify.yml');
  const setup = read('.github/workflows/setup.yml');
  const stage = read('.github/workflows/stage.yml');
  // verify: the baseline is prepare's base-sha, and the gated head's checkout has its objects (it is the only checkout whose git the
  // parent can read before the first command, and it holds no credential afterwards, so no later fetch is possible).
  assert.match(section(verify, 'prepare'), /base-sha: \$\{\{ steps\.prep\.outputs\.base-sha \}\}/);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  const gatedRef = "ref: '${{ needs.prepare.outputs.gated-sha }}'";
  const gated = verify.slice(verify.indexOf(gatedRef) - 40, verify.indexOf(gatedRef) + 120);
  assert.match(gated, /fetch-depth: 0/);
  assert.match(gated, /persist-credentials: false/);
  const install = (yml: string, job: string) => section(yml, job).slice(section(yml, job).indexOf(`- name: ${FS.install}\n`));
  assert.match(install(verify, 'verify'), /BASELINE_SHA: '\$\{\{ needs\.prepare\.outputs\.base-sha \}\}'/);
  // setup: the commit prepare resolved is both the baseline and the checkout.
  assert.match(install(setup, 'environment'), /BASELINE_SHA: '\$\{\{ needs\.prepare\.outputs\.source-sha \}\}'/);
  // Only the install step copies; the others need no baseline.
  for (const [yml, job] of [[verify, 'verify'], [setup, 'environment']] as const) {
    const steps = section(yml, job).split(/\n {6}- /).filter((st) => st.includes('run-environment.ts'));
    for (const st of steps) assert.equal(st.includes('BASELINE_SHA'), st.includes(`name: ${FS.install}\n`), st.slice(0, 40));
  }
  // setup-node saves a package-manager cache after the job when package.json names npm as its manager, and a branch's code ran
  // in between: every setup-node of a job that runs repository code turns that off. setup-python caches nothing unless asked.
  for (const [what, yml] of [['verify', section(verify, 'verify')], ['setup', section(setup, 'environment')], ['stage', section(stage, 'agent')]] as const) {
    const nodes = yml.split(/\n {6}- /).filter((st) => st.includes('actions/setup-node@'));
    assert.ok(nodes.length >= 1, what);
    for (const st of nodes) assert.match(st, /package-manager-cache: false/, `${what}: ${st.slice(0, 60)}`);
  }
});

test('the environment script starts the sandbox with an argument array and reads no file the command could write', () => {
  const script = read('scripts/run-environment.ts');
  assert.doesNotMatch(script, /shell:\s*true|execSync|\bexec\(|spawnSync|readFile|readFileSync|JSON\.parse/);
  // A command and its directory, or a setup script by its path in the protected copy: never a command string for a script.
  assert.match(script, /spawn\(sandbox, script === undefined \? \[command, cwd\] : \['--setup', script, cwd\]/);
});

test('the factory runtime steps are named once, in config, and both workflows that run the trusted script use those names', () => {
  assert.equal(FS.factoryRuntime, 'Set up the factory runtime');
  assert.equal(FS.locateRuntime, 'Locate the factory runtime');
  assert.equal(SETUP_STEPS.factoryRuntime, FS.factoryRuntime, 'setup.yml classifies by the same name as verify.yml');
  for (const f of ['.github/workflows/verify.yml', '.github/workflows/setup.yml', '.github/workflows/stage.yml']) {
    const yml = read(f);
    for (const name of [FS.factoryRuntime, FS.locateRuntime]) assert.equal(yml.split(`- name: ${name}\n`).length - 1, 1, `${f}: ${name}`);
    assert.ok(yml.indexOf(`- name: ${FS.factoryRuntime}\n`) < yml.indexOf(`- name: ${FS.locateRuntime}\n`), f);
  }
});

// ---- setup verification -----------------------------------------------------------------------------------------------
// Four jobs, four trust domains (setup.yml's header). The decisions are in router/setup-verification.ts; these hold the
// workflow's shape: who holds which secret and token, what runs without a checkout, and what the report may read.

const setupYml = () => read('.github/workflows/setup.yml');
const code = (yml: string) => yml.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

test('setup verification has four jobs, and only prepare holds the signing key and only the probe holds the Claude credential', () => {
  const yml = setupYml();
  assert.deepEqual([...yml.matchAll(/^ {2}(\w+):\n {4}(?:needs|runs-on)/gm)].map((m) => m[1]), ['prepare', 'environment', 'probe', 'report']);
  const secretsIn = (job: string) => [...code(section(yml, job)).matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(secretsIn('prepare'), ['FACTORY_SIGNING_KEY']);
  assert.deepEqual(secretsIn('environment'), []);
  assert.deepEqual([...new Set(secretsIn('probe'))], ['FACTORY_AI_TOKEN']);
  assert.deepEqual(secretsIn('report'), []);
  for (const job of ['environment', 'probe', 'report']) assert.doesNotMatch(code(section(yml, job)), /signing-key|SIGNING_KEY/i, job);
  assert.doesNotMatch(code(section(yml, 'prepare')), /CLAUDE|claude/);
  assert.doesNotMatch(yml, /id-token|write-all|: write/, 'nothing here writes to the repository');
});

test('the environment job runs repository code with no secret, no output and a read-only token', () => {
  const job = section(setupYml(), 'environment');
  assert.match(job, /permissions: \{ contents: read \}/);
  assert.doesNotMatch(code(job).replaceAll('package-manager-cache: false', ''), /secrets\.|github\.token|GH_TOKEN|GITHUB_TOKEN|\boutputs:|upload-artifact|cache/);
  assert.match(job, /persist-credentials: false/);
  // The commit prepare resolved, never the run's own ref or sha: a rerun and a moving branch must not change what is tested.
  assert.match(job, /ref: '\$\{\{ needs\.prepare\.outputs\.source-sha \}\}', persist-credentials: false/);
  assert.doesNotMatch(job, /github\.(sha|ref)\b/);
  // The same trusted runner, one step per check under the names the report reads.
  const names = [...job.matchAll(/- name: (Install|Typecheck|Lint|Test)\n\s+env: .*\n\s+run: '"\$FACTORY_NODE" --no-warnings "\$RUNNER_TEMP\/factory-src\/scripts\/run-environment\.ts" (\w+)'/g)];
  assert.deepEqual(names.map((m) => [m[1], m[2]]), [['Install', 'install'], ['Typecheck', 'typecheck'], ['Lint', 'lint'], ['Test', 'test']]);
  assert.deepEqual(names.map((m) => m[1]), [FS.install, FS.typecheck, FS.lint, FS.test]);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  assert.ok(job.indexOf('mv .factory-src "$RUNNER_TEMP/factory-src"') < job.indexOf("ref: '${{ needs.prepare.outputs.source-sha }}'"), 'the scripts leave the workspace before the repository is checked out');
  for (const step of [SETUP_STEPS.factoryRuntime, FS.sandbox, FS.setupNode, FS.setupPython]) assert.ok(job.includes(`- name: ${step}\n`), step);
  assert.match(job, /if: \$\{\{ needs\.prepare\.outputs\.ready == 'true' \}\}/);
});

test('the probe has the credential and nothing else: no checkout, no upload, no tools, one turn, five minutes', () => {
  const job = section(setupYml(), 'probe');
  assert.doesNotMatch(code(job), /actions\/checkout|upload-artifact|download-artifact|\.factory-src|setup-node|setup-python|npm |pip /, 'no repository, no factory code, no installs');
  assert.match(job, new RegExp(`timeout-minutes: ${PROBE_TIMEOUT_MINUTES}\\n`));
  assert.equal(PROBE_TIMEOUT_MINUTES, 5);
  assert.match(job, /permissions: \{ contents: read \}/);
  assert.match(job, /matrix:\n\s+model: \$\{\{ fromJSON\(needs\.prepare\.outputs\.models\) \}\}/);
  assert.match(job, /fail-fast: false/);
  assert.match(job, /uses: anthropics\/claude-code-action@[0-9a-f]{40} # v/);
  assert.match(read('.github/workflows/stage.yml'), new RegExp(`anthropics/claude-code-action@${/claude-code-action@([0-9a-f]{40})/.exec(job)?.[1]}`), 'the pin the agent job uses');
  assert.match(job, /github_token: \$\{\{ github\.token \}\}/, 'an explicit token, so the action does not ask for an OIDC one');
  assert.match(job, /claude_args: >-\n\s+--model \$\{\{ matrix\.model \}\}\n\s+--max-turns 1\n\s+--tools=\n/);
  assert.match(job, /prompt: Reply with the single word ok\./);
  // The raw output is deleted, and never uploaded or printed by a step of ours.
  assert.match(job, /- name: Discard the raw output\n\s+if: \$\{\{ always\(\) \}\}/);
  assert.doesNotMatch(code(job), /cat |echo "\$\(|::add-mask|GITHUB_STEP_SUMMARY/);
});

test('a rerun by someone else cannot reuse the opt-in of the person who started the run', () => {
  const job = section(setupYml(), 'probe');
  // Rerunning only the failed jobs keeps prepare's outputs, so the probe checks who started this attempt itself.
  assert.match(job, /if: \$\{\{ needs\.prepare\.outputs\.probe == 'true' && github\.triggering_actor == github\.actor \}\}/);
});

test('the probe names the steps the report classifies it by, and the shared two keep the agent job\'s own names', () => {
  const job = section(setupYml(), 'probe');
  const stage = read('.github/workflows/stage.yml');
  for (const step of [SETUP_STEPS.credentialMissing, SETUP_STEPS.probe, SETUP_STEPS.modelUnavailable, CREDENTIAL_STEP, LIMIT_STEP]) assert.ok(job.includes(`- name: ${step}\n`), step);
  // The two checks are the agent job's, character for character, so what counts as a refusal cannot drift between them.
  for (const step of [CREDENTIAL_STEP, LIMIT_STEP]) {
    const jq = (yml: string) => /if jq -e '([^\n]*)'/.exec(yml.slice(yml.indexOf(`- name: ${step}\n`)))?.[1];
    assert.ok(jq(job), step);
    assert.equal(jq(job), jq(stage), step);
  }
  // Only a refusal at no cost (before any model call), as in the agent job.
  const unavailable = job.slice(job.indexOf(`- name: ${SETUP_STEPS.modelUnavailable}\n`));
  assert.match(unavailable, /\.is_error == true and \(\.total_cost_usd \/\/ 0\) == 0/);
  assert.match(unavailable, /if: \$\{\{ !cancelled\(\) && steps\.claude\.outcome == 'failure' \}\}/);
});

test('prepare refuses by naming a step, writes the fixture itself and runs no repository code', () => {
  const job = section(setupYml(), 'prepare');
  assert.match(job, /permissions: \{ contents: read, issues: read, actions: read \}/);
  for (const [outcome, name] of [['refused', SETUP_STEPS.refused], ['paused', SETUP_STEPS.paused], ['pin-mismatch', SETUP_STEPS.pinMismatch]]) {
    const at = job.indexOf(`- name: ${name}\n`);
    assert.ok(at > job.indexOf('- name: Prepare the setup run'), name);
    assert.match(job.slice(at, at + 200), new RegExp(`if: \\$\\{\\{ steps\\.prep\\.outputs\\.outcome == '${outcome}' \\}\\}`), name);
  }
  assert.equal(SETUP_STEPS.pinMismatch, FS.pinMismatch, 'the router\'s name for the same cause');
  assert.match(job, /uses: actions\/upload-artifact@[0-9a-f]{40} # v[\d.]+\n\s+if: \$\{\{ steps\.prep\.outputs\.fixture == 'true' \}\}\n\s+with: \{ name: 'factory-setup-fixture-\$\{\{ github\.run_attempt \}\}'/);
  assert.doesNotMatch(code(job), /actions\/checkout@[^\n]*\n\s+with: \{ ref:|npm |pip |sandboxed|run-environment/);
  const step = job.slice(job.indexOf('- name: Prepare the setup run'));
  for (const [name, value] of [
    ['FACTORY_EVENT_NAME', 'github.event_name'],
    ['FACTORY_REF', 'github.ref'],
    ['FACTORY_ACTOR', 'github.actor'],
    ['FACTORY_TRIGGERING_ACTOR', 'github.triggering_actor'],
    ['FACTORY_NONCE', 'inputs.nonce'],
    ['FACTORY_ALLOW_USAGE', 'inputs.allow_model_usage'],
    ['FACTORY_PAUSED', 'inputs.paused'],
    ['FACTORY_CONTROL_ISSUE', 'inputs.control_issue'],
    ['FACTORY_SHA', 'job.workflow_sha'],
    ['FACTORY_SIGNING_KEY', 'secrets.FACTORY_SIGNING_KEY'],
  ] as const) {
    assert.match(step, new RegExp(`${name}: \\$\\{\\{ ${value.replace('.', '\\.')} \\}\\}`), name);
  }
  assert.match(step, /run: node --no-warnings router\/setup-main\.ts prepare/);
});

test('the report job reads only trusted job results, uploads before it fails, and a missing fixture is a failed validation', () => {
  const job = section(setupYml(), 'report');
  assert.match(job, /permissions: \{ contents: read, actions: read \}/);
  assert.match(job, /if: \$\{\{ !cancelled\(\) && needs\.prepare\.result == 'success' \}\}/);
  assert.doesNotMatch(code(job), /secrets\.|npm |pip |sandboxed|run-environment|ref: '\$\{\{ needs\.prepare\.outputs\.source-sha/, 'no secret and no repository code');
  assert.match(job, /FACTORY_SETUP_ENVIRONMENT_RESULT: \$\{\{ needs\.environment\.result \}\}/);
  assert.match(job, /FACTORY_SETUP_PROBE_RESULT: \$\{\{ needs\.probe\.result \}\}/);
  assert.match(job, /- name: Download the fixture\n\s+continue-on-error: true\n/);
  // Every input of the report is prepare's output, the workflow's own result or the job context: never an environment artifact.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  assert.deepEqual([...job.matchAll(/download-artifact@[^\n]*\n\s+with:\n\s+name: ([^\n]*)/g)].map((m) => m[1]), ['factory-setup-fixture-${{ needs.prepare.outputs.attempt }}']);
  const upload = job.indexOf('uses: actions/upload-artifact@');
  const fail = job.indexOf(`- name: ${SETUP_STEPS.failed}\n`);
  assert.ok(job.indexOf('- name: Build the setup report') < upload && upload < fail, 'build, upload, then fail');
  assert.match(job, /name: 'factory-setup-report-\$\{\{ github\.run_attempt \}\}', path: '\$\{\{ runner\.temp \}\}\/factory-setup-report\/setup-report\.json', retention-days: 1, if-no-files-found: error/);
  assert.match(job.slice(fail), /if: \$\{\{ !cancelled\(\) && steps\.report\.outputs\.passed != 'true' \}\}/);
  assert.match(job, /run: node --no-warnings router\/setup-main\.ts report/);
  // Same upload pin as the stage and control workflows.
  const pin = /upload-artifact@([0-9a-f]{40})/.exec(job)?.[1];
  assert.match(read('.github/workflows/stage.yml'), new RegExp(`upload-artifact@${pin}`));
});

test('the setup workflow never puts an input in a script, and checks out only the factory repo and the resolved commit', () => {
  const yml = setupYml();
  for (const m of yml.matchAll(/^\s+run: (.*)$/gm)) assert.doesNotMatch(m[1] ?? '', /\$\{\{ *(inputs|github|matrix)\./, `run: ${m[1]}`);
  assert.doesNotMatch(yml, /inputs\.factory_(repo|ref)/);
  const refs = [...yml.matchAll(/uses: actions\/checkout@[^\n]*\n\s+with: \{([^\n]*)\}/g)].map((m) => m[1] ?? '');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, quoted from the workflow
  for (const r of refs) assert.ok(r.includes("repository: '${{ job.workflow_repository }}'") || r.includes("ref: '${{ needs.prepare.outputs.source-sha }}'"), r);
  assert.equal(refs.length, 4);
});

test('the rendered setup caller is dispatch-only with the nonce and the opt-in as its only inputs, pinned once', () => {
  const caller = render(read(`templates/${SETUP_CALLER}`), vars);
  const on = caller.slice(caller.indexOf('\non:'), caller.indexOf('\npermissions:'));
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch'], 'no other trigger');
  assert.deepEqual([...on.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1]), ['nonce', 'allow_model_usage'], 'the dispatch inputs');
  assert.match(on, /allow_model_usage: \{ type: boolean, required: false, default: false \}/, 'no opt-in unless asked');
  assert.match(caller, /^permissions:\n {2}contents: read\n {2}issues: read\n {2}actions: read\n\njobs:/m, 'a reusable workflow gets at most what its caller grants');
  assert.equal(caller.match(/a{40}/g)?.length, 1);
  assert.match(caller, /setup\.yml@a{40}/);
  assert.match(caller, /run-name: 'factory-setup \$\{\{ inputs\.nonce \}\}'/);
  assert.match(caller, /paused: \$\{\{ vars\.FACTORY_PAUSED \}\}\n\s+control_issue: \$\{\{ vars\.FACTORY_CONTROL_ISSUE \}\}/);
  assert.equal(caller.match(/interface: 1/g)?.length, 1, 'the interface is not a dispatch input');
  assert.match(caller, /FACTORY_SIGNING_KEY: \$\{\{ secrets\.FACTORY_SIGNING_KEY \}\}\n\s+FACTORY_AI_TOKEN: \$\{\{ secrets\.FACTORY_AI_TOKEN \}\}/);
  assert.doesNotMatch(caller, /dispatch.*control_issue|inputs\.(control_issue|paused|interface)|github\.actor|id-token|\$\$\{|[^$]\{factory/);
});

// ---- the attempt's protocol travels from the signed state to the publisher, and to the agent, by trusted routes only ------------

test('the protocol reaches the publisher from prepare\'s outputs, and never from the artifact or the agent job', () => {
  const stage = read('.github/workflows/stage.yml');
  const prepare = read('actions/prepare/action.yml');
  for (const out of ['output-version', 'prepared-sha']) {
    assert.match(prepare, new RegExp(`\\n  ${out}: \\{ value: '\\$\\{\\{ steps\\.prep\\.outputs\\.${out} \\}\\}' \\}`), `the prepare action releases ${out}`);
    assert.match(section(stage, 'prepare'), new RegExp(`\\n      ${out}: \\$\\{\\{ steps\\.prep\\.outputs\\.${out} \\}\\}`), `and the prepare job exposes it`);
    assert.match(section(stage, 'publish'), new RegExp(`\\n          ${out}: \\$\\{\\{ needs\\.prepare\\.outputs\\.${out} \\}\\}`), `the publish job takes ${out} from prepare`);
  }
  // The publish action maps them to the environment the publisher reads, and takes nothing of the sort from factory-out.
  const publish = read('actions/publish/action.yml');
  assert.match(publish, /OUTPUT_VERSION: \$\{\{ inputs\.output-version \}\}/);
  assert.match(publish, /PREPARED_SHA: \$\{\{ inputs\.prepared-sha \}\}/);
  assert.match(publish, /\n {2}output-version: \{ required: true \}\n {2}prepared-sha: \{ required: true \}/);
  assert.doesNotMatch(section(stage, 'agent'), /output-version|OUTPUT_VERSION|prepared-sha/, 'the agent job neither gives nor changes the protocol');
  assert.doesNotMatch(section(stage, 'publish'), /output-version: \$\{\{ (?!needs\.prepare\.outputs\.output-version)/, 'no other source for the output version');
});

test('the agent is told its output contract from prepare\'s artifact, for every stage, over whatever the checkout holds', () => {
  const setup = read('actions/agent-setup/action.yml');
  // No stage is exempt: the planner has no context.md, and still needs the contract.
  assert.doesNotMatch(setup, /if: inputs\.stage != 'plan'/);
  assert.match(setup, /name: factory-in\n\s+path: \.factory\/in/);
  const removal = setup.indexOf('rm -rf .factory/in .factory/output-contract');
  assert.ok(removal >= 0 && removal < setup.indexOf('name: factory-in'), 'what a repository committed there is removed before the artifact is downloaded');
  assert.match(setup, /\[\[ "\$contract" == 1 \|\| "\$contract" == 2 \]\]/, 'only a known contract is written');
  assert.ok(setup.indexOf('rm -rf .factory/output-contract\n') > setup.indexOf('contract=$(cat .factory/in/output-contract)'), 'the file is recreated, never written through a link');
  assert.match(setup, /printf '%s\\n' "\$contract" > \.factory\/output-contract/);
  // The skills read exactly that file.
  for (const f of SKILLS) assert.match(read(f), /\.factory\/output-contract/, f);
});

test('verify prepares under the running commit and the pause too, so a release that did not start the attempt, or a paused factory, cannot run it', () => {
  const verify = read('.github/workflows/verify.yml');
  assert.match(section(verify, 'prepare'), /factory-sha: \$\{\{ job\.workflow_sha \}\}/);
  assert.match(section(verify, 'prepare'), /- name: Installed callers do not match this release\n\s+if: \$\{\{ steps\.prep\.outputs\.pin-mismatch == 'true' \}\}/);
  // A pause stops verify at prepare, before the PR head's code is installed or run.
  assert.match(section(verify, 'prepare'), /paused: \$\{\{ inputs\.paused \}\}\n\s+control-issue: \$\{\{ inputs\.control_issue \}\}\n\s+factory-sha: \$\{\{ job\.workflow_sha \}\}/);
});

test('the agent job puts the factory code back before the post steps read agent-setup again', () => {
  // Rehearsal run 47135726702: the runner re-read ./.factory-src/actions/agent-setup/action.yml for its post step after the
  // job had moved the directory out, and failed the job after a successful agent. It must be the factory's own copy, never
  // what the agent left in the workspace, so the step replaces the path, last, whatever happened.
  const yml = read('.github/workflows/stage.yml');
  const agent = yml.slice(yml.indexOf('\n  agent:'), yml.indexOf('\n  publish:'));
  const restore = agent.slice(agent.indexOf('- name: Restore the factory code for the post steps'));
  assert.ok(agent.indexOf('mv .factory-src "$RUNNER_TEMP/factory-src"') > 0, 'the move out');
  assert.match(restore, /^- name: Restore the factory code for the post steps\n\s+if: always\(\)\n\s+run: \|\n\s+\[\[ -d "\$RUNNER_TEMP\/factory-src" \]\] \|\| exit 0\n\s+rm -rf \.factory-src\n\s+mv "\$RUNNER_TEMP\/factory-src" \.factory-src\n*$/, 'the last step of the agent job');
});

test('every commit on main that passes CI is published as a release install.sh can download, under a tag of its own', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /workflow_run:\n\s+workflows: \[CI\]\n\s+types: \[completed\]\n\s+branches: \[main\]/);
  assert.match(release, /github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push'/);
  assert.match(release, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/, 'a dispatch from another branch publishes nothing');
  assert.match(release, /tag="v\$\{version\}-\$\{SHA:0:7\}"/, 'one tag per commit, never moved');
  assert.match(release, /scripts\/package-release\.ts --ref "\$SHA"/);
  assert.match(release, /agent-factory\.tar\.gz dist\/release\/agent-factory\.tar\.gz\.sha256/, 'both assets install.sh fetches');
  assert.match(release, /--target "\$SHA"/);
  assert.match(release, /scripts\/check-published\.ts/);
  // Only the publish job can write, and the workflow's default is read.
  assert.match(release, /^permissions:\n\s+contents: read/m);
});
