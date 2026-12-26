/**
 * 各 CLI 的 ACP 启动命令表 + 启动计划（纯函数）：命令 / 参数 / 环境变量 / 需写入的 0600 文件 / session/new 的 mcpServers。
 *
 * MCP 桥注入方式按家而定——ACP 的 mcpServers 没有超时字段，凡是默认工具超时低于提问超时（120s）、
 * 又有原生注入口的，改走原生配置以带上 600s：
 * - codex-acp：适配器把 mcpServers 转成不带 tool_timeout_sec 的配置（默认 60s）且整体覆盖 → 走 CODEX_CONFIG；
 * - opencode：走 OPENCODE_CONFIG_CONTENT（per-server timeout）；
 * - dsh：走 --patch（dsh-mcp-client 的 toolCallTimeoutMs，默认 60s）；同一补丁关掉 session-log-deepseek；
 * - claude（Claude Code 默认工具超时很长）、grok（内置文档称默认 6000s）、openhands（无原生临时注入口）：走 mcpServers。
 * 启动计划同时下发与权限策略一致的配置（bridge/agent-policy.ts）：grok 的全局权限开关、opencode 的 permission + 关项目配置、
 * dsh 的逐项询问 hook + 不加载项目上下文、codex-acp 的初始模式、Claude 适配器的会话 _meta + 强制 set_mode default +
 * 「默认拒绝」强制问人、openhands 的 set_mode。
 */
import type { AgentPermissionPolicy } from '../types';
import {
  acpPermissionHint,
  acpSessionMode,
  claudeAcpSessionMeta,
  codexAcpMode,
  dshAcpPermissionMode,
  dshModelPatch,
  dshNoProjectPatch,
  dshPolicyFiles,
  dshTelemetryPatch,
  GROK_SAFE_ENV,
  grokPolicyArgs,
  opencodeEnv,
  splitDshPatches,
  type AcpPermissionHint,
} from './agent-policy';
import {
  acpMcpServers,
  codexAcpMcpInjection,
  dshPatchInjection,
  opencodeMcpServerConfig,
  type CliMcpInjection,
  type McpBridgeEndpoint,
} from './mcp-config';
import type { AcpMcpServer } from './acp-types';

export type AcpAgentProfile = 'grok' | 'opencode' | 'openhands' | 'dsh' | 'claude' | 'codex';

export type AcpMcpInjectionMode = 'acp' | 'codex-config-env' | 'opencode-config-env' | 'dsh-patch';

export interface AcpAgentCommand {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  /** 可选档位：经 npx 拉适配器，首次需联网下载（版本已钉死）。 */
  optional?: boolean;
  mcp: AcpMcpInjectionMode;
  note: string;
}

/** 固定支持 steering 的版本：Claude 默认在下一个工具边界接收，Codex 支持空闲时返回 promptRequired。 */
export const CLAUDE_ACP_ADAPTER = '@agentclientprotocol/claude-agent-acp@0.117.0';
export const CODEX_ACP_ADAPTER = '@agentclientprotocol/codex-acp@2.4.0';

export const ACP_AGENT_COMMANDS: Readonly<Record<AcpAgentProfile, AcpAgentCommand>> = {
  grok: {
    cmd: 'grok',
    // --no-leader：每次运行独立进程，不挂到用户可能开着的共享 leader 上（可被我方单独取消 / 杀掉）
    args: ['agent', '--no-leader', 'stdio'],
    mcp: 'acp',
    note: 'Grok 原生 ACP；initialize 声明 loadSession，MCP 支持 http/sse',
  },
  opencode: { cmd: 'opencode', args: ['acp'], mcp: 'opencode-config-env', note: 'OpenCode 原生 ACP' },
  openhands: {
    cmd: 'openhands',
    args: ['acp'],
    mcp: 'acp',
    note: 'OpenHands 原生 ACP；把待执行动作合并成一次确认请求；MCP 只能经 mcpServers 注入（不写 ~/.openhands）',
  },
  dsh: {
    cmd: 'dsh',
    args: ['--profile', 'acp'],
    mcp: 'dsh-patch',
    note: 'dsh ACP profile；request_permission 无超时（靠我方超时）；补丁关 session-log-deepseek，环境变量关遥测',
  },
  claude: {
    cmd: 'npx',
    args: ['-y', CLAUDE_ACP_ADAPTER],
    optional: true,
    mcp: 'acp',
    note: 'Claude Code ACP 适配器（可选，首次需联网下载）',
  },
  codex: {
    cmd: 'npx',
    args: ['-y', CODEX_ACP_ADAPTER],
    optional: true,
    mcp: 'codex-config-env',
    note: 'Codex ACP 适配器（可选，首次需联网下载；内部跑 codex app-server）',
  },
};

export function isAcpAgentProfile(name: string): name is AcpAgentProfile {
  return Object.prototype.hasOwnProperty.call(ACP_AGENT_COMMANDS, name);
}

export interface AcpLaunchPlan {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  /** 启动前写入（mode 0600）、运行后删除。 */
  files: Array<{ path: string; content: string; mode: number }>;
  /** session/new / load / resume 时带上的 mcpServers。 */
  mcpServers: AcpMcpServer[];
  /** session/new / load / resume 的 _meta（Claude 适配器：只读用户级设置、关 bypass）。 */
  sessionMeta?: Record<string, unknown>;
  /** 建会话后显式切换的模式（session/set_mode）。 */
  sessionMode?: string;
  /** 切不过去就拒绝运行（Claude 适配器：初始模式可能被工作区 .claude/settings.local.json 改高）。 */
  sessionModeRequired?: boolean;
  /** 审批请求的额外提示（Claude 适配器的「默认拒绝」→ 不论策略都问用户）。 */
  permissionHint?: AcpPermissionHint;
}

