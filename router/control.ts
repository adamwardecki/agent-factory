// The factory's live control. The pause truth is the signed control record (control-record.ts), read fresh from the
// control issue; the FACTORY_PAUSED variable a caller captured when the run started only ever adds protection.
// readPause and readPauseValue read the variable itself through the API: a workflow's own token is refused
// (docs/validation/control-reader.md), so they stay for the CLI's administrator credential and the probe, not for guards.

import { isPaused } from './config.ts';
import type { ControlState } from './control-record.ts';
import { type Gh, GitHubError } from './github.ts';
import { dig } from './json.ts';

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
