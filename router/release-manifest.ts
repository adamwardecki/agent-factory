// What a factory release says about itself, in release.json at its root: the contract the installer, the upgrade
// command and doctor read before they move a repository to it. This is the one type and the one validator; every
// consumer imports them from here (cli/release.ts of the install plan, the packaging script). The validator fails
// closed: an unknown field, an unknown manifest version or a malformed value is an error, never a guess.
//
//   callerInterface     the caller workflows' interface (inputs and secrets) the release speaks.
//   stateReadVersions   the signed state versions the release reads; stateWriteVersion is the one it writes, and is
//                       always one of the ones it reads.
//   outputVersions      the stage output contract versions the publish job accepts.
//   configVersions      the .github/factory.json versions the router accepts.
//   capabilities        named behaviours a release adds that an upgrade or a doctor check may require, e.g.
//                       `fresh-control`: every mutation re-reads the signed control record and the installed pins.
//   callers             the caller workflow files the installer writes into a repository.

import { isRecord } from './util.ts';

export class ReleaseManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseManifestError';
  }
}

export type ReleaseManifest = {
  manifestVersion: 1;
  version: string;
  minimumNode: string;
  configVersions: number[];
  callerInterface: number;
  stateReadVersions: number[];
  stateWriteVersion: number;
  outputVersions: number[];
  capabilities: string[];
  callers: string[];
};

export const MANIFEST_FIELDS = ['manifestVersion', 'version', 'minimumNode', 'configVersions', 'callerInterface', 'stateReadVersions', 'stateWriteVersion', 'outputVersions', 'capabilities', 'callers'] as const;
const FIELDS = MANIFEST_FIELDS;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const NODE = /^\d+\.\d+\.\d+$/;
const CAPABILITY = /^[a-z][a-z0-9-]{0,63}$/;
const CALLER_FILE = /^factory-[a-z]+(?:-[a-z]+)*\.yml$/;
// The same patterns, for schemas/release.schema.json: a test holds the schema to these sources, so the two cannot drift.
export const MANIFEST_PATTERNS = { version: VERSION, node: NODE, capability: CAPABILITY, callerFile: CALLER_FILE };

const fail = (field: string, why: string): never => {
  throw new ReleaseManifestError(`release manifest: ${field} ${why}`);
};

function version(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return fail(field, 'must be a positive whole number');
  return v;
}

function versions(v: unknown, field: string): number[] {
  if (!Array.isArray(v) || v.length === 0) return fail(field, 'must be a non-empty list of positive whole numbers');
  const out = v.map((x) => version(x, field));
  if (new Set(out).size !== out.length) fail(field, 'must not repeat a version');
  return out;
}

function names(v: unknown, field: string, shape: RegExp, minimum: number): string[] {
  if (!Array.isArray(v) || v.length < minimum) return fail(field, minimum > 0 ? 'must be a non-empty list' : 'must be a list');
  const out = v.map((x) => (typeof x === 'string' && shape.test(x) ? x : fail(field, `has an invalid entry ${JSON.stringify(x)}`)));
  if (new Set(out).size !== out.length) fail(field, 'must not repeat an entry');
  return out;
}

export function parseReleaseManifest(raw: unknown): ReleaseManifest {
  if (!isRecord(raw)) return fail('the file', 'must be a JSON object');
  for (const k of Object.keys(raw)) if (!(FIELDS as readonly string[]).includes(k)) fail(k, 'is not a field this reader knows (a newer manifest format?)');
  for (const k of FIELDS) if (!(k in raw)) fail(k, 'is missing');
  if (raw.manifestVersion !== 1) return fail('manifestVersion', `${JSON.stringify(raw.manifestVersion)} is not supported (expected 1)`);
  if (typeof raw.version !== 'string' || !VERSION.test(raw.version)) return fail('version', 'must be a short release label such as 1.0.0-bridge.1');
  if (typeof raw.minimumNode !== 'string' || !NODE.test(raw.minimumNode)) return fail('minimumNode', 'must be a version such as 22.18.0');
  const stateReadVersions = versions(raw.stateReadVersions, 'stateReadVersions');
  const stateWriteVersion = version(raw.stateWriteVersion, 'stateWriteVersion');
  if (!stateReadVersions.includes(stateWriteVersion)) fail('stateWriteVersion', 'must be one of stateReadVersions: a release reads what it writes');
  return {
    manifestVersion: 1,
    version: raw.version,
    minimumNode: raw.minimumNode,
    configVersions: versions(raw.configVersions, 'configVersions'),
    callerInterface: version(raw.callerInterface, 'callerInterface'),
    stateReadVersions,
    stateWriteVersion,
    outputVersions: versions(raw.outputVersions, 'outputVersions'),
    capabilities: names(raw.capabilities, 'capabilities', CAPABILITY, 0),
    callers: names(raw.callers, 'callers', CALLER_FILE, 1),
  };
}

// The manifest from the text of a release.json.
export function readReleaseManifest(text: string): ReleaseManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReleaseManifestError('release manifest: the file is not valid JSON');
  }
  return parseReleaseManifest(raw);
}
