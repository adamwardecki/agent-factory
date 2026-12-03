// The signed control record: where pause and resume live, because a workflow's own token cannot read the
// FACTORY_PAUSED variable (docs/validation/control-reader.md). A record is a comment by the factory's identity on one
// control issue, signed like every other factory comment and chained to the record before it. Only the control
// workflow writes them; every guard reads them fresh. docs/superpowers/specs/2026-12-02-signed-control-record-design.md
// is the design; this file is its format and its reader.

import { createHash } from 'node:crypto';
import { ROUTER_LOGIN } from './config.ts';
import type { Gh } from './github.ts';
import { dig, num, rows, str } from './json.ts';
import { canonical, check, sign } from './sign.ts';
import { isRecord } from './util.ts';

// The repository variable naming the control issue. Set once by the CLI after init and static from then on, so the
// value a job captured when it started is as good as a fresh read. The issue is never found by label or title: a
// triager removing a label would otherwise unpause the factory.
export const CONTROL_ISSUE_VARIABLE = 'FACTORY_CONTROL_ISSUE';
export const CONTROL_MARKER = '<!-- factory:control -->';

export type ControlRecord = { version: 1; rev: number; prev: string | null; paused: boolean; actor: string; at: string };

// What a reader needs besides the record: the hash a new record must name as its prev, and which comment it is.
export type ControlEntry = { rev: number; paused: boolean; commentId: number | null; hash: string };

// record is the effective record: null when there is none that counts. The flags say why, and isPausedNow turns them
// into a decision:
//   uninitialised  FACTORY_CONTROL_ISSUE is unset: the factory has no control record and is not paused by one.
//   broken         the variable is set but the issue is missing, is not the factory's, or holds no valid record.
//   retired        the newest record was signed with a key that has since been replaced.
export type ControlState = {
  record: ControlRecord | null;
  retired: boolean;
  uninitialised?: boolean;
  broken?: string;
  issue?: number;
  // The effective record's hash and comment id, and every chain-valid record in the order written: the control
  // workflow's run summary prints them so a rollback by deleting a comment is visible.
  hash?: string | null;
  commentId?: number | null;
  records?: ControlEntry[];
};

// A comment as the control reader sees it: oldest first, the author in the REST form ("github-actions[bot]").
export type ControlComment = { id: number | null; author: string; body: string };

// Underscore: Enterprise Managed User logins carry one (octocat_corp).
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const HASH = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FENCE = '```';

// The text that is signed: marker, a line for people, and the one JSON object in a fixed key order. Parsing accepts
// only what this function would have written, so nothing rides along in a record.
export function renderControlBody(r: ControlRecord): string {
  const json = JSON.stringify({ version: r.version, rev: r.rev, prev: r.prev, paused: r.paused, actor: r.actor, at: r.at });
  const human = `Factory ${r.paused ? 'paused' : 'resumed'} (control record ${r.rev}), requested by ${r.actor}. Written by the factory control workflow; do not edit or delete.`;
  return `${CONTROL_MARKER}\n${human}\n${FENCE}json\n${json}\n${FENCE}`;
}

export const renderControlRecord = (key: string, issue: number, r: ControlRecord): string => sign(key, issue, 'control', renderControlBody(r));

// The SHA-256 of a record's canonical body: the body without its signature line, line endings and trailing space
// normalised. The writer names it as the next record's prev; the reader recomputes it from the stored comment.
export const recordHash = (body: string): string => createHash('sha256').update(canonical(body)).digest('hex');

// The record in a body, or null unless the body is exactly what renderControlBody writes for it.
export function parseControlBody(body: string): ControlRecord | null {
  const text = canonical(body);
  if (!text.startsWith(CONTROL_MARKER)) return null;
  const m = /\n```json\n([^\n]*)\n```$/.exec(text);
  if (!m?.[1]) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { version, rev, prev, paused, actor, at } = raw;
  if (version !== 1 || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) return null;
  if (prev !== null && !(typeof prev === 'string' && HASH.test(prev))) return null;
  if (typeof paused !== 'boolean' || typeof actor !== 'string' || !LOGIN.test(actor) || typeof at !== 'string' || !ISO.test(at)) return null;
  const record: ControlRecord = { version: 1, rev, prev, paused, actor, at };
  return renderControlBody(record) === text ? record : null;
}

