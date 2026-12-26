/**
 * 工作区的 git 操作：登记时判类型、worktree 隔离（建 / 删）、改动 diff、未提交改动检查。
 * 全部经 execFile（不过 shell）、带超时；git 不在 PATH 时如实报错，不抛到调用方之外。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodingDiff, CodingWorkspaceKind } from '@cpmo/protocol';

const GIT_TIMEOUT_MS = 20_000;
const DIFF_MAX_BYTES = 200_000;

interface GitResult {
  ok: boolean;
  exitCode?: number;
  stdout: string;
  stderr: string;
}

export function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: error === null,
        ...(typeof error?.code === 'number' ? { exitCode: error.code } : {}),
        stdout: String(stdout),
        stderr: String(stderr || (error?.message ?? '')),
      });
    });
  });
}

export interface WorkspacePathCheck {
  ok: boolean;
  path?: string;
  kind?: CodingWorkspaceKind;
  error?: string;
}

/** 登记前检查：绝对路径、存在、是目录、不是系统根 / 用户主目录本身；取真实路径（跟到底的符号链接）。 */
export function checkWorkspacePath(raw: string): WorkspacePathCheck {
  const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
  if (!path.isAbsolute(expanded)) return { ok: false, error: `需要绝对路径（收到：${raw.slice(0, 120)}）` };
  let real: string;
  try {
    real = fs.realpathSync(expanded);
  } catch {
    return { ok: false, error: `目录不存在：${expanded}` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, error: `目录不可读：${real}` };
  }
  if (!stat.isDirectory()) return { ok: false, error: `不是目录：${real}` };
  if (path.parse(real).root === real) return { ok: false, error: '不能把系统根目录登记为工作区' };
  if (real === fs.realpathSync(os.homedir())) return { ok: false, error: '不能把整个用户主目录登记为工作区，请选具体的项目目录' };
  const kind: CodingWorkspaceKind = fs.existsSync(path.join(real, '.git')) ? 'git' : 'folder';
  return { ok: true, path: real, kind };
}

export function slugify(text: string): string {
  const ascii = text
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii.slice(0, 24) || 'task';
}

/** 初始化时没有 .gitignore 就写这份：只挡依赖 / 缓存 / 系统文件，不挡产物目录（用户可能就要它们）。 */
export const DEFAULT_GITIGNORE = ['node_modules/', '.DS_Store', '.venv/', '__pycache__/', '*.pyc', ''].join('\n');

/** 首次提交可能要扫整个目录：比普通 git 操作给更长的超时。 */
const GIT_SNAPSHOT_TIMEOUT_MS = 180_000;

/**
 * 把普通文件夹初始化成 git 仓库（coding 前台「初始化成 git 仓库」，2026-12-08 用户选的方案 4：为了用 worktree 让多个会话并行）：
 * git init → 没有 .gitignore 就写一份最小的 → 把现有文件提交一次（worktree 需要至少一个提交）。
 * 没配 git 身份时用 CPM-o 署名这一次提交。任何一步失败都把本次新建的 .git / .gitignore 删掉，目录恢复原样。
 * 已经是 git 仓库：什么都不做，回 ok。
 */
export async function initGitRepo(dir: string): Promise<{ ok: true; created: boolean } | { ok: false; error: string }> {
  const gitDir = path.join(dir, '.git');
  if (fs.existsSync(gitDir)) return { ok: true, created: false };
  const ignoreFile = path.join(dir, '.gitignore');
  const wroteIgnore = !fs.existsSync(ignoreFile);
  const rollback = (): void => {
    fs.rmSync(gitDir, { recursive: true, force: true });
    if (wroteIgnore) fs.rmSync(ignoreFile, { force: true });
  };
  const init = await git(dir, ['init']);
  if (!init.ok) return { ok: false, error: `git init 失败：${init.stderr.trim().slice(0, 300)}` };
  try {
    if (wroteIgnore) fs.writeFileSync(ignoreFile, DEFAULT_GITIGNORE);
    const add = await git(dir, ['add', '-A'], GIT_SNAPSHOT_TIMEOUT_MS);
    if (!add.ok) {
      rollback();
      return { ok: false, error: `git add 失败：${add.stderr.trim().slice(0, 300)}` };
    }
    const email = await git(dir, ['config', 'user.email']);
    const identity = email.ok && email.stdout.trim() !== '' ? [] : ['-c', 'user.name=CPM-o', '-c', 'user.email=cpm-o@localhost'];
    const commit = await git(dir, [...identity, 'commit', '--allow-empty', '--no-verify', '-m', 'CPM-o：初始快照'], GIT_SNAPSHOT_TIMEOUT_MS);
    if (!commit.ok) {
      rollback();
      return { ok: false, error: `首次提交失败：${commit.stderr.trim().slice(0, 300)}` };
    }
  } catch (error) {
    rollback();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, created: true };
}

