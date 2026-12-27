/**
 * interaction-bridge（主干接线 CoreBridge）单测：
 * - 只有真实链路：未配置端点 → session.state{errorKind:'unconfigured'}，不发起连接、不回落；
 * - 控制消息语义：mute 照拍（lane=muted，unit 不停）、interrupt 即时
 *   （session.state.interrupted 立即下发 + 下一片段 force_listen + 下一拍打标）；
 * - 下行翻译：spoken.delta → transcript.delta，lane 状态机 listen/speak/tool_call；
 * - 委派闭环：o5 tool_call(delegate_task) → brain(测试注入的确定性 LLM) → tool_result 回填 +
 *   delegation.update running/done；
 * - 持久化：units（session_id/unit_index/lane/interrupted）、tool_call_log
 *   （tool名/参数摘要/状态/耗时/session）、brain_tasks（委派状态历史）落库断言；
 * - 优雅报错：后端连不上 → session.state 带真实原因 + errorKind:'unreachable'，不崩。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import {
  CARD_TYPES,
  OUTPUT_SAMPLE_RATE,
  UNIT_PCM16_BYTES,
  type InteractionServerMessage,
  type O5ClientEvent,
} from '@cpmo/protocol';
import examplesDocument from '../../protocol/test-fixtures/show-card-v2-examples.json';
import { CONTENT_BLOCK_AUTO_SHOW_MAX, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { METRIC_KIND } from '@cpmo/protocol';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import * as perceptionPlugin from '../src/plugins/perception';
import * as recordingPlugin from '../src/plugins/recording';
import * as asrPlugin from '../src/plugins/asr';
import * as photoAlbumPlugin from '../src/plugins/photo-album';
import * as sessionTranscriptPlugin from '../src/plugins/session-transcript';
import * as foregroundMemoryPlugin from '../src/plugins/foreground-memory';
import { fakeEngine, fakeStreamingEngine, installFakeModel } from './fixtures/asr-harness';
import { pcm16ToFloat32Base64 } from '../src/plugins/o5-adapter/pcm';
import { VIDEO_SLOT_PLACEHOLDER_JPEG } from '../src/plugins/o5-adapter/unit-framer';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { createInteractionBridgeGateway } from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';
import { CLAIMED_ACTION_NUDGE_PREFIX } from '../src/plugins/brain/claimed-actions';
import type { FaceEngine, FaceObservation, KwsEngine, KwsEngineOptions } from '../src/plugins/perception';

const contexts: Context[] = [];
/** 测试用「已配置」端点（连接函数由测试注入，永远不会真连这个地址）。 */
const TEST_ENDPOINT = 'ws://o5.invalid/v1/realtime';
const tempDirs: string[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 轮询等待条件成立（委派闭环为异步链）。 */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 测试替身：确定性 LLM，直接给一句话结论（无工具调用）。 */
const stubLlm: LlmClient = {
  chat: async () => ({ content: '明天北京晴，适合出门。', toolCalls: [] }),
};

interface TestHarness {
  ctx: Context;
  messages: InteractionServerMessage[];
  outbound: O5ClientEvent[];
  duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
}

async function createHarness(
  options: {
    connectFails?: boolean;
    /** 注入的连接函数（缺省立即完成握手）：挂起它可模拟「握手续体还没跑」时下行帧已到达。 */
    connect?: () => Promise<void>;
    /** o5-adapter.backendWsUrl（缺省给一个占位地址表示「已配置」；连接由测试注入，不会真连）。 */
    endpoint?: string;
    perception?: perceptionPlugin.PerceptionPluginConfig;
    /** 录音插件注入（对话音频落库旁路测试用）。 */
    recording?: recordingPlugin.RecordingPluginConfig;
    /** 语音转写插件注入（两遍式临时字 / 定稿下行测试用；装在录音之前）。 */
    asr?: asrPlugin.AsrPluginConfig;
    /** session.start 的会话级视频意图（undefined=不携带，回落配置）。 */
    video?: boolean;
    visualProfile?: 'balanced' | 'detail';
    beforePlanFrame?: string;
    /** o5-adapter.mediaMode 配置值（意图优先级测试用）。 */
    configMediaMode?: 'audio' | 'video';
    /** 是否给前台模型暴露 calculate。未指定时使用配置默认值。 */
    calculateEnabled?: boolean;
    /** 是否给前台模型暴露定位/时间工具。 */
    locationEnabled?: boolean;
    timeEnabled?: boolean;
    cardEventEnabled?: boolean;
    liveToolUpdateEnabled?: boolean;
    /** 大段内容卡片总闸（show_card 承接 block 展示）；缺省用配置默认值（关）。 */
    contentBlockEnabled?: boolean;
    /** interaction.contentBlockAutoShow（内容卡片随结论自动展示）；缺省用配置默认值（开）。 */
    contentBlockAutoShow?: boolean;
    dialect?: 'semantic-v5';
    /** o5-adapter.standaloneEnabled（缺省用产品默认 = 开）。 */
    standaloneEnabled?: boolean;
    frontendTextMaxChars?: number;
    timezone?: string;
    locale?: string;
    utcOffsetMinutes?: number;
    shareFullTextWithBackground?: boolean;
    llm?: LlmClient;
    /** 动态工具目录；提供时装配 tool-registry，供当前会话热发布测试。 */
    dynamicDir?: string;
    /** 照片库目录；提供时装配 photo-album（take_photo 落盘测试用）。 */
    photoRoot?: string;
    /** o5-adapter.photoEnabled（take_photo 开关，缺省用配置默认值 = 关）。 */
    photoEnabled?: boolean;
    /** 提供时装配 session-transcript + foreground-memory（照片进入记忆测试用；不启动压缩时钟）。 */
    foregroundMemory?: foregroundMemoryPlugin.ForegroundMemoryOptions;
  } = {},
): Promise<TestHarness> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.endpoint ?? TEST_ENDPOINT);
  if (options.configMediaMode !== undefined) {
    ctx.configCenter.set('o5-adapter', 'mediaMode', options.configMediaMode);
  }
  if (options.calculateEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'calculateEnabled', options.calculateEnabled);
  }
  if (options.locationEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'locationEnabled', options.locationEnabled);
  }
  if (options.timeEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'timeEnabled', options.timeEnabled);
  }
  if (options.cardEventEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'cardEventEnabled', options.cardEventEnabled);
  }
  if (options.liveToolUpdateEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'liveToolUpdateEnabled', options.liveToolUpdateEnabled);
  }
  if (options.contentBlockEnabled !== undefined) {
    ctx.configCenter.set('o5-adapter', 'contentBlockEnabled', options.contentBlockEnabled);
  }
  if (options.dialect !== undefined) ctx.configCenter.set('o5-adapter', 'dialect', options.dialect);
  if (options.standaloneEnabled !== undefined) ctx.configCenter.set('o5-adapter', 'standaloneEnabled', options.standaloneEnabled);
  if (options.photoEnabled !== undefined) ctx.configCenter.set('o5-adapter', 'photoEnabled', options.photoEnabled);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: options.llm ?? stubLlm });
  if (options.dynamicDir !== undefined) {
    ctx.plugin(toolRegistryPlugin, { dynamicDir: options.dynamicDir, watch: false });
  }
  if (options.perception !== undefined) ctx.plugin(perceptionPlugin, options.perception);
  if (options.asr !== undefined) ctx.plugin(asrPlugin, options.asr);
  if (options.recording !== undefined) ctx.plugin(recordingPlugin, options.recording);
  if (options.photoRoot !== undefined) ctx.plugin(photoAlbumPlugin, { root: options.photoRoot });
  if (options.foregroundMemory !== undefined) {
    ctx.plugin(sessionTranscriptPlugin);
    ctx.plugin(foregroundMemoryPlugin, { autoStart: false, ...options.foregroundMemory });
  }
  ctx.plugin(bridgePlugin, {
    connect: options.connectFails
      ? async () => {
          throw new Error('ECONNREFUSED 127.0.0.1:9000');
        }
      : (options.connect ?? (async () => {})),
  });
  await tick();
  if (!ctx.interactionBridge || !ctx.o5 || !ctx.brain) throw new Error('plugins failed to load');
  if (options.frontendTextMaxChars !== undefined) {
    ctx.configCenter.set('interaction', 'frontendTextMaxChars', options.frontendTextMaxChars);
  }
  if (options.contentBlockAutoShow !== undefined) {
    ctx.configCenter.set('interaction', 'contentBlockAutoShow', options.contentBlockAutoShow);
  }
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({
    type: 'session.start',
    options: {
      muteOnConnect: false,
      ...(options.video !== undefined ? { video: options.video } : {}),
      ...(options.visualProfile ? { visualProfile: options.visualProfile } : {}),
      ...(options.timezone !== undefined ? { timezone: options.timezone } : {}),
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
      ...(options.utcOffsetMinutes !== undefined ? { utcOffsetMinutes: options.utcOffsetMinutes } : {}),
      ...(options.shareFullTextWithBackground !== undefined
        ? { shareFullTextWithBackground: options.shareFullTextWithBackground }
        : {}),
    },
  });
  await tick();
  await tick();
  if (options.beforePlanFrame) {
    duplex.handleClientMessage({ type: 'video.frame', jpeg: options.beforePlanFrame, source: 'camera' });
  }
  if (options.visualProfile && options.video) {
    await waitFor(() => lastState(messages)?.active === true);
  }
  // resetTransport 在 session.start 内重建了 ws，此处再挂上行观测
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
  return { ctx, messages, outbound, duplex };
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const silenceChunk = () => Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');

function showCardArgs(type: (typeof CARD_TYPES)[number]): string {
  const example = examplesDocument.examples.find((item) => item.card.type === type);
  if (example === undefined) throw new Error(`missing show_card fixture: ${type}`);
  return JSON.stringify({ card: example.card });
}

const lastState = (messages: InteractionServerMessage[]) =>
  [...messages].reverse().find((m) => m.type === 'session.state') as
    | Extract<InteractionServerMessage, { type: 'session.state' }>
    | undefined;

/** 任务正文去掉尾注（运行时上下文 / 会话便签挂在 uncached tail，见 composeTaskUserContent）后的用户请求本身。 */
const taskRequestOf = (content: string | undefined): string | undefined =>
  content?.split(/\n\n(?=\[会话运行时上下文\]|\[后台笔记\])/)[0];

const ticks = (messages: InteractionServerMessage[]) =>
  messages.filter((m) => m.type === 'unit.tick') as Array<Extract<InteractionServerMessage, { type: 'unit.tick' }>>;

