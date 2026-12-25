/**
 * Executor service —— 进程监督器（architecture.md §9.5 三件套之一，大脑的"手"）。
 *
 * - 驱动注册表：local（真实）/ sandbox / e2b（预留桩），档位可扩 computer-use；
 * - 工作区目录管理：data/workspaces/<task_id>/ 创建与清理；
 * - stdout/stderr 流式回传：切成有界分片，以 ExecEvent 上 AgentBus（topic 'executor'，
 *   小脑可播报进度、管理界面泳道可见），同时支持进程内 onEvent 直连（agent-runner 解析用）；
 * - 超时 / kill / cancel(runId)；
 * - 全程审计落 executor_runs 表（cmd、driver、workspace、exit code、耗时、截断输出）；
 * - 脱敏：调用方登记的密钥（options.redact）在上总线 / 落 executor_runs 前抹成 ***（跨分片也换得掉）；进程内回调拿原文；
 * - 每个流最多 EXEC_BUS_STREAM_MAX_BYTES 上总线；按行回调单行有上限、换行扫描是增量的；
 * - 宿主崩溃兜底：进程组的 pgid / 启动时间 / 命令名随审计行落库，下次启动核对身份后清掉残留组（reapOrphanGroups）。
 *
 * 策略（允许清单/阻断模式/工作区限制）经配置中心 namespace 'executor' 热生效。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Context, Service } from 'cordis';
import { z } from 'zod';
import {
  BUS_PRIORITY,
  execRequestSchema,
  type ExecEvent,
  type ExecKillReason,
  type ExecRequest,
  type ExecRequestInput,
  type ExecResult,
  type ExecRunRecord,
  type ExecutorDriverKind,
  type ExecutorGateway,
} from '@cpmo/protocol';
import {
  BUS_TOPIC_EXECUTOR,
  EXEC_BASE_ENV_KEYS,
  EXEC_BUS_STREAM_MAX_BYTES,
  EXEC_DEFAULT_ALLOW_PREFIXES,
  EXEC_DEFAULT_BLOCK_PATTERNS,
  EXEC_AGENT_PENDING_DRIVER,
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_EVENT_CHUNK_BYTES,
  EXEC_KILL_GRACE_MS,
  EXEC_LINE_MAX_CHARS,
  EXEC_ORPHAN_START_TOLERANCE_MS,
  EXEC_OUTPUT_HEAD_BYTES,
  EXEC_REDACTED,
  EXEC_RESULT_BUFFER_BYTES,
  EXEC_SECRET_MIN_CHARS,
  EXEC_SOFT_STOP_GRACE_MS,
  WORKSPACES_ROOT,
} from '../constants';
import { insideDir } from '../plugins/agent-runner/path-safety';
import type { ConfigService } from './config';
import { defineConfigSpec } from './configurable';
import {
  E2bDriver,
  ExecutorPolicyError,
  LocalDriver,
  SandboxDriver,
  type DriverHandle,
  type ExecPolicy,
  type ExecutorDriver,
} from './executor-drivers';

declare module 'cordis' {
  interface Context {
    executor: ExecutorService;
  }
}

const EXECUTOR_NAMESPACE = 'executor';

/** 执行器配置面（策略可配 —— §9.5 "允许清单/危险命令/工作区限制，策略可配"）。 */
export const executorConfigSpec = defineConfigSpec({
  namespace: EXECUTOR_NAMESPACE,
  label: '执行器',
  description: '进程监督器与 local 驱动执行策略（允许清单 / 阻断模式 / 工作区限制）。',
  schema: z.object({
    defaultTimeoutMs: z.number().int().min(1),
    allowPrefixes: z.array(z.string()),
    blockPatterns: z.array(z.string()),
    confineToWorkspace: z.boolean(),
  }),
  defaults: {
    defaultTimeoutMs: EXEC_DEFAULT_TIMEOUT_MS,
    allowPrefixes: EXEC_DEFAULT_ALLOW_PREFIXES,
    blockPatterns: EXEC_DEFAULT_BLOCK_PATTERNS,
    confineToWorkspace: false,
  },
  uiHints: {
    defaultTimeoutMs: { label: '默认超时（ms）', help: '未显式指定 timeoutMs 时的整体超时。', tier: 'common' },
    allowPrefixes: { label: '允许清单前缀', help: '非空时命令行必须以其中之一开头；空 = 不限制。', tier: 'common' },
    blockPatterns: { label: '阻断模式（正则）', help: '匹配整条命令行即拦截，始终生效。', tier: 'common' },
    confineToWorkspace: { label: '工作区限制', help: '开启后工作目录必须落在 data/workspaces 内。', tier: 'advanced' },
  },
});

