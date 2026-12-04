// The protocol an attempt runs under, fixed when the router enters the stage and stored in the attempt's signed state (version 3).
//
//   factorySha     the release that created the attempt: the commit of the reusable workflow the router ran from. Every job of the
//                  attempt (prepare, publish) must run from this same commit.
//   outputVersion  the stage output contract the agent is told to write and the publisher reads: 1 is Markdown, 2 the JSON sidecars of
//                  stage-output.ts. Never inferred from the files the agent wrote.
//   stateVersion   the version of the signed state the attempt was written in.
//
// A record without a protocol is a legacy record (state 1 or 2, written before attempts carried one). It maps to exactly one known
// behaviour, output contract 1, and its producing release is unknown: it is accepted only where that behaviour is still read, and it
// can never be said to match any release (`sameRelease` is false for an unknown one, so an unknown never equals another unknown).
// Everything else about the protocol arrives by one route: router state, then the trusted prepare outputs, then the publisher. An
// agent's files, and anything a dispatch carries, can set none of it.

import { readFileSync } from 'node:fs';
import { STATE_VERSION } from './config.ts';
import { type ReleaseManifest, readReleaseManifest } from './release-manifest.ts';
import { isRecord } from './util.ts';

export type OutputVersion = 1 | 2;
export type AttemptProtocol = { factorySha: string; outputVersion: OutputVersion; stateVersion: number };
// What a record that carries no protocol means: contract 1, written by a release nobody can name.
export type LegacyProtocol = { factorySha: null; outputVersion: 1; stateVersion: number };

// The output contract a new attempt of this release is started under: the newest the release writes. release.json's outputVersions
// must include it (tests/release-manifest.test.ts holds the two together).
export const OUTPUT_WRITE_VERSION: OutputVersion = 2;
const FULL_SHA = /^[0-9a-f]{40}$/;

export const legacyProtocol = (stateVersion: number): LegacyProtocol => ({ factorySha: null, outputVersion: 1, stateVersion });

// The protocol of an attempt the router starts now, from the commit it is running from. A commit that is not a full SHA cannot be
// compared with anything later, so no attempt is started under it.
export function newAttemptProtocol(factorySha: string): AttemptProtocol {
  if (!FULL_SHA.test(factorySha)) throw new Error(`the running factory commit ${JSON.stringify(factorySha.slice(0, 50))} is not a full commit SHA, so an attempt cannot be bound to it`);
  return { factorySha, outputVersion: OUTPUT_WRITE_VERSION, stateVersion: STATE_VERSION };
}

// The protocol as read from signed state. The three fixed fields must be present and valid; anything else is null, which a caller treats
// as an unreadable state (and the router then leaves the issue alone). Keys beyond the three are tolerated and dropped: a later patch
// of the same state version may add a field, and an unknown one does not make the three fixed ones mean anything else. A field whose
// meaning changes the fixed three needs a new state version, which this release refuses outright.
export function parseProtocol(raw: unknown): AttemptProtocol | null {
  if (!isRecord(raw)) return null;
  if (!['factorySha', 'outputVersion', 'stateVersion'].every((k) => Object.hasOwn(raw, k))) return null;
  const { factorySha, outputVersion, stateVersion } = raw;
  if (typeof factorySha !== 'string' || !FULL_SHA.test(factorySha)) return null;
  if (outputVersion !== 1 && outputVersion !== 2) return null;
  // Protocols exist from state 3 on; an attempt cannot claim an earlier state.
  if (typeof stateVersion !== 'number' || !Number.isSafeInteger(stateVersion) || stateVersion < 3) return null;
  return { factorySha, outputVersion, stateVersion };
}

// The attempt's protocol: the one its state carries, or the legacy meaning of a state that carries none. `recordVersion` is the
// version the state is written in (markers.ts versionFor), which for a legacy record is 1 or 2.
export const protocolOf = (state: { protocol?: AttemptProtocol }, recordVersion: number): AttemptProtocol | LegacyProtocol => state.protocol ?? legacyProtocol(recordVersion);

// Whether this release can read an attempt started under `attempt`: it understands the contract the agent writes and the state
// version the record is in. A legacy record is accepted only when it maps to contract 1, which every release that reads state 1 or
// 2 still does; an explicit protocol names a release, so one that does not is refused.
export function acceptProtocol(current: ReleaseManifest, attempt: AttemptProtocol | LegacyProtocol): boolean {
  if (!current.outputVersions.includes(attempt.outputVersion)) return false;
  if (!current.stateReadVersions.includes(attempt.stateVersion)) return false;
  if (attempt.factorySha === null) return attempt.outputVersion === 1 && attempt.stateVersion < 3;
  return FULL_SHA.test(attempt.factorySha) && attempt.stateVersion >= 3;
}

// Whether two commits are the same release. An unknown one (null, or anything but a full SHA) is the same as nothing.
export const sameRelease = (a: string | null, b: string | null): boolean => a !== null && b !== null && FULL_SHA.test(a) && FULL_SHA.test(b) && a === b;

// What a stage job knows about itself: the release it is running from and the contract it was told to use.
export type Running = { factorySha: string; outputVersion: OutputVersion };

// Why this run may not act for the attempt, or null. The run must use the contract the attempt was started under, run from the
// release that started it, and be one this release reads. Whoever calls it treats a reason as an incompatible release, not as a
// stale attempt: waiting does not cure it.
export function protocolProblem(protocol: AttemptProtocol | LegacyProtocol, ran: Running, manifest: ReleaseManifest): string | null {
  if (!acceptProtocol(manifest, protocol)) {
    return protocol.factorySha === null ? `the attempt has no protocol (a legacy record), and release ${manifest.version} does not run those` : `the attempt was started under output contract ${protocol.outputVersion} and state ${protocol.stateVersion}, which release ${manifest.version} does not read`;
  }
  if (protocol.outputVersion !== ran.outputVersion) return `the attempt was started under output contract ${protocol.outputVersion}, but this run was given ${ran.outputVersion}`;
  if (protocol.factorySha !== null && !sameRelease(protocol.factorySha, ran.factorySha)) return `the attempt was started by release ${protocol.factorySha}, but this run is ${JSON.stringify(ran.factorySha.slice(0, 40))}`;
  return null;
}

let current: ReleaseManifest | undefined;
// The release.json shipped beside this code: the checkout of the commit that is running. A manifest that cannot be read or is not valid
// throws, so nothing is decided on a guess about what this release reads.
export function currentRelease(): ReleaseManifest {
  current ??= readReleaseManifest(readFileSync(new URL('../release.json', import.meta.url), 'utf8'));
  return current;
}
