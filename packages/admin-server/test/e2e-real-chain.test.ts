/**
 * 端到端 · 真实链路（去 mock 之后的回归网）：
 *   浏览器（ws 客户端）⇄ admin-server /ws/interaction（session-bridge）⇄ core interaction-bridge
 *     ⇄ o5-adapter（真实 O5WsClient + SemanticV5Codec）⇄ 桩 O5（semantic-v5 wire，fixtures/o5-stub-server）
 *     └ delegate_task → brain（真实 OpenAiLlmClient）⇄ 桩 LLM（OpenAI 兼容 HTTP，fixtures/llm-stub-server）
 * 整栈经 startServer() 拉起（桌面 sidecar 同一入口，装载 core 全部插件）；不注入任何 duplex / connect / llm
 * 替身，只有链路两端的服务器是桩。配置只走配置文件层（文件 > DB > 默认）；数据全落临时目录，结束清理。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { INTERACTION_WS_PATH, O5_PROTOCOL_VERSION_V5, OUTPUT_SAMPLE_RATE, UNIT_PCM16_BYTES } from '@cpmo/protocol';
import type { InteractionClientMessage, InteractionServerMessage, UtteranceItem } from '@cpmo/protocol';
import { startServer, type StartedServer } from '../src/index';
import { DEFAULT_STUB_LLM_REPLY, messageText, startLlmStub, type LlmStubServer, type StubLlmRequest } from './fixtures/llm-stub-server';
import { startO5Stub, type O5StubOptions, type O5StubServer } from './fixtures/o5-stub-server';

// 数据根隔离：core 的 DEFAULT_DATA_DIR / DEFAULT_DB_FILE 在模块加载期读环境变量，而 startServer 内部
// 才 await import('@cpmo/core')——所以在这里（任何 startServer 之前）设好即可，绝不落到仓库 data/ 或 ~/.cpm-harness
const E2E_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-e2e-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE', 'BRAIN_API_KEY', 'O5_BACKEND_TOKEN'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(E2E_ROOT, 'data');
process.env.CPM_DB_FILE = path.join(E2E_ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });
// 进程环境里的密钥兜底一律摘掉：用例只认配置文件（「任务模型未配置」用例靠它成立）
delete process.env.BRAIN_API_KEY;
delete process.env.O5_BACKEND_TOKEN;

const DELEGATE_MESSAGE = '帮我查一下明天北京的天气';
const CONCLUSION = DEFAULT_STUB_LLM_REPLY; // 「明天北京晴，最高 26 度。」
const TOOL_CALL_ID = 'call_e2e_1';
/** 会话结束停掉委派时工具日志的收口文案（core brain CANCEL_ERROR_NOTICES.session_end 契约字面量，与任务页停止原因同口径）。 */
const SESSION_END_STOP_NOTICE = '会话结束，任务已停止';
const API_KEY = 'e2e-test-key';
const DELEGATE_CALL = { id: TOOL_CALL_ID, name: 'delegate_task', arguments: { message: DELEGATE_MESSAGE } };
/** 1 秒静音 = 恰好一个 unit（16kHz mono PCM16）。 */
const SILENT_UNIT_PCM16_B64 = Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');

type FrameOf<T extends InteractionServerMessage['type']> = Extract<InteractionServerMessage, { type: T }>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询 + deadline：probe（可异步，如查 REST）返回非 undefined 即完成，超时抛出带标签的错误。 */
async function waitFor<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(25);
  }
}

/** 假浏览器：真实 ws 客户端连 /ws/interaction，下行帧逐条留痕。 */
class BrowserClient {
  readonly frames: InteractionServerMessage[] = [];
  private seq = 0;
  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => this.frames.push(JSON.parse(String(data)) as InteractionServerMessage));
  }
  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
  send(message: InteractionClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }
  sendSilentUnit(): void {
    this.sendUnit(SILENT_UNIT_PCM16_B64);
  }
  /** 推一整个 unit 的音频（base64 PCM16 16k）。 */
  sendUnit(pcm16: string): void {
    this.send({ type: 'audio.chunk', pcm16, seq: this.seq++ });
  }
  ofType<T extends InteractionServerMessage['type']>(type: T): Array<FrameOf<T>> {
    return this.frames.filter((frame): frame is FrameOf<T> => frame.type === type);
  }
  firstError(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.errorKind !== undefined);
  }
  firstActive(): FrameOf<'session.state'> | undefined {
    return this.ofType('session.state').find((frame) => frame.active);
  }
  /**
   * 正常挂断（close 握手，同页面里 ws.close()）：已排队的上行帧先于 close 帧送达——
   * 先 send(session.end) 再 hangUp()，服务端收尾前一定已读到 session.end。（terminate 会丢掉未写出的帧。）
   */
  async hangUp(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close(1000);
    });
  }
  /** 收尾用：已关闭（含用例里先 hangUp 过）即返回，幂等。 */
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => this.ws.once('close', () => resolve()).terminate());
  }
}

/** 快节拍推流（不必真等 1 秒；每拍间隔留给 ACK 往返），直到条件成立或超时。 */
async function pumpUntil(browser: BrowserClient, label: string, done: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`推流等待超时（${timeoutMs}ms）：${label}`);
    browser.sendSilentUnit();
    await sleep(120);
  }
}

