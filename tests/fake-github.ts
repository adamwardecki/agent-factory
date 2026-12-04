// An in-memory GitHub for the CLI tests: the endpoints the CLI calls, with the status codes the real API returns.
// Every call other than a GET is recorded in `writes`, so a test can assert that a second run changed nothing.

import { createHash } from 'node:crypto';
import type { Host } from '../cli/host.ts';
import { GitHubError } from '../router/github.ts';

// at: created_at as the REST listing shows it. editedBy: who last edited it, as GraphQL's `editor` shows it (REST login style).
export type FakeComment = { author: string; body: string; at?: string; editedBy?: string };

export type FakeRepo = {
  admin: boolean;
  orgOwned: boolean;
  orgAllowsPrs: boolean | 'unreadable';
  // The organisation forbids changing the repo's PR setting: GitHub answers the repo-level PUT with 409.
  orgLocksPrSetting: boolean;
  actionsEnabled: boolean;
  allowedActions: 'all' | 'local_only' | 'selected';
  selected: { github_owned_allowed: boolean; patterns_allowed: string[] };
  workflow: { default_workflow_permissions: string; can_approve_pull_request_reviews: boolean };
  // null: the rules API answers 403, as on the Free plan for a private repo.
  branchRules: Record<string, { type: string; parameters?: unknown }[]> | null;
  protection: Record<string, unknown> | null;
  branches: Map<string, Map<string, string>>; // branch -> path -> content
  labels: Set<string>;
  secrets: Map<string, string>;
  // secret name -> the updated_at GitHub lists for it; a secret not here is listed without one.
  secretUpdated?: Map<string, string>;
  variables: Map<string, string>;
  // comments: bodies from the bot, for the REST listing. thread: comments with an author, for the control-record tests
  // (REST login style: a bot is "github-actions[bot]"); author is the issue's own author, the bot by default.
  // deleted: the authors of comments deleted from the issue, as its comment_deleted timeline events name them ('' for a ghost).
  issues: { number: number; labels: string[]; comments?: string[]; author?: string; title?: string; thread?: FakeComment[]; deleted?: string[] }[];
  // login -> GitHub role, for GET /collaborators/{login}/permission; a login not listed answers 404.
  collaborators?: Map<string, string>;
  pulls: { number: number; head: string; base: string; title: string; body: string; state: 'open' | 'closed' }[];
  // Refs outside refs/heads (full name -> the object they point at), such as the install lock, and the commits created
  // through the API (sha -> message), which are what such a ref can point at.
  refs: Map<string, string>;
  // Refs that exist but whose GET answers 404, as when GitHub accepts a create and the read-back does not see it.
  unreadableRefs: Set<string>;
  madeCommits: Map<string, string>;
  scopes: string[] | null;
  // GET /repos answers visibility: public repositories need the router's event policy (cli/event-policy.ts).
  visibility?: 'public' | 'private';
  // Actions policies (/actions/policies), as GET by id returns them; 'refused' answers 403 to every policies call.
  policies?: Record<string, unknown>[] | 'refused';
};

export function fakeRepo(extra: Partial<FakeRepo> = {}): FakeRepo {
  return {
    admin: true,
    orgOwned: false,
    orgAllowsPrs: true,
    orgLocksPrSetting: false,
    actionsEnabled: true,
    allowedActions: 'all',
    selected: { github_owned_allowed: true, patterns_allowed: [] },
    workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    branchRules: {},
    protection: null,
    branches: new Map([['main', new Map([['README.md', '# app\n']])]]),
    labels: new Set(['bug']),
    secrets: new Map(),
    variables: new Map(),
    issues: [],
    pulls: [],
    refs: new Map(),
    unreadableRefs: new Set(),
    madeCommits: new Map(),
    scopes: ['repo', 'workflow', 'read:org'],
    ...extra,
  };
}

// A factory repo: commits, and files at each commit. tags: tag (or branch) name -> the commit it points at now; a test moves
// one by setting it again.
export type FakeFactory = { commits: Map<string, Map<string, string>>; tags?: Map<string, string> };

export type Fake = { host: Host; repo: FakeRepo; factory: FakeFactory; writes: string[]; secretValues: Map<string, string> };

const fail = (status: number, what: string) => {
  throw new GitHubError(`GitHub ${what} failed with ${status}`, status);
};
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const sha = (s: string) => createHash('sha1').update(s).digest('hex');

