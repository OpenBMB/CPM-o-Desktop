/**
 * Coding 前台端到端（真 brain + 真 agent-runner + 假 ACP agent：test/fixtures/fake-acp-agent.mjs 的 coding 场景）：
 * 委派不进 ReAct、在登记的工作区里跑、只把口播摘要回填前台、日志不写进用户目录、同工作区续接 agent 会话、「新开」另起会话。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as brainPlugin from '../src/plugins/brain';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { ACP_ADAPTERS } from '../src/plugins/agent-runner/adapters';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import type { DelegateTask, LlmClient } from '../src/plugins/brain';

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function setup(env: Record<string, string> = {}, extraProfiles: string[] = []): Promise<{ ctx: Context; root: string; repo: string; logFile: string; llmCalls: () => number }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-coding-'));
  tmpRoots.push(root);
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const repo = path.join(root, 'demo-repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  const logFile = path.join(root, 'acp-log.jsonl');
  let calls = 0;
  const llm: LlmClient = {
    chat: async () => {
      calls += 1;
      throw new Error('ReAct must not run in coding front-door mode');
    },
  };
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'data', 'workspaces') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(agentRunnerPlugin);
  ctx.plugin(codingAgentPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('permission', 'tier', 'hands-off');
  ctx.configCenter.set('agent-runner', 'defaultProfile', 'grok');
  ctx.configCenter.set('agent-runner', 'profiles', {
    claude: { enabled: false },
    grok: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding', FAKE_ACP_LOG: logFile, FAKE_ACP_RESUME: '1', FAKE_ACP_RESUMABLE: 'sess-new-1', ...env } },
    ...Object.fromEntries(extraProfiles.map((name) => [name, { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding', FAKE_ACP_LOG: logFile, ...env } }])),
  });
  return { ctx, root, repo, logFile, llmCalls: () => calls };
}

/** coding 前台发起的语音会话的委派（交互桥给 runtimeContext 带上 surface='coding'）。 */
function fromCodingUi(ctx: Context, request: string, sessionId: string, toolCallId: string, agent?: string): DelegateTask {
  const runtime = { sessionId, timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: new Date().toISOString(), currentTimeIso: new Date().toISOString(), enabledTools: [], surface: 'coding' as const };
  return ctx.brain.delegate(request, 'default', sessionId, toolCallId, undefined, undefined, runtime, undefined, agent !== undefined ? { agent } : undefined);
}

function sent(logFile: string): Array<{ method?: string; params?: Record<string, unknown> }> {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
}