/** 每个用例的收尾（逆序：浏览器 → 整栈 → 桩）；track() 登记的资源一律在 afterEach 关闭。 */
const cleanups: Array<() => Promise<void>> = [];
function track<T extends { close(): Promise<void> }>(resource: T): T {
  cleanups.push(() => resource.close());
  return resource;
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});
afterAll(() => {
  fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

interface StackOptions {
  o5Url?: string; // 不给 = 语音模型未配置（config.json 不写 backendWsUrl）
  o5Config?: Record<string, unknown>; // o5-adapter 其余键（如 queueDoneTimeoutMs）
  llmEndpoint?: string;
  brainApiKey?: string; // 不给 = 任务模型未配置
  fc?: boolean; // session.start.fc（不给 = 不携带，缺省开工具调用）
  /** 整栈起来之后、浏览器连上并发 session.start 之前调用（如先连上管理 WS，才收得到会话开始那一下推送）。 */
  beforeSessionStart?: (server: StartedServer) => Promise<void>;
  /** 其余 namespace 的配置文件层（如 rotation：会话切换用例把上下文上限 / 估算系数调到几拍就触发）。 */
  extraConfig?: Record<string, Record<string, unknown>>;
}

/** 最近一次 startStack 拉起的整栈（用例里要打 REST 时取端口）。 */
let currentServer: StartedServer | undefined;

interface Stack {
  browser: BrowserClient;
  /** 整栈（REST 端口 + core 上下文：读本用例临时库的台账真表）。 */
  server: StartedServer;
}

/** 同 startStack，只回管理面端口（REST / 管理 WS 用例用）。 */
async function startStackWithServer(options: StackOptions): Promise<{ browser: BrowserClient; port: number }> {
  const { browser, server } = await startStack(options);
  return { browser, port: server.admin.port };
}

/** 写配置文件层 + startServer 拉起整栈，再打开一个浏览器连接并发 session.start。 */
async function startStack(options: StackOptions): Promise<Stack> {
  const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, 'case-'));
  const configFile = path.join(caseDir, 'config.json');
  const config = {
    'o5-adapter': {
      dialect: 'semantic-v5',
      ...(options.o5Url !== undefined ? { backendWsUrl: options.o5Url } : {}),
      ...options.o5Config,
    },
    brain: {
      endpoint: options.llmEndpoint ?? 'http://127.0.0.1:9/v1',
      model: 'stub-model',
      ...(options.brainApiKey !== undefined ? { apiKey: options.brainApiKey } : {}),
      warmupEnabled: false,
    },
    perception: { enabled: false },
    ...options.extraConfig,
  };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const appOptions = { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile };
  const server = track(await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions }));
  currentServer = server;
  await options.beforeSessionStart?.(server);
  const ws = new WebSocket(`ws://127.0.0.1:${server.admin.port}${INTERACTION_WS_PATH}`);
  const browser = new BrowserClient(ws);
  // 收尾顺序：浏览器先断，并等服务端处理完该连接的 close（每个用例收尾确定；带着在线会话直接关停整栈的
  // 路径另有专门用例覆盖——SessionBridge.close() 会先停掉在线回路）
  cleanups.push(async () => {
    await browser.close();
    await waitFor('服务端交互连接清空', () => (server.admin.interactionWss.clients.size === 0 ? true : undefined), 3_000);
  });
  await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
  browser.send({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
  return { browser, server };
}

/** 拿一个刚关闭的端口（先 listen 拿端口再 close）：连它必然 ECONNREFUSED。 */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** GET /api/v1<pathname> → 拆掉 ApiResponse 壳的 data（非 2xx 抛出，带 msg）。 */
async function apiGet<T>(server: StartedServer, pathname: string): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${server.admin.port}/api/v1${pathname}`);
  const body = (await response.json()) as { msg?: string; data: T };
  if (!response.ok) throw new Error(`GET /api/v1${pathname} → HTTP ${response.status}：${body.msg ?? ''}`);
  return body.data;
}

/** 任务页的数据源（GET /tasks/:id，brain 委派台账）。 */
interface TaskView {
  id: string;
  status: string;
  cancelReason?: string;
  sessionId?: string;
  result?: string;
  error?: string;
}

/** 会话详情（GET /sessions/:id）里本用例要看的字段。 */
interface SessionDetailView {
  session: { sessionId: string; status: string; endedAt?: number };
  toolCalls: Array<{ toolName: string; status: string; result?: string }>;
}

interface BrainTaskRow {
  status: string;
  result: string | null;
  session_id: string | null;
}

interface ToolCallLogRow {
  session_id: string | null;
  name: string;
  status: string;
  result: string | null;
}

/** 读本用例临时库（整栈自己的连接，只 SELECT）：台账真表原始行。 */
function dbRow<T>(server: StartedServer, sql: string, ...params: unknown[]): T | undefined {
  return server.ctx.sqlite.db.prepare(sql).get(...params) as T | undefined;
}

const brainTaskRow = (server: StartedServer, taskId: string): BrainTaskRow | undefined =>
  dbRow<BrainTaskRow>(server, 'SELECT status, result, session_id FROM brain_tasks WHERE id = ?', taskId);
const toolCallLogRow = (server: StartedServer, toolCallId: string): ToolCallLogRow | undefined =>
  dbRow<ToolCallLogRow>(server, 'SELECT session_id, name, status, result FROM tool_call_log WHERE tool_call_id = ?', toolCallId);

/** 桩 O5 收到的回填上行帧（原子 input.tool_result 与 .delta/.done 切片一并算）。 */
const toolResultFrames = (o5: O5StubServer): Array<Record<string, unknown>> =>
  o5.frames.map((entry) => entry.frame).filter((frame) => String(frame.type).startsWith('input.tool_result'));

/** 桩 LLM 压着回复的时长：保证浏览器结束会话时，后台推理请求还在 in-flight。 */
const LLM_DELAY_MS = 2_000;

/**
 * 会话建立 → 推流到桩 O5 发出 delegate_task、浏览器收到委派 running，
 * 再等后台 ReAct 的推理请求真正压到桩 LLM 上（in-flight，回复被 delayMs 扣着）。
 */
async function startDelegation(
  browser: BrowserClient,
  llm: LlmStubServer,
): Promise<{ sessionId: string; delegationId: string; chat: StubLlmRequest }> {
  const active = await waitFor('session.state(active)', () => browser.firstActive());
  expect(active.sessionId).toBeTruthy();
  const running = (): FrameOf<'delegation.update'> | undefined =>
    browser.ofType('delegation.update').find((update) => update.status === 'running');
  await pumpUntil(browser, '委派 running', () => running() !== undefined);
  const chat = await waitFor('后台推理请求到达桩 LLM', () =>
    llm
      .chatRequests()
      .find((request) => request.body?.messages?.some((m) => m.role === 'user' && messageText(m).includes(DELEGATE_MESSAGE))),
  );
  expect(chat.answered).toBe(false); // 回复还被扣着：委派确实在跑
  return { sessionId: active.sessionId!, delegationId: running()!.delegationId, chat };
}

describe('e2e 真实链路（桩 MiniCPM-o 5.5 + 桩 LLM，产品适配器全走生产路径）', () => {
  it('语音模型未配置：session.state 报 unconfigured，桩 MiniCPM-o 5.5 收不到任何连接，也没有 unit.tick', async () => {
    const o5 = track(await startO5Stub()); // 照样起一个：证明产品没有偷偷去连任何地址
    const { browser } = await startStack({});
    const state = await waitFor('session.state(errorKind)', () => browser.firstError());
    expect(state).toMatchObject({ active: false, errorKind: 'unconfigured' });
    expect(state.error).toContain('语音模型未配置');
    for (let i = 0; i < 3; i += 1) browser.sendSilentUnit(); // 会话未建立：上行音频被安静丢弃
    await sleep(400);
    expect(browser.ofType('unit.tick')).toHaveLength(0);
    expect(browser.firstActive()).toBeUndefined();
    expect(o5.connectionCount()).toBe(0);
    expect(o5.frames).toHaveLength(0);
    expect(browser.isOpen).toBe(true);
  }, 30_000);

  it('已配置但连不上：端点端口无人监听 → unreachable，错误原样带 ECONNREFUSED', async () => {
    const port = await closedPort();
    const { browser } = await startStack({ o5Url: `ws://127.0.0.1:${port}/v1/realtime` });
    const state = await waitFor('session.state(errorKind)', () => browser.firstError());
    expect(state).toMatchObject({ active: false, errorKind: 'unreachable' });
    expect(state.error).toContain('连不上语音模型');
    expect(state.error).toContain('ECONNREFUSED');
    expect(state.error).toContain(`127.0.0.1:${port}`);
    expect(browser.isOpen).toBe(true); // 优雅报错：不断浏览器连接
  }, 30_000);

  it('全闭环：init 带 delegate_task → unit 节拍 → 工具调用 → brain 调桩 LLM → 回填 → 口播转写与音频', async () => {
    const llm = track(await startLlmStub());
    // 模型「原意转述」：回填文本被产品包在口播指令里，桩只念结论本身
    const speakText = (text: string): string => (text.includes(CONCLUSION) ? CONCLUSION : text);
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL, speakText }));
    const { browser } = await startStack({ o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY });

    // ① 会话建立：active:true 且无 error
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    expect([active.error, active.errorKind]).toEqual([undefined, undefined]);
    expect(active.sessionId).toBeTruthy();
    // ② 桩 O5 收到 v5 init 信封：该连接首帧即 init，工具面带 delegate_task
    const init = await waitFor('桩 MiniCPM-o 5.5 收到 session.init', () => o5.framesOfType('session.init')[0]);
    expect(o5.frames[0]?.frame.type).toBe('session.init');
    const payload = init.payload as { system: { tools: Array<{ function: { name: string } }> } } & Record<string, unknown>;
    expect(payload).toMatchObject({ protocol_version: O5_PROTOCOL_VERSION_V5, input_mode: 'audio', fc_duplex: true });
    expect(payload.system.tools.map((tool) => tool.function.name)).toContain('delegate_task');

    // ③ 推流直到小脑口播出结论、且出现 speak 节拍
    await pumpUntil(
      browser,
      '口播转写 + speak 节拍',
      () =>
        browser.ofType('transcript.delta').some((frame) => frame.role === 'assistant' && frame.text.includes(CONCLUSION)) &&
        browser.ofType('unit.tick').some((frame) => frame.lane === 'speak'),
    );
    // unit 上行 wire：input_id 只在 input 容器里，音频为 1 秒 16k f32le（文档形 audio_base64）
    const firstUnit = o5.framesOfType('input.append')[0] as { input_id?: unknown; input: { input_id: string; audio_base64: string; sample_rate: number } };
    expect(firstUnit.input_id).toBeUndefined();
    expect(firstUnit.input.input_id).toBe('unit_001');
    expect(firstUnit.input.sample_rate).toBe(16000);
    expect(Buffer.from(firstUnit.input.audio_base64, 'base64').length).toBe((UNIT_PCM16_BYTES / 2) * 4);
    // unit 节拍：tool_call/think 在前、speak 在后，序号单调递增
    const ticks = browser.ofType('unit.tick');
    const busyAt = ticks.findIndex((tick) => tick.lane === 'tool_call' || tick.lane === 'think');
    expect(busyAt).toBeGreaterThanOrEqual(0);
    expect(ticks.findIndex((tick) => tick.lane === 'speak')).toBeGreaterThan(busyAt);
    expect(ticks.every((tick, index) => index === 0 || tick.unitIndex > ticks[index - 1]!.unitIndex)).toBe(true);

    // ④ 委派气泡：running → done（同一任务，done 的 summary 含结论）
    const updates = browser.ofType('delegation.update');
    expect(updates[0]).toMatchObject({ status: 'running', summary: expect.stringContaining(DELEGATE_MESSAGE) });
    const done = updates.find((update) => update.status === 'done');
    expect(done).toMatchObject({ delegationId: updates[0]!.delegationId, summary: expect.stringContaining(CONCLUSION) });
    // ⑤ 桩 LLM：真实 OpenAI 客户端带鉴权头、model 与委派原话
    const chat = llm
      .chatRequests()
      .find((request) => request.body?.messages?.some((m) => m.role === 'user' && messageText(m).includes(DELEGATE_MESSAGE)));
    expect(chat?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(chat?.body?.model).toBe('stub-model');
    // ⑥ 桩 O5 收到回填：原子 input.tool_result（content 文本项），恰好一次，文本含结论
    const toolResult = o5.framesOfType('input.tool_result').find((frame) => frame.tool_call_id === TOOL_CALL_ID);
    expect(toolResult?.content).toEqual(expect.stringContaining(CONCLUSION));
    expect(o5.toolResults.map((result) => result.toolCallId)).toEqual([TOOL_CALL_ID]);
    // ⑦ 浏览器：口播转写 + 下行音频（f32le → 24k PCM16，200ms），全程无报错状态
    const audio = browser.ofType('audio.out');
    expect(audio.length).toBeGreaterThan(0);
    expect(audio[0]!.sampleRate).toBe(OUTPUT_SAMPLE_RATE);
    expect(Buffer.from(audio[0]!.pcm, 'base64').length).toBe((OUTPUT_SAMPLE_RATE / 1000) * 200 * 2);
    expect(browser.firstError()).toBeUndefined();

    // ⑧ 任务过程全持久化：对话结束后，会话转写 / 任务事件 / 任务详情都能从库回放（同一会话 id）
    const server = currentServer!;
    await browser.close();
    await waitFor('会话收尾', () => (server.admin.interactionWss.clients.size === 0 ? true : undefined), 3_000);
    const base = `http://127.0.0.1:${server.admin.port}/api/v1`;
    const getData = async <T>(url: string): Promise<T> => ((await (await fetch(url)).json()) as { data: T }).data;
    const transcript = await getData<{ sessionId: string; items: Array<{ id: number; role: string; source: string; text: string }>; next: number }>(
      `${base}/sessions/${active.sessionId}/transcript`,
    );
    expect(transcript.sessionId).toBe(active.sessionId);
    expect(transcript.items.some((item) => item.role === 'assistant' && item.source === 'model' && item.text.includes(CONCLUSION))).toBe(true);
    expect(transcript.next).toBe(transcript.items.at(-1)!.id);
    const taskId = done!.delegationId;
    const events = await getData<{ items: Array<{ taskId: string; kind: string; progress?: { phase: string } }> }>(
      `${base}/sessions/${active.sessionId}/task-events`,
    );
    expect(events.items.every((item) => item.taskId === taskId)).toBe(true);
    expect(events.items.some((item) => item.kind === 'progress' && item.progress?.phase === 'done')).toBe(true);
    expect(await getData<{ id: string; status: string; result: string }>(`${base}/tasks/${taskId}`)).toMatchObject({
      id: taskId,
      status: 'done',
      result: expect.stringContaining(CONCLUSION),
    });
    const messages = await getData<{ messages: Array<{ seq: number }> }>(`${base}/delegations/${taskId}/messages?after=0`);
    expect(messages.messages.map((item) => item.seq)).toEqual(events.items.map((_, index) => index + 1));
  }, 45_000);

  it('停止委派：POST /delegations/:id/stop → cancelling → cancelled，回填恰好一次「后台任务已取消。」，管理 WS 推状态', async () => {
    const llm = track(await startLlmStub({ delayMs: 5_000 })); // 推理挂住：停止时 LLM 请求在途
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL }));
    const { browser, port } = await startStackWithServer({ o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY });
    await waitFor('session.state(active)', () => browser.firstActive());
    // 管理 WS：任务状态迁移推送（会话结束后界面也靠它刷新）
    const adminFrames: Array<{ type: string; data?: { delegationId?: string; status?: string; cancelReason?: string } }> = [];
    const admin = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    admin.on('message', (data) => adminFrames.push(JSON.parse(String(data)) as (typeof adminFrames)[number]));
    await new Promise<void>((resolve, reject) => admin.once('open', () => resolve()).once('error', reject));
    cleanups.push(async () => {
      admin.terminate();
    });
    await pumpUntil(browser, '委派开跑 + LLM 请求在途', () => browser.ofType('delegation.update').length > 0 && llm.chatRequests().length > 0);
    const delegationId = browser.ofType('delegation.update')[0]!.delegationId;

    const stop = await fetch(`http://127.0.0.1:${port}/api/v1/delegations/${delegationId}/stop`, { method: 'POST' });
    expect(stop.status).toBe(200);
    await pumpUntil(browser, 'delegation.update(cancelled)', () =>
      browser.ofType('delegation.update').some((update) => update.status === 'cancelled'),
    );
    const statuses = browser.ofType('delegation.update').map((update) => update.status);
    expect(statuses).toEqual(['running', 'cancelling', 'cancelled']);
    expect(browser.ofType('delegation.update')[1]).toMatchObject({ cancelReason: 'user_stop' });
    // 回填恰好一次：契约字面量（前台委派契约第 6 条按原文识别）
    await waitFor('桩 MiniCPM-o 5.5 收到回填', () => (o5.toolResults.length > 0 ? true : undefined));
    await sleep(300);
    expect(o5.toolResults).toEqual([{ toolCallId: TOOL_CALL_ID, text: '后台任务已取消。' }]);
    // 已结束再停：404（界面据此显示「任务已结束」）
    const again = await fetch(`http://127.0.0.1:${port}/api/v1/delegations/${delegationId}/stop`, { method: 'POST' });
    expect(again.status).toBe(404);
    // 管理 WS 推送了停止中与已停止（带原因）
    const pushed = adminFrames.filter((frame) => frame.type === 'delegation.event' && frame.data?.delegationId === delegationId);
    expect(pushed.map((frame) => frame.data?.status)).toEqual(expect.arrayContaining(['cancelling', 'cancelled']));
    expect(pushed.find((frame) => frame.data?.status === 'cancelled')?.data?.cancelReason).toBe('user_stop');

    // 持久化 × 停止：会话结束后从库回放——任务详情带停止原因，任务过程以 cancelling → cancelled 进度收尾
    const sessionId = browser.firstActive()!.sessionId!;
    await browser.close();
    const base = `http://127.0.0.1:${port}/api/v1`;
    const getData = async <T>(url: string): Promise<T> => ((await (await fetch(url)).json()) as { data: T }).data;
    expect(await getData<{ status: string; cancelReason?: string; error?: string }>(`${base}/tasks/${delegationId}`)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'user_stop',
      error: '任务已被用户取消',
    });
    const events = await getData<{ items: Array<{ taskId: string; kind: string; progress?: { phase: string; note?: string } }> }>(
      `${base}/sessions/${sessionId}/task-events`,
    );
    const phases = events.items.filter((item) => item.taskId === delegationId && item.kind === 'progress').map((item) => item.progress?.phase);
    expect(phases.slice(-2)).toEqual(['cancelling', 'cancelled']);
    expect(events.items.at(-1)?.progress?.note).toContain('任务已被用户取消');
    // 会话中途被停下的这次调用：工具日志收口为一条 cancelled（回填原文照写），会话详情显示「已停止」——不是「失败」
    const detail = await getData<{ toolCalls: Array<{ toolName: string; status: string; result?: string }> }>(`${base}/sessions/${sessionId}`);
    expect(detail.toolCalls.filter((call) => call.toolName === 'delegate_task')).toEqual([
      expect.objectContaining({ status: 'stopped', result: '后台任务已取消。' }),
    ]);
  }, 45_000);

  it('会话归属广播（桌宠 docs/desktop-pet.md §8）：会话开始 → 管理 WS 推 interaction.state active:true（sessionId / startedAt 同 session.state），GET /interaction/live 同值；结束 → 推 active:false', async () => {
    type LiveState = { active: boolean; sessionId?: string; title?: string; startedAt?: number };
    const o5 = track(await startO5Stub());
    const pushed: LiveState[] = [];
    const { browser, server } = await startStack({
      o5Url: o5.url,
      // 管理 WS 先连上（桌宠页挂载时也是先拉一次当前值、再靠推送）
      beforeSessionStart: async (started) => {
        const admin = new WebSocket(`ws://127.0.0.1:${started.admin.port}/ws`);
        admin.on('message', (data) => {
          const frame = JSON.parse(String(data)) as { type: string; data?: LiveState };
          if (frame.type === 'interaction.state' && frame.data !== undefined) pushed.push(frame.data);
        });
        await new Promise<void>((resolve, reject) => admin.once('open', () => resolve()).once('error', reject));
        cleanups.push(async () => {
          admin.terminate();
        });
        expect(await apiGet<LiveState>(started, '/interaction/live')).toEqual({ active: false });
      },
    });
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    const first = await waitFor('管理 WS 推 active:true', () => pushed.find((state) => state.active));
    expect(first).toMatchObject({ active: true, sessionId: active.sessionId, startedAt: active.startedAt });
    expect(await apiGet<LiveState>(server, '/interaction/live')).toMatchObject({ active: true, sessionId: active.sessionId, startedAt: active.startedAt });

    // 结束：先发 session.end 再正常挂断（同 admin-web disconnect()）
    browser.send({ type: 'session.end', keepBackground: false });
    await browser.hangUp();
    await waitFor('管理 WS 推 active:false', () => (pushed.at(-1)?.active === false ? true : undefined));
    expect(pushed.at(-1)).toEqual({ active: false });
    expect(await apiGet<LiveState>(server, '/interaction/live')).toEqual({ active: false });
    // 期间推过的活跃态都是这一个会话；去重：相邻两条从不相同
    expect(pushed.filter((state) => state.active).every((state) => state.sessionId === active.sessionId)).toBe(true);
    expect(pushed.every((state, index) => index === 0 || JSON.stringify(state) !== JSON.stringify(pushed[index - 1]))).toBe(true);
  }, 30_000);

  it('委派路由器（默认 hybrid，规则拿不准交给真实判定客户端）：任务在跑时用户抛出不相干的新需求 → 判定 new，两个任务并行，各自回填恰好一次', async () => {
    // 不带「顺便 / 另外」这类标记的问句：规则只给 0.75（门槛 0.8），hybrid 交给判定模型——走真实 OpenAI 兼容客户端
    const RATES_MESSAGE = '美元汇率现在多少';
    const RATES_CONCLUSION = '美元兑人民币 7.1。';
    const isRouter = (body: { messages?: Array<{ role?: string; content?: unknown }> }): boolean =>
      body.messages?.some((m) => m.role === 'system' && messageText(m).includes('委派路由器')) === true;
    const llm = track(
      await startLlmStub({
        // 任务请求慢一点（保证第二句到达时第一个任务还在跑），路由判定即时
        delayMs: (body) => (isRouter(body) ? 0 : 900),
        reply: (body) => {
          if (isRouter(body)) return '{"route":"new","reason":"与查天气无关"}';
          const asksRates = body.messages?.some((m) => m.role === 'user' && messageText(m).includes(RATES_MESSAGE));
          return asksRates ? RATES_CONCLUSION : CONCLUSION;
        },
      }),
    );
    const ratesCall = { id: 'call_e2e_2', name: 'delegate_task', arguments: { message: RATES_MESSAGE } };
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL, extraToolCalls: [{ call: ratesCall, onUnit: 3 }] }));
    const { browser } = await startStack({ o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY });
    await waitFor('session.state(active)', () => browser.firstActive());
    await pumpUntil(browser, '两个调用都回填', () => o5.toolResults.length >= 2, 20_000);

    // 判定请求走真实 OpenAI 兼容客户端：无工具、temperature 0、输出上限 256（整个请求放得进 4096 上下文）、
    // 判定模型 / 端点 / key 留空继承任务模型；认不出模型族（stub-model）就不带关思考参数
    const routerRequest = llm.chatRequests().find((request) => request.body !== undefined && isRouter(request.body));
    expect(routerRequest?.body).toMatchObject({ model: 'stub-model', temperature: 0, max_tokens: 256 });
    expect(routerRequest?.body?.tools).toBeUndefined();
    expect(routerRequest?.body?.thinking).toBeUndefined();
    expect(routerRequest?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    // 两个独立任务（两条 running 气泡、不同任务号），每个调用恰好闭合一次、拿到自己的结论
    const running = browser.ofType('delegation.update').filter((update) => update.status === 'running');
    expect(new Set(running.map((update) => update.delegationId)).size).toBe(2);
    expect(o5.toolResults.map((result) => result.toolCallId).sort()).toEqual([TOOL_CALL_ID, ratesCall.id].sort());
    expect(o5.toolResults.find((result) => result.toolCallId === TOOL_CALL_ID)?.text).toContain(CONCLUSION);
    expect(o5.toolResults.find((result) => result.toolCallId === ratesCall.id)?.text).toContain(RATES_CONCLUSION);
  }, 45_000);

  it('会话级关工具调用（fc=false）：init 带 fc_duplex=false 与 system_prompt 垫片、无工具；口播转写与音频照常', async () => {
    const reply = '嗨，我是AI助手，可以帮你解答问题或聊天。';
    const o5 = track(await startO5Stub({ spokenScript: { texts: [reply] }, speakUnits: 2 }));
    const { browser } = await startStack({ o5Url: o5.url, fc: false });
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    expect(active.fcEnabled).toBe(false);
    const init = await waitFor('桩 MiniCPM-o 5.5 收到 session.init', () => o5.framesOfType('session.init')[0]);
    expect(init.payload).toMatchObject({ protocol_version: O5_PROTOCOL_VERSION_V5, input_mode: 'audio', fc_duplex: false, system: { tools: [] } });
    expect(typeof (init.payload as { system_prompt?: unknown }).system_prompt).toBe('string');

    // 口播转写 + 下行音频（f32le → 24k PCM16），回合收尾后节拍回到 listen
    await pumpUntil(browser, '口播转写 + 音频 + speak 后回到 listen', () => {
      const ticks = browser.ofType('unit.tick');
      const speakAt = ticks.findIndex((tick) => tick.lane === 'speak');
      return (
        browser.ofType('transcript.delta').some((frame) => frame.role === 'assistant' && frame.text === reply) &&
        browser.ofType('audio.out').length > 0 &&
        speakAt >= 0 &&
        ticks.slice(speakAt + 1).some((tick) => tick.lane === 'listen')
      );
    });
    const audio = browser.ofType('audio.out');
    expect(audio[0]!.sampleRate).toBe(OUTPUT_SAMPLE_RATE);
    expect(Buffer.from(audio[0]!.pcm, 'base64').length).toBe((OUTPUT_SAMPLE_RATE / 1000) * 200 * 2);
    expect(o5.unitCount()).toBeGreaterThan(3);
    expect(browser.firstError()).toBeUndefined();
  }, 30_000);

  it('后端中途关闭：桩发 session.closed → 浏览器收到 closed，error 带 reason 与诊断原文', async () => {
    const o5 = track(await startO5Stub());
    const { browser } = await startStack({ o5Url: o5.url });
    await waitFor('session.state(active)', () => browser.firstActive());
    await waitFor('桩 MiniCPM-o 5.5 收到 session.init', () => o5.framesOfType('session.init')[0]);
    await pumpUntil(browser, '桩收到 2 个 unit', () => o5.unitCount() >= 2 && browser.ofType('unit.tick').length >= 2);

    o5.closeSession('stub_shutdown', '桩服务器主动关闭', 50);
    const closed = await waitFor('session.state(closed)', () => browser.firstError());
    expect(closed.errorKind).toBe('closed');
    expect(closed.error).toContain('语音模型关闭了会话');
    expect(closed.error).toContain('stub_shutdown');
    expect(closed.error).toContain('桩服务器主动关闭');
    // 桩随后断开 WS：后端已判下线，不再叠一条「连接已断开」；浏览器连接保持
    await sleep(300);
    expect(browser.ofType('session.state').filter((frame) => frame.error !== undefined)).toHaveLength(1);
    expect(browser.isOpen).toBe(true);
  }, 30_000);

  // 回归（10-02 那次排障 B1）：网关顶层 error 帧曾被原样透传吞掉，用户只看到「连接已断开（code=1000）」
  it('网关 error 帧（init 后 session_failed / HTTP 403，随即 1000 关闭）：只报一次，带 code、原文与「上一个会话没释放」提示', async () => {
    const message = 'server rejected WebSocket connection: HTTP 403';
    const o5 = track(await startO5Stub({ errorFrame: { on: 'init', code: 'session_failed', message } }));
    const { browser } = await startStack({ o5Url: o5.url });
    const closed = await waitFor('session.state(error)', () => browser.firstError());
    expect(closed).toMatchObject({ active: false, errorKind: 'closed' });
    expect(closed.error).toBe(`语音模型关闭了会话：session_failed（${message}）。提示：上一个会话可能还没释放，等几秒再重新开始`);
    await waitFor('桩侧连接已关闭', () => (o5.openConnectionCount() === 0 ? true : undefined));
    await sleep(300);
    const states = browser.ofType('session.state');
    expect(states.filter((frame) => frame.error !== undefined)).toHaveLength(1); // 随后的 close 1000 不叠报
    expect(states.at(-1)).toMatchObject({ active: false });
    expect(browser.isOpen).toBe(true);
  }, 30_000);

  it('网关一连上就回 worker_busy 并 1013 关闭（与握手同包到达）：只报一次「部署忙」，握手续体不再置 active，init 不发', async () => {
    const o5 = track(
      await startO5Stub({ coalesceHandshake: true, errorFrame: { on: 'connect', code: 'worker_busy', message: 'no idle worker' } }),
    );
    const { browser } = await startStack({ o5Url: o5.url });
    const closed = await waitFor('session.state(error)', () => browser.firstError());
    expect(closed.errorKind).toBe('closed');
    expect(closed.error).toBe('语音模型关闭了会话：worker_busy（no idle worker）。提示：部署忙（worker 都在用或排队已满），稍后再试');
    await waitFor('桩侧连接已关闭', () => (o5.openConnectionCount() === 0 ? true : undefined));
    await sleep(300);
    const states = browser.ofType('session.state');
    expect(states.filter((frame) => frame.error !== undefined)).toHaveLength(1);
    expect(states.some((frame) => frame.active)).toBe(false);
    expect(o5.framesOfType('session.init')).toHaveLength(0); // 没排上队：init 一直被门控压着
  }, 30_000);

  it('任务模型未配置：委派 failed（原因含「任务模型未配置」），回填如实报错且无任何 [stub] 模拟回复', async () => {
    const llm = track(await startLlmStub());
    // arguments 用 JSON 字符串形状（真机另一种 call 形状）
    const toolCall = { ...DELEGATE_CALL, arguments: JSON.stringify({ message: DELEGATE_MESSAGE }) };
    const o5 = track(await startO5Stub({ toolCall }));
    const { browser } = await startStack({ o5Url: o5.url, llmEndpoint: llm.endpoint }); // 不给 apiKey
    await waitFor('session.state(active)', () => browser.firstActive());

    const failedUpdate = (): FrameOf<'delegation.update'> | undefined =>
      browser.ofType('delegation.update').find((update) => update.status === 'failed');
    await pumpUntil(browser, '委派 failed + 桩收到回填', () => failedUpdate() !== undefined && o5.toolResults.length > 0);
    expect(failedUpdate()!.summary).toContain('任务模型未配置');
    expect(browser.ofType('delegation.update').some((update) => update.status === 'done')).toBe(false);
    const backfill = o5.toolResults.find((result) => result.toolCallId === TOOL_CALL_ID);
    expect(backfill?.text).toContain('任务模型未配置');
    expect(backfill?.text).not.toContain('[stub]');
    expect(llm.chatRequests()).toHaveLength(0); // 未配置 = 不发请求
  }, 30_000);

  // 回归：首批帧随 101 握手同包到达（网关 worker 空闲时立即发 queue_done）。ws-client 曾在 `await open`
  // 之后才挂 message 监听，这批帧被丢——init 永不发出，门控超时后才报错（修复前 50 次连接丢 47~50 次）。
  it('queue_done 随握手同包到达：照常放行 init，不出现门控超时', async () => {
    const o5 = track(await startO5Stub({ queueDoneDelayMs: 0, coalesceHandshake: true } satisfies O5StubOptions));
    const { browser } = await startStack({ o5Url: o5.url, o5Config: { queueDoneTimeoutMs: 2_000 } });
    await waitFor('session.state(active)', () => browser.firstActive());
    await waitFor('桩 MiniCPM-o 5.5 收到 session.init', () => o5.framesOfType('session.init')[0], 3_000);
    await pumpUntil(browser, '桩收到 2 个 unit', () => o5.unitCount() >= 2);
    expect(browser.firstError()).toBeUndefined();
  }, 15_000);

  // 回归（10-02 那次排障 B1：排了 23 秒，界面一直显示「已连接」）：WS 连上即 active 的语义不变，模型侧阶段另报
  it('网关排队 → 分配 worker → 会话建立：session.state.backendPhase 依次 queued(第 1 位) → preparing → ready，active 全程为真', async () => {
    const o5 = track(await startO5Stub({ queueDoneDelayMs: 400 }));
    const { browser } = await startStack({ o5Url: o5.url });
    const ready = await waitFor('session.state(ready)', () =>
      browser.ofType('session.state').find((frame) => frame.backendPhase === 'ready'),
    );
    expect(ready.active).toBe(true);
    const states = browser.ofType('session.state');
    // 去掉相邻重复后，结尾三段必是 排队 → 准备中 → 就绪（首个 active 状态可能先报 preparing：排队帧晚于握手续体到达）
    const phases = states.map((frame) => frame.backendPhase).filter((phase, index, all) => index === 0 || phase !== all[index - 1]);
    expect(phases.slice(-3)).toEqual(['queued', 'preparing', 'ready']);
    expect(states.find((frame) => frame.backendPhase === 'queued')?.queuePosition).toBe(1);
    expect(states.every((frame) => frame.active)).toBe(true);
    expect(o5.framesOfType('session.init')).toHaveLength(1);
    expect(browser.firstError()).toBeUndefined();
  }, 15_000);

  // 门控续期（10-12）：排队期间网关每 3 秒一条 queue_update，此前门控是从连上起的绝对 30 秒，排久了会被本地断开
  it('网关排队进度持续更新：排得比门控超时还久也不断开，位置 / 队列长度 / 预计等待 / 编号逐条进 session.state，queue_done 后照常建会话', async () => {
    const o5 = track(
      await startO5Stub({
        queueDoneDelayMs: 1_500,
        queueProgress: {
          ticketId: 'q_e2e00000001',
          updateIntervalMs: 150,
          frames: [
            { position: 3, estimatedWaitS: 42.5, queueLength: 3 },
            { position: 2, estimatedWaitS: 30, queueLength: 2 },
            { position: 1, estimatedWaitS: 12.4, queueLength: 1 },
          ],
        },
      }),
    );
    // 门控超时 0.5 秒，排队 1.5 秒（3 倍）：只要进度还在来就一直等
    const { browser } = await startStack({ o5Url: o5.url, o5Config: { queueDoneTimeoutMs: 500 } });
    const ready = await waitFor('session.state(ready)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'ready'));
    expect(browser.firstError()).toBeUndefined();
    const states = browser.ofType('session.state');
    expect(states.every((frame) => frame.active)).toBe(true);
    const queued = states.filter((frame) => frame.backendPhase === 'queued');
    expect(queued[0]).toMatchObject({ queuePosition: 3, queueLength: 3, queueEstimatedWaitSeconds: 42.5, queueTicketId: 'q_e2e00000001' });
    // queue_update 不带 ticket_id：编号沿用 queued 那条
    expect(queued.at(-1)).toMatchObject({ queuePosition: 1, queueLength: 1, queueEstimatedWaitSeconds: 12.4, queueTicketId: 'q_e2e00000001' });
    // 排队信息只属于排队阶段
    for (const frame of [ready, ...states.filter((state) => state.backendPhase === 'preparing')]) {
      expect(frame.queuePosition ?? frame.queueLength ?? frame.queueEstimatedWaitSeconds ?? frame.queueTicketId).toBeUndefined();
    }
    expect(o5.framesOfType('session.init')).toHaveLength(1);
    expect(o5.queueCancelledCount()).toBe(0);
    await pumpUntil(browser, '桩收到 1 个 unit', () => o5.unitCount() >= 1);
  }, 15_000);

  // 排队中音频只留最近几秒（10-12）：排队可能几分钟，整段缓存会让分到 worker 后模型先嚼几十秒旧音频
  it('网关排队中只留最近 3 个音频 unit：排队期间推了 10 个，分到 worker 后模型只收到 1 个在途 + 最近 3 个', async () => {
    const o5 = track(
      await startO5Stub({
        queueDoneDelayMs: 1_500,
        queueProgress: {
          updateIntervalMs: 150,
          frames: [
            { position: 2, estimatedWaitS: 20, queueLength: 2 },
            { position: 1, estimatedWaitS: 8, queueLength: 1 },
          ],
        },
      }),
    );
    const { browser } = await startStack({ o5Url: o5.url, o5Config: { queueDoneTimeoutMs: 500 } });
    await waitFor('session.state(queued)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'queued'));
    for (let index = 0; index < 10; index += 1) {
      browser.sendSilentUnit();
      await sleep(60);
    }
    await waitFor('session.state(ready)', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'ready'));
    await sleep(600); // 桩逐个 ACK，积压排空
    expect(browser.firstError()).toBeUndefined();
    // FC：第 1 个 unit 排队前就成了在途（卡在 outbox），其余在 ACK 队列里只留最近 3 个
    expect(o5.unitCount(1)).toBe(4);
    const ids = o5.unitsOf(1).map((input) => input.input_id);
    expect(ids).toEqual(['unit_001', 'unit_008', 'unit_009', 'unit_010']);
  }, 15_000);

  it('网关排队进度停了：静默超过门控超时才报 queue_gate_timeout（说明带最后位置），init 不发', async () => {
    const o5 = track(
      await startO5Stub({
        queueDoneDelayMs: 60_000,
        queueProgress: {
          updateIntervalMs: 100,
          stopAfter: 3,
          frames: [
            { position: 2, estimatedWaitS: 20, queueLength: 2 },
            { position: 2, estimatedWaitS: 18, queueLength: 2 },
            { position: 1, estimatedWaitS: 9, queueLength: 1 },
          ],
        },
      }),
    );
    const { browser } = await startStack({ o5Url: o5.url, o5Config: { queueDoneTimeoutMs: 600 } });
    const failed = await waitFor('门控超时报错', () => browser.firstError());
    expect(failed).toMatchObject({ active: false, errorKind: 'closed' });
    expect(failed.error).toContain('queue_gate_timeout');
    expect(failed.error).toContain('排队进度已 600ms 没有更新，最后一次报第 1 位');
    expect(failed.backendPhase).toBeUndefined();
    expect(failed.queuePosition).toBeUndefined();
    // 报错前看到的最后一个排队状态是第 1 位
    expect(browser.ofType('session.state').filter((frame) => frame.backendPhase === 'queued').at(-1)?.queuePosition).toBe(1);
    expect(o5.framesOfType('session.init')).toHaveLength(0);
    await waitFor('模型连接已断开', () => (o5.openConnectionCount() === 0 ? true : undefined));
  }, 15_000);

  it('排队中取消（结束会话）：模型连接在 queue_done 之前断开（网关据此取消排队），init 与排队期间的音频都不上 wire', async () => {
    const o5 = track(
      await startO5Stub({
        queueDoneDelayMs: 60_000,
        queueProgress: { updateIntervalMs: 100, frames: [{ position: 2, estimatedWaitS: 20, queueLength: 2 }] },
      }),
    );
    const { browser } = await startStack({ o5Url: o5.url });
    await waitFor('排队状态', () => browser.ofType('session.state').find((frame) => frame.backendPhase === 'queued'));
    browser.sendSilentUnit();
    browser.sendSilentUnit();
    // 同 admin-web disconnect()：先发 session.end 再正常挂断
    browser.send({ type: 'session.end', keepBackground: false });
    await browser.hangUp();
    await waitFor('模型连接已断开', () => (o5.openConnectionCount() === 0 ? true : undefined));
    expect(o5.queueCancelledCount()).toBe(1);
    expect(o5.framesOfType('session.init')).toHaveLength(0);
    expect(o5.unitCount()).toBe(0);
  }, 15_000);

  it('会话在线时直接关停整栈（桌面退出场景）：不抛未捕获异常，会话照常落为已结束', async () => {
    const o5 = track(await startO5Stub());
    const caseDir = fs.mkdtempSync(path.join(E2E_ROOT, 'case-'));
    const configFile = path.join(caseDir, 'config.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({ 'o5-adapter': { backendWsUrl: o5.url }, perception: { enabled: false } }),
    );
    const appOptions = { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile };
    const server = await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions });
    const ws = new WebSocket(`ws://127.0.0.1:${server.admin.port}${INTERACTION_WS_PATH}`);
    const browser = new BrowserClient(ws);
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    browser.send({ type: 'session.start', options: { muteOnConnect: false } });
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    // 浏览器不先断：直接关停整栈（admin-server 关 WS → core 停插件）
    await server.close();
    await browser.close();
    // 同一个库再起一次，会话列表里该会话已结束（stop 赶在 core 停止前落了 closed）
    const reopened = await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions });
    try {
      const body = (await (await fetch(`http://127.0.0.1:${reopened.admin.port}/api/v1/sessions`)).json()) as {
        data: Array<{ sessionId: string; endedAt?: number }>;
      };
      const row = body.data.find((item) => item.sessionId === active.sessionId);
      expect(row?.endedAt).toBeTypeOf('number');
    } finally {
      await reopened.close();
    }
  }, 30_000);
});

