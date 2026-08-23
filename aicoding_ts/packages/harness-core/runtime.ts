import { createHash } from 'node:crypto';
import type { AgentEvent, TaskSummary } from '../shared/types.ts';
import { DEFAULT_PROJECT_ID } from '../shared/index.ts';
import { createId } from './ids.ts';
import { createPluginKernel } from './plugin-kernel.ts';
import type { HarnessEventStore } from './event-store.ts';
import type { HarnessEventV1, HarnessInboxMessage, HarnessPlugin, HarnessRunSpec, RunAttempt } from './types.ts';
import { decidePermission, type PermissionMode, type PermissionRules } from '../claude-compat/permission-policy.ts';

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

type AgentCore = {
  runTask(
    sessionId: string,
    prompt: string,
    selectedFile: string | null,
    onEvent: (event: AgentEvent) => void,
    hooks: Record<string, unknown>,
    options?: { signal?: AbortSignal; systemPromptAppend?: string },
  ): Promise<TaskSummary>;
};

type SessionStore = {
  createSession(): Promise<{ sessionId: string }>;
  loadSession(sessionId: string): Promise<{ sessionId: string; messages?: unknown[]; taskSummaries?: unknown[] } | null>;
  rewindSession?(sessionId: string, messageCount: number, taskSummaryCount: number): Promise<unknown>;
};

type CheckpointProvider = {
  createSnapshot(name?: string, description?: string): Promise<{ snapshot?: { id?: string } }>;
  restoreSnapshot(snapshotId: string): Promise<unknown>;
};

type RunExecutionScope = {
  agentCore?: AgentCore;
  checkpointProvider?: CheckpointProvider;
  eventPayload?: Record<string, unknown>;
  retained?: boolean;
  dispose?(): Promise<void> | void;
};

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

export function hashRunSpec(spec: HarnessRunSpec): string {
  return createHash('sha256').update(JSON.stringify(stableValue(spec))).digest('hex');
}

const RAW_SECRET_KEYS = new Set(['apikey', 'token', 'accesstoken', 'secret', 'clientsecret', 'password', 'authorization', 'cookie']);

function assertNoRawSecrets(value: unknown, path = 'HarnessRunSpec'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoRawSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    if (normalized !== 'secretref' && RAW_SECRET_KEYS.has(normalized)) {
      throw new Error(`${path}.${key} must use secretRef; raw secrets are not accepted`);
    }
    assertNoRawSecrets(item, `${path}.${key}`);
  }
}

export function validateRunSpec(input: HarnessRunSpec): HarnessRunSpec {
  if (!input || typeof input !== 'object') throw new Error('HarnessRunSpec is required');
  if (!['native', 'claude-code', 'claude-sdk', 'legacy'].includes(input.profile)) throw new Error(`Unsupported Harness profile: ${String(input.profile)}`);
  if (!input.input?.prompt?.trim()) throw new Error('HarnessRunSpec.input.prompt is required');
  for (const [key, value] of Object.entries({
    model: input.model,
    mcp: input.mcp,
    workspace: input.workspace,
    sandbox: input.sandbox,
    metadata: input.metadata,
  })) {
    assertNoRawSecrets(value, `HarnessRunSpec.${key}`);
  }
  return JSON.parse(JSON.stringify(input)) as HarnessRunSpec;
}

function eventType(event: AgentEvent): string {
  if (event.type === 'chunk') return 'model.output.delta';
  if (event.type === 'tool') return 'tool.completed';
  if (event.type === 'confirm_request' || event.type === 'command_confirm_request') return 'approval.requested';
  if (event.type === 'result') return 'run.output';
  if (event.type === 'error') return 'run.error';
  if (event.type === 'plan') return 'agent.plan.created';
  if (event.type === 'task_status') return 'agent.status.changed';
  if (event.type === 'skill') return 'skill.lifecycle';
  return `legacy.${event.type}`;
}

function eventPayload(event: AgentEvent): Record<string, unknown> {
  const legacyEvent = event as unknown as Record<string, unknown>;
  if (event.type === 'chunk') return { text: event.chunk, legacyEvent };
  if (event.type === 'tool') {
    return {
      tool: event.tool,
      toolName: event.tool,
      ...(event.summary ? { summary: event.summary } : {}),
      ...(event.detail ? { output: event.detail } : {}),
      success: true,
      legacyEvent,
    };
  }
  if (event.type === 'result') {
    return {
      result: event.result,
      ...(event.usage ? { usage: event.usage } : {}),
      legacyEvent,
    };
  }
  if (event.type === 'error') return { message: event.message, reason: event.message, legacyEvent };
  const { type: _type, ...payload } = legacyEvent;
  return { ...payload, legacyEvent };
}

