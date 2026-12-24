/**
 * 打断中止线 · 打断体验与思考流（interaction-bridge）单测：
 * - 模型被插话后直接转 listen（无 turn_eos）识别为让位：speaking 复位（lane 不再卡 speak）、
 *   下发 session.state{interrupted, interruptedTurn}、下一拍 unit.tick 打标；
 * - 用户打断后丢弃被打断回合的残留口播（audio.out / transcript.delta），直到该回合以 listen/turn_eos 收束；
 *   之后的新回合口播照常下发且回合号 +1；
 * - response.think.begin/delta/end → transcript.think 帧（与 transcript.delta 同信封）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { UNIT_PCM16_BYTES, type InteractionServerMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { pcm16ToFloat32Base64 } from '../src/plugins/o5-adapter/pcm';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createHarness(): Promise<{ ctx: Context; messages: InteractionServerMessage[]; duplex: ReturnType<Context['interactionBridge']['createDuplex']> }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: '好的', toolCalls: [] }) } });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  return { ctx, messages, duplex };
}

const AUDIO = pcm16ToFloat32Base64(new Uint8Array(960));

/** 真机每 unit：spoken.delta（文字+音频）→ spoken.end(reason)。 */
function speakUnit(ctx: Context, unitIndex: number, text: string, reason: 'slot_eos' | 'turn_eos'): void {
  ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: unitIndex, steps: [{ kind: 'text', text }] });
  ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: unitIndex, audio: AUDIO });
  ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: unitIndex, reason });
}

function listenUnit(ctx: Context, unitIndex: number): void {
  ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: unitIndex, reason: 'listen' });
}

function pushSilentUnit(duplex: ReturnType<Context['interactionBridge']['createDuplex']>, seq: number): void {
  duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq });
}

const ofType = <T extends InteractionServerMessage['type']>(messages: InteractionServerMessage[], type: T) =>
  messages.filter((message): message is Extract<InteractionServerMessage, { type: T }> => message.type === type);

describe('模型让位（被插话后直接转 listen）', () => {
  it('slot_eos 之后直接 listen：speaking 复位、session.state{interrupted, interruptedTurn}、下一拍打标', async () => {
    const { ctx, messages, duplex } = await createHarness();
    speakUnit(ctx, 1, '我先给你讲讲', 'slot_eos');
    expect(ofType(messages, 'audio.out').at(-1)?.turn).toBe(1);
    expect(ofType(messages, 'transcript.delta').at(-1)).toMatchObject({ role: 'assistant', turn: 1 });
    listenUnit(ctx, 2); // 没有 turn_eos 就转 listen = 让位
    const state = ofType(messages, 'session.state').at(-1)!;
    expect(state).toMatchObject({ interrupted: true, interruptedTurn: 1 });
    pushSilentUnit(duplex, 1);
    await tick();
    await tick();
    const tickAfter = ofType(messages, 'unit.tick').at(-1)!;
    expect(tickAfter.lane).toBe('listen'); // 不再卡在 speak
    expect(tickAfter.interrupted).toBe(true);
    const yieldNotes = ctx.sqlite.db
      .prepare("SELECT COUNT(*) AS n FROM wire_events WHERE event_type = 'bridge.turn_yield'")
      .get() as { n: number };
    expect(yieldNotes.n).toBe(1);
  });

  it('正常收束（turn_eos 后 listen）不算让位', async () => {
    const { ctx, messages } = await createHarness();
    speakUnit(ctx, 1, '说完了', 'turn_eos');
    listenUnit(ctx, 2);
    expect(ofType(messages, 'session.state').some((state) => state.interrupted === true)).toBe(false);
  });

  it('turn_eos 后同一 unit 的尾音沿用原回合，下一拍 listen 不清空播放队列', async () => {
    const { ctx, messages } = await createHarness();
    speakUnit(ctx, 0, '说完了', 'turn_eos');
    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 0, audio: AUDIO });
    listenUnit(ctx, 1);
    expect(ofType(messages, 'audio.out').map((frame) => frame.turn)).toEqual([1, 1]);
    expect(ofType(messages, 'session.state').some((state) => state.interrupted)).toBe(false);

    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 2, audio: AUDIO });
    expect(ofType(messages, 'audio.out').at(-1)?.turn).toBe(2);
    listenUnit(ctx, 3);
    expect(ofType(messages, 'session.state').at(-1)).toMatchObject({ interrupted: true, interruptedTurn: 2 });
  });

  it('新回合开口后丢弃上一回合迟到的尾音', async () => {
    const { ctx, messages } = await createHarness();
    speakUnit(ctx, 1, '第一句', 'turn_eos');
    speakUnit(ctx, 2, '第二句', 'slot_eos');
    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 1, audio: AUDIO });
    expect(ofType(messages, 'audio.out').map((frame) => frame.turn)).toEqual([1, 2]);
  });
});