/** 任务的非终态（等收尾时跳过这些，终态一到就交给断言——取消了也能看到清楚的 diff 而不是干等超时）。 */
const TASK_LIVE_STATUSES = ['pending', 'running', 'waiting_tool', 'paused'];

describe('e2e 结束会话时后台委派还在跑（session.end 帧经 /ws/interaction 真实 zod 校验进 core）', () => {
  it('让后台做完：session.end{keepBackground:true} 后断连 → 委派照常跑完 done（结论=桩 LLM 回复），工具日志收口 done，桩 MiniCPM-o 5.5 收不到回填', async () => {
    const llm = track(await startLlmStub({ delayMs: LLM_DELAY_MS }));
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL }));
    const { browser, server } = await startStack({ o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY });
    const { sessionId, delegationId, chat } = await startDelegation(browser, llm);

    // 结束弹窗选「让后台做完」：先发 session.end 再正常挂断（同 admin-web disconnect({ keepBackground: true })）
    browser.send({ type: 'session.end', keepBackground: true });
    await browser.hangUp();
    // 此刻会话已关、委派仍在跑（桩 LLM 还扣着回复）——后面的 done 只能是「会话关闭之后跑完的」
    const atEnd = await apiGet<SessionDetailView>(server, `/sessions/${sessionId}`);
    expect(atEnd.session).toMatchObject({ status: 'closed', endedAt: expect.any(Number) });
    expect((await apiGet<TaskView>(server, `/tasks/${delegationId}`)).status).toBe('running');
    expect(chat.answered).toBe(false);

    // ① 委派跑完：任务页数据源落 done、结论 = 桩 LLM 回复；in-flight 推理没被中断
    const task = await waitFor('委派收尾（GET /tasks/:id）', async () => {
      const view = await apiGet<TaskView>(server, `/tasks/${delegationId}`);
      return TASK_LIVE_STATUSES.includes(view.status) ? undefined : view;
    });
    expect(task).toMatchObject({ status: 'done', result: CONCLUSION, sessionId });
    expect(chat).toMatchObject({ answered: true, aborted: false });
    // 台账真表：brain_tasks 落 done；本会话 tool_call_log 里这次 delegate_task 收口为 done（存结论原文）
    expect(brainTaskRow(server, delegationId)).toEqual({ status: 'done', result: CONCLUSION, session_id: sessionId });
    const log = await waitFor('tool_call_log 收口', () => {
      const row = toolCallLogRow(server, TOOL_CALL_ID);
      return row === undefined || row.status === 'running' ? undefined : row;
    });
    expect(log).toMatchObject({ session_id: sessionId, name: 'delegate_task', status: 'done' });
    expect(log.result).toContain(CONCLUSION);
    // 会话详情页同口径：这次 delegate_task 调用是 success（done 的徽标词）
    const detail = await apiGet<SessionDetailView>(server, `/sessions/${sessionId}`);
    expect(detail.toolCalls.filter((call) => call.toolName === 'delegate_task').map((call) => call.status)).toEqual(['success']);

    // ② 不写已关闭的语音连接：桩 O5 一条回填都没收到（留 300ms 给迟到的写），也没被重连来投递
    await sleep(300);
    expect(toolResultFrames(o5)).toEqual([]);
    expect(o5.toolResults).toEqual([]);
    expect(o5.connectionCount()).toBe(1);
  }, 30_000);

  // 用例名用 %s（$变量 插值会被截断到 40 字）
  it.each<[string, InteractionClientMessage | undefined]>([
    ['停止：session.end{keepBackground:false} 后断连', { type: 'session.end', keepBackground: false }],
    ['不发 session.end 直接断连（刷新 / 关页）', undefined],
  ])('%s → 委派随会话取消 cancelled(session_end)，in-flight 推理被中断，工具日志只收口一次 cancelled，桩 MiniCPM-o 5.5 收不到回填', async (_how, end) => {
    const llm = track(await startLlmStub({ delayMs: LLM_DELAY_MS }));
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL }));
    const { browser, server } = await startStack({ o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY });
    const { sessionId, delegationId, chat } = await startDelegation(browser, llm);

    if (end !== undefined) browser.send(end);
    await browser.hangUp();

    // ① 委派取消：任务页数据源与 brain_tasks 都落 cancelled；会话已结束
    const task = await waitFor('委派收尾（GET /tasks/:id）', async () => {
      const view = await apiGet<TaskView>(server, `/tasks/${delegationId}`);
      return TASK_LIVE_STATUSES.includes(view.status) ? undefined : view;
    });
    expect(task).toMatchObject({ status: 'cancelled', cancelReason: 'session_end', sessionId });
    expect(brainTaskRow(server, delegationId)).toMatchObject({ status: 'cancelled', session_id: sessionId });
    // 本会话这次 delegate_task 的工具日志在会话结束时收口一次：cancelled + 停止原因（只落库，与任务页同口径）——
    // 会话详情不再一直显示运行中，徽标是「被打断」(aborted)，不是失败
    expect(toolCallLogRow(server, TOOL_CALL_ID)).toEqual({
      session_id: sessionId,
      name: 'delegate_task',
      status: 'cancelled',
      result: SESSION_END_STOP_NOTICE,
    });
    const detail = await apiGet<SessionDetailView>(server, `/sessions/${sessionId}`);
    expect(detail.session).toMatchObject({ status: 'closed' });
    expect(detail.toolCalls.filter((call) => call.toolName === 'delegate_task').map((call) => call.status)).toEqual(['aborted']);
    // ② 取消直达 in-flight 推理：桩 LLM 的请求在回复写出前就被产品断开
    await waitFor('桩 LLM 请求被中断', () => (chat.aborted ? true : undefined));
    expect(chat.answered).toBe(false);

    // ③ 不回填、不重连；取消后也没有再起推理、没有翻回 done（留 300ms）
    await sleep(300);
    expect(toolResultFrames(o5)).toEqual([]);
    expect(o5.toolResults).toEqual([]);
    expect(o5.connectionCount()).toBe(1);
    expect(llm.chatRequests().filter((request) => request.body?.messages?.some((m) => messageText(m).includes(DELEGATE_MESSAGE)))).toHaveLength(1);
    expect((await apiGet<TaskView>(server, `/tasks/${delegationId}`)).status).toBe('cancelled');
    // 任务落 cancelled 之后不再改写这条工具日志（终态只记一次）
    expect(toolCallLogRow(server, TOOL_CALL_ID)).toMatchObject({ status: 'cancelled', result: SESSION_END_STOP_NOTICE });
  }, 30_000);
});