describe('coding 前台：后台任务交给 coding agent', () => {
  it('委派落到点名的工作区，回填只有口播摘要，日志不进用户目录，ReAct 不跑', async () => {
    const { ctx, repo, logFile, llmCalls } = await setup();
    const created = ctx.codingAgent.createWorkspace({ path: repo, aliases: ['演示仓库'] });
    expect(created.ok).toBe(true);
    const task = fromCodingUi(ctx, '在演示仓库里给 README 加一节安装说明', 'voice-1', 'call-1');
    const done = await waitFor(() => {
      const current = ctx.brain.observe(task.id);
      return current !== undefined && ['done', 'failed'].includes(current.status) ? current : undefined;
    });
    expect(done.status).toBe('done');
    expect(done.result).toBe('README 加好了安装说明，不需要你再做什么。');
    expect(llmCalls()).toBe(0);

    const sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.workspaceId).toBe(created.ok ? created.workspace.id : '');
    expect(session.cwd).toBe(fs.realpathSync(repo));
    expect(session.isolation).toBe('direct');
    expect(session.profile).toBe('grok');
    expect(session.providerSessionId).toBe('sess-new-1');
    expect(session.status).toBe('idle');
    const detail = ctx.codingAgent.getSession(session.id)!;
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]!.status).toBe('done');
    expect(detail.turns[0]!.summary).toBe('README 加好了安装说明，不需要你再做什么。');
    expect(detail.turns[0]!.result).toContain('安装');
    expect(detail.turns[0]!.result).not.toContain('【口播摘要】');
    expect(detail.takeover?.command).toContain('grok --resume sess-new-1');

    const sessionNew = sent(logFile).find((message) => message.method === 'session/new');
    expect(sessionNew?.params?.cwd).toBe(fs.realpathSync(repo));
    const prompt = sent(logFile).find((message) => message.method === 'session/prompt');
    expect(JSON.stringify(prompt?.params)).toContain('【口播摘要】');
    // 运行日志与一次性配置不写进用户仓库
    expect(fs.existsSync(path.join(repo, '.cpm-agent'))).toBe(false);
  });

  it('同工作区的追问续接上一个 agent 会话；说「新开一个」另起会话', async () => {
    const { ctx, repo, logFile } = await setup();
    ctx.codingAgent.createWorkspace({ path: repo });
    const settle = async (id: string): Promise<void> => {
      await waitFor(() => (['done', 'failed'].includes(ctx.brain.observe(id)?.status ?? '') ? true : undefined));
    };
    const first = fromCodingUi(ctx, '给 README 加安装说明', 'voice-1', 'call-1');
    await settle(first.id);
    const second = fromCodingUi(ctx, '再补一句卸载方法', 'voice-1', 'call-2');
    await settle(second.id);
    expect(ctx.brain.observe(second.id)?.status).toBe('done');
    let sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.turnCount).toBe(2);
    expect(sent(logFile).some((message) => message.method === 'session/resume' && message.params?.sessionId === 'sess-new-1')).toBe(true);

    const third = fromCodingUi(ctx, '新开一个会话，帮我看看测试', 'voice-1', 'call-3');
    await settle(third.id);
    sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(2);
  });

  it('没有启用任何 coding agent：任务失败，回填一句能听懂的说明', async () => {
    const { ctx, repo } = await setup();
    ctx.codingAgent.createWorkspace({ path: repo });
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { enabled: false }, grok: { enabled: false } });
    const task = fromCodingUi(ctx, '改一下 README', 'voice-1', 'call-1');
    const failed = await waitFor(() => (ctx.brain.observe(task.id)?.status === 'failed' ? ctx.brain.observe(task.id) : undefined));
    expect(failed?.error).toContain('没有启用的 coding agent');
  });

  it('点名了没启用的 agent：明说没启用，不悄悄落到正开着的会话或默认 agent 上', async () => {
    const { ctx, repo } = await setup();
    ctx.codingAgent.createWorkspace({ path: repo });
    const first = fromCodingUi(ctx, '给 README 加安装说明', 'voice-1', 'call-1');
    await waitFor(() => (ctx.brain.observe(first.id)?.status === 'done' ? true : undefined));
    ctx.codingAgent.setFocus(ctx.codingAgent.listSessions()[0]!.id);
    const task = fromCodingUi(ctx, '分析一下推理提速能有多少', 'voice-1', 'call-2');
    ctx.brain.setUtterance(task.id, '让 Claude Code 来分析一下推理提速能有多少');
    const failed = await waitFor(() => (ctx.brain.observe(task.id)?.status === 'failed' ? ctx.brain.observe(task.id) : undefined));
    expect(failed?.error).toContain('没启用');
    const sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.turnCount).toBe(1);
  });

  it('delegate_task 的 agent 参数（实验开关）：优先于按话认名字与开着的会话；不认得的名字忽略；点了没启用的照样明说', async () => {
    const { ctx, repo } = await setup({}, ['opencode']);
    ctx.codingAgent.createWorkspace({ path: repo });
    // 默认开；关掉就不给可选值（工具面回到训练原样）
    ctx.configCenter.set('coding-agent', 'delegateAgentParam', false);
    expect(ctx.codingAgent.delegateAgentChoices()).toBeUndefined();
    ctx.configCenter.set('coding-agent', 'delegateAgentParam', true);
    expect(ctx.codingAgent.delegateAgentChoices()?.map((choice) => choice.name)).toEqual(expect.arrayContaining(['claude', 'grok', 'opencode']));
    const first = fromCodingUi(ctx, '给 README 加安装说明', 'voice-1', 'call-1');
    await waitFor(() => (ctx.brain.observe(first.id)?.status === 'done' ? true : undefined));
    ctx.codingAgent.setFocus(ctx.codingAgent.listSessions()[0]!.id);
    const sessionId = ctx.codingAgent.listSessions()[0]!.id;
    // 话里点的是 grok、开着的也是 grok 会话，参数说 opencode：听参数的（同一会话里换成 opencode）
    const byParam = fromCodingUi(ctx, '让 grok 跑一下测试', 'voice-1', 'call-2', 'opencode');
    await waitFor(() => (ctx.brain.observe(byParam.id)?.status === 'done' ? true : undefined));
    // 不认得的名字：忽略，照旧按话认（这里没点名 → 开着的会话接着用它当前的 agent）
    const unknown = fromCodingUi(ctx, '再看看日志', 'voice-1', 'call-3', 'gpt-coder');
    await waitFor(() => (ctx.brain.observe(unknown.id)?.status === 'done' ? true : undefined));
    expect(ctx.codingAgent.listSessions()).toHaveLength(1);
    expect(ctx.codingAgent.getSession(sessionId)!.turns.map((turn) => turn.profile)).toEqual(['grok', 'opencode', 'opencode']);
    // 参数点了没启用的 claude：明说，不换人
    const disabled = fromCodingUi(ctx, '分析一下推理提速', 'voice-1', 'call-4', 'claude');
    const failed = await waitFor(() => (ctx.brain.observe(disabled.id)?.status === 'failed' ? ctx.brain.observe(disabled.id) : undefined));
    expect(failed?.error).toContain('没启用');
  });

  it('没有登记工作区：跑在临时目录（沙盒），不碰任何用户目录', async () => {
    const { ctx, root, logFile } = await setup();
    const task = fromCodingUi(ctx, '今天天气怎么样', 'voice-9', 'call-1');
    await waitFor(() => (ctx.brain.observe(task.id)?.status === 'done' ? true : undefined));
    const session = ctx.codingAgent.listSessions()[0]!;
    expect(session.isolation).toBe('scratch');
    expect(session.cwd.startsWith(path.join(root, 'data', 'workspaces'))).toBe(true);
    const sessionNew = sent(logFile).find((message) => message.method === 'session/new');
    expect(sessionNew?.params?.cwd).toBe(session.cwd);
  });

  it('MiniCPM-o 5.5 转述丢了点名：用用户原话补认 agent，并把原话附给 agent', async () => {
    const { ctx, repo, logFile } = await setup({}, ['opencode']);
    ctx.codingAgent.createWorkspace({ path: repo });
    const task = fromCodingUi(ctx, '跑一下测试', 'voice-1', 'call-1');
    ctx.brain.setUtterance(task.id, '让 opencode 跑一下测试');
    await waitFor(() => (ctx.brain.observe(task.id)?.status === 'done' ? true : undefined));
    expect(ctx.codingAgent.listSessions()[0]!.profile).toBe('opencode');
    const prompt = sent(logFile).find((message) => message.method === 'session/prompt');
    expect(JSON.stringify(prompt?.params)).toContain('【用户原话（语音转写，可能有误听）】让 opencode 跑一下测试');
  });

  it('message 自己点了名时以它为准；原话晚到时等它再定 agent', async () => {
    const { ctx, repo } = await setup({}, ['opencode']);
    ctx.codingAgent.createWorkspace({ path: repo });
    const named = fromCodingUi(ctx, '让 grok 跑一下测试', 'voice-1', 'call-1');
    ctx.brain.setUtterance(named.id, '让 opencode 跑一下测试');
    await waitFor(() => (ctx.brain.observe(named.id)?.status === 'done' ? true : undefined));
    expect(ctx.codingAgent.listSessions()[0]!.profile).toBe('grok');

    const late = fromCodingUi(ctx, '新开一个会话，看看日志', 'voice-1', 'call-2');
    ctx.brain.expectUtterance(late.id);
    setTimeout(() => ctx.brain.setUtterance(late.id, '新开一个，让 opencode 看看日志'), 200);
    await waitFor(() => (ctx.brain.observe(late.id)?.status === 'done' ? true : undefined));
    const latest = ctx.codingAgent.listSessions().find((session) => session.title.includes('日志'));
    expect(latest?.profile).toBe('opencode');
  });

  it('原管理界面的会话（没带 surface）不归 coding agent：照旧走任务模型 ReAct，不建 agent 会话', async () => {
    const { ctx, repo, llmCalls } = await setup();
    ctx.codingAgent.createWorkspace({ path: repo });
    const plain = ctx.brain.delegate('在演示仓库里给 README 加一节安装说明', 'default', 'voice-classic', 'call-1');
    await waitFor(() => (llmCalls() > 0 ? true : undefined));
    expect(ctx.codingAgent.listSessions()).toEqual([]);
    ctx.brain.cancel(plain.id);
  });

  it('界面直接新开 agent 会话（mode 绑定）不看 surface，照样交给 coding agent', async () => {
    const { ctx, repo, llmCalls } = await setup();
    const created = ctx.codingAgent.createWorkspace({ path: repo });
    expect(created.ok).toBe(true);
    const started = ctx.codingAgent.newSession({ message: '给 README 加一节安装说明' });
    expect(started.ok).toBe(true);
    await waitFor(() => (ctx.codingAgent.listSessions()[0]?.status === 'idle' ? true : undefined));
    expect(llmCalls()).toBe(0);
  });
});

