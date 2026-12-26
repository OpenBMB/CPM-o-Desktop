/**
 * 前台委派动作标记（delegation.action，interaction-bridge/delegation-actions.ts + bridge 接线）：
 * - 纯函数：截断（按码点、压空白、补「…」）、空值不带、任务号去重限量；查进度动作的单 / 多 / 无任务形态；
 * - 整栈（真实 bridge + brain，桩判定模型）：每次前台 delegate_task 调用恰好一条，按**实际处置**出帧——
 *   新建 / 补充 / 路由查进度 / 查询形态（有任务、没任务）/ 口头取消 / 取消全部 / 回答后台提问 / 目标已收尾另开 / 目标刚被停下；
 *   用户问进度、前台没去查（兜底到期）→ unqueried（补报了带 reported）。
 * 状态帧 delegation.update 的既有行为（「追加：…」「回答：…」）不变。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import type { DelegationActionMessage, InteractionServerMessage } from '@cpmo/protocol';
import {
  DELEGATION_ACTION_MAX_IDS,
  DELEGATION_ACTION_TITLE_CHARS,
  clipActionText,
  delegationActionFrame,
  queryActionInput,
} from '../src/plugins/interaction-bridge/delegation-actions';
import { PROGRESS_QUESTION_WINDOW_MS } from '../src/plugins/interaction-bridge/progress-question';
import type { LlmMessage } from '../src/plugins/brain';
import { RouterStub, askRound, cleanupHarnesses, createHarness, expectEachClosedOnce, toolRound, type Harness } from './delegation-harness';

afterEach(async () => {
  vi.useRealTimers();
  await cleanupHarnesses();
});

const json = (value: Record<string, unknown>) => JSON.stringify(value);
/** 判定请求里「用户刚说：「…」」那句（任务列表里的需求 / 追加不算）。 */
const said = (messages: LlmMessage[]) => /用户刚说：「([\s\S]*)」\n只输出一行 JSON。/u.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1] ?? '';
const taskIdOf = (messages: LlmMessage[], needle: string) => {
  const line = (messages.find((m) => m.role === 'user')?.content ?? '').split('\n').find((item) => item.includes(needle) && item.includes('id=task_'));
  return /id=(task_[A-Za-z0-9]+)/u.exec(line ?? '')?.[1];
};
const promptIdIn = (messages: LlmMessage[]) => /id=(prompt_[A-Za-z0-9]+)/u.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];

const actionsOf = (events: readonly InteractionServerMessage[]) => events.filter((event): event is DelegationActionMessage => event.type === 'delegation.action');
const actionFor = (h: Harness, toolCallId: string) => actionsOf(h.events).filter((event) => event.toolCallId === toolCallId);
async function waitAction(h: Harness, toolCallId: string): Promise<DelegationActionMessage> {
  await vi.waitFor(() => expect(actionFor(h, toolCallId)).toHaveLength(1));
  return actionFor(h, toolCallId)[0]!;
}

describe('delegationActionFrame（纯函数）', () => {
  it('截断按码点、压空白、超长补「…」；空串 / 空数组 / 非法计数不带；任务号去重限量', () => {
    const long = `${'🌏'.repeat(DELEGATION_ACTION_TITLE_CHARS + 5)}`;
    const frame = delegationActionFrame({
      toolCallId: 'tc_1',
      action: 'append',
      taskId: 'task_a',
      taskIds: ['task_a', 'task_a', '', ...Array.from({ length: 30 }, (_, i) => `task_${i}`)],
      title: long,
      text: '  我说的是\n\n亚运会。 ',
      reply: '   ',
      count: -1,
      ts: 42,
    });
    expect(frame).toEqual({
      type: 'delegation.action',
      toolCallId: 'tc_1',
      action: 'append',
      delegationId: 'task_a',
      delegationIds: expect.any(Array),
      title: `${'🌏'.repeat(DELEGATION_ACTION_TITLE_CHARS - 1)}…`,
      text: '我说的是 亚运会。',
      ts: 42,
    });
    expect(frame.delegationIds).toHaveLength(DELEGATION_ACTION_MAX_IDS);
    expect(frame.delegationIds![0]).toBe('task_a');
    expect(new Set(frame.delegationIds).size).toBe(frame.delegationIds!.length);
    expect(delegationActionFrame({ action: 'unqueried', taskIds: [], ts: 1 })).toEqual({ type: 'delegation.action', action: 'unqueried', ts: 1 });
    expect(clipActionText(' \n ', 10)).toBeUndefined();
    expect(clipActionText(undefined, 10)).toBeUndefined();
  });

  it('查进度动作：说到一个任务点名它；多个只给个数；没有任务两者都不带', () => {
    expect(delegationActionFrame(queryActionInput({ toolCallId: 'q', taskIds: ['task_a'], reply: '还在办：第2轮', ts: 5 }))).toMatchObject({ action: 'query', delegationId: 'task_a', delegationIds: ['task_a'], count: 1, reply: '还在办：第2轮' });
    const many = delegationActionFrame(queryActionInput({ toolCallId: 'q', taskIds: ['task_a', 'task_b'], reply: '两个都在办', ts: 5 }));
    expect(many).toMatchObject({ action: 'query', delegationIds: ['task_a', 'task_b'], count: 2 });
    expect(many.delegationId).toBeUndefined();
    const none = delegationActionFrame(queryActionInput({ toolCallId: 'q', taskIds: [], reply: '现在没有在办的后台任务。', ts: 5 }));
    expect(none).toEqual({ type: 'delegation.action', toolCallId: 'q', action: 'query', count: 0, reply: '现在没有在办的后台任务。', ts: 5 });
  });
});

