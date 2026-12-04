// The dependency policy (spec section 5): `unchanged`. A branch the factory builds or runs may not change what gets installed,
// because the install (and the repository's own setup scripts, which read the gated head) execute before anything of the
// branch's can be trusted. The check runs before any branch code does: prepare for the gated head (verify, fix), the publish job
// for every commit of a bundle. Approval of a plan or a diff does not override it: it is not a risky-path question.
//
// Everything is read as data from git objects. No file is checked out, imported or run, and no package manager is asked what a
// manifest means (a `setup.py` is a program, not a manifest). Whatever cannot be compared safely is rejected, never accepted:
//   npm     any change to a lockfile or a registry/workspace setting (any directory), and any change to a package.json except in
//           `scripts` and descriptive metadata (scripts follow the risky-path gate, which is where a person decides them).
//   python  any change to a requirements or constraints file, to a file those include (followed recursively, as data), and to a
//           format that is not read here (pyproject.toml, setup.py, Pipfile, poetry.lock...). Version 2 also requires the files
//           the install command reads to hold only exact pins with hashes, and the command to be a hashed one.
//
// A head is compared with the commit it forked from the baseline (the merge base) and not with the baseline's tip: a default branch
// that moved on must not make every open branch look as if it had changed dependencies. A bundle commit is compared the same way,
// against the baseline and never against its parent, so a dependency added by one commit and removed by the next still fails.

import type { Git } from './contract.ts';
import { canonicalJson, type Environment, frozenInstallProblems, pipRequirementFiles } from './environment.ts';

// `stale` marks a rejection that is only the second comparison of checkDependencyPolicy: the branch changed nothing, the default
// branch did after it forked. A rebase cures it, so the router sends it to the rebase fixer instead of blocking.
export type DependencyVerdict = { ok: true } | { ok: false; paths: string[]; reason: string; stale?: true };

// Where the install command (which this policy also reads) is configured.
const FACTORY_CONFIG = '.github/factory.json';
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BLOB = 2 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_FILES = 1000;
const MAX_REASON = 600;

type Change = { status: string; srcMode: string; dstMode: string; srcOid: string; dstOid: string; path: string };

// Changed paths between two commits, without renames (a rename is a deletion and an addition) and without any setting of the
// repository's changing what git reports.
function changesBetween(git: Git, from: string, to: string): Change[] {
  const tokens = git(['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', '--raw', from, to]).split('\0');
  const out: Change[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADMT])$/.exec(tokens[i] ?? '');
    const path = tokens[i + 1];
    if (!m || path === undefined) throw new Error(`the change list between ${from.slice(0, 12)} and ${to.slice(0, 12)} could not be read`);
    out.push({ srcMode: m[1] ?? '', dstMode: m[2] ?? '', srcOid: m[3] ?? '', dstOid: m[4] ?? '', status: m[5] ?? '', path });
  }
  return out;
}

type Entry = { mode: string; type: string; oid: string };

// One entry of a commit's tree, read by listing its parent as a revision path (`<commit>:<dir>`), not as a pathspec: a pathspec can
// be reinterpreted by git's own settings, and a revision path does not follow a symbolic link, so a path that is only reached
// through one is simply absent.
function entryAt(git: Git, commit: string, path: string): Entry | null {
  const slash = path.lastIndexOf('/');
  let listing: string;
  try {
    listing = git(['ls-tree', '-z', '--full-tree', slash < 0 ? `${commit}^{tree}` : `${commit}:${path.slice(0, slash)}`]);
  } catch {
    return null;
  }
  const name = path.slice(slash + 1);
  for (const line of listing.split('\0')) {
    const tab = line.indexOf('\t');
    if (tab < 0 || line.slice(tab + 1) !== name) continue;
    const m = /^([0-7]{6}) (\w+) ([0-9a-f]{40,64})$/.exec(line.slice(0, tab));
    return m ? { mode: m[1] ?? '', type: m[2] ?? '', oid: m[3] ?? '' } : null;
  }
  return null;
}

const REGULAR = /^100(?:644|755)$/;

// A blob's text, or why it cannot be compared. Large inputs are refused, not truncated.
function readBlob(git: Git, oid: string): { text: string } | { why: string } {
  const size = Number(git(['cat-file', '-s', oid]));
  if (!Number.isInteger(size) || size > MAX_BLOB) return { why: `is larger than the ${MAX_BLOB} bytes the policy reads` };
  return { text: git(['cat-file', 'blob', oid]) };
}

// ---- which paths are dependency inputs -------------------------------------------------------------------------------------

