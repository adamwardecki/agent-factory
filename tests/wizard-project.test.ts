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
