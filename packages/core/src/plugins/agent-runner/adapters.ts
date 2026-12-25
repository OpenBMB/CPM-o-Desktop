/**
 * claude / codex 的 ACP 适配器（钉版本的 npm 包，经 npx 分发）：缓存检测、启动方式、预热、失败说明。
 *
 * - 缓存检测：npx 把 `<包>@<版本>` 装在 `<npm 缓存>/_npx/<sha512(规格) 前 16 位>/`（npm 7–11 同一算法）。完整 = 隐藏锁文件
 *   `node_modules/.package-lock.json`（arborist 装完最后一步才写，装到一半被杀的目录没有它）里有该包且版本对得上 + 包的 package.json
 *   名字 / 版本 / bin 入口都在；
 * - 启动方式：已缓存 → 用宿主 node 直接起缓存里的入口（不联网、秒起，也不经 npm：不会把 npm_config_* 漏进子智能体环境）；
 *   未缓存 → `npx -y <规格>` 现下载（首次运行，几十秒到几分钟）；
 * - 进程工作目录一律用 CPM-o Desktop 自己的空目录（`<workspacesRoot>/@acp-adapter-cwd`），不用任务工作区：npx 会先查「当前项目」的
 *   node_modules 与 .npmrc——工作区里被前一个子智能体预埋的 `node_modules/@agentclientprotocol/…` 或 `.npmrc` 的 registry
 *   会被直接执行 / 采用。会话的工作目录照常经 session/new 的 cwd 交给适配器；
 * - 预热：真走一遍运行时同款 `npx -y <规格>` + ACP initialize 握手（不建会话、不耗额度），进程组收尾；缓存损坏（握手失败）时删掉
 *   这个规格自己的 npx 目录再下一次；
 * - 失败说明：npm / 网络报错翻成人话（原因 + 处理办法：检查网络后点「预热适配器」，或在档位里切回「原生适配」）。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_RUNNER_ENV_COMMON, EXEC_BASE_ENV_KEYS } from '../../constants';
import { ProcessGroup } from '../../services/process-group';
import { resolveAgentBinary } from './binaries';
import { AcpClient } from './bridge/acp-client';
import { CLAUDE_ACP_ADAPTER, CODEX_ACP_ADAPTER } from './bridge/acp-commands';
import { collectTail, shutdownProcess, type AgentProcess, type AgentSpawn } from './bridge/acp-spawn';
import { anySignal, timeoutSignal, withinMs } from './bridge/signals';
import type { AgentAdapterFailureReason } from '@cpmo/protocol';
import type { AgentBridgeHandlers, AgentRunIdentity } from './types';

export type AcpAdapterDriver = 'claude' | 'codex';

export interface AcpAdapterInfo {
  driver: AcpAdapterDriver;
  /** 人话里的称呼（「Claude 适配器」）。 */
  label: string;
  /** npx 的包规格 `<包>@<版本>`（缓存目录哈希的输入）。 */
  spec: string;
  pkg: string;
  version: string;
  /** package.json bin 的键。 */
  bin: string;
  /** 首次下载体积（约，MB；darwin-arm64 实测压缩包合计）。 */
  downloadMb: number;
  /** 装好后的磁盘占用（约，MB；预热进度按它估百分比）。 */
  installMb: number;
}