describe('口播总结的语言跟着 coding 前台的界面语言', () => {
  const prompts = (logFile: string): string[] => sent(logFile).filter((message) => message.method === 'session/prompt').map((message) => JSON.stringify(message.params));

  it('界面直接发（language=en）→ 英文运行说明；不带 → 中文', async () => {
    const { ctx, repo, logFile } = await setup();
    expect(ctx.codingAgent.createWorkspace({ path: repo }).ok).toBe(true);
    const started = ctx.codingAgent.newSession({ message: 'add an install section to the README', language: 'en' });
    expect(started.ok).toBe(true);
    await waitFor(() => (ctx.codingAgent.listSessions()[0]?.status === 'idle' ? true : undefined));
    expect(prompts(logFile)[0]).toContain('one spoken English sentence');
    expect(prompts(logFile)[0]).not.toContain('中文口语总结');
    const sessionId = ctx.codingAgent.listSessions()[0]!.id;
    expect(ctx.codingAgent.sendToSession(sessionId, '再检查一遍').ok).toBe(true);
    await waitFor(() => (prompts(logFile).length >= 2 && ctx.codingAgent.listSessions()[0]?.status === 'idle' ? true : undefined));
    expect(prompts(logFile)[1]).toContain('中文口语总结');
  });

  it('语音委派看会话 locale：en-US → 英文', async () => {
    const { ctx, repo, logFile } = await setup();
    expect(ctx.codingAgent.createWorkspace({ path: repo }).ok).toBe(true);
    const runtime = { sessionId: 'voice-en', timezone: 'UTC', locale: 'en-US', utcOffsetMinutes: 0, sessionStartedAt: new Date().toISOString(), currentTimeIso: new Date().toISOString(), enabledTools: [], surface: 'coding' as const };
    ctx.brain.delegate('add an install section to the README', 'default', 'voice-en', 'call-en', undefined, undefined, runtime);
    await waitFor(() => (prompts(logFile).length > 0 ? true : undefined));
    expect(prompts(logFile)[0]).toContain('one spoken English sentence');
  });
});

