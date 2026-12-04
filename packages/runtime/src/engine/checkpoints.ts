import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findGitRepo } from './git-repo.js';

const exec = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_REF_ATTEMPTS = 5;

/**
 * Checkpoint commits are internal and never pushed, so they carry a fixed
 * identity instead of depending on the host's git config.
 */
const CHECKPOINT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Artificer',
  GIT_AUTHOR_EMAIL: 'checkpoints@artificer.invalid',
  GIT_COMMITTER_NAME: 'Artificer',
  GIT_COMMITTER_EMAIL: 'checkpoints@artificer.invalid',
};

export interface Checkpoint {
  n: number;
  sha: string;
  label: string;
  capturedAt: string;
}

export class CheckpointNotFound extends Error {}

function refPrefix(workstreamId: string): string {
  return `refs/artificer/checkpoints/${workstreamId}/`;
}

async function git(
  repoDir: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await exec('git', ['-C', repoDir, ...args], {
    env,
    maxBuffer: MAX_BUFFER,
  });
  return stdout;
}

export async function listCheckpoints(
  repoDir: string,
  workstreamId: string,
): Promise<Checkpoint[]> {
  const prefix = refPrefix(workstreamId);
  const out = await git(repoDir, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(contents:subject)',
    prefix,
  ]);
  return out
    .split('\n')
    .flatMap((line) => {
      const [ref = '', sha = '', capturedAt = '', label = ''] =
        line.split('\0');
      const suffix = ref.slice(prefix.length);
      if (!ref.startsWith(prefix) || !/^[1-9]\d*$/.test(suffix)) return [];
      return [{ n: Number(suffix), sha, label, capturedAt }];
    })
    .sort((a, b) => a.n - b.n);
}

function findCheckpoint(checkpoints: Checkpoint[], n: number): Checkpoint {
  const checkpoint = checkpoints.find((candidate) => candidate.n === n);
  if (!checkpoint) throw new CheckpointNotFound(`checkpoint ${n} not found`);
  return checkpoint;
}

/**
 * Snapshot the working tree, untracked files included, as a commit under
 * `refs/artificer/checkpoints/<workstreamId>/<n>`. Staging goes through a
 * throwaway index seeded from the real one, so HEAD, the branch, and the real
 * index stay untouched, and tracked files that match .gitignore stay in the
 * snapshot.
 */
export async function captureCheckpoint(
  repoDir: string,
  workstreamId: string,
  label: string,
): Promise<{ n: number; sha: string }> {
  const tmpIndex = path.join(
    os.tmpdir(),
    `artificer-ckpt-${randomUUID()}.index`,
  );
  try {
    const realIndex = path.resolve(
      repoDir,
      (await git(repoDir, ['rev-parse', '--git-path', 'index'])).trim(),
    );
    await fs
      .copyFile(realIndex, tmpIndex)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    const env = {
      ...process.env,
      ...CHECKPOINT_IDENTITY,
      GIT_INDEX_FILE: tmpIndex,
    };
    await git(repoDir, ['add', '-A'], env);
    const tree = (await git(repoDir, ['write-tree'], env)).trim();
    const latest = (await listCheckpoints(repoDir, workstreamId)).at(-1);
    const commitArgs = ['commit-tree', tree, '-m', label];
    if (latest) commitArgs.push('-p', latest.sha);
    const sha = (await git(repoDir, commitArgs, env)).trim();

    // Runs on one workstream can overlap, so create the ref only if no other
    // capture took this number first, and move to the next one if it did.
    const first = (latest?.n ?? 0) + 1;
    for (let n = first; ; n += 1) {
      try {
        await git(repoDir, [
          'update-ref',
          `${refPrefix(workstreamId)}${n}`,
          sha,
          '',
        ]);
        return { n, sha };
      } catch (error) {
        if (n - first + 1 >= MAX_REF_ATTEMPTS) throw error;
      }
    }
  } finally {
    await fs.rm(tmpIndex, { force: true });
  }
}

/**
 * Best-effort capture for run boundaries: a workspace without a repo is
 * skipped, and a git failure is logged, never thrown into the run.
 */
export async function captureWorkspaceCheckpoint(
  workspaceDir: string,
  workstreamId: string,
  label: string,
): Promise<void> {
  try {
    const repoDir = await findGitRepo(workspaceDir);
    if (repoDir) await captureCheckpoint(repoDir, workstreamId, label);
  } catch (error) {
    console.warn(`[checkpoint:${workstreamId}] ${label} failed:`, error);
  }
}

export async function getCheckpointDiff(
  repoDir: string,
  workstreamId: string,
  from?: number,
  to?: number,
): Promise<{ patch: string; from: number; to: number } | undefined> {
  const checkpoints = await listCheckpoints(repoDir, workstreamId);
  if (checkpoints.length === 0) return undefined;
  const start = findCheckpoint(checkpoints, from ?? checkpoints[0].n);
  const end = findCheckpoint(
    checkpoints,
    to ?? checkpoints[checkpoints.length - 1].n,
  );
  const patch = await git(repoDir, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    start.sha,
    end.sha,
  ]);
  return { patch, from: start.n, to: end.n };
}

/**
 * Reset the working tree and index to checkpoint `n` without moving HEAD or
 * the branch. Staging everything first lets read-tree also delete files that
 * were created after the checkpoint, untracked ones included.
 */
export async function restoreCheckpoint(
  repoDir: string,
  workstreamId: string,
  n: number,
): Promise<void> {
  const checkpoint = findCheckpoint(
    await listCheckpoints(repoDir, workstreamId),
    n,
  );
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['read-tree', '-u', '--reset', checkpoint.sha]);
}
