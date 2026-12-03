// The entries of setup.yml's two trusted jobs, run by agent-factory's reusable setup workflow in the target repo.
//   prepare  node --no-warnings router/setup-main.ts prepare
//            Decides whether the run starts (setup-verification.ts prepareSetup), writes the job outputs the other jobs take
//            their inputs from, and writes the fixture the workflow uploads. A refusal is an output, not an exit status: the
//            workflow then fails a step named for it, which the report and the CLI read from the jobs API.
//   report   node --no-warnings router/setup-main.ts report
//            Builds the report from prepare's outputs, the other jobs' own results and the jobs API, and the fixture that
//            was downloaded, and writes it for the workflow to upload. It reads no other file: whatever a command in the
//            environment job left in a workspace is not here.
// Neither phase has a signing key to write with (prepare only verifies the control record with it), a write token or a
// Claude credential, and neither runs repository code.
//
// prepare env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, FACTORY_SIGNING_KEY,
//   FACTORY_SHA (job.workflow_sha), FACTORY_NONCE, FACTORY_ALLOW_USAGE, FACTORY_PAUSED, FACTORY_CONTROL_ISSUE,
//   FACTORY_EVENT_NAME, FACTORY_REF, FACTORY_ACTOR, FACTORY_TRIGGERING_ACTOR, FACTORY_FIXTURE_DIR, optionally FACTORY_AUTH_MODE.
// report env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, FACTORY_SHA, FACTORY_NONCE,
//   FACTORY_REPORT_DIR, FACTORY_FIXTURE_DIR, and prepare's outputs and the jobs' results as FACTORY_SETUP_*.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from '../cli/entry.ts';
import { type Environment, environmentDigest, parseEnvironment } from './environment.ts';
import { client, type Gh, runJobs } from './github.ts';
import { MODEL_NAME } from './repo-config.ts';
import {
  buildSetupReport,
  JOB_RESULTS,
  type JobResult,
  prepareSetup,
  SETUP_FIXTURE_FILE,
  SETUP_REPORT_FILE,
  type SetupBinding,
  type SetupPrepared,
  type SetupReport,
  type SetupRun,
  setupFixture,
  setupOutputs,
  type Usage,
} from './setup-verification.ts';
import { errorText } from './util.ts';

type Env = Readonly<Record<string, string | undefined>>;

function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^(?:[0-9a-f]{64})?$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const FIXTURE_MAX_BYTES = 4096;
const USAGES: readonly Usage[] = ['not-requested', 'authorized', 'unauthorized'];

// ---- prepare ----------------------------------------------------------------------------------------------------------

export function setupRunFrom(env: Env): SetupRun {
  return {
    nonce: /^[0-9a-f]{32}$/.test(env.FACTORY_NONCE ?? '') ? (env.FACTORY_NONCE ?? '') : '',
    eventName: env.FACTORY_EVENT_NAME ?? '',
    ref: env.FACTORY_REF ?? '',
    runAttempt: Number(need(env, 'GITHUB_RUN_ATTEMPT')),
    runId: Number(need(env, 'GITHUB_RUN_ID')),
    actor: env.FACTORY_ACTOR ?? '',
    triggeringActor: env.FACTORY_TRIGGERING_ACTOR ?? '',
    authMode: env.FACTORY_AUTH_MODE ?? '',
    allowUsage: env.FACTORY_ALLOW_USAGE === 'true',
    factorySha: env.FACTORY_SHA ?? '',
    controlIssue: env.FACTORY_CONTROL_ISSUE,
    paused: env.FACTORY_PAUSED,
  };
}

export async function runPrepare(env: Env, gh: Gh): Promise<{ prepared: SetupPrepared; outputs: Record<string, string>; fixture: string | null }> {
  const run = setupRunFrom(env);
  const prepared = await prepareSetup(gh, need(env, 'FACTORY_SIGNING_KEY'), run);
  // The attempt that produced the fixture and the other outputs: a rerun of only the failed jobs reuses them.
  const outputs = { ...setupOutputs(prepared), attempt: String(run.runAttempt) };
  const fixture = prepared.binding ? setupFixture({ nonce: run.nonce, runId: run.runId, runAttempt: run.runAttempt, sourceSha: prepared.binding.sourceSha }) : null;
  return { prepared, outputs, fixture };
}

// ---- report -----------------------------------------------------------------------------------------------------------

function result(env: Env, name: string): JobResult {
  const v = env[name];
  const found = JOB_RESULTS.find((r) => r === v);
  if (!found) throw new Error(`${name}: ${JSON.stringify(v)} is not a job result`);
  return found;
}