describe('界面先开空会话', () => {
  it('不带 message：只落一行 idle 会话（标题「新会话」、不跑 agent）；第一句话进来才跑，标题改成那句话', async () => {
    const { ctx, repo, llmCalls } = await setup();
    const created = ctx.codingAgent.createWorkspace({ path: repo });
    expect(created.ok).toBe(true);
    const workspaceId = created.ok ? created.workspace.id : '';
    const opened = ctx.codingAgent.newSession({ workspaceId });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.taskId).toBeUndefined();
    const sessionId = opened.sessionId!;
    const empty = ctx.codingAgent.listSessions().find((item) => item.id === sessionId)!;
    expect(empty).toMatchObject({ status: 'idle', title: '新会话', turnCount: 0, workspaceId, profile: 'grok', cwd: fs.realpathSync(repo) });

    const sent = ctx.codingAgent.sendToSession(sessionId, '给 README 加一节安装说明');
    expect(sent.ok).toBe(true);
    await waitFor(() => (ctx.codingAgent.listSessions().find((item) => item.id === sessionId)?.status === 'idle' && ctx.codingAgent.listSessions()[0]!.turnCount === 1 ? true : undefined));
    const after = ctx.codingAgent.listSessions().find((item) => item.id === sessionId)!;
    expect(after.title).toContain('README');
    expect(after.lastSummary).toBe('README 加好了安装说明，不需要你再做什么。');
    expect(llmCalls()).toBe(0);
  });

  it('不选工作区 = 临时目录；点了没启用的 agent 报错', async () => {
    const { ctx } = await setup();
    const opened = ctx.codingAgent.newSession({});
    expect(opened.ok).toBe(true);
    const session = ctx.codingAgent.listSessions()[0]!;
    expect(session.isolation).toBe('scratch');
    expect(session.workspaceId).toBeUndefined();
    expect(ctx.codingAgent.newSession({ profile: 'codex' }).ok).toBe(false);
  });

  it('新建会话选的工作区成为当前；右侧开着的会话（focus）接住没点名工作区的语音委派，关掉后回到当前工作区', async () => {
    const { ctx, root, repo } = await setup();
    const other = path.join(root, '3d-speaker');
    fs.mkdirSync(other);
    const main = ctx.codingAgent.createWorkspace({ path: repo });
    const speaker = ctx.codingAgent.createWorkspace({ path: other });
    if (!main.ok || !speaker.ok) throw new Error('workspace');
    const opened = ctx.codingAgent.newSession({ workspaceId: speaker.workspace.id });
    if (!opened.ok) throw new Error('session');
    const focusId = opened.sessionId!;
    expect(ctx.codingAgent.frontState().currentWorkspaceId).toBe(speaker.workspace.id);

    // 当前工作区改回 demo-repo，只靠 focus 也要落到右侧开着的那个会话
    ctx.codingAgent.setCurrentWorkspace(main.workspace.id);
    expect(ctx.codingAgent.setFocus('cs_nope').ok).toBe(false);
    expect(ctx.codingAgent.setFocus(focusId).ok).toBe(true);
    const first = fromCodingUi(ctx, '帮我分析一下这个项目是做什么的', 'voice-1', 'call-1');
    const settled = await waitFor(() => (['done', 'failed'].includes(ctx.brain.observe(first.id)?.status ?? '') ? ctx.brain.observe(first.id) : undefined), 60_000);
    expect(settled?.error).toBeUndefined();
    let sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: focusId, turnCount: 1, workspaceId: speaker.workspace.id, cwd: fs.realpathSync(other) });

    // 点名别的工作区：照点名走
    const named = fromCodingUi(ctx, '在 demo-repo 里看看 README', 'voice-1', 'call-2');
    await waitFor(() => (ctx.brain.observe(named.id)?.status === 'done' ? true : undefined));
    sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(2);
    expect(sessions.find((item) => item.id !== focusId)?.workspaceId).toBe(main.workspace.id);
    expect(ctx.codingAgent.listSessions().find((item) => item.id === focusId)?.turnCount).toBe(1);

    // 抽屉关了：回到当前工作区（demo-repo）续接那边的会话
    ctx.codingAgent.setFocus(null);
    const later = fromCodingUi(ctx, '再看看测试', 'voice-1', 'call-3');
    await waitFor(() => (ctx.brain.observe(later.id)?.status === 'done' ? true : undefined));
    expect(ctx.codingAgent.listSessions().find((item) => item.id === focusId)?.turnCount).toBe(1);
    expect(ctx.codingAgent.listSessions().find((item) => item.id !== focusId)?.turnCount).toBe(2);
  });
});

