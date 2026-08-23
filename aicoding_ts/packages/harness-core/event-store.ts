import { DatabaseSync } from 'node:sqlite';
import { createUuidV7 } from './ids.ts';
import type { HarnessEventV1, HarnessRunSpec, RunAttempt, RunStatus } from './types.ts';

type EventIdentity = Pick<HarnessEventV1, 'projectId' | 'sessionId' | 'runId' | 'attemptId'>;
type EventListener = (event: HarnessEventV1) => void;

function asRun(row: Record<string, unknown> | undefined): RunAttempt | null {
  if (!row) return null;
  return {
    runId: String(row.run_id),
    attemptId: String(row.attempt_id),
    projectId: String(row.project_id),
    sessionId: String(row.session_id),
    status: String(row.status) as RunStatus,
    spec: JSON.parse(String(row.spec_json)) as HarnessRunSpec,
    configHash: String(row.config_hash),
    ...(row.parent_attempt_id ? { parentAttemptId: String(row.parent_attempt_id) } : {}),
    ...(row.termination_reason ? { terminationReason: String(row.termination_reason) } : {}),
    createdAt: String(row.created_at),
    ...(row.started_at ? { startedAt: String(row.started_at) } : {}),
    ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  };
}

function asEvent(row: Record<string, unknown>): HarnessEventV1 {
  return JSON.parse(String(row.event_json)) as HarnessEventV1;
}

