import { resolve } from 'node:path';
import { loadEnvFile } from '../packages/config/load-env.ts';
import { resolveLlmConfig } from '../packages/llm-client/index.ts';

await loadEnvFile(resolve(process.cwd(), '.env'));
const config = resolveLlmConfig();
if (!config.apiKey) throw new Error('Missing API key. Set DEEPSEEK_API_KEY in aicoding_ts/.env');
if (!config.model) throw new Error('Missing LLM_MODEL in aicoding_ts/.env');

const response = await fetch(`${config.baseUrl}/models`, {
  headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
  redirect: 'error',
  signal: AbortSignal.timeout(20_000),
});
if (!response.ok) {
  const detail = await response.text().catch(() => '');
  throw new Error(`Model check failed: HTTP ${response.status}${detail ? ` - ${detail.slice(0, 300)}` : ''}`);
}
const body = await response.json() as { data?: Array<{ id?: string }> };
const availableModels = (body.data ?? []).map((item) => String(item.id ?? '')).filter(Boolean);
if (!availableModels.includes(config.model)) {
  throw new Error(`Configured model is unavailable: ${config.model}. Available: ${availableModels.join(', ') || '<none>'}`);
}
console.log(JSON.stringify({
  ok: true,
  provider: config.provider,
  model: config.model,
  baseUrl: config.baseUrl,
}, null, 2));