/** UTF-8 字节安全切片（分片边界避开多字节序列中间）。 */
export function chunkUtf8(text: string, maxBytes: number): string[] {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text.length > 0 ? [text] : [];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < buf.byteLength) {
    let end = Math.min(offset + maxBytes, buf.byteLength);
    while (end > offset && end < buf.byteLength && (buf[end]! & 0xc0) === 0x80) end--;
    chunks.push(buf.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  return chunks;
}

/** UTF-8 字节安全截断（超限时收在 maxBytes 内并附截断标记）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const marker = Buffer.from('…(截断)', 'utf8');
  let end = Math.max(0, maxBytes - marker.byteLength);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8') + '…(截断)';
}

/** UTF-8 字节安全前缀（不附标记）。 */
function utf8Prefix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** 规整待抹掉的密钥：过短的不登记；同时登记 JSON 转义后的形式（密钥出现在 JSON 输出里时是转义过的）；长的在前。 */
export function normalizeSecrets(values: Iterable<string | undefined>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    if (value === undefined || value.length < EXEC_SECRET_MIN_CHARS) continue;
    set.add(value);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) set.add(escaped);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/** 文本里的密钥一律换成 ***（secrets 须已 normalizeSecrets：长的先换）。 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(EXEC_REDACTED);
  return out;
}

/**
 * 跨分片的流式脱敏：每次扣住末尾（最长密钥长度 - 1）个字符等下一片——密钥被切在两片之间也换得掉；flush 时全部吐出。
 */
export class StreamRedactor {
  private pending = '';
  private readonly holdback: number;

  constructor(private readonly secrets: readonly string[]) {
    this.holdback = Math.max(0, (secrets[0]?.length ?? 0) - 1);
  }

  push(text: string, flush = false): string {
    if (this.secrets.length === 0) return text;
    const buffer = redactSecrets(this.pending + text, this.secrets);
    if (flush) {
      this.pending = '';
      return buffer;
    }
    const cut = Math.max(0, buffer.length - this.holdback);
    this.pending = buffer.slice(cut);
    return buffer.slice(0, cut);
  }
}

export interface ExecutorServiceConfig {
  /** 工作区根目录（默认 <repo>/data/workspaces；测试指到临时目录）。 */
  workspacesRoot?: string;
}

export interface ExecRunOptions {
  /** 子进程诊断流可指定自己的增量解码器。stdout 始终使用 UTF-8。 */
  stderrDecoder?: { write(chunk: Buffer): string; end(): string };
  /** 进程内直连事件流（除上总线外原样回调；agent-runner 解析 stream-json 用）。 */
  onEvent?: (event: ExecEvent) => void;
  /**
   * 按行回调（跨分片缓冲、UTF-8 安全解码；进程结束时冲刷残行；行不含换行符）。单行超过 EXEC_LINE_MAX_CHARS 时
   * 只交付前 EXEC_LINE_MAX_CHARS 个字符并附截断标记，meta.truncatedChars 为丢掉的字符数。
   */
  onLine?: (stream: 'stdout' | 'stderr', line: string, meta?: ExecLineMeta) => void;
  /** stdin 走 pipe（交互式 CLI 驱动经 ExecHandle.write 写控制消息）；缺省接 /dev/null。 */
  stdin?: boolean;
  /** 取消/超时、发信号之前的软停止钩子（如经 stdin 发 interrupt 控制消息）。异常被吞掉。 */
  onStopRequested?: (reason: ExecKillReason) => void;
  /** 组长正常退出后清剿同组残留进程（CLI agent 拉起的 MCP server / 后台命令）。 */
  reapGroupOnExit?: boolean;
  /**
   * 要抹掉的密钥值（档位 env、MCP token、从宿主继承的 provider key 等）：上总线的分片 / 命令行、落 executor_runs 的
   * cmd 与 output_head 一律换成 ***。进程内 onEvent / onLine 与返回的 stdout / stderr 拿原文（协议解析要原样字节）。
   */
  redact?: readonly string[];
  /**
   * 审计行 id（调用方指定，如 agent-runner 让 CLI 进程的审计落进它受理时登记的那一行）。须形如 [A-Za-z0-9_-]{1,64}
   * 且当前不在运行中，否则照常自动生成。
   */
  runId?: string;
}

/** 调用方指定的审计行 id 的形状。 */
const EXEC_RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 一次进行中运行的控制面（launch 返回；run = launch().done）。 */
export interface ExecHandle {
  readonly runId: string;
  /** 写 stdin（需 options.stdin=true；进程已退出/已关闭返回 false）。 */
  write(data: string): boolean;
  /** 关闭 stdin（EOF）。 */
  endInput(): void;
  /**
   * 暂停整体超时计时（如子智能体在等用户回答）；返回幂等的恢复函数。
   * 可嵌套：全部恢复后才继续计时，剩余时长不变。
   */
  pauseTimeout(): () => void;
  /** 主动取消（等同 cancel(runId)；结果记 killed=cancelled）。 */
  cancel(): void;
  /** 收尾清理用的按组终止（不记为取消；如 ACP 驱动关 stdin 后进程迟迟不退）。 */
  kill(mode?: 'graceful' | 'immediate'): void;
  readonly done: Promise<ExecResult>;
}

interface RunningEntry {
  runId: string;
  taskId: string;
  handle: DriverHandle;
  markKilled: (reason: ExecKillReason, mode?: 'graceful' | 'immediate') => void;
}

/** 按行回调的附加信息（只在该行被截断时给出）。 */
export interface ExecLineMeta {
  /** 超出单行上限被丢掉的字符数。 */
  truncatedChars: number;
}

/** 截断行末尾的标记（让日志 / 解析方一眼看出这行不完整）。 */
export function truncatedLineMark(droppedChars: number): string {
  return `…[cpm:单行超过 ${EXEC_LINE_MAX_CHARS} 字符，已截断 ${droppedChars} 字符]`;
}

/**
 * 增量分行器：每个分片只扫描它自己（不把残行拼回去整段重新 split），残行最多留 maxChars 个字符，超出部分只计数。
 * 无换行的 64MB 输出：每次回调 O(分片大小)，内存 O(maxChars)。
 */
export class LineSplitter {
  private parts: string[] = [];
  private size = 0;
  private dropped = 0;

  constructor(
    private readonly maxChars: number,
    private readonly emit: (line: string, meta?: ExecLineMeta) => void,
  ) {}

  push(text: string): void {
    let start = 0;
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      this.append(text, start, nl);
      this.flushLine(false);
      start = nl + 1;
    }
    if (start < text.length) this.append(text, start, text.length);
  }

  /** 流结束：冲刷残行（空残行不交付）。 */
  end(): void {
    if (this.size > 0 || this.dropped > 0) this.flushLine(true);
  }

  private append(text: string, from: number, to: number): void {
    const length = to - from;
    if (length <= 0) return;
    const room = this.maxChars - this.size;
    if (room <= 0) {
      this.dropped += length;
      return;
    }
    const take = Math.min(room, length);
    this.parts.push(from === 0 && take === text.length ? text : text.slice(from, from + take));
    this.size += take;
    this.dropped += length - take;
  }

  private flushLine(final: boolean): void {
    let line = this.parts.length === 1 ? (this.parts[0] ?? '') : this.parts.join('');
    const dropped = this.dropped;
    this.parts = [];
    this.size = 0;
    this.dropped = 0;
    if (dropped > 0) {
      this.emit(`${line}${truncatedLineMark(dropped)}`, { truncatedChars: dropped });
      return;
    }
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (final && line === '') return;
    this.emit(line);
  }
}

