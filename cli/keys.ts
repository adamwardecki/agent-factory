// `rotate-key`, and the `pause` and `resume` commands (their logic is in control.ts).

import { randomBytes } from 'node:crypto';
import { isPaused } from '../router/config.ts';
import { PAUSE_VARIABLE } from '../router/control.ts';
import type { ControlReport } from '../router/control-report.ts';
import { defaultBranch } from '../router/github.ts';
import { installedProblems, releaseAt } from './compatibility.ts';
import { type ControlEnv, fetchControlReport, type Outcome, pauseFactory, realControlEnv, resumeFactory } from './control.ts';
import { doctor, hasErrors } from './doctor.ts';
import type { Host } from './host.ts';
import { DRY_RUN_VARIABLE } from './inspect.ts';
import { getVariable, issuesInFlight, openUpgradePulls, readCallers, SIGNING_SECRET, setVariable } from './repo.ts';
import type { UpgradeDeps } from './upgrade.ts';

// Markers signed with the old key stop verifying, so issues in flight lose their state: planned, pause and wait until
// nothing is in flight; after a leak, --now, and the router blocks each issue in flight with `key-rotated`.
export async function rotateKey(h: Host, now: boolean): Promise<string> {
  const flight = await issuesInFlight(h.gh);
  if (flight.length > 0 && !now) {
    throw new Error(
      `issues in flight: ${flight.map((n) => `#${n}`).join(', ')}. Their state is signed with the current key. Pause, wait until doctor shows none, then rotate; or, after a leak, rotate-key --now: each of them is then blocked with key-rotated, and re-adding agent:queued starts it over.`,
    );
  }
  await h.setSecret(SIGNING_SECRET, randomBytes(32).toString('hex'));
  return flight.length === 0 ? `replaced ${SIGNING_SECRET}` : `replaced ${SIGNING_SECRET}; the router blocks ${flight.map((n) => `#${n}`).join(', ')} with key-rotated on its next run`;
}

// pause and resume are the control workflow's signed record plus the FACTORY_PAUSED variable; cli/control.ts has the
// sequence and the checks. What each guarantees (docs/superpowers/specs/2026-12-02-signed-control-record-design.md):
//   - A job that starts after `pause` returns sees the variable and stops at its first guard.
//   - A job already running stops at its next guard once the signed record is readable, normally within one workflow run.
//     `pause` says which of the two states it reached: "confirmed" (the record is verified) or "variable only".
//   - A write already in flight when the guard ran still finishes; nothing is rolled back.
//   - An authorized /stop still works while paused; /approve, /retry and new dispatches write nothing.
export const pause = pauseFactory;
export const resume = resumeFactory;

// `set-dry-run`: the explicit, reviewed step of an upgrade plan that sets FACTORY_DRY_RUN to 1, between the post-merge doctor and the
// resume. Nothing else sets it: the upgrade command proposes a pull request and stops. It is a person's command, with preconditions:
//   - the factory is paused (the variable and, when control is set up, the verified signed record), because the transition belongs
//     to a stopped factory and its next step is the resume;
//   - the callers pin one release, no factory run is active and nothing in flight belongs to an incompatible protocol;
//   - doctor, given the same verified report, finds no error.
// It sets the variable to 1 and nothing else: never 0, never the pause, never a resume.
export async function setDryRun(h: Host, deps: UpgradeDeps = {}): Promise<Outcome> {
  const refuse = (...why: string[]): Outcome => ({ code: 1, lines: [`not set: ${DRY_RUN_VARIABLE} is unchanged`, ...why.map((w) => `  ${w}`)] });
  const variable = await getVariable(h.gh, PAUSE_VARIABLE);
  if (!isPaused(variable ?? undefined)) return refuse(`the factory is not paused (${PAUSE_VARIABLE} is ${variable === null ? 'not set' : JSON.stringify(variable)}); \`pause\` it first, and keep it paused through the merge, the doctor and this step`);
  const env: ControlEnv = deps.env ?? realControlEnv();
  let report: ControlReport;
  try {
    report = deps.report ? await deps.report(h) : (await fetchControlReport(h, env.nonce(), 'status', env)).report;
  } catch (err) {
    return refuse(`no verified status report (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); the signed state and the runs cannot be shown`);
  }
  const why: string[] = [];
  if (!report.inspected) why.push('the report did not inspect the issues');
  if (!report.paused) why.push('the signed control record does not say paused');
  if (report.activeRunIds.length > 0) why.push(`factory runs are still active (${report.activeRunIds.join(', ')}); wait until they have ended`);
  // An upgrade pull request that is still open is a merge that has not happened: the callers on the default branch are the old ones, and
  // everything above (the control workflow's release, the pins) agrees with them, so nothing else here can tell.
  for (const { pr, branch } of await openUpgradePulls(h.gh)) why.push(`upgrade pull request #${pr} (${branch}) is still open: merge it (or close it), keep the factory paused, then run this again`);
  const pins = (await readCallers(h.gh, await defaultBranch(h.gh))).flatMap((r) => r.pins);
  const shas = [...new Set(pins.map((p) => p.sha))];
  if (shas.length !== 1) why.push(`the installed callers do not pin one release (${shas.map((s) => s.slice(0, 7)).join(', ') || 'none'}): merge the upgrade pull request first`);
  else {
    const installed = await releaseAt(h.factory, shas[0] ?? '');
    for (const p of installedProblems(installed.manifest, shas[0] ?? '', report)) why.push(p);
    if (shas[0] !== report.factorySha) why.push(`the control workflow ran from ${report.factorySha.slice(0, 7)}, not the callers' ${shas[0]?.slice(0, 7)}: the merge has not taken effect for it yet`);
  }
  const findings = await doctor(h, { control: { report }, readiness: false });
  if (hasErrors(findings)) for (const f of findings.filter((x) => x.level === 'error')) why.push(`doctor: ${f.check}: ${f.message}`);
  if (why.length > 0) return refuse(...why);
  const now = await getVariable(h.gh, DRY_RUN_VARIABLE);
  if (now === '1') return { code: 0, lines: [`${DRY_RUN_VARIABLE} is already 1; nothing changed`, 'next: `resume`'] };
  await setVariable(h.gh, DRY_RUN_VARIABLE, '1');
  return { code: 0, lines: [`${DRY_RUN_VARIABLE} set to 1 (was ${now === null ? 'unset' : JSON.stringify(now)}); the factory is still paused`, 'next: `resume` (it rechecks the callers, the signed state and the runs, and the factory then works as a dry run), then `verify-setup`; activation is a separate step of yours'] };
}