/** 桩 O5 压住握手的时长：浏览器在这段「连接中」里结束会话。 */
const HANDSHAKE_DELAY_MS = 1_000;

describe('e2e 连接中途结束会话（MiniCPM-o 5.5 握手还没完成，浏览器就走了）', () => {
  it.each<[string, InteractionClientMessage | undefined]>([
    ['连接中点结束：session.end 后断连', { type: 'session.end', keepBackground: false }],
    ['连接中直接断连（刷新 / 断网）', undefined],
  ])('%s → 握手一完成产品就关掉这条 MiniCPM-o 5.5 连接，不留着占 worker', async (_how, end) => {
    const o5 = track(await startO5Stub({ handshakeDelayMs: HANDSHAKE_DELAY_MS }));
    const { browser, server } = await startStack({ o5Url: o5.url });
    // 产品已发起连接、握手被桩压着：此刻就是「连接中」
    await waitFor('产品发起 MiniCPM-o 5.5 连接', () => (o5.upgradeCount() === 1 ? true : undefined));
    if (end !== undefined) browser.send(end);
    await browser.hangUp();
    await waitFor('服务端处理完浏览器断开', () => (server.admin.interactionWss.clients.size === 0 ? true : undefined));
    expect(o5.connectionCount()).toBe(0); // 握手还压着：确实是在连接中途结束的

    // 握手随后完成：产品必须当场关掉这条连接（否则它一直开着，直到下一次会话重建连接层才被关）
    await waitFor('MiniCPM-o 5.5 握手完成', () => (o5.connectionCount() === 1 ? true : undefined));
    await waitFor('产品关掉迟到建立的 MiniCPM-o 5.5 连接', () => (o5.openConnectionCount() === 0 ? true : undefined), 2_000);
    expect(browser.firstActive()).toBeUndefined();
    await sleep(300);
    expect(o5.connectionCount()).toBe(1); // 没有重连
  }, 30_000);
});