/** 可暂停的一次性计时器（暂停可嵌套；恢复后按剩余时长继续）。 */
class PausableTimer {
  private timer: NodeJS.Timeout | undefined;
  private remainingMs: number;
  private armedAt = 0;
  private pauses = 0;
  private finished = false;

  constructor(ms: number, private readonly onFire: () => void) {
    this.remainingMs = ms;
    this.arm();
  }

  pause(): () => void {
    if (this.finished) return () => undefined;
    if (this.pauses++ === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.remainingMs = Math.max(0, this.remainingMs - (Date.now() - this.armedAt));
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (this.finished || this.pauses === 0) return;
      if (--this.pauses === 0) this.arm();
    };
  }

  clear(): void {
    this.finished = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (this.finished) return;
    this.armedAt = Date.now();
    this.timer = setTimeout(() => {
      this.finished = true;
      this.onFire();
    }, this.remainingMs);
    this.timer.unref?.();
  }
}

export class ExecutorService extends Service {
  /** sqlite/bus 必需（审计与事件流）；configCenter 可选（缺席用默认策略）。 */
  static inject = {
    sqlite: { required: true },
    bus: { required: true },
    configCenter: { required: false },
  };

  private readonly drivers = new Map<ExecutorDriverKind, ExecutorDriver>();
  private readonly running = new Map<string, RunningEntry>();
  private readonly taskCancelListeners = new Set<(taskId: string) => void>();
  /** 工作区别名：taskId → 目录（子任务写进父任务工作区等）。 */
  private readonly aliases = new Map<string, string>();
  readonly workspacesRoot: string;

  constructor(ctx: Context, config: ExecutorServiceConfig = {}) {
    super(ctx, 'executor', true);
    this.workspacesRoot = config.workspacesRoot ?? WORKSPACES_ROOT;
    this.registerDriver(new LocalDriver(() => this.policy()));
    this.registerDriver(new SandboxDriver());
    this.registerDriver(new E2bDriver());
    // 配置中心就位后注册配置面（executor 是 service，早于 config-center 插件装配）
    ctx.inject(['configCenter', 'configRegistry'], (scoped) => {
      if (!scoped.configRegistry.get(EXECUTOR_NAMESPACE)) {
        scoped.configRegistry.register(executorConfigSpec);
      }
      scoped.configCenter.seedDefaults(EXECUTOR_NAMESPACE, executorConfigSpec.defaults);
    });
    // 宿主关停：逐组立即终止（SIGTERM → SIGKILL）；进程真退出时 process-group 的 exit 钩子再同步兜底
    ctx.on('dispose', () => {
      for (const entry of this.running.values()) entry.markKilled('cancelled', 'immediate');
    });
    // 宿主上次被 SIGKILL / OOM：清掉核对得上身份的残留进程组（异步，不阻塞启动）
    this.ensureLiveGroupColumns();
    this.orphanSweep = this.reapOrphanGroups().catch((error: unknown) => {
      this.ctx.logger?.warn?.('executor 残留进程组清理失败：%s', String(error));
      return { checked: 0, killed: [], skipped: [] };
    });
  }

  /** 启动时那一轮残留进程组清理（测试 / 诊断可 await）。 */
  readonly orphanSweep: Promise<OrphanSweepReport>;

  // ─── 驱动注册表 ─────────────────────────────────────────

  registerDriver(driver: ExecutorDriver): void {
    this.drivers.set(driver.kind, driver);
  }

  driverKinds(): ExecutorDriverKind[] {
    return [...this.drivers.keys()];
  }

  // ─── 策略（配置中心现取，热生效；configCenter 缺席用默认值） ─

  policy(): ExecPolicy {
    const cc = this.ctx.configCenter as ConfigService | undefined;
    return {
      allowPrefixes: cc?.get(EXECUTOR_NAMESPACE, 'allowPrefixes', EXEC_DEFAULT_ALLOW_PREFIXES) ?? EXEC_DEFAULT_ALLOW_PREFIXES,
      blockPatterns: cc?.get(EXECUTOR_NAMESPACE, 'blockPatterns', EXEC_DEFAULT_BLOCK_PATTERNS) ?? EXEC_DEFAULT_BLOCK_PATTERNS,
      confineToWorkspace: cc?.get(EXECUTOR_NAMESPACE, 'confineToWorkspace', false) ?? false,
    };
  }

  private defaultTimeoutMs(): number {
    const cc = this.ctx.configCenter as ConfigService | undefined;
    return cc?.get(EXECUTOR_NAMESPACE, 'defaultTimeoutMs', EXEC_DEFAULT_TIMEOUT_MS) ?? EXEC_DEFAULT_TIMEOUT_MS;
  }

  // ─── 工作区目录管理 ─────────────────────────────────────

