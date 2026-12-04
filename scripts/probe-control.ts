// Live probe for the pause control: can the identity a factory workflow runs as read the FACTORY_PAUSED repository
// variable, freshly, with only the permissions the fixture grants? It reads the variable several times, a few seconds
// apart, so an operator can change it between reads, and it records only status codes and booleans. It never prints the
// variable's value or the token. See docs/validation/control-reader.md.
// Usage (in a workflow): node --no-warnings scripts/probe-control.ts
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, optional PROBE_READS (default 4), PROBE_INTERVAL_SECONDS (default 20),
//      CONTEXT_PAUSED (the value of vars.FACTORY_PAUSED when the job started), GITHUB_OUTPUT, GITHUB_STEP_SUMMARY.

import { appendFileSync } from 'node:fs';
import { isEntryPoint } from '../cli/entry.ts';
import { isPaused } from '../router/config.ts';
import { readPauseValue } from '../router/control.ts';
import { client, type Gh, GitHubError } from '../router/github.ts';

export type Read = { read: number; status: number | 'error'; paused: boolean | null };
export type Observation = { reads: Read[]; contextPaused: boolean };
export type ProbeOptions = { reads: number; intervalMs: number; contextValue: string; wait: (ms: number) => Promise<void>; onRead?: (r: Read) => void };

// One read: 200 and whether it is paused, 404 (not set: not paused), or the status that refused it, or 'error' for a
// failure with no status. A refused read has no paused answer.
async function once(gh: Gh, read: number): Promise<Read> {
  try {
    const value = await readPauseValue(gh);
    return value === null ? { read, status: 404, paused: false } : { read, status: 200, paused: isPaused(value) };
  } catch (err) {
    return { read, status: err instanceof GitHubError ? err.status : 'error', paused: null };
  }
}

export async function probe(gh: Gh, o: ProbeOptions): Promise<Observation> {
  const reads: Read[] = [];
  for (let i = 1; i <= o.reads; i++) {
    if (i > 1) await o.wait(o.intervalMs);
    const r = await once(gh, i);
    reads.push(r);
    o.onRead?.(r);
  }
  // What the caller workflow captured when the job started, for comparison with the fresh reads.
  return { reads, contextPaused: isPaused(o.contextValue === '' ? undefined : o.contextValue) };
}

if (isEntryPoint(import.meta.url)) {
  const need = (n: string): string => {
    const v = process.env[n];
    if (!v) throw new Error(`${n} is not set`);
    return v;
  };
  const count = (n: string, fallback: number): number => {
    const v = Number(process.env[n] ?? fallback);
    if (!Number.isInteger(v) || v < 1 || v > 60) throw new Error(`${n} must be a whole number from 1 to 60`);
    return v;
  };
  const gh = client(need('GITHUB_TOKEN'), need('GITHUB_REPOSITORY'));
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const out = await probe(gh, { reads: count('PROBE_READS', 4), intervalMs: count('PROBE_INTERVAL_SECONDS', 20) * 1000, contextValue: process.env.CONTEXT_PAUSED ?? '', wait, onRead: (r) => console.log(`read${r.read}: status ${r.status}, paused ${r.paused}`) });
  const lines = [`context_paused=${out.contextPaused}`, ...out.reads.flatMap((r) => [`read${r.read}_status=${r.status}`, `read${r.read}_paused=${r.paused}`])];
  console.log(`context_paused: ${out.contextPaused}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = out.reads.map((r) => `| ${r.read} | ${r.status} | ${r.paused} |`).join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| read | status | paused |\n| --- | --- | --- |\n${rows}\n\nPaused as the caller captured it at job start: ${out.contextPaused}\n`);
  }
  // A read the identity cannot make is the gate failing, so the run fails and the operator sees it.
  if (out.reads.some((r) => r.paused === null)) process.exitCode = 1;
}
