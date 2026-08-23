import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnvContent } from './load-env.ts';

test('env parser supports quoted secrets and rejects invalid names', () => {
  assert.deepEqual(parseEnvContent(`
    # local config
    DEEPSEEK_API_KEY="sk-test=value"
    LLM_MODEL='deepseek-v4-flash'
    BAD-NAME=ignored
  `), {
    DEEPSEEK_API_KEY: 'sk-test=value',
    LLM_MODEL: 'deepseek-v4-flash',
  });
});
