/**
 * Coding 会话里的 Agent 会话（2026-12-08 架构：Coding 会话 = 一件事 + 一个工作目录，里面有一串 Agent 会话，同种 agent 可以有多个，串行用）：
 * 老库迁移、按话选 Agent 会话（指定 > 「新开一个 X」> 点名 X = 最近那个 > 当前）、新开的只拿交接不续上下文、
 * 界面指定 / 新开 / 设为当前、没开跑就停掉不留空壳、同目录提醒、worktree 合回主目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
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
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import { CodingStore } from '../src/plugins/coding-agent/store';
import { wantsNewAgentSession } from '../src/plugins/coding-agent/target-resolution';
import { git, mergeWorktreeBranch, workspaceDiff } from '../src/plugins/coding-agent/workspace-git';
import { runInstructions } from '../src/plugins/coding-agent/spoken-summary';
import type { DelegateTask, LlmClient } from '../src/plugins/brain';

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const llm: LlmClient = {
  chat: async () => {
    throw new Error('ReAct must not run in coding front-door mode');
  },
};

async function setup() {
  const root = tmp('cpm-agent-sessions-');
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const repo = path.join(root, 'demo-repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  const logFile = path.join(root, 'acp-log.jsonl');
  const gate = path.join(root, 'gate-open');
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
  const env = { FAKE_ACP_SCENARIO: 'coding', FAKE_ACP_LOG: logFile, FAKE_ACP_GATE_FILE: gate };
  ctx.configCenter.set('agent-runner', 'profiles', {
    claude: { enabled: false },
    grok: { enabled: true, binPath: bin, env: { ...env, FAKE_ACP_RESUME: '1', FAKE_ACP_RESUMABLE: 'sess-new-1' } },
    opencode: { enabled: true, binPath: bin, env },
  });
  const created = ctx.codingAgent.createWorkspace({ path: repo });
  if (!created.ok) throw new Error(created.error);
  const settle = async (id: string): Promise<string> =>
    waitFor(() => {
      const status = ctx.brain.observe(id)?.status ?? '';
      return ['done', 'failed', 'cancelled'].includes(status) ? status : undefined;
    }, 30_000);
  const sent = (): Array<{ method?: string; params?: Record<string, unknown> }> =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> }) : [];
  const prompts = (): string[] => sent().filter((message) => message.method === 'session/prompt').map((message) => JSON.stringify(message.params));
  return { ctx, root, repo, workspaceId: created.workspace.id, settle, sent, prompts, open: () => fs.writeFileSync(gate, '') };
}

function fromVoice(ctx: Context, request: string, toolCallId: string): DelegateTask {
  const runtime = { sessionId: 'voice-1', timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: new Date().toISOString(), currentTimeIso: new Date().toISOString(), enabledTools: [], surface: 'coding' as const };
  return ctx.brain.delegate(request, 'default', 'voice-1', toolCallId, undefined, undefined, runtime);
}

describe('老库迁移：每个会话按用过的 agent 各建一个 Agent 会话', () => {
  it('provider 会话 id、轮次、最近摘要归到对应的 Agent 会话；当前 = 会话原来的 agent；再 init 不重复迁', () => {
    const db = new Database(':memory:');
    const store = new CodingStore(() => db, () => {});
    expect(store.init()).toBe(true);
    db.prepare(
      `INSERT INTO coding_sessions (id, profile, cwd, isolation, provider_session_id, title, status, turn_count, created_at, updated_at, agent_sessions)
       VALUES ('cs_old', 'claude', '/repo', 'direct', 'claude-sess', '老会话', 'idle', 3, 1, 50, '{"claude":"claude-sess","codex":"codex-sess"}')`,
    ).run();
    const turn = db.prepare(`INSERT INTO coding_turns (id, session_id, task_id, prompt, status, summary, source, started_at, profile) VALUES (?, 'cs_old', ?, ?, 'done', ?, 'voice', ?, ?)`);
    turn.run('ct_1', 'task_1', '第一件', '摘要一', 10, null);
    turn.run('ct_2', 'task_2', '换 codex', '摘要二', 20, 'codex');
    turn.run('ct_3', 'task_3', '换回来', '摘要三', 30, 'claude');

    expect(store.init()).toBe(true);
    const rows = store.agentSessionsOf('cs_old');
    expect(rows.map((row) => [row.profile, row.ordinal, row.providerSessionId, row.turnCount, row.lastSummary])).toEqual([
      ['claude', 1, 'claude-sess', 2, '摘要三'],
      ['codex', 1, 'codex-sess', 1, '摘要二'],
    ]);
    const claude = rows.find((row) => row.profile === 'claude')!;
    const codex = rows.find((row) => row.profile === 'codex')!;
    expect(store.getSession('cs_old')!.currentAgentSessionId).toBe(claude.id);
    expect(store.turnsOf('cs_old').map((item) => item.agentSessionId)).toEqual([claude.id, codex.id, claude.id]);

    expect(store.init()).toBe(true);
    expect(store.agentSessionsOf('cs_old')).toHaveLength(2);
    db.close();
  });
});

describe('「新开一个 X」的认法', () => {
  const profiles = [
    { name: 'claude', label: 'Claude Code' },
    { name: 'codex', label: 'Codex' },
  ];
  it.each([
    ['新开一个 Claude Code 从头审一遍', { profile: 'claude' }],
    ['再开一个codex看看', { profile: 'codex' }],
    ['换个新的 Codex 来做', { profile: 'codex' }],
    ['开一个新的 Claude Code 会话', { profile: 'claude' }],
    ['换个新的', {}],
    ['start a new codex session', { profile: 'codex' }],
    ['换个新的配色', undefined],
    ['新开一个会话让 Codex 做', undefined],
    ['新开一个页面', undefined],
    ['让 Codex 画一张', undefined],
  ])('%s', (text, expected) => {
    expect(wantsNewAgentSession(text, profiles)).toEqual(expected);
  });
});

describe('一个 Coding 会话里的多个 Agent 会话', () => {
  it('语音：「新开一个 grok」= 同种 agent 的第 2 个（只拿交接、不续上下文）；没点名 = 当前那个；点名 = 那种 agent 最近的那个', async () => {
    const { ctx, settle, sent, prompts } = await setup();
    const first = fromVoice(ctx, '给 README 加一节安装说明', 'call-1');
    await settle(first.id);
    const sessionId = ctx.codingAgent.listSessions()[0]!.id;
    ctx.codingAgent.setFocus(sessionId);
    let detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.session.agentSessionList.map((item) => item.label)).toEqual(['Grok']);
    const grok1 = detail.session.agentSessionList[0]!;
    expect(grok1).toMatchObject({ providerSessionId: 'sess-new-1', turnCount: 1, status: 'idle' });

    const resumesBefore = sent().filter((message) => message.method === 'session/resume').length;
    const second = fromVoice(ctx, '新开一个 grok 从头审一遍', 'call-2');
    await settle(second.id);
    expect(ctx.brain.observe(second.id)?.status).toBe('done');
    detail = ctx.codingAgent.getSession(sessionId)!;
    expect(ctx.codingAgent.listSessions()).toHaveLength(1);
    const list = detail.session.agentSessionList;
    // 按建立先后排（侧栏子行的顺序）
    expect(list.map((item) => [item.label, item.ordinal])).toEqual([
      ['Grok #1', 1],
      ['Grok #2', 2],
    ]);
    const grok2 = list[1]!;
    expect(detail.session.currentAgentSessionId).toBe(grok2.id);
    expect(detail.session.profileLabel).toBe('Grok #2');
    expect(detail.turns.map((turn) => turn.agentSessionId)).toEqual([grok1.id, grok2.id]);
    // 新开的：不续 grok #1 的上下文，拿到交接
    expect(sent().filter((message) => message.method === 'session/resume').length).toBe(resumesBefore);
    const handed = prompts().at(-1)!;
    expect(handed).toContain('【交接】');
    expect(handed).toContain('给 README 加一节安装说明');

    // 没点名：交给当前（#2），续它自己的会话、不再交接
    const third = fromVoice(ctx, '再补一句卸载方法', 'call-3');
    await settle(third.id);
    expect(prompts().at(-1)).not.toContain('【交接】');
    expect(ctx.codingAgent.getSession(sessionId)!.turns.at(-1)!.agentSessionId).toBe(grok2.id);

    // 点名另一种 agent：会话里还没有 → 新建 opencode #1；再点名 grok → grok 最近的那个（#2）
    const fourth = fromVoice(ctx, '把刚才的交给 opencode 再看一遍', 'call-4');
    await settle(fourth.id);
    const fifth = fromVoice(ctx, '还是让 grok 来收个尾', 'call-5');
    await settle(fifth.id);
    detail = ctx.codingAgent.getSession(sessionId)!;
    const opencode = detail.session.agentSessionList.find((item) => item.profile === 'opencode')!;
    expect(opencode.label).toBe('OpenCode');
    expect(detail.turns.map((turn) => turn.agentSessionId)).toEqual([grok1.id, grok2.id, grok2.id, opencode.id, grok2.id]);
    expect(detail.session.agentSessionList.find((item) => item.id === grok2.id)!.turnCount).toBe(3);
  }, 60_000);

  it('界面：指定 Agent 会话 / 新开 / 设为当前；正在跑时不能换', async () => {
    const { ctx, workspaceId, settle, open } = await setup();
    const opened = ctx.codingAgent.newSession({ workspaceId });
    if (!opened.ok) throw new Error(opened.error);
    const sessionId = opened.sessionId!;
    const grok1 = ctx.codingAgent.listSessions()[0]!.agentSessionList[0]!;
    expect(grok1).toMatchObject({ profile: 'grok', ordinal: 1, turnCount: 0 });

    const first = ctx.codingAgent.sendToSession(sessionId, '看看 README');
    if (!first.ok) throw new Error(first.error);
    await settle(first.taskId);

    const fresh = ctx.codingAgent.sendToSession(sessionId, '从头看一遍', { newAgent: 'grok' });
    if (!fresh.ok) throw new Error(fresh.error);
    await settle(fresh.taskId);
    let detail = ctx.codingAgent.getSession(sessionId)!;
    const grok2 = detail.session.agentSessionList.find((item) => item.ordinal === 2)!;
    expect(grok2.label).toBe('Grok #2');
    expect(detail.session.currentAgentSessionId).toBe(grok2.id);

    // 指定回 #1
    const back = ctx.codingAgent.sendToSession(sessionId, '接着第一版改', { agentSessionId: grok1.id });
    if (!back.ok) throw new Error(back.error);
    await settle(back.taskId);
    detail = ctx.codingAgent.getSession(sessionId)!;
    expect(detail.turns.map((turn) => turn.agentSessionId)).toEqual([grok1.id, grok2.id, grok1.id]);
    expect(detail.session.currentAgentSessionId).toBe(grok1.id);

    // 设为当前：之后没指定的话交给它
    expect(ctx.codingAgent.setCurrentAgentSession(sessionId, grok2.id)).toEqual({ ok: true });
    expect(ctx.codingAgent.getSession(sessionId)!.session.currentAgentSessionId).toBe(grok2.id);
    expect(ctx.codingAgent.setCurrentAgentSession(sessionId, 'as_nope')).toMatchObject({ ok: false, notFound: true });

    const slow = ctx.codingAgent.sendToSession(sessionId, '慢慢做：再检查一遍');
    if (!slow.ok) throw new Error(slow.error);
    await waitFor(() => (ctx.codingAgent.getSession(sessionId)!.session.activeTaskId !== undefined ? true : undefined));
    expect(ctx.codingAgent.getSession(sessionId)!.turns.at(-1)!.agentSessionId).toBe(grok2.id);
    expect(ctx.codingAgent.setCurrentAgentSession(sessionId, grok1.id)).toMatchObject({ ok: false });
    expect(ctx.codingAgent.sendToSession(sessionId, '换人', { agentSessionId: grok1.id })).toMatchObject({ ok: false });
    expect(ctx.codingAgent.sendToSession(sessionId, '换人', { newAgent: 'opencode' })).toMatchObject({ ok: false });
    expect(ctx.codingAgent.getSession(sessionId)!.session.agentSessionList.find((item) => item.id === grok2.id)!.status).toBe('working');
    open();
    await settle(slow.taskId);
  }, 60_000);

  it('新开的 Agent 会话还在排队就被停了：不留空壳', async () => {
    const { ctx, workspaceId, settle, open } = await setup();
    // A 会话里 grok 卡着；B 会话（同一个文件夹）新开一个 grok → 同目录同 agent 排在 A 后面
    const a = ctx.codingAgent.newSession({ workspaceId, message: '慢慢做：给 README 加安装说明' });
    if (!a.ok || a.taskId === undefined) throw new Error('a');
    await waitFor(() => (ctx.codingAgent.listSessions().some((item) => item.activeTaskId === a.taskId) ? true : undefined));
    const b = ctx.codingAgent.newSession({ workspaceId });
    if (!b.ok) throw new Error('b');
    const queued = ctx.codingAgent.sendToSession(b.sessionId!, '看看测试', { newAgent: 'grok' });
    if (!queued.ok) throw new Error(queued.error);
    await waitFor(() => (ctx.codingAgent.getSession(b.sessionId!)!.session.agentSessionList.length === 2 ? true : undefined));
    ctx.brain.cancel(queued.taskId, { reason: 'user_stop' });
    expect(await settle(queued.taskId)).toBe('cancelled');
    await waitFor(() => (ctx.codingAgent.getSession(b.sessionId!)!.session.status !== 'working' ? true : undefined));
    const detail = ctx.codingAgent.getSession(b.sessionId!)!;
    expect(detail.session.agentSessionList.map((item) => item.ordinal)).toEqual([1]);
    expect(detail.turns.at(-1)?.agentSessionId).toBeUndefined();
    open();
    await settle(a.taskId);
  }, 60_000);

  it('同一个普通文件夹里另一个会话在改：后来的 agent 收到提醒（别动它的文件，有冲突先问）', async () => {
    const { ctx, workspaceId, settle, prompts, open } = await setup();
    const a = ctx.codingAgent.newSession({ workspaceId, message: '慢慢做：重写首页样式' });
    if (!a.ok || a.taskId === undefined) throw new Error('a');
    await waitFor(() => (prompts().some((item) => item.includes('重写首页样式')) ? true : undefined));
    const b = ctx.codingAgent.newSession({ workspaceId, message: '加一个关于页', profile: 'opencode' });
    if (!b.ok || b.taskId === undefined) throw new Error('b');
    await settle(b.taskId);
    const prompt = prompts().find((item) => item.includes('加一个关于页'))!;
    expect(prompt).toContain('同一目录里 Grok 正在做「慢慢做：重写首页样式」');
    expect(prompt).toContain('不要改它正在改的文件');
    open();
    await settle(a.taskId);
    expect(prompts().find((item) => item.includes('重写首页样式') && !item.includes('同一目录里'))).toBeDefined();
  }, 60_000);

  it('不在 worktree 里的会话不能「合回主目录」', async () => {
    const { ctx, workspaceId } = await setup();
    const opened = ctx.codingAgent.newSession({ workspaceId });
    if (!opened.ok) throw new Error('open');
    expect(await ctx.codingAgent.mergeSession(opened.sessionId!)).toMatchObject({ ok: false });
    expect(await ctx.codingAgent.mergeSession('cs_nope')).toMatchObject({ ok: false, notFound: true });
  });
});

describe('同目录提醒的措辞', () => {
  it('中英文各一句；没有别的会话不加', () => {
    const base = { agentLabel: 'Codex', cwd: '/repo', workspaceName: 'repo', isolation: 'direct' as const, summaryMaxChars: 40 };
    expect(runInstructions(base)).not.toContain('同一目录里');
    expect(runInstructions({ ...base, sharedWith: [{ agent: 'Claude Code', title: '重写首页' }] })).toContain('同一目录里 Claude Code 正在做「重写首页」。不要改它正在改的文件，有冲突先用 ask_user 问用户。');
    expect(runInstructions({ ...base, language: 'en', sharedWith: [{ agent: 'Claude Code', title: 'Rewrite home' }] })).toContain('in this same folder, Claude Code is working on "Rewrite home"');
  });
});

describe('工作区改动', () => {
  it.each([true, false])('未跟踪文件保留中文和前导空格（core.quotePath=%s）', async (quotePath) => {
    const repo = tmp('cpm-diff-');
    await git(repo, ['init']);
    await git(repo, ['config', 'core.quotePath', String(quotePath)]);
    const names = [' leading.txt', 'plain.txt', '中文 文件.txt', '中文.txt'];
    for (const name of names) fs.writeFileSync(path.join(repo, name), 'new\n');
    expect((await workspaceDiff(repo)).untracked).toEqual(names);
  });
});

describe('worktree 分支合回主目录', () => {
  async function repoWithWorktree(file = 'a.txt') {
    const root = tmp('cpm-merge-');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    await git(repo, ['init', '-b', 'main']);
    // 合并和撤销都会重新检出文件，固定临时仓库的换行以便逐字比较。
    await git(repo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repo, file), 'one\n');
    await git(repo, ['add', '-A']);
    await git(repo, [...id, 'commit', '-m', 'init']);
    const wt = path.join(root, 'wt');
    await git(repo, ['worktree', 'add', '-b', 'cpmo/x', wt, 'HEAD']);
    return { repo, wt, id };
  }

  it('未提交的改动先提交，再 --no-ff 合进主目录当前分支；没有新提交 = 不用合', async () => {
    const { repo, wt } = await repoWithWorktree();
    expect(await mergeWorktreeBranch(repo, wt, 'cpmo/x', 'CPM-o：改动')).toEqual({ ok: true, merged: false, target: 'main', commits: 0 });
    fs.writeFileSync(path.join(wt, 'b.txt'), 'new\n');
    const result = await mergeWorktreeBranch(repo, wt, 'cpmo/x', 'CPM-o：加 b');
    expect(result).toEqual({ ok: true, merged: true, target: 'main', commits: 1 });
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('new\n');
    expect((await git(repo, ['log', '-1', '--pretty=%s'])).stdout.trim()).toBe('CPM-o：合入 cpmo/x');
  });

  it.each(['a.txt', ' 冲突 文件.txt'])('冲突：撤销合并、原样列出「%s」，主目录保持原样', async (file) => {
    const { repo, wt, id } = await repoWithWorktree(file);
    await git(repo, ['config', 'core.quotePath', 'true']);
    fs.writeFileSync(path.join(wt, file), 'worktree\n');
    fs.writeFileSync(path.join(repo, file), 'main\n');
    await git(repo, [...id, 'commit', '-am', 'main change']);
    const result = await mergeWorktreeBranch(repo, wt, 'cpmo/x', 'CPM-o：改 a');
    expect(result).toMatchObject({ ok: false, conflicts: [file], error: expect.stringContaining(file) });
    expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe('main\n');
    expect((await git(repo, ['status', '--porcelain'])).stdout.trim()).toBe('');
    expect(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it.each(['merge', 'merge-staged', 'cherry-pick'])('主目录已有 %s 时保留解冲突进度，也不提交会话改动', async (operation) => {
    const { repo, wt, id } = await repoWithWorktree();
    const file = path.join(repo, 'a.txt');
    await git(repo, ['switch', '-c', 'peer']);
    fs.writeFileSync(file, 'peer\n');
    await git(repo, [...id, 'commit', '-am', 'peer']);
    await git(repo, ['switch', 'main']);
    fs.writeFileSync(file, 'main\n');
    await git(repo, [...id, 'commit', '-am', 'main']);
    const pick = operation === 'cherry-pick';
    expect((await git(repo, [...id, pick ? 'cherry-pick' : 'merge', 'peer'])).ok).toBe(false);
    const marker = pick ? 'CHERRY_PICK_HEAD' : 'MERGE_HEAD';
    const pending = await git(repo, ['rev-parse', '--verify', marker]);
    expect(pending.ok).toBe(true);
    fs.writeFileSync(file, 'my resolution\n');
    if (operation === 'merge-staged') await git(repo, ['add', 'a.txt']);
    const index = await git(repo, ['ls-files', '--stage']);
    fs.writeFileSync(path.join(wt, 'b.txt'), 'session\n');

    const result = await mergeWorktreeBranch(repo, wt, 'cpmo/x', 'session');
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('my resolution\n');
    expect(await git(repo, ['rev-parse', '--verify', marker])).toEqual(pending);
    expect(await git(repo, ['ls-files', '--stage'])).toEqual(index);
    expect((await git(wt, ['status', '--porcelain', '-uall'])).stdout).toBe('?? b.txt\n');
  });
});
