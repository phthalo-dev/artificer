import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { promisify } from 'node:util';
import { loadConfig } from '../config.js';
import { captureCheckpoint } from '../engine/checkpoints.js';
import { Engine } from '../engine/engine.js';
import { Store } from '../storage/store.js';
import { createApp } from './app.js';

const exec = promisify(execFile);

async function bareOrigin(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'artificer-origin-'));
  const seed = path.join(root, 'seed');
  const origin = path.join(root, 'origin.git');
  await fs.mkdir(seed);
  await exec('git', ['-C', seed, 'init', '-q', '-b', 'main']);
  await exec('git', ['-C', seed, 'config', 'user.email', 't@t.test']);
  await exec('git', ['-C', seed, 'config', 'user.name', 'Test']);
  await fs.writeFile(path.join(seed, 'a.txt'), 'one\n');
  await exec('git', ['-C', seed, 'add', '-A']);
  await exec('git', ['-C', seed, 'commit', '-q', '-m', 'init']);
  await exec('git', ['clone', '--bare', seed, origin]);
  return origin;
}

async function buildApp(env: NodeJS.ProcessEnv = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'artificer-ws-api-'));
  const config = loadConfig({
    ARTIFICER_EXEC_DIR: dataDir,
    LLM_API_KEY: 'test-key-not-used',
    PORT: '0',
    ...env,
  });
  const store = new Store(config.execDir);
  await store.init();
  const engine = new Engine(config, store);
  return { app: createApp(engine), store, config, engine };
}

async function conversationFixture() {
  const origin = await bareOrigin();
  const fixture = await buildApp();
  const repoUrl = 'https://github.com/acme/app';
  fixture.config.repos = [{ id: 'app', url: repoUrl, baseBranch: 'main' }];
  const keys = [
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ] as const;
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${origin}/.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = repoUrl;
  return {
    ...fixture,
    origin,
    restore() {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

async function createChat(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      driver: 'conversation',
      title: 'Chat',
      goal: 'Look around',
      repoId: 'app',
    }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { workstream: { id: string } };
  return body.workstream.id;
}

test('mark done posts one message and leaves the worktree', async () => {
  const { app, store, restore } = await conversationFixture();
  try {
    const id = await createChat(app);
    const repo = path.join(store.layout.workstreamWorkspace(id), 'repo');
    const res = await app.request(`/api/workstreams/${id}/done`, {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    const ws = await store.getWorkstream(id);
    assert.equal(ws?.status, 'done');
    const messages = (await store.listMessages()).filter(
      (message) => message.workstreamId === id,
    );
    assert.equal(messages.length, 1);
    assert.equal(messages[0].content, 'Marked done.');
    assert.equal((await fs.stat(path.join(repo, '.git'))).isFile(), true);
  } finally {
    restore();
  }
});

test('POST /done rejects a machine workstream', async () => {
  const { app } = await buildApp();
  const createRes = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Machine',
      goal: 'Work',
      autostart: false,
    }),
  });
  const { workstreamId } = (await createRes.json()) as {
    workstreamId: string;
  };
  const res = await app.request(`/api/workstreams/${workstreamId}/done`, {
    method: 'POST',
  });
  assert.equal(res.status, 409);
});

test('POST /done rejects a conversation with a running worker', async () => {
  const { app, store, restore } = await conversationFixture();
  try {
    const id = await createChat(app);
    await store.createRun({
      role: 'worker',
      task: 'busy',
      workstreamId: id,
      status: 'running',
    });
    const res = await app.request(`/api/workstreams/${id}/done`, {
      method: 'POST',
    });
    assert.equal(res.status, 409);
    assert.equal((await store.getWorkstream(id))?.status, 'in_progress');
  } finally {
    restore();
  }
});

