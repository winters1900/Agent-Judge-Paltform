import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarnessEventStore } from './event-store.ts';
import { createHarnessRuntime } from './runtime.ts';
import { validateRunSpec } from './runtime.ts';

test('RunSpec rejects persisted raw secrets and allows secret references', () => {
  assert.throws(
    () => validateRunSpec({
      profile: 'native', input: { prompt: 'test' }, model: { api_key: 'must-not-persist' },
    }),
    /must use secretRef/,
  );
  assert.doesNotThrow(() => validateRunSpec({
    profile: 'native', input: { prompt: 'test' }, model: { secretRef: 'deepseek/main' },
  }));
});

test('runtime binds runs to the active project and protects terminal state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-runtime-'));
  const eventStore = createHarnessEventStore(join(directory, 'events.sqlite'));
  const now = new Date().toISOString();
  const runtime = createHarnessRuntime({
    projectId: 'active-project',
    modelName: 'test-model',
    providerName: 'test-provider',
    eventStore,
    sessionStore: {
      createSession: async () => ({ sessionId: 'session-1234567890123' }),
      loadSession: async () => ({ sessionId: 'session-1234567890123', messages: [], taskSummaries: [] }),
    },
    agentCore: {
      runTask: async () => ({
        taskId: 'task', prompt: 'test', startedAt: now, completedAt: now, status: 'completed',
        summary: 'done', toolsUsed: [], filesModified: [],
      }),
    },
  });

  try {
    await assert.rejects(
      runtime.startRun({ profile: 'native', projectId: 'other-project', input: { prompt: 'test' } }),
      /does not match the active workspace/,
    );
    await assert.rejects(
      runtime.startRun({ profile: 'native', input: { prompt: 'test' }, model: { name: 'mislabelled-model' } }),
      /Per-run model override is not implemented/,
    );
    await assert.rejects(
      runtime.startRun({ profile: 'native', input: { prompt: 'test' }, model: { provider: 'mislabelled-provider' } }),
      /Per-run provider override is not implemented/,
    );
    const run = await runtime.startRun({ profile: 'native', input: { prompt: 'test' } });
    for (let attempt = 0; attempt < 20 && runtime.getRun(run.runId)?.status !== 'completed'; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(runtime.getRun(run.runId)?.projectId, 'active-project');
    assert.equal(runtime.getRun(run.runId)?.status, 'completed');
    assert.deepEqual(runtime.listEvents(run.runId).map((event) => event.type), [
      'run.created', 'run.started', 'checkpoint.created', 'run.completed',
    ]);
    assert.throws(() => runtime.cancel(run.runId), /already terminal/);
    assert.throws(
      () => runtime.postInbox(run.runId, { kind: 'steer', content: 'change course' }),
      /terminal run/,
    );
  } finally {
    eventStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('run-scoped tool and MCP declarations fail closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-capabilities-'));
  const eventStore = createHarnessEventStore(join(directory, 'events.sqlite'));
  const decisions: Array<{ decision: string; reason?: string }> = [];
  const now = new Date().toISOString();
  const runtime = createHarnessRuntime({
    modelName: 'test-model', eventStore,
    sessionStore: {
      createSession: async () => ({ sessionId: 'session-1234567890123' }),
      loadSession: async () => ({ sessionId: 'session-1234567890123', messages: [], taskSummaries: [] }),
    },
    agentCore: {
      runTask: async (_sessionId, _prompt, _selectedFile, _onEvent, hooks) => {
        const onToolUse = hooks.onToolUse as (request: Record<string, unknown>) => Promise<{ decision: string; reason?: string }>;
        decisions.push(await onToolUse({ tool: 'write_file', args: { path: 'a.ts' }, writeTool: true, destructive: false, network: false }));
        decisions.push(await onToolUse({ tool: 'mcp__private_server__fetch', args: {}, writeTool: false, destructive: false, network: true }));
        return {
          taskId: 'task', prompt: 'test', startedAt: now, completedAt: now, status: 'completed',
          summary: 'done', toolsUsed: [], filesModified: [],
        };
      },
    },
  });

  try {
    const run = await runtime.startRun({
      profile: 'native', input: { prompt: 'test' }, tools: ['Read', 'mcp__private_server__fetch'],
    });
    for (let attempt = 0; attempt < 20 && runtime.getRun(run.runId)?.status !== 'completed'; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(decisions, [
      { decision: 'deny', reason: 'run_spec.tools' },
      { decision: 'deny', reason: 'run_spec.mcp' },
    ]);
  } finally {
    eventStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('runtime executes and rewinds through an isolated Run scope', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-scope-'));
  const eventStore = createHarnessEventStore(join(directory, 'events.sqlite'));
  const now = new Date().toISOString();
  let restored = false;
  const completedSummary = {
    taskId: 'scoped-task', prompt: 'test', startedAt: now, completedAt: now, status: 'completed' as const,
    summary: 'scoped', toolsUsed: [], filesModified: [],
  };
  const runtime = createHarnessRuntime({
    modelName: 'test-model', eventStore,
    sessionStore: {
      createSession: async () => ({ sessionId: 'session-1234567890123' }),
      loadSession: async () => ({ sessionId: 'session-1234567890123', messages: [], taskSummaries: [] }),
    },
    agentCore: { runTask: async () => { throw new Error('global core must not run'); } },
    createRunScope: async () => ({
      agentCore: { runTask: async () => completedSummary },
      checkpointProvider: {
        createSnapshot: async () => ({ snapshot: { id: 'v1' } }),
        restoreSnapshot: async (snapshotId) => { assert.equal(snapshotId, 'v1'); restored = true; },
      },
      eventPayload: { isolation: 'copy', artifactPath: 'attempts/test/workspace' },
    }),
  });

  try {
    const run = await runtime.startRun({ profile: 'native', input: { prompt: 'test' }, workspace: { isolation: 'copy' } });
    for (let attempt = 0; attempt < 20 && runtime.getRun(run.runId)?.status !== 'completed'; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(runtime.getRun(run.runId)?.status, 'completed');
    assert.ok(runtime.listEvents(run.runId).some((event) => event.type === 'workspace.isolated'));
    await runtime.rewind(run.runId, 'code');
    assert.equal(restored, true);
  } finally {
    eventStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('runtime normalizes legacy agent events and projects terminal output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-projection-'));
  const eventStore = createHarnessEventStore(join(directory, 'events.sqlite'));
  const now = new Date().toISOString();
  const result = {
    taskId: 'projection-task', prompt: 'test', startedAt: now, completedAt: now, status: 'completed' as const,
    summary: 'projected answer', toolsUsed: ['read_file'], filesModified: [],
  };
  const runtime = createHarnessRuntime({
    modelName: 'test-model', eventStore,
    sessionStore: {
      createSession: async () => ({ sessionId: 'session-1234567890123' }),
      loadSession: async () => ({ sessionId: 'session-1234567890123', messages: [], taskSummaries: [] }),
    },
    agentCore: {
      runTask: async (_sessionId, _prompt, _selectedFile, onEvent) => {
        onEvent({ type: 'tool', tool: 'read_file', summary: 'read fixture', detail: 'fixture result' });
        onEvent({
          type: 'result', result,
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        });
        return result;
      },
    },
  });

  try {
    const run = await runtime.startRun({ profile: 'native', input: { prompt: 'test' } });
    for (let attempt = 0; attempt < 20 && runtime.getRun(run.runId)?.status !== 'completed'; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const toolEvent = runtime.listEvents(run.runId).find((event) => event.type === 'tool.completed');
    assert.equal(toolEvent?.payload.toolName, 'read_file');
    assert.equal(toolEvent?.payload.success, true);
    const projection = runtime.getRunProjection(run.runId);
    assert.equal(projection?.output, 'projected answer');
    assert.deepEqual(projection?.result, result);
    assert.deepEqual(projection?.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    assert.equal(projection?.lastSequence, 6);
  } finally {
    eventStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});