  /** 任务工作区目录（不存在则创建）。task_id 消毒防路径穿越；有别名时返回别名目录（见 aliasWorkspace）。 */
  workspaceDir(taskId: string): string {
    const alias = this.aliases.get(taskId);
    if (alias !== undefined) {
      // 别名目录可能在设置之后被换成链接：每次取用都再核对一遍（不跟随链接地补建缺的段）
      this.checkedAliasDir(alias);
      return alias;
    }
    const dir = path.join(this.workspacesRoot, sanitizeTaskId(taskId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * 工作区别名：此后 workspaceDir(taskId) 返回 dir（不存在则逐段创建），不再返回 <workspacesRoot>/<taskId>。
   * dir 必须在 workspacesRoot 之内（字面路径与真实路径都要在里面，且不能就是根本身），从根往下任何一段是符号链接或
   * 非目录都拒绝（抛错）；同一 taskId 重复设置以最后一次为准。cancelTask / runningCount 仍按原 taskId 计。
   */
  aliasWorkspace(taskId: string, dir: string): void {
    const target = this.checkedAliasDir(path.resolve(dir));
    this.aliases.set(taskId, target);
  }

  /** 撤销别名（不删除目录）。 */
  unaliasWorkspace(taskId: string): void {
    this.aliases.delete(taskId);
  }

  /**
   * 会话共享工作区：同一语音会话里的任务共用 <workspacesRoot>/session_<sessionId>/（别名机制），后一个任务直接读得到前一个
   * 写的文件（10-09 事故：「打开刚才写的文档」在新任务的空工作区里 find 了半天）。目录名经 sanitize，不存在则创建。
   */
  sessionWorkspaceDir(sessionId: string): string {
    const dir = path.join(this.workspacesRoot, `session_${sanitizeTaskId(sessionId)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 清理任务工作区（任务收尾/销毁时调用）。有别名的只撤销别名、不删目录（那是别的任务的产物目录）。 */
  cleanupWorkspace(taskId: string): void {
    if (this.aliases.has(taskId)) {
      this.aliases.delete(taskId);
      return;
    }
    const dir = path.join(this.workspacesRoot, sanitizeTaskId(taskId));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /** 别名目录核对：落在工作区根之内（字面 + 真实路径）、不是根本身、根之下逐段都是真目录（缺的段建出来）。 */
  private checkedAliasDir(target: string): string {
    const root = path.resolve(this.workspacesRoot);
    fs.mkdirSync(root, { recursive: true });
    const rel = path.relative(root, target);
    // 先做纯字面检查；逐段 lstat 在前（遇到链接即停，不会顺着它往外建目录），真实路径复核在后
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`工作区别名必须是工作区根（${root}）之内的子目录：${target}`);
    }
    let current = root;
    for (const segment of rel.split(path.sep)) {
      current = path.join(current, segment);
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(current);
      } catch {
        fs.mkdirSync(current);
        stat = fs.lstatSync(current);
      }
      if (stat.isSymbolicLink()) throw new Error(`工作区别名不能经过符号链接：${current}`);
      if (!stat.isDirectory()) throw new Error(`工作区别名路径上有同名的非目录：${current}`);
    }
    if (!insideDir(target, root)) throw new Error(`工作区别名必须是工作区根（${root}）之内的子目录：${target}`);
    return target;
  }

  // ─── 执行 ───────────────────────────────────────────────

  /** 执行一次请求：策略检查 → spawn → 流式事件 → 超时/kill → 审计。永不 throw 业务错误。 */
  async run(input: ExecRequestInput, options: ExecRunOptions = {}): Promise<ExecResult> {
    return this.launch(input, options).done;
  }

  /**
   * 启动一次执行并返回控制面（写 stdin / 暂停超时 / 取消）；done 永不 reject。
   * 策略拦截、驱动缺失等同步失败也返回句柄（done 立即给出失败结果）。
   */
  launch(input: ExecRequestInput, options: ExecRunOptions = {}): ExecHandle {
    const request: ExecRequest = execRequestSchema.parse(input);
    const runId =
      options.runId !== undefined && EXEC_RUN_ID_PATTERN.test(options.runId) && !this.running.has(options.runId)
        ? options.runId
        : `run_${randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();
    let workspaceDir: string;
    let workspaceError: string | undefined;
    try {
      workspaceDir = this.workspaceDir(request.taskId);
    } catch (error) {
      // 别名目录失效（被换成链接等）：不执行，折叠成失败结果（launch 永不 throw 业务错误）
      workspaceDir = path.join(this.workspacesRoot, sanitizeTaskId(request.taskId));
      workspaceError = `工作区不可用：${error instanceof Error ? error.message : String(error)}`;
    }
    const cwd = request.cwd ?? workspaceDir;
    const cmdLine =
      request.cmd !== undefined
        ? displayCommandLine(request.cmd, request.args, request.payloadArgs)
        : `agent:${request.agentTask ?? ''}`;

    // 有界捕获 + 分片事件 + 按行回调（UTF-8 解码器跨分片保留多字节序列）。
    // 进程内（onEvent / onLine）拿原文；上总线的是脱敏、限额后的副本（seq 各自编号）。
    const secrets = normalizeSecrets(options.redact ?? []);
    const redact = (text: string): string => (secrets.length > 0 ? redactSecrets(text, secrets) : text);
    const busStreams = {
      stdout: { redactor: new StreamRedactor(secrets), bytes: 0, seq: 0, closed: false },
      stderr: { redactor: new StreamRedactor(secrets), bytes: 0, seq: 0, closed: false },
    };
    const toBus = (stream: 'stdout' | 'stderr', text: string, flush: boolean): void => {
      const state = busStreams[stream];
      if (state.closed) return;
      const clean = state.redactor.push(text, flush);
      if (clean === '') return;
      const room = EXEC_BUS_STREAM_MAX_BYTES - state.bytes;
      const bytes = Buffer.byteLength(clean, 'utf8');
      const out = bytes <= room ? clean : utf8Prefix(clean, room);
      state.bytes += Math.min(bytes, room);
      for (const chunk of chunkUtf8(out, EXEC_EVENT_CHUNK_BYTES)) {
        this.publishEvent({ type: stream, runId, taskId: request.taskId, seq: state.seq++, chunk, at: Date.now() });
      }
      if (bytes > room) {
        state.closed = true;
        const notice = `\n…[cpm:${stream} 超过 ${EXEC_BUS_STREAM_MAX_BYTES} 字节，后续输出不再上总线]`;
        this.publishEvent({ type: stream, runId, taskId: request.taskId, seq: state.seq++, chunk: notice, at: Date.now() });
      }
    };
    const seq = { stdout: 0, stderr: 0 };
    const captured = { stdout: '', stderr: '' };
    const decoders = { stdout: new StringDecoder('utf8'), stderr: options.stderrDecoder ?? new StringDecoder('utf8') };
    const deliver = (stream: 'stdout' | 'stderr') => (line: string, meta?: ExecLineMeta): void => {
      try {
        options.onLine?.(stream, line, meta);
      } catch {
        // 调用方回调异常不反噬执行主流程
      }
    };
    const splitters =
      options.onLine !== undefined
        ? { stdout: new LineSplitter(EXEC_LINE_MAX_CHARS, deliver('stdout')), stderr: new LineSplitter(EXEC_LINE_MAX_CHARS, deliver('stderr')) }
        : undefined;
    const callOnEvent = (event: ExecEvent): void => {
      try {
        options.onEvent?.(event);
      } catch {
        // 调用方回调异常不反噬执行主流程
      }
    };
    /** 非输出事件（started / exit / killed）：进程内原样回调，上总线前把命令行脱敏。 */
    const emit = (event: ExecEvent): void => {
      callOnEvent(event);
      this.publishEvent(event.type === 'started' ? { ...event, cmd: redact(event.cmd) } : event);
    };
    const onText = (stream: 'stdout' | 'stderr', text: string, flush = false): void => {
      if (text.length > 0) {
        if (Buffer.byteLength(captured[stream], 'utf8') < EXEC_RESULT_BUFFER_BYTES) {
          captured[stream] += text; // 超限后不再累积（完整流走事件/审计头部）
        }
        if (options.onEvent !== undefined) {
          for (const chunk of chunkUtf8(text, EXEC_EVENT_CHUNK_BYTES)) {
            callOnEvent({ type: stream, runId, taskId: request.taskId, seq: seq[stream]++, chunk, at: Date.now() });
          }
        }
      }
      toBus(stream, text, flush);
      if (splitters !== undefined) {
        if (text.length > 0) splitters[stream].push(text);
        if (flush) splitters[stream].end();
      }
    };
    const onOutput = (stream: 'stdout' | 'stderr', data: Buffer | string): void => {
      onText(stream, typeof data === 'string' ? data : decoders[stream].write(data));
    };
    const flushOutput = (): void => {
      onText('stdout', decoders.stdout.end(), true);
      onText('stderr', decoders.stderr.end(), true);
    };

    const finish = (partialResult: {
      exitCode: number | null;
      killed?: ExecKillReason;
      error?: string;
    }): ExecResult => {
      const durationMs = Date.now() - startedAt;
      const result: ExecResult = {
        runId,
        taskId: request.taskId,
        driver: request.driver,
        ok: partialResult.exitCode === 0 && partialResult.killed === undefined && partialResult.error === undefined,
        exitCode: partialResult.exitCode,
        durationMs,
        stdout: captured.stdout,
        stderr: captured.stderr,
        ...(partialResult.killed !== undefined ? { killed: partialResult.killed } : {}),
        ...(partialResult.error !== undefined ? { error: partialResult.error } : {}),
      };
      this.audit(result, request, redact(cmdLine), cwd, startedAt, redact);
      return result;
    };
    const failedHandle = (result: ExecResult): ExecHandle => ({
      runId,
      write: () => false,
      endInput: () => undefined,
      pauseTimeout: () => () => undefined,
      cancel: () => undefined,
      kill: () => undefined,
      done: Promise.resolve(result),
    });

    if (workspaceError !== undefined) return failedHandle(finish({ exitCode: null, error: workspaceError }));
    const driver = this.drivers.get(request.driver);
    if (!driver) {
      return failedHandle(finish({ exitCode: null, error: `未注册的执行驱动：${request.driver}` }));
    }

    emit({ type: 'started', runId, taskId: request.taskId, driver: request.driver, cmd: cmdLine, cwd, at: Date.now() });

    let handle: DriverHandle;
    const spawnStartedAt = Date.now();
    try {
      handle = driver.start(request, {
        runId,
        cwd,
        workspaceDir,
        workspacesRoot: this.workspacesRoot,
        env: buildChildEnv(request),
        onOutput,
        ...(options.stdin === true ? { stdin: true } : {}),
        ...(options.reapGroupOnExit === true ? { reapGroupOnExit: true } : {}),
        onGroupSpawned: ({ pgid }) => this.recordLiveGroup({ runId, request, cmd: redact(cmdLine), cwd, createdAt: startedAt, pgid, spawnedAt: spawnStartedAt }),
        onGroupReleased: () => this.markGroupReleased(runId),
      });
    } catch (error) {
      // 策略拦截：命令未执行，折叠为清晰失败结果（不 throw）
      const message = error instanceof ExecutorPolicyError ? `策略拦截：${error.message}` : String(error);
      onOutput('stderr', message);
      flushOutput();
      emit({ type: 'exit', runId, taskId: request.taskId, exitCode: null, signal: null, durationMs: Date.now() - startedAt, at: Date.now() });
      return failedHandle(finish({ exitCode: null, error: message }));
    }

    let killedReason: ExecKillReason | undefined;
    let softStopTimer: NodeJS.Timeout | undefined;
    const markKilled = (reason: ExecKillReason, mode: 'graceful' | 'immediate' = 'graceful'): void => {
      if (killedReason !== undefined) {
        if (mode === 'immediate') {
          clearTimeout(softStopTimer);
          handle.kill('immediate'); // 关停途中可升级
        }
        return;
      }
      killedReason = reason;
      emit({ type: 'killed', runId, taskId: request.taskId, reason, at: Date.now() });
      try {
        options.onStopRequested?.(reason);
      } catch {
        // 软停止失败不影响按组终止
      }
      // 有软停止钩子（如 CLI agent 经 stdin 收 interrupt）：先给它一点时间自己收尾，再按组发信号阶梯
      if (options.onStopRequested !== undefined && mode === 'graceful') {
        softStopTimer = setTimeout(() => handle.kill('graceful'), EXEC_SOFT_STOP_GRACE_MS);
      } else {
        handle.kill(mode);
      }
    };
    this.running.set(runId, { runId, taskId: request.taskId, handle, markKilled });

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs();
    const timer = new PausableTimer(timeoutMs, () => markKilled('timeout'));

    const done = (async (): Promise<ExecResult> => {
      try {
        const exit = await handle.done;
        flushOutput();
        emit({
          type: 'exit',
          runId,
          taskId: request.taskId,
          exitCode: exit.exitCode,
          signal: exit.signal,
          durationMs: Date.now() - startedAt,
          at: Date.now(),
        });
        return finish({
          exitCode: exit.exitCode,
          ...(killedReason !== undefined ? { killed: killedReason } : {}),
          ...(exit.error !== undefined
            ? { error: exit.error }
            : killedReason !== undefined
              ? { error: `执行被终止（${killedReason === 'timeout' ? '超时' : '取消'}）` }
              : {}),
        });
      } finally {
        timer.clear();
        clearTimeout(softStopTimer);
        this.running.delete(runId);
      }
    })();

    return {
      runId,
      write: (data) => handle.write(data),
      endInput: () => handle.endInput(),
      pauseTimeout: () => timer.pause(),
      cancel: () => markKilled('cancelled'),
      kill: (mode = 'graceful') => handle.kill(mode),
      done,
    };
  }

  /** 取消一次运行（runId 来自 started 事件或调用方自行保存）。 */
  cancel(runId: string): boolean {
    const entry = this.running.get(runId);
    if (!entry) return false;
    entry.markKilled('cancelled');
    return true;
  }

  /**
   * 取消某任务下的全部运行，返回取消数量。
   * 同时通知 onTaskCancel 订阅者（agent-runner 据此撤掉排队中的子智能体、中止其挂起的提问）。
   */
  cancelTask(taskId: string): number {
    let count = 0;
    for (const entry of this.running.values()) {
      if (entry.taskId !== taskId) continue;
      entry.markKilled('cancelled');
      count += 1;
    }
    for (const listener of [...this.taskCancelListeners]) {
      try {
        listener(taskId);
      } catch {
        // 旁路纪律
      }
    }
    return count;
  }

  /** 订阅「任务级取消」（cancelTask 调用即触发）；返回退订函数。 */
  onTaskCancel(listener: (taskId: string) => void): () => void {
    this.taskCancelListeners.add(listener);
    return () => this.taskCancelListeners.delete(listener);
  }

  /** 进行中的运行数（可按任务过滤）。 */
  runningCount(taskId?: string): number {
    if (taskId === undefined) return this.running.size;
    let count = 0;
    for (const entry of this.running.values()) if (entry.taskId === taskId) count += 1;
    return count;
  }

  // ─── 审计查询 ───────────────────────────────────────────

  /** 审计查询只返回真实执行过的行（子智能体受理了、进程还没起的占位行 driver=agent-runner，不算执行记录）。 */
  getRun(runId: string): ExecRunRecord | undefined {
    const row = this.ctx.sqlite.db
      .prepare('SELECT * FROM executor_runs WHERE id = ? AND driver != ?')
      .get(runId, EXEC_AGENT_PENDING_DRIVER) as ExecutorRunRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  listRuns(taskId?: string, limit = 50): ExecRunRecord[] {
    const rows = (
      taskId !== undefined
        ? this.ctx.sqlite.db
            .prepare('SELECT * FROM executor_runs WHERE task_id = ? AND driver != ? ORDER BY created_at DESC LIMIT ?')
            .all(taskId, EXEC_AGENT_PENDING_DRIVER, limit)
        : this.ctx.sqlite.db.prepare('SELECT * FROM executor_runs WHERE driver != ? ORDER BY created_at DESC LIMIT ?').all(EXEC_AGENT_PENDING_DRIVER, limit)
    ) as ExecutorRunRow[];
    return rows.map(rowToRecord);
  }

  // ─── 内部 ───────────────────────────────────────────────

  /** 事件上总线（topic 'executor'）：summary 一句话；分片本身有界，直接序列化进 body_ref。 */
  private publishEvent(event: ExecEvent): void {
    try {
      this.ctx.bus?.publish({
        topic: BUS_TOPIC_EXECUTOR,
        priority: BUS_PRIORITY.LOW,
        summary: eventSummary(event),
        source: 'executor',
        body_ref: JSON.stringify(event),
      });
    } catch {
      // 总线缺席/异常不反噬执行主流程
    }
  }

  /**
   * 审计落 executor_runs（DB 已关闭等异常只丢本条，不反噬业务）。进程组建好时已先插了一行（带 pgid 等存活组信息），
   * 这里按 id upsert；cmd / output_head 已脱敏。
   */
  private audit(result: ExecResult, request: ExecRequest, cmdLine: string, cwd: string, createdAt: number, redact: (text: string) => string): void {
    const combined = result.stdout + (result.stderr.length > 0 ? `\n[stderr]\n${result.stderr}` : '');
    const outputHead = truncateUtf8(redact(combined), EXEC_OUTPUT_HEAD_BYTES);
    try {
      this.ctx.sqlite.db
        .prepare(
          `INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, exit_code, duration_ms, output_head, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, driver = excluded.driver, cmd = excluded.cmd, cwd = excluded.cwd,
             exit_code = excluded.exit_code, duration_ms = excluded.duration_ms, output_head = excluded.output_head`,
        )
        .run(
          result.runId,
          request.taskId,
          request.driver,
          cmdLine,
          cwd,
          result.exitCode,
          result.durationMs,
          outputHead,
          createdAt,
        );
    } catch (error) {
      this.ctx.logger?.warn?.('executor audit write failed: %s', String(error));
    }
  }

  // ─── 宿主崩溃兜底：存活进程组登记 + 下次启动清残留 ───────────

  /** executor_runs 的存活组列（按列存在性幂等补列，不占 user_version 序号；与 sqlite.ts 的 ensureColumn 同口径）。 */
  private ensureLiveGroupColumns(): void {
    try {
      const db = this.ctx.sqlite.db;
      const columns = new Set((db.prepare('PRAGMA table_info(executor_runs)').all() as Array<{ name: string }>).map((column) => column.name));
      if (columns.size === 0) return;
      for (const [name, type] of LIVE_GROUP_COLUMNS) if (!columns.has(name)) db.exec(`ALTER TABLE executor_runs ADD COLUMN ${name} ${type}`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_executor_runs_live ON executor_runs(pg_live) WHERE pg_live = 1');
    } catch (error) {
      this.ctx.logger?.warn?.('executor_runs 补列失败：%s', String(error));
    }
  }

  /** 进程组建好即落一行（exit_code 先空着，结束时 audit upsert）：宿主被 SIGKILL 时这行就是残留组的线索。 */
  private recordLiveGroup(entry: { runId: string; request: ExecRequest; cmd: string; cwd: string; createdAt: number; pgid: number; spawnedAt: number }): void {
    try {
      this.ctx.sqlite.db
        .prepare(
          `INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, exit_code, duration_ms, output_head, created_at, pgid, pg_started_at, pg_cmd, pg_live, pg_host_pid)
           VALUES (?, ?, ?, ?, ?, NULL, 0, '', ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET driver = excluded.driver, cmd = excluded.cmd, cwd = excluded.cwd,
             pgid = excluded.pgid, pg_started_at = excluded.pg_started_at, pg_cmd = excluded.pg_cmd, pg_live = 1, pg_host_pid = excluded.pg_host_pid`,
        )
        .run(
          entry.runId,
          entry.request.taskId,
          entry.request.driver,
          entry.cmd,
          entry.cwd,
          entry.createdAt,
          entry.pgid,
          entry.spawnedAt,
          path.basename(entry.request.cmd ?? ''),
          process.pid,
        );
    } catch (error) {
      this.ctx.logger?.warn?.('executor 存活进程组登记失败：%s', String(error));
    }
  }

  private markGroupReleased(runId: string): void {
    try {
      this.ctx.sqlite.db.prepare('UPDATE executor_runs SET pg_live = 0 WHERE id = ?').run(runId);
    } catch {
      // 宿主退出时库可能已关闭：留着 pg_live=1，下次启动核对后清掉标记
    }
  }

  /**
   * 清理上一个宿主（被 SIGKILL / OOM，来不及清剿）留下的 detached 进程组（防 pid 复用误杀）：只杀「组长还在、组号相同、
   * 启动时间与登记时间相差 ≤ EXEC_ORPHAN_START_TOLERANCE_MS、命令行里对得上登记的命令名」的组；登记它的宿主还活着
   * （另一个实例）则跳过。先 SIGTERM，宽限后仍在再 SIGKILL。核对过的行一律清掉存活标记（宿主仍活着的除外）。
   */
  async reapOrphanGroups(): Promise<OrphanSweepReport> {
    const report: OrphanSweepReport = { checked: 0, killed: [], skipped: [] };
    if (process.platform === 'win32') return report;
    let rows: LiveGroupRow[];
    try {
      rows = this.ctx.sqlite.db
        .prepare('SELECT id, pgid, pg_started_at, pg_cmd, pg_host_pid FROM executor_runs WHERE pg_live = 1 AND pgid IS NOT NULL')
        .all() as LiveGroupRow[];
    } catch {
      return report;
    }
    if (rows.length === 0) return report;
    const table = await listProcesses();
    const killedGroups: number[] = [];
    for (const row of rows) {
      report.checked += 1;
      const skip = (reason: string, keepLive = false): void => {
        report.skipped.push({ runId: row.id, pgid: row.pgid, reason });
        if (!keepLive) this.markGroupReleased(row.id);
      };
      if (row.pg_host_pid !== null && row.pg_host_pid !== process.pid && processAlive(row.pg_host_pid)) {
        skip('登记它的宿主进程还在（可能是另一个实例）', true);
        continue;
      }
      const leader = table.get(row.pgid);
      if (leader === undefined) {
        skip([...table.values()].some((proc) => proc.pgid === row.pgid) ? '组长已退出，无法核对身份，未清理' : '进程组已不在');
        continue;
      }
      if (leader.pgid !== row.pgid) {
        skip('该 pid 已不是组长（pid 已被复用）');
        continue;
      }
      if (row.pg_started_at === null || Math.abs(leader.startedAt - row.pg_started_at) > EXEC_ORPHAN_START_TOLERANCE_MS) {
        skip('进程启动时间对不上（pid 已被复用）');
        continue;
      }
      if (row.pg_cmd === null || !commandMatches(leader.command, row.pg_cmd)) {
        skip('命令名对不上（pid 已被复用）');
        continue;
      }
      try {
        process.kill(-row.pgid, 'SIGTERM');
        killedGroups.push(row.pgid);
        report.killed.push({ runId: row.id, pgid: row.pgid });
        this.ctx.logger?.warn?.('executor 清掉上次宿主残留的进程组 pgid=%d（%s）', row.pgid, row.pg_cmd);
      } catch {
        // 已退出
      }
      this.markGroupReleased(row.id);
    }
    if (killedGroups.length > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, EXEC_KILL_GRACE_MS).unref?.());
      for (const pgid of killedGroups) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // 组已清空
        }
      }
    }
    return report;
  }
}

/** admin-server 执行器网关（与 createConfigGateway / createMetricsGateway 同一模式）。 */
export function createExecutorGateway(executor: ExecutorService): ExecutorGateway {
  return {
    listRuns: (taskId, limit) => executor.listRuns(taskId, limit),
    kill: (runId) => executor.cancel(runId),
  };
}

// ─── 模块内工具函数 ───────────────────────────────────────

/** task_id → 目录名消毒（防路径穿越）。 */
function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned : '_';
}

/** 载荷参数在展示/审计命令行里的保留字数（任务正文可能很长，完整内容在 agent 运行日志里）。 */
const PAYLOAD_DISPLAY_CHARS = 160;

/** 展示/审计用命令行：载荷参数（任务正文等）只留开头一段并注明总字数。 */
export function displayCommandLine(cmd: string, args: readonly string[], payloadArgs: readonly number[] = []): string {
  const payload = new Set(payloadArgs);
  return [
    cmd,
    ...args.map((arg, index) =>
      payload.has(index) && arg.length > PAYLOAD_DISPLAY_CHARS
        ? `${arg.slice(0, PAYLOAD_DISPLAY_CHARS)}…(共 ${arg.length} 字)`
        : arg,
    ),
  ].join(' ');
}

/** 环境变量白名单合成：基础集 + 请求允许清单透传 + 显式注入。 */
function buildChildEnv(request: ExecRequest): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [...EXEC_BASE_ENV_KEYS, ...request.envAllowlist]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, request.env);
  return env;
}

