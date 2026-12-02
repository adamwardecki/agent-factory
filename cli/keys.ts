// `rotate-key`, and the `pause` and `resume` commands (their logic is in control.ts).

import { randomBytes } from 'node:crypto';
import { pauseFactory, resumeFactory } from './control.ts';
import type { Host } from './host.ts';
import { issuesInFlight, SIGNING_SECRET } from './repo.ts';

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
