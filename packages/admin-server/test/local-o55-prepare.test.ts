import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolPath, clearStaleGitLocks, ensureSymlink } from '../src/o55/prepare';

describe('local MiniCPM-o 5.5 prepare helpers', () => {
  it('replaces dangling and stale symlinks without throwing EEXIST, while preserving real files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'o55-prepare-'));
    try {
      const firstTarget = join(dir, 'first');
      const secondTarget = join(dir, 'second');
      const linkPath = join(dir, 'audio');
      await mkdir(firstTarget);
      await mkdir(secondTarget);

      // Dangling symlink (target deleted): existsSync() is false, yet symlink() would throw EEXIST.
      await symlink(join(dir, 'missing-target'), linkPath);
      expect(existsSync(linkPath)).toBe(false);
      await ensureSymlink(firstTarget, linkPath);
      expect(await readlink(linkPath)).toBe(firstTarget);

      // Stale symlink pointing to an older directory is updated cleanly.
      await ensureSymlink(secondTarget, linkPath);
      expect(await readlink(linkPath)).toBe(secondTarget);

      // Matching symlink is idempotent.
      await ensureSymlink(secondTarget, linkPath);
      expect(await readlink(linkPath)).toBe(secondTarget);

      // A real file (such as an already-packed model) is never overwritten.
      const realFile = join(dir, 'packed.gguf');
      await writeFile(realFile, 'packed-bytes');
      await ensureSymlink(firstTarget, realFile);
      expect(await readFile(realFile, 'utf8')).toBe('packed-bytes');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removes stale git lockfiles left by an interrupted build without touching other git state', async () => {
    const source = await mkdtemp(join(tmpdir(), 'o55-git-lock-'));
    try {
      const gitDir = join(source, '.git');
      await mkdir(gitDir);
      const locks = ['index.lock', 'HEAD.lock', 'shallow.lock', 'FETCH_HEAD.lock', 'config.lock'];
      for (const lock of locks) await writeFile(join(gitDir, lock), '');
      await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');

      await clearStaleGitLocks(source);
      for (const lock of locks) expect(existsSync(join(gitDir, lock))).toBe(false);
      expect(await readFile(join(gitDir, 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });

  it('does not append a trailing colon to PATH when process.env.PATH is unset or empty', () => {
    const built = buildToolPath(undefined);
    expect(built.endsWith(':')).toBe(false);
    expect(built.split(':')).not.toContain('');
    expect(buildToolPath('')).toBe(built);
    expect(buildToolPath('/usr/bin')).toBe(built + ':/usr/bin');
  });
});
