import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { loadConfig } from '../config.js';
import type { IdentityRole } from '../discover/loader.js';
import { Store } from '../storage/store.js';
import type { ToolInvocation } from '../storage/types.js';
import { executeCall } from './call.js';
import { getCheckpointDiff, listCheckpoints } from './checkpoints.js';
import { Engine } from './engine.js';
import type { WorkerExecutor } from './executor.js';
import { RoleRegistry } from './role-registry.js';

const exec = promisify(execFile);

test('worker run passes policy, onToolCall and emit to the executor', async () => {
  const dataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'artificer-call-executor-'),
  );
  const config = loadConfig({
    ARTIFICER_EXEC_DIR: dataDir,
    LLM_API_KEY: 'test-key-not-used',
    PORT: '0',
  });
  const store = new Store(config.execDir);
  await store.init();
  const run = await store.createRun({
    role: 'worker',
    task: 'do it',
    model: 'test-model',
    status: 'queued',
  });

  let seen: Parameters<WorkerExecutor['execute']>[0] | undefined;
  const executor: WorkerExecutor = {
    name: 'stub',
    async execute(opts) {
      seen = opts;
      return { text: 'done' };
    },
  };
  const engine = new Engine(config, store);

  await executeCall(run, {
    resolveModel: () => {
      throw new Error('no model expected');
    },
    config,
    store,
    engine,
    executor,
    registry: new RoleRegistry(),
  });

  assert.ok(seen, 'executor was called');
  assert.ok(seen.policy, 'policy defined');
  assert.equal(typeof seen.onToolCall, 'function');
  assert.equal(typeof seen.emit, 'function');
  const invocation: ToolInvocation = {
    name: 'acp:read',
    input: {},
    output: 'ok',
    at: new Date().toISOString(),
  };
  const before = run.toolCalls.length;
  seen.onToolCall!(invocation);
  assert.equal(run.toolCalls.length, before + 1);
  assert.equal(run.toolCalls[before], invocation);
});

test('custom role passes its base role to the executor', async () => {
  const dataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'artificer-call-executor-'),
  );
  const config = loadConfig({
    ARTIFICER_EXEC_DIR: dataDir,
    LLM_API_KEY: 'test-key-not-used',
    PORT: '0',
  });
  const store = new Store(config.execDir);
  await store.init();
  const customRole: IdentityRole = {
    slug: 'security-auditor',
    name: 'Security Auditor',
    blurb: 'Finds bugs.',
    baseRole: 'reviewer',
    systemTemplate: 'You are {{agentName}} auditor.',
  };
  const registry = new RoleRegistry([customRole]);
  const run = await store.createRun({
    role: 'security-auditor',
    task: 'review it',
    model: 'test-model',
    status: 'queued',
  });

  let seen: Parameters<WorkerExecutor['execute']>[0] | undefined;
  const executor: WorkerExecutor = {
    name: 'stub',
    async execute(opts) {
      seen = opts;
      return { text: 'done' };
    },
  };
  const engine = new Engine(config, store, undefined, registry);

  await executeCall(run, {
    resolveModel: () => {
      throw new Error('no model expected');
    },
    config,
    store,
    engine,
    executor,
    registry,
  });

  assert.ok(seen, 'executor was called');
  assert.equal(seen.run.role, 'security-auditor');
  assert.equal(seen.role, 'reviewer');
});

test('worker tasks are checkpointed before and after, even when they fail', async () => {
  const dataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'artificer-call-executor-'),
  );
  const config = loadConfig({
    ARTIFICER_EXEC_DIR: dataDir,
    LLM_API_KEY: 'test-key-not-used',
    PORT: '0',
  });
  const store = new Store(config.execDir);
  await store.init();
  const engine = new Engine(config, store);
  const ws = await store.createWorkstream({
    title: 'Checkpointed',
    goal: 'Edit files',
    status: 'in_progress',
  });
  const repo = path.join(store.layout.workstreamWorkspace(ws.id), 'repo');
  await fs.mkdir(repo, { recursive: true });
  await exec('git', ['-C', repo, 'init', '-q']);
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  await exec('git', ['-C', repo, 'add', '-A']);
  await exec('git', [
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@t.test',
    'commit',
    '-q',
    '-m',
    'init',
  ]);

  const runWith = async (role: string, execute: WorkerExecutor['execute']) => {
    const run = await store.createRun({
      role,
      task: 'edit',
      workstreamId: ws.id,
      model: 'test-model',
      status: 'queued',
    });
    return executeCall(run, {
      resolveModel: () => {
        throw new Error('no model expected');
      },
      config,
      store,
      engine,
      executor: { name: 'stub', execute },
      registry: new RoleRegistry(),
    });
  };

  const passed = await runWith('worker', async () => {
    await fs.writeFile(path.join(repo, 'a.txt'), 'two\n');
    return { text: 'done' };
  });
  const failed = await runWith('worker', async () => {
    await fs.writeFile(path.join(repo, 'b.txt'), 'partial\n');
    throw new Error('executor crashed');
  });
  await runWith('reviewer', async () => ({ text: 'looks fine' }));

  assert.equal(passed.status, 'done');
  assert.equal(failed.status, 'failed');
  assert.deepEqual(
    (await listCheckpoints(repo, ws.id)).map(({ n, label }) => ({ n, label })),
    [
      { n: 1, label: `before worker task ${passed.id}` },
      { n: 2, label: `after worker task ${passed.id}` },
      { n: 3, label: `before worker task ${failed.id}` },
      { n: 4, label: `after worker task ${failed.id}` },
    ],
  );
  const first = await getCheckpointDiff(repo, ws.id, 1, 2);
  assert.match(first?.patch ?? '', /^\+two$/m);
  const second = await getCheckpointDiff(repo, ws.id, 3, 4);
  assert.match(second?.patch ?? '', /^\+partial$/m);
});
