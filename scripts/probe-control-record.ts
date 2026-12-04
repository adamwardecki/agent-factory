// Live probe for the signed control record: what a running factory job sees when it reads the control issue. It reads
// the record several times, a few seconds apart, so an operator can write a record between reads, and it logs only the
// revision, comment id, flags, GraphQL requests used and rate-limit use: never the signing key, the token or a body.
// See docs/validation/control-record.md (live gates 3 to 5).
// Usage (in a workflow): node --no-warnings scripts/probe-control-record.ts
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, FACTORY_SIGNING_KEY, FACTORY_CONTROL_ISSUE (vars.FACTORY_CONTROL_ISSUE),
//      optional PROBE_READS (default 4), PROBE_INTERVAL_SECONDS (default 20), GITHUB_STEP_SUMMARY.

import { appendFileSync } from 'node:fs';
import { isEntryPoint } from '../cli/entry.ts';
import { isPausedNow } from '../router/control.ts';
import { readControl } from '../router/control-record.ts';
import { client, type Gh, GitHubError } from '../router/github.ts';
import { dig, num } from '../router/json.ts';

export type Read = { read: number; pausedNow: boolean | null; rev: number | null; comment: number | null; flags: string; requests: number; error: string | null };
export type ProbeOptions = { reads: number; intervalMs: number; captured: string | undefined; wait: (ms: number) => Promise<void>; onRead?: (r: Read) => void };

// The GraphQL points the token has used, from GET /rate_limit, which does not itself count against the limit.
async function graphqlUsed(gh: Gh): Promise<number | null> {
  try {
    return num(dig(await gh.call('GET', '/rate_limit'), 'resources', 'graphql', 'used'));
  } catch {
    return null;
  }
}

export async function probe(gh: Gh, key: string, variable: string | undefined, o: ProbeOptions): Promise<{ reads: Read[]; graphqlUsed: number | null }> {
  const reads: Read[] = [];
  const before = await graphqlUsed(gh);
  for (let i = 1; i <= o.reads; i++) {
    if (i > 1) await o.wait(o.intervalMs);
    let requests = 0;
    const counting: Gh = {
      repo: gh.repo,
      call: (m, p, b) => {
        if (p === '/graphql') requests++;
        return gh.call(m, p, b);
      },
    };
    let r: Read;
    try {
      const s = await readControl(counting, key, variable);
      const flags = [s.uninitialised && 'uninitialised', s.retired && 'retired', s.broken !== undefined && `broken(${s.broken})`].filter(Boolean).join(',') || 'none';
      r = { read: i, pausedNow: isPausedNow(s, o.captured), rev: s.record?.rev ?? null, comment: s.commentId ?? null, flags, requests, error: null };
    } catch (err) {
      r = { read: i, pausedNow: null, rev: null, comment: null, flags: 'unreadable', requests, error: err instanceof GitHubError ? `status ${err.status}` : 'error' };
    }
    reads.push(r);
    o.onRead?.(r);
  }
  const after = await graphqlUsed(gh);
  return { reads, graphqlUsed: before !== null && after !== null ? after - before : null };
}

export const describeRead = (r: Read): string => `read${r.read}: paused_now ${r.pausedNow}, rev ${r.rev ?? 'none'}, comment ${r.comment ?? 'none'}, flags ${r.flags}, graphql_requests ${r.requests}${r.error ? `, ${r.error}` : ''}`;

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
  const out = await probe(gh, need('FACTORY_SIGNING_KEY'), process.env.FACTORY_CONTROL_ISSUE, {
    reads: count('PROBE_READS', 4),
    intervalMs: count('PROBE_INTERVAL_SECONDS', 20) * 1000,
    captured: process.env.CONTEXT_PAUSED || undefined,
    wait,
    onRead: (r) => console.log(describeRead(r)),
  });
  console.log(`graphql_used_delta: ${out.graphqlUsed ?? 'unknown'}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out.reads.map((r) => `- ${describeRead(r)}`).join('\n')}\n- graphql_used_delta: ${out.graphqlUsed ?? 'unknown'}\n`);
  // A read the job cannot make is the gate failing, so the run fails and the operator sees it.
  if (out.reads.some((r) => r.error !== null)) process.exitCode = 1;
}
