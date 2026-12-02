import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Whether the module at `metaUrl` is the script node was started with. Node gives import.meta.url the real path but leaves
// process.argv[1] as it was written, so a directory reached through a symlink (macOS keeps $TMPDIR under /var, a symlink to
// /private/var) never compares equal as strings, and a CLI that checks that way silently does nothing. Compare real paths.
export function isEntryPoint(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}