describe('interaction-bridge', () => {
  it('未配置模型端点：session.start 直接报「语音模型未配置」（errorKind=unconfigured），不发起连接、不回落', async () => {
    let connectCalls = 0;
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.plugin(metricsPlugin);
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(brainPlugin, { llm: stubLlm });
    ctx.plugin(bridgePlugin, {
      connect: async () => {
        connectCalls += 1;
      },
    });
    await tick();
    contexts.push(ctx);
    // 默认值即「未配置」：端点留空
    expect(ctx.o5.config.backendWsUrl).toBe('');
    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    const state = lastState(messages);
    expect(state?.active).toBe(false);
    expect(state?.errorKind).toBe('unconfigured');
    expect(state?.error).toContain('语音模型未配置');
    expect(connectCalls).toBe(0);
    // 没有任何模拟帧：不出 unit.tick / transcript / audio
    expect(messages.filter((message) => message.type !== 'session.state')).toEqual([]);
    duplex.stop();
  });

  it('gateway 只暴露真实回路：没有 mode / 模拟录制旁路', async () => {
    const harness = await createHarness();
    const gateway = createInteractionBridgeGateway(harness.ctx.interactionBridge) as unknown as Record<string, unknown>;
    expect(gateway.mode).toBeUndefined();
    expect(gateway.createMockRecorder).toBeUndefined();
    expect(typeof gateway.createDuplex).toBe('function');
  });

  it('前台目录与提示词预览使用最终工具集和 description override', async () => {
    const harness = await createHarness();
    harness.ctx.configCenter.set('tools', 'descriptionOverrides', { web_search: '自定义联网提示词' });
    harness.ctx.configCenter.set('tools', 'switchOverrides', {
      show_card: { frontend: false, background: true, skill: true },
    });
    const gateway = createInteractionBridgeGateway(harness.ctx.interactionBridge);
    const catalog = gateway.listForegroundTools();
    expect(catalog.find((tool) => tool.name === 'web_search')?.description).toBe('自定义联网提示词');
    expect(catalog.find((tool) => tool.name === 'show_card')?.enabled).toBe(false);
    expect(catalog.find((tool) => tool.name === 'get_current_time')?.enabled).toBe(true);
    expect(catalog.find((tool) => tool.name === 'card_event')?.enabled).toBe(true);

    const preview = gateway.previewForegroundPrompt({
      timezone: 'Asia/Shanghai',
      locale: 'zh-CN',
      utcOffsetMinutes: 480,
    });
    expect(preview.enabledTools).not.toContain('show_card');
    expect(preview.generatedToolHints).not.toContain('show_card');
    expect(preview.enabledTools).toContain('web_search');
    expect(preview.variables.find((item) => item.name === 'timezone')?.value).toBe('Asia/Shanghai');
    expect(preview.finalTaskPrompt.match(/\[会话运行时上下文\]/g)).toHaveLength(1);
    expect(preview.generatedToolHints).toContain('当前启用工具路由（优先遵守）');
    expect(preview.finalTaskPrompt.lastIndexOf('直接用 calculate')).toBeGreaterThan(
      preview.finalTaskPrompt.indexOf('委派纪律'),
    );
  });

  it('动态工具发布实时注入当前会话，并可立即按新工具名执行和回填', async () => {
    const dynamicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-live-tools-'));
    tempDirs.push(dynamicDir);
    const toolDir = path.join(dynamicDir, 'live-echo');
    fs.mkdirSync(toolDir, { recursive: true });
    fs.writeFileSync(
      path.join(toolDir, 'manifest.json'),
      JSON.stringify({
        name: 'live_echo',
        description: '当前会话动态回显',
        paramsSchema: {
          type: 'object',
          properties: { message: { type: 'string' } },
          required: ['message'],
        },
        kind: 'node',
        entry: 'entry.mjs',
        risk: 'low',
      }),
    );
    fs.writeFileSync(
      path.join(toolDir, 'entry.mjs'),
      'let raw=""; process.stdin.setEncoding("utf8"); for await (const chunk of process.stdin) raw += chunk; process.stdout.write("live:" + JSON.parse(raw).message);',
    );

    const harness = await createHarness({ dynamicDir, liveToolUpdateEnabled: true });
    expect(harness.ctx.toolRegistry.approve('live_echo')).toBe(true);
    harness.ctx.toolRegistry.setSwitches('live_echo', { frontend: true, background: true, skill: true });

    const update = harness.outbound.find(
      (event): event is Extract<O5ClientEvent, { type: 'input.tool_definition' }> =>
        event.type === 'input.tool_definition' && event.action === 'upsert',
    );
    expect(update?.tool.function).toMatchObject({ name: 'live_echo', description: '当前会话动态回显' });

    harness.ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_live_echo',
      name: 'live_echo',
      args_raw: JSON.stringify({ message: '你好' }),
    });
    await waitFor(() =>
      harness.outbound.some(
        (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_live_echo',
      ),
    );
    const result = harness.outbound.find(
      (event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> =>
        event.type === 'input.tool_result' && event.tool_call_id === 'tc_live_echo',
    );
    expect(result?.result).toBe('live:你好');

    harness.ctx.toolRegistry.setSwitches('live_echo', { frontend: false, background: true, skill: true });
    expect(
      harness.outbound.some(
        (event) => event.type === 'input.tool_definition' && event.action === 'remove',
      ),
    ).toBe(true);
  });

  it('session.start：会话建立（session.state active、无错误 + task-session 落库）', async () => {
    const { ctx, messages } = await createHarness();
    const state = lastState(messages);
    expect(state?.active).toBe(true);
    expect(state?.error).toBeUndefined();
    expect(state?.errorKind).toBeUndefined();
    expect(state?.sessionId).toBeDefined();
    const row = ctx.sqlite.db.prepare('SELECT * FROM sessions WHERE id = ?').get(state?.sessionId);
    expect(row).toBeDefined();
  });

  it('文字先经 Fork 被动缓存：前台文本截到 200 字，后台直到 delegate_task 才拿完整原文并启动', async () => {
    const chats: Parameters<LlmClient['chat']>[0][] = [];
    const llm: LlmClient = {
      chat: async (messages) => {
        chats.push(messages);
        return { content: '已处理完整输入。', toolCalls: [] };
      },
    };
    const { ctx, duplex, outbound } = await createHarness({ llm, standaloneEnabled: false });
    const forkTexts: Array<{ text?: unknown; fullText?: unknown }> = [];
    ctx.forkHub.subscribe('test-fork-text', (frame) => {
      if (frame.track === 'text') forkTexts.push(frame.payload as { text?: unknown; fullText?: unknown });
    }, { tracks: ['text'] });
    const fullText = `请处理：${'甲'.repeat(220)}`;
    const frontendText = Array.from(fullText).slice(0, 200).join('');

    duplex.handleClientMessage({ type: 'text.input', text: fullText });
    duplex.handleClientMessage({ type: 'image.input', data: Buffer.from('image').toString('base64'), mimeType: 'image/jpeg', source: 'upload' });
    await tick();

    // standalone 关着：前台文本不上 wire，但截断口径不变；完整原文只随 Fork 给后台
    expect(forkTexts[0]).toEqual(expect.objectContaining({ fullText }));
    expect(forkTexts[0]).not.toHaveProperty('text');
    expect(outbound.some((event) => event.type === 'input.standalone')).toBe(false);
    expect(chats).toHaveLength(0);

    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_full_text',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: frontendText }),
    });
    await waitFor(() => chats.length > 0);
    expect(chats[0]?.at(-1)?.role).toBe('user');
    expect(taskRequestOf(chats[0]?.at(-1)?.content)).toBe(fullText);
    // 缓存前缀纪律（§14.12）：运行时上下文（含 current_time_iso）只进任务正文尾部，system 段一个字都不带
    const systemPrompt = chats[0]?.find((message) => message.role === 'system')?.content ?? '';
    // 默认提示词只「指向」尾部的 [会话运行时上下文]；块本身（session_id=/current_time_iso=…）绝不进 system
    expect(systemPrompt).not.toContain('current_time_iso');
    expect(systemPrompt).not.toContain('session_id=');
    expect(chats[0]?.at(-1)?.content.match(/\[会话运行时上下文\]/g)).toHaveLength(1);
    // 尾注顺序：请求在前、运行时上下文在最后（时间戳是最易变的部分，放最尾）
    const body = chats[0]?.at(-1)?.content ?? '';
    expect(body.indexOf('[会话运行时上下文]')).toBeGreaterThan(body.indexOf(fullText));
  });

  it('delegate_task 改写了截断前缀时，后台上下文仍携带完整用户输入', async () => {
    const chats: Parameters<LlmClient['chat']>[0][] = [];
    const llm: LlmClient = {
      chat: async (messages) => {
        chats.push(messages);
        return { content: '已处理完整输入。', toolCalls: [] };
      },
    };
    const { ctx, duplex } = await createHarness({ llm });
    const fullText = `请完整分析：${'乙'.repeat(5_000)}`;

    duplex.handleClientMessage({ type: 'text.input', text: fullText });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_full_text_context',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '请分析用户刚才给出的完整内容' }),
    });

    await waitFor(() => chats.length > 0);
    expect(chats[0]).toContainEqual({
      role: 'user',
      content: `【前台截断前的完整用户输入】\n${fullText}`,
    });
    expect(chats[0]?.at(-1)?.role).toBe('user');
    expect(taskRequestOf(chats[0]?.at(-1)?.content)).toBe('请分析用户刚才给出的完整内容');
  });

  it('delegate_task 原话按专有名词纠错表改过再交给后台：改前原话进上下文，工具调用台账照存原始参数', async () => {
    const chats: Parameters<LlmClient['chat']>[0][] = [];
    const llm: LlmClient = {
      chat: async (messages) => {
        chats.push(messages);
        return { content: '已查。', toolCalls: [] };
      },
    };
    const { ctx, messages } = await createHarness({ llm });
    const sessionId = lastState(messages)?.sessionId;
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_hotword',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '查询后台 CloudX 和 cloud code 当前正在运行的任务数量' }),
    });
    await waitFor(() => chats.length > 0);
    expect(taskRequestOf(chats[0]?.at(-1)?.content)).toBe('查询后台 Codex 和 Claude Code 当前正在运行的任务数量');
    const note = chats[0]?.find((message) => message.role === 'user' && message.content.startsWith('【转写纠错】'));
    expect(note?.content).toContain('「CloudX」→「Codex」、「cloud code」→「Claude Code」');
    expect(note?.content).toContain('改前的原话：查询后台 CloudX 和 cloud code 当前正在运行的任务数量');
    const toolRow = ctx.sqlite.db.prepare('SELECT args_raw FROM tool_call_log WHERE session_id = ? AND tool_call_id = ?').get(sessionId, 'tc_hotword') as { args_raw: string };
    expect(toolRow.args_raw).toContain('CloudX');
  });

  it('关闭完整文字共享后，后台只能取得与 MiniCPM-o 5.5 相同的截断文本', async () => {
    const chats: Parameters<LlmClient['chat']>[0][] = [];
    const llm: LlmClient = {
      chat: async (messages) => {
        chats.push(messages);
        return { content: '已处理。', toolCalls: [] };
      },
    };
    const { ctx, duplex } = await createHarness({
      llm,
      shareFullTextWithBackground: false,
    });
    const fullText = `请处理：${'丙'.repeat(220)}`;
    const frontendText = Array.from(fullText).slice(0, 200).join('');

    duplex.handleClientMessage({ type: 'text.input', text: fullText });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_truncated_only',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: frontendText }),
    });

    await waitFor(() => chats.length > 0);
    expect(chats[0]?.at(-1)?.role).toBe('user');
    expect(taskRequestOf(chats[0]?.at(-1)?.content)).toBe(frontendText);
    expect(JSON.stringify(chats[0])).not.toContain('丙'.repeat(220));
  });

  it('音频链路 + mute 照拍：unit.tick lane listen → muted，units 表逐拍落库', async () => {
    const { ctx, messages, duplex } = await createHarness();
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    expect(ticks(messages).map((t) => t.lane)).toEqual(['listen']);

    duplex.handleClientMessage({ type: 'control', action: 'mute' });
    expect(lastState(messages)?.muted).toBe(true);
    // 静音≠停止：静音帧照发、unit 照拍（红线 §14.1），lane 标 muted
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await tick();
    await tick();
    expect(ticks(messages).map((t) => t.lane)).toEqual(['listen', 'muted']);

    const sessionId = lastState(messages)?.sessionId;
    const rows = ctx.sqlite.db
      .prepare('SELECT unit_index, lane, interrupted FROM units WHERE session_id = ? ORDER BY id ASC')
      .all(sessionId) as Array<{ unit_index: number; lane: string; interrupted: number }>;
    expect(rows).toEqual([
      { unit_index: 1, lane: 'listen', interrupted: 0 },
      { unit_index: 2, lane: 'muted', interrupted: 0 },
    ]);
  });

  it('interrupt 即时语义：session.state.interrupted 立发、口播状态清除、下一片段 force_listen、下一拍打标', async () => {
    const { ctx, messages, duplex } = await createHarness();
    // 进入 speak 状态
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '我正在说话，' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    expect(ticks(messages).at(-1)?.lane).toBe('speak');
    expect(messages.some((m) => m.type === 'transcript.delta' && m.text === '我正在说话，')).toBe(true);

    const stateCountBefore = messages.filter((m) => m.type === 'session.state').length;
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    // 即时：不等下一拍
    expect(messages.filter((m) => m.type === 'session.state').length).toBe(stateCountBefore + 1);
    expect(lastState(messages)?.interrupted).toBe(true);

    const framed: Array<{ forceListen: boolean }> = [];
    ctx.o5.onUnitFramed((unit) => framed.push({ forceListen: unit.input.force_listen === true }));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await tick();
    await tick();
    expect(framed).toEqual([{ forceListen: true }]); // 打断后下一片段带 force_listen
    const last = ticks(messages).at(-1);
    expect(last?.interrupted).toBe(true); // 时间轴打标
    expect(last?.lane).toBe('listen'); // 口播状态已清
    const sessionId = lastState(messages)?.sessionId;
    const row = ctx.sqlite.db
      .prepare('SELECT interrupted FROM units WHERE session_id = ? ORDER BY id DESC LIMIT 1')
      .get(sessionId) as { interrupted: number };
    expect(row.interrupted).toBe(1);
  });

  it('委派闭环：tool_call(delegate_task) → brain → 回填 + delegation.update + 三表落库', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness();
    const sessionId = lastState(messages)?.sessionId;
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_1',
      name: 'delegate_task',
      args_raw: '{"request":"查一下明天北京天气"}',
    });
    // tool_call 后第一拍 lane=tool_call
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    expect(ticks(messages).at(-1)?.lane).toBe('tool_call');

    await waitFor(() =>
      messages.some((m) => m.type === 'delegation.update' && m.status === 'done'),
    );
    const updates = messages.filter((m) => m.type === 'delegation.update') as Array<
      Extract<InteractionServerMessage, { type: 'delegation.update' }>
    >;
    expect(updates.map((u) => u.status)).toEqual(['running', 'done']);
    expect(updates[1]?.summary).toContain('明天北京晴');

    // 回填走 input.tool_result（≤2048B 原子）
    const backfill = outbound.find((e) => e.type === 'input.tool_result');
    expect(backfill).toBeDefined();
    expect((backfill as { result: string }).result).toContain('明天北京晴');

    // tool_call_log：o5 侧 tool_call 落库（名称/参数摘要/状态/耗时/session）
    const toolRow = ctx.sqlite.db
      .prepare('SELECT * FROM tool_call_log WHERE session_id = ? AND tool_call_id = ?')
      .get(sessionId, 'tc_1') as { name: string; status: string; args_raw: string; duration_ms: number | null; close_kind: string | null };
    expect(toolRow.name).toBe('delegate_task');
    expect(toolRow.status).toBe('done');
    expect(toolRow.args_raw).toContain('查一下明天北京天气');
    expect(toolRow.duration_ms).not.toBeNull();
    // 送达方式：结论真推给了 O5（训练导出据此落 tool_response 段）
    expect(toolRow.close_kind).toBe('result');
    // 后台任务自己的工具调用（若有）记 background，不当成 O5 的调用
    const background = ctx.sqlite.db
      .prepare("SELECT COUNT(*) FROM tool_call_log WHERE session_id = ? AND close_kind IS NOT NULL AND close_kind NOT IN ('result', 'background')")
      .pluck()
      .get(sessionId);
    expect(background).toBe(0);

    // brain_tasks：委派任务状态落库（重启可查询历史）
    const taskRow = ctx.sqlite.db
      .prepare('SELECT * FROM brain_tasks WHERE session_id = ?')
      .get(sessionId) as { status: string; request: string; result: string };
    expect(taskRow.status).toBe('done');
    expect(taskRow.request).toBe('查一下明天北京天气');
    expect(taskRow.result).toContain('明天北京晴');

    // 会话查询网关（SessionsPage 真表数据源）
    const gateway = createInteractionBridgeGateway(ctx.interactionBridge);
    const list = gateway.listSessions();
    expect(list[0]?.sessionId).toBe(sessionId);
    expect(list[0]?.toolCallCount).toBe(1);
    const detail = gateway.sessionDetail(sessionId as string);
    expect(detail?.toolCalls[0]?.status).toBe('success');
    expect(detail?.events.length).toBeGreaterThan(0);
  });

  it('指标配对计时：tool_call_ms（检出→回填完成）+ delegation_speak_ms（回填→开口）落库并入 trace', async () => {
    const { ctx, messages } = await createHarness();
    const sessionId = lastState(messages)?.sessionId;
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_pair',
      name: 'delegate_task',
      args_raw: '{"request":"查一下明天北京天气"}',
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const taskRow = ctx.sqlite.db
      .prepare('SELECT id FROM brain_tasks WHERE session_id = ?')
      .get(sessionId) as { id: string };

    // tool_call_ms：refId=委派 id（并入 trace），payload 带工具名/状态/tool_call_id
    const toolCalls = ctx.metrics.recent({ kind: METRIC_KIND.TOOL_CALL });
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.refId).toBe(taskRow.id);
    expect(toolCalls[0]?.sessionId).toBe(sessionId);
    expect(toolCalls[0]?.value).toBeGreaterThanOrEqual(0);
    expect(toolCalls[0]?.payload).toEqual({ name: 'delegate_task', status: 'ok', toolCallId: 'tc_pair' });

    // 回填后小脑未开口：delegation_speak_ms 尚未结算
    expect(ctx.metrics.recent({ kind: METRIC_KIND.DELEGATION_SPEAK })).toHaveLength(0);
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '明天北京晴。' });
    const speak = ctx.metrics.recent({ kind: METRIC_KIND.DELEGATION_SPEAK });
    expect(speak).toHaveLength(1);
    expect(speak[0]?.refId).toBe(taskRow.id);
    expect(speak[0]?.value).toBeGreaterThanOrEqual(0);
    // 只结算一次：后续 spoken.delta 不重复落
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '适合出门。' });
    expect(ctx.metrics.recent({ kind: METRIC_KIND.DELEGATION_SPEAK })).toHaveLength(1);

    // trace 聚合：监控页 SegmentBar 数据源含新 kind（speak 段 + tool_call 全程段）
    const trace = ctx.metrics.delegations().find((item) => item.delegationId === taskRow.id);
    expect(trace).toBeDefined();
    const kinds = trace?.segments.map((segment) => segment.kind) ?? [];
    expect(kinds).toContain(METRIC_KIND.DELEGATION_SPEAK);
    expect(kinds).toContain(METRIC_KIND.TOOL_CALL);

    // 非委派工具（show_card）：tool_call_ms 落库但 refId=tool_call_id，不撑出孤儿 trace
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_card',
      name: 'show_card',
      args_raw: showCardArgs('text'),
    });
    await tick();
    const cardCall = ctx.metrics
      .recent({ kind: METRIC_KIND.TOOL_CALL })
      .find((event) => event.refId === 'tc_card');
    expect(cardCall?.payload).toEqual({ name: 'show_card', status: 'ok', toolCallId: 'tc_card' });
    expect(ctx.metrics.delegations().some((item) => item.delegationId === 'tc_card')).toBe(false);
  });

  it('优雅报错：后端连不上 → session.state 带真实原因（errorKind=unreachable），不崩、后续帧安静丢弃', async () => {
    const { messages, duplex } = await createHarness({ connectFails: true });
    const state = lastState(messages);
    expect(state?.active).toBe(false);
    expect(state?.errorKind).toBe('unreachable');
    expect(state?.error).toContain('连不上语音模型');
    expect(state?.error).toContain('ECONNREFUSED 127.0.0.1:9000');
    expect(state?.error).toContain('（检查「设置 › 模型与端点 › 前台语音模型」里的模型端点与鉴权，确认部署在线）');
    expect(state?.error).not.toContain('跳过 TLS 证书校验');
    // 后端不可用时上行帧不炸、不产生 unit.tick
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    expect(ticks(messages).length).toBe(0);
  });

  it('后端证书校验没通过（v4 自签部署）→ 原因原文 + 指到「跳过 TLS 证书校验」在哪勾（与测试连接同一句），不再让人去查端点与鉴权', async () => {
    const certError = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    const { messages } = await createHarness({
      connect: async () => {
        throw certError;
      },
    });
    const state = lastState(messages);
    expect(state).toMatchObject({ active: false, errorKind: 'unreachable' });
    expect(state?.error).toBe(
      '连不上语音模型：self-signed certificate DEPTH_ZERO_SELF_SIGNED_CERT（这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，' +
        '勾选「跳过 TLS 证书校验」后「保存并使用」，或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>）',
    );
  });

  it('网关顶层 error 帧：只报一次「语音模型关闭了会话」并按 code 补人话提示，之后的 closed 不叠报', async () => {
    const { ctx, messages } = await createHarness();
    expect(lastState(messages)?.active).toBe(true);
    ctx.o5.ws.dispatch({
      type: 'error',
      error: { code: 'session_failed', message: 'server rejected WebSocket connection: HTTP 403', type: 'server_error' },
    });
    const errors = () => messages.filter((m) => m.type === 'session.state' && m.error !== undefined);
    expect(errors()).toHaveLength(1);
    expect(lastState(messages)).toMatchObject({
      active: false,
      errorKind: 'closed',
      error:
        '语音模型关闭了会话：session_failed（server rejected WebSocket connection: HTTP 403）。提示：上一个会话可能还没释放，等几秒再重新开始',
    });
    // 同一会话再来 closed（如门控超时）：不叠报
    ctx.o5.ws.dispatch({ type: 'session.closed', reason: 'late_close' });
    expect(errors()).toHaveLength(1);
  });

  it('error 帧先于握手续体到达（随握手同包）：报错之后续体不再把会话置回 active', async () => {
    let finishHandshake: () => void = () => undefined;
    const { ctx, messages } = await createHarness({
      connect: () =>
        new Promise<void>((resolve) => {
          finishHandshake = resolve;
        }),
    });
    ctx.o5.ws.dispatch({ type: 'error', error: { code: 'worker_busy', message: 'no idle worker', type: 'server_error' } });
    finishHandshake();
    await tick();
    await tick();
    const states = messages.filter((m) => m.type === 'session.state') as Array<
      Extract<InteractionServerMessage, { type: 'session.state' }>
    >;
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ active: false, errorKind: 'closed' });
    expect(states[0]?.error).toBe('语音模型关闭了会话：worker_busy（no idle worker）。提示：部署忙（worker 都在用或排队已满），稍后再试');
  });

  it('describeBackendClosed：原因原文照旧，按网关 code 补一句怎么办', () => {
    expect(bridgePlugin.describeBackendClosed('queue_full', 'queue is full')).toContain('。提示：部署忙');
    expect(bridgePlugin.describeBackendClosed('worker_busy')).toBe('语音模型关闭了会话：worker_busy。提示：部署忙（worker 都在用或排队已满），稍后再试');
    // 403 才提示「上一个会话没释放」；其它 session_failed 与未知原因只给原文
    expect(bridgePlugin.describeBackendClosed('session_failed', 'upstream timeout')).toBe('语音模型关闭了会话：session_failed（upstream timeout）');
    expect(bridgePlugin.describeBackendClosed('stub_shutdown', '桩服务器主动关闭')).toBe('语音模型关闭了会话：stub_shutdown（桩服务器主动关闭）');
    // 10-10 一次真实部署：本地 profile 与部署注册的不一致 → 指路改成跟随部署（原文照旧在前）
    const conflict = bridgePlugin.describeBackendClosed(
      'backend_error',
      'checkpoint_profile_id=o5-0930-omni-baseline-mergeall-agent-iter400 conflicts with Checkpoint Profile value o5-wt-family10-f5t8allmix-i4000',
    );
    expect(conflict).toContain('（checkpoint_profile_id=o5-0930-omni-baseline-mergeall-agent-iter400 conflicts with');
    expect(conflict).toContain('。提示：本地填的 Checkpoint Profile 与部署注册的不一致（该部署是 o5-wt-family10-f5t8allmix-i4000）');
    expect(conflict).toContain('Profile 跟随部署');
    expect(bridgePlugin.describeBackendClosed('backend_error', 'unit_policy conflicts with Checkpoint Profile FC_DUPLEX_UNIT_POLICY_JSON')).toContain(
      '。提示：本地配方里的 unit 策略 / 调度参数与部署注册的 Checkpoint Profile 不一致：',
    );
    expect(bridgePlugin.describeBackendClosed('backend_error', 'non_spoken_scheduling=quality conflicts with Checkpoint Profile value latency')).toContain(
      '不一致（该部署是 latency）',
    );
  });

  it('准备阶段：WS 连上 = preparing；排队帧 = queued + 网关排队进度（没变不刷屏）；queue_done = preparing；created = ready；active 全程为真', async () => {
    const { ctx, messages, duplex } = await createHarness();
    const states = () =>
      messages.filter((m) => m.type === 'session.state') as Array<Extract<InteractionServerMessage, { type: 'session.state' }>>;
    const QUEUE_KEYS = ['queuePosition', 'queueLength', 'queueEstimatedWaitSeconds', 'queueTicketId'];
    expect(lastState(messages)).toMatchObject({ active: true, backendPhase: 'preparing' });
    // 网关排队帧形状照 10-02 一次真实部署实抓（gateway.py：queued 带编号，之后每 3 秒一条 queue_update、不带编号）
    ctx.o5.ws.dispatch({ type: 'session.queued', position: 2, estimated_wait_s: 18.6, ticket_id: 'q_befaa6ff4f44', queue_length: 2 });
    expect(lastState(messages)).toMatchObject({
      active: true,
      backendPhase: 'queued',
      queuePosition: 2,
      queueLength: 2,
      queueEstimatedWaitSeconds: 18.6,
      queueTicketId: 'q_befaa6ff4f44',
    });
    const emitted = states().length;
    // 进度没变（同位置 / 同队列长度 / 同预计）：不重复下发
    ctx.o5.ws.dispatch({ type: 'session.queue_update', position: 2, estimated_wait_s: 18.6, queue_length: 2 });
    expect(states()).toHaveLength(emitted);
    // 只有预计变了也下发；update 不带编号 → 沿用 queued 那条的
    ctx.o5.ws.dispatch({ type: 'session.queue_update', position: 2, estimated_wait_s: 8.5, queue_length: 2 });
    expect(states()).toHaveLength(emitted + 1);
    expect(lastState(messages)).toMatchObject({ queuePosition: 2, queueEstimatedWaitSeconds: 8.5, queueTicketId: 'q_befaa6ff4f44' });
    ctx.o5.ws.dispatch({ type: 'session.queue_update', position: 1, estimated_wait_s: 15, queue_length: 1 });
    expect(lastState(messages)).toMatchObject({
      backendPhase: 'queued',
      queuePosition: 1,
      queueLength: 1,
      queueEstimatedWaitSeconds: 15,
      queueTicketId: 'q_befaa6ff4f44',
    });
    // 某条进度缺项（形状不对 = 没给）：沿用上一条，不清成空
    ctx.o5.ws.dispatch({ type: 'session.queue_update', position: 1, queue_length: 'x' });
    expect(lastState(messages)).toMatchObject({ queuePosition: 1, queueLength: 1, queueEstimatedWaitSeconds: 15 });
    // 排队期间静音 / 取消静音：快照照带阶段与排队进度
    duplex.handleClientMessage({ type: 'control', action: 'mute' });
    expect(lastState(messages)).toMatchObject({ muted: true, backendPhase: 'queued', queuePosition: 1, queueLength: 1, queueTicketId: 'q_befaa6ff4f44' });
    ctx.o5.ws.dispatch({ type: 'session.queue_done' });
    expect(lastState(messages)).toMatchObject({ active: true, backendPhase: 'preparing' });
    // 排队信息只属于排队阶段：分配到 worker 后一项都不带
    for (const key of QUEUE_KEYS) expect(lastState(messages)).not.toHaveProperty(key);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_a3046cf883ba', mode: 'full_duplex' });
    expect(lastState(messages)).toMatchObject({ active: true, backendPhase: 'ready' });
    expect(states().every((state) => state.active)).toBe(true);
    // 就绪后迟到的排队帧不回退；会话被关后的状态不带阶段
    ctx.o5.ws.dispatch({ type: 'session.queue_update', position: 3 });
    expect(lastState(messages)?.backendPhase).toBe('ready');
    ctx.o5.ws.dispatch({ type: 'session.closed', reason: 'stub_shutdown' });
    expect(lastState(messages)).toMatchObject({ active: false, errorKind: 'closed' });
    expect(lastState(messages)?.backendPhase).toBeUndefined();
  });

  it('准备阶段：排队帧随握手同包先到（续体还没跑）只记不发，首个 active 状态就带上；没发 created 的部署以首个模型事件为就绪', async () => {
    let finishHandshake: () => void = () => undefined;
    const { ctx, messages } = await createHarness({
      connect: () =>
        new Promise<void>((resolve) => {
          finishHandshake = resolve;
        }),
    });
    ctx.o5.ws.dispatch({ type: 'session.queued', position: 1, estimated_wait_s: 18.6, ticket_id: 'q_coalesced', queue_length: 1 });
    expect(messages.filter((m) => m.type === 'session.state')).toHaveLength(0);
    finishHandshake();
    await tick();
    await tick();
    expect(lastState(messages)).toMatchObject({
      active: true,
      backendPhase: 'queued',
      queuePosition: 1,
      queueLength: 1,
      queueEstimatedWaitSeconds: 18.6,
      queueTicketId: 'q_coalesced',
    });
    ctx.o5.ws.dispatch({ type: 'session.queue_done' });
    expect(lastState(messages)?.backendPhase).toBe('preparing');
    // 没有 session.created：模型下行事件一到即视为就绪
    ctx.o5.handleServerEvent({ type: 'response.unit.started', input_id: 'unit_001', unit_index: 0, tool_events: [] });
    expect(lastState(messages)).toMatchObject({ active: true, backendPhase: 'ready' });
  });

  it('排队中结束会话（界面「取消排队」）：照常收尾、关掉语音模型连接（网关据此取消排队），迟到的排队帧不再下发', async () => {
    const { ctx, messages, duplex } = await createHarness();
    ctx.o5.ws.dispatch({ type: 'session.queued', position: 3, estimated_wait_s: 42, ticket_id: 'q_cancel', queue_length: 3 });
    expect(lastState(messages)).toMatchObject({ active: true, backendPhase: 'queued', queuePosition: 3, queueTicketId: 'q_cancel' });
    const transport = ctx.o5.ws;
    const emitted = messages.length;
    duplex.handleClientMessage({ type: 'session.end', keepBackground: false });
    expect(transport.isClosed).toBe(true);
    transport.dispatch({ type: 'session.queue_update', position: 2, estimated_wait_s: 30, queue_length: 2 });
    transport.dispatch({ type: 'session.queue_done' });
    expect(messages.slice(emitted).filter((m) => m.type === 'session.state')).toHaveLength(0);
  });

  it('单通道纪律：已有 core 会话时第二个 session.start 报占用错误', async () => {
    const { ctx, messages } = await createHarness();
    expect(lastState(messages)?.active).toBe(true);
    const second = ctx.interactionBridge.createDuplex();
    const secondMessages: InteractionServerMessage[] = [];
    second.onMessage((message) => secondMessages.push(message));
    second.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    const state = lastState(secondMessages);
    expect(state?.active).toBe(false);
    expect(state?.error).toContain('通道被占用');
  });

  it('G2 接缝：audio.chunk/video.frame 旁路副本喂 perception.feedAudio/feedFrame', async () => {
    // 假引擎（不触 native 模型）：只记录被喂了什么
    class FakeKwsEngine implements KwsEngine {
      fedFrames: Float32Array[] = [];
      start(_options: KwsEngineOptions): void {}
      feed(samples: Float32Array): void {
        this.fedFrames.push(samples);
      }
      stop(): void {}
    }
    class FakeFaceEngine implements FaceEngine {
      fedJpegs: Buffer[] = [];
      async init(): Promise<void> {}
      async detectAndEmbed(jpeg: Buffer): Promise<FaceObservation[]> {
        this.fedJpegs.push(jpeg);
        return [];
      }
      dispose(): void {}
    }
    const kwsEngine = new FakeKwsEngine();
    const faceEngine = new FakeFaceEngine();
    const { duplex } = await createHarness({ perception: { kwsEngine, faceEngine } });

    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    duplex.handleClientMessage({ type: 'video.frame', jpeg: Buffer.from([0x01]).toString('base64'), source: 'camera' });
    await tick();
    await tick();
    // 音频旁路：一个 unit 的 PCM16 → float32 样本数 = 字节数/2
    expect(kwsEngine.fedFrames.length).toBe(1);
    expect(kwsEngine.fedFrames[0]?.length).toBe(UNIT_PCM16_BYTES / 2);
    // 视频旁路：JPEG 原样（base64 解码后）到达人脸引擎
    expect(faceEngine.fedJpegs.length).toBe(1);
    expect(faceEngine.fedJpegs[0]?.[0]).toBe(0x01);
  });

  it.each([
    ['balanced', 960, 540],
    ['detail', 1280, 720],
  ] as const)('locks the %s canvas even when audio arrives first', async (visualProfile, width, height) => {
    const { ctx, messages, duplex } = await createHarness({
      dialect: 'semantic-v5',
      video: true,
      visualProfile,
      beforePlanFrame: visualProfile === 'detail' ? Buffer.from('early frame').toString('base64') : undefined,
    });
    expect(lastState(messages)?.visualPlan).toEqual({ width, height });
    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await waitFor(() => framed.length === 1);
    const { default: sharp } = await import('sharp');
    const img = sharp(Buffer.from(framed[0]![0]!, 'base64'));
    expect(await img.metadata()).toMatchObject({ width, height });
    expect((await img.stats()).channels.every((c) => c.max === 0)).toBe(true);
    const jpeg = (await sharp({ create: { width, height, channels: 3, background: 'white' } }).jpeg().toBuffer()).toString('base64');
    duplex.handleClientMessage({ type: 'video.frame', jpeg, source: 'screen' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await waitFor(() => framed.length === 2);
    expect(framed[1]).toEqual([jpeg]);
  });

  it('ignores a canvas preference in an audio-only session', async () => {
    const { messages } = await createHarness({ video: false, visualProfile: 'detail' });
    expect(lastState(messages)?.mediaMode).toBe('audio');
    expect(lastState(messages)?.visualPlan).toBeUndefined();
  });

  it('video 意图透传：session.start video:true → 会话级 mediaMode=video、URL 带 ?mode=omni、unit 附最后一帧', async () => {
    const { ctx, messages, duplex } = await createHarness({ dialect: 'semantic-v5', video: true });
    // 会话级意图落 adapter + session.state 下发 mediaMode（前端据此判定黑帧维持/重连提示）
    expect(ctx.o5.activeMediaMode).toBe('video');
    expect(ctx.o5.ws.endpoint).toContain('mode=omni');
    expect(lastState(messages)?.mediaMode).toBe('video');

    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    const jpeg = Buffer.from([0xff, 0xd8]).toString('base64');
    duplex.handleClientMessage({ type: 'video.frame', jpeg, source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    // video 模式每 unit 必须带帧：分帧出的 unit 附最后一帧
    expect(framed).toEqual([[jpeg]]);
  });

  it('抓帧锁相：unit.tick 带回凑满该 unit 的上行块 seq 与切完的余量；video 模式记切点时帧龄', async () => {
    const { ctx, messages, duplex } = await createHarness({ video: true });
    const chunk = Buffer.alloc(2_048 * 2).toString('base64');
    const jpeg = Buffer.from([0xff, 0xd8]).toString('base64');
    duplex.handleClientMessage({ type: 'video.frame', jpeg, source: 'screen_camera' });
    for (let seq = 0; seq < 8; seq += 1) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: chunk, seq });
    await vi.waitFor(() => expect(ticks(messages)).toHaveLength(1));
    // 8 × 2048 = 16384：第 7 块凑满第一个 unit，余 384
    expect(ticks(messages)[0]).toMatchObject({ unitIndex: 1, audioSeq: 7, pendingSamples: 384 });
    const ages = ctx.metrics.recent({ kind: METRIC_KIND.VIDEO_FRAME_AGE });
    expect(ages).toHaveLength(1);
    expect(ages[0]?.refId).toBe('unit_001');
    expect(ages[0]?.payload).toEqual({ source: 'screen_camera' });
    expect(ages[0]?.value).toBeGreaterThanOrEqual(0);
    expect(ages[0]?.value).toBeLessThan(5_000);
  });

  it('audio 模式：tick 照样带锚点（整 unit 一块 → 余量 0），不记帧龄', async () => {
    const { ctx, messages, duplex } = await createHarness({ video: false });
    duplex.handleClientMessage({ type: 'video.frame', jpeg: Buffer.from([0x01]).toString('base64'), source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 3 });
    await vi.waitFor(() => expect(ticks(messages)).toHaveLength(1));
    expect(ticks(messages)[0]).toMatchObject({ audioSeq: 3, pendingSamples: 0 });
    expect(ctx.metrics.recent({ kind: METRIC_KIND.VIDEO_FRAME_AGE })).toHaveLength(0);
  });

  it('video 会话开头首帧未到：unit 附黑帧占位（视频槽样本级，启用即每个 unit 都带帧），首帧一到换成真帧', async () => {
    const { ctx, duplex } = await createHarness({ video: true });
    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    // 浏览器 1fps 抓帧、O5 连上前的帧被丢：第一拍音频先到，此时还没有任何帧
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    const jpeg = Buffer.from([0xff, 0xd8]).toString('base64');
    duplex.handleClientMessage({ type: 'video.frame', jpeg, source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await tick();
    await tick();
    expect(framed).toEqual([[VIDEO_SLOT_PLACEHOLDER_JPEG], [jpeg]]);
  });

  it('video 意图优先于配置：config mediaMode=video + session.start video:false → audio，中途帧被忽略', async () => {
    // 同上钉 semantic-v5：v5 的 audio 档 URL 是 ?mode=audio，不含 mode=video 这个否定断言会恒真、测不出泄漏
    const { ctx, messages, duplex } = await createHarness({ dialect: 'semantic-v5', video: false, configMediaMode: 'video' });
    expect(ctx.o5.activeMediaMode).toBe('audio');
    expect(ctx.o5.ws.endpoint).toContain('mode=audio');
    expect(ctx.o5.ws.endpoint).not.toContain('mode=omni');
    expect(lastState(messages)?.mediaMode).toBe('audio');

    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    // O5 视频槽连接级：audio 模式中途开摄像头，帧不进 unit（前端给「切换到视频会话」——经会话切换换一代 video 连接）
    duplex.handleClientMessage({ type: 'video.frame', jpeg: Buffer.from([0x01]).toString('base64'), source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    await tick();
    expect(framed).toEqual([undefined]);
  });

  it('video 意图缺省（老客户端）：回落 o5-adapter.mediaMode 配置', async () => {
    const { ctx } = await createHarness({ dialect: 'semantic-v5', configMediaMode: 'video' });
    expect(ctx.o5.activeMediaMode).toBe('video');
    expect(ctx.o5.ws.endpoint).toContain('mode=omni');
  });

  it('录音旁路：用户 VAD 段 + 助手 spoken turn 落 utterances（WAV 落盘 + text_source=model）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-bridge-rec-'));
    try {
      const { ctx, messages, duplex } = await createHarness({ recording: { recordingsRoot: root } });
      const sessionId = lastState(messages)?.sessionId;
      expect(sessionId).toBeDefined();

      // 用户段：600ms 有声（幅度 8000 ≈ -12dBFS）+ 900ms 静音 → VAD 收段
      const loud = Buffer.from(new Int16Array(1_600).fill(8_000).buffer).toString('base64'); // 100ms @16k
      const quiet = Buffer.alloc(3_200).toString('base64');
      for (let i = 0; i < 6; i++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: loud, seq: i });
      for (let i = 0; i < 9; i++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: quiet, seq: 6 + i });

      // 助手 spoken turn：audio.out（200ms @24k f32 wire 形状）+ transcript 拼接 → turn_eos 收束
      const assistantPcm = new Uint8Array((OUTPUT_SAMPLE_RATE / 5) * 2);
      ctx.o5.handleServerEvent({
        type: 'response.spoken.delta',
        text: '今天晴。',
        audio: pcm16ToFloat32Base64(assistantPcm),
      });
      ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
      await tick();

      const rows = ctx.sqlite.db
        .prepare('SELECT role, duration_ms, text, text_source, audio_path FROM utterances WHERE session_id = ? ORDER BY started_at ASC, rowid ASC')
        .all(sessionId) as Array<{ role: string; duration_ms: number; text: string; text_source: string; audio_path: string }>;
      expect(rows).toHaveLength(2);
      const user = rows.find((row) => row.role === 'user');
      const assistant = rows.find((row) => row.role === 'assistant');
      expect(user?.duration_ms).toBe(600);
      expect(user?.text_source).toBe('none'); // asr 未装载：静默保持 none
      expect(assistant?.text).toBe('今天晴。');
      expect(assistant?.text_source).toBe('model');
      expect(assistant?.duration_ms).toBe(200);
      for (const row of rows) {
        expect(fs.existsSync(path.join(root, row.audio_path))).toBe(true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('两遍式转写下行（录音 + 转写，引擎用替身）', () => {
  it('说话期间下发 transcript.partial（录音段 id）；收段后定稿 transcript.delta 带同一个 utteranceId；无语音时下发 discard', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-bridge-stream-'));
    tempDirs.push(root);
    const modelsRoot = path.join(root, 'models', 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    installFakeModel(modelsRoot, 'zipformer-ctc-small-zh');
    const { messages, duplex } = await createHarness({
      recording: { recordingsRoot: path.join(root, 'recordings') },
      asr: { localEngine: fakeEngine(['今天天气怎么样', '']), streamingEngine: fakeStreamingEngine(), modelsRoot, totalMemoryBytes: 32 * 1024 ** 3 },
    });
    const loud = Buffer.from(new Int16Array(1_600).fill(8_000).buffer).toString('base64'); // 100ms @16k
    const quiet = Buffer.alloc(3_200).toString('base64');
    const speak = (seq: number): void => {
      for (let i = 0; i < 6; i++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: loud, seq: seq + i });
      for (let i = 0; i < 9; i++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16: quiet, seq: seq + 6 + i });
    };
    speak(0);
    await waitFor(() => messages.some((m) => m.type === 'transcript.delta' && m.role === 'user'));
    const partials = messages.filter((m): m is Extract<InteractionServerMessage, { type: 'transcript.partial' }> => m.type === 'transcript.partial');
    expect(partials.length).toBeGreaterThanOrEqual(2);
    const uttId = partials[0]!.utteranceId;
    expect(partials.every((m) => m.utteranceId === uttId && m.role === 'user' && m.discard !== true)).toBe(true);
    expect(partials.at(-1)?.text).toBe('临时完');
    const final = messages.find((m) => m.type === 'transcript.delta' && m.role === 'user');
    expect(final).toMatchObject({ type: 'transcript.delta', role: 'user', source: 'asr', text: '今天天气怎么样', utteranceId: uttId });
    // 定稿之后不再有这一段的临时字
    expect(messages.slice(messages.indexOf(final!)).some((m) => m.type === 'transcript.partial' && m.utteranceId === uttId)).toBe(false);

    speak(20); // 第二段：离线判无语音 → discard
    await waitFor(() => messages.some((m) => m.type === 'transcript.partial' && m.discard === true));
    const second = messages.filter((m): m is Extract<InteractionServerMessage, { type: 'transcript.partial' }> => m.type === 'transcript.partial' && m.utteranceId !== uttId);
    expect(second.at(-1)).toEqual({ type: 'transcript.partial', role: 'user', utteranceId: second[0]!.utteranceId, text: '', discard: true });
    expect(messages.filter((m) => m.type === 'transcript.delta' && m.role === 'user')).toHaveLength(1);
  });
});

describe('show_card v2 工具调用闭环', () => {
  it('六种 card.type 分别经 tool_call → delegation.card → shown 回填', async () => {
    const { ctx, messages, outbound } = await createHarness();
    for (const type of CARD_TYPES) {
      ctx.o5.handleServerEvent({
        type: 'response.tool_call.done',
        tool_call_id: `tc_card_${type}`,
        name: 'show_card',
        args_raw: showCardArgs(type),
      });
    }
    await tick();

    const cards = messages.filter((message) => message.type === 'delegation.card') as Array<
      Extract<InteractionServerMessage, { type: 'delegation.card' }>
    >;
    expect(cards.map((message) => message.card.type)).toEqual(CARD_TYPES);
    for (const type of CARD_TYPES) {
      const result = outbound.find(
        (event) => event.type === 'input.tool_result' && event.tool_call_id === `tc_card_${type}`,
      ) as Extract<O5ClientEvent, { type: 'input.tool_result' }> | undefined;
      expect(result?.result).toBe('{"status":"shown"}');
    }
  });

  it('坏 JSON、旧接口、额外字段和非法卡片均拒绝且不发送卡片', async () => {
    const { ctx, messages, outbound } = await createHarness();
    const invalidArgs = [
      '{',
      '{"card_ref":"legacy"}',
      JSON.stringify(examplesDocument.examples[0]!.card),
      JSON.stringify({ card: examplesDocument.examples[0]!.card, extra: true }),
      JSON.stringify({ card: { type: 'hint', body: 'legacy' } }),
      JSON.stringify({ card: { type: 'feedback', caption: 'x', emoji: null, animation: null } }),
    ];
    invalidArgs.forEach((args_raw, index) => {
      ctx.o5.handleServerEvent({
        type: 'response.tool_call.done',
        tool_call_id: `tc_invalid_${index}`,
        name: 'show_card',
        args_raw,
      });
    });
    await tick();

    expect(messages.some((message) => message.type === 'delegation.card')).toBe(false);
    const results = outbound.filter(
      (event) => event.type === 'input.tool_result' && event.tool_call_id.startsWith('tc_invalid_'),
    ) as Array<Extract<O5ClientEvent, { type: 'input.tool_result' }>>;
    expect(results).toHaveLength(invalidArgs.length);
    expect(results.every((event) => event.result === '{"status":"rejected","reason":"invalid_card"}')).toBe(true);
  });
});

describe('内容块闭环（大段代码/文件编辑/长文 → 默认随结论展示，show_card 可按需再调出；展示入口 2026-09-16 统一）', () => {
  /** stub LLM：第一轮调 publish_content_block 登记 count 段代码，之后给结论；requests 留痕（断言守卫没有误补轮）。 */
  function publishingLlm(count = 1): LlmClient & { requests: string[][] } {
    let round = 0;
    const requests: string[][] = [];
    return {
      requests,
      chat: async (messages) => {
        requests.push(messages.map((message) => message.content));
        round += 1;
        if (round === 1) {
          return {
            content: '',
            toolCalls: Array.from({ length: count }, (_, index) => ({
              id: `call_pub_${index + 1}`,
              name: 'publish_content_block',
              arguments: JSON.stringify({
                kind: 'code',
                title: count === 1 ? '排序实现' : `片段${index + 1}`,
                body: 'def f(xs):\n    return sorted(xs)',
                file_path: 'sort.py',
              }),
            })),
          };
        }
        return { content: '代码已经写好了，详细内容在屏幕上。', toolCalls: [] };
      },
    };
  }

  it('默认（contentBlockAutoShow 开）：收尾时服务端直接下发 content.block 帧，回填尾注说「已展示在屏幕上」、不再引导调 show_card', async () => {
    // 10-10 反馈：后台结论说「详细内容在屏幕上」，但块只登记不展示、前台语音模型也从不再调 show_card，屏幕上永远是空的
    const llm = publishingLlm();
    const { ctx, messages, outbound } = await createHarness({ llm });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_delegate_cb',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '帮我写个排序' }),
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    // 登记成了内容卡片，结论说「详细内容在屏幕上」是真的：「说做了没做」守卫不补轮（两轮就收口）
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests.flat().some((content) => content.includes(CLAIMED_ACTION_NUDGE_PREFIX))).toBe(false);

    const frames = messages.filter((m) => m.type === 'content.block') as Array<
      Extract<InteractionServerMessage, { type: 'content.block' }>
    >;
    expect(frames).toHaveLength(1);
    expect(frames[0]?.block.title).toBe('排序实现');
    expect(frames[0]?.toolCallId).toBe('tc_delegate_cb'); // 帧挂在产出它的 delegate_task 调用上
    const task = ctx.brain.list()[0];
    expect(frames[0]?.delegationId).toBe(task?.id); // 活动流按任务归组

    const backfill = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_delegate_cb',
    ) as { result: string } | undefined;
    expect(backfill?.result).toContain('代码已经写好了');
    expect(backfill?.result).toContain('内容卡片已展示在屏幕上');
    expect(backfill?.result).toContain('排序实现'); // 块标题（元信息）
    expect(backfill?.result).toContain('不要再调 show_card');
    expect(backfill?.result).not.toContain('需要展示时再调一次 show_card');
    expect(backfill?.result).not.toContain('blk_1'); // 编号不暴露给前台
    expect(backfill?.result).not.toContain('show_content_block'); // 旧工具名彻底移除

    // 块照样绑到该 delegate_task 的 tool_call_id（show_card 分支 / 前端反查都按它）
    expect(ctx.contentBlocks.listByToolCall('tc_delegate_cb')).toHaveLength(1);
  });

  it('一个任务登记很多块：只自动展示最新的 CONTENT_BLOCK_AUTO_SHOW_MAX 块（其余仍绑在调用上可反查）', async () => {
    const { ctx, messages } = await createHarness({ llm: publishingLlm(CONTENT_BLOCK_AUTO_SHOW_MAX + 2) });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_delegate_many',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '把这几个函数都写出来' }),
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const frames = messages.filter((m) => m.type === 'content.block') as Array<
      Extract<InteractionServerMessage, { type: 'content.block' }>
    >;
    expect(frames).toHaveLength(CONTENT_BLOCK_AUTO_SHOW_MAX);
    expect(frames.map((frame) => frame.block.title)).toEqual(
      Array.from({ length: CONTENT_BLOCK_AUTO_SHOW_MAX }, (_, index) => `片段${index + 3}`),
    );
    expect(ctx.contentBlocks.listByToolCall('tc_delegate_many')).toHaveLength(CONTENT_BLOCK_AUTO_SHOW_MAX + 2);
  });

  it('contentBlockAutoShow 关：回到 2026-09-16 口径——不下发帧，块元信息随结论回填、引导调 show_card，且块绑定到该 delegate_task 调用', async () => {
    const { ctx, messages, outbound } = await createHarness({ llm: publishingLlm(), contentBlockAutoShow: false });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_delegate_cb',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '帮我写个排序' }),
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    expect(messages.some((m) => m.type === 'content.block')).toBe(false);

    // 结论回填里带块元信息 + 该 delegate_task 的 tool_call_id（引导前台调 show_card 展示；不再给 blk_N）
    const backfill = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_delegate_cb',
    ) as { result: string } | undefined;
    expect(backfill?.result).toContain('show_card');
    expect(backfill?.result).toContain('tc_delegate_cb'); // 回显 delegate_task 调用 id（=show_card 该填的 tool_call_id）
    expect(backfill?.result).toContain('排序实现'); // 块标题（元信息）
    expect(backfill?.result).not.toContain('已展示在屏幕上');
    expect(backfill?.result).not.toContain('blk_1'); // 编号不再暴露给前台
    expect(backfill?.result).not.toContain('show_content_block'); // 旧工具名彻底移除

    // 块绑定到该 delegate_task 的 tool_call_id（show_card 分支据此 listByToolCall 反查）
    expect(ctx.contentBlocks.listByToolCall('tc_delegate_cb')).toHaveLength(1);
  });

  it('没有内容块的普通委派：结论回填不带任何绑定提示（零副作用）', async () => {
    const { ctx, messages, outbound } = await createHarness();
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_plain',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '明天天气' }),
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const backfill = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_plain',
    ) as { result: string } | undefined;
    expect(backfill?.result).not.toContain('blk_');
    expect(backfill?.result).not.toContain('show_content_block');
  });

  it('前台 show_card 填 tool_call_id：按该 delegate_task 调用反查已存块、下发 content.block 帧并回填 shown', async () => {
    const { ctx, messages, outbound } = await createHarness({ contentBlockEnabled: true });
    // 后台产块时绑定的是产出它的 delegate_task 调用 id；前台 show_card 填这个 id 反查
    const record = ctx.contentBlocks.register({
      kind: 'code',
      title: '示例',
      body: 'print(1)',
      filePath: 'a.py',
      toolCallId: 'tc_delegate_x',
    });
    expect(record).not.toBeNull();

    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_show_card', // show_card 自己的调用 id（回填目标）
      name: 'show_card',
      args_raw: JSON.stringify({ card: null, tool_call_id: 'tc_delegate_x' }),
    });
    await tick();

    const frames = messages.filter((m) => m.type === 'content.block') as Array<
      Extract<InteractionServerMessage, { type: 'content.block' }>
    >;
    expect(frames).toHaveLength(1);
    expect(frames[0]?.block.blockId).toBe(record!.blockId);
    // 帧上的 toolCallId 是块登记时绑的 delegate_task 调用 id（前端按 blockId 去重，这里仅元信息）
    expect(frames[0]?.toolCallId).toBe('tc_delegate_x');
    // 六型卡片路径不受影响：本次没产 delegation.card
    expect(messages.some((m) => m.type === 'delegation.card')).toBe(false);
    const result = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_show_card',
    ) as { result: string } | undefined;
    expect(JSON.parse(result!.result)).toEqual({ status: 'shown', block_id: record!.blockId, lines: 1 });
  });

  it('总闸关：show_card 的内容卡片分支回 rejected/disabled、不下发帧（六型卡片路径仍可用）', async () => {
    const { ctx, messages, outbound } = await createHarness({ contentBlockEnabled: false });
    const record = ctx.contentBlocks.register({ kind: 'code', title: '示例', body: 'x', toolCallId: 'tc_delegate_y' });
    expect(record).not.toBeNull();
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_off',
      name: 'show_card',
      args_raw: JSON.stringify({ card: null, tool_call_id: 'tc_delegate_y' }),
    });
    await tick();
    expect(messages.some((m) => m.type === 'content.block')).toBe(false);
    const result = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_off',
    ) as { result: string } | undefined;
    expect(JSON.parse(result!.result)).toEqual({ status: 'rejected', reason: 'disabled' });
  });

  it('show_card 承接开着但六型卡片照常展示（自产卡片路径一字不动）', async () => {
    const { ctx, messages, outbound } = await createHarness({ contentBlockEnabled: true });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_own_card',
      name: 'show_card',
      args_raw: JSON.stringify({
        card: { type: 'text', title: '结论', lines: ['一句话'], emoji: null, tone: null },
        tool_call_id: null,
      }),
    });
    await tick();
    // 走原 delegation.card 路径，不下发 content.block
    expect(messages.some((m) => m.type === 'delegation.card')).toBe(true);
    expect(messages.some((m) => m.type === 'content.block')).toBe(false);
    const result = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_own_card',
    ) as { result: string } | undefined;
    expect(JSON.parse(result!.result)).toEqual({ status: 'shown' });
  });

  it('反查落空（编造/无对应块）：拒绝且不下发帧', async () => {
    const { ctx, messages, outbound } = await createHarness({ contentBlockEnabled: true });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_fake',
      name: 'show_card',
      args_raw: JSON.stringify({ card: null, tool_call_id: 'tc_delegate_none' }),
    });
    await tick();
    expect(messages.some((m) => m.type === 'content.block')).toBe(false);
    const result = outbound.find(
      (e) => e.type === 'input.tool_result' && e.tool_call_id === 'tc_fake',
    ) as { result: string } | undefined;
    expect(JSON.parse(result!.result)).toEqual({ status: 'rejected', reason: 'unknown_block' });
  });

  it('反查命中但无活跃委派：content.block 帧 delegationId 回退到块登记的 taskId（活动流分组用）', async () => {
    const { ctx, messages } = await createHarness({ contentBlockEnabled: true });
    // 块登记时带 taskId，但当前会话没有活跃 delegate_task（latestActive 缺席）→ 帧归属回退到该 taskId
    const record = ctx.contentBlocks.register({
      kind: 'code',
      title: '回退归属',
      body: 'print(1)',
      toolCallId: 'tc_delegate_fb',
      taskId: 'task_fb',
    });
    expect(record).not.toBeNull();
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_show_fb',
      name: 'show_card',
      args_raw: JSON.stringify({ card: null, tool_call_id: 'tc_delegate_fb' }),
    });
    await tick();
    const frames = messages.filter((m) => m.type === 'content.block') as Array<
      Extract<InteractionServerMessage, { type: 'content.block' }>
    >;
    expect(frames).toHaveLength(1);
    expect(frames[0]?.delegationId).toBe('task_fb'); // 无活跃委派 → 回退到块自带 taskId
  });
});