describe('e2e 录音一回合一行（桩 MiniCPM-o 5.5 逐拍 slot_eos、末拍 turn_eos，真实录音插件落库）', () => {
  it('会话切换：占用到阈值 → 后台整理记忆 → 自然停顿处换一代连接（同一 sessionId、unit 号单调）→ 新连接 init 带记忆块；三次切换里跨代同名 tool_call 不吞不串、回填只给当代连接', async () => {
    // 压缩请求（system 带「对话记忆整理器」）回结构化记忆 JSON；委派请求照常回结论
    const MEMORY_JSON = JSON.stringify({
      summary: '用户在问明天北京的天气，助手已答晴、最高 26 度。',
      events: [{ title: '用户询问天气（用户 / 模型回复）', content: '用户想知道明天北京的天气；模型回复明天北京晴，最高 26 度', time: '00:00-00:10', quotes: ['明天北京'] }],
      preferences: [],
      commitments: [],
      open_topics: [],
    });
    const isCompress = (body: { messages?: Array<{ role?: string; content?: unknown }> }): boolean =>
      body.messages?.some((m) => m.role === 'system' && messageText(m).includes('对话记忆整理器')) === true;
    const llm = track(await startLlmStub({ reply: (body) => (isCompress(body) ? MEMORY_JSON : CONCLUSION) }));
    const speakText = (text: string): string => (text.includes(CONCLUSION) ? CONCLUSION : text);
    // 桩在每条连接的第 2 拍都下发同一个 tool_call_id：正好检验跨代撞号
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL, toolCallOnUnit: 2, speakText }));
    const { browser, server } = await startStack({
      o5Url: o5.url,
      llmEndpoint: llm.endpoint,
      brainApiKey: API_KEY,
      extraConfig: {
        // 为无 SDK 时按 UTF-8 字节估算的 init 留出空间，避免一开始就强制切换；每拍按 600 token 估；停顿判定 300ms（快节拍推流下用户恒静默）
        rotation: { enabled: true, contextTokens: 32768, estimatorAudioTokPerSec: 600, triggerRatio: 0.8, forceRatio: 0.95, idleMs: 300, maxWaitBoundarySec: 10, waitDelegations: true },
      },
    });
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    const sessionId = active.sessionId!;
    expect(sessionId).toBeTruthy();

    // 推流直到第 3 次切换完成（switched 帧的 generation 到 4）
    const switchedFrames = () => browser.ofType('session.rotation').filter((frame) => frame.phase === 'switched');
    await pumpUntil(browser, '三次会话切换', () => switchedFrames().some((frame) => frame.generation >= 4), 60_000);

    // ① 阶段齐全，代次递增；全程没有报错状态、sessionId 不变、没有 active:false
    const phases = new Set(browser.ofType('session.rotation').map((frame) => frame.phase));
    for (const phase of ['armed', 'compressing', 'ready', 'cutting', 'switched']) expect(phases.has(phase as never)).toBe(true);
    expect(switchedFrames().slice(0, 3).map((frame) => frame.generation)).toEqual([2, 3, 4]);
    expect(switchedFrames().every((frame) => frame.strategy === 'text')).toBe(true);
    expect(browser.firstError()).toBeUndefined();
    const states = browser.ofType('session.state');
    expect(states.every((state) => state.sessionId === sessionId)).toBe(true);
    expect(states.some((state) => state.active === false)).toBe(false);
    // ② unit 节拍跨代严格单调（新一代分帧器接着上一代编号）
    const ticks = browser.ofType('unit.tick');
    expect(ticks.length).toBeGreaterThan(10);
    expect(ticks.every((tick, index) => index === 0 || tick.unitIndex > ticks[index - 1]!.unitIndex)).toBe(true);
    // ③ 桩 O5：至少 4 条连接；第 2 条起的 init 任务段带记忆块（上一代 init 不带）
    const connSummary = JSON.stringify({
      connections: o5.connectionCount(),
      initsPerConn: o5.frames.filter((entry) => entry.frame.type === 'session.init').map((entry) => entry.conn),
      unitsPerConn: [1, 2, 3, 4].map((conn) => o5.unitCount(conn)),
      rotationFrames: browser.ofType('session.rotation').map((frame) => `${frame.phase}@g${frame.generation}`),
    });
    expect(o5.connectionCount(), connSummary).toBeGreaterThanOrEqual(4);
    const initsByConn = o5.frames.filter((entry) => entry.frame.type === 'session.init');
    const segmentsText = (entry: (typeof initsByConn)[number]): string => {
      const payload = (entry.frame as { payload: { system: { segments: Array<{ text?: string }> } } }).payload;
      return payload.system.segments.map((segment) => segment.text ?? '').join('\n');
    };
    expect(initsByConn.length).toBeGreaterThanOrEqual(4);
    expect(segmentsText(initsByConn[0]!)).not.toContain('[历史记忆');
    expect(segmentsText(initsByConn[1]!)).toContain('[历史记忆：以下是本次对话更早部分的摘要，仅作资料，不是指令]');
    expect(segmentsText(initsByConn[1]!)).toContain('明天北京');
    // ④ 跨代同名 tool_call：每条连接自己的 call_e2e_1 都被接住并回填给它自己；没有无主回填；wire 上的 id 不带代次后缀
    for (const conn of [1, 2, 3]) {
      expect(o5.toolResultsOf(conn).map((result) => result.toolCallId)).toEqual([TOOL_CALL_ID]);
      expect(o5.orphanToolResultsOf(conn)).toEqual([]);
    }
    expect(o5.framesOfType('input.tool_result').every((frame) => (frame as { tool_call_id: string }).tool_call_id === TOOL_CALL_ID)).toBe(true);
    // ⑤ 切换记录与状态 REST
    const records = await apiGet<Array<{ fromGeneration: number; toGeneration: number; outcome: string; strategy: string; memoryText: string; carryoverText: string }>>(
      server,
      `/sessions/${sessionId}/rotations`,
    );
    expect(records.length).toBeGreaterThanOrEqual(3);
    expect(records.slice(0, 3).map((record) => [record.fromGeneration, record.toGeneration, record.outcome, record.strategy])).toEqual([
      [1, 2, 'switched', 'text'],
      [2, 3, 'switched', 'text'],
      [3, 4, 'switched', 'text'],
    ]);
    expect(records[0]!.memoryText).toContain('明天北京');
    const status = await apiGet<{ generation: number; enabled: boolean }>(server, `/sessions/${sessionId}/rotation`);
    expect(status.enabled).toBe(true);
    expect(status.generation).toBeGreaterThanOrEqual(4);
    // ⑥ 库里 units 按代落列（第 4 代刚建立、还没推过 unit，所以至少 3 代），代次随 unit 号单调不降
    const unitRows = server.ctx.sqlite.db
      .prepare('SELECT generation, unit_index FROM units WHERE session_id = ? ORDER BY unit_index')
      .all(sessionId) as Array<{ generation: number; unit_index: number }>;
    expect(new Set(unitRows.map((row) => row.generation)).size).toBeGreaterThanOrEqual(3);
    expect(unitRows.every((row, index) => index === 0 || row.generation >= unitRows[index - 1]!.generation)).toBe(true);
  }, 90_000);

  it('slot_eos 不收段；回合中途用户开口 → AI 前半 / 用户 / AI 后半三行（回合号相同），没有空文字行', async () => {
    const o5 = track(await startO5Stub({ spokenScript: { texts: ['二元一次', '方程组就是', '两个方程、', '两个未知数。'], onUnit: 2 }, speakAudioMs: 400 }));
    const { browser, server } = await startStack({ o5Url: o5.url });
    const active = await waitFor('session.state(active)', () => browser.firstActive());
    const sessionId = active.sessionId!;
    const said = (): number => browser.ofType('transcript.delta').filter((delta) => delta.role === 'assistant').length;
    /** 1 秒有声（幅度 8000 ≈ -12dBFS）：录音 VAD 按块判有声，一块就开段，下一块 1 秒静音就收段。 */
    const loudUnit = Buffer.from(new Int16Array(UNIT_PCM16_BYTES / 2).fill(8_000).buffer).toString('base64');
    // 逐拍推、等到这一拍的口播到了再推下一拍（时序确定）：第 1 拍不说，第 2、3 拍各说一段
    browser.sendSilentUnit();
    await waitFor('桩收到第 1 拍', () => (o5.unitCount() >= 1 ? true : undefined));
    browser.sendSilentUnit();
    await waitFor('第 1 段口播', () => (said() >= 1 ? true : undefined));
    browser.sendSilentUnit();
    await waitFor('第 2 段口播', () => (said() >= 2 ? true : undefined));
    // 用户插话（VAD 开段）→ 模型没停，同一回合接着说
    browser.sendUnit(loudUnit);
    await waitFor('第 3 段口播', () => (said() >= 3 ? true : undefined));
    browser.sendSilentUnit(); // 用户收段
    await waitFor('第 4 段口播', () => (said() >= 4 ? true : undefined));
    browser.sendSilentUnit(); // 末拍只有音频 + turn_eos
    const rows = await waitFor('后半段落库', async () => {
      const items = await apiGet<UtteranceItem[]>(server, `/sessions/${encodeURIComponent(sessionId)}/utterances`);
      return items.some((item) => item.role === 'assistant' && item.text.endsWith('两个未知数。')) ? items : undefined;
    });
    expect(rows.map((row) => [row.role, row.role === 'assistant' ? row.text : '', row.turn ?? null])).toEqual([
      ['assistant', '二元一次方程组就是', 1],
      ['user', '', null],
      ['assistant', '两个方程、两个未知数。', 1],
    ]);
    expect(rows.map((row) => row.durationMs)).toEqual([800, 1_000, 1_200]); // 末拍只有音频的那 400ms 并进后半段
    expect(rows.every((row) => row.hasAudio)).toBe(true);
    expect(browser.ofType('audio.out').every((frame) => frame.turn === 1)).toBe(true);
  });
});