// The fixture file, or null when it is absent or not a small regular file: both fail validation the same way.
function readFixture(dir: string): string | null {
  const path = join(dir, SETUP_FIXTURE_FILE);
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > FIXTURE_MAX_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export async function runReport(env: Env, gh: Gh): Promise<{ report: SetupReport; passed: boolean }> {
  const outcome = env.FACTORY_SETUP_OUTCOME;
  if (outcome !== 'ready' && outcome !== 'config-invalid' && outcome !== 'install-not-frozen') throw new Error(`the prepare outcome ${JSON.stringify(outcome)} has no report`);
  const usage = USAGES.find((u) => u === env.FACTORY_SETUP_USAGE);
  if (!usage) throw new Error(`the usage ${JSON.stringify(env.FACTORY_SETUP_USAGE)} is not one prepare writes`);
  const sourceSha = env.FACTORY_SETUP_SOURCE_SHA ?? '';
  if (!SHA.test(sourceSha)) throw new Error('the source commit prepare resolved is not a full SHA');
  const factorySha = env.FACTORY_SHA ?? '';
  if (!SHA.test(factorySha)) throw new Error('the running factory commit is not a full SHA');
  const configDigest = env.FACTORY_SETUP_CONFIG_DIGEST ?? '';
  if (!DIGEST.test(configDigest)) throw new Error('the config digest is not a digest');
  const models: unknown = JSON.parse(env.FACTORY_SETUP_MODELS || '[]');
  if (!Array.isArray(models) || !models.every((m) => typeof m === 'string' && MODEL_NAME.test(m))) throw new Error('the models are not a list of model names');
  const credential = env.FACTORY_SETUP_CREDENTIAL_UPDATED_AT ?? '';
  if (credential !== '' && !ISO.test(credential)) throw new Error('the credential timestamp is not a timestamp');
  const results = { environment: result(env, 'FACTORY_SETUP_ENVIRONMENT_RESULT'), probe: result(env, 'FACTORY_SETUP_PROBE_RESULT') };

  let environment: Environment | null = null;
  if (outcome !== 'config-invalid') {
    environment = parseEnvironment(need(env, 'FACTORY_SETUP_ENVIRONMENT'));
    if (environmentDigest(environment) !== env.FACTORY_SETUP_ENVIRONMENT_DIGEST) throw new Error('the environment does not match its digest');
  }
  const binding: SetupBinding = {
    repo: need(env, 'GITHUB_REPOSITORY'),
    sourceSha,
    factorySha,
    configDigest,
    environmentDigest: environment ? environmentDigest(environment) : '',
    models: outcome !== 'config-invalid' ? (models as string[]) : [],
    credentialUpdatedAt: credential === '' ? null : credential,
  };
  const runId = Number(need(env, 'GITHUB_RUN_ID'));
  const runAttempt = Number(need(env, 'GITHUB_RUN_ATTEMPT'));
  const nonce = /^[0-9a-f]{32}$/.test(env.FACTORY_NONCE ?? '') ? (env.FACTORY_NONCE ?? '') : '';
  const fixtureAttempt = Number(need(env, 'FACTORY_SETUP_PREPARE_ATTEMPT'));
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(runAttempt) || !Number.isSafeInteger(fixtureAttempt)) throw new Error('the run identity is not numeric');

  const report = buildSetupReport({
    nonce,
    runId,
    runAttempt,
    prepare: { outcome, binding, environment, usage },
    results,
    jobs: await runJobs(gh, runId),
    fixture: { expected: setupFixture({ nonce, runId, runAttempt: fixtureAttempt, sourceSha }), actual: readFixture(need(env, 'FACTORY_FIXTURE_DIR')) },
  });
  const dir = need(env, 'FACTORY_REPORT_DIR');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SETUP_REPORT_FILE), `${JSON.stringify(report)}\n`);
  return { report, passed: report.failures.length === 0 };
}

// ---- entry ------------------------------------------------------------------------------------------------------------

function summary(lines: string[]): void {
  for (const l of lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((l) => `- ${l}`).join('\n')}\n`);
}

async function main(): Promise<void> {
  const phase = process.argv[2];
  const env = process.env;
  const gh = client(need(env, 'GITHUB_TOKEN'), need(env, 'GITHUB_REPOSITORY'));
  if (phase === 'prepare') {
    const { prepared, outputs, fixture } = await runPrepare(env, gh);
    if (fixture !== null) {
      const dir = need(env, 'FACTORY_FIXTURE_DIR');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, SETUP_FIXTURE_FILE), fixture);
    }
    appendFileSync(need(env, 'GITHUB_OUTPUT'), Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
    summary([`setup verification: ${prepared.outcome}${prepared.reason ? ` (${prepared.reason.split('\n')[0]?.slice(0, 200)})` : ''}`]);
    return;
  }
  if (phase === 'report') {
    const { report, passed } = await runReport(env, gh);
    appendFileSync(need(env, 'GITHUB_OUTPUT'), `passed=${passed}\n`);
    summary([
      `setup verification: environment=${report.environment} models=${report.models} artifact=${report.artifact}`,
      ...report.failures.map((f) => `failure: ${f.code} (${f.category}) at ${f.failedStep || 'the run'}: ${f.summary}`),
      ...report.warnings.map((w) => `warning: ${w}`),
    ]);
    return;
  }
  throw new Error('usage: setup-main.ts <prepare|report>');
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(errorText(err));
    process.exit(1);
  });
}