function splitSpec(spec: string): { pkg: string; version: string } {
  const at = spec.lastIndexOf('@');
  return { pkg: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** 2026-10-02 本机实测（npm 11.19，冷缓存）：claude-agent-acp 下载 133 MB / 装好 285 MB；codex-acp 下载约 148 MB / 装好 346 MB。 */
export const ACP_ADAPTERS: Readonly<Record<AcpAdapterDriver, AcpAdapterInfo>> = {
  claude: { driver: 'claude', label: 'Claude', spec: CLAUDE_ACP_ADAPTER, ...splitSpec(CLAUDE_ACP_ADAPTER), bin: 'claude-agent-acp', downloadMb: 130, installMb: 290 },
  codex: { driver: 'codex', label: 'Codex', spec: CODEX_ACP_ADAPTER, ...splitSpec(CODEX_ACP_ADAPTER), bin: 'codex-acp', downloadMb: 150, installMb: 350 },
};

export function isAdapterDriver(driver: string): driver is AcpAdapterDriver {
  return driver === 'claude' || driver === 'codex';
}

/** 经 npx 下载时额外透传的 npm 配置（源 / 缓存位置 / 用户级 npmrc 路径；不含任何 token）。缓存检测按同一份变量算目录。 */
export const ADAPTER_NPM_ENV_KEYS: readonly string[] = [
  'npm_config_registry',
  'NPM_CONFIG_REGISTRY',
  'npm_config_cache',
  'NPM_CONFIG_CACHE',
  'npm_config_userconfig',
  'NPM_CONFIG_USERCONFIG',
];

/** 适配器进程的工作目录名（在 workspacesRoot 下；含 `@`，任务工作区名经 sanitize 后不可能与它相同）。 */
export const ADAPTER_PROCESS_DIR = '@acp-adapter-cwd';

/** 适配器进程的工作目录（0700，空目录）：不在任何任务工作区里（见文件头）。 */
export function adapterProcessCwd(workspacesRoot: string): string {
  const dir = path.join(workspacesRoot, ADAPTER_PROCESS_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─── npm 缓存位置 ─────────────────────────────────────────

function readNpmrcValue(file: string, key: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let found: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0 || line.slice(0, eq).trim() !== key) continue;
    found = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return found !== undefined && found !== '' ? found : undefined;
}

/**
 * npm 的缓存目录（`npm config get cache` 的同款取法：环境变量 → 用户级 .npmrc → 平台缺省）。
 * 平台缺省同 npm（@npmcli/config）：POSIX = ~/.npm；Windows = %LOCALAPPDATA%\npm-cache（没有 LOCALAPPDATA 时 ~/npm-cache）。
 */
export function npmCacheDir(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME ?? os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const expand = (value: string): string => {
    const replaced = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? '');
    if (replaced === '~') return home;
    return replaced.startsWith('~/') ? path.join(home, replaced.slice(2)) : replaced;
  };
  const fromEnv = (env.npm_config_cache ?? env.NPM_CONFIG_CACHE ?? '').trim();
  if (fromEnv !== '') return path.resolve(home, expand(fromEnv));
  const rcPath = expand((env.npm_config_userconfig ?? env.NPM_CONFIG_USERCONFIG ?? '').trim() || path.join(home, '.npmrc'));
  const fromRc = readNpmrcValue(rcPath, 'cache');
  if (fromRc !== undefined) return path.resolve(path.dirname(rcPath), expand(fromRc));
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA !== undefined && env.LOCALAPPDATA !== '' ? env.LOCALAPPDATA : home, 'npm-cache');
  return path.join(home, '.npm');
}

/** npx 给一组包规格建的安装目录（单个规格时就是 sha512(规格) 的前 16 位）。 */
export function npxInstallDir(spec: string, cacheDir: string): string {
  return path.join(cacheDir, '_npx', createHash('sha512').update(spec).digest('hex').slice(0, 16));
}

// ─── 缓存检测 ─────────────────────────────────────────────

export interface AdapterCacheStatus {
  /** 已完整缓存（运行时直接用宿主 node 启动，不联网）。 */
  cached: boolean;
  /** 该规格的 npx 安装目录。 */
  dir: string;
  /** 入口脚本（cached 时）。 */
  entry?: string;
  /** 适配器要求的 Node 版本（package.json engines.node）。 */
  engines?: string;
  /** 目录在但不能用的原因（人话）。 */
  problem?: string;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function realpathOr(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * 隐藏锁文件里记的该包版本。键是相对安装根的路径：通常是 `node_modules/<包>`，但安装根落在符号链接下（macOS 的 /tmp、
 * /var/folders 都是）时 arborist 写的是「从字面路径走到真实路径」的相对路径（`../../…/private/tmp/…/node_modules/<包>`）——
 * 所以按解析后的绝对路径比对（字面 / 真实路径都认），不按键的字面。
 */
function lockedVersion(dir: string, pkgDir: string): unknown {
  const lock = readJson(path.join(dir, 'node_modules', '.package-lock.json'));
  const packages = lock?.packages;
  if (typeof packages !== 'object' || packages === null) return undefined;
  const targets = new Set([pkgDir, realpathOr(pkgDir)]);
  for (const [key, value] of Object.entries(packages as Record<string, { version?: unknown } | undefined>)) {
    if (key === '' || value === undefined) continue;
    if (targets.has(path.resolve(dir, key)) || targets.has(path.resolve(realpathOr(dir), key))) return value.version;
  }
  return undefined;
}

/** 查本机 npm 缓存里有没有完整的钉版本适配器（只读文件，不起进程、不联网）。 */
export function adapterCacheStatus(driver: AcpAdapterDriver, env: NodeJS.ProcessEnv = process.env): AdapterCacheStatus {
  const info = ACP_ADAPTERS[driver];
  const dir = npxInstallDir(info.spec, npmCacheDir(env));
  if (!fs.existsSync(dir)) return { cached: false, dir };
  const pkgDir = path.join(dir, 'node_modules', ...info.pkg.split('/'));
  if (lockedVersion(dir, pkgDir) !== info.version) return { cached: false, dir, problem: '缓存目录不完整（上次下载可能中断了）' };
  const manifest = readJson(path.join(pkgDir, 'package.json'));
  if (manifest?.name !== info.pkg || manifest.version !== info.version) return { cached: false, dir, problem: `缓存里的版本不是钉死的 ${info.version}` };
  const bin = manifest.bin;
  const rel = typeof bin === 'string' ? bin : typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>)[info.bin] : undefined;
  const entry = typeof rel === 'string' ? path.resolve(pkgDir, rel) : undefined;
  if (entry === undefined || !entry.startsWith(pkgDir + path.sep) || !isFile(entry)) return { cached: false, dir, problem: '缓存里的适配器缺少入口文件' };
  const engines = (manifest.engines as { node?: unknown } | undefined)?.node;
  return { cached: true, dir, entry, ...(typeof engines === 'string' ? { engines } : {}) };
}

/** 多久没人往安装目录里写才算「装到一半被丢下」（正在装的 npx 会不停往 node_modules 里落包）。 */
export const ADAPTER_INSTALL_QUIET_MS = 120_000;

function mtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 清掉装到一半的适配器目录：下载中途被杀（取消运行 / 超时 / 关机）会留下没有锁文件、缺 package.json 的 `_npx/<哈希>/`，
 * npx 不会自己修，之后每次都报 ENOENT（`…/_npx/<哈希>/package.json`）。只删这个规格自己的目录；目录最近
 * `quietMs` 内还有写入（可能另一次运行正在下载）就不动。返回是否删了。
 */
export function clearIncompleteAdapterCache(status: AdapterCacheStatus, now: number = Date.now(), quietMs: number = ADAPTER_INSTALL_QUIET_MS): boolean {
  if (status.cached || status.problem === undefined || !fs.existsSync(status.dir)) return false;
  const lastWrite = Math.max(mtimeMs(status.dir), mtimeMs(path.join(status.dir, 'node_modules')), mtimeMs(path.join(status.dir, 'node_modules', '.package-lock.json')));
  if (now - lastWrite < quietMs) return false;
  try {
    fs.rmSync(status.dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 宿主 node 是否满足 engines（只认常见的 `>=N[.x]` 写法；认不出时按满足）。 */
export function nodeSatisfies(engines: string | undefined, nodeVersion: string = process.versions.node): boolean {
  const match = engines !== undefined ? /^\s*>=\s*v?(\d+)(?:\.(\d+))?/.exec(engines) : null;
  if (match === null) return true;
  const [major = 0, minor = 0] = nodeVersion.split('.').map((part) => Number.parseInt(part, 10));
  const wantMajor = Number(match[1]);
  const wantMinor = match[2] !== undefined ? Number(match[2]) : 0;
  return major > wantMajor || (major === wantMajor && minor >= wantMinor);
}

// ─── 启动方式 ─────────────────────────────────────────────

export interface AdapterLaunch {
  cmd: string;
  /** 已缓存：[入口脚本]；未缓存：['-y', 规格]。档位 extraArgs 由启动计划接在后面。 */
  args: string[];
  /** true = 直接起缓存里的适配器（不联网）。 */
  cached: boolean;
  /** 额外从宿主透传的变量（经 npx 时的 npm 源 / 缓存位置）。 */
  envAllowlist: string[];
  status: AdapterCacheStatus;
}

/** 运行时怎么起适配器：已缓存且宿主 node 版本够 → node 直接起入口；否则经 npx（首次下载）。 */
export function resolveAdapterLaunch(driver: AcpAdapterDriver, opts: { env?: NodeJS.ProcessEnv; nodePath?: string; nodeVersion?: string } = {}): AdapterLaunch {
  const env = opts.env ?? process.env;
  const status = adapterCacheStatus(driver, env);
  if (status.cached && status.entry !== undefined && nodeSatisfies(status.engines, opts.nodeVersion)) {
    return { cmd: opts.nodePath ?? process.execPath, args: [status.entry], cached: true, envAllowlist: [], status };
  }
  return { cmd: resolveAgentBinary('npx', env.PATH ?? '') ?? 'npx', args: ['-y', ACP_ADAPTERS[driver].spec], cached: false, envAllowlist: [...ADAPTER_NPM_ENV_KEYS], status };
}

// ─── 失败说明（人话） ─────────────────────────────────────────

/** 失败原因分类（界面按它出六语文案；message 是中文成品句）。 */
export type AdapterFailureReason = AgentAdapterFailureReason;

export interface AdapterFailure {
  reason: AdapterFailureReason;
  /** 给人看的原因 + 处理办法。 */
  message: string;
  /** 技术细节（原始报错尾部）。 */
  detail: string;
}

const SWITCH_BACK = '或者在「能力」页 › 子智能体 的档位里切回「原生适配」';

interface AdapterFailureOptions {
  cached?: boolean;
  exitCode?: number | null;
}

/**
 * 适配器没起来（握手前就失败）时的说明。cached=true 表示用的是本机缓存（不该联网），失败多半是缓存坏了。
 * 按常见的 npm / 网络错误分类，都落到同一组处理办法：检查后点「预热适配器」，或切回「原生适配」。
 */
export function explainAdapterFailure(driver: AcpAdapterDriver, raw: string | undefined, opts: AdapterFailureOptions = {}): AdapterFailure {
  const info = ACP_ADAPTERS[driver];
  const name = `${info.label} 适配器`;
  const text = raw ?? '';
  const retry = '点「预热适配器」重新下载';
  const classify = (): [AdapterFailureReason, string] => {
    const missing = /未找到可执行文件：([^\r\n（]+)|\bspawn (.+?) ENOENT\b/i.exec(text);
    const executable = missing?.[1] ?? missing?.[2];
    if (/(?:^|[\\/])npx(?:\.cmd|\.exe|\.bat)?$/i.test(executable ?? '') || /npx: command not found/i.test(text)) {
      return ['npx-missing', `这台电脑上找不到 npx（Node.js 自带的工具），没法下载 ${name}。请安装 Node.js 22 或更新版本后${retry}，${SWITCH_BACK}。`];
    }
    // cmd.exe 找不到命令时，批处理可返回 9009。优先用进程退出码，不把路径里的数字当成退出码。
    const commandNotFound = opts.exitCode === 9009 || (opts.exitCode == null && text.includes('（退出码 9009）'));
    if (commandNotFound || executable !== undefined || /不是内部或外部命令|is not recognized as an internal or external command/i.test(text)) {
      return ['local-launch', `${name}没能启动：本机找不到所需的命令。请检查技术细节中的程序路径和安装情况，修复后点「预热适配器」，${SWITCH_BACK}。`];
    }
    if (opts.cached === true) {
      return ['cache-broken', `本机缓存的 ${name}没能启动（缓存可能损坏，或 Node.js 版本不够——需要 ${driver === 'claude' ? '22' : '20'} 及以上）。请${retry}，${SWITCH_BACK}。`];
    }
    if (/ENOSPC|no space left/i.test(text)) return ['disk', `磁盘空间不够，装不下 ${name}（装好后约 ${info.installMb} MB）。清理磁盘后${retry}，${SWITCH_BACK}。`];
    if (/EACCES|EPERM|permission denied/i.test(text)) {
      return ['permission', `没有权限写 npm 的缓存目录（通常是 ~/.npm），${name}下载不下来。请把该目录的所有者改回当前用户后${retry}，${SWITCH_BACK}。`];
    }
    if (/E404|ETARGET|notarget|No matching version|404 Not Found/i.test(text)) {
      return ['not-found', `当前 npm 源上找不到 ${info.spec}（镜像可能还没同步）。请在 ~/.npmrc 换一个 registry 后${retry}，${SWITCH_BACK}。`];
    }
    if (/EINTEGRITY|integrity checksum failed|sha512-.* integrity/i.test(text)) return ['integrity', `下载的 ${name}文件校验没通过（网络中途出错或 npm 源有问题）。请${retry}，${SWITCH_BACK}。`];
    if (/Unsupported engine|EBADENGINE|requires node|SyntaxError: Unexpected token/i.test(text)) {
      return ['node', `本机 Node.js 版本太旧，${name}需要 Node.js 22 或更新版本。请升级 Node.js 后${retry}，${SWITCH_BACK}。`];
    }
    if (/agent 无响应|timed? ?out|ETIMEDOUT|ERR_SOCKET_TIMEOUT|超时/i.test(text)) {
      return ['timeout', `首次使用需要联网下载 ${name}（约 ${info.downloadMb} MB），这次下载超时了（网太慢或 npm 源连不上）。请检查网络后点「预热适配器」（预热会一直等到下完），${SWITCH_BACK}。`];
    }
    // 路径中可能含有 network，npm 离线缓存未命中也可能写出 request to … failed。
    const network = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|getaddrinfo|socket hang up|npm (?:error|ERR!) network\b|network (?:error|failure|unreachable)|FetchError|request to \S+ failed/i;
    if (network.test(text) && !/\bENOTCACHED\b/i.test(text)) {
      return ['network', `首次使用需要联网下载 ${name}（约 ${info.downloadMb} MB），但连不上 npm 源（没联网、代理没配好或源不可达）。请检查网络后点「预热适配器」，${SWITCH_BACK}。`];
    }
    return ['unknown', `${name}没能启动，原因尚不明确。请点「预热适配器」重试，${SWITCH_BACK}。`];
  };
  const [reason, message] = classify();
  return { reason, message, detail: failureDetail(text, reason) };
}

/** 技术细节：npm 报错优先取「npm error …」里的要点行（跳过调用栈与日志路径），否则取原文末尾。 */
function failureDetail(raw: string, reason?: AdapterFailureReason): string {
  const npmLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\[stderr\]\s*/, ''))
    .filter((line) => /^npm (error|ERR!)/.test(line))
    .map((line) => line.replace(/^npm (error|ERR!)\s*/, ''))
    .filter((line) => line !== '' && !/^at\s|^\{|^\}|complete log of this run|^errno|^syscall|^type:|^address:|^port:/i.test(line));
  // 本地命令失败时保留退出码和系统诊断，npm 的汇总行可能只有 code 1。
  const picked = reason !== 'local-launch' && npmLines.length > 0 ? npmLines.slice(0, 4).join(' / ') : raw;
  return picked.replace(/\s+/g, ' ').trim().slice(-600);
}

/** 适配器握上手了，但 CLI 在这台电脑上没登录（ACP auth_required / 「Please run /login」）。 */
export function isAdapterLoginError(raw: string | undefined): boolean {
  return /需要先在本机登录|auth(entication)?[ _-]?required|Please run \/login|Not logged in|codex login/i.test(raw ?? '');
}

/** 没登录时的说明（不自动登录：登录是用户在终端里做的事）。 */
export function adapterLoginText(driver: AcpAdapterDriver, raw: string | undefined): string {
  const how =
    driver === 'claude'
      ? '请在终端运行一次 `claude` 按提示登录（或在档位 env 里配 ANTHROPIC_API_KEY），再重试'
      : '请在终端运行一次 `codex login`（或在档位 env 里配 OPENAI_API_KEY），再重试';
  const detail = failureDetail(raw ?? '');
  return `${ACP_ADAPTERS[driver].label} 在这台电脑上还没登录，适配器已启动但没法开始干活。${how}。${detail !== '' ? `（技术细节：${detail}）` : ''}`;
}

/** 运行失败时给大脑 / 用户的一段话（说明 + 技术细节）。 */
export function adapterFailureText(driver: AcpAdapterDriver, raw: string | undefined, opts: AdapterFailureOptions = {}): string {
  const failure = explainAdapterFailure(driver, raw, opts);
  return failure.detail !== '' ? `${failure.message}（技术细节：${failure.detail}）` : failure.message;
}

// ─── 预热 ─────────────────────────────────────────────────

export type AdapterWarmupPhase = 'checking' | 'downloading' | 'verifying';

export interface AdapterWarmupProgress {
  phase: AdapterWarmupPhase;
  /** 下载阶段：已写进 npx 目录的字节数与估算百分比（按装好后的体积估，最多 99）。 */
  bytes?: number;
  percent?: number;
}

export interface AdapterWarmupResult {
  ok: boolean;
  durationMs: number;
  /** 这次是否真的下载了（之前没缓存 / 缓存坏了）。 */
  downloaded: boolean;
  /** 握手拿到的适配器版本。 */
  version?: string;
  /** 结果说明（人话）。 */
  message: string;
  /** 失败的技术细节。 */
  detail?: string;
  /** 失败原因分类。 */
  reason?: AdapterFailureReason;
  /** 预热后的缓存状态。 */
  status: AdapterCacheStatus;
}

export interface AdapterWarmupOptions {
  /** 适配器进程的工作目录（见 adapterProcessCwd）。 */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** 整体上限（下载 + 握手）。缺省 15 分钟。 */
  timeoutMs?: number;
  onProgress?: (progress: AdapterWarmupProgress) => void;
  /** 测试注入（缺省按进程组起）。 */
  spawn?: AgentSpawn;
  /** 下载进度的采样间隔。缺省 1s。 */
  pollMs?: number;
}

const WARMUP_TIMEOUT_MS = 15 * 60_000;
const WARMUP_RUN: AgentRunIdentity = { runId: 'adapter-warmup', taskId: 'adapter-warmup', profile: 'warmup', policy: 'ask-all' };
/** 握手阶段代理不该发审批 / 提问；万一发了一律拒绝。 */
const REFUSE_ALL: AgentBridgeHandlers = {
  ask: async () => ({ values: [], freeText: '', deferred: true }),
  authorize: async () => 'deny',
  progress: () => undefined,
};

/** 进程组版 AgentSpawn：组长退出后清剿同组残留（npx → node 适配器 → codex app-server 一并收掉）。 */
export const processGroupSpawn: AgentSpawn = (cmd, args, opts) => {
  const group = new ProcessGroup(cmd, args, { cwd: opts.cwd, env: opts.env, stdin: true });
  const child = group.child;
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', (error) => {
      group.release();
      reject(error);
    });
    child.once('exit', (code) => {
      group.reap();
      resolve(code);
    });
  });
  exited.catch(() => undefined);
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) throw new Error('子进程管道没建起来');
  return {
    stdin,
    stdout,
    stderr,
    exited,
    kill: (signal) => {
      if (signal === 'SIGKILL') group.killNow();
      else group.signal(signal ?? 'SIGTERM');
    },
  } satisfies AgentProcess;
};