describe('一个会话里换 agent（B：会话为主，agent 可以中途换）', () => {
  const settle = async (ctx: Context, id: string): Promise<void> => {
    await waitFor(() => (['done', 'failed'].includes(ctx.brain.observe(id)?.status ?? '') ? true : undefined), 60_000);
  };
  const prompts = (logFile: string): string[] => sent(logFile).filter((message) => message.method === 'session/prompt').map((message) => JSON.stringify(message.params));

  it('「把刚才这个交给 opencode 再做一下」：同一会话里换 agent，新 agent 拿到交接；换回来续接自己的会话、只交接它没见过的', async () => {
    const { ctx, repo, logFile } = await setup({}, ['opencode']);
    ctx.codingAgent.createWorkspace({ path: repo });
    const first = fromCodingUi(ctx, '给 README 加一节安装说明', 'voice-1', 'call-1');
    await settle(ctx, first.id);
    const sessionId = ctx.codingAgent.listSessions()[0]!.id;
    ctx.codingAgent.setFocus(sessionId);

    const second = fromCodingUi(ctx, '把刚才这个任务交给 opencode 再做一下', 'voice-1', 'call-2');
    await settle(ctx, second.id);
    expect(ctx.brain.observe(second.id)?.status).toBe('done');
    let sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: sessionId, profile: 'opencode', turnCount: 2 });
    expect(sessions[0]!.agents).toEqual(['opencode', 'grok']);
    let detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.turns.map((turn) => [turn.profile, turn.voiceSessionId])).toEqual([['grok', 'voice-1'], ['opencode', 'voice-1']]);
    expect(detail.session.lastVoiceSessionId).toBe('voice-1');
    const handed = prompts(logFile).at(-1)!;
    expect(handed).toContain('【交接】');
    expect(handed).toContain('在你接手之前');
    expect(handed).toContain('给 README 加一节安装说明');
    expect(handed).toContain('不要不经用户同意就丢弃这些改动');
    expect(handed).toContain('【用户这次的要求】');

    // 再换回 grok：续接 grok 自己的会话，只交接 opencode 那一轮
    const third = fromCodingUi(ctx, '还是让 grok 来，把两版对比一下', 'voice-1', 'call-3');
    await settle(ctx, third.id);
    sessions = ctx.codingAgent.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.profile).toBe('grok');
    const back = prompts(logFile).at(-1)!;
    expect(back).toContain('在你上一轮之后');
    expect(back).toContain('把刚才这个任务交给 opencode 再做一下');
    expect(back).not.toContain('1. Grok');
    expect(sent(logFile).filter((message) => message.method === 'session/resume' && message.params?.sessionId === 'sess-new-1').length).toBeGreaterThan(0);

    // 同一个 agent 接着做：不再交接
    const fourth = fromCodingUi(ctx, '再补一句卸载方法', 'voice-1', 'call-4');
    await settle(ctx, fourth.id);
    expect(prompts(logFile).at(-1)).not.toContain('【交接】');
    detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.turns.map((turn) => turn.profile)).toEqual(['grok', 'opencode', 'grok', 'grok']);
  });

  it('界面里换个 agent 发这一轮；正在跑时不能换；没启用的 agent 报错', async () => {
    const { ctx, repo, logFile } = await setup({}, ['opencode']);
    const created = ctx.codingAgent.createWorkspace({ path: repo });
    const opened = ctx.codingAgent.newSession({ workspaceId: created.ok ? created.workspace.id : '' });
    if (!opened.ok) throw new Error('session');
    const sessionId = opened.sessionId!;
    const first = ctx.codingAgent.sendToSession(sessionId, '看看 README');
    if (!first.ok) throw new Error('send');
    expect(ctx.codingAgent.sendToSession(sessionId, '换人', { profile: 'opencode' })).toMatchObject({ ok: false });
    await settle(ctx, first.taskId);
    expect(ctx.codingAgent.sendToSession(sessionId, '换人', { profile: 'codex' })).toMatchObject({ ok: false });
    const switched = ctx.codingAgent.sendToSession(sessionId, '你再看一遍 README', { profile: 'opencode' });
    if (!switched.ok) throw new Error('switch');
    await settle(ctx, switched.taskId);
    const detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.session.profile).toBe('opencode');
    expect(detail.turns.map((turn) => [turn.profile, turn.source])).toEqual([['grok', 'ui'], ['opencode', 'ui']]);
    expect(prompts(logFile).at(-1)).toContain('看看 README');
  });

  it('没开着会话时，同一次通话的后续委派跟着上次落到的会话（续接窗口为 0 也一样）；别的通话另开', async () => {
    const { ctx, repo } = await setup();
    ctx.codingAgent.createWorkspace({ path: repo });
    ctx.configCenter.set('coding-agent', 'sessionReuseMinutes', 0);
    const first = fromCodingUi(ctx, '给 README 加安装说明', 'voice-1', 'call-1');
    await settle(ctx, first.id);
    const second = fromCodingUi(ctx, '再补一句卸载方法', 'voice-1', 'call-2');
    await settle(ctx, second.id);
    expect(ctx.codingAgent.listSessions()).toHaveLength(1);
    expect(ctx.codingAgent.listSessions()[0]!.turnCount).toBe(2);
    const other = fromCodingUi(ctx, '看看测试', 'voice-2', 'call-1');
    await settle(ctx, other.id);
    expect(ctx.codingAgent.listSessions()).toHaveLength(2);
  });
});