function eventSummary(event: ExecEvent): string {
  switch (event.type) {
    case 'started':
      return `执行开始：${event.cmd.slice(0, 48)}`;
    case 'stdout':
      return `输出片段 #${event.seq}`;
    case 'stderr':
      return `错误输出片段 #${event.seq}`;
    case 'exit':
      return `执行结束 exit=${event.exitCode ?? 'null'}`;
    case 'killed':
      return `执行被终止（${event.reason === 'timeout' ? '超时' : '取消'}）`;
  }
}

/** executor_runs 的存活组列：pgid（= 组长 pid）、登记的启动时间（ms）、命令名（可执行文件 basename）、是否存活、登记宿主 pid。 */
const LIVE_GROUP_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['pgid', 'INTEGER'],
  ['pg_started_at', 'INTEGER'],
  ['pg_cmd', 'TEXT'],
  ['pg_live', 'INTEGER NOT NULL DEFAULT 0'],
  ['pg_host_pid', 'INTEGER'],
];

export interface OrphanSweepReport {
  checked: number;
  killed: Array<{ runId: string; pgid: number }>;
  skipped: Array<{ runId: string; pgid: number; reason: string }>;
}

interface LiveGroupRow {
  id: string;
  pgid: number;
  pg_started_at: number | null;
  pg_cmd: string | null;
  pg_host_pid: number | null;
}

