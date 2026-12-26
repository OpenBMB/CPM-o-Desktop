/**
 * coding 前台：一件事正在跑时，O5 再委派一句点名了另一个 agent 的话——不论路由判成什么，都不并进正在跑的那件，
 * 另开一件交给点名的 agent（2026-12-08 用户：「用 Codex 做月亮」被并进了 Claude Code 正在做的「太阳」）。
 * 同一个普通文件夹里不同 agent 不互相排队，同一个 agent 仍然排队（见 coding-agent.test.ts）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import { ExecutorService } from '../src/services/executor';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const llm: LlmClient = {
  chat: async () => {
    throw new Error('ReAct must not run: tasks go to the coding agent');
  },
};

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-route-agent-'));
  tmpRoots.push(root);
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const repo = path.join(root, 'ui-design');
  fs.mkdirSync(repo);
  const gate = path.join(root, 'gate-open');
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'data', 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  ctx.configCenter.set('permission', 'tier', 'hands-off');
  // 规则判定（确定性）：「顺便…」这种话规则判成追加——正是要被点名规则改判的情形
  ctx.configCenter.set('brain-router', 'mode', 'rules');
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(agentRunnerPlugin);
  ctx.plugin(codingAgentPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  const profile = { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding', FAKE_ACP_GATE_FILE: gate } };
  ctx.configCenter.set('agent-runner', 'defaultProfile', 'grok');
  ctx.configCenter.set('agent-runner', 'profiles', { claude: { enabled: false }, grok: profile, opencode: profile });
  expect(ctx.codingAgent.createWorkspace({ path: repo }).ok).toBe(true);
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, surface: 'coding' } });
  await tick();
  await tick();
  const delegate = (id: string, args: { message: string; agent?: string }): void =>
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name: 'delegate_task', args_raw: JSON.stringify(args) });
  return { ctx, delegate, open: () => fs.writeFileSync(gate, '') };
}

describe('coding 前台：点名另一个 agent 的话不并进正在跑的那件', () => {
  it('追加未交付时，前台回填不能声称已经一起处理', async () => {
    const { ctx, delegate, open } = await setup();
    ctx.configCenter.set('coding-agent', 'maxFollowUpRounds', 0);
    const replies = new Map<string, string>();
    ctx.o5.ws.onOutbound((event) => {
      if (event.type === 'input.tool_result') replies.set(event.tool_call_id, event.result);
    });
    delegate('tc_1', { message: '慢慢做：更新说明' });
    const run = await waitFor(() => ctx.agentRunner.listRuns().active[0]);
    delegate('tc_2', { message: '顺便补个例子' });
    await waitFor(() => ctx.brain.snapshot(run.taskId)?.pendingSends === 1 ? true : undefined);
    open();
    const text = await waitFor(() => replies.get('tc_2'));
    expect(text).toContain('有 1 条追加指令未及生效');
    expect(text).not.toContain('一起处理了');
  });

  it('话里点名 / agent 参数点名另一个 agent：另开一件、新会话、同一文件夹里不排队直接跑；没点名或点的同一个照旧追加', async () => {
    const { ctx, delegate, open } = await setup();
    delegate('tc_1', { message: '慢慢做：实现一个太阳东升西落的动画' });
    const sun = await waitFor(() => ctx.codingAgent.listSessions().find((item) => item.activeTaskId !== undefined));
    const tasks = () => ctx.brain.list();
    expect(tasks()).toHaveLength(1);

    // 没点名 / 点的是正在跑的 grok：照旧追加进太阳那件
    delegate('tc_2', { message: '顺便把太阳画大一点' });
    delegate('tc_3', { message: '顺便让 grok 把天空调暗一点' });
    await tick();
    expect(tasks()).toHaveLength(1);

    // 话里点名 opencode：规则判的是追加，但另开一件
    delegate('tc_4', { message: '顺便用 opencode 实现一个月亮在晚上照着大地的动画' });
    const moon = await waitFor(() => (tasks().length === 2 ? tasks().find((item) => item.request.includes('月亮')) : undefined));
    // 同一个文件夹（不是 git）：opencode 不用等 grok，直接跑完
    await waitFor(() => (ctx.brain.observe(moon.id)?.status === 'done' ? true : undefined));
    const moonSession = ctx.codingAgent.listSessions().find((item) => item.id !== sun.id)!;
    expect(moonSession.profile).toBe('opencode');
    expect(moonSession.cwd).toBe(sun.cwd);
    expect(ctx.codingAgent.getSession(sun.id)!.session.status).toBe('working');

    // 太阳那件还在跑、月亮已完：月亮的结论点明是 opencode 的那件
    expect(ctx.brain.observe(moon.id)?.result).toMatch(/^OpenCode 那件（「顺便用 OpenCode 实现一…」）做完了：/);

    // agent 参数点名（话里没提名字）：同样另开
    delegate('tc_5', { message: '顺便加一颗流星', agent: 'opencode' });
    await waitFor(() => (tasks().length === 3 ? true : undefined));

    // 再开一件也卡着的（opencode），两件同时在办时问其中一件的进度：回的进度句点明是哪个 agent 的哪件
    delegate('tc_6', { message: '慢慢做：用 opencode 再加一层云', agent: 'opencode' });
    const cloud = await waitFor(() => tasks().find((item) => item.request.includes('一层云') && ctx.codingAgent.listSessions().some((s) => s.activeTaskId === item.id)));
    delegate('tc_7', { message: '太阳那个做到哪了' });
    const heard = await waitFor(() => {
      const note = [sun.activeTaskId!, cloud.id].flatMap((id) => ctx.brain.messages(id) ?? []).find((message) => message.content.startsWith('前台查进度'));
      return note?.content;
    });
    expect(heard).toMatch(/(Grok|OpenCode) 那件（「|Grok：|OpenCode：/);

    open();
    await waitFor(() => (tasks().every((item) => item.status === 'done') ? true : undefined), 20_000);
    expect(ctx.codingAgent.getSession(sun.id)!.turns.map((turn) => turn.profile)).toEqual(['grok']);
  }, 40_000);
});
