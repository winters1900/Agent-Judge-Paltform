import { spawn } from 'child_process';
import { lookup } from 'node:dns/promises';

export type ExternalMcpServerConfig =
  | {
      name: string;
      type: 'http';
      url: string;
      headers?: Record<string, string>;
      enabled?: boolean;
    }
  | {
      name: string;
      type: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      enabled?: boolean;
    };

export type ExternalMcpTool = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc?: '2.0';
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type Transport = {
  listTools(): Promise<ExternalMcpTool[]>;
  callTool(toolName: string, args?: Record<string, unknown>): Promise<unknown>;
  dispose?(): void;
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeToolName(serverName: string, toolName: string) {
  return `mcp__${serverName}__${toolName}`;
}

async function postJson(url: string, body: JsonRpcRequest, headers: Record<string, string> = {}) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('MCP HTTP URL must use HTTP(S) without embedded credentials');
  }
  const allowPrivate = process.env.ALLOW_PRIVATE_MCP_NETWORK === 'true';
  const addresses = await lookup(parsed.hostname, { all: true });
  const isPrivate = (address: string) => /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|::1$|fc|fd|fe80)/i.test(address)
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(address);
  if (!allowPrivate && (parsed.hostname === 'localhost' || addresses.some((item) => isPrivate(item.address)))) {
    throw new Error(`MCP URL resolves to a private or loopback address: ${parsed.hostname}`);
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`MCP request failed: ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`);
  }
  return (await response.json()) as JsonRpcResponse;
}

function createHttpTransport(config: Extract<ExternalMcpServerConfig, { type: 'http' }>): Transport {
  return {
    async listTools() {
      const response = await postJson(config.url, { jsonrpc: '2.0', id: `tools-list-${config.name}-${Date.now()}`, method: 'tools/list' }, config.headers);
      if (response.error) throw new Error(response.error.message || `Failed to list tools from ${config.name}`);
      const result = asObject(response.result);
      const tools = Array.isArray(result.tools) ? result.tools : [];
      return tools.map((tool) => {
        const item = asObject(tool);
        return {
          server: config.name,
          name: String(item.name ?? ''),
          description: String(item.description ?? ''),
          inputSchema: asObject(item.inputSchema),
        } as ExternalMcpTool;
      });
    },
    async callTool(toolName: string, args: Record<string, unknown> = {}) {
      const response = await postJson(config.url, { jsonrpc: '2.0', id: `tools-call-${config.name}-${Date.now()}`, method: 'tools/call', params: { name: toolName, arguments: args } }, config.headers);
      if (response.error) throw new Error(response.error.message || `Failed to call tool ${toolName} on ${config.name}`);
      const result = asObject(response.result);
      return 'data' in result ? result.data : result;
    },
  };
}

