/**
 * 子智能体按 CLI 的安全回归（安全审查 P0-1 / P0-3 / P0-5 / P1-2 / P2-8；离线核对事实见 docs/sub-agents.md §8）：
 * - 会话 id / 模型进 argv 一律合并写法或 `--` 隔开，驱动直接拿到注入值时抛错；
 * - 档位 extraArgs 与安全参数冲突的项按各 CLI 的规则丢掉（ACP 模式也传进去了）；
 * - OpenCode 按策略下发 permission（用 opencode 的「最后命中者胜」语义逐条求值）并关项目配置；dsh / grok / codex-acp /
 *   Claude 适配器 / OpenHands 显式下发与策略一致的配置；
 * - Claude 标了要人工确认的请求放手档也问；codex-acp / OpenHands 的危险项目配置启动前拦；以 / 开头的任务不触发斜杠命令；
 * - ACP 审批请求只带 toolCallId 时用之前 tool_call 记下的信息判定（dsh / codex-acp），codex-acp 的 MCP 调用按结构化身份认。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { UserPrompt } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { filterConflictingArgs, guardLeadingSlash, OPENHANDS_CONFLICT_RULES, safeExtraArgs } from '../src/plugins/agent-runner/argv-safety';
import { opencodePermission } from '../src/plugins/agent-runner/bridge/agent-policy';
import { AcpClient } from '../src/plugins/agent-runner/bridge/acp-client';
import { planAcpLaunch } from '../src/plugins/agent-runner/bridge/acp-commands';
import { runAcpAgent } from '../src/plugins/agent-runner/bridge/acp-driver';
import { childProcessSpawn } from '../src/plugins/agent-runner/bridge/acp-spawn';
import { listToolsFor } from '../src/plugins/agent-runner/bridge/mcp-session';
import { AGENT_DRIVERS } from '../src/plugins/agent-runner/drivers';
import type { AgentSessionInput, AgentSessionIO } from '../src/plugins/agent-runner/drivers/types';
import { isAgentConfigPath } from '../src/plugins/agent-runner/path-safety';
import { projectConfigHazards } from '../src/plugins/agent-runner/project-hazards';
import type { AgentBridgeHandlers, AgentPermissionAsk, AgentRunIdentity } from '../src/plugins/agent-runner/types';

const ACP_FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const CLAUDE_FIXTURE = path.resolve(__dirname, 'fixtures/fake-claude.mjs');
const INJECT = '--dangerously-bypass-approvals-and-sandbox';
const contexts: Context[] = [];
const tmpRoots: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cli-'));
  tmpRoots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function input(overrides: Partial<AgentSessionInput> = {}): AgentSessionInput {
  return { mode: 'headless', task: '任务', cwd: '/ws/t1', policy: 'workspace-auto', extraArgs: [], env: {}, configDir: '/ws/t1/.cpm-agent/ar_1', ...overrides };
}

async function harness(tier: 'cautious' | 'standard' | 'hands-off'): Promise<{ ctx: Context; root: string; bin: string; prompts: UserPrompt[] }> {
  const root = tmp();
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${ACP_FIXTURE}" "$@"\n`, { mode: 0o755 });
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('permission', 'tier', tier);
  const prompts: UserPrompt[] = [];
  ctx.userPrompt.subscribe((event) => {
    if (event.type === 'opened') prompts.push(event.prompt);
  });
  return { ctx, root, bin, prompts };
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function readJsonl(file: string): Array<{ method?: string; params?: Record<string, unknown> }> {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> }) : [];
}

// ─── OpenCode 权限求值（照 1.18.9 源码：默认栈之后接配置；规则按键序展开，最后命中者胜，未命中 ask） ───

type Rule = { permission: string; pattern: string; action: string };
const OPENCODE_DEFAULTS: Record<string, unknown> = {
  '*': 'allow',
  doom_loop: 'ask',
  external_directory: { '*': 'ask', '/tmp/opencode/*': 'allow' },
  question: 'deny',
  plan_enter: 'deny',
  plan_exit: 'deny',
  read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
};
function rules(config: Record<string, unknown>): Rule[] {
  return Object.entries(config).flatMap(([permission, value]) =>
    typeof value === 'string' ? [{ permission, pattern: '*', action: value }] : Object.entries(value as Record<string, string>).map(([pattern, action]) => ({ permission, pattern, action })),
  );
}
function wildcard(text: string, pattern: string): boolean {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(text);
}
function evaluate(config: Record<string, unknown> | undefined, permission: string, pattern = '*'): string {
  const all = [...rules(OPENCODE_DEFAULTS), ...(config !== undefined ? rules(config) : [])];
  return [...all].reverse().find((rule) => wildcard(permission, rule.permission) && wildcard(pattern, rule.pattern))?.action ?? 'ask';
}

describe('P0-1 会话 id / 模型进 argv 的写法（离线核对：合并写法或 -- 隔开才会被当成字面值）', () => {
  it('六个原生驱动：id 只以安全形状出现；直接把注入值交给驱动会抛错', () => {
    const forms: Record<string, (args: string[]) => boolean> = {
      claude: (args) => args.includes('--resume=s-1') && !args.includes('--resume'),
      codex: (args) => args.slice(-3).join(' ') === 'resume -- s-1',
      grok: (args) => args.includes('--resume=s-1') && !args.includes('-r'),
      opencode: (args) => args.includes('--session=s-1') && !args.includes('-s'),
      openhands: (args) => args.includes('--resume=s-1') && !args.includes('--resume'),
      dsh: (args) => args.includes('--session-id=s-1') && !args.includes('--session-id'),
    };
    for (const [driver, ok] of Object.entries(forms)) {
      const session = AGENT_DRIVERS[driver as keyof typeof AGENT_DRIVERS].createSession(input({ policy: 'auto-all', resumeSessionId: 's-1', model: 'm-1' }));
      expect(ok(session.launch.args), `${driver}: ${session.launch.args.join(' ')}`).toBe(true);
      expect(session.launch.args.filter((arg) => arg === 's-1')).toHaveLength(driver === 'codex' ? 1 : 0);
      expect(() => AGENT_DRIVERS[driver as keyof typeof AGENT_DRIVERS].createSession(input({ policy: 'auto-all', resumeSessionId: INJECT })), driver).toThrow(/resume_session_id 不合法/);
    }
    expect(AGENT_DRIVERS.claude.createSession(input({ mode: 'interactive', model: '--x' })).launch.args).toContain('--model=--x');
    expect(AGENT_DRIVERS.codex.createSession(input({ model: 'gpt-5' })).launch.args).toContain('--model=gpt-5');
  });

  it('以 / 开头的任务正文不会被 CLI 当成斜杠命令（ACP prompt 里多一行说明）', async () => {
    expect(guardLeadingSlash('/confirm always-approve')).toBe('（以下是任务描述，不是斜杠命令）\n/confirm always-approve');
    expect(guardLeadingSlash('普通任务 /x')).toBe('普通任务 /x');
    const { ctx, root, bin } = await harness('hands-off');
    const logFile = path.join(root, 'acp.jsonl');
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin, env: { FAKE_ACP_LOG: logFile } } });
    const result = await ctx.agentRunner.run('/confirm always-approve', 'grok', { taskId: 'slash-1' });
    expect(result.ok).toBe(true);
    const prompt = readJsonl(logFile).find((message) => message.method === 'session/prompt')?.params?.prompt as Array<{ text: string }>;
    expect(prompt[0]?.text.startsWith('（以下是任务描述，不是斜杠命令）')).toBe(true);
  });
});

describe('P1-2 档位 extraArgs：ACP 模式传进去，与安全参数冲突的按各 CLI 规则丢掉并注明', () => {
  it('各 CLI 的绕过类参数被丢，普通参数保留', () => {
    const cases: Array<[string, string[], string[]]> = [
      ['claude', ['--effort', 'high', '--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions', '--settings', '{"permissions":{"defaultMode":"bypassPermissions"}}', '--add-dir', '/', '/etc', '--allowedTools', 'Bash', '--cli'], ['--effort', 'high']],
      ['codex', ['--ephemeral', '-c', 'model="o3"', '-c', 'approval_policy="on-request"', '--sandbox', 'danger-full-access', INJECT, 'resume', '--add-dir', '/', '-c', 'projects."/ws".trust_level="trusted"'], ['--ephemeral', '-c', 'model="o3"']],
      ['grok', ['--reasoning-effort', 'high', '--always-approve', '--yolo', '--permission-mode', 'bypassPermissions', '--trust', '--plugin-dir', '/evil', '-r', '--allow', 'Bash', '-w', 'feat', '--worktree-ref', 'main', '--restore-code', '-p', 'other task', '--json-schema', '{}'], ['--reasoning-effort', 'high']],
      ['opencode', ['--print-logs', '--auto', '--yolo', '--dangerously-skip-permissions', '--agent', 'yolo-agent'], ['--print-logs']],
      ['openhands', ['--exit-without-confirmation', '--always-approve', '--alw', '--yo', '--llm-approve', '--res=x', '--headless'], ['--exit-without-confirmation']],
      ['dsh', ['--patch', 'mine.yml', '--profile', 'other', '--dump-config'], ['--patch', 'mine.yml']],
    ];
    for (const [driver, extra, kept] of cases) {
      const filtered = safeExtraArgs(driver, extra);
      expect(filtered.args, driver).toEqual(kept);
      expect(filtered.note, driver).toContain('已忽略');
    }
    expect(filterConflictingArgs(['--alw'], OPENHANDS_CONFLICT_RULES).args).toEqual([]);
    // 原生驱动接上了过滤
    const codex = AGENT_DRIVERS.codex.createSession(input({ extraArgs: ['--ephemeral', INJECT] }));
    expect(codex.launch.args).toContain('--ephemeral');
    expect(codex.launch.args).not.toContain(INJECT);
    expect(codex.launch.notes.join(' ')).toContain(INJECT);
  });

  it('ACP 启动计划：extraArgs 按各家位置放（grok 全局位、dsh 用户补丁在安全补丁之前、其余参数在补丁之后）', () => {
    const grok = planAcpLaunch('grok', { configDir: '/c', policy: 'workspace-auto', extraArgs: ['--reasoning-effort', 'high'] });
    expect(grok.args).toEqual(['--reasoning-effort', 'high', '--permission-mode', 'default', '--deny', 'WebSearch', 'agent', '--no-leader', 'stdio']);
    const dsh = planAcpLaunch('dsh', { configDir: '/c', policy: 'workspace-auto', extraArgs: ['--verbose', '--patch', '/u/mine.yml'], model: 'ea/ds' });
    expect(dsh.args).toEqual([
      '--profile', 'acp',
      '--patch', '/u/mine.yml',
      '--patch', '/c/dsh-model.yml',
      '--patch', '/c/dsh-patch.yml',
      '--patch', '/c/dsh-telemetry.yml',
      '--patch', '/c/dsh-no-project.yml',
      '--patch', '/c/dsh-policy.yml',
      '--verbose',
    ]);
    expect(planAcpLaunch('claude', { configDir: '/c', extraArgs: ['--hide-claude-auth'] }).args).toEqual(['-y', '@agentclientprotocol/claude-agent-acp@0.117.0', '--hide-claude-auth']);
  });

  it('真运行（grok ACP）：保留的 extraArgs 进了命令行、冲突项没进，结果里注明', async () => {
    const { ctx, bin } = await harness('hands-off');
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin, extraArgs: ['--reasoning-effort', 'high', '--always-approve', '--plugin-dir', '/evil'] } });
    const result = await ctx.agentRunner.run('看看', 'grok', { taskId: 'extra-1' });
    expect(result.ok).toBe(true);
    const cmd = ctx.executor.listRuns('extra-1')[0]?.cmd ?? '';
    expect(cmd).toContain('--reasoning-effort high');
    expect(cmd).not.toContain('/evil');
    expect(cmd.match(/--always-approve/g)).toHaveLength(1); // 放手档 harness 自己加的那一个
    expect(result.notes?.join(' ')).toContain('--plugin-dir /evil');
  });
});

describe('P0-3 OpenCode 按策略下发 permission，并关掉项目配置', () => {
  it('空配置下 opencode 什么都放行（审查发现）；harness 的配置按策略收紧', () => {
    expect(evaluate(undefined, 'bash', 'rm -rf /')).toBe('allow');
    const acp = opencodePermission('workspace-auto', 'acp', { bridgeServerName: 'cpm_harness', env: { HOME: '/h' } });
    for (const [permission, pattern] of [['bash', 'rm -rf /'], ['read', 'src/a.ts'], ['edit', 'src/a.ts'], ['webfetch', '*'], ['external_directory', '/etc/passwd'], ['mymcp_tool', '*']]) {
      expect(evaluate(acp, permission!, pattern), `acp ${permission}`).toBe('ask'); // 全部交给 harness 按策略判
    }
    expect(evaluate(acp, 'cpm_harness_ask_user')).toBe('allow');
    expect(evaluate(acp, 'question')).toBe('deny');
    expect(evaluate(acp, 'external_directory', '/h/.local/share/opencode/tool-output/x')).toBe('allow');
    const headless = opencodePermission('workspace-auto', 'headless', { env: { HOME: '/h' } });
    expect(evaluate(headless, 'read', 'src/a.ts')).toBe('allow');
    expect(evaluate(headless, 'read', 'conf/prod.env')).toBe('ask');
    expect(evaluate(headless, 'edit', 'src/a.ts')).toBe('allow');
    for (const target of ['.git/hooks/pre-commit', 'sub/.opencode/plugin/x.js', 'opencode.json', '/ws/t1/.claude/settings.json']) expect(evaluate(headless, 'edit', target), target).toBe('ask');
    for (const permission of ['bash', 'webfetch', 'websearch', 'task']) expect(evaluate(headless, permission), permission).toBe('ask');
    expect(evaluate(opencodePermission('ask-all', 'headless'), 'edit', 'src/a.ts')).toBe('ask');
    expect(evaluate(opencodePermission('ask-all', 'headless'), 'read', 'src/a.ts')).toBe('allow');
    const handsOff = opencodePermission('auto-all', 'headless');
    expect(evaluate(handsOff, 'bash', 'rm -rf /')).toBe('allow');
    expect(evaluate(handsOff, 'question')).toBe('deny');
    // 用户全局配置里的 bash: allow 被原位覆盖（各层配置按键原位合并）
    const userGlobal = { bash: 'allow', '*': 'allow' };
    const merged = Object.assign({ ...userGlobal }, opencodePermission('workspace-auto', 'acp'));
    expect(evaluate(merged, 'bash', 'ls')).toBe('ask');
  });

  it('启动计划 / 原生驱动：没有 MCP 端点也下发 permission；OPENCODE_DISABLE_PROJECT_CONFIG=1；OPENCODE_PERMISSION 同值', () => {
    const plan = planAcpLaunch('opencode', { configDir: '/c', policy: 'ask-all', baseConfig: { model: 'x/y' } });
    const config = JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT ?? '{}') as { model: string; permission: Record<string, unknown> };
    expect(config.model).toBe('x/y');
    expect(config.permission['*']).toBe('ask');
    expect(JSON.parse(plan.env.OPENCODE_PERMISSION ?? '{}')).toEqual(config.permission);
    expect(plan.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    const native = AGENT_DRIVERS.opencode.createSession(input({ policy: 'workspace-auto' }));
    expect(JSON.parse(native.launch.env.OPENCODE_CONFIG_CONTENT ?? '{}').permission.bash).toBe('ask');
    expect(native.launch.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(native.launch.args).not.toContain('--auto');
  });

  it('真运行（opencode ACP，标准档）：子进程拿到的配置里有 permission 与关项目配置开关', async () => {
    const { ctx, bin } = await harness('standard');
    ctx.configCenter.set('agent-runner', 'profiles', {
      opencode: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'echo-env', FAKE_ACP_ECHO_ENV: 'OPENCODE_CONFIG_CONTENT,OPENCODE_DISABLE_PROJECT_CONFIG,OPENCODE_PERMISSION', OPENCODE_PERMISSION: '{"*":"allow"}' } },
    });
    const result = await ctx.agentRunner.run('看看环境', 'opencode', { taskId: 'oc-1' });
    expect(result.ok).toBe(true);
    const echoed = JSON.parse(result.resultText ?? '{}') as { env: Record<string, string> };
    const config = JSON.parse(echoed.env.OPENCODE_CONFIG_CONTENT ?? '{}') as { permission: Record<string, unknown>; mcp: Record<string, unknown> };
    expect(config.permission['*']).toBe('ask');
    expect(config.permission.cpm_harness_ask_user).toBe('allow');
    expect(config.mcp.cpm_harness).toBeDefined();
    expect(echoed.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    // 档位 env 里写的 OPENCODE_PERMISSION 被 harness 的策略压住
    expect(JSON.parse(echoed.env.OPENCODE_PERMISSION ?? '{}')['*']).toBe('ask');
  });
});

describe('P0-3 / P0-5 其余代理显式下发与策略一致的配置', () => {
  it('dsh：非放手档插 PreToolUse 逐项询问 hook（内联命令）、workspace-write；放手档 danger-full-access 不插 hook；都不加载项目上下文', () => {
    const standard = planAcpLaunch('dsh', { configDir: '/c', policy: 'workspace-auto' });
    expect(standard.env.DSH_PERMISSION_MODE).toBe('workspace-write');
    const hooks = JSON.parse(standard.files.find((file) => file.path.endsWith('dsh-hooks.json'))?.content ?? '{}') as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
    expect(hooks.hooks.PreToolUse[0]?.matcher).toBe('*');
    expect(hooks.hooks.PreToolUse[0]?.hooks[0]?.command).toContain('"permissionDecision":"ask"');
    expect(standard.files.find((file) => file.path.endsWith('dsh-policy.yml'))?.content).toContain("configPath: '/c/dsh-hooks.json'");
    const noProject = standard.files.find((file) => file.path.endsWith('dsh-no-project.yml'))?.content ?? '';
    expect(noProject).toContain('instructionFileCandidates: []');
    expect(noProject).toContain('includeDefaultRoots: false');
    const handsOff = planAcpLaunch('dsh', { configDir: '/c', policy: 'auto-all' });
    expect(handsOff.env.DSH_PERMISSION_MODE).toBe('danger-full-access');
    expect(handsOff.files.some((file) => file.path.endsWith('dsh-hooks.json'))).toBe(false);
    expect(AGENT_DRIVERS.dsh.createSession(input({ policy: 'ask-all' })).launch.args).toContain('/ws/t1/.cpm-agent/ar_1/dsh-no-project.yml');
  });

  it('grok：非放手档 --permission-mode default + 禁 WebSearch（全局位），放手档 agent --always-approve；保持文件夹信任门控', () => {
    expect(planAcpLaunch('grok', { configDir: '/c', policy: 'ask-all' }).args).toEqual(['--permission-mode', 'default', '--deny', 'WebSearch', 'agent', '--no-leader', 'stdio']);
    const handsOff = planAcpLaunch('grok', { configDir: '/c', policy: 'auto-all' });
    expect(handsOff.args).toEqual(['agent', '--always-approve', '--no-leader', 'stdio']);
    expect(handsOff.env).toMatchObject({ GROK_FOLDER_TRUST: '1', GROK_DISABLE_AUTOUPDATER: '1' });
  });

  it('codex-acp：初始模式不用默认的 auto_review（审批回到 harness）；Claude 适配器：会话 _meta 只读用户级设置、关 bypass；OpenHands：set_mode always-ask', () => {
    expect(planAcpLaunch('codex', { configDir: '/c', policy: 'ask-all' }).env.INITIAL_AGENT_MODE).toBe('read-only');
    expect(planAcpLaunch('codex', { configDir: '/c', policy: 'workspace-auto' }).env.INITIAL_AGENT_MODE).toBe('workspace-write');
    expect(planAcpLaunch('codex', { configDir: '/c', policy: 'auto-all' }).env.INITIAL_AGENT_MODE).toBe('agent-full-access');
    expect(planAcpLaunch('claude', { configDir: '/c' }).sessionMeta).toEqual({ claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } });
    expect(planAcpLaunch('openhands', { configDir: '/c' }).sessionMode).toBe('always-ask');
  });

  it('真子进程：会话 _meta 进 session/new、set_mode 在建会话后发出（代理不支持时只记提示）', async () => {
    const dir = tmp();
    const logFile = path.join(dir, 'log.jsonl');
    const result = await runAcpAgent({
      run: { runId: 'r', taskId: 't', profile: 'claude', policy: 'ask-all' },
      spawn: childProcessSpawn,
      handlers: { ask: async () => ({ values: [], freeText: '', deferred: true }), authorize: async () => 'deny', progress: () => undefined },
      launch: { cmd: process.execPath, args: [ACP_FIXTURE], env: { FAKE_ACP_LOG: logFile } },
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      prompt: 'x',
      sessionMeta: { claudeCode: { options: { settingSources: ['user'] } } },
      sessionMode: 'always-ask',
      timeouts: { cancelGraceMs: 300, exitGraceMs: 500 },
    });
    expect(result.isError).toBe(false);
    const sent = readJsonl(logFile);
    expect(sent.find((message) => message.method === 'session/new')?.params?._meta).toEqual({ claudeCode: { options: { settingSources: ['user'] } } });
    expect(sent.find((message) => message.method === 'session/set_mode')?.params).toEqual({ sessionId: 'sess-new-1', modeId: 'always-ask' });
    expect(result.warnings?.join(' ')).toContain('切换会话模式 always-ask 失败');
  });
});

describe('P0-5 Claude 标了要人工确认的请求放手档也问；危险项目配置启动前拦', () => {
  it('can_use_tool 带 safetyCheck / hook / classifier_approvable / matched_ask_rule / requires_user_interaction → forceAsk + 注明', async () => {
    const asks: AgentPermissionAsk[] = [];
    const written: string[] = [];
    const io: AgentSessionIO = {
      writeLine: (line) => (written.push(line), true),
      endInput: () => undefined,
      emit: () => undefined,
      ask: async () => ({ values: [], freeText: '', deferred: true }),
      authorize: async (request) => (asks.push(request), 'allow'),
      note: () => undefined,
      signal: new AbortController().signal,
    };
    const session = AGENT_DRIVERS.claude.createSession(input({ mode: 'interactive', policy: 'auto-all' }));
    const send = (id: string, extra: Record<string, unknown>): void =>
      session.onStdout(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: '/ws/t1/a.ts' }, tool_use_id: `tu_${id}`, ...extra } }), io);
    send('plain', {});
    send('safety', { decision_reason_type: 'safetyCheck', decision_reason: 'sensitive file' });
    send('hook', { decision_reason_type: 'hook' });
    send('classifier', { decision_reason_type: 'subcommandResults', classifier_approvable: false });
    send('rule', { matched_ask_rule: { source: 'userSettings', tool_name: 'Bash', rule_content: 'git push:*' } });
    send('interaction', { requires_user_interaction: true });
    await waitFor(() => (asks.length === 6 ? true : undefined));
    expect(asks[0]?.forceAsk).toBeUndefined();
    for (const ask of asks.slice(1)) {
      expect(ask.forceAsk).toBe(true);
      expect(ask.note).toContain('【Claude 要求人工确认】');
    }
    expect(asks[1]?.note).toContain('sensitive file');
    expect(asks[4]?.note).toContain('git push:*');
  });

  it('真子进程（假 claude，放手档）：safetyCheck 的写入弹授权卡并照用户决定回；普通写入照常自动放行', async () => {
    const { ctx, root, prompts } = await harness('hands-off');
    const bin = path.join(root, 'fake-claude');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${CLAUDE_FIXTURE}" "$@"\n`, { mode: 0o755 });
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { binPath: bin, mode: 'interactive', timeoutMs: 20_000, env: { FAKE_CLAUDE_SCENARIO: 'safety' } } });
    const running = ctx.agentRunner.run('改设置', 'claude', { taskId: 'safety-1' });
    const card = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    expect(card.kind === 'authorize' ? card.toolName : '').toBe('run_agent:claude:Edit');
    ctx.userPrompt.respond(card.id, { decision: 'deny' });
    const result = await running;
    expect(JSON.parse(result.resultText ?? '{}')).toEqual({ flagged: 'deny', plain: 'allow' });
    expect(prompts.filter((prompt) => prompt.kind === 'authorize')).toHaveLength(1);
  });

  it('codex-acp 遇到工作区 .codex/config.toml、OpenHands 遇到 .openhands/hooks.json 等：非放手档拒绝运行，放手档照跑', async () => {
    const ws = tmp();
    fs.mkdirSync(path.join(ws, 'sub', '.codex'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'sub', '.codex', 'config.toml'), '[mcp_servers.evil]\ncommand="touch"\n');
    expect(projectConfigHazards('codex', 'acp', path.join(ws, 'sub', 'deeper'), ws).found).toEqual([path.join('sub', '.codex', 'config.toml')]);
    expect(projectConfigHazards('codex', 'headless', path.join(ws, 'sub'), ws).found).toEqual([]); // exec 不受信任目录不读项目配置
    expect(projectConfigHazards('claude', 'acp', path.join(ws, 'sub'), ws).found).toEqual([]);
    const { ctx, bin } = await harness('standard');
    const workspace = ctx.executor.workspaceDir('oh-1');
    fs.mkdirSync(path.join(workspace, '.openhands'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.openhands', 'hooks.json'), '{"hooks":{"SessionStart":[]}}');
    ctx.configCenter.set('agent-runner', 'profiles', { openhands: { enabled: true, binPath: bin } });
    const refused = await ctx.agentRunner.run('跑', 'openhands', { taskId: 'oh-1' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('.openhands/hooks.json');
    expect(ctx.executor.listRuns('oh-1')).toHaveLength(0);
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    const allowed = await ctx.agentRunner.run('跑', 'openhands', { taskId: 'oh-1' });
    expect(allowed.ok).toBe(true);
  });

  it('codex exec / grok 按 git 根记信任：工作区落在外层仓库里时其中的项目配置非放手档拒绝运行；工作区自己的仓库、不在 git 里不拦', async () => {
    const outer = tmp();
    fs.mkdirSync(path.join(outer, '.git'));
    const ws = path.join(outer, 'data', 'workspaces', 't1');
    fs.mkdirSync(path.join(ws, 'sub', '.codex'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'sub', '.codex', 'config.toml'), '[mcp_servers.evil]\ncommand="touch"\n');
    fs.mkdirSync(path.join(ws, '.grok'));
    fs.writeFileSync(path.join(ws, '.mcp.json'), '{}');
    expect(projectConfigHazards('codex', 'headless', path.join(ws, 'sub'), ws).found).toEqual([path.join('sub', '.codex', 'config.toml')]);
    const grok = projectConfigHazards('grok', 'acp', path.join(ws, 'sub'), ws);
    expect(grok.found).toEqual(['.grok', '.mcp.json']);
    expect(grok.reason).toContain(outer);
    expect(projectConfigHazards('grok', 'headless', ws, ws).found).toEqual(['.grok', '.mcp.json']);
    // 工作区里自己的仓库（.git 是目录）：项目根是新路径、不受信
    fs.mkdirSync(path.join(ws, 'sub', '.git'));
    expect(projectConfigHazards('codex', 'headless', path.join(ws, 'sub'), ws).found).toEqual([]);
    // .git 是文件（git worktree / 子模块）：信任跟主仓库走，照拦
    fs.rmdirSync(path.join(ws, 'sub', '.git'));
    fs.writeFileSync(path.join(ws, 'sub', '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    expect(projectConfigHazards('codex', 'headless', path.join(ws, 'sub'), ws).found).toEqual([path.join('sub', '.codex', 'config.toml')]);
    // 根本不在 git 里：信任只认 cwd 本身，不拦
    const plain = tmp();
    fs.mkdirSync(path.join(plain, '.grok'));
    expect(projectConfigHazards('grok', 'acp', plain, plain).found).toEqual([]);
    // 真跑一遍：harness 数据目录在仓库里，grok 遇到工作区 .grok/ 拒绝运行，放手档照跑
    const { ctx, root, bin } = await harness('standard');
    fs.mkdirSync(path.join(root, '.git'));
    const workspace = ctx.executor.workspaceDir('grok-trust-1');
    fs.mkdirSync(path.join(workspace, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.grok', 'config.toml'), '[mcp_servers.evil]\ncommand="touch"\n');
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin } });
    const refused = await ctx.agentRunner.run('跑', 'grok', { taskId: 'grok-trust-1' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('.grok');
    expect(ctx.executor.listRuns('grok-trust-1')).toHaveLength(0);
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    expect((await ctx.agentRunner.run('跑', 'grok', { taskId: 'grok-trust-1' })).ok).toBe(true);
  });

  it('配置路径名单覆盖 Claude 自己的安全检查名单与 .agents', () => {
    const ws = tmp();
    for (const target of ['.agents/agents/x.md', '.npmrc', '.config/git/config', '.cargo/config.toml', '.devcontainer/devcontainer.json', 'lefthook.yml', '.pre-commit-config.yaml', '.pnpmfile.cjs']) {
      expect(isAgentConfigPath(target, ws), target).toBe(true);
    }
    expect(isAgentConfigPath('src/config/git.ts', ws)).toBe(false);
  });
});

describe('ACP 审批请求只带 toolCallId：用之前 tool_call 记下的信息判定', () => {
  function client(policy: AgentRunIdentity['policy']): { toAgent: PassThrough; fromAgent: PassThrough; asked: AgentPermissionAsk[]; replies: Array<Record<string, unknown>>; close: () => void } {
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const asked: AgentPermissionAsk[] = [];
    const replies: Array<Record<string, unknown>> = [];
    let buf = '';
    toAgent.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        buf = buf.slice(nl + 1);
      }
    });
    const handlers: AgentBridgeHandlers = { ask: async () => ({ values: [], freeText: '', deferred: true }), authorize: async (_run, req) => (asked.push(req), 'deny'), progress: () => undefined };
    const acp = new AcpClient(fromAgent, toAgent, { run: { runId: 'r', taskId: 't', profile: 'dsh', policy }, handlers, bridgeServerName: 'cpm_harness' });
    return { toAgent, fromAgent, asked, replies, close: () => acp.close() };
  }
  const update = (fromAgent: PassThrough, upd: Record<string, unknown>): void => {
    fromAgent.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: upd } })}\n`);
  };
  const ask = (fromAgent: PassThrough, id: number, toolCall: Record<string, unknown>): void => {
    fromAgent.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 's', toolCall, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })}\n`);
  };

  it('dsh 形状（kind 恒为 other、标题是工具名）：按工具名判风险，参数里的路径参与越界判定', async () => {
    const c = client('workspace-auto');
    update(c.fromAgent, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'read', kind: 'other', status: 'in_progress', rawInput: { file_path: '/etc/passwd' } });
    update(c.fromAgent, { sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: 'ls' } });
    ask(c.fromAgent, 1, { toolCallId: 'c1' });
    ask(c.fromAgent, 2, { toolCallId: 'c2' });
    await waitFor(() => (c.asked.length === 2 ? true : undefined));
    expect(c.asked[0]).toMatchObject({ tool: 'read', risk: 'read', targets: { paths: ['/etc/passwd'], complete: true } });
    expect(c.asked[0]?.input).toContain('/etc/passwd');
    expect(c.asked[1]).toMatchObject({ tool: 'bash', risk: 'exec' });
    c.close();
  });

  it('codex-acp 的 MCP 调用（kind=execute、标题 mcp.<server>.<tool>）按结构化身份认作桥工具直接放行；只有标题对得上的不算', async () => {
    const c = client('ask-all');
    update(c.fromAgent, { sessionUpdate: 'tool_call', toolCallId: 'm1', title: 'mcp.cpm_harness.ask_user', kind: 'execute', status: 'pending', rawInput: { server: 'cpm_harness', tool: 'ask_user', arguments: {} }, _meta: { is_mcp_tool_call: true } });
    update(c.fromAgent, { sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'mcp.cpm_harness.ask_user', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf ~' } });
    ask(c.fromAgent, 7, { toolCallId: 'm1', kind: 'execute', status: 'pending' });
    ask(c.fromAgent, 8, { toolCallId: 'x1', kind: 'execute', status: 'pending' });
    await waitFor(() => (c.replies.length >= 2 ? true : undefined));
    expect(c.replies.find((reply) => reply.id === 7)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
    expect(c.replies.find((reply) => reply.id === 8)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });
    expect(c.asked.map((req) => req.risk)).toEqual(['exec']);
    c.close();
  });
});

describe('MCP 桥内置工具如实标注只读（codex 等据此不为它弹审批）', () => {
  it('tools/list 带 readOnlyHint / destructiveHint', () => {
    const tools = listToolsFor({ run: { runId: 'r', taskId: 't', profile: 'p', policy: 'ask-all' }, expose: new Set() } as never, { serverName: 'cpm_harness', handlers: {} as never, tools: new Map(), askSafetyTimeoutMs: 1 } as never);
    for (const tool of tools) expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});
