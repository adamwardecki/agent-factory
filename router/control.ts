// The factory's live control. The pause truth is the signed control record (control-record.ts), read fresh from the
// control issue; the FACTORY_PAUSED variable a caller captured when the run started only ever adds protection.
// readPause and readPauseValue read the variable itself through the API: a workflow's own token is refused
// (docs/validation/control-reader.md), so they stay for the CLI's administrator credential and the probe, not for guards.

import { stale } from './attempt.ts';
import { type Authority, createAuthority, type Roles } from './authority.ts';
import { CallerSyntaxError, readCallerPins } from './caller-pins.ts';
import { isPaused } from './config.ts';
import type { ControlState } from './control-record.ts';
import { notBefore } from './decide.ts';
import { collaboratorRole, commentEditors, type Gh, GitHubError, listComments, readRepoFile } from './github.ts';
import { dig } from './json.ts';
import { type FactoryState, parseCommand } from './markers.ts';
import type { ReleaseManifest } from './release-manifest.ts';
import { stateFrom, stopFrom } from './snapshot.ts';
import { errorText } from './util.ts';

export const PAUSE_VARIABLE = 'FACTORY_PAUSED';

// The raw value of the pause variable, or null when it is not set. Anything else that goes wrong (the token may not
// read variables, the network, an answer that is not a variable) throws: an unreadable control is never "not paused".
export async function readPauseValue(gh: Gh): Promise<string | null> {
  let res: unknown;
  try {
    res = await gh.call('GET', `/repos/${gh.repo}/actions/variables/${PAUSE_VARIABLE}`);
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return null;
    throw err;
  }
  const value = dig(res, 'value');
  if (typeof value !== 'string') throw new Error(`the ${PAUSE_VARIABLE} variable came back malformed: no string value`);
  return value;
}

// Whether the factory is paused right now. Unset, empty and exactly "0" are not paused; every other value is.
export async function readPause(gh: Gh): Promise<boolean> {
  return isPaused((await readPauseValue(gh)) ?? undefined);
}

// Whether the factory is paused for a guard right now: the fresh record says paused, its key was retired, the control
// is structurally unusable (variable set but the issue missing, foreign or empty), or the captured FACTORY_PAUSED
// value is paused. A repository with no control record at all (variable unset) is paused only by the captured value.
// The captured value is never lifted by a resume record.
export function isPausedNow(control: ControlState, captured: string | undefined): boolean {
  return control.broken !== undefined || control.retired || control.record?.paused === true || isPaused(captured);
}

// Why a guard stopped a write. A reason is stable: tests, logs and the status work of later tasks name it.
//   paused             the signed record, a retired key, a broken control issue or the captured value says paused
//   control-unreadable the control record could not be read, which stops work exactly as a pause does
//   state-unreadable   the issue's signed state, or the comments a /stop would be in, could not be read
//   stale-attempt      the attempt is no longer the issue's current one
//   state-changed      the issue's signed state is not the one the router loaded or last saved
//   stop-requested     an authorized /stop is newer than the stage and not yet reconciled
//   stop-withdrawn     the /stop that asked for this stop persistence is no longer pending
//   pin-mismatch       an installed caller pins another commit than the one running (or the running commit is unknown)
//   pin-unreadable     the installed callers could not be read, or carry no pin
//   protocol-mismatch  the attempt runs under a release or an output contract other than this run's (router/protocol.ts)
//   stop-only          a write that a stop's context is not allowed to make
export const BLOCK_REASONS = ['paused', 'control-unreadable', 'state-unreadable', 'stale-attempt', 'state-changed', 'stop-requested', 'stop-withdrawn', 'pin-mismatch', 'pin-unreadable', 'protocol-mismatch', 'stop-only'] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