type Kind = 'npm-manifest' | 'npm-lock' | 'npm-config' | 'py-format' | 'py-requirements';
const NPM_LOCKS = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-lock.yml', 'bun.lock', 'bun.lockb', '.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json']);
const NPM_CONFIGS = new Set(['.npmrc', '.yarnrc', '.yarnrc.yml', '.yarnrc.yaml', 'pnpm-workspace.yaml', 'pnpm-workspace.yml', '.pnpmfile.cjs', 'lerna.json']);
const PY_FORMATS = new Set(['setup.py', 'setup.cfg', 'pyproject.toml', 'pipfile', 'pipfile.lock', 'poetry.lock', 'pdm.lock', 'uv.lock', 'pylock.toml', 'pip.conf', 'pip.ini', 'environment.yml', 'environment.yaml', 'conda-lock.yml', 'conda-lock.yaml']);
const REQUIREMENTS_FILE = /^(?:.+[-_.])?(?:requirements|reqs|constraints)(?:[-_.].*)?\.(?:txt|in|pip)$/i;
const REQUIREMENTS_DIRECTORY = /(?:^|\/)(?:requirements|reqs|constraints)\/[^/]+\.(?:txt|in|pip)$/i;

function kindOf(path: string): Kind | null {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (base === 'package.json') return 'npm-manifest';
  if (NPM_LOCKS.has(base)) return 'npm-lock';
  if (NPM_CONFIGS.has(base) || path.split('/').includes('.yarn')) return 'npm-config';
  if (PY_FORMATS.has(base) || /^pylock\..+\.toml$/.test(base)) return 'py-format';
  if (REQUIREMENTS_FILE.test(base) || REQUIREMENTS_DIRECTORY.test(path)) return 'py-requirements';
  return null;
}

// What a package.json may differ in: `scripts` (the risky-path gate decides those) and descriptive or publishing metadata. A field
// not listed here, a dependency or resolution field above all, is a change of what gets installed, or one nobody has judged.
const MANIFEST_MAY_DIFFER = new Set([
  'scripts', 'description', 'keywords', 'homepage', 'bugs', 'license', 'author', 'contributors', 'maintainers', 'funding', 'repository', 'main', 'module', 'browser', 'types',
  'typings', 'exports', 'imports', 'man', 'sideEffects', 'type', 'private', 'eslintConfig', 'prettier', 'jest', 'babel', 'browserslist', 'lint-staged', 'stylelint', 'ava',
]);

function manifestProblem(git: Git, c: Change): string | null {
  if (c.status === 'A') return 'was added: a new manifest declares what a workspace installs';
  if (c.status === 'D') return 'was removed: a manifest declares what a workspace installs';
  if (c.srcOid === c.dstOid) return null;
  const parsed: Record<string, unknown>[] = [];
  for (const [oid, which] of [[c.srcOid, 'the baseline'], [c.dstOid, 'the head']] as const) {
    const blob = readBlob(git, oid);
    if ('why' in blob) return blob.why;
    let value: unknown;
    try {
      value = JSON.parse(blob.text);
    } catch {
      return `is not JSON in ${which}`;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return `is not a JSON object in ${which}`;
    parsed.push(value as Record<string, unknown>);
  }
  const [before = {}, after = {}] = parsed;
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changed = fields.filter((f) => canonicalJson(before[f]) !== canonicalJson(after[f]) && !MANIFEST_MAY_DIFFER.has(f));
  return changed.length === 0 ? null : `changed ${changed.slice(0, 4).map((f) => `"${f}"`).join(', ')}: only scripts and descriptive metadata may differ`;
}

// ---- python requirements ---------------------------------------------------------------------------------------------------

// Python's str.splitlines(), which is how pip cuts a requirements file into lines: besides \n, \r and \r\n, a line ends at \v, \f,
// the file, group and record separators (0x1c-0x1e), NEL (0x85) and the Unicode line and paragraph separators. A reader that cut
// only at \n would see `# comment<0x1c>--index-url x` as one comment, and pip would see an option.
const LINE_BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!LINE_BREAKS.has(text.charCodeAt(i))) continue;
    lines.push(text.slice(start, i));
    if (text.charCodeAt(i) === 0x0d && text.charCodeAt(i + 1) === 0x0a) i++;
    start = i + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

