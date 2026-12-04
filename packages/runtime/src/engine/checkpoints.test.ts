import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import {
  CheckpointNotFound,
  captureCheckpoint,
  captureWorkspaceCheckpoint,
  getCheckpointDiff,
  listCheckpoints,
  restoreCheckpoint,
} from './checkpoints.js';

const exec = promisify(execFile);
const WS = 'ws_test';

async function git(dir: string, ...args: string[]): Promise<string> {
  return (await exec('git', ['-C', dir, ...args])).stdout;
}

/**
 * A repo on `main` with one commit holding tracked.txt, keep.txt, a
 * .gitignore, and build.log, which is tracked even though .gitignore matches
 * it. No identity is written to the repo config.
 */
async function tempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'artificer-ckpt-test-'));
  await git(dir, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'one\n');
  await fs.writeFile(path.join(dir, 'keep.txt'), 'keep\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '*.log\nignored/\n');
  await fs.writeFile(path.join(dir, 'build.log'), 'tracked log\n');
  await git(dir, 'add', '-A');
  await git(dir, 'add', '-f', 'build.log');
  await git(
    dir,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@t.test',
    'commit',
    '-q',
    '-m',
    'init',
  );
  return dir;
}

async function treeFiles(dir: string, sha: string): Promise<string[]> {
  return (await git(dir, 'ls-tree', '-r', '--name-only', sha))
    .trim()
    .split('\n');
}

test('capture includes untracked files and leaves ignored ones out', async () => {
  const dir = await tempRepo();
  await fs.writeFile(path.join(dir, 'new.txt'), 'untracked\n');
  await fs.mkdir(path.join(dir, 'ignored'));
  await fs.writeFile(path.join(dir, 'ignored', 'cache'), 'x\n');

  const { sha } = await captureCheckpoint(dir, WS, 'label');

  assert.equal(await git(dir, 'show', `${sha}:new.txt`), 'untracked\n');
  assert.deepEqual(await treeFiles(dir, sha), [
    '.gitignore',
    'build.log',
    'keep.txt',
    'new.txt',
    'tracked.txt',
  ]);
});

test('capture keeps tracked files that .gitignore matches', async () => {
  const dir = await tempRepo();
  const { sha } = await captureCheckpoint(dir, WS, 'label');
  assert.equal(await git(dir, 'show', `${sha}:build.log`), 'tracked log\n');
});

test('capture never stages .git and leaves the real index alone', async () => {
  const dir = await tempRepo();
  await fs.writeFile(path.join(dir, 'new.txt'), 'untracked\n');
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'edited\n');
  const stageBefore = await git(dir, 'ls-files', '--stage');
  const statusBefore = await git(dir, 'status', '--porcelain');

  const { sha } = await captureCheckpoint(dir, WS, 'label');

  assert.equal(
    (await treeFiles(dir, sha)).some(
      (file) => file === '.git' || file.startsWith('.git/'),
    ),
    false,
  );
  assert.equal(await git(dir, 'ls-files', '--stage'), stageBefore);
  assert.equal(await git(dir, 'status', '--porcelain'), statusBefore);
});

test('a checkpoint is unreachable from HEAD and leaves the branch alone', async () => {
  const dir = await tempRepo();
  const branchBefore = await git(dir, 'rev-parse', 'refs/heads/main');
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'edited\n');

  const { sha } = await captureCheckpoint(dir, WS, 'label');

  await assert.rejects(git(dir, 'merge-base', '--is-ancestor', sha, 'HEAD'));
  assert.equal(await git(dir, 'rev-parse', 'refs/heads/main'), branchBefore);
  assert.equal(
    (await git(dir, 'symbolic-ref', 'HEAD')).trim(),
    'refs/heads/main',
  );
});

test('capture works without a configured git identity', async () => {
  const dir = await tempRepo();
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'user.useConfigOnly');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
  try {
    const { n } = await captureCheckpoint(dir, WS, 'label');
    assert.equal(n, 1);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('numbering starts at 1 and lists in numeric order past 9', async () => {
  const dir = await tempRepo();
  const numbers: number[] = [];
  for (let i = 1; i <= 11; i += 1) {
    await fs.writeFile(path.join(dir, 'tracked.txt'), `v${i}\n`);
    numbers.push((await captureCheckpoint(dir, WS, `capture ${i}`)).n);
  }
  const expected = Array.from({ length: 11 }, (_, i) => i + 1);
  assert.deepEqual(numbers, expected);
  assert.deepEqual(
    (await listCheckpoints(dir, WS)).map((checkpoint) => checkpoint.n),
    expected,
  );
  await git(
    dir,
    'show-ref',
    '--verify',
    '--quiet',
    `refs/artificer/checkpoints/${WS}/11`,
  );
});

test('overlapping captures each get their own number', async () => {
  const dir = await tempRepo();
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      captureCheckpoint(dir, WS, `parallel ${i}`),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.n).sort((a, b) => a - b),
    [1, 2, 3, 4],
  );
  assert.equal((await listCheckpoints(dir, WS)).length, 4);
});

