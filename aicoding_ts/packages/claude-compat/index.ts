import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { assertNoSymlinkEscape, resolveContainedPath } from '../security/path-policy.ts';
import { parseSkillMarkdown } from '../skill-system/parser.ts';
import type { PermissionRules } from './permission-policy.ts';

export type CompatibilityStatus = 'exact' | 'translated' | 'unsupported' | 'dangerous';
export type CompatibilityItem = {
  source: string;
  kind: string;
  status: CompatibilityStatus;
  detail: string;
};

export type ClaudeCompatibilityReport = {
  projectId: string;
  workspaceRoot: string;
  configHash: string;
  trusted: boolean;
  trustRequired: boolean;
  generatedAt: string;
  exact: CompatibilityItem[];
  translated: CompatibilityItem[];
  unsupported: CompatibilityItem[];
  dangerous: CompatibilityItem[];
};

export type ClaudeConfigSnapshot = {
  report: ClaudeCompatibilityReport;
  memory: Array<{ path: string; content: string; imports: string[] }>;
  rules: Array<{ path: string; paths: string[]; content: string }>;
  settings: Array<{ path: string; scope: 'project' | 'local'; value: Record<string, unknown> }>;
  skills: Array<{ name: string; path: string; description: string; allowedTools: string[] }>;
  commands: Array<{ name: string; path: string }>;
  agents: Array<{ name: string; path: string; model?: string; tools: string[] }>;
  mcp: { path: string; servers: string[] } | null;
};

function globMatches(path: string, glob: string): boolean {
  const escaped = glob.replace(/\\/g, '/').replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_DIR__').replace(/\*\*/g, '__GLOBSTAR__').replace(/\*/g, '[^/]*')
    .replace(/__GLOBSTAR_DIR__/g, '(?:.*/)?').replace(/__GLOBSTAR__/g, '.*');
  return new RegExp(`^${escaped}$`).test(path.replace(/\\/g, '/'));
}

export function buildClaudeInstructions(snapshot: ClaudeConfigSnapshot, selectedFile?: string | null): string {
  const file = selectedFile?.replace(/\\/g, '/') ?? '';
  const activeRules = snapshot.rules.filter((rule) => rule.paths.length === 0 || (file && rule.paths.some((glob) => globMatches(file, glob))));
  return [
    ...snapshot.memory.map((entry) => entry.content),
    ...activeRules.map((rule) => rule.content),
  ].filter(Boolean).join('\n\n');
}

export function buildClaudePermissionLayers(snapshot: ClaudeConfigSnapshot): PermissionRules[] {
  return [...snapshot.settings]
    .sort((a, b) => (a.scope === 'local' ? -1 : 1) - (b.scope === 'local' ? -1 : 1))
    .map(({ value }) => {
      const permissions = value.permissions && typeof value.permissions === 'object'
        ? value.permissions as Record<string, unknown>
        : {};
      const list = (input: unknown) => Array.isArray(input)
        ? input.filter((item): item is string => typeof item === 'string')
        : [];
      return {
        deny: list(permissions.deny),
        ask: list(permissions.ask),
        allow: [...list(permissions.allow), ...list(value.allowedTools)],
      };
    });
}

type TrustStore = {
  getWorkspaceTrust(projectId: string, workspaceRoot: string): { configHash: string; trustedAt: string } | undefined;
  trustWorkspace(projectId: string, workspaceRoot: string, configHash: string): unknown;
  revokeWorkspaceTrust(projectId: string, workspaceRoot: string): boolean;
};

const SENSITIVE_IMPORT = /(?:^|\/)(?:\.env(?:\.|$)|id_(?:rsa|ed25519)|credentials?|secrets?|\.ssh|\.aws)(?:\/|$)/i;
const TRANSLATED_SETTINGS = new Set(['permissions', 'allowedTools']);

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function markdownFiles(root: string): Promise<string[]> {
  if (!await exists(root)) return [];
  const result: string[] = [];
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.toLowerCase().endsWith('.md')) result.push(path);
    }
  }
  await walk(root);
  return result.sort();
}