// A requirements file as pip reads it: continued lines joined, comments dropped, empty lines gone.
function logicalLines(text: string): string[] {
  const comment = /(^|\s+)#.*$/;
  const joined: string[] = [];
  let pending: string[] = [];
  for (const raw of splitLines(text)) {
    const isComment = /^\s*#/.test(raw);
    if (!raw.endsWith('\\') || isComment) {
      const line = isComment ? ` ${raw}` : raw;
      if (pending.length > 0) {
        pending.push(line);
        joined.push(pending.join(''));
        pending = [];
      } else joined.push(line);
    } else pending.push(raw.replace(/^\\+|\\+$/g, ''));
  }
  if (pending.length > 0) joined.push(pending.join(''));
  return joined.map((l) => l.replace(comment, '').trim()).filter((l) => l !== '');
}

const NAME = '[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?';
const HASH = '--hash=(?:sha256:[0-9a-f]{64}|sha384:[0-9a-f]{96}|sha512:[0-9a-f]{128})';
// `name[extras]==version ; marker --hash=alg:digest ...` and nothing else: no range, no direct reference, no per-requirement
// option but the hash. The marker may not contain an option (pip would read ` --install-option` out of it).
const PINNED = new RegExp(`^${NAME}(?:\\[[A-Za-z0-9._,\\s-]*\\])?\\s*==\\s*[A-Za-z0-9][A-Za-z0-9._+!-]*(?:\\s*;(?:(?!\\s-)[^\\n])*)?(?:\\s+${HASH})+$`);
const VERSION_TWO_DIRECTIVES = new Set(['--require-hashes', '--only-binary', '--no-binary', '--prefer-binary']);

type Include = { path: string } | { error: string };

// The file an include names, relative to the directory of the file that includes it (pip's rule). The path is read from the
// commit's tree and never from a disk, so what is refused is what cannot be named there: a remote file, an absolute or `~`
// or variable path, a path out of the repository, a `..` after a name (the tree does not follow links, but a disk would).
function resolveInclude(directory: string, value: string): Include {
  const v = value.trim();
  if (v === '') return { error: 'has an include with no file' };
  if (/[^\x20-\x7e]/.test(v)) return { error: 'has an include with a control or non-ASCII character' };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(v)) return { error: `includes ${JSON.stringify(v.slice(0, 60))}, a remote or drive path that cannot be compared` };
  if (v.startsWith('/') || /[$~\\]/.test(v)) return { error: `includes ${JSON.stringify(v.slice(0, 60))}, an absolute, home, variable or backslash path that cannot be compared` };
  const out = directory === '.' ? [] : directory.split('/');
  let named = false;
  for (const part of v.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (named) return { error: `includes ${JSON.stringify(v.slice(0, 60))}, which goes up after going down` };
      if (out.length === 0) return { error: `includes ${JSON.stringify(v.slice(0, 60))}, which leaves the repository` };
      out.pop();
    } else {
      named = true;
      out.push(part);
    }
  }
  return out.length === 0 ? { error: `includes ${JSON.stringify(v.slice(0, 60))}, which is not a file` } : { path: out.join('/') };
}

type Note = (path: string, why: string) => void;

// The files that the requirements files reach, followed as data from the commit's tree. `strict` (version 2, files the install
// command reads) also holds every line to the pinned-and-hashed grammar.
function closureOf(git: Git, commit: string, note: Note) {
  const files = new Set<string>();
  function visit(path: string, includer: string, stack: readonly string[], strict: boolean, lenient = false): void {
    if (stack.includes(path)) {
      note(includer, `${path} includes itself (an include cycle)`);
      return;
    }
    if (files.has(path)) return;
    if (stack.length >= MAX_DEPTH) {
      note(includer, `includes are nested more than ${MAX_DEPTH} deep at ${path}`);
      return;
    }
    if (files.size >= MAX_FILES) {
      note(includer, `more than ${MAX_FILES} requirements files are reachable`);
      return;
    }
    const entry = entryAt(git, commit, path);
    if (!entry) {
      note(includer, `includes ${path}, which is not in the tree (or is reached through a symbolic link)`);
      return;
    }
    if (entry.type !== 'blob' || !REGULAR.test(entry.mode)) {
      // A requirements-named link that the branch did not touch is not a change (one it adds or changes is refused by its mode, above).
      // Its target is a requirements file of its own when it is in the tree. Only a followed include has to be a regular file.
      if (!lenient) note(includer, `includes ${path}, which is not a regular file`);
      return;
    }
    files.add(path);
    const blob = readBlob(git, entry.oid);
    if ('why' in blob) {
      note(path, blob.why);
      return;
    }
    const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    for (const line of logicalLines(blob.text)) {
      const d = directive(line);
      if (d?.kind === 'include') {
        const resolved = resolveInclude(directory, d.value);
        if ('error' in resolved) note(path, resolved.error);
        else visit(resolved.path, path, [...stack, path], strict);
      } else if (d?.kind === 'unknown') note(path, `has the option ${JSON.stringify(d.name)}, which is not read: it may be an abbreviated include or a resolution setting`);
      else if (strict) {
        const why = strictProblem(line, d);
        if (why) note(path, why);
      }
    }
  }
  return { files, visit };
}

