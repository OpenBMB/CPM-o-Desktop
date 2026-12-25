/**
 * 前台委派动作标记的纯函数层（store/delegationActions.ts）+ 活动流接线（store/activity.ts）+ 帧 reducer / 台账回灌：
 * - 解析与并入：宽松解析（认不出的类别整帧丢、坏字段只丢字段）、同一调用后到者覆盖、台账行重建（脏行跳过）；
 * - 老会话重建：「追加：/回答：」状态帧（首帧不算）、control 留痕（查询形态 / 路由判定 / 老格式「路由：查『X』」/ 取消 /
 *   取消全部 / 停掉另开 / 追加被拒另开 / 前台没查），同一时刻挂在几个任务上的合成一条；有新帧就不用老规则；
 * - 成行：新建任务不成行（过程组组头即标记），「原任务已在收尾、另开新任务」成行；
 * - 合并：过程组收纳之后相邻的同类合成「×N」（进度句取最新），隔着任何看得见的条目不合并；
 * - 文案：中英两语各动作的最终句子（汇报里的文案表以这里为准）；
 * - reducer / 旁观白名单 / 台账行：持有者实时帧与旁观者台账重放得到同一份动作列表。
 * 真实样例取自本机库 10-09 sess_30850ebe（4 次路由查进度 + 口头取消）与 10-14 sess_9a6ff5c9（两次追加）。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage, DelegationActionMessage, DelegationUpdateMessage, InteractionObserverFrame, WireEventRecord } from '@cpmo/protocol';
import {
  DELEGATION_ACTIONS_MAX,
  actionChipText,
  effectiveDelegationActions,
  isActionMarker,
  legacyDelegationActions,
  mergeActionRuns,
  mergeDelegationAction,
  normalizeDelegationAction,
  rebuildDelegationActions,
  shortActionTitle,
} from '../src/store/delegationActions';
import { buildActivityFeed, insertTimeGaps, type ActivityAction } from '../src/store/activity';
import { groupProcess, type FeedEntry } from '../src/store/processGroups';
import { emptyFrameView, initialFrameContext, isObserverFrame, reduceServerFrame, type SessionFrameView } from '../src/store/serverFrame';
import { frameFromWireRecord } from '../src/store/liveFollow';
import { getMessages } from '../src/i18n/messages';

const T0 = 1_791_949_000_000;
const action = (fields: Partial<DelegationActionMessage> & Pick<DelegationActionMessage, 'action'>): DelegationActionMessage => ({ type: 'delegation.action', ts: T0, ...fields });
const update = (delegationId: string, status: DelegationUpdateMessage['status'], summary: string, ts: number): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId, status, summary, ts });
const control = (taskId: string, seq: number, content: string, ts: number): BrainTaskMessage => ({ seq, taskId, role: 'user', kind: 'control', content, iteration: 0, ts });
const wireRow = (eventType: string, payload: unknown, ordinal = 1): WireEventRecord =>
  ({ id: ordinal, sessionId: 'interaction-1', generation: 1, ordinal, direction: 'down', eventType, eventJson: typeof payload === 'string' ? payload : JSON.stringify(payload), committed: false, sizeBytes: 0, createdAt: T0 + ordinal }) as WireEventRecord;

describe('解析 / 并入 / 台账重建', () => {
  it('宽松解析：认不出的类别 / 缺时刻整帧丢；坏字段（未知 detail、非字符串任务号、负计数）只丢那个字段', () => {
    expect(normalizeDelegationAction({ type: 'delegation.action', action: 'teleport', ts: 1 })).toBeUndefined();
    expect(normalizeDelegationAction({ type: 'delegation.action', action: 'query' })).toBeUndefined();
    expect(normalizeDelegationAction({ type: 'delegation.update', action: 'query', ts: 1 })).toBeUndefined();
    expect(
      normalizeDelegationAction({ type: 'delegation.action', toolCallId: 'tc', action: 'cancel', detail: 'nuke', delegationId: 7, delegationIds: ['a', 3, ''], title: '', count: -2, ts: 5 }),
    ).toEqual({ type: 'delegation.action', toolCallId: 'tc', action: 'cancel', delegationIds: ['a'], ts: 5 });
  });

  it('并入：同一调用后到者覆盖、时刻升序、尾部保留上限；台账行重建跳过脏行', () => {
    let list = mergeDelegationAction([], action({ toolCallId: 'b', action: 'query', ts: T0 + 2 }));
    list = mergeDelegationAction(list, action({ toolCallId: 'a', action: 'append', text: '一', ts: T0 + 1 }));
    list = mergeDelegationAction(list, action({ toolCallId: 'a', action: 'append', text: '二', ts: T0 + 1 }));
    expect(list.map((item) => [item.toolCallId, item.text])).toEqual([['a', '二'], ['b', undefined]]);
    let many: DelegationActionMessage[] = [];
    for (let i = 0; i < DELEGATION_ACTIONS_MAX + 5; i += 1) many = mergeDelegationAction(many, action({ toolCallId: `t${i}`, action: 'query', ts: T0 + i }));
    expect(many).toHaveLength(DELEGATION_ACTIONS_MAX);
    expect(many[0]!.toolCallId).toBe('t5');
    expect(
      rebuildDelegationActions([
        wireRow('delegation.action', action({ toolCallId: 'x', action: 'cancel', delegationId: 'task_1', ts: T0 + 9 }), 1),
        wireRow('delegation.action', '{broken', 2),
        wireRow('delegation.update', update('task_1', 'running', '追加：别的', T0), 3),
        wireRow('delegation.action', action({ toolCallId: 'y', action: 'teleport' as never }), 4),
      ]),
    ).toEqual([action({ toolCallId: 'x', action: 'cancel', delegationId: 'task_1', ts: T0 + 9 })]);
  });
});

describe('老会话按已有帧重建', () => {
  it('状态帧：首个非终态帧是任务原话不算，其后的「追加：」「回答：」各一条；终态帧不算（真实样例 sess_9a6ff5c9）', () => {
    const events = [
      update('task_649480fb', 'running', '处理的怎么样了这么久的吗我没有看到授权链接。你用卡片再发我一条', T0),
      update('task_649480fb', 'running', '追加：什么也看不见', T0 + 25_000),
      update('task_649480fb', 'running', '追加：我已经授权了,你继续吧', T0 + 69_000),
      update('task_c0', 'running', '帮我查机票', T0 + 70_000),
      update('task_c0', 'running', '回答：从上海走', T0 + 80_000),
      update('task_649480fb', 'cancelled', '追加：这不是追加（终态帧）', T0 + 272_000),
    ];
    expect(legacyDelegationActions(events, {})).toEqual([
      action({ action: 'append', delegationId: 'task_649480fb', text: '什么也看不见', ts: T0 + 25_000 }),
      action({ action: 'append', delegationId: 'task_649480fb', text: '我已经授权了,你继续吧', ts: T0 + 69_000 }),
      action({ action: 'answer', delegationId: 'task_c0', text: '从上海走', ts: T0 + 80_000 }),
    ]);
  });

  it('control 留痕：查进度三种写法、取消（单个 / 全部 / 停掉另开）、追加被拒另开、前台没查；其余留痕不算（真实样例 sess_30850ebe）', () => {
    const t = 'task_884b8e03';
    const messages = {
      [t]: [
        control(t, 40, '路由：查『Codex 快速盘点近期 AI 新闻，并整理成…』的进度——询问任务进度（模型判定）', T0 + 1),
        control(t, 41, '前台查进度（查询形态）：还在办：第3轮，同时做4件事，已完成4件，已用25秒。', T0 + 2),
        control(t, 42, '前台查进度（路由判定）：还在办：第6轮，正在交给子智能体处理，已用60秒。——查进度 / 催促（规则判定，把握 0.92）', T0 + 3),
        control(t, 43, '用户问进度，前台没查——系统补报：还在办：第6轮，已用90秒。', T0 + 4),
        control(t, 44, '用户问进度，前台没查——当前语音通道不支持补报，仅记录：还在办：第6轮。', T0 + 5),
        control(t, 91, '【新管道】tc_000006：Codex 的 AI 新闻 HTML 任务停掉。', T0 + 6),
        control(t, 93, '路由：取消『Codex 快速盘点近期 AI 新闻，并整理成…』——用户明确要求停止该任务（模型判定）', T0 + 7),
        control(t, 94, '路由：新建独立任务（与在办任务并行）——与在办任务无关（模型判定）', T0 + 8),
      ],
      task_b: [
        control('task_b', 5, '路由：取消『查天气』——取消类短句（全部任务）（规则判定，把握 0.95）；已停止 3 个任务', T0 + 10),
        control('task_b', 6, '路由：取消『订机票』——取消类短句（带接续要求）（规则判定，把握 0.88）；已停止 1 个任务，按接续要求另开新任务', T0 + 11),
        control('task_b', 7, '路由：追加到『查北京天气』——改条件 / 补充（模型判定）；目标任务已在收尾或已结束，改为新建', T0 + 12),
      ],
    };
    const ids = (id: string) => ({ delegationId: id, delegationIds: [id] });
    expect(legacyDelegationActions([], messages)).toEqual([
      action({ action: 'query', title: 'Codex 快速盘点近期 AI 新闻，并整理成…', ...ids(t), count: 1, ts: T0 + 1 }),
      action({ action: 'query', reply: '还在办：第3轮，同时做4件事，已完成4件，已用25秒。', ...ids(t), count: 1, ts: T0 + 2 }),
      action({ action: 'query', reply: '还在办：第6轮，正在交给子智能体处理，已用60秒。', ...ids(t), count: 1, ts: T0 + 3 }),
      action({ action: 'unqueried', detail: 'reported', reply: '还在办：第6轮，已用90秒。', ...ids(t), ts: T0 + 4 }),
      action({ action: 'unqueried', reply: '还在办：第6轮。', ...ids(t), ts: T0 + 5 }),
      action({ action: 'cancel', title: 'Codex 快速盘点近期 AI 新闻，并整理成…', ...ids(t), ts: T0 + 7 }),
      action({ action: 'cancel', detail: 'all', count: 3, title: '查天气', ...ids('task_b'), ts: T0 + 10 }),
      action({ action: 'cancel', detail: 'follow_up', title: '订机票', ...ids('task_b'), ts: T0 + 11 }),
      action({ action: 'new', detail: 'target_finished', title: '查北京天气', ...ids('task_b'), ts: T0 + 12 }),
    ]);
  });

  it('同一时刻同一句挂在几个任务上（查询形态说到多个任务）→ 合成一条，按任务数说', () => {
    const line = '前台查进度（查询形态）：两个任务都在办：查天气第2轮、订机票在等你确认。';
    const merged = legacyDelegationActions([], { a: [control('a', 3, line, T0)], b: [control('b', 9, line, T0)] });
    expect(merged).toEqual([action({ action: 'query', reply: '两个任务都在办：查天气第2轮、订机票在等你确认。', delegationIds: ['a', 'b'], count: 2, ts: T0 })]);
  });

  it('effectiveDelegationActions：本会话有新帧就只用新帧（不与老规则两套并存）；一帧都没有才按老规则重建', () => {
    const events = [update('t', 'running', '查天气', T0), update('t', 'running', '追加：改成上海', T0 + 1)];
    const fresh = [action({ toolCallId: 'tc_1', action: 'new', delegationId: 't', ts: T0 }), action({ toolCallId: 'tc_2', action: 'append', delegationId: 't', text: '改成上海', ts: T0 + 1 })];
    expect(effectiveDelegationActions(fresh, events, {})).toEqual(fresh);
    expect(effectiveDelegationActions([], events, {})).toEqual([action({ action: 'append', delegationId: 't', text: '改成上海', ts: T0 + 1 })]);
  });
});

describe('成行 / 合并', () => {
  it('新建任务不成行（过程组组头即标记），另开新任务（原任务已在收尾）成行；其余都成行', () => {
    expect(isActionMarker({ action: 'new' })).toBe(false);
    expect(isActionMarker({ action: 'new', detail: 'target_finished' })).toBe(true);
    for (const kind of ['append', 'answer', 'cancel', 'query', 'rejected', 'unqueried'] as const) expect(isActionMarker({ action: kind })).toBe(true);
  });

  /** 活动流全链：建流 → 时间分隔线 → 过程组 → 相邻同类合并（与 ActivityStream 同一顺序）。 */
  const pipeline = (input: Parameters<typeof buildActivityFeed>[0]): FeedEntry[] => mergeActionRuns(groupProcess(insertTimeGaps(buildActivityFeed(input)), new Map(), T0 + 60_000));
  const kinds = (entries: FeedEntry[]) => entries.map((entry) => (entry.kind === 'action' ? `action:${entry.action}${entry.repeat !== undefined ? `×${entry.repeat}` : ''}` : entry.kind));

  it('标记落在发生的时刻、不收进过程组；组内中间消息不算隔开：相邻的同任务查进度合成「×N」、进度句取最新', () => {
    const entries = pipeline({
      transcript: [
        { id: 1, role: 'user', text: '帮我查一下亚运会奖牌', ts: T0, closed: true },
        { id: 2, role: 'user', text: '我说的是亚运会。', ts: T0 + 8_000, closed: true },
        { id: 3, role: 'user', text: '进度怎么样？', ts: T0 + 20_000, closed: true },
      ],
      delegationEvents: [update('t', 'running', '2024年巴黎奥运会中国队金牌、银牌、铜牌数量', T0 + 1_000), update('t', 'running', '追加：我说的是亚运会', T0 + 9_000)],
      messagesByDelegation: { t: [{ seq: 1, taskId: 't', role: 'assistant', kind: 'progress', content: '第 2 轮', iteration: 2, ts: T0 + 21_500 }] },
      actions: [
        action({ toolCallId: 'tc_1', action: 'new', delegationId: 't', ts: T0 + 1_000 }),
        action({ toolCallId: 'tc_2', action: 'append', delegationId: 't', text: '我说的是亚运会', ts: T0 + 9_000 }),
        action({ toolCallId: 'tc_3', action: 'query', delegationId: 't', count: 1, reply: '还在办：第1轮', ts: T0 + 21_000 }),
        action({ toolCallId: 'tc_4', action: 'query', delegationId: 't', count: 1, reply: '还在办：第2轮', ts: T0 + 22_000 }),
      ],
      interrupts: [],
    });
    expect(kinds(entries)).toEqual(['utterance', 'process', 'utterance', 'action:append', 'utterance', 'action:query×2']);
    const merged = entries[5] as ActivityAction;
    expect(merged).toMatchObject({ reply: '还在办：第2轮', ts: T0 + 21_000, endTs: T0 + 22_000 });
  });

  it('隔着话语 / 别的动作不合并；补充只有一字不差才合并；取消从不合并', () => {
    const entries = pipeline({
      transcript: [{ id: 1, role: 'user', text: '好了没', ts: T0 + 2_000, closed: true }],
      delegationEvents: [],
      messagesByDelegation: {},
      actions: [
        action({ toolCallId: 'q1', action: 'query', delegationId: 't', ts: T0 + 1_000 }),
        action({ toolCallId: 'q2', action: 'query', delegationId: 't', ts: T0 + 3_000 }),
        action({ toolCallId: 'a1', action: 'append', delegationId: 't', text: '改成上海', ts: T0 + 4_000 }),
        action({ toolCallId: 'a2', action: 'append', delegationId: 't', text: '改成上海', ts: T0 + 5_000 }),
        action({ toolCallId: 'a3', action: 'append', delegationId: 't', text: '改成广州', ts: T0 + 6_000 }),
        action({ toolCallId: 'c1', action: 'cancel', delegationId: 't', ts: T0 + 7_000 }),
        action({ toolCallId: 'c2', action: 'cancel', delegationId: 't', ts: T0 + 8_000 }),
        action({ toolCallId: 'q3', action: 'query', delegationId: 'other', ts: T0 + 9_000 }),
      ],
      interrupts: [],
    });
    expect(kinds(entries)).toEqual(['action:query', 'utterance', 'action:query', 'action:append×2', 'action:append', 'action:cancel', 'action:cancel', 'action:query']);
  });
});

