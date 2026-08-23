import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaceManager } from '../workspace-manager/index.ts';
import { createToolGateway } from './index.ts';

test('existing files require a fresh read before write', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fresh-write-'));
  const root = join(directory, 'workspace');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'a.ts'), 'one', 'utf8');
  const manager = createWorkspaceManager({
    projectId: 'test-project', rootDir: root,
    initialTree: [{ id: 'file-a', name: 'a.ts', type: 'file' }],
  });
  const gateway = createToolGateway(manager);
  try {
    await assert.rejects(() => gateway.writeFile('a.ts', 'two'), /read-before-write/);
    await gateway.readFile('a.ts');
    await writeFile(join(root, 'a.ts'), 'external change', 'utf8');
    await assert.rejects(() => gateway.writeFile('a.ts', 'two'), /changed after read/);
    await gateway.readFile('a.ts');
    const result = await gateway.writeFile('a.ts', 'two') as { ok?: boolean };
    assert.equal(result.ok, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