// The options a requirements file may carry (pip's own list). An option that is not exactly one of these is refused in every version:
// pip's option parser accepts unambiguous abbreviations (`--constr`, `--requ`), so an unrecognized spelling may be an include or a
// resolution setting that this reader would otherwise walk past.
const KNOWN_OPTIONS = new Set(['--index-url', '-i', '--extra-index-url', '--no-index', '--find-links', '-f', '--trusted-host', '--pre', '--prefer-binary', '--only-binary', '--no-binary', '--require-hashes', '--use-feature']);
const INCLUDE_OPTIONS = new Set(['-r', '--requirement', '-c', '--constraint']);
type Directive = { kind: 'include'; value: string } | { kind: 'editable' } | { kind: 'option'; name: string } | { kind: 'unknown'; name: string };

function directive(line: string): Directive | null {
  if (!line.startsWith('-')) return null;
  let name: string;
  let value: string;
  if (line.startsWith('--')) {
    const m = /^(--[A-Za-z0-9][A-Za-z0-9_-]*)(?:=|\s+|$)(.*)$/.exec(line);
    if (!m) return { kind: 'unknown', name: line.slice(0, 20) };
    [, name = '', value = ''] = m;
  } else {
    name = line.slice(0, 2);
    value = line.slice(2).replace(/^\s*=?\s*/, '');
  }
  if (INCLUDE_OPTIONS.has(name)) return { kind: 'include', value };
  if (name === '-e' || name === '--editable') return { kind: 'editable' };
  return KNOWN_OPTIONS.has(name) ? { kind: 'option', name } : { kind: 'unknown', name };
}

function strictProblem(line: string, d: Directive | null): string | null {
  if (d?.kind === 'editable') return 'has an editable install: version 2 installs only pinned, hashed requirements';
  if (d?.kind === 'option') return VERSION_TWO_DIRECTIVES.has(d.name) ? null : `has the directive ${JSON.stringify(d.name)}, which changes how packages are resolved: version 2 does not support it`;
  if (d !== null) return null;
  return PINNED.test(line) ? null : `has the requirement ${JSON.stringify(line.slice(0, 60))}: version 2 needs name==version with --hash=sha256:... (no range, VCS, URL, path or other option)`;
}

// ---- the policy ------------------------------------------------------------------------------------------------------------

function clean(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?');
}

// What changed between `from` and the head, as problems. Only the first pass (against the merge base) holds the version-2 grammar
// to the files the install command reads; the second (against the baseline tip) only compares.
function inspectChanges(git: Git, from: string, headSha: string, env: Environment, note: Note, strictFiles: boolean): void {
  const changes = changesBetween(git, from, headSha);
  const others: Change[] = [];
  for (const c of changes) {
    const kind = kindOf(c.path);
    if (kind === null) {
      others.push(c);
      continue;
    }
    const linked = [c.srcMode, c.dstMode].find((m) => m !== '000000' && !REGULAR.test(m));
    if (linked !== undefined) {
      note(c.path, `is a ${linked === '120000' ? 'symbolic link' : linked === '160000' ? 'submodule' : 'special entry'}, not a regular file`);
      continue;
    }
    if (kind === 'npm-manifest') {
      const why = manifestProblem(git, c);
      if (why) note(c.path, why);
    } else if (kind === 'npm-lock') note(c.path, 'a lockfile changed: the factory does not change what is locked');
    else if (kind === 'npm-config') note(c.path, 'a registry, workspace or package-manager setting changed');
    else if (kind === 'py-format') note(c.path, 'a Python dependency format the policy cannot read changed');
    else note(c.path, 'a requirements or constraints file changed');
  }

  // Requirements files that nothing in the diff names can still be changed through a file they include. The closure is the
  // install command's files (held to version 2's grammar) and every requirements-named file of the head, followed recursively.
  const seeds = env.commands.install === null ? [] : pipRequirementFiles(env.commands.install);
  const strict = strictFiles && !env.legacy;
  if (others.length > 0 || (strict && seeds.length > 0)) {
    const closure = closureOf(git, headSha, note);
    const directory = env.workingDirectory;
    for (const seed of seeds) {
      const at = directory === '.' || entryAt(git, headSha, directory)?.type === 'tree' ? resolveInclude(directory, seed) : ({ error: `the working directory ${directory} is not a real directory of the tree` } as Include);
      if ('error' in at) note(FACTORY_CONFIG, `the install command ${at.error}`);
      else closure.visit(at.path, FACTORY_CONFIG, [], strict);
    }
    if (others.length > 0) {
      const named = git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', headSha]).split('\0').filter((p) => p !== '' && kindOf(p) === 'py-requirements');
      for (const path of named) closure.visit(path, path, [], false, true);
      for (const c of others) if (closure.files.has(c.path)) note(c.path, 'is included by a requirements file, and it changed');
    }
  }
}