test('a conversation stores the instance executor and an explicit base commit', async () => {
  const { app, store, config, origin, restore } = await conversationFixture();
  try {
    config.executor = 'claude-code';
    const seed = await fs.mkdtemp(path.join(os.tmpdir(), 'artificer-base-'));
    await exec('git', ['clone', '-q', origin, seed]);
    await exec('git', ['-C', seed, 'config', 'user.email', 't@t.test']);
    await exec('git', ['-C', seed, 'config', 'user.name', 'Test']);
    const baseCommit = (
      await exec('git', ['-C', seed, 'rev-parse', 'HEAD'])
    ).stdout.trim();
    await fs.writeFile(path.join(seed, 'b.txt'), 'two\n');
    await exec('git', ['-C', seed, 'add', '-A']);
    await exec('git', ['-C', seed, 'commit', '-q', '-m', 'second']);
    await exec('git', ['-C', seed, 'push', '-q', 'origin', 'HEAD:main']);

    const created = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Chat',
        goal: 'Look around',
        repoId: 'app',
        baseCommit,
      }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { workstream: { id: string } };
    const ws = await store.getWorkstream(body.workstream.id);
    assert.equal(ws?.executor, 'claude-code');
    assert.equal(ws?.baseCommit, baseCommit);
    const head = (
      await exec('git', [
        '-C',
        path.join(store.layout.workstreamWorkspace(ws!.id), 'repo'),
        'rev-parse',
        'HEAD',
      ])
    ).stdout.trim();
    assert.equal(head, baseCommit);

    const builtin = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Loop',
        goal: 'Use the built-in loop',
        repoId: 'app',
        executor: 'llm',
      }),
    });
    assert.equal(builtin.status, 201);
    const builtinBody = (await builtin.json()) as {
      workstream: { id: string };
    };
    assert.equal(
      (await store.getWorkstream(builtinBody.workstream.id))?.executor,
      'llm',
    );

    const rejected = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Nope',
        goal: 'Reject machine fields',
        repoId: 'app',
        autostart: false,
      }),
    });
    assert.equal(rejected.status, 400);
  } finally {
    restore();
  }
});

test('conversation create accepts, persists, and validates acp executors', async () => {
  const { app, store, restore } = await conversationFixture();
  try {
    const post = (executor: unknown) =>
      app.request('/api/workstreams', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          driver: 'conversation',
          title: 'Acp',
          goal: 'Talk to an acp agent',
          repoId: 'app',
          executor,
        }),
      });

    const ok = await post({ type: 'acp', command: 'gemini', args: ['--acp'] });
    assert.equal(ok.status, 201);
    const body = (await ok.json()) as { workstream: { id: string } };
    assert.deepEqual(
      (await store.getWorkstream(body.workstream.id))?.executor,
      {
        type: 'acp',
        command: 'gemini',
        args: ['--acp'],
      },
    );

    assert.equal((await post({ type: 'acp', command: 'gemini' })).status, 400);
    assert.equal(
      (await post({ type: 'acp', command: 'x', args: [], agent: 'codex' }))
        .status,
      400,
    );
    assert.equal(
      (
        await post({
          type: 'acp',
          agent: 'opencode',
          model: 'opencode/x',
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await post({
          type: 'acp',
          agent: 'opencode',
          command: 'x',
          args: [],
        })
      ).status,
      400,
    );
    assert.equal((await post({ type: 'acp', agent: 'codex' })).status, 400);
    assert.equal(
      (await post({ type: 'acp', agent: 'opencode', args: [] })).status,
      400,
    );
    const badConfig = await post({
      type: 'acp',
      agent: 'opencode',
      env: { OPENCODE_CONFIG_CONTENT: '{bad' },
    });
    assert.equal(badConfig.status, 400);
    assert.match(
      await badConfig.text(),
      /OPENCODE_CONFIG_CONTENT is not valid JSON/,
    );
    const configDir = await post({
      type: 'acp',
      agent: 'opencode',
      env: { OPENCODE_CONFIG_DIR: '/tmp/x' },
    });
    assert.equal(configDir.status, 400);
    assert.match(await configDir.text(), /OPENCODE_CONFIG_DIR cannot be set/);
  } finally {
    restore();
  }
});