export function fake(repo: FakeRepo = fakeRepo(), factory: FakeFactory = { commits: new Map() }, name = 'o/app', factoryName = 'o/agent-factory'): Fake {
  const writes: string[] = [];
  const secretValues = new Map<string, string>();
  let nextPr = 100;
  const posted = new Map<number, number>(); // comment id -> the issue it was last created on
  const R = `/repos/${name}`;

  // A branch's head is `head-of-<branch>` until its files change, then `head-of-<branch>@<digest>`: a head that moves when
  // the content does, as a commit id does. Every head handed out keeps the files it had, so a sha resolves to them later.
  const born = new Map<string, string>();
  const snapshots = new Map<string, Map<string, string>>();
  const digestOf = (files: Map<string, string>) => sha(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : 1))));
  function headOf(branch: string): string {
    const files = repo.branches.get(branch) ?? new Map<string, string>();
    const digest = digestOf(files);
    if (!born.has(branch)) born.set(branch, digest);
    const head = born.get(branch) === digest ? `head-of-${branch}` : `head-of-${branch}@${digest.slice(0, 8)}`;
    snapshots.set(head, new Map(files));
    return head;
  }
  const filesAt = (ref: string) => repo.branches.get(ref) ?? snapshots.get(ref);

  // The control issue's comments as GraphQL returns them: `comments(last: 100, before: $before)` is the newest page
  // first, each page oldest to newest, with pageInfo { hasPreviousPage startCursor }. A bot is a Bot actor whose login
  // has no "[bot]" suffix. A cursor is the index of a page's first comment.
  function graphql(b: Record<string, unknown>): unknown {
    const vars = (b.variables ?? {}) as Record<string, unknown>;
    const query = String(b.query);
    // commentEditors: who last edited each comment. A node id is T<issue>_<i> (the thread), as the REST listing names them.
    if (query.includes('nodes(ids: $ids)')) {
      const ids = (vars.ids ?? []) as string[];
      const thread = repo.issues.flatMap((i) => (i.thread ?? []).map((c, k) => ({ id: `T${i.number}_${k}`, c })));
      return {
        data: {
          nodes: ids.map((id) => {
            const hit = thread.find((t) => t.id === id);
            const editor = hit?.c.editedBy;
            return { __typename: 'IssueComment', id, editor: editor ? { login: editor.replace(/\[bot\]$/, ''), __typename: editor.endsWith('[bot]') ? 'Bot' : 'User' } : null, lastEditedAt: editor ? '2026-11-14T00:00:01Z' : null };
          }),
        },
      };
    }
    if (!query.includes('comments(last: 100, before: $before)')) throw new Error(`the fake GitHub has no GraphQL query ${query.slice(0, 40)}`);
    const issue = repo.issues.find((i) => i.number === vars.number && `${vars.owner}/${vars.name}` === name);
    if (!issue) return { data: { repository: { issue: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'issue'], message: `Could not resolve to an Issue with the number of ${String(vars.number)}.` }] };
    const actor = (login: string) => (login === '' ? null : login.endsWith('[bot]') ? { login: login.slice(0, -5), __typename: 'Bot' } : { login, __typename: 'User' });
    const all = [...(issue.comments ?? []).map((body) => ({ author: 'github-actions[bot]', body })), ...(issue.thread ?? [])];
    const end = typeof vars.before === 'string' ? Number(vars.before.replace(/^c/, '')) : all.length;
    const start = Math.max(0, end - 100);
    return {
      data: {
        repository: {
          issue: {
            number: issue.number,
            author: actor(issue.author ?? 'github-actions[bot]'),
            comments: {
              pageInfo: { hasPreviousPage: start > 0, startCursor: `c${start}` },
              nodes: all.slice(start, end).map((c, i) => ({ databaseId: start + i + 1, author: actor(c.author), body: c.body })),
            },
            deletions: { totalCount: (issue.deleted ?? []).length, nodes: (issue.deleted ?? []).slice(0, 100).map((login) => ({ deletedCommentAuthor: actor(login) })) },
          },
        },
      },
    };
  }

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const what = `${method} ${path}`;
    const [route = '', query = ''] = path.split('?');
    const q = new URLSearchParams(query);
    const b = (body ?? {}) as Record<string, unknown>;
    // A GraphQL query is a read; only a mutation is a write.
    if (method !== 'GET' && !(route === '/graphql' && !String(b.query).includes('mutation'))) writes.push(what);
    if (route === '/graphql') return graphql(b);
    if (route === R) return { permissions: { admin: repo.admin }, owner: { type: repo.orgOwned ? 'Organization' : 'User' }, default_branch: 'main', visibility: repo.visibility ?? 'private' };
    if (route.startsWith(`${R}/actions/policies`)) {
      if (repo.policies === 'refused') return fail(403, what);
      repo.policies ??= [];
      const policies = repo.policies;
      if (route === `${R}/actions/policies` && method === 'POST') {
        const made = { ...b, id: 1000 + policies.length, source_type: 'Repository' };
        policies.push(made);
        return made;
      }
      if (route === `${R}/actions/policies`) return { total_count: policies.length, policies: policies.map((x) => ({ id: x.id, name: x.name, enforcement: x.enforcement, _links: { self: { href: `https://api.github.com${R}/actions/policies/${String(x.id)}` } } })) };
      const one = policies.find((x) => route === `${R}/actions/policies/${String(x.id)}`);
      return one ?? fail(404, what);
    }
    // Actions settings, secrets and variables need Administration access; GitHub answers 403 without it.
    if (!repo.admin && route.startsWith(`${R}/actions/`)) return fail(403, what);
    if (route === `${R}/actions/permissions`) return { enabled: repo.actionsEnabled, allowed_actions: repo.allowedActions };
    if (route === `${R}/actions/permissions/selected-actions`) return repo.selected;
    if (route === `${R}/actions/permissions/workflow`) {
      if (method === 'PUT') {
        if (repo.orgLocksPrSetting) return fail(409, what);
        repo.workflow = { default_workflow_permissions: String(b.default_workflow_permissions), can_approve_pull_request_reviews: b.can_approve_pull_request_reviews === true };
        return undefined;
      }
      return { ...repo.workflow };
    }
    if (route === `/orgs/${name.split('/')[0]}/actions/permissions/workflow`) {
      if (repo.orgAllowsPrs === 'unreadable') return fail(403, what);
      return { can_approve_pull_request_reviews: repo.orgAllowsPrs };
    }
    let m = new RegExp(`^${R}/rules/branches/(.+)$`).exec(route);
    if (m?.[1]) {
      if (repo.branchRules === null) return fail(403, what);
      return repo.branchRules[decodeURIComponent(m[1])] ?? [];
    }
    m = new RegExp(`^${R}/branches/(.+)/protection$`).exec(route);
    if (m) return repo.protection ?? fail(404, what);
    m = new RegExp(`^${R}/contents/(.+)$`).exec(route);
    if (m?.[1]) {
      const file = m[1];
      if (method === 'PUT') {
        const files = repo.branches.get(String(b.branch));
        if (!files) return fail(404, what);
        if (files.has(file) && b.sha !== sha(files.get(file) ?? '')) return fail(409, what);
        files.set(file, Buffer.from(String(b.content), 'base64').toString('utf8'));
        return {};
      }
      const content = filesAt(q.get('ref') ?? 'main')?.get(file);
      return content === undefined ? fail(404, what) : { content: b64(content), sha: sha(content) };
    }
    if (route === `${R}/labels`) {
      if (method === 'POST') {
        // GitHub compares label names without regard to case.
        if ([...repo.labels].some((l) => l.toLowerCase() === String(b.name).toLowerCase())) return fail(422, what);
        repo.labels.add(String(b.name));
        return {};
      }
      return Number(q.get('page') ?? '1') > 1 ? [] : [...repo.labels].map((l) => ({ name: l }));
    }
    if (route === `${R}/actions/secrets`) return { secrets: [...repo.secrets.keys()].map((n) => ({ name: n, ...(repo.secretUpdated?.has(n) ? { updated_at: repo.secretUpdated.get(n) } : {}) })) };
    // No setup verification has ever run, unless a test says otherwise (tests/setup-world.ts).
    if (route === `${R}/actions/workflows/factory-setup.yml/runs`) return { workflow_runs: [] };
    if (route === `${R}/actions/variables` && method === 'POST') {
      if (repo.variables.has(String(b.name))) return fail(409, what);
      repo.variables.set(String(b.name), String(b.value));
      return {};
    }
    m = new RegExp(`^${R}/actions/variables/([A-Z_]+)$`).exec(route);
    if (m?.[1]) {
      const v = m[1];
      if (!repo.variables.has(v)) return fail(404, what);
      if (method === 'PATCH') repo.variables.set(v, String(b.value));
      if (method === 'DELETE') repo.variables.delete(v);
      return method === 'GET' ? { name: v, value: repo.variables.get(v) } : undefined;
    }
    // PATCH /issues/comments/{id}: edits the comment last created with that id (ids are per thread here, so the newest wins).
    m = new RegExp(`^${R}/issues/comments/(\\d+)$`).exec(route);
    if (m?.[1] && method === 'PATCH') {
      const at = Number(m[1]) - 1;
      const where = posted.get(Number(m[1]));
      // A comment the test seeded was never posted: only a state comment is ever edited, so look for one at that place.
      const comment = repo.issues.find((i) => i.number === where)?.thread?.[at] ?? repo.issues.map((i) => i.thread?.[at]).find((c) => c?.body.startsWith('<!-- factory:state'));
      if (!comment) return fail(404, what);
      comment.body = String(b.body);
      return {};
    }
    m = new RegExp(`^${R}/issues/(\\d+)/comments$`).exec(route);
    if (m?.[1]) {
      const issue = repo.issues.find((i) => i.number === Number(m?.[1]));
      if (method === 'POST') {
        if (!issue) return fail(404, what);
        issue.thread = [...(issue.thread ?? []), { author: 'github-actions[bot]', body: String(b.body) }];
        posted.set((issue.comments?.length ?? 0) + issue.thread.length, issue.number);
        return { id: (issue.comments?.length ?? 0) + issue.thread.length };
      }
      if (Number(q.get('page') ?? '1') > 1) return [];
      const rest = (issue?.comments ?? []).map((body, i) => ({ id: i + 1, node_id: `C_${i}`, user: { login: 'github-actions[bot]' }, body, created_at: '2026-11-14T00:00:00Z' }));
      return [...rest, ...(issue?.thread ?? []).map((c, i) => ({ id: i + 1, node_id: `T${issue?.number}_${i}`, user: { login: c.author }, body: c.body, created_at: c.at ?? '2026-11-14T00:00:00Z' }))];
    }
    if (route === `${R}/issues` && method === 'POST') {
      const number = Math.max(0, ...repo.issues.map((i) => i.number)) + 1;
      repo.issues.push({ number, labels: [], author: 'github-actions[bot]', title: String(b.title ?? ''), thread: [] });
      return { number };
    }
    m = new RegExp(`^${R}/collaborators/([^/]+)/permission$`).exec(route);
    if (m?.[1]) {
      const role = repo.collaborators?.get(decodeURIComponent(m[1]));
      return role === undefined ? fail(404, what) : { role_name: role };
    }
    if (route === `${R}/issues`) {
      if (Number(q.get('page') ?? '1') > 1) return [];
      const show = (i: (typeof repo.issues)[number]) => ({ number: i.number, title: i.title ?? '', user: { login: i.author ?? 'alice' }, labels: i.labels.map((n) => ({ name: n })) });
      // Without a label filter: every issue (all fake issues are open), as a listing shows them.
      if (!q.has('labels')) return repo.issues.map(show);
      const label = q.get('labels') ?? '';
      return repo.issues.filter((i) => i.labels.includes(label)).map(show);
    }
    if (route === `${R}/pulls`) {
      if (method === 'POST') {
        // GitHub allows one open pull request per head and base.
        if (repo.pulls.some((p) => p.state === 'open' && p.head === String(b.head) && p.base === String(b.base))) return fail(422, what);
        const pr = { number: nextPr++, head: String(b.head), base: String(b.base), title: String(b.title), body: String(b.body), state: 'open' as const };
        repo.pulls.push(pr);
        return { number: pr.number };
      }
      // Without a head filter: every open pull request, as the listing shows them (number, head branch and its repository).
      if (!q.has('head')) return repo.pulls.filter((p) => p.state === 'open' && (Number(q.get('page') ?? '1') === 1)).map((p) => ({ number: p.number, head: { ref: p.head, repo: { full_name: name } } }));
      const [owner, head] = (q.get('head') ?? '').split(':');
      if (owner !== name.split('/')[0]) return [];
      return repo.pulls.filter((p) => p.state === 'open' && p.head === head).map((p) => ({ number: p.number }));
    }
    m = new RegExp(`^${R}/pulls/(\\d+)(/files)?$`).exec(route);
    if (m?.[1]) {
      const pr = repo.pulls.find((p) => p.number === Number(m?.[1]));
      if (!pr) return fail(404, what);
      if (!m[2]) return { number: pr.number, state: pr.state, head: { ref: pr.head, repo: { full_name: name } }, base: { ref: pr.base } };
      // The files the branch changes against its base.
      const branch = repo.branches.get(pr.head) ?? new Map<string, string>();
      const base = repo.branches.get(pr.base) ?? new Map<string, string>();
      if (Number(q.get('page') ?? '1') > 1) return [];
      return [...branch].filter(([path, content]) => base.get(path) !== content).map(([filename]) => ({ filename }));
    }
    // What a ref can be made to point at: a head handed out, a branch by name, or a commit made through the API.
    const at = (target: unknown) => snapshots.get(String(target)) ?? repo.branches.get(String(target).replace(/^head-of-/, ''));
    const known = (target: unknown) => at(target) !== undefined || repo.madeCommits.has(String(target));
    m = new RegExp(`^${R}/git/ref/heads/(.+)$`).exec(route);
    if (m?.[1]) return repo.branches.has(m[1]) ? { ref: `refs/heads/${m[1]}`, object: { type: 'commit', sha: headOf(m[1]) } } : fail(404, what);
    m = new RegExp(`^${R}/git/ref/(.+)$`).exec(route);
    if (m?.[1]) {
      const target = repo.unreadableRefs.has(`refs/${m[1]}`) ? undefined : repo.refs.get(`refs/${m[1]}`);
      return target === undefined ? fail(404, what) : { ref: `refs/${m[1]}`, object: { type: 'commit', sha: target } };
    }
    m = new RegExp(`^${R}/git/commits/(.+)$`).exec(route);
    if (m?.[1]) {
      const message = repo.madeCommits.get(m[1]);
      if (message !== undefined) return { sha: m[1], message, tree: { sha: 'tree-of-lock' } };
      return at(m[1]) ? { sha: m[1], message: '', tree: { sha: `tree-of-${m[1]}` } } : fail(404, what);
    }
    if (route === `${R}/git/commits` && method === 'POST') {
      const made = sha(`${String(b.message)}\n${String(b.tree)}\n${JSON.stringify(b.parents)}`);
      repo.madeCommits.set(made, String(b.message));
      return { sha: made };
    }
    if (route === `${R}/git/refs` && method === 'POST') {
      const full = String(b.ref);
      if (!full.startsWith('refs/') || full.split('/').length < 3) return fail(422, what);
      if (!full.startsWith('refs/heads/')) {
        if (repo.refs.has(full) || !known(b.sha)) return fail(422, what);
        repo.refs.set(full, String(b.sha));
        return {};
      }
      const branch = full.replace('refs/heads/', '');
      const from = at(b.sha);
      if (repo.branches.has(branch) || !from) return fail(422, what);
      repo.branches.set(branch, new Map(from));
      born.delete(branch);
      return {};
    }
    m = new RegExp(`^${R}/git/refs/(.+)$`).exec(route);
    if (m?.[1] && method === 'DELETE') {
      if (m[1].startsWith('heads/')) {
        if (!repo.branches.delete(m[1].slice(6))) return fail(422, what);
        born.delete(m[1].slice(6));
      } else if (!repo.refs.delete(`refs/${m[1]}`)) return fail(422, what);
      return undefined;
    }
    m = new RegExp(`^${R}/git/refs/heads/(.+)$`).exec(route);
    if (m?.[1] && method === 'PATCH') {
      const from = at(b.sha);
      if (!from || b.force !== true) return fail(422, what);
      repo.branches.set(m[1], new Map(from));
      born.delete(m[1]);
      return {};
    }
    // The factory repo.
    m = new RegExp(`^/repos/${factoryName}/commits/(.+)$`).exec(route);
    if (m?.[1]) {
      // A commit, or a tag or branch that names one: the API answers with the full commit sha either way.
      const ref = decodeURIComponent(m[1]);
      const at = factory.commits.has(ref) ? ref : factory.tags?.get(ref);
      return at !== undefined && factory.commits.has(at) ? { sha: at } : fail(422, what);
    }
    m = new RegExp(`^/repos/${factoryName}/contents/(.+)$`).exec(route);
    if (m?.[1]) {
      const content = factory.commits.get(q.get('ref') ?? '')?.get(m[1]);
      return content === undefined ? fail(404, what) : { content: b64(content), sha: sha(content) };
    }
    throw new Error(`the fake GitHub has no ${what}`);
  }

  const host: Host = {
    gh: { repo: name, call },
    factory: { repo: factoryName, call },
    setSecret: async (n, value) => {
      writes.push(`secret ${n}`);
      repo.secrets.set(n, '***');
      secretValues.set(n, value);
    },
    scopes: async () => repo.scopes,
    downloadArtifact: async (id) => {
      throw new Error(`the fake GitHub has no artifact ${id}`);
    },
  };
  return { host, repo, factory, writes, secretValues };
}
