import { createOpenAiCompatClient } from './openai.ts';
import { createMockClient } from './mock.ts';
import type { LlmClient } from './types.ts';

export type { LlmClient, ChatOptions } from './types.ts';
export { createOpenAiCompatClient } from './openai.ts';
export { createMockClient } from './mock.ts';

type Environment = Record<string, string | undefined>;

function getEnv(environment: Environment, name: string): string {
  const value = environment[name];
  return value && value.trim() ? value.trim() : '';
}

function getEnvNumber(environment: Environment, name: string): number | undefined {
  const value = getEnv(environment, name);
  if (!value) return undefined;
  const n = Number(value);
  return isNaN(n) ? undefined : n;
}

export function resolveLlmConfig(environment: Environment = process.env) {
  const provider = getEnv(environment, 'LLM_PROVIDER').toLowerCase()
    || (getEnv(environment, 'DEEPSEEK_API_KEY') ? 'deepseek' : getEnv(environment, 'DOUBAO_API_KEY') ? 'doubao' : '');
  const apiKey = getEnv(environment, 'LLM_API_KEY')
    || getEnv(environment, 'DEEPSEEK_API_KEY')
    || getEnv(environment, 'DOUBAO_API_KEY');
  const model = getEnv(environment, 'LLM_MODEL')
    || (provider === 'deepseek' ? 'deepseek-v4-flash' : getEnv(environment, 'DOUBAO_MODEL'));

  const defaultBaseUrl = provider === 'doubao' ? 'https://ark.cn-beijing.volces.com/api/v3'
    : provider === 'deepseek' ? 'https://api.deepseek.com'
      : 'https://api.openai.com/v1';
  const baseUrl = getEnv(environment, 'LLM_BASE_URL') || getEnv(environment, 'DOUBAO_BASE_URL') || defaultBaseUrl;
  const thinking = getEnv(environment, 'LLM_THINKING').toLowerCase();
  const reasoningEffort = getEnv(environment, 'LLM_REASONING_EFFORT').toLowerCase();
  return {
    apiKey, model, provider: provider || 'openai-compat', baseUrl,
    defaults: {
      ...(thinking === 'enabled' || thinking === 'disabled'
        ? { thinking: { type: thinking } }
        : provider === 'deepseek' ? { thinking: { type: 'enabled' } } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort }
        : provider === 'deepseek' ? { reasoning_effort: 'high' } : {}),
      temperature: getEnvNumber(environment, 'LLM_TEMPERATURE'),
      top_p: getEnvNumber(environment, 'LLM_TOP_P'),
      max_tokens: getEnvNumber(environment, 'LLM_MAX_TOKENS'),
      timeout: getEnvNumber(environment, 'LLM_TIMEOUT'),
      max_retries: getEnvNumber(environment, 'LLM_MAX_RETRIES'),
    },
  };
}

export function createLlmClient(): LlmClient {
  const config = resolveLlmConfig();

  if (!config.apiKey || !config.model) {
    return createMockClient();
  }

  return createOpenAiCompatClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    doubaoCompat: config.provider === 'doubao',
    defaults: config.defaults,
  });
}