describe('回填口播保障（2026-09-03 真机排障：tool_result 进了模型但 spoken 生成 no_action 沉默）', () => {
  it('委派结论回填包口播指令（审计/气泡仍存原文）；【忽略】ACK 与非委派工具回填原样', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness();
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_w', name: 'delegate_task', args_raw: '{"request":"查一下明天北京天气"}' });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const backfill = outbound.find((e) => e.type === 'input.tool_result') as { result: string };
    expect(backfill.result).toMatch(/^后台回复如下，请立即用一句话原意转述给用户，不要沉默：/);
    expect(backfill.result).toContain('明天北京晴');
    // 气泡与审计存原文，不带指令
    const done = messages.find((m) => m.type === 'delegation.update' && m.status === 'done') as { summary: string };
    expect(done.summary.startsWith('后台回复如下')).toBe(false);
    const sessionId = lastState(messages)?.sessionId;
    const row = ctx.sqlite.db.prepare('SELECT result FROM tool_call_log WHERE session_id = ? AND tool_call_id = ?').get(sessionId, 'tc_w') as { result: string };
    expect(row.result.startsWith('后台回复如下')).toBe(false);

    // 非委派前台工具（show_card）回填 JSON 原样
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_card', name: 'show_card', args_raw: showCardArgs('text') });
    await tick();
    const card = outbound.filter((e) => e.type === 'input.tool_result').find((e) => (e as { tool_call_id: string }).tool_call_id === 'tc_card') as { result: string };
    expect(card.result).toBe('{"status":"shown"}');
    duplex.stop();
  });

  it('模板留空=原样回填；自定义模板无占位符=指令+空格+结论', async () => {
    const { ctx, messages, outbound } = await createHarness();
    ctx.configCenter.set('interaction', 'backfillSpeakDirective', '');
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_p', name: 'delegate_task', args_raw: '{"request":"查一下明天北京天气"}' });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const raw = outbound.find((e) => e.type === 'input.tool_result') as { result: string };
    expect(raw.result.startsWith('明天北京晴')).toBe(true);
  });

  it('回填后超时未开口 → 下一拍 force_listen 戳一次（最多 N 次）；开口即停', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness();
    ctx.configCenter.set('interaction', 'speakNudgeTimeoutMs', 30);
    ctx.configCenter.set('interaction', 'speakNudgeMaxAttempts', 2);
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_n', name: 'delegate_task', args_raw: '{"request":"查一下明天北京天气"}' });
    await waitFor(() => outbound.some((e) => e.type === 'input.tool_result'));
    const framed: boolean[] = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.force_listen === true));
    // 30ms 内没开口 → 第一次戳：下一片段带 force_listen
    await new Promise((resolve) => setTimeout(resolve, 60));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    expect(framed).toEqual([true]);
    // 第二次戳
    await new Promise((resolve) => setTimeout(resolve, 60));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await tick();
    expect(framed).toEqual([true, true]);
    // 戳满 2 次后不再戳
    await new Promise((resolve) => setTimeout(resolve, 60));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 2 });
    await tick();
    expect(framed).toEqual([true, true, false]);
    // （wire 台账留痕 bridge.speak_nudge 需 wire-ledger 插件在场；本 harness 未装载，真机对账时可查）
  });

  it('回填后模型开口 → 兜底计时器解除，不再戳', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness();
    ctx.configCenter.set('interaction', 'speakNudgeTimeoutMs', 30);
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_s', name: 'delegate_task', args_raw: '{"request":"查一下明天北京天气"}' });
    await waitFor(() => outbound.some((e) => e.type === 'input.tool_result'));
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '明天北京晴。', unit_index: 3 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const framed: boolean[] = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.force_listen === true));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    expect(framed).toEqual([false]);
    expect(messages.some((m) => m.type === 'transcript.delta' && m.text === '明天北京晴。')).toBe(true);
  });
});