test('stop posts no conversation reply', async () => {
  const { app, store, engine, restore } = await conversationFixture();
  try {
    const created = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Chat',
        goal: 'Look around',
        repoId: 'app',
        executor: {
          type: 'cli',
          command: 'sh',
          args: ['-c', 'sleep 30'],
          promptMode: 'stdin',
          timeout: 2000,
        },
      }),
    });
    assert.equal(created.status, 201);
    const id = ((await created.json()) as { workstream: { id: string } })
      .workstream.id;
    const posted = await app.request(`/api/workstreams/${id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'hello' }),
    });
    assert.equal(posted.status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const runs = await store.listRunsForWorkstream(id);
      if (runs.some((run) => run.status === 'running')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const cancelled = await app.request(`/api/workstreams/${id}/cancel`, {
      method: 'POST',
    });
    assert.equal(cancelled.status, 200);
    await waitForIdle(engine, store, id);
    const messages = (await store.listMessages()).filter(
      (message) => message.workstreamId === id,
    );
    assert.deepEqual(
      messages.map((message) => message.direction),
      ['inbound'],
    );
  } finally {
    restore();
  }
});

test('cancel marks a conversation cancelled without a cancelled error bubble', async () => {
  const { app, store, restore } = await conversationFixture();
  try {
    const id = await createChat(app);
    const res = await app.request(`/api/workstreams/${id}/cancel`, {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    assert.equal((await store.getWorkstream(id))?.status, 'cancelled');
    const messages = (await store.listMessages()).filter(
      (message) => message.workstreamId === id,
    );
    assert.equal(messages.length, 0);
  } finally {
    restore();
  }
});

test('POST /workstreams with autostart=false creates a held workstream and no runs', async () => {
  const { app, store } = await buildApp();

  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'requests bug',
      goal: 'Fix urllib3 exception wrapping in adapters.py',
      repoUrl: 'https://github.com/psf/requests.git',
      baseCommit: '0be38a0c37c59c4b66ce908731da15b401655113',
      autostart: false,
    }),
  });
  assert.equal(res.status, 202);
  const body = (await res.json()) as {
    workstreamId: string;
    messageId: string;
  };
  assert.ok(body.workstreamId, 'returns a workstreamId');
  assert.ok(body.messageId, 'returns a messageId for cost attribution');

  // The workstream exists, carries the repo fields, and is pending.
  const ws = await store.getWorkstream(body.workstreamId);
  assert.equal(ws?.status, 'pending');
  assert.equal(ws?.repoUrl, 'https://github.com/psf/requests.git');
  assert.equal(ws?.baseCommit, '0be38a0c37c59c4b66ce908731da15b401655113');

  // No communicator and — crucially — no orchestrator run yet: the agent is
  // held until kickoff, which is what lets the harness preflight-clone first.
  const runs = await store.listRunsForWorkstream(body.workstreamId);
  assert.equal(runs.length, 0, 'orchestrator must not start before kickoff');

  // The inbound message exists so cost/usage still attribute to one origin.
  const messages = await store.listMessages();
  assert.ok(messages.some((m) => m.id === body.messageId));
});

test('POST /workstreams/:id/start rejects an unknown workstream', async () => {
  const { app } = await buildApp();
  const res = await app.request('/api/workstreams/ws_does_not_exist/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messageId: 'msg_x' }),
  });
  assert.equal(res.status, 404);
});

test('POST /workstreams rejects a request missing title/goal', async () => {
  const { app } = await buildApp();
  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goal: 'no title' }),
  });
  assert.equal(res.status, 400);
});

test('POST /workstreams conversation rejects an unknown repo and writes nothing', async () => {
  const { app, store } = await buildApp();
  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      driver: 'conversation',
      title: 'Chat',
      goal: 'Look around',
      repoId: 'missing',
    }),
  });
  assert.equal(res.status, 400);
  assert.equal((await store.listWorkstreams()).length, 0);
});

test('POST /workstreams conversation creates a worktree and returns 201', async () => {
  const origin = await bareOrigin();
  const { app, store, config } = await buildApp();
  const repoUrl = 'https://github.com/acme/app';
  config.repos = [{ id: 'app', url: repoUrl, baseBranch: 'main' }];
  const keys = [
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ] as const;
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${origin}/.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = repoUrl;
  try {
    const res = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Chat',
        goal: 'Look around',
        repoId: 'app',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      workstream: { id: string; status: string; repoUrl: string };
    };
    assert.equal(body.workstream.status, 'in_progress');
    assert.equal(body.workstream.repoUrl, repoUrl);
    const gitFile = path.join(
      store.layout.workstreamWorkspace(body.workstream.id),
      'repo',
      '.git',
    );
    assert.equal((await fs.stat(gitFile)).isFile(), true);
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('POST /workstreams/:id/worktree/remove rejects active work and preserves the shared checkout', async () => {
  const origin = await bareOrigin();
  const { app, store, config } = await buildApp();
  const repoUrl = 'https://github.com/acme/app';
  config.repos = [{ id: 'app', url: repoUrl, baseBranch: 'main' }];
  const keys = [
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ] as const;
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${origin}/.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = repoUrl;
  try {
    const createRes = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Chat',
        goal: 'Look around',
        repoId: 'app',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      workstream: { id: string };
    };
    const id = created.workstream.id;

    const activeRes = await app.request(
      `/api/workstreams/${id}/worktree/remove`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(activeRes.status, 409);
    assert.match(await activeRes.text(), /in_progress/);

    await store.updateWorkstream(id, { status: 'done' });
    const removeRes = await app.request(
      `/api/workstreams/${id}/worktree/remove`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(removeRes.status, 200);
    assert.deepEqual(await removeRes.json(), { ok: true });
    await assert.rejects(
      fs.access(path.join(store.layout.workstreamWorkspace(id), 'repo')),
    );
    await fs.access(path.join(config.execDir, 'repos', 'app'));
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a second message while a worker run is queued returns 409', async () => {
  const origin = await bareOrigin();
  const { app, store, config } = await buildApp();
  const repoUrl = 'https://github.com/acme/app';
  config.repos = [{ id: 'app', url: repoUrl, baseBranch: 'main' }];
  const keys = [
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ] as const;
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${origin}/.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = repoUrl;
  try {
    const createRes = await app.request('/api/workstreams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'conversation',
        title: 'Chat',
        goal: 'Look around',
        repoId: 'app',
      }),
    });
    const created = (await createRes.json()) as {
      workstream: { id: string };
    };
    await store.createRun({
      role: 'worker',
      task: 'busy',
      workstreamId: created.workstream.id,
    });
    const res = await app.request(
      `/api/workstreams/${created.workstream.id}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'hello' }),
      },
    );
    assert.equal(res.status, 409);
    assert.match(await res.text(), /still working/i);
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('GET /repos returns 400 when two entries normalize to the same URL', async () => {
  const { app, config } = await buildApp();
  config.repos = [
    { id: 'app', url: 'https://github.com/a/b.git', baseBranch: 'main' },
    { id: 'app2', url: 'git@github.com:a/b.git', baseBranch: 'main' },
  ];
  const res = await app.request('/api/repos');
  assert.equal(res.status, 400);
});