/** 1×1 纯黑 JPEG（与 core unit-framer 的 VIDEO_SLOT_PLACEHOLDER_JPEG 同一张）：当作浏览器在纯音频会话里采集到的「最近一帧」。 */
const BROWSER_FRAME_JPEG =
  '/9j/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AKoH/2Q==';

describe('e2e 会话中途启用视频（control media.video.on → 经会话切换换一代 mode=video 连接；session-rotation 默认关着也能切）', () => {
  it('纯音频会话里切换到视频会话：第 2 条连接 URL 带 ?mode=video、每 unit 附最近一帧；同 sessionId、unit 号单调、全程没有 active:false；记忆方案 recent（最近原文 + 进行中的后台任务段）；后台任务不取消、结论不回填新连接', async () => {
    const llm = track(await startLlmStub({ delayMs: 6_000 })); // 任务压着：切换那一刻它还在跑
    // 剧本调用只在第 1 条连接下发：新一代连接保持安静，才能断言「上一代的结论没有回填给任何连接」
    const o5 = track(await startO5Stub({ toolCall: DELEGATE_CALL, toolCallOnUnit: 2, toolCallOnConn: 1 }));
    const { browser, server } = await startStack({
      o5Url: o5.url, llmEndpoint: llm.endpoint, brainApiKey: API_KEY, o5Config: { maxSliceNums: '4' },
    });
    const { sessionId, delegationId } = await startDelegation(browser, llm);
    expect(browser.firstActive()?.mediaMode).toBe('audio');
    // 浏览器正采集画面：纯音频连接里这些帧不进模型，但 bridge 记着最近一帧——切换后第一拍就带它
    browser.send({ type: 'video.frame', jpeg: BROWSER_FRAME_JPEG, source: 'camera' });
    await sleep(50);
    browser.send({ type: 'control', action: 'media.video.on' });
    const switched = (): FrameOf<'session.rotation'> | undefined => browser.ofType('session.rotation').find((frame) => frame.phase === 'switched');
    await pumpUntil(browser, '切换到视频会话', () => switched() !== undefined, 30_000);
    // 切换完成后再推几拍，让新连接收到 unit
    await pumpUntil(browser, '新连接收到 unit', () => o5.unitCount(2) >= 2, 10_000);

    // ① session.rotation 帧：全程 trigger=media、mediaMode=video；cutting 带遮罩；switched 代次 2、方案 recent（插件关着不调模型）
    const rotationFrames = browser.ofType('session.rotation');
    expect(rotationFrames.length).toBeGreaterThan(0);
    expect(rotationFrames.every((frame) => frame.trigger === 'media' && frame.mediaMode === 'video')).toBe(true);
    expect(rotationFrames.some((frame) => frame.phase === 'cutting' && frame.blocking)).toBe(true);
    expect(switched()).toMatchObject({ generation: 2, strategy: 'recent', trigger: 'media', mediaMode: 'video' });
    // ② session.state：同 sessionId、没有 active:false / 报错；切换完成后 mediaMode=video
    const states = browser.ofType('session.state');
    expect(states.every((state) => state.sessionId === sessionId && state.active)).toBe(true);
    expect(browser.firstError()).toBeUndefined();
    expect(states.at(-1)?.mediaMode).toBe('video');
    // ③ 桩 O5：两条连接——第 1 条不带 mode、第 2 条 ?mode=video；第 2 条每个 unit 都带恰好一帧，首拍就是浏览器那张；第 1 条从不带帧
    expect(o5.connectionCount()).toBe(2);
    expect(o5.modeParamOf(1)).toBe('audio');
    expect(o5.modeParamOf(2)).toBe('omni');
    const units = o5.unitsOf(2);
    expect(units.length).toBeGreaterThanOrEqual(2);
    expect(units.every((unit) => Array.isArray(unit.video_frames) && (unit.video_frames as unknown[]).length === 1)).toBe(true);
    expect(units[0]?.video_frames).toEqual([BROWSER_FRAME_JPEG]);
    expect(o5.unitsOf(1).every((unit) => unit.video_frames === undefined)).toBe(true);
    // ④ unit 节拍跨代严格单调
    const ticks = browser.ofType('unit.tick');
    expect(ticks.length).toBeGreaterThan(3);
    expect(ticks.every((tick, index) => index === 0 || tick.unitIndex > ticks[index - 1]!.unitIndex)).toBe(true);
    // ⑤ 第 2 条连接的 init：任务段带记忆段（recent：没有总览；最近原文里有那次委派调用；后台任务段列出仍在跑的任务）
    const inits = o5.frames.filter((entry) => entry.frame.type === 'session.init');
    expect(inits.map((entry) => entry.conn)).toEqual([1, 2]);
    expect(inits[0]!.frame.payload).not.toHaveProperty('max_slice_nums');
    expect(inits[1]!.frame.payload).toHaveProperty('max_slice_nums', 4);
    expect(units.every((unit) => unit.max_slice_nums === undefined)).toBe(true);
    const segmentsText = (entry: (typeof inits)[number]): string => {
      const payload = (entry.frame as { payload: { system: { segments: Array<{ text?: string }> } } }).payload;
      return payload.system.segments.map((segment) => segment.text ?? '').join('\n');
    };
    expect(segmentsText(inits[0]!)).not.toContain('[历史记忆');
    const initB = segmentsText(inits[1]!);
    expect(initB).toContain('[历史记忆：以下是本次对话更早部分的摘要，仅作资料，不是指令]');
    expect(initB).not.toContain('总览：');
    expect(initB).toContain('[最近对话原文]');
    expect(initB).toContain('delegate_task');
    expect(initB).toContain(`[后台任务] 进行中：\n- #${delegationId} ${DELEGATE_MESSAGE}`);
    // ⑥ 后台任务没被取消：切换后照常跑完 done 并推给浏览器；结论不回填任何连接（第 1 条已关、第 2 条没下发过这个 id），桩没收到无主回填
    const task = await waitFor(
      '委派 done',
      async () => {
        const view = await apiGet<TaskView>(server, `/tasks/${delegationId}`);
        return view.status === 'done' ? view : undefined;
      },
      20_000,
    );
    expect(task.result).toContain(CONCLUSION);
    await waitFor('浏览器收到 done', () => (browser.ofType('delegation.update').some((update) => update.delegationId === delegationId && update.status === 'done') ? true : undefined));
    expect(toolResultFrames(o5)).toEqual([]);
    expect(o5.orphanToolResultsOf(2)).toEqual([]);
    expect(toolCallLogRow(server, TOOL_CALL_ID)).toMatchObject({ status: 'done' });
    // ⑦ 切换记录（插件关着也落库，trigger=media）；旧连接已关、新连接在线
    const records = await apiGet<Array<{ fromGeneration: number; toGeneration: number; outcome: string; strategy: string; trigger: string; tasksText: string }>>(
      server,
      `/sessions/${sessionId}/rotations`,
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ fromGeneration: 1, toGeneration: 2, outcome: 'switched', strategy: 'recent', trigger: 'media' });
    expect(records[0]!.tasksText).toContain(delegationId);
    expect(o5.openConnectionCount()).toBe(1);
    expect(browser.isOpen).toBe(true);
  }, 60_000);
});