function rejected(problems: ReadonlyMap<string, string>, lead: string): DependencyVerdict {
  const entries = [...problems];
  const shown = entries.slice(0, 4).map(([path, why]) => `${JSON.stringify(path.slice(0, 120))} ${why}`);
  const more = entries.length > shown.length ? `; and ${entries.length - shown.length} more` : '';
  return { ok: false, paths: entries.map(([path]) => path), reason: clean(`${lead}${shown.join('; ')}${more}`).slice(0, MAX_REASON) };
}

// Whether `headSha` leaves the dependency inputs as they are in the baseline, the default branch's head `baseSha` when the stage
// started (spec section 5: they must match the pinned baseline). Two comparisons, in this order:
//   1. against the commit the head forked from the baseline (the merge base): what the branch itself changed. A branch that did
//      change dependencies is rejected as such, whatever the default branch has done since.
//   2. only if that is clean and the fork is not the baseline tip, against the tip: inputs that differ there were changed by the
//      default branch after the branch forked, so the head is stale and is rejected with "rebase onto the default branch". Running
//      such a head would install inputs the default branch no longer has. A head that merged the tip (or was rebased) has none.
// An error (a commit that is not there, git failing) is thrown, never turned into a verdict: "could not check" must not look like
// "found a change", nor like a pass. Version 2 also holds the install command and the requirements files it reads to the
// frozen-install rules, and does so even for a head that changed nothing.
// `allowStale` skips the second comparison, for the one stage whose job is to cure it: a rebase fix. Its agent installs from the
// baseline (never from the head) and rebases the branch onto it, and the first comparison still rejects a branch that changed
// dependencies itself; without it, a conflicting branch that forked before a dependency change could never be rebased.
export function checkDependencyPolicy(git: Git, baseSha: string, headSha: string, env: Environment, options: { allowStale?: boolean } = {}): DependencyVerdict {
  for (const sha of [baseSha, headSha]) if (!COMMIT.test(sha)) throw new Error(`${JSON.stringify(sha.slice(0, 60))} is not a commit id`);
  for (const sha of [baseSha, headSha]) {
    try {
      git(['cat-file', '-e', `${sha}^{commit}`]);
    } catch {
      throw new Error(`the commit ${sha.slice(0, 12)} is not in the repository, so its dependencies cannot be checked`);
    }
  }
  const problems = new Map<string, string>();
  const note: Note = (path, why) => {
    if (!problems.has(path)) problems.set(path, why);
  };
  for (const why of frozenInstallProblems(env)) note(FACTORY_CONFIG, why);

  let from = baseSha;
  try {
    from = git(['merge-base', baseSha, headSha]) || baseSha;
  } catch {
    // No common history: the baseline itself is what a head is held to.
  }
  inspectChanges(git, from, headSha, env, note, true);
  if (problems.size > 0) return rejected(problems, 'Dependency policy "unchanged": ');

  if (from !== baseSha && options.allowStale !== true) {
    const stale = new Map<string, string>();
    inspectChanges(git, baseSha, headSha, env, (path) => stale.set(path, 'differs from the default branch, which changed it after this branch forked'), false);
    if (stale.size > 0) {
      const verdict = rejected(stale, 'Dependency policy "unchanged": rebase onto the default branch (or update the branch from it): ');
      return verdict.ok ? verdict : { ...verdict, stale: true };
    }
  }
  return { ok: true };
}

// The part of the policy that needs no commit: what the install command is. A stage with no head to compare (a build, which starts
// from the default branch) still runs this command, and a version-2 environment promises a frozen install.
export function checkInstallPolicy(env: Environment): DependencyVerdict {
  const problems = frozenInstallProblems(env);
  if (problems.length === 0) return { ok: true };
  return { ok: false, paths: [FACTORY_CONFIG], reason: clean(`Dependency policy "unchanged": ${JSON.stringify(FACTORY_CONFIG)} ${problems.slice(0, 3).join('; ')}`).slice(0, MAX_REASON) };
}
