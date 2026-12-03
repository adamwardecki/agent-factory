// Checks that a factory repository has a published release install.sh can use: node --no-warnings scripts/check-published.ts <owner/repo>
// (npm run check-published -- <owner/repo>). It reads GitHub's API and changes nothing. Run it before merging a change
// that depends on a release (gate 1 of docs/validation/release-archive.md): without a latest release with both assets,
// the one-line installer has nothing to install. GITHUB_TOKEN, when set, is sent to api.github.com only (for rate limits
// or a private repository); the check is meant to work without one.

import { isEntryPoint } from '../cli/entry.ts';
import { checkRepo } from '../cli/host.ts';
import { isRecord } from '../router/util.ts';
import { ARCHIVE_NAME, CHECKSUM_NAME } from './package-release.ts';

export type Published = { ok: boolean; tag: string | null; problems: string[] };
type Fetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ status: number; json: () => Promise<unknown> }>;

export async function checkPublished(repo: string, fetchFn: Fetch = fetch, token = ''): Promise<Published> {
  checkRepo(repo);
  const fail = (problem: string): Published => ({ ok: false, tag: null, problems: [problem] });
  let res: Awaited<ReturnType<Fetch>>;
  try {
    res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  } catch (err) {
    return fail(`could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 404) return fail(`${repo} has no published release (releases/latest answers 404): publish one with ${ARCHIVE_NAME} and ${CHECKSUM_NAME} attached`);
  if (res.status !== 200) return fail(`GitHub answered ${res.status} for ${repo}'s latest release`);
  const body = await res.json().catch(() => null);
  const tag = isRecord(body) && typeof body.tag_name === 'string' ? body.tag_name : null;
  if (!isRecord(body) || tag === null || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag)) return fail('the latest release has no usable tag name');
  const assets = Array.isArray(body.assets) ? body.assets.filter(isRecord) : [];
  const problems: string[] = [];
  if (body.draft === true) problems.push(`release ${tag} is a draft`);
  for (const name of [ARCHIVE_NAME, CHECKSUM_NAME]) {
    const asset = assets.find((a) => a.name === name);
    if (!asset) problems.push(`release ${tag} has no asset named ${name}`);
    else {
      if (asset.state !== 'uploaded') problems.push(`${name} of ${tag} is not fully uploaded (state ${JSON.stringify(asset.state)})`);
      if (typeof asset.size !== 'number' || asset.size <= 0) problems.push(`${name} of ${tag} is empty`);
      const want = `https://github.com/${repo}/releases/download/${tag}/${name}`;
      if (asset.browser_download_url !== want) problems.push(`${name} of ${tag} downloads from ${JSON.stringify(asset.browser_download_url)}, not ${want}, which is where install.sh looks`);
    }
  }
  return { ok: problems.length === 0, tag, problems };
}

if (isEntryPoint(import.meta.url)) {
  const repo = process.argv[2];
  if (!repo || repo.startsWith('-')) {
    console.error('usage: node --no-warnings scripts/check-published.ts <owner/repo>\nChecks that the latest release has the archive and its checksum. Changes nothing.');
    process.exitCode = 2;
  } else {
    checkPublished(repo, fetch, process.env.GITHUB_TOKEN ?? '').then(
      (r) => {
        if (r.ok) console.log(`${repo}: latest release ${r.tag} has ${ARCHIVE_NAME} and ${CHECKSUM_NAME}`);
        else {
          for (const p of r.problems) console.error(`${repo}: ${p}`);
          process.exitCode = 1;
        }
      },
      (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
      },
    );
  }
}
