#!/usr/bin/env bash
# Downloaded via curl | bash: keep the entire bootstrap in a function so Bash parses it before running it.
#
# What this does, and what it trusts (docs/validation/release-archive.md has the long form):
#   1. Checks the tools and the Node version before it downloads anything, and refuses an unsupported Node.
#   2. Downloads one release archive (agent-factory.tar.gz) and its checksum from the factory repository's GitHub release
#      over HTTPS into a fresh temporary directory.
#   3. Verifies the checksum, then extracts with the extractor embedded below: bounded, regular files and directories
#      only, every path validated before anything is written, into a fresh staging directory.
#   4. Only then moves the release into place under $FACTORY_HOME and atomically repoints `current` at it. Any failure
#      before that point leaves the previous installation exactly as it was and usable.
#   5. Runs the CLI from the release it installed. The CLI pins the callers to the commit that release was built from,
#      which its metadata records; nothing is read from the project being installed into.
# Trust: this script (fetched from the repository's main branch) and TLS to GitHub are the root of trust. The checksum comes
# from the same place as the archive, so it detects corruption and a mismatched upload, not a compromised release. NODE_OPTIONS
# and the rest of your environment reach the extractor and the CLI as they reach any program you run.
factory_install() {
  set -eu
  local factory_ref='' factory_repo='' factory_source='adamwardecki/agent-factory' factory_doctor=0 factory_project="$PWD"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --help|-h)
        cat <<'HELP'
