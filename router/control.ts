// The factory's live control: whether the repository is paused, read fresh from GitHub rather than from the value a
// caller workflow captured when the run started. A guard that needs the answer immediately before a write asks here.

import { isPaused } from './config.ts';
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
