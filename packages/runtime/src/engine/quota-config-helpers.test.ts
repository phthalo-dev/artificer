import assert from 'node:assert/strict';
import { test } from 'vitest';
import { executorAccountId } from './quota-config-helpers.js';

test('executorAccountId names acp accounts by command basename', () => {
  assert.equal(
    executorAccountId({
      type: 'acp',
      command: '/usr/local/bin/gemini',
      args: ['--acp'],
    }),
    'acp:gemini',
  );
});

test('executorAccountId names the opencode preset', () => {
  assert.equal(
    executorAccountId({ type: 'acp', agent: 'opencode' }),
    'acp:opencode',
  );
});

test('executorAccountId does not throw for a config that no longer resolves', () => {
  assert.equal(
    executorAccountId({
      type: 'acp',
      agent: 'opencode',
      env: { OPENCODE_CONFIG_CONTENT: '{nope' },
    }),
    'acp:opencode',
  );
  assert.equal(executorAccountId({ type: 'acp' }), undefined);
  assert.equal(
    executorAccountId({ type: 'acp', command: '/usr/bin/opencode', args: [] }),
    'acp:custom:opencode',
  );
});
