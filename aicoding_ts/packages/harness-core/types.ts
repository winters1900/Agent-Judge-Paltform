export type HarnessProfile = 'native' | 'claude-code' | 'claude-sdk' | 'legacy';
export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled';

export type HarnessRunSpec = {
  profile: HarnessProfile;
  input: { prompt: string; selectedFile?: string | null; [key: string]: unknown };
  projectId?: string;
  sessionId?: string;
  model?: Record<string, unknown>;
  tools?: string[];
  skills?: string[];
  mcp?: Array<Record<string, unknown>>;
  workspace?: Record<string, unknown>;
  sandbox?: Record<string, unknown>;
  budget?: Record<string, unknown>;
  verification?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export type HarnessEventV1 = {
  schemaVersion: '1.0';
  id: string;
  sequence: number;
  timestamp: string;
  type: string;
  projectId: string;
  sessionId: string;
  runId: string;
  attemptId: string;
  turnId?: string;
  stepId?: string;
  agentId?: string;
  toolCallId?: string;
  traceId?: string;
  parentEventId?: string;
  payload: Record<string, unknown>;
};

export type RunAttempt = {
  runId: string;
  attemptId: string;
  projectId: string;
  sessionId: string;
  status: RunStatus;
  spec: HarnessRunSpec;
  configHash: string;
  parentAttemptId?: string;
  terminationReason?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
};

export type HarnessInboxMessage = {
  kind: 'steer' | 'followup' | 'context' | 'interrupt';
  content: string;
  metadata?: Record<string, unknown>;
};

export type HarnessPluginContext = {
  run: RunAttempt;
  emit(type: string, payload?: Record<string, unknown>): HarnessEventV1;
};

export type HarnessPlugin = {
  name: string;
  setup?(context: HarnessPluginContext): Promise<void> | void;
  dispose?(context: HarnessPluginContext): Promise<void> | void;
};