export class ControlBlocked extends Error {
  readonly reason: BlockReason;
  constructor(reason: BlockReason, message: string) {
    super(message);
    this.name = 'ControlBlocked';
    this.reason = reason;
  }
  // Whether the guard could not tell, as against a decision that the work no longer has authority. A caller reports
  // the first as a failure; the second is the factory doing what it was told.
  get unverified(): boolean {
    return this.reason === 'control-unreadable' || this.reason === 'state-unreadable' || this.reason === 'pin-mismatch' || this.reason === 'pin-unreadable' || this.reason === 'protocol-mismatch';
  }
  // Whether the block holds for everything the factory would write, not just for one issue.
  get global(): boolean {
    return this.reason === 'paused' || this.reason === 'control-unreadable' || this.reason === 'pin-mismatch' || this.reason === 'pin-unreadable';
  }
}

// What a guard needs. readControl is bound to the FACTORY_CONTROL_ISSUE value the caller captured (the variable is
// static after init, and a workflow cannot read variables through the API); captured is the FACTORY_PAUSED value the
// run started with, which only ever adds protection. gh is the raw client: a guard must never go through a guarded one.
export type ControlDeps = {
  gh: Gh;
  key: string;
  roles: Roles;
  readControl: (gh: Gh, key: string) => Promise<ControlState>;
  captured: string | undefined;
  // The manifest of the release that is running; absent, the one shipped beside this code (protocol.ts currentRelease).
  release?: ReleaseManifest;
};

// Blocks while the factory is paused: by the signed record, by a retired key or a broken control issue, or by the
// captured value. A control that cannot be read is a block too.
export async function checkControl(d: Pick<ControlDeps, 'gh' | 'key' | 'readControl' | 'captured'>): Promise<void> {
  let control: ControlState;
  try {
    control = await d.readControl(d.gh, d.key);
  } catch (err) {
    throw new ControlBlocked('control-unreadable', `the control record could not be read, so the factory is treated as paused: ${errorText(err).split('\n')[0]}`);
  }
  if (isPausedNow(control, d.captured)) throw new ControlBlocked('paused', 'the factory is paused');
}

// Every factory workflow a caller pins, in the order the file names them: `uses: <owner>/<repo>/.github/workflows/<file>@<ref>`.
// A comment is not a pin. It is the CLI's reader (caller-pins.ts), so a reference this cannot read (quoted, templated, flow style, a
// value on another line, a tag or a branch) throws a CallerSyntaxError instead of being left out of the count: a caller with one plain
// pin at the running commit and one of those must not read as a single healthy pin.
export function parsePins(text: string): string[] {
  return readCallerPins(text).map((p) => p.sha);
}

const SHA = /^[0-9a-f]{40}$/;
// The callers the installer writes on the default branch. All three are required: a legacy install without the control
// caller has no signed status and no way to resume safely, so nothing is written until `upgrade` installs it.
const REQUIRED_CALLERS = ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml'] as const;
// The setup verification caller is onboarding, not safety: an established install without it keeps working (its absence is
// a doctor finding and a reason `upgrade` adds it), but one that is installed must pin the running commit like the others.
// Setup verification itself requires it (`requireSetup`): it is the workflow being run.
const SETUP_CALLER = 'factory-setup.yml';

