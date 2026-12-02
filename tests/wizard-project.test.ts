import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectProject } from '../cli/wizard-project.ts';

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-project-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test('suggests only existing npm scripts and uses the project Node version', () => {
  const p = project({ 'package.json': JSON.stringify({ scripts: { test: 'vitest', lint: 'biome check .' } }), 'package-lock.json': '{}', '.nvmrc': '22.18.0\n' });
  try {
    assert.deepEqual(detectProject(p.dir), { node: '22.18.0', python: '', install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: '' });
  } finally { p.dispose(); }
});

test('does not invent npm commands for pnpm or absent scripts', () => {
  const p = project({ 'package.json': '{"packageManager":"pnpm@10.0.0","scripts":{"test":"vitest"}}', 'pnpm-lock.yaml': '' });
  try {
    const result = detectProject(p.dir);
    assert.equal(result.install, '');
    assert.equal(result.test, '');
  } finally { p.dispose(); }
});

test('invalid project metadata gives an actionable error', () => {
  const p = project({ 'package.json': '{bad' });
  try { assert.throws(() => detectProject(p.dir), /package.json/); } finally { p.dispose(); }
});

test('npm without a lockfile suggests npm install; missing scripts stay blank', () => {
  const p = project({ 'package.json': '{}' });
  try {
    const result = detectProject(p.dir);
    assert.equal(result.install, 'npm install');
    assert.equal(result.test, '');
  } finally { p.dispose(); }
});

test('a different target repository requires consent before reading local defaults', async () => {
  const { defaultsForRepository } = await import('../cli/wizard-project.ts');
  const p = project({ 'package.json': '{broken' });
  let asked = false;
  try {
    const result = await defaultsForRepository(p.dir, 'o/local', 'o/other', async () => { asked = true; return false; });
    assert.equal(asked, true);
    assert.equal(result.test, '');
    assert.equal(result.node, '');
  } finally { p.dispose(); }
});

test('two package managers\' lockfiles leave the commands to be chosen, never picked from the first file', () => {
  const p = project({ 'package.json': '{"scripts":{"test":"x"}}', 'package-lock.json': '{}', 'yarn.lock': '' });
  try {
    const result = detectProject(p.dir);
    assert.equal(result.install, '');
    assert.equal(result.test, '');
  } finally { p.dispose(); }
});

test('local suggestions the default branch contradicts are blanked, and the ones it supports are kept', async () => {
  const { reconcileDefaults } = await import('../cli/wizard-project.ts');
  const local = { node: '24.x', python: '', install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck' };
  const remote = { lockfiles: ['pnpm-lock.yaml'], packageJson: { valid: true, scripts: ['lint'], packageManager: 'pnpm@10.0.0' } };
  assert.deepEqual(reconcileDefaults(local, remote), { node: '24.x', python: '', install: '', test: '', lint: 'npm run lint', typecheck: '' });
  const same = { lockfiles: ['package-lock.json'], packageJson: { valid: true, scripts: ['test', 'lint', 'typecheck'], packageManager: null } };
  assert.deepEqual(reconcileDefaults(local, same), local);
  assert.deepEqual(reconcileDefaults(local, { lockfiles: [], packageJson: null }).test, 'npm test', 'no package.json at the root is not evidence about its scripts');
});