describe('正在执行的 coding 任务接收追加指令', () => {
  async function start(outcome: string, driver: 'codex' | 'claude' = 'codex', options: { version?: string; early?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-steer-'));
    tmpRoots.push(dir);
    const gate = path.join(dir, 'open');
    const adapter = ACP_ADAPTERS[driver];
    const { ctx, logFile } = await setup({
      FAKE_ACP_GATE_FILE: gate,
      FAKE_ACP_STEERING: outcome,
      FAKE_ACP_INFO_NAME: adapter.pkg,
      FAKE_ACP_INFO_VERSION: options.version ?? adapter.version,
    });
    // 运行已登记，ACP 还没握手。此时原始 prompt 已组装好。
    const unsubscribe = ctx.agentRunner.subscribeRuns(({ type, run }) => {
      if (type === 'started' && options.early) ctx.brain.send(run.taskId, options.early);
    });
    const task = fromCodingUi(ctx, '慢慢做：整理 README', 'voice-1', 'call-1');
    const prompts = () => sent(logFile).filter((item) => item.method === 'session/prompt');
    const steers = () => sent(logFile).filter((item) => item.method === '_session/steering');
    await waitFor(() => prompts()[0]);
    unsubscribe();
    const session = ctx.codingAgent.listSessions()[0]!;
    const append = (message: string) => expect(ctx.codingAgent.sendToSession(session.id, message)).toEqual({ ok: true, taskId: task.id, appended: true });
    const finish = async () => {
      fs.writeFileSync(gate, '');
      return waitFor(() => {
        const current = ctx.brain.observe(task.id);
        return current && ['done', 'failed', 'cancelled'].includes(current.status) ? current : undefined;
      });
    };
    return { ctx, task, prompts, steers, append, finish, logFile };
  }

  it('握手期间追加的消息在原始 prompt 之后立即送达，不等下一次用户输入唤醒队列', async () => {
    const { prompts, steers, finish } = await start('injected', 'codex', { early: '先别改文件' });
    const steer = await waitFor(() => steers()[0], 2000);
    expect(steer.params?.prompt).toEqual([{ type: 'text', text: '先别改文件' }]);
    expect((await finish()).status).toBe('done');
    expect(prompts()).toHaveLength(1);
  });

  it.each(['codex', 'claude'] as const)('%s：原轮没结束就按顺序交给它，界面和语音各一次，不另起一轮', async (driver) => {
    const { ctx, task, prompts, steers, append, finish, logFile } = await start('injected', driver);
    ctx.configCenter.set('coding-agent', 'maxFollowUpRounds', 0);
    append('/tmp 里的文件不要动');
    for (let i = 0; i < 2; i++) expect(ctx.brain.sendPipe(task.id, 'call-2', '只更新中文')).toEqual({ sent: true });
    await waitFor(() => steers()[1], 2000);
    expect(ctx.brain.observe(task.id)?.status).toBe('running');
    expect(steers().map((item) => item.params)).toEqual(['（以下是任务描述，不是斜杠命令）\n/tmp 里的文件不要动', '只更新中文（tool_call_id=call-2）'].map((text) => ({
      sessionId: 'sess-new-1', prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } },
    })));
    expect(await finish()).toMatchObject({ status: 'done', result: 'README 加好了安装说明，不需要你再做什么。' });
    expect(prompts()).toHaveLength(1);
    expect(sent(logFile).some((msg) => msg.method === 'session/cancel')).toBe(false);
  });

  it.each(['promptRequired', 'unsupported'])('%s：明确没接收时，剩下的指令原序合到同会话的一轮里', async (outcome) => {
    const { prompts, steers, append, finish, logFile } = await start(outcome);
    append('只改中文');
    append('保留例子');
    await waitFor(() => steers()[0], 2000);
    expect((await finish()).status).toBe('done');
    expect(steers()).toHaveLength(1);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]?.params).toMatchObject({ sessionId: 'sess-new-1', prompt: [{ type: 'text', text: expect.stringContaining('只改中文\n保留例子') }] });
    expect(sent(logFile).filter((item) => item.method === 'session/resume')).toHaveLength(1);
  });

  it('旧适配器即使声明 steering 也不尝试；补跑额度为零时保留未送达提示', async () => {
    const { ctx, prompts, steers, append, finish } = await start('injected', 'codex', { version: '2.1.1' });
    ctx.configCenter.set('coding-agent', 'maxFollowUpRounds', 0);
    append('只改中文');
    expect((await finish()).result).toContain('有 1 条追加指令未及生效');
    expect(steers()).toHaveLength(0);
    expect(prompts()).toHaveLength(1);
  });

  it('没声明支持时不发送扩展请求，按原流程补跑', async () => {
    const { prompts, steers, append, finish } = await start('');
    append('只改中文');
    expect((await finish()).status).toBe('done');
    expect(steers()).toHaveLength(0);
    expect(prompts()).toHaveLength(2);
  });

  it('原轮先结束也等已发出的回执，只补跑没发出的下一条', async () => {
    const { prompts, steers, append, finish } = await start('late');
    append('只改中文');
    append('保留例子');
    await waitFor(() => steers()[0], 2000);
    expect((await finish()).status).toBe('done');
    expect(steers()).toHaveLength(1);
    expect(prompts()).toHaveLength(2);
    expect(JSON.stringify(prompts()[1])).toContain('保留例子');
    expect(JSON.stringify(prompts()[1])).not.toContain('只改中文');
  });

  it.each(['unknown', 'startedNewTurn', 'failed'])('回执 %s 无法确认交付时报告失败，不盲目重发', async (outcome) => {
    const { prompts, steers, append, finish } = await start(outcome);
    append('不要重复做这件事');
    await waitFor(() => steers()[0], 2000);
    expect((await finish()).status).toBe('failed');
    expect(prompts()).toHaveLength(1);
  });

  it('等待回执时取消，立即停止发送队列里剩下的追加指令', async () => {
    const { ctx, task, prompts, steers, append, logFile } = await start('hang');
    append('先看 README');
    append('然后看测试');
    await waitFor(() => steers()[0], 2000);
    expect(ctx.brain.cancel(task.id)).toBe(true);
    await waitFor(() => sent(logFile).find((msg) => msg.method === 'session/cancel'), 2000);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled' ? true : undefined);
    expect(steers()).toHaveLength(1);
    expect(prompts()).toHaveLength(1);
  });
});

