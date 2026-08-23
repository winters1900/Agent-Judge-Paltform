import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWhitelisted,
  suggestWhitelistPattern,
  validateCommand,
  type WhitelistEntry,
} from './command-safety.ts';

const prefixEntry: WhitelistEntry = {
  id: 'test',
  pattern: 'npm run test',
  matchType: 'prefix',
  addedAt: new Date(0).toISOString(),
};

test('prefix rules match only a token boundary', () => {
  assert.equal(isWhitelisted('npm run test -- --watch', [prefixEntry]), true);
  assert.equal(isWhitelisted('npm run testing', [prefixEntry]), false);
});

test('Windows expansion and shell control characters fail closed', () => {
  for (const command of ['echo %PATH%', 'echo !TOKEN!', 'npm test\r\nwhoami', 'git status & whoami']) {
    const result = validateCommand(command, []);
    assert.equal(result.allowed, false, command);
    assert.equal(result.needsConfirmation, false, command);
  }
});

test('whitelist suggestions default to the exact normalized command', () => {
  assert.deepEqual(suggestWhitelistPattern('  npm   run   test  '), {
    pattern: 'npm run test',
    matchType: 'exact',
    label: 'npm run test',
  });
});
