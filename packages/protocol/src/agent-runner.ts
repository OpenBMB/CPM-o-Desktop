/**
 * 子智能体（agent-runner）面向管理面的共享类型：各 CLI 档位的检测状态（就绪清单 / 设置页「子 Agent」卡片）。
 * 由 @cpmo/core 实现 AgentRunnerGateway 并注入 admin-server（与 ExecutorGateway 同一模式）。
 * 运行的查询与管理（列表 / 详情 / 单独取消）的形状见 agent-runs.ts。
 */
import type { LocalAgentScan, LocalAgentScanOptions } from './agent-local-scan';
import type { AgentRunCancelOptions, AgentRunCancelResult, AgentRunCountsByTask, AgentRunDetail, AgentRunEvent, AgentRunList, AgentRunListQuery } from './agent-runs';

/** 运行模式：headless=一次性无头命令；interactive=原生双向控制协议；acp=Agent Client Protocol。 */
export type AgentCliMode = 'headless' | 'interactive' | 'acp';

/** 子智能体提问的透传通道：native=CLI 原生提问经控制协议；mcp=经 CPM-o Desktop MCP 工具 ask_user；none=问不了。 */
export type AgentCliQuestionChannel = 'native' | 'mcp' | 'none';

/** 适配器预热的阶段：checking=查本机缓存；downloading=经 npx 下载并安装；verifying=握手验证。 */
export type AgentAdapterWarmupPhase = 'checking' | 'downloading' | 'verifying';

/**
 * 适配器下载 / 启动失败的原因分类（界面按它出文案）：network=连不上 npm 源；timeout=下载超时；not-found=当前源上没有该版本；
 * permission=缓存目录没写权限；disk=磁盘空间不够；integrity=下载文件校验失败；node=Node.js 版本太旧；npx-missing=找不到 npx；
 * local-launch=本机找不到启动所需的命令；cache-broken=本机缓存的适配器起不来；unknown=其它。
 */
export type AgentAdapterFailureReason =
  | 'network'
  | 'timeout'
  | 'not-found'
  | 'permission'
  | 'disk'
  | 'integrity'
  | 'node'
  | 'npx-missing'
  | 'local-launch'
  | 'cache-broken'
  | 'unknown';

/** 一次适配器预热（进行中 / 结果）。 */
export interface AgentAdapterWarmup {
  state: 'running' | 'ok' | 'failed';
  /** 进行中的阶段。 */
  phase?: AgentAdapterWarmupPhase;
  /** 下载阶段：估算进度（0–99，按装好后的体积估）。 */
  percent?: number;
  /** 下载阶段：已写进缓存目录的字节数。 */
  bytes?: number;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  /** 这次真的下载了（之前没缓存 / 缓存坏了）。 */
  downloaded?: boolean;
  /** 结果说明（中文成品句：成功写版本与用时，失败写原因与处理办法）。 */
  message?: string;
  /** 失败原因分类（界面按它出各语言文案）。 */
  reason?: AgentAdapterFailureReason;
  /** 失败的技术细节（npm / 网络报错要点）。 */
  detail?: string;
}

/** claude / codex 的 ACP 适配器（钉版本 npm 包）在本机的状态（只在该档位实际走 ACP 时给出）。 */
export interface AgentAdapterStatus {
  /** npm 包规格（钉版本），如 @agentclientprotocol/claude-agent-acp@0.85.0。 */
  spec: string;
  version: string;
  /** 已完整缓存在本机：运行时不联网，直接用宿主 node 启动。 */
  cached: boolean;
  /** 首次下载体积（约，MB）。 */
  downloadMb: number;
  /** 缓存目录在但不能用的原因（如上次下载中断）。 */
  problem?: string;
  /** 最近一次预热（进行中 / 结果）；本次启动后没预热过则缺省。 */
  warmup?: AgentAdapterWarmup;
}