export function createHarnessRuntime(options: {
  agentCore: AgentCore;
  sessionStore: SessionStore;
  eventStore: HarnessEventStore;
  plugins?: HarnessPlugin[];
  modelName?: string;
  providerName?: string;
  projectId?: string;
  checkpointProvider?: CheckpointProvider;
  createRunScope?(run: RunAttempt): Promise<RunExecutionScope>;
}) {
  const controllers = new Map<string, AbortController>();
  const pendingApprovals = new Map<string, {
    run: RunAttempt;
    resolve: (decision: Record<string, unknown>) => void;
    cancel: (reason: string) => void;
  }>();
  const inboxes = new Map<string, HarnessInboxMessage[]>();
  const checkpointProviders = new Map<string, CheckpointProvider>();
  const kernel = createPluginKernel(options.plugins);

  function identity(run: RunAttempt) {
    return { projectId: run.projectId, sessionId: run.sessionId, runId: run.runId, attemptId: run.attemptId };
  }

  function emit(run: RunAttempt, type: string, payload: Record<string, unknown> = {}) {
    return options.eventStore.appendEvent(identity(run), type, payload);
  }

  async function execute(run: RunAttempt) {
    if (options.eventStore.getRun(run.runId)?.status !== 'queued') return;
    const controller = new AbortController();
    controllers.set(run.runId, controller);
    const context = { run, emit: (type: string, payload: Record<string, unknown> = {}) => emit(run, type, payload) };
    let executionScope: RunExecutionScope | undefined;
    try {
      executionScope = await options.createRunScope?.(run);
      if (executionScope?.eventPayload) emit(run, 'workspace.isolated', executionScope.eventPayload);
      await kernel.setup(context);
      options.eventStore.updateRun(run.runId, 'running', { startedAt: new Date().toISOString() });
      emit(run, 'run.started', { profile: run.spec.profile, configHash: run.configHash });
      const sessionBefore = await options.sessionStore.loadSession(run.sessionId);
      const checkpointProvider = executionScope?.checkpointProvider ?? options.checkpointProvider;
      if (executionScope?.checkpointProvider) checkpointProviders.set(run.runId, executionScope.checkpointProvider);
      const codeCheckpoint = checkpointProvider
        ? await checkpointProvider.createSnapshot(`before-${run.runId}`, 'Harness V2 automatic pre-run checkpoint')
        : null;
      emit(run, 'checkpoint.created', {
        snapshotId: codeCheckpoint?.snapshot?.id ?? null,
        messageCount: sessionBefore?.messages?.length ?? 0,
        taskSummaryCount: sessionBefore?.taskSummaries?.length ?? 0,
        externalSideEffectsReversible: false,
      });
      const requestApproval = async (kind: string, request: Record<string, unknown>) => {
        if (run.spec.metadata?.nonInteractive === true) return { decision: 'deny', reason: 'non_interactive' };
        const approvalId = createId('approval');
        options.eventStore.createApproval(approvalId, run.runId, kind, request);
        options.eventStore.updateRun(run.runId, 'waiting_approval');
        emit(run, 'approval.requested', { approvalId, kind, request });
        const rawTimeout = Number(run.spec.budget?.approvalTimeoutMs ?? 120_000);
        const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(300_000, Math.max(1_000, rawTimeout)) : 120_000;
        const decision = await new Promise<Record<string, unknown>>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout>;
          const cleanup = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', onAbort);
            pendingApprovals.delete(approvalId);
          };
          const cancelPending = (reason: string) => {
            cleanup();
            if (options.eventStore.expireApproval(approvalId, reason)) {
              emit(run, 'approval.expired', { approvalId, reason });
            }
            reject(new Error(reason));
          };
          const onAbort = () => cancelPending(String(controller.signal.reason ?? 'run_cancelled'));
          timer = setTimeout(() => cancelPending('approval_timeout'), timeoutMs);
          controller.signal.addEventListener('abort', onAbort, { once: true });
          pendingApprovals.set(approvalId, {
            run,
            resolve: (value) => { cleanup(); resolve(value); },
            cancel: cancelPending,
          });
        });
        options.eventStore.updateRun(run.runId, 'running');
        return decision;
      };
      const result = await (executionScope?.agentCore ?? options.agentCore).runTask(
        run.sessionId,
        run.spec.input.prompt,
        run.spec.input.selectedFile ?? null,
        (event) => emit(run, eventType(event), eventPayload(event)),
        {
          onConfirm: async (question: string, choices?: string[]) => {
            const decision = await requestApproval('user_prompt', { question, choices: choices ?? [] });
            return String(decision.answer ?? decision.decision ?? 'deny');
          },
          onCommandConfirm: async (request: Record<string, unknown>) => {
            const decision = await requestApproval('command', request);
            const value = String(decision.decision ?? 'deny');
            return ['allow_once', 'allow_whitelist'].includes(value) ? value : 'deny';
          },
          drainInbox: async () => {
            const messages = (inboxes.get(run.runId) ?? []).filter((message) => message.kind !== 'interrupt');
            inboxes.delete(run.runId);
            for (const message of messages) emit(run, 'inbox.applied', { message, boundary: 'before_model' });
            return messages as Array<{ kind: 'steer' | 'followup' | 'context'; content: string }>;
          },
          onToolUse: async (request: {
            tool: string; args: Record<string, unknown>; writeTool: boolean; destructive: boolean; network: boolean;
          }) => {
            const claudeTool = ({
              read_file: 'Read', write_file: 'Write', patch_file: 'Edit', run_command: 'Bash',
              search_in_workspace: 'Grep', list_workspace: 'Glob', ask_user: 'AskUserQuestion',
            } as Record<string, string>)[request.tool] ?? request.tool;
            const declaredTools = run.spec.tools?.map((tool) => tool.toLowerCase());
            if (declaredTools && !declaredTools.includes(request.tool.toLowerCase()) && !declaredTools.includes(claudeTool.toLowerCase())) {
              emit(run, 'permission.decided', { ...request, claudeTool, decision: 'deny', source: 'run_spec.tools' });
              return { decision: 'deny' as const, reason: 'run_spec.tools' };
            }
            if (request.network) {
              const server = /^mcp__(.+?)__/i.exec(request.tool)?.[1] ?? '';
              const declaredServers = (run.spec.mcp ?? []).map((entry) => String(entry.server ?? entry.name ?? '')).filter(Boolean);
              if (!server || !declaredServers.some((entry) => entry.toLowerCase() === server.toLowerCase())) {
                emit(run, 'permission.decided', { ...request, claudeTool, decision: 'deny', source: 'run_spec.mcp' });
                return { decision: 'deny' as const, reason: 'run_spec.mcp' };
              }
            }
            if (run.spec.profile !== 'claude-code') return { decision: 'allow' as const };
            const rawLayers = run.spec.metadata?.claudePermissionLayers;
            const layers = Array.isArray(rawLayers) ? rawLayers as PermissionRules[] : [];
            const resource = String(request.args.path ?? request.args.command ?? request.args.name ?? '');
            const result = decidePermission({
              tool: claudeTool,
              resource,
              layers,
              mode: String(run.spec.metadata?.permissionMode ?? 'default') as PermissionMode,
              writeTool: request.writeTool,
              production: process.env.NODE_ENV === 'production',
            });
            emit(run, 'permission.decided', { ...request, claudeTool, resource, ...result });
            if (result.decision === 'deny') return { decision: 'deny' as const, reason: result.source };
            if (result.decision === 'allow') return { decision: 'allow' as const };
            const approval = await requestApproval('tool', { ...request, resource, permissionSource: result.source });
            return String(approval.decision ?? 'deny').startsWith('allow')
              ? { decision: 'allow' as const }
              : { decision: 'deny' as const, reason: 'approval_denied' };
          },
        },
        {
          signal: controller.signal,
          systemPromptAppend: typeof run.spec.metadata?.claudeInstructions === 'string'
            ? run.spec.metadata.claudeInstructions
            : undefined,
        },
      );
      if (result.status !== 'completed') {
        options.eventStore.updateRun(run.runId, 'failed', { reason: 'review_failed', endedAt: new Date().toISOString() });
        emit(run, 'run.failed', { reason: 'review_failed', result });
      } else {
        options.eventStore.updateRun(run.runId, 'completed', { endedAt: new Date().toISOString() });
        emit(run, 'run.completed', { result, profile: run.spec.profile, configHash: run.configHash });
      }
    } catch (error) {
      const cancelled = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
      const reason = cancelled ? String(controller.signal.reason ?? 'cancelled') : error instanceof Error ? error.message : String(error);
      options.eventStore.updateRun(run.runId, cancelled ? 'cancelled' : 'failed', { reason, endedAt: new Date().toISOString() });
      emit(run, cancelled ? 'run.cancelled' : 'run.failed', { reason });
    } finally {
      for (const pending of pendingApprovals.values()) {
        if (pending.run.runId === run.runId) pending.cancel('run_ended');
      }
      const unapplied = inboxes.get(run.runId) ?? [];
      for (const message of unapplied) emit(run, 'inbox.dropped', { message, reason: 'run_ended_before_boundary' });
      inboxes.delete(run.runId);
      try { await kernel.dispose(context); } finally {
        try { await executionScope?.dispose?.(); } finally {
          if (executionScope?.retained === false) checkpointProviders.delete(run.runId);
          controllers.delete(run.runId);
        }
      }
    }
  }

  async function startRun(input: HarnessRunSpec, parentAttemptId?: string): Promise<RunAttempt> {
    const spec = validateRunSpec(input);
    if (options.projectId && spec.projectId && spec.projectId !== options.projectId) {
      throw new Error(`Run project does not match the active workspace: ${spec.projectId}`);
    }
    if (options.projectId) spec.projectId = options.projectId;
    if (spec.profile === 'claude-sdk') {
      throw new Error('Claude Agent SDK provider is not installed or configured; refusing to fall back to mock/native');
    }
    if (options.modelName === 'mock') {
      throw new Error('No model provider is configured; Harness V2 refuses to report a mock response as a successful run');
    }
    const requestedModel = String(spec.model?.name ?? spec.model?.model ?? '').trim();
    if (requestedModel && requestedModel !== options.modelName) {
      throw new Error(`Per-run model override is not implemented: requested ${requestedModel}, active model is ${options.modelName ?? '<unknown>'}`);
    }
    const requestedProvider = String(spec.model?.provider ?? '').trim().toLowerCase();
    if (requestedProvider && requestedProvider !== String(options.providerName ?? '').trim().toLowerCase()) {
      throw new Error(`Per-run provider override is not implemented: requested ${requestedProvider}, active provider is ${options.providerName ?? '<unknown>'}`);
    }
    const requestedSession = spec.sessionId ? await options.sessionStore.loadSession(spec.sessionId) : null;
    if (spec.sessionId && !requestedSession) throw new Error(`Session not found: ${spec.sessionId}`);
    const session = requestedSession ?? await options.sessionStore.createSession();
    const run: RunAttempt = Object.freeze({
      runId: createId('run'),
      attemptId: createId('attempt'),
      projectId: spec.projectId ?? DEFAULT_PROJECT_ID,
      sessionId: session.sessionId,
      status: 'queued',
      spec: Object.freeze(spec),
      configHash: hashRunSpec(spec),
      ...(parentAttemptId ? { parentAttemptId } : {}),
      createdAt: new Date().toISOString(),
    });
    options.eventStore.createRun(run);
    emit(run, 'run.created', { spec, parentAttemptId: parentAttemptId ?? null });
    queueMicrotask(() => { void execute(run); });
    return run;
  }

  function cancel(runId: string, reason = 'cancelled_by_user') {
    const run = options.eventStore.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (TERMINAL_RUN_STATUSES.has(run.status)) throw new Error(`Run is already terminal: ${run.status}`);
    const controller = controllers.get(runId);
    emit(run, 'run.cancel.requested', { reason });
    if (controller) controller.abort(reason);
    else {
      options.eventStore.expirePendingApprovals(runId, reason);
      options.eventStore.updateRun(runId, 'cancelled', { reason, endedAt: new Date().toISOString() });
      emit(run, 'run.cancelled', { reason });
    }
    return options.eventStore.getRun(runId);
  }

  function postInbox(runId: string, message: HarnessInboxMessage) {
    const run = options.eventStore.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (TERMINAL_RUN_STATUSES.has(run.status)) throw new Error(`Cannot post inbox messages to a terminal run: ${run.status}`);
    if (!message.content?.trim()) throw new Error('Inbox message content is required');
    const event = emit(run, 'inbox.received', { message });
    if (message.kind === 'interrupt') {
      cancel(runId, message.content || 'interrupted');
      return { accepted: true, event, applied: true };
    }
    const queue = inboxes.get(runId) ?? [];
    queue.push(message);
    inboxes.set(runId, queue);
    return { accepted: true, event, applied: false, boundary: 'before_model' };
  }

  async function fork(runId: string) {
    const run = options.eventStore.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    return startRun({ ...run.spec, sessionId: run.sessionId, metadata: { ...(run.spec.metadata ?? {}), forkedFromRunId: runId } }, run.attemptId);
  }

  async function rewind(runId: string, scope: 'conversation' | 'code' | 'both' = 'both') {
    const run = options.eventStore.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status === 'running' || run.status === 'queued') throw new Error('Cancel the active run before rewinding');
    const checkpoint = options.eventStore.listEvents(runId).find((event) => event.type === 'checkpoint.created');
    if (!checkpoint) throw new Error('No checkpoint is available for this run');
    if ((scope === 'code' || scope === 'both')) {
      const snapshotId = checkpoint.payload.snapshotId;
      const checkpointProvider = checkpointProviders.get(runId) ?? options.checkpointProvider;
      if (!checkpointProvider || typeof snapshotId !== 'string') throw new Error('Code checkpoint is unavailable');
      await checkpointProvider.restoreSnapshot(snapshotId);
    }
    if ((scope === 'conversation' || scope === 'both')) {
      if (!options.sessionStore.rewindSession) throw new Error('Conversation checkpoint is unavailable');
      await options.sessionStore.rewindSession(
        run.sessionId,
        Number(checkpoint.payload.messageCount ?? 0),
        Number(checkpoint.payload.taskSummaryCount ?? 0),
      );
    }
    emit(run, 'checkpoint.rewound', { scope, warning: 'Bash, MCP and external API side effects were not rolled back' });
    return { ok: true, runId, scope, warning: 'External side effects were not rolled back' };
  }

  function resolveApproval(runId: string, approvalId: string, decision: Record<string, unknown>) {
    const approval = options.eventStore.getApproval(approvalId);
    if (!approval || approval.runId !== runId) throw new Error(`Approval not found for run: ${approvalId}`);
    const pending = pendingApprovals.get(approvalId);
    if (!pending) throw new Error(`Approval is no longer attached to a live run: ${approvalId}`);
    const value = String(decision.decision ?? '');
    if (approval.kind === 'command' && !['allow_once', 'allow_whitelist', 'deny'].includes(value)) {
      throw new Error(`Invalid command approval decision: ${value || '<empty>'}`);
    }
    if (approval.kind === 'tool' && !['allow_once', 'allow', 'deny'].includes(value)) {
      throw new Error(`Invalid tool approval decision: ${value || '<empty>'}`);
    }
    if (approval.kind === 'user_prompt' && typeof decision.answer !== 'string' && !value) {
      throw new Error('User prompt approval requires an answer');
    }
    const resolved = options.eventStore.resolveApproval(approvalId, decision);
    pending.resolve(decision);
    emit(pending.run, 'approval.resolved', { approvalId, decision });
    return resolved;
  }

  function getRunProjection(runId: string) {
    const run = options.eventStore.getRun(runId);
    if (!run) return null;
    let after = 0;
    let lastSequence = 0;
    let terminal: HarnessEventV1 | undefined;
    let outputEvent: HarnessEventV1 | undefined;
    let workspaceEvent: HarnessEventV1 | undefined;
    for (;;) {
      const page = options.eventStore.listEvents(runId, after, 5000);
      for (const event of page) {
        lastSequence = event.sequence;
        if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) terminal = event;
        if (event.type === 'run.output') outputEvent = event;
        if (event.type === 'workspace.isolated' && !workspaceEvent) workspaceEvent = event;
      }
      if (page.length < 5000) break;
      after = page[page.length - 1].sequence;
    }
    const legacyOutput = outputEvent?.payload.legacyEvent && typeof outputEvent.payload.legacyEvent === 'object'
      ? outputEvent.payload.legacyEvent as Record<string, unknown>
      : undefined;
    const result = terminal?.payload.result ?? outputEvent?.payload.result ?? legacyOutput?.result;
    const usage = outputEvent?.payload.usage ?? legacyOutput?.usage;
    const output = result && typeof result === 'object' && typeof (result as Record<string, unknown>).summary === 'string'
      ? (result as Record<string, unknown>).summary
      : result;
    return {
      ...run,
      lastSequence,
      ...(result !== undefined ? { result, output } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(workspaceEvent ? { workspace: workspaceEvent.payload } : {}),
    };
  }

  function listRunProjections(limit = 100) {
    return options.eventStore.listRuns(limit)
      .map((run) => getRunProjection(run.runId))
      .filter((run): run is NonNullable<ReturnType<typeof getRunProjection>> => run !== null);
  }

  return {
    startRun,
    getRun: options.eventStore.getRun,
    getRunProjection,
    listRunProjections,
    listEvents: options.eventStore.listEvents,
    subscribe: options.eventStore.subscribe,
    cancel,
    postInbox,
    fork,
    rewind,
    resolveApproval,
    plugins: kernel,
  };
}

export type HarnessRuntime = ReturnType<typeof createHarnessRuntime>;
