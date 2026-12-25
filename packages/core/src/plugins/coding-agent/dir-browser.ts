/**
 * 选工作区用的目录浏览：只读、只列子目录（不列文件、不读内容），跳过隐藏目录；标出 git 仓库与已登记的工作区。
 * 管理面本来就只在本机（admin-server 监听 127.0.0.1 + 访问守卫），这里不额外限制浏览范围；
 * 能不能登记仍由 checkWorkspacePath 把关（系统根 / 整个主目录不行）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodingDirEntry, CodingDirListing } from '@cpmo/protocol';
import { checkWorkspacePath, realWorkspacePath } from './workspace-git';

const MAX_ENTRIES = 500;
/** 常见的代码 / 文档目录（相对主目录，存在才列）。 */
const SHORTCUT_DIRS: ReadonlyArray<{ rel: string; key: string }> = [
  { rel: '', key: 'home' },
  { rel: 'Desktop', key: 'desktop' },
  { rel: 'Documents', key: 'documents' },
  { rel: 'Downloads', key: 'downloads' },
  ...['code', 'Code', 'projects', 'Projects', 'src', 'workspace', 'repos', 'dev', 'Developer', 'go/src'].map((rel) => ({ rel, key: rel })),
];

export type DirListingResult = ({ ok: true } & CodingDirListing) | { ok: false; error: string };

function isDir(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export function realDir(file: string): string | undefined {
  try {
    const real = realWorkspacePath(file);
    return isDir(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

export function directoryShortcuts(home: string = os.homedir()): Array<{ key: string; path: string }> {
  const seen = new Set<string>();
  const out: Array<{ key: string; path: string }> = [];
  for (const item of SHORTCUT_DIRS) {
    const real = realDir(item.rel === '' ? home : path.join(home, item.rel));
    if (real === undefined || seen.has(real)) continue; // macOS 大小写不敏感：code / Code 是同一个
    seen.add(real);
    out.push({ key: item.key, path: real });
  }
  return out;
}

/** 列一个目录的子目录。raw 缺省 = 主目录；支持 `~` 开头。 */
export function listDirectory(raw: string | undefined, registeredPaths: ReadonlySet<string>, home: string = os.homedir()): DirListingResult {
  const input = raw === undefined || raw.trim() === '' ? home : raw.trim();
  const expanded = input.startsWith('~') ? path.join(home, input.slice(1)) : input;
  if (!path.isAbsolute(expanded)) return { ok: false, error: `需要绝对路径（收到：${input.slice(0, 120)}）` };
  const current = realDir(expanded);
  if (current === undefined) return { ok: false, error: `目录不存在或不可读：${expanded}` };
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    return { ok: false, error: `没有权限读取：${current}（${error instanceof Error ? error.message : String(error)}）` };
  }
  const entries: CodingDirEntry[] = [];
  const candidates = dirents.filter((dirent) => !dirent.name.startsWith('.') && (dirent.isDirectory() || dirent.isSymbolicLink()));
  candidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  for (const dirent of candidates) {
    if (entries.length >= MAX_ENTRIES) break;
    const full = path.join(current, dirent.name);
    const real = dirent.isSymbolicLink() ? realDir(full) : full;
    if (real === undefined) continue; // 指向文件 / 断掉的链接
    entries.push({ name: dirent.name, path: real, git: fs.existsSync(path.join(real, '.git')), registered: registeredPaths.has(real) });
  }
  if (process.platform === 'win32' && registeredPaths.size > 0) {
    // 大小写只用来筛选可见条目对应的旧记录，避免每次浏览都访问无关的网络盘。最终按真实路径匹配。
    const pending = new Set(entries.filter((entry) => !entry.registered).map((entry) => entry.path.toLowerCase()));
    const resolved = new Set([...registeredPaths].filter((saved) => pending.has(saved.toLowerCase())).map(realDir));
    for (const entry of entries) if (resolved.has(entry.path)) entry.registered = true;
  }
  const parent = path.dirname(current);
  return {
    ok: true,
    path: current,
    ...(parent !== current ? { parent } : {}),
    git: fs.existsSync(path.join(current, '.git')),
    selectable: current !== realDir(home) && checkWorkspacePath(current).ok,
    entries,
    truncated: candidates.length > entries.length && entries.length >= MAX_ENTRIES,
    shortcuts: directoryShortcuts(home),
  };
}