test('POST /workstreams conversation deletes the record when worktree add fails', async () => {
  const { app, store, config } = await buildApp();
  config.repos = [
    {
      id: 'app',
      url: 'https://github.com/acme/missing',
      baseBranch: 'main',
    },
  ];
  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      driver: 'conversation',
      title: 'Chat',
      goal: 'Look around',
      repoId: 'app',
    }),
  });
  assert.equal(res.status, 500);
  assert.equal((await store.listWorkstreams()).length, 0);
});

test('GET /workstreams/:id includes retry-counter progress with caps', async () => {
  const { app, store } = await buildApp();

  const res = await app.request('/api/workstreams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'progress test',
      goal: 'Do a thing',
      autostart: false,
    }),
  });
  const { workstreamId } = (await res.json()) as { workstreamId: string };

  await store.createReview({
    workstreamId,
    target: 'work',
    stage: 'work',
    approved: false,
    notes: 'not quite',
  });

  const detailRes = await app.request(`/api/workstreams/${workstreamId}`);
  assert.equal(detailRes.status, 200);
  const body = (await detailRes.json()) as {
    progress: {
      reviewCycles: { count: number; max: number };
      workerRunsSinceReview: { count: number; max: number };
      noProgressRepeats: { count: number; max: number };
      consecutiveFailedRuns: { count: number; max: number };
      plannerAttempts: { count: number; max: number };
      totalRuns: { count: number; max: number };
    };
  };

  assert.equal(body.progress.reviewCycles.count, 1);
  assert.equal(body.progress.reviewCycles.max, 3);
  assert.equal(body.progress.totalRuns.count, 0);
  assert.ok(body.progress.totalRuns.max > 0);
});