interface ProcessInfo {
  pid: number;
  pgid: number;
  /** 启动时间（ms；ps lstart 只精确到秒）。 */
  startedAt: number;
  command: string;
}

/** 该 pid 的进程是否还在（EPERM = 在但不归我们管，也算在）。 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 本机进程表（pid / pgid / 启动时间 / 命令行）；ps 不可用时返回空表（即不清理任何组）。 */
export function listProcesses(): Promise<Map<number, ProcessInfo>> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,pgid=,lstart=,command='],
      { env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', LANG: 'C' }, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
      (error, stdout) => {
        const table = new Map<number, ProcessInfo>();
        if (error !== null && String(stdout).trim() === '') {
          resolve(table);
          return;
        }
        for (const line of String(stdout).split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
          if (match === null) continue;
          const startedAt = new Date(match[3] ?? '').getTime();
          if (!Number.isFinite(startedAt)) continue;
          table.set(Number(match[1]), { pid: Number(match[1]), pgid: Number(match[2]), startedAt, command: match[4] ?? '' });
        }
        resolve(table);
      },
    );
  });
}

/**
 * 命令行是否对得上登记的命令名：前几个参数里有 basename 等于它的（解释器跑脚本时脚本路径在第二个），或路径里以它结尾。
 * 包装脚本 exec 成了别的程序（对不上）时宁可不清。
 */
export function commandMatches(command: string, name: string): boolean {
  if (name === '') return false;
  if (command.split(/\s+/).slice(0, 4).some((token) => path.basename(token) === name)) return true;
  return command.startsWith(`${name} `) || command === name || command.includes(`/${name} `) || command.endsWith(`/${name}`);
}

interface ExecutorRunRow {
  id: string;
  task_id: string;
  driver: ExecutorDriverKind;
  cmd: string;
  cwd: string;
  exit_code: number | null;
  duration_ms: number;
  output_head: string;
  created_at: number;
}

function rowToRecord(row: ExecutorRunRow): ExecRunRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    driver: row.driver,
    cmd: row.cmd,
    cwd: row.cwd,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    outputHead: row.output_head,
    createdAt: row.created_at,
  };
}

export default ExecutorService;
