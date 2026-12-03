// Packages one commit of this repository as a release archive: node --no-warnings scripts/package-release.ts [--ref <rev>] [--out <dir>] [--repository <owner/name>]
//
// It builds files and says where they are. It publishes nothing, tags nothing and contacts no one: uploading the two files
// as release assets is a separate, deliberate step (docs/validation/release-archive.md).
//
// What ships is an allowlist, read from the git objects of the commit and not from the working tree, so an uncommitted
// edit, an untracked file or a credential lying around cannot get in. The archive is a gzip of a plain ustar file written
// here, byte for byte the same on every run for the same commit: regular files only, sorted, with the commit's own time,
// owner root and fixed modes. (`git archive` is not used: it applies .gitattributes export rules to the content, puts a
// pax header in the stream and would need the metadata added after the fact. install.sh's extractor accepts exactly what
// this writes and refuses everything else.)
//
// The commit it was built from is written into release-source.json inside the archive, with the repository it is for and
// the digest of its release.json: a commit cannot contain its own hash, so the archive is what binds manifest to source.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { isEntryPoint } from '../cli/entry.ts';
import { repoFromRemote } from '../cli/host.ts';
import { SOURCE_FILE, type SourceMetadata } from '../cli/release.ts';
import { readReleaseManifest } from '../router/release-manifest.ts';

// The archive's fixed names: a release URL can then be written without knowing the version.
export const ARCHIVE_NAME = 'agent-factory.tar.gz';
export const CHECKSUM_NAME = `${ARCHIVE_NAME}.sha256`;

// What a release carries: the CLI and everything it imports, the manifest and schema, the caller templates and the
// launcher and bootstrap that start it. Directories are taken whole; nothing else in the repository ships.
export const SHIPPED_DIRECTORIES = ['cli', 'router', 'schemas', 'templates'] as const;
export const SHIPPED_FILES = ['scripts/render-callers.ts', 'release.json', 'package.json', 'install.sh', 'factory.mjs', 'LICENSE'] as const;

// Bounds, well inside what install.sh's extractor accepts.
export const MAX_FILES = 1000;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

// A path component an archive may carry: what install.sh's extractor accepts, and no more.
export const PATH_COMPONENT = /^[A-Za-z0-9._@+-]+$/;
// Names that mean a credential or private state, wherever they are: refusing beats shipping one.
const SENSITIVE = /^(?:\.env.*|\.npmrc|\.netrc|\.git.*|\.context|\.factory.*|\.DS_Store|node_modules|id_(?:rsa|dsa|ecdsa|ed25519).*|credentials?(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|crt|cer|jks|keystore))$/i;

// git with none of the caller's GIT_* variables: GIT_DIR, GIT_INDEX_FILE or GIT_GLOB_PATHSPECS would change which objects
// are read, or how the allowlist is matched.
const gitEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
const git = (repoRoot: string, args: string[], input?: Buffer): Buffer => execFileSync('git', ['-C', repoRoot, ...args], { input, maxBuffer: 256 * 1024 * 1024, env: gitEnv() });

type Blob = { path: string; mode: number; data: Buffer };

// The commit `rev` names, as a full SHA. A rev that begins with a dash would be an option to git.
function commitOf(repoRoot: string, rev: string): string {
  if (rev === '' || rev.startsWith('-')) throw new Error(`${JSON.stringify(rev)} is not a commit`);
  try {
    const sha = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).toString('utf8').trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  } catch {
    // Reported below.
  }
  throw new Error(`${rev} is not a commit of ${repoRoot}`);
}