test('listCheckpoints returns n, label, sha, and capturedAt in order', async () => {
  const dir = await tempRepo();
  const startedAt = Date.now() - 1000;
  const first = await captureCheckpoint(dir, WS, 'before worker task run_1');
  const second = await captureCheckpoint(dir, WS, 'after worker task run_1');

  const listed = await listCheckpoints(dir, WS);

  assert.deepEqual(
    listed.map(({ n, sha, label }) => ({ n, sha, label })),
    [
      { n: 1, sha: first.sha, label: 'before worker task run_1' },
      { n: 2, sha: second.sha, label: 'after worker task run_1' },
    ],
  );
  for (const checkpoint of listed) {
    assert.ok(Date.parse(checkpoint.capturedAt) >= startedAt);
  }
  assert.ok(
    Date.parse(listed[0].capturedAt) <= Date.parse(listed[1].capturedAt),
  );
});

test('checkpoints of one workstream stay out of a similarly named one', async () => {
  const dir = await tempRepo();
  await captureCheckpoint(dir, 'ws_1', 'one');
  await captureCheckpoint(dir, 'ws_10', 'ten');
  assert.deepEqual(
    (await listCheckpoints(dir, 'ws_1')).map((checkpoint) => checkpoint.label),
    ['one'],
  );
});

test('getCheckpointDiff matches git diff between the two checkpoint refs', async () => {
  const dir = await tempRepo();
  await captureCheckpoint(dir, WS, 'first');
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'two\n');
  await fs.writeFile(path.join(dir, 'new.txt'), 'brand new\n');
  await fs.rm(path.join(dir, 'keep.txt'));
  await captureCheckpoint(dir, WS, 'second');

  const expected = await git(
    dir,
    'diff',
    `refs/artificer/checkpoints/${WS}/1`,
    `refs/artificer/checkpoints/${WS}/2`,
  );
  const diff = await getCheckpointDiff(dir, WS, 1, 2);

  assert.deepEqual(diff, { patch: expected, from: 1, to: 2 });
  assert.match(expected, /^-one$/m);
  assert.match(expected, /^\+two$/m);
  assert.match(expected, /^\+brand new$/m);
  assert.match(expected, /deleted file mode/);
  assert.deepEqual(await getCheckpointDiff(dir, WS), diff);
});

test('getCheckpointDiff is undefined without checkpoints and rejects an unknown one', async () => {
  const dir = await tempRepo();
  assert.equal(await getCheckpointDiff(dir, WS), undefined);
  await captureCheckpoint(dir, WS, 'first');
  await assert.rejects(getCheckpointDiff(dir, WS, 1, 7), CheckpointNotFound);
});

test('restore resets files to the checkpoint and leaves HEAD and the branch alone', async () => {
  const dir = await tempRepo();
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'draft\n');
  await fs.writeFile(path.join(dir, 'untracked.txt'), 'scratch\n');
  const checkpoint = await captureCheckpoint(dir, WS, 'first');

  await fs.writeFile(path.join(dir, 'tracked.txt'), 'later\n');
  await fs.rm(path.join(dir, 'keep.txt'));
  await fs.rm(path.join(dir, 'untracked.txt'));
  await fs.mkdir(path.join(dir, 'nested', 'deeper'), { recursive: true });
  await fs.writeFile(path.join(dir, 'nested', 'deeper', 'added.txt'), 'new\n');
  await fs.mkdir(path.join(dir, 'ignored'));
  await fs.writeFile(path.join(dir, 'ignored', 'cache'), 'x\n');
  const branchBefore = await git(dir, 'rev-parse', 'refs/heads/main');

  await restoreCheckpoint(dir, WS, checkpoint.n);

  const read = (file: string) => fs.readFile(path.join(dir, file), 'utf8');
  assert.equal(await read('tracked.txt'), 'draft\n');
  assert.equal(await read('keep.txt'), 'keep\n');
  assert.equal(await read('untracked.txt'), 'scratch\n');
  assert.equal(await read('build.log'), 'tracked log\n');
  await assert.rejects(fs.access(path.join(dir, 'nested')));
  assert.equal(await read(path.join('ignored', 'cache')), 'x\n');
  assert.equal(await git(dir, 'rev-parse', 'refs/heads/main'), branchBefore);
  assert.equal(
    (await git(dir, 'symbolic-ref', 'HEAD')).trim(),
    'refs/heads/main',
  );
  const after = await captureCheckpoint(dir, WS, 'after restore');
  assert.equal(
    await git(dir, 'rev-parse', `${after.sha}^{tree}`),
    await git(dir, 'rev-parse', `${checkpoint.sha}^{tree}`),
  );
});

test('restore rejects a checkpoint that does not exist', async () => {
  const dir = await tempRepo();
  await captureCheckpoint(dir, WS, 'first');
  await assert.rejects(restoreCheckpoint(dir, WS, 2), CheckpointNotFound);
});

test('captureWorkspaceCheckpoint skips a workspace without a repo', async () => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'artificer-ckpt-norepo-'),
  );
  await captureWorkspaceCheckpoint(dir, WS, 'label');
  assert.deepEqual(await fs.readdir(dir), []);
});

test('captureWorkspaceCheckpoint logs a git failure instead of throwing', async () => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'artificer-ckpt-broken-'),
  );
  await fs.writeFile(path.join(dir, '.git'), 'gitdir: /nonexistent\n');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await captureWorkspaceCheckpoint(dir, WS, 'label');
    assert.equal(warn.mock.calls.length, 1);
  } finally {
    warn.mockRestore();
  }
});
