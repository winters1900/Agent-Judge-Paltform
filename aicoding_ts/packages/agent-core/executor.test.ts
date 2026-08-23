import assert from 'node:assert/strict';
import test from 'node:test';
import { createExecutor } from './executor.ts';
import type { LlmClient } from '../llm-client/index.ts';

test('stops ReAct loop at configured maxIterations', async () => {
  let calls = 0;
  const llmClient: LlmClient = {
    model: 'mock',
    baseUrl: '',
    createMessage: async () => {
      calls++;
      return {
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: `call-${calls}`,
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      };
    },
    streamMessage: async function* () {},
  };
  const executor = createExecutor({
    readFile: () => ({ path: 'a.ts', content: 'x' }),
    writeFile: () => null,
    runCommand: () => null,
    listWorkspace: () => [],
    searchInWorkspace: () => [],
    patchFile: () => null,
    listVersions: () => [],
    createSnapshot: () => null,
    restoreSnapshot: () => null,
  });

  await executor.runReActLoop(llmClient, [], () => {}, undefined, { maxIterations: 2 });

  assert.equal(calls, 2);
});

test('records fileChanges for write_file calls', async () => {
  const llmClient: LlmClient = {
    model: 'mock',
    baseUrl: '',
    createMessage: async (messages: unknown[]) => {
      const hasToolResult = JSON.stringify(messages).includes('"role":"tool"');
      if (hasToolResult) {
        return { choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] };
      }
      return {
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: 'call-1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: '{"path":"a.ts","content":"after"}',
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      };
    },
    streamMessage: async function* () {},
  };
  let content = 'before';
  const executor = createExecutor({
    readFile: (path: string) => ({ path, content }),
    writeFile: (_path: string, next: string) => {
      content = next;
      return { ok: true };
    },
    runCommand: () => null,
    listWorkspace: () => [],
    searchInWorkspace: () => [],
    patchFile: () => null,
    listVersions: () => [],
    createSnapshot: () => null,
    restoreSnapshot: () => null,
  });

  const result = await executor.runReActLoop(llmClient, [], () => {});

  assert.deepEqual(result.filesModified, ['a.ts']);
  assert.deepEqual(result.fileChanges, [{ path: 'a.ts', before: 'before', after: 'after' }]);
});

test('tool policy denial prevents the gateway side effect', async () => {
  let writes = 0;
  const llmClient: LlmClient = {
    model: 'test', baseUrl: '',
    createMessage: async (messages: unknown[]) => JSON.stringify(messages).includes('"role":"tool"')
      ? { choices: [{ message: { content: 'denied' }, finish_reason: 'stop' }] }
      : { choices: [{ message: { content: null, tool_calls: [{
        id: 'call-denied', type: 'function', function: { name: 'write_file', arguments: '{"path":"blocked.ts","content":"x"}' },
      }] }, finish_reason: 'tool_calls' }] },
    streamMessage: async function* () {},
  };
  const executor = createExecutor({
    readFile: () => ({ content: '' }), writeFile: () => { writes++; return { ok: true }; }, runCommand: () => null,
    listWorkspace: () => [], searchInWorkspace: () => [], patchFile: () => null, listVersions: () => [],
    createSnapshot: () => null, restoreSnapshot: () => null,
  });

  const result = await executor.runReActLoop(llmClient, [], () => {}, {
    onToolUse: async () => ({ decision: 'deny', reason: 'managed_policy' }),
  });

  assert.equal(writes, 0);
  assert.equal(result.filesModified.length, 0);
});

test('steering inbox is injected before the next model boundary', async () => {
  let observedMessages: unknown[] = [];
  const llmClient: LlmClient = {
    model: 'test', baseUrl: '',
    createMessage: async (messages: unknown[]) => {
      observedMessages = messages;
      return { choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] };
    },
    streamMessage: async function* () {},
  };
  const executor = createExecutor({
    readFile: () => null, writeFile: () => null, runCommand: () => null, listWorkspace: () => [],
    searchInWorkspace: () => [], patchFile: () => null, listVersions: () => [], createSnapshot: () => null,
    restoreSnapshot: () => null,
  });

  await executor.runReActLoop(llmClient, [], () => {}, {
    drainInbox: async () => [{ kind: 'steer', content: 'run tests first' }],
  });

  assert.match(JSON.stringify(observedMessages), /Runtime steer.*run tests first/);
});