describe('回填落在垫场口播中途（9-03 真机现场形状）', () => {
  it('垫场的后续 delta 不解除兜底；turn_eos 后超时仍戳 force_listen；新 turn 才解除', async () => {
    const { ctx, outbound, duplex } = await createHarness();
    ctx.configCenter.set('interaction', 'speakNudgeTimeoutMs', 30);
    ctx.configCenter.set('interaction', 'speakNudgeMaxAttempts', 2);
    // 垫场开口中
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '我帮你查一下', unit_index: 1 });
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_m', name: 'delegate_task', args_raw: '{"request":"查一下明天北京天气"}' });
    await waitFor(() => outbound.some((e) => e.type === 'input.tool_result'));
    // 回填后垫场继续念 + 收束（这不算念了结果）
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '明天北京的天气。', unit_index: 2 });
    ctx.o5.handleServerEvent({ type: 'response.spoken.end', unit_index: 2, reason: 'turn_eos' });
    const framed: boolean[] = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.force_listen === true));
    await new Promise((resolve) => setTimeout(resolve, 60));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 0 });
    await tick();
    expect(framed).toEqual([true]); // turn_eos 之后仍未开口 → 戳
    // 新 turn 开口 → 解除，不再戳
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '后台说需要城市。', unit_index: 4 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: silenceChunk(), seq: 1 });
    await tick();
    expect(framed).toEqual([true, false]);
  });
});

