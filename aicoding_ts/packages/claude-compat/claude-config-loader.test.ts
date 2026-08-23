import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildClaudeInstructions, buildClaudePermissionLayers, createClaudeConfigLoader } from './index.ts';

test('discovers Claude project configuration and invalidates trust on hash changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'claude-config-'));
  const trust = new Map<string, { configHash: string; trustedAt: string }>();
  const trustStore = {
    getWorkspaceTrust: (_projectId: string, workspaceRoot: string) => trust.get(workspaceRoot),
    trustWorkspace: (_projectId: string, workspaceRoot: string, configHash: string) => {
      const value = { configHash, trustedAt: new Date().toISOString() }; trust.set(workspaceRoot, value); return value;
    },
    revokeWorkspaceTrust: (_projectId: string, workspaceRoot: string) => trust.delete(workspaceRoot),
  };
  try {
    await mkdir(join(root, '.claude', 'rules'), { recursive: true });
    await mkdir(join(root, '.claude', 'skills', 'verify'), { recursive: true });
    await mkdir(join(root, '.claude', 'agents'), { recursive: true });
    await writeFile(join(root, 'CLAUDE.md'), '# Project\n@docs.md\n', 'utf8');
    await writeFile(join(root, 'docs.md'), 'Use tests as evidence.', 'utf8');
    await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({
      permissions: { deny: ['Bash(rm *)'], allow: ['Read(*)'] }, hooks: {}, unknownField: true,
    }), 'utf8');
    await writeFile(join(root, '.claude', 'rules', 'typescript.md'), '---\npaths: ["src/**/*.ts"]\n---\nUse strict TypeScript.', 'utf8');
    await writeFile(join(root, '.claude', 'skills', 'verify', 'SKILL.md'), '---\nname: verify\ndescription: Verify changes\nallowed-tools: [read_file]\n---\nRun tests.', 'utf8');
    await writeFile(join(root, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\nallowed-tools: [read_file]\n---\nReview.', 'utf8');
    await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'node' } } }), 'utf8');

    const loader = createClaudeConfigLoader({ projectId: 'project', workspaceRoot: root, trustStore });
    const first = await loader.load();
    assert.equal(first.report.trusted, false);
    assert.equal(first.report.trustRequired, true);
    assert.equal(first.skills[0]?.name, 'verify');
    assert.match(buildClaudeInstructions(first, 'src/lib/a.ts'), /Use strict TypeScript/);
    assert.match(buildClaudeInstructions(first, 'src/a.ts'), /Use strict TypeScript/);
    assert.deepEqual(buildClaudePermissionLayers(first), [{ deny: ['Bash(rm *)'], ask: [], allow: ['Read(*)'] }]);
    assert.ok(first.report.unsupported.some((item) => item.kind === 'settings.unknownField'));
    assert.ok(first.report.unsupported.some((item) => item.kind === 'settings.hooks'));
    assert.ok(first.report.unsupported.some((item) => item.kind === 'agent'));
    assert.ok(first.report.unsupported.some((item) => item.kind === 'mcp'));
    assert.ok(first.report.translated.some((item) => item.kind === 'settings.permissions'));

    await loader.trust(first.report.configHash);
    assert.equal((await loader.load()).report.trusted, true);
    await writeFile(join(root, 'docs.md'), 'Changed instruction.', 'utf8');
    assert.equal((await loader.load()).report.trusted, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