describe('用户打断后丢弃残留口播', () => {
  it.each(['before', 'after'])('手动打断（%s turn_eos）后不再播放尾音', async (when) => {
    const { ctx, messages, duplex } = await createHarness();
    speakUnit(ctx, 1, '第一句', 'slot_eos');
    const interrupt = () => duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    if (when === 'before') interrupt();
    ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: 2, reason: 'turn_eos' });
    if (when === 'after') interrupt();
    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 2, audio: AUDIO });
    speakUnit(ctx, 3, '下一句', 'turn_eos');
    expect(ofType(messages, 'audio.out').map((frame) => frame.turn)).toEqual([1, 2]);
  });

  it('打断后被打断回合的残留 audio/文字不再下发，回合收束后的新回合照常（回合号 +1）', async () => {
    const { ctx, messages, duplex } = await createHarness();
    speakUnit(ctx, 1, '这是一段很长的', 'slot_eos');
    const audioBefore = ofType(messages, 'audio.out').length;
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(ofType(messages, 'session.state').at(-1)).toMatchObject({ interrupted: true, interruptedTurn: 1 });
    // 模型还没处理到 force_listen：同一回合继续吐了一拍
    speakUnit(ctx, 2, '残留的话', 'slot_eos');
    expect(ofType(messages, 'audio.out')).toHaveLength(audioBefore);
    expect(ofType(messages, 'transcript.delta').some((delta) => delta.text === '残留的话')).toBe(false);
    // 被打断回合以 listen 收束 → 之后的新回合照常下发
    listenUnit(ctx, 3);
    speakUnit(ctx, 4, '你想问什么？', 'turn_eos');
    const audio = ofType(messages, 'audio.out');
    expect(audio).toHaveLength(audioBefore + 1);
    expect(audio.at(-1)?.turn).toBe(2);
    expect(ofType(messages, 'transcript.delta').at(-1)).toMatchObject({ text: '你想问什么？', turn: 2 });
    const residual = ctx.sqlite.db
      .prepare("SELECT COUNT(*) AS n FROM wire_events WHERE event_type = 'bridge.residual_dropped'")
      .get() as { n: number };
    expect(residual.n).toBe(2); // 残留的文字 + 音频各一帧
  });

  it('打断后的 force_listen 用真机的 128ms 上行块也能落到下一个 unit（不随凑不满 unit 的块丢掉），且只落一次', async () => {
    const { ctx, duplex } = await createHarness();
    const framed: Array<boolean | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.force_listen));
    const chunk = Buffer.alloc(2_048 * 2).toString('base64'); // 浏览器 MIC_CHUNK_SAMPLES=2048（128ms），约 8 块一个 unit
    let seq = 0;
    const pushChunks = async (count: number): Promise<void> => {
      for (let index = 0; index < count; index += 1) {
        duplex.handleClientMessage({ type: 'audio.chunk', pcm16: chunk, seq: seq++ });
        await tick();
        await tick();
      }
    };
    await pushChunks(8); // 凑满第 1 个 unit
    expect(framed).toEqual([undefined]);
    speakUnit(ctx, 1, '这是一段很长的', 'slot_eos');
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    await pushChunks(1); // 打断后的第一块凑不满 unit（2026-10-15 前标记在这里被吞：本机台账 10 次打断 0 个 unit 带 force_listen）
    expect(framed).toHaveLength(1);
    await pushChunks(16);
    expect(framed.length).toBeGreaterThanOrEqual(3);
    expect(framed[1]).toBe(true); // 打断后第一个 unit 带 force_listen
    expect(framed.slice(2).every((value) => value !== true)).toBe(true); // 只落一次
    // units 表（台账对账口径）同样能看到这一拍
    const rows = ctx.sqlite.db
      .prepare('SELECT unit_index, payload FROM units ORDER BY id')
      .all() as Array<{ unit_index: number; payload: string }>;
    expect(rows.map((row) => (JSON.parse(row.payload) as { force_listen: boolean }).force_listen).slice(0, 3)).toEqual([false, true, false]);
  });

  it('没在口播时打断不压后续口播（无残留可丢）', async () => {
    const { ctx, messages, duplex } = await createHarness();
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    speakUnit(ctx, 1, '新的一句', 'turn_eos');
    expect(ofType(messages, 'audio.out')).toHaveLength(1);
  });
});

describe('思考流转发', () => {
  it('response.think.begin/delta/end → transcript.think（与 transcript.delta 同信封）', async () => {
    const { ctx, messages } = await createHarness();
    ctx.o5.ws.dispatch({ type: 'response.think.begin', unit_index: 3 });
    ctx.o5.ws.dispatch({ type: 'response.think.delta', delta: '用户想要' });
    ctx.o5.ws.dispatch({ type: 'response.think.delta', unit_index: 3, steps: [{ kind: 'text', text: '天气' }] });
    ctx.o5.ws.dispatch({ type: 'response.think.end' });
    expect(ofType(messages, 'transcript.think')).toEqual([
      { type: 'transcript.think', phase: 'begin', text: '', unitIndex: 3 },
      { type: 'transcript.think', phase: 'delta', text: '用户想要' },
      { type: 'transcript.think', phase: 'delta', text: '天气', unitIndex: 3 },
      { type: 'transcript.think', phase: 'end', text: '' },
    ]);
  });
});