describe('前台搜索工具（web_search → 多服务商自动降级）', () => {
  it('search(source=memory) 路由到 search_memory；搜索插件缺席时优雅说明（折叠而非报错）', async () => {
    const { ctx } = await createHarness();
    // 本 harness 未装 search 插件 → search_memory 报"搜索中心缺席"，验证 source 路由确实走到 memory
    const result = await ctx.brain.executeTool('search', { source: 'memory', query: '不存在词' }, { taskId: 't1' });
    expect(result.spoken).toContain('搜索中心');
    // source 映射兜底：未知 source 也走 memory（优雅，不抛错）
    const fallback = await ctx.brain.executeTool('search', { query: 'x' }, { taskId: 't1' });
    expect(fallback.spoken.length).toBeGreaterThan(0);
  });

  it('search(source=web) 路由到 web_search 降级链：网络不可达时优雅折叠，不产卡不报错', async () => {
    const { ctx } = await createHarness();
    // 免 key 兜底让 web_search 恒可用——测试里必须掐断网络，绝不真打线上搜索
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    try {
      const r = await ctx.brain.executeTool('search', { source: 'web', query: 'x' }, { taskId: 't1' });
      expect(r.spoken).toContain('没有搜到');
      expect(r.card).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('web_search 前台调用使用统一 query/maxResults，并经同名 brain 工具回填', async () => {
    const { ctx, outbound } = await createHarness();
    ctx.configCenter.set('o5-adapter', 'searchEnabled', true);
    ctx.brain.toolExecutor.register({
      definition: {
        type: 'function',
        function: { name: 'web_search', parameters: { type: 'object', properties: {} } },
      },
      execute: async (args) => ({
        spoken: `auto:${String(args.query)}:${String(args.maxResults)}`,
      }),
    }, 'builtin');
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_web_search',
      name: 'web_search',
      args_raw: '{"query":"Python docs","maxResults":3}',
    });
    await waitFor(() =>
      outbound.some(
        (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_web_search',
      ),
    );
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_web_search',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(result.result).toBe('auto:Python docs:3');
  });
});

describe('前台卡片事件工具', () => {
  it('card_event 默认关闭，显式开启后 MiniCPM-o 5.5 可主动调用并收到工具回填', async () => {
    const { ctx, outbound } = await createHarness({ cardEventEnabled: true });
    ctx.brain.setCardInteractHandler(({ actionId }) =>
      actionId === 'pick_a'
        ? { type: 'feedback', caption: '已选择 A', emoji: 'A', animation: null }
        : undefined,
    );
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_card_event',
      name: 'card_event',
      args_raw: '{"action_id":"pick_a"}',
    });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_card_event'));
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_card_event',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(result.result).toContain('已处理卡片点选');
  });
});