/** 一个子智能体档位的配置摘要 + 本机检测结果。 */
export interface AgentCliStatus {
  /** 档位名（run_agent 的 profile 取值）。 */
  name: string;
  /** 驱动（claude / codex / grok / opencode / openhands / dsh / generic）。 */
  driver: string;
  /** 展示名（如 Claude Code）。 */
  label: string;
  enabled: boolean;
  /** 是否内置档位（自定义档位可删）。 */
  builtin: boolean;
  /** 是否默认档位。 */
  isDefault: boolean;
  binPath: string;
  /** 按能力判定后的实际运行模式。 */
  mode: AgentCliMode;
  /** 档位里显式写了 mode。 */
  modeExplicit: boolean;
  /** 该模式下审批能否逐项透传给用户。 */
  approvals: boolean;
  questions: AgentCliQuestionChannel;
  /** 该模式的一句话能力说明。 */
  modeSummary: string;
  /** ACP 模式经钉版本适配器运行（claude / codex）：本机没缓存时经 npx 下载，首次需联网。 */
  viaNpx: boolean;
  /** 适配器状态（viaNpx 时给出）：是否已缓存、最近一次预热。 */
  adapter?: AgentAdapterStatus;
  /** 备选的原生适配模式（claude=interactive、codex=headless；档位里显式写 mode 才启用）。没有就缺省。 */
  nativeMode?: AgentCliMode;
  /** 本机是否可用（ACP 适配器档位：已缓存，或找得到 npx 去下载）。 */
  found: boolean;
  /** 解析出的绝对路径。 */
  path?: string;
  /** --version 输出（带超时探测、缓存 60s；未探测完时缺省）。 */
  version?: string;
  /** 找不到 / 版本探测失败的说明。 */
  error?: string;
  /** 安装提示。 */
  installHint: string;
}

/** admin-server 面向子智能体的网关（由 @cpmo/core 实现并注入）。 */
export interface AgentRunnerGateway {
  /** 档位与检测状态（同步：可执行文件按 PATH 现查，版本取缓存）。 */
  list(): AgentCliStatus[];
  /** 刷新版本探测（--version 并行、各带超时；缓存 60s），返回最新状态。 */
  refresh(): Promise<AgentCliStatus[]>;
  /**
   * 开始（或返回进行中的）该档位适配器的预热：立即返回带 adapter.warmup 的状态，进度经 list() / refresh() 轮询。
   * 档位不存在返回 undefined；档位不走适配器（非 ACP 的 claude / codex）时 adapter 缺省。
   */
  warmup?(name: string): AgentCliStatus | undefined;
  /** 运行列表：排队中 / 运行中（跨会话、跨后台任务）+ 最近结束（executor_runs 历史，含旧版记录与上次意外中断的运行）。 */
  listRuns?(query?: AgentRunListQuery): AgentRunList;
  /** 单次运行详情（进度时间线、结果正文、日志路径、待回答的问题 / 待批准的操作）；没有这个 run_id 返回 undefined。 */
  getRun?(runId: string): AgentRunDetail | undefined;
  /** 只停这一个子智能体（不连带停所属的后台任务）：排队中的出队，运行中的走取消链路并撤回挂起的提问卡 / 授权卡。 */
  cancelRun?(runId: string, options: AgentRunCancelOptions): AgentRunCancelResult;
  /** 订阅运行生命周期事件（queued / started / progress / waiting / finished；admin-server 据此广播 agent_run.event）；返回退订函数。 */
  subscribe?(listener: (event: AgentRunEvent) => void): () => void;
  /** 按所属任务聚合的运行计数（任务列表徽标「子智能体 n 在跑 / N」；一条 GROUP BY，不按任务 N+1）。 */
  countsByTask?(): AgentRunCountsByTask;
  /**
   * 扫本机正在运行的 CLI 进程（不限 CPM-o Desktop 派出的：Claude 桌面应用 / 终端 / ChatGPT 应用里开的 Claude Code、Codex 等）：
   * 进程表 + 各 CLI 自己落盘的会话登记（Claude Code ~/.claude/sessions、Codex ~/.codex/sessions）。只能看，不能从这里停。
   */
  scanLocal?(options?: LocalAgentScanOptions): Promise<LocalAgentScan>;
}