test('GET /workstreams/:id includes the resolved executor', async () => {
  const { app, store, config } = await buildApp();
  const builtIn = await store.createWorkstream({
    title: 'Built-in executor',
    goal: 'Show the built-in executor',
  });
  const builtInBody = (await (
    await app.request(`/api/workstreams/${builtIn.id}`)
  ).json()) as { resolvedExecutor?: string | null };
  assert.equal(builtInBody.resolvedExecutor, null);

  config.executor = 'claude-code';
  const inherited = await store.createWorkstream({
    title: 'Inherited executor',
    goal: 'Show the configured executor',
  });
  const overridden = await store.createWorkstream({
    title: 'Override executor',
    goal: 'Show the workstream executor',
    executor: 'cursor-agent',
  });

  const inheritedBody = (await (
    await app.request(`/api/workstreams/${inherited.id}`)
  ).json()) as { resolvedExecutor?: string };
  const overriddenBody = (await (
    await app.request(`/api/workstreams/${overridden.id}`)
  ).json()) as { resolvedExecutor?: string };

  assert.equal(inheritedBody.resolvedExecutor, 'claude-code');
  assert.equal(overriddenBody.resolvedExecutor, 'cursor-agent');
});

async function waitForIdle(engine: Engine, store: Store, id: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const state = await engine.getState();
    const runs = await store.listRunsForWorkstream(id);
    const busyRun = runs.some(
      (run) => run.status === 'queued' || run.status === 'running',
    );
    if (attempt >= 5 && !state.busy && !busyRun) return;
  }
  assert.fail('scheduler did not go idle');
}

