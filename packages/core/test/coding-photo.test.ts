/**
 * coding 前台：O5 拍的照片随委派交给 coding agent（coding-agent.photoTool）。
 * - 端到端（真 brain + 真 agent-runner + 假 ACP agent）：这通电话里拍好、还没交出去的照片附在下一次委派上——任务正文里给路径，
 *   agent 声明支持图片时另附 ACP image 块（原图 base64）；交过的不再附；别的通话的不附；委派到时还有一张在拍，先等它。
 * - 工具面与提示词（交互桥 coding 分支）：take_photo 在「只保留委派工具」开着时也下发、描述换成 coding 口径、不出原管理界面的路由句；
 *   开关关了不下发；「你能做什么」段说明它。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { O5ClientEvent, SessionInitEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import { ContentBlockStore } from '../src/services/content-blocks';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as brainPlugin from '../src/plugins/brain';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { ACP_ADAPTERS } from '../src/plugins/agent-runner/adapters';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import * as photoAlbumPlugin from '../src/plugins/photo-album';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { DelegateTask, LlmClient } from '../src/plugins/brain';

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const llm: LlmClient = {
  chat: async () => {
    throw new Error('ReAct must not run in coding front-door mode');
  },
};

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function setup(env: Record<string, string>): Promise<{ ctx: Context; repo: string; logFile: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-coding-photo-'));
  tmpRoots.push(root);
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const repo = path.join(root, 'demo-repo');
  fs.mkdirSync(repo);
  const logFile = path.join(root, 'acp-log.jsonl');
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'data', 'workspaces') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(photoAlbumPlugin, { root: path.join(root, 'photos') });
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
  });
  ctx.codingAgent.createWorkspace({ path: repo });
  return { ctx, repo, logFile };
}

function delegate(ctx: Context, request: string, sessionId: string, toolCallId: string): DelegateTask {
  const runtime = { sessionId, timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: new Date().toISOString(), currentTimeIso: new Date().toISOString(), enabledTools: [], surface: 'coding' as const };
  return ctx.brain.delegate(request, 'default', sessionId, toolCallId, undefined, undefined, runtime, undefined, undefined);
}

async function settle(ctx: Context, task: DelegateTask): Promise<void> {
  await waitFor(() => (['done', 'failed'].includes(ctx.brain.observe(task.id)?.status ?? '') ? true : undefined));
  expect(ctx.brain.observe(task.id)?.status).toBe('done');
}

type Block = { type: string; text?: string; data?: string; mimeType?: string };
function prompts(logFile: string): Block[][] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: Block[] } })
    .filter((message) => message.method === 'session/prompt')
    .map((message) => message.params?.prompt ?? []);
}

describe('拍的照片随委派交给 coding agent', () => {
  it('执行中拍完照片再追加说明，照片和说明一起交给续接轮，不提前单发文字', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-photo-append-'));
    tmpRoots.push(dir);
    const gate = path.join(dir, 'open');
    const { ctx, logFile } = await setup({
      FAKE_ACP_IMAGE: '1', FAKE_ACP_GATE_FILE: gate, FAKE_ACP_STEERING: 'injected',
      FAKE_ACP_INFO_NAME: ACP_ADAPTERS.codex.pkg, FAKE_ACP_INFO_VERSION: ACP_ADAPTERS.codex.version,
    });
    const task = delegate(ctx, '慢慢做：修改页面', 'voice-1', 'call-1');
    await waitFor(() => prompts(logFile)[0]);
    ctx.photoAlbum.save({ jpeg: JPEG, width: 640, height: 480, sessionId: 'voice-1' });
    expect(ctx.brain.sendPipe(task.id, 'call-2', '按钮参考这张图').sent).toBe(true);
    fs.writeFileSync(gate, '');
    await settle(ctx, task);
    expect(fs.readFileSync(logFile, 'utf8')).not.toContain('_session/steering');
    expect(prompts(logFile)).toHaveLength(2);
    expect(prompts(logFile)[1]).toEqual([
      { type: 'text', text: expect.stringContaining('按钮参考这张图') },
      { type: 'image', mimeType: 'image/jpeg', data: JPEG.toString('base64') },
    ]);
  });

  it('支持图片的 agent：正文给路径 + 附原图；交过的不再附；别的通话的不附', async () => {
    const { ctx, logFile } = await setup({ FAKE_ACP_IMAGE: '1' });
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 4032, height: 3024, sessionId: 'voice-1' });
    ctx.photoAlbum.save({ jpeg: JPEG, width: 640, height: 480, sessionId: 'voice-other' });
    await settle(ctx, delegate(ctx, '照着这张图做个页面', 'voice-1', 'call-1'));
    const [first] = prompts(logFile);
    expect(first![0]!.text).toContain('【用户拍的照片】');
    expect(first![0]!.text).toContain(ctx.photoAlbum.filePath(photo.id)!);
    expect(first![0]!.text).toContain('4032×3024');
    expect(first!.filter((block) => block.type === 'image')).toEqual([{ type: 'image', mimeType: 'image/jpeg', data: JPEG.toString('base64') }]);
    const session = ctx.codingAgent.listSessions()[0]!;
    expect(ctx.codingAgent.getSession(session.id)!.turns[0]!.photos).toEqual([{ id: photo.id, width: 4032, height: 3024 }]);

    await settle(ctx, delegate(ctx, '再把按钮改成蓝色', 'voice-1', 'call-2'));
    const second = prompts(logFile)[1]!;
    expect(second[0]!.text).not.toContain('【用户拍的照片】');
    expect(second.some((block) => block.type === 'image')).toBe(false);
    expect(ctx.codingAgent.getSession(session.id)!.turns[1]!.photos).toBeUndefined();
  });

  it('不支持图片的 agent：只在正文里给路径；开关关了不附', async () => {
    const { ctx, logFile } = await setup({});
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 800, height: 600, sessionId: 'voice-1' });
    await settle(ctx, delegate(ctx, '照着这张图做', 'voice-1', 'call-1'));
    const [first] = prompts(logFile);
    expect(first![0]!.text).toContain(ctx.photoAlbum.filePath(photo.id)!);
    expect(first!.some((block) => block.type === 'image')).toBe(false);

    ctx.configCenter.set('coding-agent', 'photoTool', false);
    ctx.photoAlbum.save({ jpeg: JPEG, width: 800, height: 600, sessionId: 'voice-1' });
    await settle(ctx, delegate(ctx, '再做一个', 'voice-1', 'call-2'));
    expect(prompts(logFile)[1]![0]!.text).not.toContain('【用户拍的照片】');
  });

  it('委派到时还有一张在拍：等它拍完再交（附上这一张）', async () => {
    const { ctx, logFile } = await setup({ FAKE_ACP_IMAGE: '1' });
    const db = ctx.sqlite.db;
    db.prepare("INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, status, created_at) VALUES ('voice-1', 'tc_photo', 'take_photo', '{}', 'running', ?)").run(Date.now());
    const task = delegate(ctx, '照着刚拍的做', 'voice-1', 'call-1');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(prompts(logFile)).toHaveLength(0);
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 1920, height: 1080, sessionId: 'voice-1' });
    db.prepare("UPDATE tool_call_log SET status = 'done' WHERE tool_call_id = 'tc_photo'").run();
    await settle(ctx, task);
    expect(prompts(logFile)[0]![0]!.text).toContain(ctx.photoAlbum.filePath(photo.id)!);
  });
});

async function bridgeSetup(): Promise<Context> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-coding-photo-tools-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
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
  return ctx;
}

async function initOf(ctx: Context, options: Record<string, unknown>): Promise<{ tools: string[]; photoDescription?: string; text: string }> {
  const outbound: O5ClientEvent[] = [];
  const off = ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...options } } as never);
  await tick();
  await tick();
  off();
  duplex.stop();
  await tick();
  const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init')!;
  const tools = init.system.tools.map((tool) => tool.function.name);
  const photo = init.system.tools.find((tool) => tool.function.name === 'take_photo');
  const text = init.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('\n');
  return { tools, ...(photo?.function.description !== undefined ? { photoDescription: photo.function.description } : {}), text };
}

describe('coding 前台 MiniCPM-o 5.5 的 take_photo', () => {
  it('只保留委派工具开着也下发；描述是 coding 口径；不出原管理界面的路由句；「你能做什么」说明它', async () => {
    const ctx = await bridgeSetup();
    const coding = await initOf(ctx, { surface: 'coding' });
    expect(coding.tools.sort()).toEqual(['delegate_task', 'take_photo']);
    expect(coding.photoDescription).toContain('随你下一次 delegate_task 一起交给 coding agent');
    expect(coding.photoDescription).toContain('交给 coding agent 的任务需要用到画面时调用');
    expect(coding.text).toContain('你的工具是 delegate_task 和 take_photo。');
    expect(coding.text).toContain('- take_photo 用用户开着的摄像头拍一张高清照片');
    expect(coding.text).not.toContain('摆好姿势');
    expect(coding.text).not.toContain('你只有 delegate_task 一个工具');
    const en = await initOf(ctx, { surface: 'coding', locale: 'en-US' });
    expect(en.photoDescription).toContain('along with your next delegate_task');
    expect(en.text).toContain('Your tools are delegate_task and take_photo.');
  });

  it('开关关了：不下发，提示词回到只有 delegate_task；原管理界面的会话照旧看 o5-adapter 的开关（默认关）', async () => {
    const ctx = await bridgeSetup();
    expect((await initOf(ctx, {})).tools).not.toContain('take_photo');
    ctx.configCenter.set('coding-agent', 'photoTool', false);
    const off = await initOf(ctx, { surface: 'coding' });
    expect(off.tools).toEqual(['delegate_task']);
    expect(off.text).toContain('你只有 delegate_task 一个工具');
  });
});