/** 给会话建独立 worktree：新分支 cpmo/<slug>-<id>，目录 <root>/<workspaceId>/<sessionId>。 */
export async function createWorktree(
  repo: string,
  root: string,
  workspaceId: string,
  sessionId: string,
  title: string,
): Promise<{ ok: true; dir: string; branch: string } | { ok: false; error: string }> {
  const dir = path.join(root, workspaceId, sessionId);
  const branch = `cpmo/${slugify(title)}-${sessionId.replace(/^cs_/, '').slice(0, 6)}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const result = await git(repo, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  if (!result.ok) return { ok: false, error: `建 worktree 失败：${result.stderr.trim().slice(0, 300)}` };
  return { ok: true, dir, branch };
}

/** 有没有未提交的改动（含未跟踪文件）；不是 git 仓库回 undefined。 */
export async function dirtyFiles(cwd: string): Promise<string[] | undefined> {
  const result = await git(cwd, ['status', '--porcelain']);
  if (!result.ok) return undefined;
  return result.stdout.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
}

/** 删 worktree（只在没有未提交改动时删；分支保留，方便之后合并）。 */
export async function removeWorktree(repo: string, dir: string): Promise<{ removed: boolean; reason?: string }> {
  const dirty = await dirtyFiles(dir);
  if (dirty === undefined) return { removed: false, reason: 'worktree 目录已不在或不是 git 目录' };
  if (dirty.length > 0) return { removed: false, reason: `worktree 里还有 ${dirty.length} 处未提交的改动，已保留目录` };
  const result = await git(repo, ['worktree', 'remove', dir]);
  return result.ok ? { removed: true } : { removed: false, reason: result.stderr.trim().slice(0, 200) };
}

/** 工作目录相对 HEAD 的改动（含暂存区）+ 未跟踪文件。 */
export async function workspaceDiff(cwd: string): Promise<CodingDiff> {
  const head = await git(cwd, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok) {
    const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok) return { cwd, available: false, stat: '', patch: '', truncated: false, untracked: [], reason: '不是 git 仓库，看不了改动对比' };
  }
  const base = head.ok ? ['HEAD'] : [];
  const [stat, patch, untracked] = await Promise.all([
    git(cwd, ['diff', '--stat', ...base]),
    git(cwd, ['diff', '--no-color', ...base]),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const full = patch.stdout;
  const truncated = Buffer.byteLength(full, 'utf8') > DIFF_MAX_BYTES;
  return {
    cwd,
    available: true,
    stat: stat.stdout.trim(),
    patch: truncated ? Buffer.from(full, 'utf8').subarray(0, DIFF_MAX_BYTES).toString('utf8') : full,
    truncated,
    untracked: untracked.stdout.split('\0').filter(Boolean).slice(0, 200),
  };
}

export type MergeWorktreeResult =
  | { ok: true; merged: boolean; target: string; commits: number }
  | { ok: false; error: string; conflicts?: string[] };

async function identityArgs(cwd: string): Promise<string[]> {
  const email = await git(cwd, ['config', 'user.email']);
  return email.ok && email.stdout.trim() !== '' ? [] : ['-c', 'user.name=CPM-o', '-c', 'user.email=cpm-o@localhost'];
}

/**
 * 「合回主目录」：把 worktree 会话的分支合进主仓库当前检出的分支。
 * worktree 里还没提交的改动先提交一次（message）；主仓库那边用 --no-ff 合并。
 * 有冲突：列出冲突文件、merge --abort 恢复原样，不留半合并状态；主目录有会被覆盖的未提交改动时 git 自己会拒绝，原样报错。
 */
export async function mergeWorktreeBranch(repo: string, worktreeDir: string, branch: string, message: string): Promise<MergeWorktreeResult> {
  // 先检查主目录，再提交会话改动。冲突全部暂存后 MERGE_HEAD 仍在，其他操作也可能留下未合并的索引。
  const pending = await git(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  if (pending.ok) return { ok: false, error: '主目录有尚未完成的合并，请先处理再合回会话分支' };
  if (pending.exitCode !== 1) return { ok: false, error: `检查主目录合并状态失败：${pending.stderr.trim().slice(0, 200)}` };
  const index = await git(repo, ['ls-files', '--unmerged', '-z']);
  if (!index.ok) return { ok: false, error: `检查主目录冲突失败：${index.stderr.trim().slice(0, 200)}` };
  if (index.stdout !== '') return { ok: false, error: '主目录有尚未解决的冲突，请先处理再合回会话分支' };

  if (fs.existsSync(worktreeDir)) {
    const dirty = await dirtyFiles(worktreeDir);
    if (dirty !== undefined && dirty.length > 0) {
      const add = await git(worktreeDir, ['add', '-A'], GIT_SNAPSHOT_TIMEOUT_MS);
      if (!add.ok) return { ok: false, error: `提交 worktree 改动失败：${add.stderr.trim().slice(0, 300)}` };
      const commit = await git(worktreeDir, [...(await identityArgs(worktreeDir)), 'commit', '--no-verify', '-m', message], GIT_SNAPSHOT_TIMEOUT_MS);
      if (!commit.ok) return { ok: false, error: `提交 worktree 改动失败：${commit.stderr.trim().slice(0, 300)}` };
    }
  }
  const head = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const target = head.stdout.trim();
  if (!head.ok || target === '') return { ok: false, error: `读不到主目录当前分支：${head.stderr.trim().slice(0, 200)}` };
  if (target === 'HEAD') return { ok: false, error: '主目录处在分离 HEAD 状态，先切到一个分支再合并' };
  if (target === branch) return { ok: false, error: `主目录当前就在分支 ${branch} 上，不用合并` };
  const count = await git(repo, ['rev-list', '--count', `${target}..${branch}`]);
  if (!count.ok) return { ok: false, error: `比较分支失败：${count.stderr.trim().slice(0, 200)}` };
  const commits = Number.parseInt(count.stdout.trim(), 10) || 0;
  if (commits === 0) return { ok: true, merged: false, target, commits: 0 };
  const merge = await git(repo, [...(await identityArgs(repo)), 'merge', '--no-ff', '--no-edit', '-m', `CPM-o：合入 ${branch}`, branch], GIT_SNAPSHOT_TIMEOUT_MS);
  if (merge.ok) return { ok: true, merged: true, target, commits };
  // Git 拒绝启动合并时不能撤销用户的操作。只清理本次合并会话分支产生的冲突。
  const failure = { ok: false, error: `合并失败：${(merge.stderr.trim() || merge.stdout.trim()).slice(0, 300)}` } as const;
  if (merge.exitCode !== 1) return failure;
  const mergeHead = await git(repo, ['rev-parse', '--verify', 'MERGE_HEAD']);
  const source = await git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  if (!mergeHead.ok || !source.ok || mergeHead.stdout !== source.stdout) return failure;
  const unmerged = await git(repo, ['diff', '--name-only', '--diff-filter=U', '-z']);
  const conflicts = unmerged.ok ? unmerged.stdout.split('\0').filter(Boolean) : [];
  if (conflicts.length > 0) {
    const abort = await git(repo, ['merge', '--abort']);
    if (!abort.ok) return { ok: false, error: `撤销合并失败，请检查主目录：${abort.stderr.trim().slice(0, 200)}` };
    const named = conflicts.slice(0, 5).join('、') + (conflicts.length > 5 ? ' 等' : '');
    return { ok: false, error: `有 ${conflicts.length} 个文件冲突（${named}），已撤销合并，主目录保持原样`, conflicts: conflicts.slice(0, 50) };
  }
  return failure;
}