describe('前台委派动作 · 整栈', () => {
  it('新建 → 补充 → 路由查进度 → 口头取消：每次调用恰好一条，点名任务原话；「追加：」状态帧照旧', async () => {
    const router = new RouterStub((messages) => {
      const text = said(messages);
      if (text === 'Change to Shanghai') return json({ route: 'append', taskId: taskIdOf(messages, 'Beijing') });
      if (text === 'Is it done yet?') return json({ route: 'query', taskId: taskIdOf(messages, 'Beijing') });
      return json({ route: 'cancel', taskId: taskIdOf(messages, 'Beijing') });
    });
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    const created = await waitAction(h, 'first');
    const task = h.ctx.brain.list()[0]!;
    expect(created).toMatchObject({ action: 'new', delegationId: task.id, title: 'Check Beijing weather', text: 'Check Beijing weather' });
    expect(created.detail).toBeUndefined();

    h.delegate('modify', { message: 'Change to Shanghai' });
    expect(await waitAction(h, 'modify')).toMatchObject({ action: 'append', delegationId: task.id, title: 'Check Beijing weather', text: 'Change to Shanghai' });
    expect(h.events.some((event) => event.type === 'delegation.update' && event.summary === '追加：Change to Shanghai')).toBe(true);

    h.llm.release(toolRound('Looking it up'));
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.delegate('ping', { message: 'Is it done yet?' });
    const query = await waitAction(h, 'ping');
    // 进度句的措辞归进度汇报那条线（progress-speech.ts），这里只认「在办」开头、且就是回填里的那句
    expect(query).toMatchObject({ action: 'query', delegationId: task.id, count: 1, text: 'Is it done yet?', reply: expect.stringMatching(/^还在办/u) });
    expect(h.resultOf('ping')).toContain(query.reply); // 标记里是进度句本身（回填外面还包着口播指令）

    h.delegate('stop', { message: 'Never mind' });
    expect(await waitAction(h, 'stop')).toMatchObject({ action: 'cancel', delegationId: task.id, delegationIds: [task.id], count: 1 });
    expect(actionFor(h, 'stop')[0]!.detail).toBeUndefined();
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled'));
    // 每次调用恰好一条（不因状态迁移 / 收尾重复）
    expect(actionsOf(h.events).map((event) => event.toolCallId)).toEqual(['first', 'modify', 'ping', 'stop']);
  });

  it('查询形态（只带 task_id）：有在办任务 → 点名它、回进度句；没有任务 → 不点名、照样留一条', async () => {
    const h = await createHarness({ router: 'fallback' });
    h.delegate('empty', { task_id: 'call_000001' });
    const none = await waitAction(h, 'empty');
    expect(none).toMatchObject({ action: 'query', count: 0, reply: expect.stringContaining('没有在办的后台任务') });
    expect(h.resultOf('empty')).toContain(none.reply);
    expect(none.delegationId).toBeUndefined();
    expect(none.text).toBeUndefined();

    h.delegate('job', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const task = h.ctx.brain.list()[0]!;
    h.delegate('progress', { task_id: 'call_000001' }); // 前台编的任务号：说本会话在办的那一个
    expect(await waitAction(h, 'progress')).toMatchObject({ action: 'query', delegationId: task.id, count: 1, title: '帮我查一下明天北京的天气', reply: expect.stringMatching(/^还在办/u) });
  });

  it('连着查两遍：第二遍回填被节流成「进度和刚才说的一样」，标记里照样是当时的真实进度句', async () => {
    const h = await createHarness({ router: 'fallback' });
    h.delegate('job', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.delegate('q1', { task_id: 'call_000001' });
    const first = await waitAction(h, 'q1');
    h.delegate('q2', { task_id: 'call_000001' });
    const second = await waitAction(h, 'q2');
    expect(h.resultOf('q2')).toContain('进度和刚才说的一样');
    expect(second.reply).toMatch(/^还在办/u);
    expect(second.reply).toBe(first.reply);
  });

  it('取消全部（规则直判）：停掉的任务都在帧里、detail=all；只停一个时按单个取消', async () => {
    const router = new RouterStub(() => json({ route: 'new', reason: '无关的新需求' }));
    const h = await createHarness({ router });
    h.delegate('a', { message: 'Check Beijing weather' });
    h.delegate('b', { message: 'Check exchange rates' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    expect((await waitAction(h, 'b')).action).toBe('new');
    const ids = h.ctx.brain.list().map((task) => task.id).sort();
    h.delegate('all', { message: '全部取消吧' });
    const all = await waitAction(h, 'all');
    expect(all).toMatchObject({ action: 'cancel', detail: 'all', count: 2 });
    expect([...(all.delegationIds ?? [])].sort()).toEqual(ids);
    expect(router.requests).toHaveLength(1); // 「全部取消」规则有把握，不问模型
  });

  it.each([
    ['hybrid', '成都的机票不用查了'],
    ['rules', '机票都不用查了'],
    ['llm', '全部取消吧'], // 模型点名一个任务，与规则的全停判定冲突
    ['llm', '成都的机票不用查了'], // 模型输出不合法，回落规则
  ])('%s 模式下「%s」按最终判定只取消机票', async (mode, message) => {
    const router = new RouterStub((messages) => {
      if (said(messages) !== message) return json({ route: 'new' });
      return message === '全部取消吧' ? json({ route: 'cancel', taskId: taskIdOf(messages, '机票') }) : 'invalid';
    });
    const h = await createHarness({ router, routerConfig: { mode } });
    h.delegate('a', { message: '帮我查去成都的机票' });
    const flight = (await waitAction(h, 'a')).delegationId!;
    h.delegate('b', { message: '另外帮我查一下北京的天气' });
    const weather = (await waitAction(h, 'b')).delegationId!;

    h.delegate('stop', { message });
    expect(await waitAction(h, 'stop')).toMatchObject({ action: 'cancel', delegationIds: [flight], count: 1 });
    await vi.waitFor(() => expect(h.ctx.brain.observe(flight)?.status).toBe('cancelled'));
    expect(h.ctx.brain.activeTasks(h.sessionId).map((task) => task.id)).toEqual([weather]);
    expectEachClosedOnce(h, ['a', 'stop']);
  });

  it('全部取消只覆盖判定时的任务，等待模型期间新开的任务不受影响', async () => {
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router, routerConfig: { mode: 'llm' } });
    const flight = h.ctx.brain.delegate('查机票', 'default', h.sessionId);
    const weather = h.ctx.brain.delegate('查天气', 'default', h.sessionId);
    h.delegate('stop', { message: '全部取消' });
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    const later = h.ctx.brain.delegate('查汇率', 'default', h.sessionId);
    decide(json({ route: 'cancel' }));

    const action = await waitAction(h, 'stop');
    expect([...(action.delegationIds ?? [])].sort()).toEqual([flight.id, weather.id].sort());
    expect(h.ctx.brain.activeTasks(h.sessionId).map((task) => task.id)).toEqual([later.id]);
  });

  it('口头回答后台提问 → answer（点名提问所属任务）；「回答：」状态帧照旧', async () => {
    const router = new RouterStub((messages) => json({ route: 'answer', promptId: promptIdIn(messages) }));
    const h = await createHarness({ router, userPrompt: true });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.llm.release(askRound('查机票前先确认：从哪个城市出发？', ['北京', '上海']));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const task = h.ctx.brain.list()[0]!;
    h.delegate('reply', { message: '从上海走' });
    expect(await waitAction(h, 'reply')).toMatchObject({ action: 'answer', delegationId: task.id, title: '帮我查明天的机票', text: '从上海走' });
    expect(h.events.some((event) => event.type === 'delegation.update' && event.summary === '回答：从上海走')).toBe(true);
  });

  it('要补充的任务已在收尾 → 另开新任务：帧按实际处置（new + target_finished，点名原任务、带新任务号）', async () => {
    const router = new RouterStub((messages) => json({ route: 'append', taskId: taskIdOf(messages, 'Beijing') }));
    const h = await createHarness({ router, maxRounds: 1 }); // 第 1 轮就是最后一轮：任务一开跑就在收尾，追加被拒
    h.delegate('first', { message: 'Check Beijing weather' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(1));
    const original = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.isFinalizing(original.id)).toBe(true));
    h.delegate('late', { message: 'Also check tomorrow' });
    const late = await waitAction(h, 'late');
    const created = h.ctx.brain.list().find((task) => task.id !== original.id)!;
    expect(late).toMatchObject({ action: 'new', detail: 'target_finished', delegationId: original.id, delegationIds: [created.id], title: 'Check Beijing weather', text: 'Also check tomorrow' });
  });

  it('「另开」遇到并行上限 → 并进最新任务：帧是 append + over_cap（不是 new）', async () => {
    const h = await createHarness({ router: new RouterStub(() => json({ route: 'new' })), routerConfig: { maxParallelTasks: 1 } });
    h.delegate('a', { message: 'Task A' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(1));
    const only = h.ctx.brain.list()[0]!;
    h.delegate('b', { message: 'Task B' });
    expect(await waitAction(h, 'b')).toMatchObject({ action: 'append', detail: 'over_cap', delegationId: only.id, title: 'Task A', text: 'Task B' });
    expect(h.ctx.brain.list()).toHaveLength(1);
  });

  it('路由器关闭（旧行为）：有活任务按补充、没有按新建，同样各出一条', async () => {
    const h = await createHarness({ router: 'off' });
    h.delegate('one', { message: 'Check Beijing weather' });
    h.delegate('two', { message: 'Check exchange rates' });
    const task = h.ctx.brain.list()[0]!;
    expect(await waitAction(h, 'one')).toMatchObject({ action: 'new', delegationId: task.id });
    expect(await waitAction(h, 'two')).toMatchObject({ action: 'append', delegationId: task.id, text: 'Check exchange rates' });
  });
});

describe('用户问进度、前台没去查（兜底到期）→ unqueried', () => {
  /** 起会话前桩上录音转写（say() 模拟用户语音定稿），方言切 v4 + 总开关开（textChannelSupported=true）。 */
  async function setup() {
    const transcripts = new Set<(event: { sessionId: string; text: string; ts: number }) => void>();
    const noop = () => {};
    const h = await createHarness({
      beforeSession: (ctx) => {
        ctx.provide('recording', {
          onUserTranscript: (handler: (event: { sessionId: string; text: string; ts: number }) => void) => {
            transcripts.add(handler);
            return () => transcripts.delete(handler);
          },
          feedUserAudio: noop,
          noteUnit: noop,
          endSession: noop,
          endAssistantTurn: noop,
          feedAssistantText: noop,
          feedAssistantAudio: noop,
          flushForHandoff: async () => {},
          drainTranscripts: async () => {},
        } as unknown as Context['recording']);
        ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v5');
        ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true);
      },
    });
    const say = (text: string) => {
      for (const handler of [...transcripts]) handler({ sessionId: h.sessionId, text, ts: Date.now() });
    };
    return { ...h, say };
  }

  it('补报出去了 → detail=reported、点名任务、带用户原话与补报的进度句；前台查了就没有这一条', async () => {
    const h = await setup();
    h.delegate('tc_job', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const task = h.ctx.brain.list()[0]!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say('进度怎么样了');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    const unqueried = actionsOf(h.events).filter((event) => event.action === 'unqueried');
    expect(unqueried).toEqual([
      expect.objectContaining({ action: 'unqueried', detail: 'reported', delegationId: task.id, count: 1, text: '进度怎么样了', reply: expect.stringMatching(/^还在办/u) }),
    ]);
    expect(unqueried[0]!.toolCallId).toBeUndefined();

    // 同样的问题，这回前台在窗口内调了查询形态：只有 query，没有 unqueried
    h.say('好了没');
    vi.advanceTimersByTime(1_000);
    h.delegate('tc_query', {});
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS * 2);
    vi.useRealTimers();
    await waitAction(h, 'tc_query');
    expect(actionsOf(h.events).filter((event) => event.action === 'unqueried')).toHaveLength(1);
  });
});
