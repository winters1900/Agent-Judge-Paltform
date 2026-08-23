import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarnessEventStore } from './event-store.ts';
import type { RunAttempt } from './types.ts';

test('event ledger persists a monotonic, resumable sequence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-ledger-'));
  const store = createHarnessEventStore(join(directory, 'events.sqlite'));
  try {
    const run: RunAttempt = {
      runId: 'run-test', attemptId: 'attempt-test', projectId: 'project', sessionId: 'session-1234567890123',
      status: 'queued', spec: { profile: 'native', input: { prompt: 'test' } }, configHash: 'hash', createdAt: new Date().toISOString(),
    };
    store.createRun(run);
    store.appendEvent(run, 'run.created');
    store.appendEvent(run, 'run.started');
    store.appendEvent(run, 'run.completed');
    assert.deepEqual(store.listEvents(run.runId).map((event) => event.sequence), [1, 2, 3]);
    assert.deepEqual(store.listEvents(run.runId, 1).map((event) => event.type), ['run.started', 'run.completed']);
    assert.deepEqual(store.listRuns(10).map((item) => item.runId), ['run-test']);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('startup recovery fails incomplete runs and expires orphan approvals', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-recovery-'));
  const databasePath = join(directory, 'events.sqlite');
  let store = createHarnessEventStore(databasePath);
  try {
    const run: RunAttempt = {
      runId: 'run-recovery', attemptId: 'attempt-recovery', projectId: 'project', sessionId: 'session-1234567890123',
      status: 'queued', spec: { profile: 'native', input: { prompt: 'test recovery' } }, configHash: 'hash', createdAt: new Date().toISOString(),
    };
    store.createRun(run);
    store.updateRun(run.runId, 'waiting_approval', { startedAt: new Date().toISOString() });
    store.createApproval('approval-recovery', run.runId, 'tool', { tool: 'Write' });
    store.close();

    store = createHarnessEventStore(databasePath);
    const recovered = store.recoverIncompleteRuns();
    assert.equal(recovered.length, 1);
    assert.equal(store.getRun(run.runId)?.status, 'failed');
    assert.equal(store.getRun(run.runId)?.terminationReason, 'runtime_restarted');
    assert.equal(store.getApproval('approval-recovery')?.status, 'expired');
    assert.deepEqual(store.listEvents(run.runId).map((event) => event.type), ['run.failed']);
    assert.equal(store.recoverIncompleteRuns().length, 0);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