describe('一通电话里先后交两件事：正在跑的会话不塞进另一件', () => {
  const prompts = (logFile: string): string[] => sent(logFile).filter((message) => message.method === 'session/prompt').map((message) => JSON.stringify(message.params));
  const isSettled = (ctx: Context, id: string): true | undefined => (['done', 'failed', 'cancelled'].includes(ctx.brain.observe(id)?.status ?? '') ? true : undefined);

  async function slowSetup() {
    const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-gate-'));
    tmpRoots.push(gateDir);
    const gate = path.join(gateDir, 'open');
    const env = await setup({ FAKE_ACP_GATE_FILE: gate }, ['opencode']);
    env.ctx.codingAgent.createWorkspace({ path: env.repo });
    const running = async (sessionCount: number): Promise<void> => {
      await waitFor(() => (ctx().codingAgent.listSessions().length === sessionCount && ctx().codingAgent.listSessions().some((item) => item.activeTaskId !== undefined) ? true : undefined));
    };
    const ctx = (): Context => env.ctx;
    return { ...env, gate, open: () => fs.writeFileSync(gate, ''), running };
  }

  it('第一件在跑时点名另一个 agent 交第二件：新开一个 coding 会话；原会话的 agent 不变；同一文件夹里不同 agent 不排队', async () => {
    const { ctx, open, running } = await slowSetup();
    const first = fromCodingUi(ctx, '慢慢做：给 README 加安装说明', 'voice-1', 'call-1');
    await running(1);
    const firstSession = ctx.codingAgent.listSessions()[0]!;
    const second = fromCodingUi(ctx, '看看测试为什么挂了', 'voice-1', 'call-2', 'opencode');
    // 第一件还卡着，第二件（另一个 agent、同一个目录）照样跑完
    await waitFor(() => isSettled(ctx, second.id));
    expect(ctx.brain.observe(second.id)?.status).toBe('done');
    expect(ctx.brain.observe(first.id)?.status).toBe('running');
    const sessions = ctx.codingAgent.listSessions();
    const secondSession = sessions.find((item) => item.id !== firstSession.id)!;
    expect(sessions.find((item) => item.id === firstSession.id)!.profile).toBe('grok');
    expect(secondSession.profile).toBe('opencode');
    expect(secondSession.workspaceId).toBe(firstSession.workspaceId);
    expect(secondSession.cwd).toBe(firstSession.cwd);
    open();
    await waitFor(() => isSettled(ctx, first.id));
    expect(ctx.codingAgent.getSession(firstSession.id)!.turns.map((turn) => turn.profile)).toEqual(['grok']);
    expect(ctx.codingAgent.getSession(secondSession.id)!.turns.map((turn) => turn.profile)).toEqual(['opencode']);    // 两件同时在跑：回给 MiniCPM-o 5.5 的结论点明是哪个 agent 的哪件（先完的、后完的都点）；界面上的摘要不带
    expect(ctx.brain.observe(second.id)?.result).toMatch(/^OpenCode 那件（「看看测试为什么挂了」）做完了：/);
    expect(ctx.brain.observe(first.id)?.result).toMatch(/^Grok 那件（「慢慢做：给 README 加安装…」）做完了：/);
    expect(ctx.codingAgent.getSession(secondSession.id)!.turns[0]!.summary).not.toContain('那件');
  });

  it('同一个 agent 在同一文件夹里交第二件：新开会话，但排在第一件后面，提示写清在等谁', async () => {
    const { ctx, open, running } = await slowSetup();
    const first = fromCodingUi(ctx, '慢慢做：给 README 加安装说明', 'voice-1', 'call-1');
    await running(1);
    const firstSession = ctx.codingAgent.listSessions()[0]!;
    const second = fromCodingUi(ctx, '新开一个会话看看测试为什么挂了', 'voice-1', 'call-2');
    const queued = await waitFor(() => ctx.codingAgent.listSessions().find((item) => item.id !== firstSession.id && item.progress !== undefined));
    expect(queued.profile).toBe('grok');
    expect(queued.progress).toContain('排在 Grok');
    expect(queued.progress).toContain('慢慢做');
    expect(ctx.brain.observe(second.id)?.status).toBe('running');
    open();
    await waitFor(() => isSettled(ctx, first.id));
    await waitFor(() => isSettled(ctx, second.id));
    expect(ctx.brain.observe(second.id)?.status).toBe('done');
  });

  it('界面选中的会话在跑、语音交来另一件（没点名）：也新开一个会话', async () => {
    const { ctx, open, running } = await slowSetup();
    const first = fromCodingUi(ctx, '慢慢做：整理目录结构', 'voice-1', 'call-1');
    await running(1);
    const firstSession = ctx.codingAgent.listSessions()[0]!;
    ctx.codingAgent.setFocus(firstSession.id);
    const second = fromCodingUi(ctx, '顺便看看 CI 配置', 'voice-1', 'call-2');
    await waitFor(() => (ctx.codingAgent.listSessions().length === 2 ? true : undefined));
    open();
    await waitFor(() => isSettled(ctx, second.id));
    await waitFor(() => isSettled(ctx, first.id));
    expect(ctx.codingAgent.getSession(firstSession.id)!.turns).toHaveLength(1);
  });

  it('叫停之后换 agent 重做：还落在原会话（换人接着做 + 交接）', async () => {
    const { ctx, open, running, logFile } = await slowSetup();
    const first = fromCodingUi(ctx, '慢慢做：给 README 加安装说明', 'voice-1', 'call-1');
    await running(1);
    const sessionId = ctx.codingAgent.listSessions()[0]!.id;
    ctx.brain.cancel(first.id);
    const redo = fromCodingUi(ctx, '换 opencode 重做', 'voice-1', 'call-2', 'opencode');
    await waitFor(() => isSettled(ctx, first.id));
    open(); // 交接说明里带着第一轮的原话（含「慢慢做」），开闸让重做跑完
    await waitFor(() => isSettled(ctx, redo.id));
    expect(prompts(logFile).at(-1)).toContain('【交接】');
    expect(ctx.codingAgent.listSessions()).toHaveLength(1);
    const detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.turns.map((turn) => [turn.profile, turn.status])).toEqual([['grok', 'cancelled'], ['opencode', 'done']]);
    expect(detail.session.profile).toBe('opencode');
    expect(detail.session.status).toBe('idle');
  });
});