// The effective state of an issue's comments, oldest first. Only comments by the factory's identity count, whatever
// they say. A record is chain-valid when it is rev 1 with no prev, or names the hash of an older chain-valid record
// with the previous rev: a replayed old body fails there unless the record it names is still behind it, and even then
// cannot outrank the highest rev. The effective record is the chain-valid one with the highest rev; two with the same
// rev (a retried write) resolve to paused. A retired-key record newer than every ok one means the key was rotated. A signed
// record that does not link is a cut chain (its predecessor was deleted or altered), and makes the whole control broken.
export function analyseControl(comments: readonly ControlComment[], issue: number, key: string): ControlState {
  const byRev = new Map<number, Map<string, ControlEntry>>();
  const records: ControlEntry[] = [];
  const parsed = new Map<string, ControlRecord>();
  let lastOk = -1;
  let lastRetired = -1;
  let unlinked: number | null = null;
  comments.forEach((c, i) => {
    if (c.author !== ROUTER_LOGIN || !c.body.trimStart().startsWith(CONTROL_MARKER)) return;
    const r = parseControlBody(c.body);
    if (!r) return;
    const sig = check(key, issue, 'control', c.body);
    if (sig === 'retired-key') {
      lastRetired = i;
      return;
    }
    if (sig !== 'ok') return;
    const hash = recordHash(c.body);
    // A replay of a body already seen is the same record: the first comment stands, so a run summary lists it once.
    if (parsed.has(hash)) return;
    const linked = r.rev === 1 ? r.prev === null : r.prev !== null && byRev.get(r.rev - 1)?.has(r.prev) === true;
    // The writer only ever names a record that exists, so a signed record whose predecessor is not there had it deleted or
    // altered: the chain was cut, and what is left could be a rollback. Fail closed.
    if (!linked) {
      unlinked ??= r.rev;
      return;
    }
    const entry: ControlEntry = { rev: r.rev, paused: r.paused, commentId: c.id, hash };
    if (!byRev.has(r.rev)) byRev.set(r.rev, new Map());
    byRev.get(r.rev)?.set(hash, entry);
    parsed.set(hash, r);
    records.push(entry);
    lastOk = i;
  });
  if (unlinked !== null) return { record: null, retired: false, issue, records, broken: `the signed control record ${unlinked} on issue #${issue} does not follow the record before it, which was deleted or altered; the chain cannot be trusted` };
  const top = Math.max(0, ...byRev.keys());
  const tied = [...(byRev.get(top)?.values() ?? [])];
  const chosen = tied.find((e) => e.paused) ?? tied.at(-1);
  const retired = lastRetired > lastOk;
  const record = chosen ? (parsed.get(chosen.hash) ?? null) : null;
  if (!record && !retired) return { record: null, retired: false, broken: 'the control issue holds no valid control record' };
  return { record, retired, issue, hash: chosen?.hash ?? null, commentId: chosen?.commentId ?? null, records };
}

// Comment pages the reader will fetch before giving up. Anyone who can comment on an unlocked control issue can push
// the chain past it; that stops the factory (fail closed), it does not unpause it.
export const CONTROL_MAX_PAGES = 10;

const QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number
      author { login __typename }
      comments(last: 100, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { databaseId author { login __typename } body }
      }
      deletions: timelineItems(itemTypes: [COMMENT_DELETED_EVENT], first: 100) {
        totalCount
        nodes { ... on CommentDeletedEvent { deletedCommentAuthor { login __typename } } }
      }
    }
  }
}`;

// GraphQL names a bot without the "[bot]" REST adds, and a deleted account as null.
function actorLogin(a: unknown): string {
  const login = str(dig(a, 'login'));
  return login !== '' && dig(a, '__typename') === 'Bot' && !login.endsWith('[bot]') ? `${login}[bot]` : login;
}

const malformed = (what: string): never => {
  throw new Error(`the control issue's comments came back malformed: ${what}`);
};