describe('前台位置与时间工具', () => {
  it('get_current_time 使用会话时区并把结构化结果回填给 MiniCPM-o 5.5', async () => {
    const { ctx, outbound } = await createHarness({
      timeEnabled: true,
      timezone: 'Asia/Shanghai',
      locale: 'zh-CN',
      utcOffsetMinutes: 480,
    });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_current_time',
      name: 'get_current_time',
      args_raw: '{}',
    });
    await waitFor(() =>
      outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_current_time'),
    );
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_current_time',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    const parsed = JSON.parse(result.result) as Record<string, unknown>;
    expect(parsed.timezone).toBe('Asia/Shanghai');
    expect(parsed.utc_offset).toBe('+08:00');
    expect(parsed.local).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(String(parsed.iso)))).toBe(false);
  });

  it('非法时区和语言回落到安全默认值，时间工具不会打断会话', async () => {
    const { ctx, outbound } = await createHarness({
      timeEnabled: true,
      timezone: 'not/a-timezone',
      locale: 'not_a_locale',
    });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_current_time_fallback',
      name: 'get_current_time',
      args_raw: '{}',
    });
    await waitFor(() =>
      outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_current_time_fallback'),
    );
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_current_time_fallback',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(JSON.parse(result.result)).toMatchObject({ timezone: 'UTC' });
  });

  it('get_client_location 发浏览器请求、接收结果并在审计日志中隐藏坐标', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness({ locationEnabled: true });
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_location',
      name: 'get_client_location',
      args_raw: '{}',
    });
    await waitFor(() => messages.some((message) => message.type === 'client.location.request'));
    const request = messages.find(
      (message) => message.type === 'client.location.request',
    ) as Extract<InteractionServerMessage, { type: 'client.location.request' }>;
    duplex.handleClientMessage({
      type: 'client.location.result',
      requestId: request.requestId,
      status: 'granted',
      latitude: 31.2304,
      longitude: 121.4737,
      accuracyMeters: 25,
    });
    await waitFor(() =>
      outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_location'),
    );
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_location',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(JSON.parse(result.result)).toMatchObject({
      status: 'granted',
      latitude: 31.2304,
      longitude: 121.4737,
      accuracyMeters: 25,
    });

    const row = ctx.sqlite.db
      .prepare('SELECT result FROM tool_call_log WHERE tool_call_id = ?')
      .get('tc_location') as { result: string };
    expect(row.result).toContain('[redacted]');
    expect(row.result).not.toContain('31.2304');
    expect(row.result).not.toContain('121.4737');
  });

  it('open_url 下发打开请求、按界面回执回填（opened = done）', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness({});
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_open_url',
      name: 'open_url',
      args_raw: JSON.stringify({ url: 'https://tasks.example.com/spot-check-tasks/120?record=439079&comment=1419' }),
    });
    await waitFor(() => messages.some((message) => message.type === 'client.open_url.request'));
    const request = messages.find(
      (message) => message.type === 'client.open_url.request',
    ) as Extract<InteractionServerMessage, { type: 'client.open_url.request' }>;
    // 地址原样下发（含 query，不改写）
    expect(request.url).toBe('https://tasks.example.com/spot-check-tasks/120?record=439079&comment=1419');
    duplex.handleClientMessage({ type: 'client.open_url.result', requestId: request.requestId, status: 'opened', url: request.url });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_open_url'));
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_open_url',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(JSON.parse(result.result)).toMatchObject({ status: 'opened', url: request.url });
  });

  it('open_url 地址不合法又没有可回落的链接：不下发帧，按 unavailable 回填', async () => {
    const { ctx, messages, outbound } = await createHarness({});
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_open_url_bad',
      name: 'open_url',
      args_raw: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_open_url_bad'));
    expect(messages.some((message) => message.type === 'client.open_url.request')).toBe(false);
    const result = outbound.find(
      (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_open_url_bad',
    ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
    expect(JSON.parse(result.result)).toMatchObject({ status: 'unavailable' });
  });

  it('open_url 不填 url：打开用户最近发来的那条链接（带 & 的 query 照样完整——模型不必把它塞进工具参数）', async () => {
    const { ctx, messages, duplex } = await createHarness({});
    const link = 'https://tasks.example.com/spot-check-tasks/120?record=439079&comment=1419';
    duplex.handleClientMessage({ type: 'text.input', text: 'https://example.com/old' });
    duplex.handleClientMessage({ type: 'text.input', text: link });
    await tick();
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_open_last', name: 'open_url', args_raw: '{}' });
    await waitFor(() => messages.some((message) => message.type === 'client.open_url.request'));
    const request = messages.find(
      (message) => message.type === 'client.open_url.request',
    ) as Extract<InteractionServerMessage, { type: 'client.open_url.request' }>;
    expect(request.url).toBe(link);
  });
});