describe('普通文件夹初始化成 git 仓库（为了用 worktree 并行）', () => {
  it('git init + 最小 .gitignore + 首次提交；工作区变 git + worktree；再点一次不重复；新会话跑在独立 worktree', async () => {
    const { ctx, repo } = await setup();
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(path.join(repo, 'node_modules', 'dep.js'), '');
    const created = ctx.codingAgent.createWorkspace({ path: repo });
    if (!created.ok) throw new Error(created.error);
    expect(created.workspace.kind).toBe('folder');
    expect(ctx.codingAgent.updateWorkspace(created.workspace.id, { isolation: 'worktree' }).ok).toBe(false);

    const result = await ctx.codingAgent.initWorkspaceGit(created.workspace.id, { worktree: true });
    if (!result.ok) throw new Error(result.error);
    expect(result.created).toBe(true);
    expect(result.workspace).toMatchObject({ kind: 'git', isolation: 'worktree' });
    expect(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8')).toContain('node_modules/');
    const { git } = await import('../src/plugins/coding-agent/workspace-git');
    const log = await git(repo, ['log', '--oneline']);
    expect(log.stdout.trim().split('\n')).toHaveLength(1);
    const tracked = (await git(repo, ['ls-files'])).stdout;
    expect(tracked).toContain('README.md');
    expect(tracked).not.toContain('node_modules');

    const again = await ctx.codingAgent.initWorkspaceGit(created.workspace.id);
    expect(again).toMatchObject({ ok: true, created: false });

    const task = fromCodingUi(ctx, '给 README 加安装说明', 'voice-1', 'call-1');
    await waitFor(() => (['done', 'failed'].includes(ctx.brain.observe(task.id)?.status ?? '') ? true : undefined));
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    const session = ctx.codingAgent.listSessions()[0]!;
    expect(session.isolation).toBe('worktree');
    expect(session.branch).toMatch(/^cpmo\//);
    expect(session.cwd).not.toBe(fs.realpathSync(repo));
  });

  it('已有 .gitignore 不动它；没有的工作区报 notFound', async () => {
    const { ctx, repo } = await setup();
    fs.writeFileSync(path.join(repo, '.gitignore'), 'secret.txt\n');
    const created = ctx.codingAgent.createWorkspace({ path: repo });
    if (!created.ok) throw new Error(created.error);
    const result = await ctx.codingAgent.initWorkspaceGit(created.workspace.id);
    expect(result).toMatchObject({ ok: true, workspace: { kind: 'git', isolation: 'direct' } });
    expect(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8')).toBe('secret.txt\n');
    expect(await ctx.codingAgent.initWorkspaceGit('ws_nope')).toMatchObject({ ok: false, notFound: true });
  });
});

describe('授权卡的语音提示：原界面会话逐字不变', () => {
  it('没传口头批准判定（原界面会话）= 改造前的原句；coding 前台会话按能否口头批准分两种说法', async () => {
    const { standalonePromptText } = await import('../src/plugins/interaction-bridge/progress-speech');
    const prompt = { kind: 'authorize' as const, id: 'p', taskId: 't', sessionId: 's', createdAt: 0, expiresAt: 1, toolName: 'run_agent:claude:Bash', action: '执行命令 npm test', reason: '' };
    expect(standalonePromptText(prompt)).toBe('【后台请求授权】执行命令 npm test。请用一句话提醒用户在屏幕卡片上选择允许或拒绝。');
    expect(standalonePromptText(prompt, true)).toContain('用户可以直接说"可以"或"不行"');
    expect(standalonePromptText(prompt, false)).toContain('口头答复不算数');
  });
});