// Every file the allowlist covers at the commit, with its content from the object store.
function shippedBlobs(repoRoot: string, sha: string): Blob[] {
  const listing = git(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', sha, '--', ...SHIPPED_DIRECTORIES, ...SHIPPED_FILES]).toString('latin1');
  const entries: { path: string; mode: string; oid: string }[] = [];
  for (const record of listing.split('\0')) {
    if (record === '') continue;
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/s.exec(record);
    if (!m?.[1] || !m[3] || m[4] === undefined) throw new Error(`cannot read git's listing of ${sha}: ${JSON.stringify(record.slice(0, 80))}`);
    const path = Buffer.from(m[4], 'latin1').toString('utf8');
    if (m[1] === '120000') throw new Error(`${path} is a symlink; a release ships regular files only`);
    if (m[1] === '160000' || m[2] === 'commit') throw new Error(`${path} is a submodule; a release ships regular files only`);
    if (m[1] !== '100644' && m[1] !== '100755') throw new Error(`${path} has the git mode ${m[1]}, which a release does not ship`);
    entries.push({ path, mode: m[1], oid: m[3] });
  }
  for (const file of SHIPPED_FILES) if (!entries.some((e) => e.path === file)) throw new Error(`${file} is not in commit ${sha}, and a release cannot run without it`);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (entries.length > MAX_FILES) throw new Error(`${entries.length} files is more than a release carries (${MAX_FILES})`);
  for (const e of entries) {
    for (const part of e.path.split('/')) {
      if (SENSITIVE.test(part)) throw new Error(`${e.path} looks like a credential or private state; it is inside a shipped directory, so remove it from the commit`);
      if (!PATH_COMPONENT.test(part) || part === '.' || part === '..') throw new Error(`${e.path} has a character a release path may not (letters, digits and . _ @ + - only)`);
    }
    if (Buffer.byteLength(e.path) > 255 || !splitPath(e.path)) throw new Error(`${e.path} is too long for the archive format`);
  }
  // One `cat-file --batch` for every blob: `<oid> blob <size>\n<bytes>\n`.
  const out = git(repoRoot, ['cat-file', '--batch'], Buffer.from(`${entries.map((e) => e.oid).join('\n')}\n`));
  const blobs: Blob[] = [];
  let at = 0;
  for (const e of entries) {
    const nl = out.indexOf(0x0a, at);
    const head = out.subarray(at, nl).toString('latin1').split(' ');
    const size = Number(head[2]);
    if (head[0] !== e.oid || head[1] !== 'blob' || !Number.isSafeInteger(size)) throw new Error(`git did not return the blob for ${e.path}`);
    blobs.push({ path: e.path, mode: e.mode === '100755' ? 0o755 : 0o644, data: Buffer.from(out.subarray(nl + 1, nl + 1 + size)) });
    at = nl + 1 + size + 1;
  }
  if (blobs.reduce((n, b) => n + b.data.length, 0) > MAX_TOTAL_BYTES) throw new Error(`the release is larger than ${MAX_TOTAL_BYTES} bytes`);
  return blobs;
}

// ustar keeps a path in a name of up to 100 bytes and a prefix of up to 155, split at a slash.
function splitPath(path: string): { prefix: string; name: string } | null {
  if (Buffer.byteLength(path) <= 100) return { prefix: '', name: path };
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name !== '') return { prefix, name };
  }
  return null;
}

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, '0')}\0`;

function header(path: string, mode: number, size: number, mtime: number): Buffer {
  const split = splitPath(path);
  if (!split) throw new Error(`${path} is too long for the archive format`);
  const h = Buffer.alloc(512);
  h.write(split.name, 0, 'utf8');
  h.write(octal(mode, 8), 100, 'latin1');
  h.write(octal(0, 8), 108, 'latin1'); // uid
  h.write(octal(0, 8), 116, 'latin1'); // gid
  h.write(octal(size, 12), 124, 'latin1');
  h.write(octal(mtime, 12), 136, 'latin1');
  h.fill(0x20, 148, 156); // the checksum is taken with this field as spaces
  h.write('0', 156, 'latin1'); // a regular file
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  h.write(split.prefix, 345, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function tar(files: readonly Blob[], mtime: number): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) parts.push(header(f.path, f.mode, f.data.length, mtime), f.data, Buffer.alloc((512 - (f.data.length % 512)) % 512));
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export type PackagedRelease = { archive: string; checksum: string; sourceSha: string; archiveSha256: string; metadata: SourceMetadata };

// The archive of commit `rev` (a full SHA is expected; any rev git can resolve to a commit works) in `outDir`, with its
// checksum file beside it. `repository` is the factory repository the release is for, recorded in the metadata so a copy
// run without --factory knows where its pin lives; null records none.
export async function packageRelease(repoRoot: string, rev: string, outDir: string, opts: { repository?: string | null } = {}): Promise<PackagedRelease> {
  const sha = commitOf(repoRoot, rev);
  const blobs = shippedBlobs(repoRoot, sha);
  const releaseJson = blobs.find((b) => b.path === 'release.json')?.data;
  if (!releaseJson) throw new Error('release.json is missing');
  const manifest = readReleaseManifest(releaseJson.toString('utf8'));
  for (const caller of manifest.callers) if (!blobs.some((b) => b.path === `templates/${caller}`)) throw new Error(`templates/${caller} is not in commit ${sha}, but its release.json says it installs it`);
  const metadata: SourceMetadata = { metadataVersion: 1, sourceSha: sha, repository: opts.repository ?? null, version: manifest.version, releaseJsonSha256: createHash('sha256').update(releaseJson).digest('hex') };
  const files = [...blobs, { path: SOURCE_FILE, mode: 0o644, data: Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`) }].sort((a, b) => (a.path < b.path ? -1 : 1));
  const mtime = Number(git(repoRoot, ['show', '-s', '--format=%ct', sha]).toString('utf8').trim());
  const compressed = gzipSync(tar(files, mtime), { level: 9 });
  compressed[9] = 3; // the gzip header's OS byte: Unix, whatever machine built it
  const archiveSha256 = createHash('sha256').update(compressed).digest('hex');
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const archive = join(out, ARCHIVE_NAME);
  const checksum = join(out, CHECKSUM_NAME);
  // Written beside the final name and renamed, so a reader never sees half a file.
  for (const [path, data] of [[archive, compressed], [checksum, `${archiveSha256}  ${ARCHIVE_NAME}\n`]] as const) {
    writeFileSync(`${path}.partial`, data);
    renameSync(`${path}.partial`, path);
  }
  return { archive, checksum, sourceSha: sha, archiveSha256, metadata };
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { ref: { type: 'string', default: 'HEAD' }, out: { type: 'string', default: 'dist/release' }, repository: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('usage: node --no-warnings scripts/package-release.ts [--ref <rev>] [--out <dir>] [--repository <owner/name>]\nBuilds agent-factory.tar.gz and its .sha256 from one commit. It publishes nothing.');
  } else {
    const root = fileURLToPath(new URL('..', import.meta.url));
    let repository = values.repository ?? null;
    if (repository === null) {
      try {
        repository = repoFromRemote(git(root, ['remote', 'get-url', 'origin']).toString('utf8'));
      } catch {
        // No usable origin: the archive records none, and installs name the repository with --factory.
      }
    }
    packageRelease(root, values.ref, values.out, { repository }).then(
      (r) => {
        console.log(`source commit  ${r.sourceSha}\nrepository     ${r.metadata.repository ?? '(none recorded)'}\nrelease        ${r.metadata.version}\narchive        ${r.archive}\nchecksum       ${r.checksum}\nsha256         ${r.archiveSha256}\nNothing was published or tagged. To release: create the tag for ${r.sourceSha}, attach both files to it, then run the gates in docs/validation/release-archive.md.`);
      },
      (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      },
    );
  }
}