export interface AcpLaunchOptions {
  /** MCP 桥端点；缺省不注入 MCP（dsh 仍会带隐私补丁）。 */
  endpoint?: McpBridgeEndpoint;
  /** 本次运行的临时配置目录（建议 mkdtemp；dsh 补丁写在这里）。 */
  configDir: string;
  /** 覆盖可执行文件（如档位配置的 binPath）。 */
  cmd?: string;
  /** 覆盖命令表里的基础参数（claude / codex 适配器已缓存时是 [入口脚本]，未缓存时是 ['-y', 规格]）。 */
  baseArgs?: string[];
  /** 档位 extraArgs（调用方已按冲突规则过滤）；放在各家合适的位置（grok 全局位、dsh 的补丁在前）。 */
  extraArgs?: string[];
  /** codex-acp 的 CODEX_CONFIG / opencode 的 OPENCODE_CONFIG_CONTENT 基础配置（会与 MCP 片段深合并）。 */
  baseConfig?: Record<string, unknown>;
  /** 权限策略：各家显式下发与之一致的权限配置（缺省按最严的 ask-all）。 */
  policy?: AgentPermissionPolicy;
  /** 档位 model（dsh 的 agent-default-model 补丁要排在用户补丁之后、安全补丁之前）。 */
  model?: string;
}

function emptyInjection(): CliMcpInjection {
  return { args: [], env: {}, files: [] };
}

export function planAcpLaunch(profile: AcpAgentProfile, opts: AcpLaunchOptions): AcpLaunchPlan {
  const spec = ACP_AGENT_COMMANDS[profile];
  const ep = opts.endpoint;
  const policy = opts.policy ?? 'ask-all';
  const extra = opts.extraArgs ?? [];
  let injection = emptyInjection();
  let mcpServers: AcpMcpServer[] = [];
  switch (spec.mcp) {
    case 'acp':
      if (ep !== undefined) mcpServers = acpMcpServers(ep);
      break;
    case 'codex-config-env':
      if (ep !== undefined) injection = codexAcpMcpInjection(ep, opts.baseConfig);
      break;
    case 'opencode-config-env':
      // MCP 片段、模型与 permission 一起进 OPENCODE_CONFIG_CONTENT（没有 MCP 端点也要下发 permission）
      injection = {
        args: [],
        env: opencodeEnv(policy, 'acp', {
          ...(opts.baseConfig !== undefined ? { baseConfig: opts.baseConfig } : {}),
          ...(ep !== undefined ? { mcp: { [ep.name]: opencodeMcpServerConfig(ep) }, bridgeServerName: ep.name } : {}),
        }),
        files: [],
      };
      break;
    case 'dsh-patch':
      injection = dshPatchInjection(ep, { configDir: opts.configDir });
      break;
  }
  const plan: AcpLaunchPlan = {
    cmd: opts.cmd ?? spec.cmd,
    args: [...(opts.baseArgs ?? spec.args), ...injection.args, ...extra],
    env: { ...(spec.env ?? {}), ...injection.env },
    files: injection.files,
    mcpServers,
  };
  switch (profile) {
    case 'grok': {
      // 权限开关只认全局位（agent 之前）；用户 extraArgs 也放全局位
      const grok = grokPolicyArgs(policy, 'acp');
      plan.args = [...extra, ...grok.global, 'agent', ...grok.agent, '--no-leader', 'stdio'];
      Object.assign(plan.env, GROK_SAFE_ENV);
      break;
    }
    case 'dsh': {
      // launcher 遇到第一个不认识的参数起全部交给 app：补丁必须在前；用户补丁在前、CPM-o Desktop 的安全补丁在后（后者覆盖前者）
      const { patches, rest } = splitDshPatches(extra);
      const telemetry = dshTelemetryPatch(opts.configDir);
      const noProject = dshNoProjectPatch(opts.configDir);
      const policyFiles = dshPolicyFiles(policy, opts.configDir);
      const model = opts.model !== undefined ? dshModelPatch(opts.model, opts.configDir) : undefined;
      const ours = [...(model !== undefined ? [model] : []), ...injection.files, telemetry, noProject, ...policyFiles.filter((file) => file.path.endsWith('.yml'))];
      plan.args = [...spec.args, ...patches, ...ours.flatMap((file) => ['--patch', file.path]), ...rest];
      plan.files = [...injection.files, ...(model !== undefined ? [model] : []), telemetry, noProject, ...policyFiles];
      plan.env.DSH_PERMISSION_MODE = dshAcpPermissionMode(policy);
      break;
    }
    case 'claude':
      plan.sessionMeta = claudeAcpSessionMeta();
      break;
    case 'codex':
      plan.env.INITIAL_AGENT_MODE = codexAcpMode(policy);
      // 没有 MCP 端点时启动计划不写 CODEX_CONFIG：模型照样经它下发
      if (ep === undefined && opts.baseConfig !== undefined) plan.env.CODEX_CONFIG = JSON.stringify(opts.baseConfig);
      break;
    default:
      break;
  }
  const mode = acpSessionMode(profile);
  if (mode !== undefined) {
    plan.sessionMode = mode.modeId;
    if (mode.required) plan.sessionModeRequired = true;
  }
  const hint = acpPermissionHint(profile);
  if (hint !== undefined) plan.permissionHint = hint;
  return plan;
}