test('mark done leaves exactly one message once the scheduler is idle', async () => {
  const { app, store, engine, restore } = await conversationFixture();
  try {
    const id = await createChat(app);
    const res = await app.request(`/api/workstreams/${id}/done`, {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    await waitForIdle(engine, store, id);
    const messages = (await store.listMessages()).filter(
      (message) => message.workstreamId === id,
    );
    assert.deepEqual(
      messages.map((message) => message.content),
      ['Marked done.'],
    );
    const runs = await store.listRunsForWorkstream(id);
    assert.equal(
      runs.some((run) => run.role === 'receipt'),
      false,
    );
  } finally {
    restore();
  }
});

test('a queued conversation turn after mark done fails cancelled and posts nothing', async () => {
  const { app, store, engine, restore } = await conversationFixture();
  try {
    const id = await createChat(app);
    const run = await store.createRun({
      role: 'worker',
      task: 'late turn',
      workstreamId: id,
    });
    await store.updateWorkstream(id, { status: 'done' });
    await (
      engine as unknown as { runOne(runId: string): Promise<void> }
    ).runOne(run.id);
    const saved = await store.getRun(run.id);
    assert.equal(saved?.status, 'failed');
    assert.equal(saved?.error, 'cancelled');
    const messages = (await store.listMessages()).filter(
      (message) => message.workstreamId === id,
    );
    assert.equal(messages.length, 0);
  } finally {
    restore();
  }
});

test('a done machine workstream with its own clone can be removed', async () => {
  const origin = await bareOrigin();
  const { app, store, config } = await buildApp();
  config.repos = [
    { id: 'other', url: 'https://github.com/acme/other', baseBranch: 'main' },
  ];
  const reposDir = path.join(config.execDir, 'repos');
  await fs.mkdir(path.join(reposDir, 'other'), { recursive: true });
  await fs.writeFile(path.join(reposDir, 'other', 'keep.txt'), 'keep\n');
  const ws = await store.createWorkstream({
    title: 'Machine',
    goal: 'Work',
    repoUrl: origin,
    status: 'done',
  });
  const workspaceDir = store.layout.workstreamWorkspace(ws.id);
  await fs.mkdir(workspaceDir, { recursive: true });
  await exec('git', ['clone', '-q', origin, path.join(workspaceDir, 'repo')]);

  const res = await app.request(`/api/workstreams/${ws.id}/worktree/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  await assert.rejects(fs.access(path.join(workspaceDir, 'repo')));
  assert.deepEqual(await fs.readdir(reposDir), ['other']);
  assert.equal(
    await fs.readFile(path.join(reposDir, 'other', 'keep.txt'), 'utf8'),
    'keep\n',
  );
});

test('conversation chat stays out of the inbox and channel fallback', async () => {
  const { app, store, engine, restore } = await conversationFixture();
  try {
    await store.appendMessage({
      direction: 'inbound',
      content: 'from slack',
      channelContext: { name: 'slack', metadata: { channel: 'C1' } },
    });
    const id = await createChat(app);
    await store.appendMessage({
      direction: 'inbound',
      content: 'chat question',
      workstreamId: id,
    });
    await store.appendMessage({
      direction: 'outbound',
      content: 'chat answer',
      workstreamId: id,
    });
    const machine = await store.createWorkstream({
      title: 'Machine',
      goal: 'Work',
      status: 'done',
    });
    await store.appendMessage({
      direction: 'outbound',
      content: 'machine receipt',
      workstreamId: machine.id,
    });

    const res = await app.request('/api/messages');
    const body = (await res.json()) as { messages: Array<{ content: string }> };
    assert.deepEqual(
      body.messages.map((message) => message.content),
      ['from slack', 'machine receipt'],
    );
    const resolve = (
      engine as unknown as {
        resolveChannelContext(id?: string): Promise<unknown>;
      }
    ).resolveChannelContext.bind(engine);
    assert.equal(await resolve(id), undefined);
    assert.deepEqual(await resolve(machine.id), {
      name: 'slack',
      metadata: { channel: 'C1' },
    });
  } finally {
    restore();
  }
});

test('GET /api/executors lists built-ins then certified presets', async () => {
  const { app } = await buildApp();
  const res = await app.request('/api/executors');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    executors: Array<{
      id: string;
      executor: unknown;
      permissionEnforcement?: string;
    }>;
  };
  assert.deepEqual(
    body.executors.map((e) => e.id),
    ['instance', 'llm', 'claude-code', 'cursor-agent', 'acp:opencode'],
  );
  const opencode = body.executors[4];
  assert.deepEqual(opencode.executor, { type: 'acp', agent: 'opencode' });
  assert.equal(opencode.permissionEnforcement, 'acp-requests');
});

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function chatTurn(
  fixture: Awaited<ReturnType<typeof conversationFixture>>,
  script: string,
): Promise<{ id: string; repo: string; runId: string }> {
  const { app, engine, store } = fixture;
  const created = await app.request(
    '/api/workstreams',
    json({
      driver: 'conversation',
      title: 'Chat',
      goal: 'Edit files',
      repoId: 'app',
      executor: {
        type: 'cli',
        command: 'sh',
        args: ['-c', script],
        promptMode: 'stdin',
        timeout: 10_000,
      },
    }),
  );
  assert.equal(created.status, 201);
  const id = ((await created.json()) as { workstream: { id: string } })
    .workstream.id;
  const posted = await app.request(
    `/api/workstreams/${id}/messages`,
    json({ content: 'go' }),
  );
  assert.equal(posted.status, 202);
  await waitForIdle(engine, store, id);
  const [run] = (await store.listRunsForWorkstream(id)).filter(
    (candidate) => candidate.role === 'worker',
  );
  return {
    id,
    repo: path.join(store.layout.workstreamWorkspace(id), 'repo'),
    runId: run.id,
  };
}

async function checkpointLabels(
  app: ReturnType<typeof createApp>,
  id: string,
): Promise<string[]> {
  const res = await app.request(`/api/workstreams/${id}/checkpoints`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    checkpoints: Array<{ n: number; label: string; capturedAt: string }>;
  };
  return body.checkpoints.map((checkpoint) => checkpoint.label);
}

test('a conversation turn is checkpointed, diffed, and restored over the API', async () => {
  const fixture = await conversationFixture();
  const { app } = fixture;
  try {
    const { id, repo, runId } = await chatTurn(
      fixture,
      'echo changed > a.txt && echo new > b.txt && echo done',
    );

    const listRes = await app.request(`/api/workstreams/${id}/checkpoints`);
    const listed = (await listRes.json()) as {
      checkpoints: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      listed.checkpoints.map(({ n, label }) => ({ n, label })),
      [
        { n: 1, label: `before conversation turn ${runId}` },
        { n: 2, label: `after conversation turn ${runId}` },
      ],
    );
    assert.deepEqual(Object.keys(listed.checkpoints[0]).sort(), [
      'capturedAt',
      'label',
      'n',
    ]);

    const diffRes = await app.request(`/api/workstreams/${id}/diff`);
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()) as {
      patch: string;
      from: number;
      to: number;
    };
    assert.equal(diff.from, 1);
    assert.equal(diff.to, 2);
    assert.match(diff.patch, /^-one$/m);
    assert.match(diff.patch, /^\+changed$/m);
    assert.match(diff.patch, /^\+new$/m);

    const restoreRes = await app.request(
      `/api/workstreams/${id}/restore`,
      json({ n: 1 }),
    );
    assert.equal(restoreRes.status, 200);
    assert.deepEqual(await restoreRes.json(), { ok: true });
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');
    await assert.rejects(fs.access(path.join(repo, 'b.txt')));
    assert.deepEqual((await checkpointLabels(app, id)).slice(2), [
      'before restore to checkpoint 1',
      'after restore to checkpoint 1',
    ]);
    const restoredRes = await app.request(
      `/api/workstreams/${id}/diff?from=1&to=4`,
    );
    assert.deepEqual(await restoredRes.json(), { patch: '', from: 1, to: 4 });
  } finally {
    fixture.restore();
  }
});

test('a failed conversation turn still gets its after checkpoint', async () => {
  const fixture = await conversationFixture();
  try {
    const { id, runId } = await chatTurn(
      fixture,
      'echo partial > a.txt; exit 3',
    );
    assert.equal((await fixture.store.getRun(runId))?.status, 'failed');
    assert.deepEqual(await checkpointLabels(fixture.app, id), [
      `before conversation turn ${runId}`,
      `after conversation turn ${runId}`,
    ]);
    const res = await fixture.app.request(`/api/workstreams/${id}/diff`);
    assert.match(
      ((await res.json()) as { patch: string }).patch,
      /^\+partial$/m,
    );
  } finally {
    fixture.restore();
  }
});

test('checkpoint routes return 404 for an unknown workstream', async () => {
  const { app } = await buildApp();
  for (const res of [
    await app.request('/api/workstreams/ws_missing/checkpoints'),
    await app.request('/api/workstreams/ws_missing/diff'),
    await app.request('/api/workstreams/ws_missing/restore', json({ n: 1 })),
  ]) {
    assert.equal(res.status, 404);
  }
});

test('checkpoint routes sit behind the API key', async () => {
  const { app, store } = await buildApp({ ARTIFICER_API_KEY: 'secret' });
  const ws = await store.createWorkstream({ title: 'W', goal: 'G' });
  for (const res of [
    await app.request(`/api/workstreams/${ws.id}/checkpoints`),
    await app.request(`/api/workstreams/${ws.id}/diff`),
    await app.request(`/api/workstreams/${ws.id}/restore`, json({ n: 1 })),
  ]) {
    assert.equal(res.status, 401);
  }
});

test('a workstream that has not run reports no checkpoints rather than an error', async () => {
  const { app, store } = await buildApp();
  const ws = await store.createWorkstream({
    title: 'W',
    goal: 'G',
    status: 'done',
  });
  assert.deepEqual(await checkpointLabels(app, ws.id), []);
  const diffRes = await app.request(`/api/workstreams/${ws.id}/diff`);
  assert.equal(diffRes.status, 200);
  assert.deepEqual(await diffRes.json(), { patch: null });
  const restoreRes = await app.request(
    `/api/workstreams/${ws.id}/restore`,
    json({ n: 1 }),
  );
  assert.equal(restoreRes.status, 404);
});

test('checkpoint routes reject malformed numbers and unknown checkpoints', async () => {
  const origin = await bareOrigin();
  const { app, store } = await buildApp();
  const ws = await store.createWorkstream({
    title: 'Machine',
    goal: 'Work',
    status: 'done',
  });
  const repo = path.join(store.layout.workstreamWorkspace(ws.id), 'repo');
  await exec('git', ['clone', '-q', origin, repo]);
  await captureCheckpoint(repo, ws.id, 'only');

  for (const query of ['from=abc', 'from=0', 'to=1.5']) {
    const res = await app.request(`/api/workstreams/${ws.id}/diff?${query}`);
    assert.equal(res.status, 400, query);
  }
  for (const body of [{}, { n: 0 }, { n: 1.5 }, { n: '1' }]) {
    const res = await app.request(
      `/api/workstreams/${ws.id}/restore`,
      json(body),
    );
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const missingDiff = await app.request(`/api/workstreams/${ws.id}/diff?to=9`);
  assert.equal(missingDiff.status, 404);
  const missingRestore = await app.request(
    `/api/workstreams/${ws.id}/restore`,
    json({ n: 9 }),
  );
  assert.equal(missingRestore.status, 404);
  assert.deepEqual(await checkpointLabels(app, ws.id), ['only']);
});

test('restore is refused while a run is in flight or a machine workstream is active', async () => {
  const fixture = await conversationFixture();
  const { app, store } = fixture;
  try {
    const chatId = await createChat(app);
    const chatRepo = path.join(
      store.layout.workstreamWorkspace(chatId),
      'repo',
    );
    await captureCheckpoint(chatRepo, chatId, 'first');
    await store.createRun({
      role: 'worker',
      task: 'busy',
      workstreamId: chatId,
      status: 'running',
    });
    const busyChat = await app.request(
      `/api/workstreams/${chatId}/restore`,
      json({ n: 1 }),
    );
    assert.equal(busyChat.status, 409);
    assert.match(await busyChat.text(), /running/);

    const machine = await store.createWorkstream({
      title: 'Machine',
      goal: 'Work',
      status: 'in_progress',
    });
    const machineRepo = path.join(
      store.layout.workstreamWorkspace(machine.id),
      'repo',
    );
    await exec('git', ['clone', '-q', fixture.origin, machineRepo]);
    await captureCheckpoint(machineRepo, machine.id, 'first');
    const active = await app.request(
      `/api/workstreams/${machine.id}/restore`,
      json({ n: 1 }),
    );
    assert.equal(active.status, 409);
    assert.match(await active.text(), /in_progress/);
    assert.deepEqual(await checkpointLabels(app, machine.id), ['first']);

    await store.updateWorkstream(machine.id, { status: 'done' });
    const idle = await app.request(
      `/api/workstreams/${machine.id}/restore`,
      json({ n: 1 }),
    );
    assert.equal(idle.status, 200);
  } finally {
    fixture.restore();
  }
});