// Blocks unless every installed caller pins exactly `factorySha`, the commit of the reusable workflow that is running.
// A mixed set (an upgrade merged while a job ran, or by hand) must not keep working until someone reconciles it.
export async function checkPins(gh: Gh, ref: string, factorySha: string, options: { requireSetup?: boolean } = {}): Promise<void> {
  if (!SHA.test(factorySha)) throw new ControlBlocked('pin-mismatch', `the running factory commit ${JSON.stringify(factorySha)} is not a full commit SHA, so the installed callers cannot be compared with it`);
  const wrong: string[] = [];
  for (const file of [...REQUIRED_CALLERS, SETUP_CALLER]) {
    const required = file !== SETUP_CALLER || options.requireSetup === true;
    let text: string | null;
    try {
      text = await readRepoFile(gh, `.github/workflows/${file}`, ref);
    } catch (err) {
      throw new ControlBlocked('pin-unreadable', `the installed caller ${file} could not be read: ${errorText(err).split('\n')[0]}`);
    }
    if (text === null) {
      if (!required) continue;
      const why = file === 'factory-control.yml' ? ': this install predates signed control; run `upgrade` to install it' : file === SETUP_CALLER ? ': this install predates setup verification; run `upgrade` to install it' : '';
      throw new ControlBlocked('pin-unreadable', `the installed caller ${file} is missing on ${ref}${why}`);
    }
    let pins: string[];
    try {
      pins = parsePins(text);
    } catch (err) {
      if (!(err instanceof CallerSyntaxError)) throw err;
      // A tag, a branch or a short SHA is a pin to something else; any other line it cannot read leaves the caller unvouched for.
      if (err.ref === null) throw new ControlBlocked('pin-unreadable', `${file} has a reference the factory cannot read, so its pin cannot be compared with this release: ${err.message}`);
      wrong.push(`${file} pins ${err.ref}`);
      continue;
    }
    if (pins.length === 0) throw new ControlBlocked('pin-unreadable', `${file} pins no factory workflow commit`);
    for (const pin of pins) if (pin !== factorySha) wrong.push(`${file} pins ${pin}`);
  }
  if (wrong.length > 0) throw new ControlBlocked('pin-mismatch', `this run is commit ${factorySha}, but ${[...new Set(wrong)].join(' and ')}: the callers and the running release are not reconciled, so no work is written until they are`);
}

// An issue as it is right now: the newest signed state, and the newest authorized /stop in the issue's thread and its
// PR's. Everything is read through the raw client.
export type Fresh = { state: FactoryState | null; stop: { at: string; actor: string } | null };

// One authority per run's deps. createAuthority remembers the permission level it looked up for each login, so building
// it once means each login is looked up once per run instead of once per guard. The effect: a role removed mid-run is
// seen by the next run, not by guards already running, which only decides whether a /stop counts.
const authorities = new WeakMap<ControlDeps, Authority>();
function authorityFor(d: ControlDeps): Authority {
  let a = authorities.get(d);
  if (!a) {
    a = createAuthority(d.roles, (login) => collaboratorRole(d.gh, login));
    authorities.set(d, a);
  }
  return a;
}

export async function readFresh(d: ControlDeps, issue: number, pr: number | null): Promise<Fresh> {
  try {
    const comments = await listComments(d.gh, issue);
    const state = stateFrom(comments, issue, d.key).found?.state ?? null;
    const prNumber = state?.pr ?? pr;
    const all = prNumber ? [...comments, ...(await listComments(d.gh, prNumber))] : comments;
    const stops = all.filter((c) => parseCommand(c.body) === 'stop');
    // A comment without an edit record is not trusted, so the editors of every candidate are read.
    const edits = stops.length > 0 ? await commentEditors(d.gh, stops.map((c) => c.nodeId)) : new Map();
    return { state, stop: await stopFrom(all, edits, authorityFor(d)) };
  } catch (err) {
    throw new ControlBlocked('state-unreadable', `the issue's signed state and commands could not be read: ${errorText(err).split('\n')[0]}`);
  }
}

// A /stop that came after the current stage began and that nothing has acted on: the issue is neither blocked nor done.
export function stopPending(f: Fresh): boolean {
  const st = f.state;
  return st !== null && f.stop !== null && st.stage !== 'blocked' && st.stage !== 'done' && notBefore(f.stop.at, st.since);
}

// The attempt a run belongs to must still be the issue's current one.
export function checkAttempt(f: Fresh, workflow: Parameters<typeof stale>[1], attempt: string): void {
  const why = stale(f.state, workflow, attempt);
  if (why) throw new ControlBlocked('stale-attempt', `this run may not act: ${why}`);
}
