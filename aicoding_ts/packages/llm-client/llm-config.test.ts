import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveLlmConfig } from './index.ts';

test('DeepSeek key selects V4 Flash and official endpoint by default', () => {
  const config = resolveLlmConfig({ DEEPSEEK_API_KEY: 'secret-for-test' });
  assert.equal(config.provider, 'deepseek');
  assert.equal(config.model, 'deepseek-v4-flash');
  assert.equal(config.baseUrl, 'https://api.deepseek.com');
  assert.deepEqual(config.defaults.thinking, { type: 'enabled' });
  assert.equal(config.defaults.reasoning_effort, 'high');
});

test('generic LLM variables override provider aliases without exposing them in metadata', () => {
  const config = resolveLlmConfig({
    LLM_PROVIDER: 'deepseek',
    LLM_API_KEY: 'generic-secret',
    DEEPSEEK_API_KEY: 'provider-secret',
    LLM_MODEL: 'deepseek-v4-pro',
    LLM_THINKING: 'disabled',
    LLM_REASONING_EFFORT: 'max',
  });
  assert.equal(config.apiKey, 'generic-secret');
  assert.equal(config.model, 'deepseek-v4-pro');
  assert.deepEqual(config.defaults.thinking, { type: 'disabled' });
  assert.equal(config.defaults.reasoning_effort, 'max');
});