describe('前台拍照工具（take_photo → 持有窗口抓高清一帧 → 照片库）', () => {
  /** 最小合法 JPEG 头（SOI + APP0 标记开头即可过 photo-album 的格式检查）。 */
  const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const photoRoot = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-photo-bridge-'));
    tempDirs.push(dir);
    return dir;
  };
  const toolResult = (outbound: O5ClientEvent[], id: string) =>
    outbound.find((event) => event.type === 'input.tool_result' && event.tool_call_id === id) as
      | Extract<O5ClientEvent, { type: 'input.tool_result' }>
      | undefined;

  it('默认关：不进工具面，误调回填「已停用」、不下发拍照帧', async () => {
    const { ctx, messages, outbound } = await createHarness({ photoRoot: photoRoot() });
    const init = ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
    expect(init.system.tools.map((tool) => tool.function.name)).not.toContain('take_photo');
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_photo_off', name: 'take_photo', args_raw: '{}' });
    await waitFor(() => toolResult(outbound, 'tc_photo_off') !== undefined);
    expect(toolResult(outbound, 'tc_photo_off')!.result).toContain('[已停用]');
    expect(messages.some((message) => message.type === 'client.photo.request')).toBe(false);
  });

  it('打开后：下发带倒计时的拍照请求，回传的 JPEG 落盘入库、发 photo.taken、回填 taken（照片本体不进模型）', async () => {
    const root = photoRoot();
    const { ctx, messages, outbound, duplex } = await createHarness({ photoRoot: root, photoEnabled: true });
    const init = ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
    expect(init.system.tools.map((tool) => tool.function.name)).toContain('take_photo');
    // 数字串也认、超上限钳到 10
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_photo', name: 'take_photo', args_raw: '{"delay_seconds":"30"}' });
    await waitFor(() => messages.some((message) => message.type === 'client.photo.request'));
    const request = messages.find((message) => message.type === 'client.photo.request') as Extract<
      InteractionServerMessage,
      { type: 'client.photo.request' }
    >;
    expect(request.delaySeconds).toBe(10);
    expect(request.timeoutMs).toBe(10_000 + bridgePlugin.TAKE_PHOTO_CAPTURE_TIMEOUT_MS);
    duplex.handleClientMessage({
      type: 'client.photo.result',
      requestId: request.requestId,
      status: 'taken',
      jpeg: TINY_JPEG.toString('base64'),
      mimeType: 'image/jpeg',
      width: 1920,
      height: 1080,
    });
    await waitFor(() => toolResult(outbound, 'tc_photo') !== undefined);
    const taken = messages.find((message) => message.type === 'photo.taken') as Extract<InteractionServerMessage, { type: 'photo.taken' }>;
    expect(taken.photo).toMatchObject({ width: 1920, height: 1080, bytes: TINY_JPEG.length, mimeType: 'image/jpeg' });
    expect(taken.photo.sessionId).toBeDefined();
    const file = ctx.photoAlbum.filePath(taken.photo.id)!;
    expect(fs.readFileSync(file).equals(TINY_JPEG)).toBe(true);
    expect(ctx.photoAlbum.list({ sessionId: taken.photo.sessionId! }).map((photo) => photo.id)).toEqual([taken.photo.id]);
    const result = toolResult(outbound, 'tc_photo')!;
    expect(JSON.parse(result.result)).toMatchObject({ status: 'taken', width: 1920, height: 1080 });
    expect(result.result).not.toContain(TINY_JPEG.toString('base64'));
  });

  it('照片进入记忆：任务模型看图描述 → vision 转写行（meta.photoId）；描述失败落「内容未识别」，开关关闭不发模型', async () => {
    const seen: Buffer[] = [];
    let fail = false;
    const describer = { describe: async (jpeg: Buffer) => {
      seen.push(jpeg);
      if (fail) throw new Error('caption_http_400');
      return '一张写着 G7512 的火车票';
    } };
    const { ctx, messages, outbound, duplex } = await createHarness({ photoRoot: photoRoot(), photoEnabled: true, foregroundMemory: { describer } });
    const shoot = async (id: string): Promise<string> => {
      const before = messages.filter((message) => message.type === 'client.photo.request').length;
      ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name: 'take_photo', args_raw: '{}' });
      await waitFor(() => messages.filter((message) => message.type === 'client.photo.request').length > before);
      const request = messages.filter((message) => message.type === 'client.photo.request').at(-1) as Extract<
        InteractionServerMessage,
        { type: 'client.photo.request' }
      >;
      duplex.handleClientMessage({
        type: 'client.photo.result', requestId: request.requestId, status: 'taken',
        jpeg: TINY_JPEG.toString('base64'), mimeType: 'image/jpeg', width: 640, height: 480,
      });
      await waitFor(() => toolResult(outbound, id) !== undefined);
      const taken = messages.filter((message) => message.type === 'photo.taken').at(-1) as Extract<InteractionServerMessage, { type: 'photo.taken' }>;
      return taken.photo.id;
    };
    const vision = (sessionId: string) => ctx.sessionTranscript.list(sessionId).filter((row) => row.source === 'vision');

    const first = await shoot('tc_photo_mem_1');
    const sessionId = ctx.photoAlbum.list({}).find((photo) => photo.id === first)!.sessionId!;
    await waitFor(() => vision(sessionId).length === 1);
    expect(seen[0]!.equals(TINY_JPEG)).toBe(true);
    expect(vision(sessionId)[0]).toMatchObject({ role: 'system', text: '【照片】一张写着 G7512 的火车票', meta: { photoId: first } });
    // 回填给前台模型的仍只有状态与尺寸
    expect(toolResult(outbound, 'tc_photo_mem_1')!.result).not.toContain('G7512');

    fail = true;
    const second = await shoot('tc_photo_mem_2');
    await waitFor(() => vision(sessionId).length === 2);
    expect(vision(sessionId)[1]).toMatchObject({ text: '【照片】用户拍了一张照片（内容未识别）', meta: { photoId: second, captionError: 'caption_http_400' } });

    ctx.configCenter.set('foreground-memory', 'photoCaptionEnabled', false);
    await shoot('tc_photo_mem_3');
    await tick();
    expect(seen).toHaveLength(2);
    expect(vision(sessionId)).toHaveLength(2);
  });

  it('摄像头没开：回填 camera_off + 请用户先开摄像头，不存照片', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness({ photoRoot: photoRoot(), photoEnabled: true });
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_photo_cam_off', name: 'take_photo', args_raw: '' });
    await waitFor(() => messages.some((message) => message.type === 'client.photo.request'));
    const request = messages.find((message) => message.type === 'client.photo.request') as Extract<
      InteractionServerMessage,
      { type: 'client.photo.request' }
    >;
    expect(request.delaySeconds).toBe(0);
    duplex.handleClientMessage({ type: 'client.photo.result', requestId: request.requestId, status: 'camera_off' });
    await waitFor(() => toolResult(outbound, 'tc_photo_cam_off') !== undefined);
    const parsed = JSON.parse(toolResult(outbound, 'tc_photo_cam_off')!.result) as { status: string; message: string };
    expect(parsed.status).toBe('camera_off');
    expect(parsed.message).toMatch(/打开摄像头/);
    expect(messages.some((message) => message.type === 'photo.taken')).toBe(false);
    expect(ctx.photoAlbum.list()).toEqual([]);
  });

  it('回传的不是 JPEG：如实回填没存下来', async () => {
    const { ctx, messages, outbound, duplex } = await createHarness({ photoRoot: photoRoot(), photoEnabled: true });
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_photo_png', name: 'take_photo', args_raw: '{}' });
    await waitFor(() => messages.some((message) => message.type === 'client.photo.request'));
    const request = messages.find((message) => message.type === 'client.photo.request') as Extract<
      InteractionServerMessage,
      { type: 'client.photo.request' }
    >;
    duplex.handleClientMessage({
      type: 'client.photo.result',
      requestId: request.requestId,
      status: 'taken',
      jpeg: Buffer.from('not a jpeg').toString('base64'),
      width: 10,
      height: 10,
    });
    await waitFor(() => toolResult(outbound, 'tc_photo_png') !== undefined);
    expect(JSON.parse(toolResult(outbound, 'tc_photo_png')!.result)).toMatchObject({ status: 'unavailable' });
    expect(ctx.photoAlbum.list()).toEqual([]);
  });

  it('parseTakePhotoDelay：缺省 / 非法 = 0，数字串可认，钳到 0–10 并取整', () => {
    expect(bridgePlugin.parseTakePhotoDelay(undefined)).toBe(0);
    expect(bridgePlugin.parseTakePhotoDelay('abc')).toBe(0);
    expect(bridgePlugin.parseTakePhotoDelay(-3)).toBe(0);
    expect(bridgePlugin.parseTakePhotoDelay('3')).toBe(3);
    expect(bridgePlugin.parseTakePhotoDelay(2.6)).toBe(3);
    expect(bridgePlugin.parseTakePhotoDelay(99)).toBe(bridgePlugin.TAKE_PHOTO_MAX_DELAY_SECONDS);
  });
});

