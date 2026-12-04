// The Actions event policy the router needs on a public repository. GitHub blocks `pull_request_target` there by default (a
// default event policy, for public repositories without one of their own), and the router's run for a merged factory PR then
// ends `startup_failure`: the issue finishes only at the next sweep. A repository policy scoped to the router caller fixes it.
// Event rules are an allowlist, so the policy lists every event the router caller is triggered by, not only the blocked one.
//
// Seen on agent-factory itself on 2026-12-04 (docs/design.md, "Adoption: agent-factory itself"). The API is
// /repos/{owner}/{repo}/actions/policies; where it cannot be read or written, the steps are printed for a person instead.

import { ROUTER_WORKFLOW_FILE } from '../router/config.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { globToRegExp } from '../router/globs.ts';
import { dig, rows, str } from '../router/json.ts';
import { isRecord } from '../router/util.ts';

export const POLICY_NAME = 'factory-router events';
export const ROUTER_PATH = `.github/workflows/${ROUTER_WORKFLOW_FILE}`;
// The router caller's triggers (templates/factory-router.yml; tests/event-policy.test.ts holds the two together).
export const ROUTER_EVENTS = ['issues', 'issue_comment', 'pull_request_review', 'pull_request_target', 'schedule', 'workflow_dispatch'] as const;

export type EventPolicy =
  | { state: 'not-needed' } // not a public repository: the default block does not apply
  | { state: 'allowed'; name: string }
  | { state: 'missing'; blocking: string[] } // the default block applies, or the named policies leave a router event out
  | { state: 'unreadable'; why: string };

export const policyBody = () => ({
  name: POLICY_NAME,
  enforcement: 'active',
  conditions: { workflow_path: { include: [ROUTER_PATH], exclude: [] } },
  rules: [{ type: 'restrict_action_events', parameters: { allowed_events: [...ROUTER_EVENTS] } }],
});

// Whether a policy's workflow_path condition reaches the router caller. No condition targets every workflow.
function targetsRouter(policy: unknown): boolean {
  const path = dig(policy, 'conditions', 'workflow_path');
  if (!isRecord(path)) return true;
  const list = (k: string) => (Array.isArray(path[k]) ? (path[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  const hit = (globs: string[]) => globs.some((g) => globToRegExp(g).test(ROUTER_PATH));
  return hit(list('include')) && !hit(list('exclude'));
}

const allowedEvents = (policy: unknown): string[] | null => {
  const rule = rows(dig(policy, 'rules')).find((r) => dig(r, 'type') === 'restrict_action_events');
  if (rule === undefined) return null;
  return rows(dig(rule, 'parameters', 'allowed_events')).filter((e): e is string => typeof e === 'string');
};

export async function readEventPolicy(gh: Gh): Promise<EventPolicy> {
  try {
    if (str(dig(await gh.call('GET', `/repos/${gh.repo}`), 'visibility')) !== 'public') return { state: 'not-needed' };
    // The listing leaves conditions and rules out, so each active policy is read on its own (organisation policies are listed
    // too, by has_parents, and read where their own link points).
    const listed = rows(dig(await gh.call('GET', `/repos/${gh.repo}/actions/policies?per_page=100`), 'policies')).filter((p) => dig(p, 'enforcement') === 'active');
    const full: unknown[] = [];
    for (const p of listed) {
      const self = str(dig(p, '_links', 'self', 'href')).replace(/^https:\/\/api\.github\.com/, '');
      full.push(await gh.call('GET', self || `/repos/${gh.repo}/actions/policies/${String(dig(p, 'id'))}`));
    }
    // Active policies that restrict the router caller's events.
    const applicable = full.filter((p) => targetsRouter(p) && allowedEvents(p) !== null);
    if (applicable.length === 0) return { state: 'missing', blocking: [] };
    const short = applicable.filter((p) => ROUTER_EVENTS.some((e) => !(allowedEvents(p) ?? []).includes(e)));
    if (short.length > 0) return { state: 'missing', blocking: short.map((p) => str(dig(p, 'name')) || `policy ${String(dig(p, 'id'))}`) };
    return { state: 'allowed', name: str(dig(applicable[0], 'name')) };
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    return { state: 'unreadable', why: err.message.split('\n')[0] ?? String(err.status) };
  }
}

export async function createEventPolicy(gh: Gh): Promise<void> {
  await gh.call('POST', `/repos/${gh.repo}/actions/policies`, policyBody());
}

// The steps for a person, for when the CLI could not read or create the policy.
export function manualPolicySteps(repo: string): string[] {
  return [
    `In the browser: https://github.com/${repo}/settings/actions (Settings > Actions > Policies), add a policy:`,
    `  name "${POLICY_NAME}", enforcement Active, targeting the workflow ${ROUTER_PATH},`,
    `  with an event rule that allows: ${ROUTER_EVENTS.join(', ')} (it is an allowlist: leave none out).`,
    `Or with GitHub CLI: gh api -X POST repos/${repo}/actions/policies --input policy.json, where policy.json is ${JSON.stringify(policyBody())}`,
  ];
}

export function policyProblem(p: EventPolicy): string | null {
  const why = 'GitHub blocks pull_request_target on public repositories by default, so the router learns of a merged factory PR only at the next sweep';
  if (p.state === 'missing') return p.blocking.length === 0 ? `${why}: no Actions event policy allows it for ${ROUTER_PATH}` : `${why}: the event policies ${p.blocking.join(', ')} apply to ${ROUTER_PATH} and leave some of its events out (${ROUTER_EVENTS.join(', ')})`;
  return null;
}