function createStdioTransport(config: Extract<ExternalMcpServerConfig, { type: 'stdio' }>): Transport {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let child: any = null;
  let initError: Error | null = null;
  let nextId = 1;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }>();
  let buffer = '';

  function rejectPending(reason: Error) {
    for (const item of pending.values()) item.reject(reason);
    pending.clear();
  }

  function ensureChild() {
    if (child) return child;
    if (initError) throw initError;
    try {
      child = spawn(config.command, config.args ?? [], {
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/(?:api[_-]?key|token|secret|password|credential|private[_-]?key)/i.test(name))),
          ...(config.env ?? {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
      } as Record<string, unknown>);
    } catch (err) {
      initError = err instanceof Error ? err : new Error(String(err));
      throw initError;
    }
    child.stdout.on('data', childStdout);
    child.stderr.on('data', () => { /* intentionally not forwarded: may contain secrets */ });
    child.on('error', (err: Error) => { initError = err; child = null; rejectPending(err); });
    child.on('exit', () => { child = null; rejectPending(new Error(`MCP stdio process exited: ${config.name}`)); });
    return child;
  }

  const childStdout = (chunk: { toString(encoding?: string): string }) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        try {
          const message = JSON.parse(line) as JsonRpcResponse;
          const key = String(message.id ?? '');
          const pendingItem = pending.get(key);
          if (pendingItem) {
            pending.delete(key);
            if (message.error) pendingItem.reject(new Error(message.error.message || 'MCP stdio error'));
            else pendingItem.resolve(message.result);
          }
        } catch {
          // ignore non-json stdout
        }
      }
      idx = buffer.indexOf('\n');
    }
  };

  function request(method: string, params?: unknown) {
    const id = String(nextId++);
    const c = ensureChild();
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`MCP stdio request timeout: ${method}`));
        }
      }, 120000);
    });
  }

  return {
    async listTools() {
      const result = asObject(await request('tools/list'));
      const tools = Array.isArray(result.tools) ? result.tools : [];
      return tools.map((tool) => {
        const item = asObject(tool);
        return {
          server: config.name,
          name: String(item.name ?? ''),
          description: String(item.description ?? ''),
          inputSchema: asObject(item.inputSchema),
        } as ExternalMcpTool;
      });
    },
    async callTool(toolName: string, args: Record<string, unknown> = {}) {
      const result = asObject(await request('tools/call', { name: toolName, arguments: args }));
      return 'data' in result ? result.data : result;
    },
    dispose() {
      const active = child;
      child = null;
      rejectPending(new Error(`MCP stdio server removed: ${config.name}`));
      if (!active?.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(active.pid), '/t', '/f'], {
          stdio: 'ignore', shell: false, windowsHide: true,
        } as Record<string, unknown>);
        (killer as unknown as { unref?: () => void }).unref?.();
      } else {
        try { process.kill(-active.pid, 'SIGTERM'); } catch { active.kill?.('SIGTERM'); }
      }
    },
  };
}

export function createExternalMcpRegistry(configs: ExternalMcpServerConfig[]) {
  const transports: Array<{ config: ExternalMcpServerConfig; transport: Transport }> = [];

  function addServer(config: ExternalMcpServerConfig) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(config.name) || config.name.includes('__')) {
      throw new Error(`Invalid MCP server name: ${config.name}`);
    }
    if (config.type === 'stdio' && process.env.ALLOW_STDIO_MCP !== 'true') {
      throw new Error('stdio MCP is disabled; set ALLOW_STDIO_MCP=true only for trusted local servers');
    }
    removeServer(config.name);
    const transport = config.type === 'stdio' ? createStdioTransport(config) : createHttpTransport(config);
    transports.push({ config, transport });
  }

  function removeServer(name: string) {
    const idx = transports.findIndex((t) => t.config.name === name);
    if (idx >= 0) {
      const [removed] = transports.splice(idx, 1);
      removed.transport.dispose?.();
    }
  }

  // Initialize from constructor configs
  for (const config of configs) {
    if (config.enabled !== false && config.name) addServer(config);
  }

  return {
    async listTools(): Promise<ExternalMcpTool[]> {
      const all: ExternalMcpTool[] = [];
      for (const { transport, config } of transports) {
        try {
          const tools = await transport.listTools();
          all.push(...tools);
        } catch (err) {
          console.error(`[mcp] listTools failed for ${config.name}:`, (err as Error).message);
        }
      }
      return all;
    },
    async callTool(qualifiedName: string, args: Record<string, unknown> = {}) {
      const match = /^mcp__(.+?)__(.+)$/.exec(qualifiedName);
      if (!match) throw new Error(`Invalid external MCP tool name: ${qualifiedName}`);
      const [, serverName, toolName] = match;
      const item = transports.find((t) => t.config.name === serverName);
      if (!item) throw new Error(`External MCP server not found: ${serverName}`);
      return item.transport.callTool(toolName, args);
    },
    hasExternalTools() {
      return transports.length > 0;
    },
    addServer,
    removeServer,
    listServers() {
      return transports.map((t) => t.config.type === 'http'
        ? { ...t.config, headers: Object.fromEntries(Object.keys(t.config.headers ?? {}).map((name) => [name, '<redacted>'])) }
        : { ...t.config, env: Object.fromEntries(Object.keys(t.config.env ?? {}).map((name) => [name, '<redacted>'])) });
    },
    normalizeToolName,
  };
}