describe('芯片文案（中英最终句子）', () => {
  const zh = getMessages('zh-CN').activity.actions;
  const en = getMessages('en').activity.actions;
  const title = '2024年巴黎奥运会中国队金牌、银牌、铜牌数量';
  const both = (item: Parameters<typeof actionChipText>[0]) => [actionChipText(item, zh), actionChipText(item, en)];

  it('补充 / 回答 / 另开：任务名截到 18 字，原话跟在冒号后', () => {
    expect(shortActionTitle(title)).toBe('2024年巴黎奥运会中国队金牌、银…');
    expect(both({ action: 'append', title, text: '我说的是亚运会' })).toEqual([
      { label: '已补充到任务「2024年巴黎奥运会中国队金牌、银…」：我说的是亚运会' },
      { label: 'Added to task “2024年巴黎奥运会中国队金牌、银…”: 我说的是亚运会' },
    ]);
    expect(both({ action: 'append', detail: 'over_cap', title: '查天气', text: '订机票' })).toEqual([
      { label: '并行任务已满，已补充到任务「查天气」：订机票' },
      { label: 'Too many tasks at once — added to task “查天气”: 订机票' },
    ]);
    expect(both({ action: 'answer', title: '帮我查明天的机票', text: '从上海走' })).toEqual([
      { label: '已回答任务「帮我查明天的机票」的提问：从上海走' },
      { label: 'Answered the question from task “帮我查明天的机票”: 从上海走' },
    ]);
    expect(both({ action: 'new', detail: 'target_finished', title: '查北京天气' })).toEqual([
      { label: '任务「查北京天气」已在收尾，这句另开了新任务' },
      { label: 'Task “查北京天气” was wrapping up, so this started a new task' },
    ]);
  });

  it('取消：单个 / 全部 / 停掉另开 / 已在停止中 / 已结束', () => {
    expect(both({ action: 'cancel', title: '查天气' })).toEqual([{ label: '已取消任务「查天气」' }, { label: 'Cancelled task “查天气”' }]);
    expect(both({ action: 'cancel', detail: 'all', count: 3 })).toEqual([{ label: '已取消全部任务（3 个）' }, { label: 'Cancelled all tasks (3)' }]);
    expect(both({ action: 'cancel', detail: 'follow_up', title: '订机票' })).toEqual([
      { label: '已停止任务「订机票」，按新要求另开任务' },
      { label: 'Stopped task “订机票” and started over with the new request' },
    ]);
    expect(both({ action: 'cancel', detail: 'already_stopping', title: '查天气' })).toEqual([{ label: '任务「查天气」已在停止中' }, { label: 'Task “查天气” is already stopping' }]);
    expect(both({ action: 'cancel', detail: 'already_ended', title: '查天气' })).toEqual([
      { label: '任务「查天气」已经结束，没有可取消的' },
      { label: 'Task “查天气” had already finished — nothing to cancel' },
    ]);
  });

  it('查进度：一个任务点名 + 进度句；多个只说个数；没有任务不重复进度句；前台没去查（补报 / 只记录）', () => {
    expect(both({ action: 'query', delegationId: 't', title: '查天气', reply: '还在办：第2轮，正在联网搜索，已用30秒。' })).toEqual([
      { label: '查询了任务「查天气」的进度', reply: '还在办：第2轮，正在联网搜索，已用30秒。' },
      { label: 'Checked progress of task “查天气”', reply: '还在办：第2轮，正在联网搜索，已用30秒。' },
    ]);
    expect(both({ action: 'query', delegationIds: ['a', 'b'], count: 2, reply: '两个任务都在办' })).toEqual([
      { label: '查询了 2 个任务的进度', reply: '两个任务都在办' },
      { label: 'Checked progress of 2 tasks', reply: '两个任务都在办' },
    ]);
    expect(both({ action: 'query', count: 0, reply: '现在没有在办的后台任务。' })).toEqual([{ label: '查询了后台进度：没有在办的任务' }, { label: 'Checked progress: no tasks in progress' }]);
    expect(both({ action: 'unqueried', detail: 'reported', delegationId: 't', reply: '还在办：第3轮' })).toEqual([
      { label: '助手没去查进度，已自动补报', reply: '还在办：第3轮' },
      { label: "The assistant didn't check progress — reported it automatically", reply: '还在办：第3轮' },
    ]);
    expect(both({ action: 'unqueried', delegationId: 't' })).toEqual([{ label: '助手没去查进度' }, { label: "The assistant didn't check progress" }]);
  });

  it('没有转入后台：空内容 / 未开放 / 本会话不接后台 / 目标刚被停下 / 提问已关闭；任务名缺失时按任务号补，再缺就泛指', () => {
    expect(both({ action: 'rejected', detail: 'empty' })).toEqual([{ label: '没有转入后台：委派内容是空的' }, { label: 'Not handed to the background: the request was empty' }]);
    expect(both({ action: 'rejected', detail: 'disabled' })).toEqual([{ label: '没有转入后台：委派功能没有开放' }, { label: 'Not handed to the background: delegation is not available' }]);
    expect(both({ action: 'rejected', detail: 'backend_off' })).toEqual([{ label: '没有转入后台：本会话不接后台' }, { label: 'Not handed to the background: this session has no background' }]);
    expect(both({ action: 'rejected', detail: 'target_stopped', title: '查天气' })).toEqual([
      { label: '任务「查天气」已停，这句没有再转过去' },
      { label: "Task “查天气” was stopped — this wasn't passed on" },
    ]);
    expect(both({ action: 'rejected', detail: 'prompt_closed' })).toEqual([{ label: '提问已经关闭，这句回答没有转过去' }, { label: "The question had already closed — this answer wasn't passed on" }]);
    expect(actionChipText({ action: 'cancel', delegationId: 'task_1' }, zh, (id) => (id === 'task_1' ? '查天气' : undefined))).toEqual({ label: '已取消任务「查天气」' });
    expect(actionChipText({ action: 'append', text: '改成上海' }, zh)).toEqual({ label: '已补充到后台任务：改成上海' });
    expect(actionChipText({ action: 'append', text: '改成上海' }, en)).toEqual({ label: 'Added to a background task: 改成上海' });
  });

  it('六语都有这组文案（非空、带参数的照样出句子）', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const words = getMessages(locale).activity.actions;
      for (const item of [
        { action: 'append', title: 'X', text: 'Y' },
        { action: 'cancel', detail: 'all', count: 2 },
        { action: 'query', delegationId: 't', title: 'X', reply: 'R' },
        { action: 'unqueried', detail: 'reported' },
        { action: 'rejected', detail: 'target_stopped', title: 'X' },
      ] as const) {
        const { label } = actionChipText(item, words);
        expect(label.trim()).not.toBe('');
        if ('title' in item) expect(label).toContain('X');
      }
      expect(words.repeat(3)).toContain('3');
    }
  });
});