describe('前台计算工具（calculate → 独立 Python worker）', () => {
  it('显式关闭时不暴露，错误发来的调用也不会执行 worker', async () => {
    const scriptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-front-calculate-off-'));
    const marker = path.join(scriptRoot, 'started');
    const script = path.join(scriptRoot, 'worker.py');
    fs.writeFileSync(script, `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("started")\n`);
      const previous = process.env.CPM_CALCULATE_SCRIPT;
      process.env.CPM_CALCULATE_SCRIPT = script;
      try {
        const { ctx, outbound } = await createHarness();
        ctx.configCenter.set('o5-adapter', 'calculateEnabled', false);
      const init = ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
      expect(init.system.tools.map((tool) => tool.function.name)).not.toContain('calculate');
      ctx.o5.handleServerEvent({
        type: 'response.tool_call.done',
        tool_call_id: 'tc_calculate_disabled',
        name: 'calculate',
        args_raw: '{"expression":"6 * 7"}',
      });
      await waitFor(() =>
        outbound.some(
          (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_calculate_disabled',
        ),
      );
      const result = outbound.find(
        (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_calculate_disabled',
      ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
      expect(result.result).toContain('[已停用]');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CPM_CALCULATE_SCRIPT;
      else process.env.CPM_CALCULATE_SCRIPT = previous;
      fs.rmSync(scriptRoot, { recursive: true, force: true });
    }
  });

  it('显式开启后暴露工具，并把真实 JSON 结果原样回填和落库', async () => {
    const scriptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-front-calculate-'));
    const script = path.join(scriptRoot, 'worker.py');
    fs.writeFileSync(
      script,
      [
        'import json',
        'import sys',
        'request = json.load(sys.stdin)',
        'assert request == {"expression": "6 * 7"}',
        'print(json.dumps({"ok": True, "result": {"type": "number", "value": "42", "display": "42", "approximate": False}}))',
      ].join('\n'),
    );
    const previous = process.env.CPM_CALCULATE_SCRIPT;
    process.env.CPM_CALCULATE_SCRIPT = script;
    try {
      const { ctx, messages, outbound } = await createHarness({ calculateEnabled: true });
      const init = ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
      expect(init.system.tools.map((tool) => tool.function.name)).toContain('calculate');
      ctx.o5.handleServerEvent({
        type: 'response.tool_call.done',
        tool_call_id: 'tc_calculate',
        name: 'calculate',
        args_raw: '{"expression":"6 * 7"}',
      });
      await waitFor(() =>
        outbound.some(
          (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_calculate',
        ),
      );
      const result = outbound.find(
        (event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_calculate',
      ) as Extract<O5ClientEvent, { type: 'input.tool_result' }>;
      expect(JSON.parse(result.result)).toEqual({
        ok: true,
        result: { type: 'number', value: '42', display: '42', approximate: false },
      });
      const sessionId = lastState(messages)?.sessionId;
      const row = ctx.sqlite.db
        .prepare('SELECT name, args_raw, result, status, duration_ms FROM tool_call_log WHERE session_id = ? AND tool_call_id = ?')
        .get(sessionId, 'tc_calculate') as {
        name: string;
        args_raw: string;
        result: string;
        status: string;
        duration_ms: number;
      };
      expect(row.name).toBe('calculate');
      expect(row.args_raw).toBe('{"expression":"6 * 7"}');
      expect(JSON.parse(row.result).result.value).toBe('42');
      expect(row.status).toBe('done');
      expect(row.duration_ms).toBeGreaterThanOrEqual(0);
    } finally {
      if (previous === undefined) delete process.env.CPM_CALCULATE_SCRIPT;
      else process.env.CPM_CALCULATE_SCRIPT = previous;
      fs.rmSync(scriptRoot, { recursive: true, force: true });
    }
  });
});

describe('交互卡片（card.event → brain → card.update）', () => {
  it('点选路由：应用侧挂 handler 时按 actionId 产新卡，executeTool(card_event) 返回 card', async () => {
    const { ctx } = await createHarness();
    ctx.brain.setCardInteractHandler((event) => {
      if (event.actionId === 'drill_1')
        return {
          type: 'list',
          title: '细分',
          rows: [{ title: '细分', subtitle: null, trailing: '42', selected: null }],
        };
      return undefined;
    });
    const hit = await ctx.brain.executeTool('card_event', { action_id: 'drill_1' }, { taskId: 't1' });
    expect(hit.card).toEqual({
      type: 'list',
      title: '细分',
      rows: [{ title: '细分', subtitle: null, trailing: '42', selected: null }],
    });
    const miss = await ctx.brain.executeTool('card_event', { action_id: 'unknown' }, { taskId: 't1' });
    expect(miss.card).toBeUndefined();
  });

  it('浏览器点选 → WS card.event 上行 → bridge 分发 card.update 下行', async () => {
    const { ctx, messages, duplex } = await createHarness();
    ctx.brain.setCardInteractHandler((event) => {
      if (event.actionId === 'ok_1')
        return { type: 'text', title: '已确认', lines: ['已确认（后台返回）。'], emoji: null, tone: 'success' };
      return undefined;
    });
    // 模拟浏览器上行 card.event
    duplex.handleClientMessage({ type: 'card.event', actionId: 'ok_1', eventId: 'evt-1', cardId: 'task_x' });
    await waitFor(() => messages.some((m) => m.type === 'card.update'));
    const update = messages.find((m) => m.type === 'card.update') as {
      type: 'card.update';
      cardId?: string;
      eventId?: string;
      card: { type: string; lines?: string[] };
    };
    expect(update.card.type).toBe('text');
    expect(update.card.lines).toContain('已确认（后台返回）。');
    expect(update.eventId).toBe('evt-1');
    // 无 handler 的动作不产卡（不推任何帧）
    const before = messages.filter((m) => m.type === 'card.update').length;
    duplex.handleClientMessage({ type: 'card.event', actionId: 'noop' });
    await tick();
    expect(messages.filter((m) => m.type === 'card.update').length).toBe(before);
  });
});
