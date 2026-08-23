import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertNoSymlinkEscape,
  normalizeRelativePath,
  resolveContainedPath,
} from './path-policy.ts';

test('normalizes a safe workspace-relative path', () => {
  assert.equal(normalizeRelativePath('src\\api//index.ts'), 'src/api/index.ts');
});

test('rejects traversal, absolute, UNC and ADS paths', () => {
  for (const value of ['../secret', 'src/../../secret', 'C:\\secret', '\\\\server\\share', 'file.txt:secret']) {
    assert.throws(() => normalizeRelativePath(value));
  }
});

test('resolves only paths contained by the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicoding-path-'));
  await mkdir(join(root, 'src'));
  assert.equal(resolveContainedPath(root, 'src/index.ts'), join(root, 'src', 'index.ts'));
});

test('rejects writes through a symlink that points outside', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aicoding-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'aicoding-outside-'));
  try {
    await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlink/junction creation is unavailable in this environment');
    return;
  }
  await assert.rejects(assertNoSymlinkEscape(root, join(root, 'link', 'file.txt')));
});