Usage: curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- [options]
Run from your existing project. Requires curl, Git, Node 22.18+, gh and a terminal.
  --repo owner/name     Target repository (default: your project's origin)
  --ref release-tag     Factory release to install (default: the latest release). Its callers pin the commit the
                        release was built from.
  --factory owner/name  Factory repository to download the release from (default: adamwardecki/agent-factory)
  --doctor              Check an installation; requires --repo, no prompts
The release is installed under $FACTORY_HOME (default: ${XDG_DATA_HOME:-$HOME/.local/share}/agent-factory).
HELP
        return 0 ;;
      --repo|--ref|--factory)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then echo "$1 requires a value" >&2; return 2; fi
        case "$1" in --repo) factory_repo="$2" ;; --ref) factory_ref="$2" ;; --factory) factory_source="$2" ;; esac
        shift 2 ;;
      --doctor) factory_doctor=1; shift ;;
      *) echo "Unknown option: $1 (use --help)" >&2; return 2 ;;
    esac
  done
  if [ "$factory_doctor" = 1 ] && [ -z "$factory_repo" ]; then echo '--doctor requires --repo owner/name' >&2; return 2; fi
  case "$factory_ref" in
    ''|[A-Za-z0-9]*) ;;
    *) echo 'Invalid --ref: use a release tag.' >&2; return 2 ;;
  esac
  case "$factory_ref" in
    *[!a-zA-Z0-9._-]*) echo 'Invalid --ref: use a release tag (letters, digits, dots, dashes).' >&2; return 2 ;;
  esac
  if [ "${#factory_ref}" -eq 40 ] && [ -z "${factory_ref//[0-9a-f]/}" ]; then
    echo 'Invalid --ref: install.sh installs a published release by tag. To pin a different commit, run the installed CLI with init --ref <sha> (see --help).' >&2
    return 2
  fi
  local factory_pattern='^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'
  if ! [[ "$factory_source" =~ $factory_pattern ]] || [ "${factory_source##*/}" = . ] || [ "${factory_source##*/}" = .. ]; then
    echo 'Invalid --factory: use owner/name.' >&2
    return 2
  fi
  local factory_tool
  for factory_tool in node gh curl; do
    if ! command -v "$factory_tool" >/dev/null 2>&1; then
      echo "Missing $factory_tool. Install curl, Git, Node 22.18+ and GitHub CLI (gh), then run setup again." >&2
      return 1
    fi
  done
  if [ "$factory_doctor" = 0 ] && ! command -v git >/dev/null 2>&1; then
    echo 'Missing git. Install curl, Git, Node 22.18+ and GitHub CLI (gh), then run setup again.' >&2
    return 1
  fi
  # Before anything is downloaded, and again by the launcher against the release's own minimumNode before CLI source runs.
  if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18) ? 0 : 1)'; then
    echo 'Use Node 22.18+ (22.x), 23.6+ (23.x), or 24+ to run TypeScript directly.' >&2
    return 1
  fi
  if [ "$factory_doctor" = 0 ]; then
    # curl owns stdin. Prompts and child authentication tools must read from the terminal instead.
    if ! { exec 3<>/dev/tty; } 2>/dev/null; then
      echo 'Interactive setup needs a terminal. Run this command from your terminal, or run the installed CLI: init --plan, then init --yes, with flags.' >&2
      return 1
    fi
  fi

  local factory_home="${FACTORY_HOME:-}"
  if [ -z "$factory_home" ]; then
    if [ -n "${XDG_DATA_HOME:-}" ]; then factory_home="$XDG_DATA_HOME/agent-factory"
    elif [ -n "${HOME:-}" ]; then factory_home="$HOME/.local/share/agent-factory"
    else echo 'Set FACTORY_HOME (or HOME): there is nowhere to install to.' >&2; return 1
    fi
  fi
  case "$factory_home" in /*) ;; *) echo 'FACTORY_HOME must be an absolute path.' >&2; return 2 ;; esac
  mkdir -p "$factory_home/releases"
  # A run that was killed cannot clean up its staging directory; one a day old is nobody's, and is swept.
  find "$factory_home/releases" -maxdepth 1 -name '.staging.*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true

  # The download goes to a fresh temporary directory; the extraction goes to a fresh staging directory inside the install
  # location, so that moving a finished release into place is a rename on one filesystem. Both are removed on every exit.
  factory_install_tmp=$(mktemp -d "${TMPDIR:-/tmp}/agent-factory.XXXXXXXX")
  factory_install_staging=$(mktemp -d "$factory_home/releases/.staging.XXXXXXXX")
  trap 'rm -rf -- "$factory_install_tmp" "$factory_install_staging"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  local factory_base factory_tag factory_url
  if [ -z "$factory_ref" ]; then
    # /releases/latest redirects to /releases/tag/<tag>: the tag, without the API and without a login.
    if ! factory_url=$(curl -fsSLI --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 60 -o /dev/null -w '%{url_effective}' "https://github.com/$factory_source/releases/latest"); then
      echo "Could not find a published release of $factory_source. Check the repository, or pass --ref <release tag>." >&2
      return 1
    fi
    # With no release at all GitHub answers 200 at /releases, not an error: only a /releases/tag/<tag> address is a release.
    case "$factory_url" in
      */releases/tag/*) ;;
      *) echo "Could not find a published release of $factory_source. Check the repository, or pass --ref <release tag>." >&2; return 1 ;;
    esac
    factory_tag="${factory_url##*/releases/tag/}"
    case "$factory_tag" in ''|*/*|*[!a-zA-Z0-9._-]*) echo "Could not read the latest release tag of $factory_source from $factory_url." >&2; return 1 ;; esac
  else
    factory_tag="$factory_ref"
  fi
  factory_base="https://github.com/$factory_source/releases/download/$factory_tag"
  echo "Downloading agent-factory release $factory_tag from $factory_source..." >&2
  factory_fetch "$factory_base/agent-factory.tar.gz" "$factory_install_tmp/agent-factory.tar.gz" 33554432
  factory_fetch "$factory_base/agent-factory.tar.gz.sha256" "$factory_install_tmp/agent-factory.tar.gz.sha256" 1024

  # Verify and extract. The extractor prints "<source sha> <archive sha256>", and prints nothing and fails on anything wrong.
  # (Its output goes to a file, not a command substitution: Bash 3.2, the macOS default, cannot parse a heredoc in one.)
  local factory_sha factory_sum
  node --input-type=module - "$factory_install_tmp/agent-factory.tar.gz" "$factory_install_tmp/agent-factory.tar.gz.sha256" "$factory_install_staging/tree" > "$factory_install_tmp/extracted" <<'FACTORY_EXTRACT_JS' || { echo 'Nothing was installed; any previous installation is unchanged.' >&2; return 1; }
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// Bounds: a release is a few hundred kilobytes; these are far above that and far below anything that could hurt.
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_TAR = 128 * 1024 * 1024;
const MAX_FILE = 16 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_DEPTH = 12;
const COMPONENT = /^[A-Za-z0-9._@+-]+$/;
const REQUIRED = ['release-source.json', 'release.json', 'factory.mjs', 'package.json', 'cli/factory.ts', 'cli/wizard-main.ts'];

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const zeros = (buf) => buf.every((b) => b === 0);

function field(h, at, length) {
  const end = h.indexOf(0, at);
  const stop = end === -1 || end > at + length ? at + length : end;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(h.subarray(at, stop));
  } catch {
    return refuse('a name that is not valid UTF-8');
  }
}

function octal(h, at, length, what) {
  const text = h.subarray(at, at + length).toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (!/^[0-7]+$/.test(text)) refuse(`an unreadable ${what} in a header`);
  return Number.parseInt(text, 8);
}

function main(archivePath, sumsPath, dest) {
  const stat = fs.lstatSync(archivePath);
  if (!stat.isFile() || stat.size > MAX_ARCHIVE) refuse(`the download is not a regular file of at most ${MAX_ARCHIVE} bytes`);
  const sums = fs.readFileSync(sumsPath, 'latin1');
  const expected = /^([0-9a-f]{64})  agent-factory\.tar\.gz\n?$/.exec(sums);
  if (!expected || sums.length > 200) refuse('the checksum file is not "<sha256>  agent-factory.tar.gz"');
  const archive = fs.readFileSync(archivePath);
  const actual = sha256(archive);
  if (actual !== expected[1]) refuse(`checksum mismatch: the release says ${expected[1]}, the download is ${actual}`);

  let tar;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_TAR });
  } catch {
    refuse(`the archive is not a complete gzip file, or unpacks to more than ${MAX_TAR} bytes`);
  }

  // Pass one: read every header and validate every name. Nothing is written until the whole archive has been accepted.
  const entries = [];
  const files = new Set();
  const dirs = new Set();
  const listed = new Set();
  let at = 0;
  for (;;) {
    if (at + 512 > tar.length) refuse('the archive ends before its end marker (truncated)');
    const h = tar.subarray(at, at + 512);
    if (zeros(h)) {
      if (at + 1024 > tar.length || !zeros(tar.subarray(at))) refuse('the end marker is incomplete, or something follows it');
      break;
    }
    const wrote = octal(h, 148, 8, 'checksum');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (sum !== wrote) refuse('a header whose checksum is wrong');
    if (h.subarray(257, 263).toString('latin1') !== 'ustar\0' || h.subarray(263, 265).toString('latin1') !== '00') refuse('a header that is not plain ustar');
    const type = String.fromCharCode(h[156]);
    if (type !== '0' && type !== '5') refuse(`an entry of type ${JSON.stringify(type)}: only regular files and directories are accepted (no links, devices or extended headers)`);
    if (!zeros(h.subarray(157, 257))) refuse('an entry that names a link target');
    const size = octal(h, 124, 12, 'size');
    if (type === '5' ? size !== 0 : size > MAX_FILE) refuse('an entry with an impossible size');
    const prefix = field(h, 345, 155);
    const name = field(h, 0, 100);
    const full = prefix === '' ? name : `${prefix}/${name}`;
    const clean = type === '5' && full.endsWith('/') ? full.slice(0, -1) : full;
    if (clean === '' || clean.length > 255) refuse('an empty or overlong name');
    const parts = clean.split('/');
    if (parts.length > MAX_DEPTH) refuse(`a path deeper than ${MAX_DEPTH}`);
    for (const part of parts) if (part === '' || part === '.' || part === '..' || !COMPONENT.test(part)) refuse(`an unsafe path ${JSON.stringify(clean.slice(0, 80))} (absolute, traversing or with an unexpected character)`);
    // Case-folded, because the filesystems this runs on may be: two names that differ only in case are one file there.
    const key = clean.toLowerCase();
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/').toLowerCase();
      if (files.has(ancestor)) refuse(`${clean} sits inside a file`);
      dirs.add(ancestor);
    }
    if (listed.has(key) || (type === '0' ? dirs.has(key) : files.has(key))) refuse(`${clean} appears twice, or as both a file and a directory`);
    listed.add(key);
    (type === '0' ? files : dirs).add(key);
    if (entries.length >= MAX_ENTRIES) refuse(`more than ${MAX_ENTRIES} entries`);
    const dataAt = at + 512;
    if (dataAt + size > tar.length) refuse(`${clean} is cut off (truncated)`);
    entries.push({ path: clean, type, executable: (octal(h, 100, 8, 'mode') & 0o111) !== 0, data: tar.subarray(dataAt, dataAt + size) });
    at = dataAt + Math.ceil(size / 512) * 512;
  }

  // Pass two: write, into a directory that did not exist a moment ago. Files are created exclusively (never over anything),
  // and no symlink is ever made, so no path can lead outside it.
  fs.mkdirSync(dest, { mode: 0o755 });
  const root = fs.realpathSync(dest);
  for (const e of entries) {
    const target = path.join(root, ...e.path.split('/'));
    const rel = path.relative(root, target);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) refuse(`${e.path} leaves the install directory`);
    if (e.type === '5') {
      fs.mkdirSync(target, { recursive: true, mode: 0o755 });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.writeFileSync(target, e.data, { flag: 'wx' });
    fs.chmodSync(target, e.executable ? 0o755 : 0o644);
  }

  for (const need of REQUIRED) if (!fs.statSync(path.join(root, need), { throwIfNoEntry: false })?.isFile()) refuse(`the release has no ${need}`);
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(root, 'release-source.json'), 'utf8'));
  } catch {
    refuse('release-source.json is not valid JSON');
  }
  // What the release's own code will insist on, checked now: a release the CLI would refuse must not become `current`.
  const KEYS = ['metadataVersion', 'sourceSha', 'repository', 'version', 'releaseJsonSha256'];
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta) || Object.keys(meta).sort().join() !== [...KEYS].sort().join()) refuse('release-source.json does not have exactly the fields this installer knows');
  if (meta.metadataVersion !== 1) refuse('release-source.json is a newer format than this installer reads');
  if (typeof meta.sourceSha !== 'string' || !/^[0-9a-f]{40}$/.test(meta.sourceSha)) refuse('release-source.json has no full source commit SHA');
  if (meta.repository !== null && (typeof meta.repository !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(meta.repository))) refuse('release-source.json names a repository that is not owner/name');
  if (typeof meta.version !== 'string' || meta.version === '') refuse('release-source.json has no release version');
  const manifestText = fs.readFileSync(path.join(root, 'release.json'));
  if (meta.releaseJsonSha256 !== sha256(manifestText)) refuse('release.json is not the manifest release-source.json was built for');
  let manifest;
  try {
    manifest = JSON.parse(manifestText.toString('utf8'));
  } catch {
    refuse('release.json is not valid JSON');
  }
  if (manifest?.manifestVersion !== 1 || typeof manifest.minimumNode !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.minimumNode)) refuse('release.json is not a manifest this installer can use (manifestVersion 1 and a minimumNode)');
  // The Node this runs on against the one the release says it needs: a release that would refuse to start here must not
  // replace one that works. (factory.mjs checks again, with the same rule, before any CLI source runs.)
  const have = process.versions.node.split('.').map(Number);
  const want = manifest.minimumNode.split('.').map(Number);
  const older = [0, 1, 2].some((i) => have.slice(0, i).every((n, j) => n === want[j]) && have[i] !== want[i] && have[i] < want[i]);
  if (older) refuse(`this release needs Node ${manifest.minimumNode} or newer, and this is Node ${process.versions.node}`);
  process.stdout.write(`${meta.sourceSha} ${actual}\n`);
}

try {
  main(...process.argv.slice(2));
} catch (err) {
  console.error(`Refusing this release: ${err instanceof Refused ? err.message : `unexpected ${err instanceof Error ? err.message : String(err)}`}`);
  process.exit(1);
}
FACTORY_EXTRACT_JS
  read -r factory_sha factory_sum < "$factory_install_tmp/extracted"

  # The tag is a name; the commit it names is what the callers will pin. A release whose archive was built from some other
  # commit than its tag points at is a mistake or a substitution: stop. (GitHub's API answers with the bare SHA for this Accept.)
  local factory_tagged
  if ! factory_tagged=$(curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 60 -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/$factory_source/commits/$factory_tag"); then
    echo "Could not confirm which commit $factory_tag is in $factory_source (GitHub's API did not answer). Nothing was installed; try again in a few minutes." >&2
    return 1
  fi
  if [ "$factory_tagged" != "$factory_sha" ]; then
    echo "The release archive was built from $factory_sha, but $factory_tag is $factory_tagged in $factory_source. Nothing was installed." >&2
    return 1
  fi

  # Into place: a release directory named by its commit and archive digest never exists half-made (it is renamed in whole,
  # on one filesystem), and `current` is repointed by renaming a symlink over it, which replaces it in one step.
  local factory_release="$factory_home/releases/$factory_sha-${factory_sum:0:12}"
  if [ ! -d "$factory_release" ]; then
    factory_rename "$factory_install_staging/tree" "$factory_release" || [ -d "$factory_release" ] || { echo 'Could not move the release into place. Nothing was installed.' >&2; return 1; }
  fi
  ln -s "releases/${factory_release##*/}" "$factory_home/.current.$$"
  factory_rename "$factory_home/.current.$$" "$factory_home/current" || { rm -f "$factory_home/.current.$$"; echo 'Could not switch to the new release. The previous installation is unchanged.' >&2; return 1; }
  echo "Installed release $factory_tag (commit $factory_sha) at $factory_release" >&2

  if [ "$factory_doctor" = 1 ]; then
    node --no-warnings "$factory_release/factory.mjs" doctor --repo "$factory_repo" --factory "$factory_source"
  else
    local factory_args=(--project "$factory_project" --factory "$factory_source")
    if [ -n "$factory_repo" ]; then factory_args+=(--repo "$factory_repo"); fi
    node --no-warnings "$factory_release/factory.mjs" wizard "${factory_args[@]}" <&3 >&3
  fi
}

# One download: https only (redirects included), a size cap, time limits, and no output unless the server says 2xx.
factory_fetch() {
  if ! curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 20 --max-time 300 --max-filesize "$3" -o "$2" "$1"; then
    echo "Could not download $1. Nothing was installed; any previous installation is unchanged." >&2
    return 1
  fi
}

# rename(2), which `mv` is not: moving onto an existing directory or onto a symlink to one puts the source inside it. This
# fails instead, and replaces an existing symlink in one step.
factory_rename() {
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"
}

factory_install "$@"
