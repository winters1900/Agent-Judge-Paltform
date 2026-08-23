export type PermissionDecision = 'deny' | 'ask' | 'allow';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'auto' | 'bypassPermissions';
export type PermissionRules = { deny?: string[]; ask?: string[]; allow?: string[] };

function matches(rule: string, tool: string, resource = ''): boolean {
  const match = /^([^()]+)(?:\((.*)\))?$/.exec(rule.trim());
  if (!match || match[1].toLowerCase() !== tool.toLowerCase()) return false;
  if (match[2] === undefined || match[2] === '*') return true;
  const pattern = match[2].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${pattern}$`, 'i').test(resource);
}

export function decidePermission(options: {
  tool: string;
  resource?: string;
  layers: PermissionRules[];
  mode?: PermissionMode;
  writeTool?: boolean;
  skillRestriction?: string[];
  production?: boolean;
}): { decision: PermissionDecision; source: string } {
  const mode = options.mode ?? 'default';
  if (mode === 'bypassPermissions' && options.production) return { decision: 'deny', source: 'production.bypassPermissions' };
  if (mode === 'plan' && options.writeTool) return { decision: 'deny', source: 'mode.plan' };
  if (options.skillRestriction && !options.skillRestriction.some((rule) => matches(rule, options.tool, options.resource))) {
    return { decision: 'deny', source: 'skill.restriction' };
  }

  for (const [index, layer] of options.layers.entries()) {
    if (layer.deny?.some((rule) => matches(rule, options.tool, options.resource))) return { decision: 'deny', source: `layer.${index}.deny` };
  }
  for (const [index, layer] of options.layers.entries()) {
    if (layer.ask?.some((rule) => matches(rule, options.tool, options.resource))) return { decision: 'ask', source: `layer.${index}.ask` };
  }
  for (const [index, layer] of options.layers.entries()) {
    if (layer.allow?.some((rule) => matches(rule, options.tool, options.resource))) return { decision: 'allow', source: `layer.${index}.allow` };
  }
  if (mode === 'acceptEdits' && options.writeTool) return { decision: 'allow', source: 'mode.acceptEdits' };
  if (mode === 'dontAsk') return { decision: 'deny', source: 'mode.dontAsk' };
  if (mode === 'bypassPermissions') return { decision: 'allow', source: 'mode.bypassPermissions' };
  return { decision: 'ask', source: mode === 'auto' ? 'mode.auto.pending-classifier' : 'default' };
}
