// The factory release an installation is planned against: its repo, the commit it pins, the caller templates at that
// commit and its manifest. The manifest type is the one in router/release-manifest.ts; there is no second shape.
//
// `resolveRelease` turns what a person (or the archive the CLI came in) names into one immutable commit, once, and loads
// everything from that commit. Nothing after it asks GitHub what a tag means again, so a tag that moves cannot change
// what a caller pins between the plan that was shown and the files that are written.
//
// The other half is the release the running CLI itself belongs to. A CLI that came in a release archive has the commit it
// was built from in release-source.json; a developer's clone has its own git history. It never takes the pin from a
// target checkout, or from any other repository the copy happens to sit inside.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readRepoFile } from '../router/github.ts';
import type { ReleaseManifest } from '../router/release-manifest.ts';
import { isRecord } from '../router/util.ts';
import { CALLERS } from '../scripts/render-callers.ts';
import { inferManifest } from './compatibility.ts';
import { checkRepo, type Host, repoFromRemote } from './host.ts';
import { releaseManifest, releaseVersions, resolveCommit } from './repo.ts';

export type ResolvedRelease = {
  repo: string; // owner/name of the factory repo the callers pin
  sha: string; // the full commit the callers pin
  templates: Record<string, string>; // caller file name -> template text at that commit
  manifest: ReleaseManifest;
  // True when the release has no release.json and the manifest was inferred from its constants (cli/compatibility.ts inferManifest):
  // only an upgrade or a doctor accepts such a release, and only as a source or an intermediate step.
  inferred?: true;
};

// The release `ref` (a full SHA, a tag or a branch) means in the host's factory repo, read once: its commit, and its
// manifest and every caller template the manifest lists, at that commit. A release without a readable manifest is
// refused: what it installs and what it speaks is unknown, and nothing is assumed. `allowLegacy` is for the upgrade command, whose
// source or intermediate release may be from before manifests: the manifest is then inferred from the release's own constants
// (no capability is assumed, the callers are the templates that exist at that commit) and the result says so.
export async function resolveRelease(h: Host, ref: string, o: { allowLegacy?: boolean } = {}): Promise<ResolvedRelease> {
  const sha = await resolveCommit(h.factory, ref);
  const declared = await releaseManifest(h.factory, sha);
  if (declared === null && o.allowLegacy !== true) throw new Error(`${h.factory.repo}@${sha} has no release.json, so what it installs is unknown; use a release that has one`);
  const templates: Record<string, string> = {};
  if (declared === null) {
    for (const name of CALLERS) {
      const text = await readRepoFile(h.factory, `templates/${name}`, sha);
      if (text !== null) templates[name] = text;
    }
    return { repo: h.factory.repo, sha, templates, manifest: inferManifest(await releaseVersions(h.factory, sha), Object.keys(templates)), inferred: true };
  }
  for (const name of declared.callers) {
    const text = await readRepoFile(h.factory, `templates/${name}`, sha);
    if (text === null) throw new Error(`${h.factory.repo}@${sha} has no templates/${name}, which its release.json says it installs`);
    templates[name] = text;
  }
  return { repo: h.factory.repo, sha, templates, manifest: declared };
}

// ---- the release this CLI came from ------------------------------------------------------------------------------------

// Written into a release archive by scripts/package-release.ts, and nowhere in git: it names the commit the archive was
// built from, which a commit cannot contain.
export const SOURCE_FILE = 'release-source.json';

export type SourceMetadata = {
  metadataVersion: 1;
  sourceSha: string; // the full commit the archive's files were read from
  repository: string | null; // the factory repository it was published for, when the packager knew it
  version: string; // the manifest's release label
  releaseJsonSha256: string; // the digest of the archive's release.json: what binds the manifest to the source
};

const SOURCE_FIELDS = ['metadataVersion', 'sourceSha', 'repository', 'version', 'releaseJsonSha256'] as const;

export function parseSourceMetadata(text: string): SourceMetadata {
  const bad = (why: string): never => {
    throw new Error(`${SOURCE_FILE}: ${why}`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad('the file is not valid JSON');
  }
  if (!isRecord(raw)) return bad('must be a JSON object');
  for (const k of Object.keys(raw)) if (!(SOURCE_FIELDS as readonly string[]).includes(k)) bad(`${k} is not a field this reader knows`);
  for (const k of SOURCE_FIELDS) if (!(k in raw)) bad(`${k} is missing`);
  if (raw.metadataVersion !== 1) bad(`metadataVersion ${JSON.stringify(raw.metadataVersion)} is not supported (expected 1)`);
  if (typeof raw.sourceSha !== 'string' || !/^[0-9a-f]{40}$/.test(raw.sourceSha)) bad('sourceSha must be a full lowercase commit SHA');
  if (raw.repository !== null && (typeof raw.repository !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(raw.repository))) bad('repository must be owner/name or null');
  if (typeof raw.version !== 'string' || raw.version === '') bad('version must be the release label');
  if (typeof raw.releaseJsonSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.releaseJsonSha256)) bad('releaseJsonSha256 must be a sha256 hex digest');
  return { metadataVersion: 1, sourceSha: raw.sourceSha as string, repository: raw.repository as string | null, version: raw.version as string, releaseJsonSha256: raw.releaseJsonSha256 as string };
}

export type FactorySource = { repo: string; ref: string; from: 'archive' | 'clone' | 'flags' };
export type GitRun = (args: string[]) => string;

// The factory repository and the ref this CLI should pin, given the directory it runs from (`dir`, its own root).
//   flags              --ref and --factory together name everything, and nothing else is read;
//   release metadata   an archive says which commit it is and which repository published it;
//   a git clone        its own HEAD and origin, only when git's top level here is `dir` itself. A copy extracted inside
//                      some other repository (the target checkout, say) has that repository's HEAD, which is not its own.
// The ref returned still has to be resolved with `resolveRelease`; this does not ask GitHub anything.
export function factorySource(dir: string, flags: { ref?: string; factory?: string }, git: GitRun): FactorySource {
  if (flags.ref !== undefined && flags.factory !== undefined) return { repo: checkRepo(flags.factory), ref: flags.ref, from: 'flags' };
  const file = join(dir, SOURCE_FILE);
  if (existsSync(file)) {
    const meta = parseSourceMetadata(readFileSync(file, 'utf8'));
    const repo = flags.factory ?? meta.repository;
    if (repo === null) throw new Error(`this release does not say which repository published it; pass --factory <owner/repo>`);
    return { repo: checkRepo(repo), ref: flags.ref ?? meta.sourceSha, from: 'archive' };
  }
  if (existsSync(join(dir, '.git'))) {
    let top = '';
    try {
      top = realpathSync(git(['-C', dir, 'rev-parse', '--show-toplevel']));
    } catch {
      // Not a repository after all.
    }
    if (top !== '' && top === realpathSync(dir)) {
      const repo = flags.factory ?? repoFromRemote(git(['-C', dir, 'remote', 'get-url', 'origin']));
      // A ref the clone knows (origin/main, a local tag) is its commit; any other goes to GitHub as it is.
      let ref: string;
      try {
        ref = git(['-C', dir, 'rev-parse', '--verify', `${flags.ref ?? 'HEAD'}^{commit}`]);
      } catch {
        if (flags.ref === undefined) throw new Error(`${dir} has no commit to pin; pass --ref`);
        ref = flags.ref;
      }
      return { repo: checkRepo(repo), ref, from: 'clone' };
    }
  }
  throw new Error(`${dir} is not a git clone and has no ${SOURCE_FILE}, so there is no release to pin; install from a release with install.sh, or pass --ref and --factory`);
}