describe('reducer / 旁观白名单 / 台账回灌同一口径', () => {
  it('delegation.action 是旁观帧；持有者实时帧与旁观者按台账行重放得到同一份动作列表（同一调用重复到达只留一条）', () => {
    const frames: InteractionObserverFrame[] = [
      { type: 'delegation.update', delegationId: 't', status: 'running', summary: '查天气', ts: T0 },
      action({ toolCallId: 'tc_1', action: 'new', delegationId: 't', title: '查天气', ts: T0 }),
      action({ toolCallId: 'tc_2', action: 'append', delegationId: 't', title: '查天气', text: '改成上海', ts: T0 + 1_000 }),
      action({ toolCallId: 'tc_2', action: 'append', delegationId: 't', title: '查天气', text: '改成上海', ts: T0 + 1_000 }),
      action({ toolCallId: 'tc_3', action: 'query', delegationId: 't', count: 1, reply: '还在办：第1轮', ts: T0 + 2_000 }),
    ];
    expect(frames.every((frame) => isObserverFrame(frame))).toBe(true);
    const run = (input: readonly InteractionObserverFrame[]): SessionFrameView => {
      let view = emptyFrameView();
      let ctx = initialFrameContext();
      for (const frame of input) {
        const result = reduceServerFrame(view, frame, ctx, { now: T0 });
        ctx = result.ctx;
        if (result.view !== null) view = { ...view, ...result.view };
      }
      return view;
    };
    const holder = run(frames);
    const replayed = run(frames.map((frame, index) => frameFromWireRecord(wireRow(frame.type, frame, index + 1))!).filter((frame) => frame !== undefined));
    expect(holder.delegationActions.map((item) => item.toolCallId)).toEqual(['tc_1', 'tc_2', 'tc_3']);
    expect(replayed.delegationActions).toEqual(holder.delegationActions);
    expect(rebuildDelegationActions(frames.map((frame, index) => wireRow(frame.type, frame, index + 1)))).toEqual(holder.delegationActions);
  });
});