/** 预热 / 运行时子进程的环境：执行器基础集 + 通用集（代理 / 证书）+ npm 配置（经 npx 时），不带任何 provider 密钥。 */
export function adapterSpawnEnv(env: NodeJS.ProcessEnv = process.env, extraKeys: readonly string[] = ADAPTER_NPM_ENV_KEYS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [...EXEC_BASE_ENV_KEYS, ...AGENT_RUNNER_ENV_COMMON, ...extraKeys]) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function dirBytes(dir: string, budget = { entries: 60_000 }): Promise<number> {
  let total = 0;
  let items: fs.Dirent[];
  try {
    items = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const item of items) {
    if (budget.entries-- <= 0) break;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) total += await dirBytes(full, budget);
    else if (item.isFile()) {
      try {
        total += (await fs.promises.stat(full)).size;
      } catch {
        // 下载过程中文件被挪走：跳过
      }
    }
  }
  return total;
}

interface HandshakeOutcome {
  ok: boolean;
  version?: string;
  error?: string;
  exitCode?: number | null;
}

/** 起一次适配器做 ACP initialize 握手，拿到能力后进程组收尾。 */
async function handshake(launch: { cmd: string; args: string[] }, opts: { cwd: string; env: Record<string, string>; signal: AbortSignal; spawn: AgentSpawn }): Promise<HandshakeOutcome> {
  let proc: AgentProcess;
  try {
    proc = opts.spawn(launch.cmd, launch.args, { cwd: opts.cwd, env: opts.env });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const stderrTail = collectTail(proc.stderr);
  proc.stdout.on('error', () => undefined);
  let spawnError: unknown;
  let exitCode: number | null | undefined;
  const exited = proc.exited.then(
    (code) => {
      exitCode = code;
    },
    (error: unknown) => {
      spawnError = error;
    },
  );
  const client = new AcpClient(proc.stdout, proc.stdin, { run: WARMUP_RUN, handlers: REFUSE_ALL, requestTimeoutMs: 24 * 60 * 60_000 });
  void exited.then(() => client.close());
  const onAbort = (): void => client.close();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  let outcome: HandshakeOutcome;
  try {
    const init = await client.initialize();
    outcome = { ok: true, ...(typeof init.agentInfo?.version === 'string' ? { version: init.agentInfo.version } : {}) };
  } catch (error) {
    const [, stderr] = await Promise.all([withinMs(exited, 300), stderrTail()]);
    const code = (spawnError as NodeJS.ErrnoException | undefined)?.code;
    const base = code === 'ENOENT' ? `未找到可执行文件：${launch.cmd}` : opts.signal.aborted ? '预热已停止或超时' : error instanceof Error ? error.message : String(error);
    const tail = stderr.trim().slice(-1_500);
    outcome = { ok: false, exitCode, error: `${base}${exitCode !== undefined && exitCode !== null ? `（退出码 ${exitCode}）` : ''}${tail !== '' ? `\n[stderr] ${tail}` : ''}` };
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
  }
  await shutdownProcess(proc, exited, outcome.ok, 3_000);
  client.close();
  return outcome;
}

/**
 * 预热：把钉版本适配器下载进 npx 缓存并握手验证（运行时同款命令、同款工作目录与环境）。永不 reject。
 * 已缓存 → 直接握手验证（不联网）；握手失败视为缓存损坏 → 删掉这个规格自己的 npx 目录后经 npx 重下。
 */
export async function warmAdapter(driver: AcpAdapterDriver, opts: AdapterWarmupOptions): Promise<AdapterWarmupResult> {
  const info = ACP_ADAPTERS[driver];
  const started = Date.now();
  const env = opts.env ?? process.env;
  const spawn = opts.spawn ?? processGroupSpawn;
  const timeout = timeoutSignal(opts.timeoutMs ?? WARMUP_TIMEOUT_MS);
  const merged = anySignal([opts.signal, timeout.signal]);
  const signal = merged.signal;
  const progress = (value: AdapterWarmupProgress): void => {
    try {
      opts.onProgress?.(value);
    } catch {
      // 进度回调异常不影响预热
    }
  };
  const finish = (result: Omit<AdapterWarmupResult, 'durationMs' | 'status'>): AdapterWarmupResult => ({ ...result, durationMs: Date.now() - started, status: adapterCacheStatus(driver, env) });
  try {
    progress({ phase: 'checking' });
    clearIncompleteAdapterCache(adapterCacheStatus(driver, env));
    const before = resolveAdapterLaunch(driver, { env });
    if (before.cached) {
      progress({ phase: 'verifying' });
      const check = await handshake(before, { cwd: opts.cwd, env: adapterSpawnEnv(env, []), signal, spawn });
      if (check.ok) {
        return finish({ ok: true, downloaded: false, ...(check.version !== undefined ? { version: check.version } : {}), message: `${info.label} 适配器 ${info.version} 已在本机缓存，可以离线启动。` });
      }
      const failure = explainAdapterFailure(driver, check.error, { cached: true, exitCode: check.exitCode });
      if (signal.aborted || failure.reason === 'local-launch' || failure.reason === 'npx-missing') return finish({ ok: false, downloaded: false, ...failure });
      // 缓存坏了：只删这个规格自己的 npx 目录，再走下载
      fs.rmSync(before.status.dir, { recursive: true, force: true });
    }
    progress({ phase: 'downloading', bytes: 0, percent: 0 });
    const npx = resolveAdapterLaunch(driver, { env });
    let polling = true;
    const poll = (async () => {
      while (polling && !signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 1_000).unref?.());
        if (!polling) break;
        const bytes = await dirBytes(npx.status.dir);
        progress({ phase: 'downloading', bytes, percent: Math.min(99, Math.floor((bytes / (info.installMb * 1024 * 1024)) * 100)) });
      }
    })();
    const outcome = await handshake(npx, { cwd: opts.cwd, env: adapterSpawnEnv(env), signal, spawn });
    polling = false;
    await poll;
    if (!outcome.ok) {
      const failure = explainAdapterFailure(driver, timeout.signal.aborted ? `${outcome.error ?? ''} 预热超时` : outcome.error, { exitCode: outcome.exitCode });
      return finish({ ok: false, downloaded: true, ...failure });
    }
    progress({ phase: 'verifying' });
    const after = adapterCacheStatus(driver, env);
    const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
    return finish({
      ok: true,
      downloaded: true,
      ...(outcome.version !== undefined ? { version: outcome.version } : {}),
      message: after.cached
        ? `${info.label} 适配器 ${info.version} 已下载并验证（用时 ${seconds} 秒），以后启动不再联网。`
        : `${info.label} 适配器 ${info.version} 握手成功（用时 ${seconds} 秒），但没在 npm 缓存目录里认出它（${after.problem ?? '可能是 npm 版本差异'}）——以后每次启动仍经 npx 检查一次。`,
    });
  } catch (error) {
    const failure = explainAdapterFailure(driver, error instanceof Error ? error.message : String(error));
    return finish({ ok: false, downloaded: false, ...failure });
  } finally {
    timeout.clear();
    merged.dispose();
  }
}
