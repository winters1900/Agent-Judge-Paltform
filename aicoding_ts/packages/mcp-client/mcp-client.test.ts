import assert from 'node:assert/strict';
import test from 'node:test';
import { createExternalMcpRegistry } from './index.ts';

test('stdio MCP requires an explicit trusted-local opt in', () => {
  const previous = process.env.ALLOW_STDIO_MCP;
  delete process.env.ALLOW_STDIO_MCP;
  try {
    assert.throws(
      () => createExternalMcpRegistry([{ name: 'local', type: 'stdio', command: 'node' }]),
      /stdio MCP is disabled/,
    );
  } finally {
    if (previous === undefined) delete process.env.ALLOW_STDIO_MCP;
    else process.env.ALLOW_STDIO_MCP = previous;
  }
});

test('MCP server names cannot make qualified tool names ambiguous', () => {
  assert.throws(
    () => createExternalMcpRegistry([{ name: 'bad__name', type: 'http', url: 'https://example.com/mcp' }]),
    /Invalid MCP server name/,
  );
});
