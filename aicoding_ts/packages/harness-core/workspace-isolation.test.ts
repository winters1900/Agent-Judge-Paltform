import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createIsolatedWorkspaceCopy } from './workspace-isolation.ts';

test('Attempt copy is independent and excludes generated dependency directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-isolation-'));
  const source = join(root, 'source');
  const attempts = join(root, 'attempts');
  await mkdir(join(source, 'src'), { recursive: true });
  await mkdir(join(source, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(source, 'src', 'a.ts'), 'source', 'utf8');
  await writeFile(join(source, 'node_modules', 'pkg', 'index.js'), 'generated', 'utf8');
  try {
    const isolated = await createIsolatedWorkspaceCopy({ sourceRoot: source, attemptsRoot: attempts, attemptId: 'attempt_test' });
    await writeFile(join(isolated.workspaceRoot, 'src', 'a.ts'), 'attempt', 'utf8');
    assert.equal(await readFile(join(source, 'src', 'a.ts'), 'utf8'), 'source');
    await assert.rejects(readFile(join(isolated.workspaceRoot, 'node_modules', 'pkg', 'index.js'), 'utf8'));
    assert.equal(isolated.files, 1);
    await isolated.cleanup();
    await assert.rejects(readFile(join(isolated.workspaceRoot, 'src', 'a.ts'), 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
