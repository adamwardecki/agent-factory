#!/usr/bin/env node
// The entry point of a release: node --no-warnings factory.mjs <command> ...   (factory.mjs wizard ... is the guided install)
//
// This file is plain JavaScript on purpose. The CLI is TypeScript that Node runs directly, which only works on a Node new
// enough to strip types, and an older one would fail on the first import with an error that does not say why. So the
// version is checked here, against the minimumNode this release's own release.json declares, before any CLI source is
// loaded or executed. (install.sh checks first, with the same rule, before it downloads anything.)

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stop = (message) => {
  console.error(message);
  process.exit(1);
};

let minimum;
try {
  minimum = JSON.parse(readFileSync(join(here, 'release.json'), 'utf8')).minimumNode;
} catch {
  stop('This copy of the agent factory has no readable release.json, so it is not a complete release. Install it again with install.sh.');
}
const parts = (v) => String(v).split('.').map((n) => Number.parseInt(n, 10));
const at = (have, want) => {
  for (let i = 0; i < 3; i++) {
    if ((have[i] || 0) !== (want[i] || 0)) return (have[i] || 0) > (want[i] || 0);
  }
  return true;
};
const have = parts(process.versions.node);
// Node runs TypeScript without a flag from 22.18, and from 23.6 on the 23 line.
const strips = have[0] > 23 || (have[0] === 23 && have[1] >= 6) || (have[0] === 22 && at(have, [22, 18, 0]));
if (!/^\d+\.\d+\.\d+$/.test(String(minimum)) || !strips || !at(have, parts(minimum))) {
  stop(`The agent factory needs Node ${minimum} or newer to run its TypeScript directly (22.18+ on 22.x, 23.6+ on 23.x, or 24+); this is Node ${process.versions.node}. Install a newer Node and run it again.`);
}

const args = process.argv.slice(2);
const wizard = args[0] === 'wizard';
const target = join(here, 'cli', wizard ? 'wizard-main.ts' : 'factory.ts');
// The CLI files run their command when they are the script node was started with (cli/entry.ts), so this file stands
// in for the one it starts.
process.argv = [process.argv[0], target, ...(wizard ? args.slice(1) : args)];
// No top-level await: this file has to parse on a Node too old to run the CLI, so that it can say so.
import(pathToFileURL(target).href).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