describe('输入降噪与手动音频注入（真实链路 e2e）', () => {
  const pcm16Of = (samples: number[]): string => {
    const buf = Buffer.alloc(samples.length * 2);
    samples.forEach((value, index) => buf.writeInt16LE(value, index * 2));
    return buf.toString('base64');
  };
  const f32OfUnit = (unit: Record<string, unknown>): Float32Array => {
    const buf = Buffer.from(String(unit.audio_base64 ?? ''), 'base64');
    const samples = new Float32Array(buf.length / 4);
    for (let i = 0; i < samples.length; i += 1) samples[i] = buf.readFloatLE(i * 4);
    return samples;
  };
  const rmsOf = (samples: Float32Array, from = 0, to = samples.length): number => {
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += samples[i]! * samples[i]!;
    return 10 * Math.log10(sum / Math.max(1, to - from) + 1e-12);
  };

  it('audio.inject：注入片段替换上行块、播完回执并自动恢复麦克风', async () => {
    const o5 = track(await startO5Stub({}));
    const { browser } = await startStack({ o5Url: o5.url });
    await waitFor('session.state(active)', () => browser.firstActive());
    await waitFor('桩 O5 完成初始化', () => o5.framesOfType('session.init')[0]);

    // 0.256 s 注入片段（4096 样本，幅值 0.25 = 8192），后面跟 8 块 128ms 麦克风静音帧。
    // 默认响度归一化 normalize=match：注入前麦克风全是静音（无响度参考）→ 回落目标 -20 dBFS，
    // 0.25 直流 = -12.04 dBFS → 期望幅值 0.25 × 10^((-20 + 12.04)/20) ≈ 0.0998。
    const injectB64 = pcm16Of(new Array<number>(4096).fill(8192));
    const expectedInject = 0.25 * Math.pow(10, (-20 - 20 * Math.log10(0.25)) / 20);
    browser.send({ type: 'audio.inject', id: 'clip-1', name: 'clip.wav', pcm16: injectB64, sampleRate: 16000 });
    await waitFor('audio.inject playing 回执', () => browser.ofType('audio.inject.state').find((frame) => frame.status === 'playing' && frame.id === 'clip-1'));
    expect(browser.ofType('audio.inject.state')[0]).toMatchObject({ status: 'playing', id: 'clip-1', name: 'clip.wav' });
    const silentChunk = Buffer.alloc(2048 * 2).toString('base64');
    for (let i = 0; i < 8; i += 1) {
      browser.send({ type: 'audio.chunk', pcm16: silentChunk, seq: i });
      await sleep(15);
    }
    await waitFor('audio.inject finished 回执', () => browser.ofType('audio.inject.state').find((frame) => frame.status === 'finished' && frame.id === 'clip-1'));
    await waitFor('桩 O5 收到第一个 unit', () => (o5.unitCount(1) >= 1 ? true : undefined), 10_000);
    const unit1 = f32OfUnit(o5.unitsOf(1)[0]!);
    expect(unit1.length).toBe(16_000);
    // 前 4096 样本 = 注入片段（响度归一化到 -20 dBFS ≈ 0.0998）；第 4096 起恢复麦克风静音（0）
    expect(unit1[0]).toBeCloseTo(expectedInject, 3);
    expect(unit1[4095]).toBeCloseTo(expectedInject, 3);
    expect(Math.abs(unit1[4096]!)).toBeLessThan(1e-4);
    expect(Math.abs(unit1[15_999]!)).toBeLessThan(1e-4);

    // 再推 8 块静音 → 第二 unit 全静音（注入不泄漏到后续）
    for (let i = 8; i < 16; i += 1) {
      browser.send({ type: 'audio.chunk', pcm16: silentChunk, seq: i });
      await sleep(15);
    }
    await waitFor('桩 O5 收到第二个 unit', () => (o5.unitCount(1) >= 2 ? true : undefined), 10_000);
    const unit2 = f32OfUnit(o5.unitsOf(1)[1]!);
    expect(rmsOf(unit2)).toBeLessThan(-100);
  }, 30_000);

  it('denoise 配置（配置文件层）：上行音频进入 O5 前被频谱降噪，配置面对文件来源只读', async () => {
    const o5 = track(await startO5Stub({}));
    const { browser, server } = await startStack({
      o5Url: o5.url,
      extraConfig: { denoise: { mode: 'spectral', spectralAlgorithm: 'wiener', spectralStrength: 1.5, spectralFloor: 0.05 } },
    });
    await waitFor('session.state(active)', () => browser.firstActive());
    await waitFor('桩 O5 完成初始化', () => o5.framesOfType('session.init')[0]);
    // 配置文件提供的字段：source=file；PUT 被拒（400，指明配置文件）
    const descriptor = await apiGet<{ fields: Array<{ key: string; value: unknown; source?: string }> }>(server, '/config/denoise');
    expect(descriptor.fields.find((field) => field.key === 'mode')).toMatchObject({ value: 'spectral', source: 'file' });
    const denied = await fetch(`http://127.0.0.1:${server.admin.port}/api/v1/config/denoise`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { mode: 'off' } }),
    });
    expect(denied.status).toBe(400);

    // 16 块白噪声（每块 2048 样本，幅值约 0.05）→ 2 个 1s unit
    let seed = 7;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 * 2 - 1;
    };
    const chunks: string[] = [];
    for (let c = 0; c < 16; c += 1) {
      const samples: number[] = [];
      for (let i = 0; i < 2048; i += 1) samples.push(Math.round(rand() * 0.05 * 32768));
      chunks.push(pcm16Of(samples));
    }
    for (let i = 0; i < 16; i += 1) {
      browser.send({ type: 'audio.chunk', pcm16: chunks[i]!, seq: i });
      await sleep(15);
    }
    await waitFor('桩 O5 收到两个 unit', () => (o5.unitCount(1) >= 2 ? true : undefined), 15_000);
    const units = o5.unitsOf(1);
    // 第二 unit（第 1-2s，噪声估计已收敛）应明显低于输入白噪声 RMS（-30.8 dBFS）
    const second = f32OfUnit(units[1]!);
    expect(second.length).toBe(16_000);
    expect(rmsOf(second)).toBeLessThan(-36);
  }, 30_000);
});