function frontmatterValue(content: string, key: string): string {
  const parsed = parseSkillMarkdown(content).frontmatter as Record<string, unknown>;
  const value = parsed[key];
  return typeof value === 'string' ? value : '';
}

export function createClaudeConfigLoader(options: { projectId: string; workspaceRoot: string; trustStore: TrustStore }) {
  const root = options.workspaceRoot;

  async function safeRead(relativePath: string) {
    const absolute = resolveContainedPath(root, relativePath);
    await assertNoSymlinkEscape(root, absolute);
    return readFile(absolute, 'utf8');
  }

  async function load(): Promise<ClaudeConfigSnapshot> {
    const items: CompatibilityItem[] = [];
    const hashParts: string[] = [];
    const memory: ClaudeConfigSnapshot['memory'] = [];
    const rules: ClaudeConfigSnapshot['rules'] = [];
    const settings: ClaudeConfigSnapshot['settings'] = [];
    const skills: ClaudeConfigSnapshot['skills'] = [];
    const commands: ClaudeConfigSnapshot['commands'] = [];
    const agents: ClaudeConfigSnapshot['agents'] = [];

    const addSource = (path: string, content: string) => hashParts.push(`${path}\0${content}`);
    const addItem = (status: CompatibilityStatus, source: string, kind: string, detail: string) => items.push({ status, source, kind, detail });

    async function loadMemory(path: string, stack: string[] = []): Promise<string> {
      if (stack.includes(path)) {
        addItem('dangerous', path, 'memory-import', `Circular @path import: ${[...stack, path].join(' -> ')}`);
        return '';
      }
      const content = await safeRead(path);
      addSource(path, content);
      const imports: string[] = [];
      const expanded = await Promise.all(content.split(/\r?\n/).map(async (line) => {
        const match = /^\s*@([^\s]+)\s*$/.exec(line);
        if (!match) return line;
        const imported = join(dirname(path), match[1]).replace(/\\/g, '/');
        imports.push(imported);
        if (SENSITIVE_IMPORT.test(imported)) {
          addItem('dangerous', path, 'memory-import', `Sensitive import blocked: ${imported}`);
          return `[blocked sensitive import: ${imported}]`;
        }
        try { return await loadMemory(imported, [...stack, path]); }
        catch (error) {
          addItem('unsupported', path, 'memory-import', `Import unavailable or outside workspace: ${imported} (${error instanceof Error ? error.message : String(error)})`);
          return `[unavailable import: ${imported}]`;
        }
      }));
      if (stack.length === 0) memory.push({ path, content: expanded.join('\n'), imports });
      return expanded.join('\n');
    }

    for (const path of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) {
      if (await exists(join(root, path))) {
        await loadMemory(path);
        addItem('exact', path, 'memory', 'Loaded as project instruction memory');
      }
    }

    for (const absolute of await markdownFiles(join(root, '.claude', 'rules'))) {
      const path = relative(root, absolute).replace(/\\/g, '/');
      const content = await safeRead(path);
      addSource(path, content);
      const parsed = parseSkillMarkdown(content);
      rules.push({ path, paths: parsed.frontmatter.paths ?? [], content: parsed.body });
      addItem('exact', path, 'rule', parsed.frontmatter.paths?.length ? 'Conditional paths rule; evaluated lazily per file' : 'Unconditional project rule');
    }

    for (const [path, scope] of [['.claude/settings.json', 'project'], ['.claude/settings.local.json', 'local']] as const) {
      if (!await exists(join(root, path))) continue;
      const content = await safeRead(path);
      addSource(path, content);
      try {
        const value = JSON.parse(content) as Record<string, unknown>;
        settings.push({ path, scope, value });
        for (const key of Object.keys(value)) addItem(TRANSLATED_SETTINGS.has(key) ? 'translated' : 'unsupported', path, `settings.${key}`, TRANSLATED_SETTINGS.has(key) ? 'Mapped into immutable run permission configuration' : 'Not executed by the current compatibility profile');
        if (value.hooks) addItem('dangerous', path, 'hooks', 'Project hooks are not executed by this version and require a future trusted Hook Pipeline');
        if (value.allowedTools) addItem('dangerous', path, 'allowed-tools', 'Tool entries are pre-approvals only and require workspace trust');
      } catch (error) {
        addItem('unsupported', path, 'settings', `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const absolute of await markdownFiles(join(root, '.claude', 'skills'))) {
      if (!absolute.toLowerCase().endsWith('skill.md')) continue;
      const path = relative(root, absolute).replace(/\\/g, '/');
      const content = await safeRead(path);
      addSource(path, content);
      const parsed = parseSkillMarkdown(content);
      const name = parsed.frontmatter.name ?? path.split('/').at(-2) ?? 'skill';
      skills.push({ name, path, description: parsed.frontmatter.description ?? '', allowedTools: parsed.frontmatter.allowedTools ?? [] });
      addItem('translated', path, 'skill', 'Frontmatter indexed; body and supporting files load on invocation');
      if (parsed.frontmatter.allowedTools?.length) addItem('dangerous', path, 'skill.allowed-tools', 'Pre-approval requires workspace trust; deny policies still win');
    }

    for (const absolute of await markdownFiles(join(root, '.claude', 'commands'))) {
      const path = relative(root, absolute).replace(/\\/g, '/');
      const content = await safeRead(path); addSource(path, content);
      commands.push({ name: path.split('/').at(-1)?.replace(/\.md$/i, '') ?? 'command', path });
      addItem('unsupported', path, 'legacy-command', 'Discovered but not registered as an executable compatibility skill');
    }

    for (const absolute of await markdownFiles(join(root, '.claude', 'agents'))) {
      const path = relative(root, absolute).replace(/\\/g, '/');
      const content = await safeRead(path); addSource(path, content);
      const parsed = parseSkillMarkdown(content);
      agents.push({ name: parsed.frontmatter.name ?? path.split('/').at(-1)?.replace(/\.md$/i, '') ?? 'agent', path, model: frontmatterValue(content, 'model') || undefined, tools: parsed.frontmatter.allowedTools ?? [] });
      addItem('unsupported', path, 'agent', 'Discovered but Subagent execution is not enabled in this version');
      addItem('dangerous', path, 'subagent', 'Project subagents remain disabled until workspace trust');
    }

    let mcp: ClaudeConfigSnapshot['mcp'] = null;
    if (await exists(join(root, '.mcp.json'))) {
      const content = await safeRead('.mcp.json'); addSource('.mcp.json', content);
      try {
        const value = JSON.parse(content) as { mcpServers?: Record<string, unknown> };
        mcp = { path: '.mcp.json', servers: Object.keys(value.mcpServers ?? {}) };
        addItem('unsupported', '.mcp.json', 'mcp', 'Discovered but not auto-registered by the current compatibility profile');
        addItem('dangerous', '.mcp.json', 'mcp', 'Project MCP servers require trust and independent network/command policy checks');
      } catch (error) {
        addItem('unsupported', '.mcp.json', 'mcp', `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const configHash = createHash('sha256').update(hashParts.sort().join('\n')).digest('hex');
    const trust = options.trustStore.getWorkspaceTrust(options.projectId, root);
    const dangerous = items.filter((item) => item.status === 'dangerous');
    const report: ClaudeCompatibilityReport = {
      projectId: options.projectId,
      workspaceRoot: root,
      configHash,
      trusted: Boolean(trust && trust.configHash === configHash),
      trustRequired: dangerous.length > 0,
      generatedAt: new Date().toISOString(),
      exact: items.filter((item) => item.status === 'exact'),
      translated: items.filter((item) => item.status === 'translated'),
      unsupported: items.filter((item) => item.status === 'unsupported'),
      dangerous,
    };
    return Object.freeze({ report, memory, rules, settings, skills, commands, agents, mcp });
  }

  return {
    load,
    async trust(expectedHash: string) {
      const snapshot = await load();
      if (snapshot.report.configHash !== expectedHash) throw new Error('Claude configuration changed; refresh the report before trusting');
      return options.trustStore.trustWorkspace(options.projectId, root, expectedHash);
    },
    revoke: () => options.trustStore.revokeWorkspaceTrust(options.projectId, root),
  };
}

export type ClaudeConfigLoader = ReturnType<typeof createClaudeConfigLoader>;