// The comment pages, newest page first, each page oldest to newest; the issue's author comes with the first one, and so does
// `deletedFactoryComments`: how many comments by the factory's identity were deleted from the issue (GitHub keeps a
// comment_deleted event, with the deleted comment's author, in the timeline). A deletion whose author GitHub no longer names
// counts, and so does every one past the first hundred: the reader cannot tell them apart from a deleted record.
// null when the issue does not exist (GraphQL answers NOT_FOUND for it, also for a pull request's number). Any other
// failure throws: a control that cannot be read is never "not paused".
export async function fetchThread(gh: Gh, issue: number): Promise<{ author: string; comments: ControlComment[]; deletedFactoryComments: number } | null> {
  const [owner = '', name = ''] = gh.repo.split('/');
  const pages: ControlComment[][] = [];
  let author = '';
  let deletedFactoryComments = 0;
  let before: string | null = null;
  for (let fetched = 0; ; fetched++) {
    if (fetched >= CONTROL_MAX_PAGES) throw new Error(`the control issue has more than ${CONTROL_MAX_PAGES} pages of comments; its chain cannot be read`);
    const res = await gh.call('POST', '/graphql', { query: QUERY, variables: { owner, name, number: issue, before } });
    const errors = dig(res, 'errors');
    const found = dig(res, 'data', 'repository', 'issue');
    if (errors !== undefined) {
      const gone = Array.isArray(errors) && errors.length > 0 && errors.every((e) => dig(e, 'type') === 'NOT_FOUND') && found === null;
      if (gone) return null;
      throw new Error(`the control issue could not be read: ${JSON.stringify(errors).slice(0, 300)}`);
    }
    if (found === null) return null;
    const nodes = dig(found, 'comments', 'nodes');
    const info = dig(found, 'comments', 'pageInfo');
    if (!isRecord(found) || !Array.isArray(nodes) || !isRecord(info) || typeof info.hasPreviousPage !== 'boolean') return malformed('no comments page');
    if (fetched === 0) {
      author = actorLogin(dig(found, 'author'));
      const deletions = dig(found, 'deletions', 'nodes');
      const total = dig(found, 'deletions', 'totalCount');
      if (!Array.isArray(deletions) || typeof total !== 'number') return malformed('no deletion events');
      const named = rows(deletions).map((d) => actorLogin(dig(d, 'deletedCommentAuthor')));
      deletedFactoryComments = named.filter((login) => login === '' || login === ROUTER_LOGIN).length + Math.max(0, total - named.length);
    }
    pages.unshift(rows(nodes).map((n): ControlComment => ({ id: num(dig(n, 'databaseId')), author: actorLogin(dig(n, 'author')), body: str(dig(n, 'body')) })));
    if (!info.hasPreviousPage) return { author, comments: pages.flat(), deletedFactoryComments };
    const cursor = info.startCursor;
    if (typeof cursor !== 'string' || cursor === '') return malformed('more pages, but no cursor');
    if (cursor === before) return malformed('the cursor did not advance');
    before = cursor;
  }
}

// FACTORY_CONTROL_ISSUE: a positive whole number and nothing else. Anything else that is set is a broken control, not
// an absent one.
const ISSUE_NUMBER = /^[1-9]\d{0,8}$/;

// The control state right now, read from GitHub. variable is the value of FACTORY_CONTROL_ISSUE (a caller passes
// its vars.* snapshot; the variable is static after init). Structural problems come back as a state with `broken`
// set, which isPausedNow treats as paused; an API, GraphQL, paging or malformed-response failure throws, and a
// guard that cannot read the control must stop.
export async function readControl(gh: Gh, key: string, variable: string | undefined): Promise<ControlState> {
  if (variable === undefined || variable === '') return { record: null, retired: false, uninitialised: true };
  if (!ISSUE_NUMBER.test(variable)) return { record: null, retired: false, broken: `${CONTROL_ISSUE_VARIABLE} is not an issue number` };
  const issue = Number(variable);
  // A failure here (a 403 or 5xx GitHubError, GraphQL errors, a malformed page) is a failure to read, not a verdict on
  // the issue, so it propagates.
  const thread = await fetchThread(gh, issue);
  if (thread === null) return { record: null, retired: false, broken: `the control issue #${issue} was not found` };
  if (thread.author !== ROUTER_LOGIN) return { record: null, retired: false, broken: `the control issue #${issue} was not created by the factory` };
  const state = analyseControl(thread.comments, issue, key);
  // Deleting the newest record leaves a chain that still links, one record shorter: a rollback (to unpaused, say) that the chain
  // alone cannot show. The control workflow never deletes a comment, so any deleted factory comment breaks the control: it is
  // paused until a person opens a new control issue (docs/runbook.md).
  if (thread.deletedFactoryComments > 0) return { ...state, record: null, retired: false, hash: null, commentId: null, broken: `${thread.deletedFactoryComments} comment(s) by the factory were deleted from the control issue #${issue}, which could have rolled its record back` };
  return state;
}
