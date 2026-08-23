import assert from 'node:assert/strict';
import test from 'node:test';
import { decidePermission } from './permission-policy.ts';

test('deny cannot be relaxed by lower-precedence allow or auto mode', () => {
  const result = decidePermission({
    tool: 'Bash', resource: 'npm test', mode: 'auto',
    layers: [{ deny: ['Bash(npm *)'] }, { allow: ['Bash(*)'] }],
  });
  assert.equal(result.decision, 'deny');
});

test('ask wins over allow and skill restrictions can only narrow tools', () => {
  assert.equal(decidePermission({ tool: 'Write', resource: 'src/a.ts', layers: [{ ask: ['Write(*)'] }, { allow: ['Write(*)'] }] }).decision, 'ask');
  assert.equal(decidePermission({ tool: 'Bash', layers: [{ allow: ['Bash'] }], skillRestriction: ['Read(*)'] }).decision, 'deny');
});

test('production and plan mode block deterministic bypasses', () => {
  assert.equal(decidePermission({ tool: 'Write', layers: [], mode: 'plan', writeTool: true }).decision, 'deny');
  assert.equal(decidePermission({ tool: 'Bash', layers: [], mode: 'bypassPermissions', production: true }).decision, 'deny');
});

test('Claude tool names are matched case-insensitively', () => {
  assert.equal(decidePermission({ tool: 'read', resource: 'src/a.ts', layers: [{ allow: ['Read(src/**)'] }] }).decision, 'allow');
});
