// The factory release an installation is planned against: its repo, the commit it pins, the caller templates at that
// commit and its manifest. The manifest type is the one in router/release-manifest.ts; there is no second shape.
//
// Task 2.4 adds resolving a ref or tag to a commit and loading everything at it. Until then the only release is the one
// the caller already holds (the clone's HEAD and its templates), and `releaseAtPin` checks it against the factory repo.

import type { ReleaseManifest } from '../router/release-manifest.ts';
import type { Host } from './host.ts';
import { releaseManifest } from './repo.ts';

export type ResolvedRelease = {
  repo: string; // owner/name of the factory repo the callers pin
  sha: string; // the full commit the callers pin
  templates: Record<string, string>; // caller file name -> template text at that commit
  manifest: ReleaseManifest;
};

// The release at `sha` of the host's factory repo, with templates the caller read from that same commit. A release
// without a readable manifest is refused: what it installs and what it speaks is unknown, and nothing is assumed.
export async function releaseAtPin(h: Host, sha: string, templates: Record<string, string>): Promise<ResolvedRelease> {
  const manifest = await releaseManifest(h.factory, sha);
  if (manifest === null) throw new Error(`${h.factory.repo}@${sha} has no release.json, so what it installs is unknown; use a release that has one`);
  return { repo: h.factory.repo, sha, templates, manifest };
}