export function createHarnessEventStore(databasePath: string) {
  const database = new DatabaseSync(databasePath);
  const listeners = new Map<string, Set<EventListener>>();
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS harness_runs (
      run_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      config_hash TEXT NOT NULL,
      parent_attempt_id TEXT,
      termination_reason TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT
    );
    CREATE TABLE IF NOT EXISTS harness_events (
      run_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      event_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence),
      FOREIGN KEY (run_id) REFERENCES harness_runs(run_id)
    );
    CREATE TABLE IF NOT EXISTS claude_workspace_trust (
      project_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      config_hash TEXT NOT NULL,
      trusted_at TEXT NOT NULL,
      PRIMARY KEY (project_id, workspace_root)
    );
    CREATE TABLE IF NOT EXISTS harness_approvals (
      approval_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      request_json TEXT NOT NULL,
      status TEXT NOT NULL,
      decision_json TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      FOREIGN KEY (run_id) REFERENCES harness_runs(run_id)
    );
  `);

  function createRun(run: RunAttempt) {
    database.prepare(`INSERT INTO harness_runs
      (run_id, attempt_id, project_id, session_id, status, spec_json, config_hash, parent_attempt_id, termination_reason, created_at, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(run.runId, run.attemptId, run.projectId, run.sessionId, run.status, JSON.stringify(run.spec), run.configHash,
        run.parentAttemptId ?? null, run.terminationReason ?? null, run.createdAt, run.startedAt ?? null, run.endedAt ?? null);
  }

  function getRun(runId: string): RunAttempt | null {
    return asRun(database.prepare('SELECT * FROM harness_runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined);
  }

  function listRunsByStatus(statuses: RunStatus[]): RunAttempt[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    return (database.prepare(`SELECT * FROM harness_runs WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses) as Array<Record<string, unknown>>).map((row) => asRun(row)).filter((run): run is RunAttempt => run !== null);
  }

  function listRuns(limit = 100): RunAttempt[] {
    const boundedLimit = Math.min(500, Math.max(1, Math.trunc(limit) || 100));
    return (database.prepare('SELECT * FROM harness_runs ORDER BY created_at DESC LIMIT ?')
      .all(boundedLimit) as Array<Record<string, unknown>>)
      .map((row) => asRun(row))
      .filter((run): run is RunAttempt => run !== null);
  }

  function updateRun(runId: string, status: RunStatus, options: { reason?: string; startedAt?: string; endedAt?: string } = {}) {
    database.prepare(`UPDATE harness_runs SET status = ?, termination_reason = COALESCE(?, termination_reason),
      started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at) WHERE run_id = ?`)
      .run(status, options.reason ?? null, options.startedAt ?? null, options.endedAt ?? null, runId);
    return getRun(runId);
  }

  function appendEvent(identity: EventIdentity, type: string, payload: Record<string, unknown> = {}): HarnessEventV1 {
    database.exec('BEGIN IMMEDIATE');
    let event: HarnessEventV1;
    try {
      const row = database.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM harness_events WHERE run_id = ?')
        .get(identity.runId) as { sequence?: number } | undefined;
      event = {
        schemaVersion: '1.0',
        id: createUuidV7(),
        sequence: Number(row?.sequence ?? 0) + 1,
        timestamp: new Date().toISOString(),
        type,
        ...identity,
        payload,
      };
      database.prepare('INSERT INTO harness_events (run_id, sequence, event_id, event_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(identity.runId, event.sequence, event.id, JSON.stringify(event), event.timestamp);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    for (const listener of listeners.get(identity.runId) ?? []) listener(event);
    return event;
  }

  function listEvents(runId: string, after = 0, limit = 1000): HarnessEventV1[] {
    return (database.prepare('SELECT event_json FROM harness_events WHERE run_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?')
      .all(runId, Math.max(0, after), Math.min(5000, Math.max(1, limit))) as Array<Record<string, unknown>>).map(asEvent);
  }

  function subscribe(runId: string, listener: EventListener) {
    const group = listeners.get(runId) ?? new Set<EventListener>();
    group.add(listener);
    listeners.set(runId, group);
    return () => {
      group.delete(listener);
      if (group.size === 0) listeners.delete(runId);
    };
  }

  function trustWorkspace(projectId: string, workspaceRoot: string, configHash: string) {
    const trustedAt = new Date().toISOString();
    database.prepare(`INSERT INTO claude_workspace_trust (project_id, workspace_root, config_hash, trusted_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(project_id, workspace_root) DO UPDATE SET config_hash = excluded.config_hash, trusted_at = excluded.trusted_at`)
      .run(projectId, workspaceRoot, configHash, trustedAt);
    return { projectId, workspaceRoot, configHash, trustedAt };
  }

  function getWorkspaceTrust(projectId: string, workspaceRoot: string) {
    return database.prepare('SELECT config_hash AS configHash, trusted_at AS trustedAt FROM claude_workspace_trust WHERE project_id = ? AND workspace_root = ?')
      .get(projectId, workspaceRoot) as { configHash: string; trustedAt: string } | undefined;
  }

  function revokeWorkspaceTrust(projectId: string, workspaceRoot: string) {
    return Number(database.prepare('DELETE FROM claude_workspace_trust WHERE project_id = ? AND workspace_root = ?').run(projectId, workspaceRoot).changes) > 0;
  }

  function createApproval(approvalId: string, runId: string, kind: string, request: Record<string, unknown>) {
    const createdAt = new Date().toISOString();
    database.prepare(`INSERT INTO harness_approvals (approval_id, run_id, kind, request_json, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?)`)
      .run(approvalId, runId, kind, JSON.stringify(request), createdAt);
    return { approvalId, runId, kind, request, status: 'pending', createdAt };
  }

  function getApproval(approvalId: string) {
    const row = database.prepare('SELECT * FROM harness_approvals WHERE approval_id = ?').get(approvalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      approvalId: String(row.approval_id), runId: String(row.run_id), kind: String(row.kind), status: String(row.status),
      request: JSON.parse(String(row.request_json)) as Record<string, unknown>,
      decision: row.decision_json ? JSON.parse(String(row.decision_json)) as Record<string, unknown> : null,
      createdAt: String(row.created_at), resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  function resolveApproval(approvalId: string, decision: Record<string, unknown>) {
    const resolvedAt = new Date().toISOString();
    const result = database.prepare(`UPDATE harness_approvals SET status = 'resolved', decision_json = ?, resolved_at = ?
      WHERE approval_id = ? AND status = 'pending'`).run(JSON.stringify(decision), resolvedAt, approvalId);
    if (Number(result.changes) === 0) throw new Error(`Approval not found or already resolved: ${approvalId}`);
    return getApproval(approvalId);
  }

  function expireApproval(approvalId: string, reason: string) {
    const resolvedAt = new Date().toISOString();
    const result = database.prepare(`UPDATE harness_approvals SET status = 'expired', decision_json = ?, resolved_at = ?
      WHERE approval_id = ? AND status = 'pending'`).run(JSON.stringify({ decision: 'deny', reason }), resolvedAt, approvalId);
    return Number(result.changes) > 0 ? getApproval(approvalId) : null;
  }

  function expirePendingApprovals(runId: string, reason: string) {
    const resolvedAt = new Date().toISOString();
    return Number(database.prepare(`UPDATE harness_approvals SET status = 'expired', decision_json = ?, resolved_at = ?
      WHERE run_id = ? AND status = 'pending'`).run(JSON.stringify({ decision: 'deny', reason }), resolvedAt, runId).changes);
  }

  function recoverIncompleteRuns(reason = 'runtime_restarted') {
    const recovered: RunAttempt[] = [];
    for (const run of listRunsByStatus(['queued', 'running', 'waiting_approval'])) {
      const endedAt = new Date().toISOString();
      expirePendingApprovals(run.runId, reason);
      const updated = updateRun(run.runId, 'failed', { reason, endedAt });
      appendEvent(run, 'run.failed', { reason, recovered: true });
      if (updated) recovered.push(updated);
    }
    return recovered;
  }

  return {
    createRun, getRun, listRuns, listRunsByStatus, updateRun, appendEvent, listEvents, subscribe,
    trustWorkspace, getWorkspaceTrust, revokeWorkspaceTrust,
    createApproval, getApproval, resolveApproval, expireApproval, expirePendingApprovals, recoverIncompleteRuns,
    close: () => database.close(),
  };
}

export type HarnessEventStore = ReturnType<typeof createHarnessEventStore>;
