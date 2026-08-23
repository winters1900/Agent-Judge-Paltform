import assert from 'node:assert/strict';
import test from 'node:test';
import { validateSessionId } from './index.ts';

test('accepts UUID and legacy timestamp session identifiers', () => {
  assert.equal(validateSessionId('session-1234567890123'), 'session-1234567890123');
  assert.equal(
    validateSessionId('session-123e4567-e89b-42d3-a456-426614174000'),
    'session-123e4567-e89b-42d3-a456-426614174000',
  );
});

test('rejects session identifiers that can become paths', () => {
  for (const value of ['../current', 'session-../current', 'session-abc', 'C:\\temp\\session-1']) {
    assert.throws(() => validateSessionId(value));
  }
});
