/**
 * 委派路由器：前台 delegate_task(message) 到达且本会话已有后台任务时的五种判定 + 三种模式（hybrid 默认 / llm / rules）
 * + 回落 + 并行上限 + 串行顺序 + 4096 上下文预算，以及每个前台调用恰好闭合一次（红线 §14.9）。
 * 判定模型用 RouterStub（BrainConfig.routerLlm），后台用 SteppedLlm。整栈用例默认跑产品默认的 hybrid 模式——
 * 英文消息规则判不出（把握度低），照样交给桩判定模型；专测模型超时 / 回落的用例显式切到 llm 模式。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as brainPlugin from '../src/plugins/brain';
import {
  ROUTER_CONTEXT_TOKENS,
  ROUTER_OUTPUT_TOKENS,
  ROUTER_SYSTEM_PROMPT,
  ROUTER_TOKEN_MARGIN,
  RULE_CONFIDENT,
  buildRouterMessages,
  decideRoute,
  describeVerdict,
  estimateRouterTokens,
  estimateTokens,
  fallbackRoute,
  fitsRouterBudget,
  parseRouterOutput,
  ruleRoute,
  syncRoute,
  type RouterInput,
} from '../src/plugins/interaction-bridge/delegation-router';
import { ROUTER_MAX_TOKENS } from '../src/plugins/brain/router-llm';
import type { LlmMessage } from '../src/plugins/brain';
import {
  RouterStub,
  advance,
  askRound,
  cleanupHarnesses,
  createHarness,
  expectEachClosedOnce,
  final,
  taskIdIn,
  tick,
  toolRound,
} from './delegation-harness';

afterEach(cleanupHarnesses);

const json = (value: Record<string, unknown>) => JSON.stringify(value);
const promptIdIn = (messages: LlmMessage[]) => /id=(prompt_[A-Za-z0-9]+)/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];

const INPUT: RouterInput = {
  tasks: [
    { id: 'task_weather', request: '查明天北京的天气', appends: [], status: '第1轮，正在联网搜索' },
    { id: 'task_flight', request: '订周五去上海的机票', appends: ['要经济舱'], status: '在等你回答' },
  ],
  prompt: { id: 'prompt_city', taskId: 'task_flight', question: '从哪个城市出发？', options: ['北京', '上海'] },
  recent: [{ role: 'user', text: '帮我订周五去上海的机票' }],
  message: '从北京走',
};

describe('判定层（纯函数）', () => {
  it('规则：没有活任务也没有待答提问 → new；否则交给模型', () => {
    expect(ruleRoute({ tasks: [], recent: [], message: '查天气' })?.decision).toEqual({ route: 'new' });
    expect(ruleRoute(INPUT)).toBeUndefined();
  });

  it('回落（规则引擎的结论）：取消 / 查进度短句按规则认；问句与换题不当回答；像回答的短句交给待答提问（不论属于哪个任务）；其余追加', () => {
    const route = (message: string, extra: Partial<RouterInput> = {}) => fallbackRoute({ ...INPUT, ...extra, message }, '超时').decision;
    const answerCity = { route: 'answer', promptId: 'prompt_city', taskId: 'task_flight' };
    // 待答提问：命中选项 / 像回答的短句 → answer
    expect(route('从北京走')).toEqual(answerCity);
    expect(route('上海吧')).toEqual(answerCity);
    // 提问挂在较早的任务上也照样当回答（不再只认「最新任务的提问」）
    expect(route('从北京走', { prompt: { ...INPUT.prompt!, taskId: 'task_weather' } })).toEqual({ route: 'answer', promptId: 'prompt_city', taskId: 'task_weather' });
    // 冒烟第 10 条：正在等出发城市时问「今天是几号」——换题问句，不当答案提交；与在办任务无关，另开新任务
    // （塞给卡在提问上的机票任务要等提问超时才被读到）
    expect(route('对了，今天是几号来着')).toEqual({ route: 'new' });
    // 「为什么这么慢」是催进度：回一句进度话（在等回答时就是那个问题）
    expect(route('为什么这么慢？')).toEqual({ route: 'query', taskId: 'task_flight' });
    // 取消类短句 → cancel；带新条件的不算取消（命中提问选项的照样是回答）
    expect(route('算了不用查了')).toEqual({ route: 'cancel', taskId: 'task_flight' });
    expect(route('那就取消吧')).toEqual({ route: 'cancel', taskId: 'task_flight' });
    expect(route('算了，改成上海')).toEqual(answerCity);
    // 查进度类短句 → query
    expect(route('查到了吗')).toEqual({ route: 'query', taskId: 'task_flight' });
    expect(route('还要多久？')).toEqual({ route: 'query', taskId: 'task_flight' });
    // 长句不当回答；没有待答提问 → 追加（「北京」只是撞上一个城市名，不算点名查北京天气，按最近对话挑机票）；没有任务 → 新建
    expect(route('我想先确认一下这次出差的整体行程安排再说出发城市的事情')).toEqual({ route: 'append', taskId: 'task_flight' });
    expect(route('从北京走', { prompt: undefined })).toEqual({ route: 'append', taskId: 'task_flight' });
    expect(fallbackRoute({ tasks: [], recent: [], message: '查天气' }, '超时').decision).toEqual({ route: 'new' });
    // 回落判定带着规则的把握度与理由
    expect(fallbackRoute({ ...INPUT, message: '查到了吗' }, '超时')).toMatchObject({ via: 'fallback', rules: { rule: 'progress' } });
  });

  /** 单任务（查天气）的输入：没点名也不会有「挑哪个任务」的不确定。 */
  const single = (message: string): RouterInput => ({ tasks: [INPUT.tasks[0]!], recent: [], message });

  it('三种模式的同步判定：rules 恒同步；hybrid 规则有把握才同步；llm 只有「没有活任务」同步；模型不可用一律回落规则', () => {
    const confident = single('查到了吗');
    const unsure: RouterInput = { ...INPUT, prompt: undefined, message: 'Change it please' };
    const empty: RouterInput = { tasks: [], recent: [], message: '查天气' };
    expect(syncRoute(confident, 'hybrid', true)).toMatchObject({ via: 'rule', decision: { route: 'query' }, mode: 'hybrid' });
    expect(syncRoute(unsure, 'hybrid', true)).toBeUndefined();
    expect(syncRoute(unsure, 'rules', true)).toMatchObject({ via: 'rule', decision: { route: 'append' } });
    expect(syncRoute(confident, 'llm', true)).toBeUndefined();
    expect(syncRoute(empty, 'llm', true)).toMatchObject({ via: 'rule', decision: { route: 'new' } });
    expect(syncRoute(unsure, 'hybrid', false)).toMatchObject({ via: 'fallback', reason: expect.stringContaining('判定模型不可用') });
    expect(syncRoute(confident, 'llm', false)).toMatchObject({ via: 'fallback', decision: { route: 'query' } });
    // 门槛口径：hybrid 采用的规则结论把握度一定 ≥ RULE_CONFIDENT
    expect(syncRoute(confident, 'hybrid', true)!.rules.confidence).toBeGreaterThanOrEqual(RULE_CONFIDENT);
  });

  it('hybrid：规则有把握不发请求；拿不准问模型（结论带着规则当时的看法）；模型失败回落规则', async () => {
    const calls: LlmMessage[][] = [];
    const complete = async (messages: LlmMessage[]) => {
      calls.push(messages);
      return json({ route: 'new', reason: '无关' });
    };
    await expect(decideRoute(single('算了不用查了'), complete, 'hybrid')).resolves.toMatchObject({ via: 'rule', decision: { route: 'cancel' } });
    expect(calls).toHaveLength(0);
    // 两个任务、没点名的取消：破坏性动作交给模型确认
    await expect(decideRoute({ ...INPUT, message: '算了不用查了' }, complete, 'hybrid')).resolves.toMatchObject({ via: 'llm', rules: { rule: 'cancel' } });
    expect(calls).toHaveLength(1);
    calls.length = 0;
    const english: RouterInput = { ...INPUT, prompt: undefined, message: 'Book a hotel too' };
    const asked = await decideRoute(english, complete, 'hybrid');
    expect(asked).toMatchObject({ via: 'llm', decision: { route: 'new' }, mode: 'hybrid', rules: { rule: 'default' } });
    expect(asked.rules.confidence).toBeLessThan(RULE_CONFIDENT);
    expect(calls).toHaveLength(1);
    const failed = await decideRoute(english, async () => { throw new Error('boom'); }, 'hybrid');
    expect(failed).toMatchObject({ via: 'fallback', decision: { route: 'append' }, reason: expect.stringContaining('判定失败') });
    // rules 模式从不调用模型
    await expect(decideRoute(english, complete, 'rules')).resolves.toMatchObject({ via: 'rule' });
    expect(calls).toHaveLength(1);
  });

  it('留痕文案写明是规则判的还是模型判的（含规则把握度）', async () => {
    const ruled = syncRoute(single('查到了吗'), 'hybrid', true)!;
    expect(describeVerdict(ruled, '查明天北京的天气')).toBe('路由：查『查明天北京的天气』的进度——查进度 / 催促（规则判定，把握 0.92）');
    const asked = await decideRoute({ ...INPUT, prompt: undefined, message: 'Book a hotel too' }, async () => json({ route: 'new', reason: '与机票无关' }), 'hybrid');
    expect(describeVerdict(asked, undefined)).toMatch(/^路由：新建独立任务（与在办任务并行）——与机票无关（模型判定；规则把握 0\.\d\d，交给模型）$/);
    const llmOnly = await decideRoute(single('查到了吗'), async () => json({ route: 'query' }), 'llm');
    expect(describeVerdict(llmOnly, undefined)).toContain('（模型判定）');
    expect(describeVerdict(fallbackRoute(single('查到了吗'), '超时'), undefined)).toContain('（回落规则，把握 0.92）');
  });

  it('解析：严格校验 id 只能来自列表；容忍围栏；缺 taskId 取最新；answer 只认队首提问', () => {
    expect(parseRouterOutput('{"route":"append","taskId":"task_weather","reason":"改城市"}', INPUT)?.decision).toEqual({ route: 'append', taskId: 'task_weather' });
    expect(parseRouterOutput('```json\n{"route":"cancel","taskId":"task_flight"}\n```', INPUT)?.decision).toEqual({ route: 'cancel', taskId: 'task_flight' });
    expect(parseRouterOutput('{"route":"query"}', INPUT)?.decision).toEqual({ route: 'query', taskId: 'task_flight' });
    expect(parseRouterOutput('{"route":"answer"}', INPUT)?.decision).toEqual({ route: 'answer', promptId: 'prompt_city', taskId: 'task_flight' });
    expect(parseRouterOutput('{"route":"new"}', INPUT)?.decision).toEqual({ route: 'new' });
    // 编出来的 id / 不认识的 route / 非 JSON → 作废（调用方回落）
    expect(parseRouterOutput('{"route":"append","taskId":"task_made_up"}', INPUT)).toBeUndefined();
    expect(parseRouterOutput('{"route":"answer","promptId":"prompt_other"}', INPUT)).toBeUndefined();
    expect(parseRouterOutput('{"route":"delete"}', INPUT)).toBeUndefined();
    expect(parseRouterOutput('我觉得应该追加', INPUT)).toBeUndefined();
    expect(parseRouterOutput('{"route":"answer"}', { ...INPUT, prompt: undefined })).toBeUndefined();
  });

  it('只有明确要求全停且模型未指定任务时才取消全部，缺 id 本身不足以全停', () => {
    const input = { ...INPUT, message: '全部取消吧' };
    const cancel = json({ route: 'cancel' });
    expect(parseRouterOutput(cancel, input)?.decision).toEqual({ route: 'cancel', taskId: 'task_flight', additionalTaskIds: ['task_weather'] });
    expect(parseRouterOutput(cancel, { ...input, message: '取消吧' })?.decision).toEqual({ route: 'cancel', taskId: 'task_flight' });
    expect(parseRouterOutput(cancel, { ...input, message: '天气都不用查了' })?.decision).toEqual({ route: 'cancel', taskId: 'task_weather' });
    // 即使模型点名的就是规则选的最新任务，也只执行单项取消。
    const named = { route: 'cancel', taskId: 'task_flight' };
    expect(parseRouterOutput(json(named), input)?.decision).toEqual(named);
  });

  it('判定请求：静态规则整段在 system（跨调用不变），任务列表/提问/对话/新消息全在 user', () => {
    const [system, user] = buildRouterMessages(INPUT);
    expect(system).toEqual({ role: 'system', content: ROUTER_SYSTEM_PROMPT });
    for (const fragment of ['task_weather', 'task_flight', 'prompt_city', '从哪个城市出发？', '要经济舱', '用户刚说：「从北京走」']) {
      expect(user!.content).toContain(fragment);
    }
    expect(ROUTER_SYSTEM_PROMPT).not.toContain('task_');
  });

  it('decideRoute 永不抛错：模型抛错 / 输出不合法 / 不可用一律回落', async () => {
    await expect(decideRoute(INPUT, async () => { throw new Error('boom'); }, 'llm')).resolves.toMatchObject({ via: 'fallback' });
    await expect(decideRoute(INPUT, async () => 'nonsense', 'llm')).resolves.toMatchObject({ via: 'fallback' });
    await expect(decideRoute(INPUT, undefined, 'llm')).resolves.toMatchObject({ via: 'fallback' });
    await expect(decideRoute(INPUT, async () => json({ route: 'new' }), 'llm')).resolves.toMatchObject({ via: 'llm', decision: { route: 'new' } });
  });
});

describe('判定请求的 4096 上下文预算', () => {
  /** 一组远超上限的输入：20 个长需求任务（每个 10 条长追加）、超长提问 + 50 个长选项、50 句长对话、上万字新消息。 */
  function hugeInput(): RouterInput {
    const long = (seed: string, count: number) => seed.repeat(count);
    const tasks = Array.from({ length: 20 }, (_, index) => ({
      id: `task_${String(index).padStart(8, '0')}`,
      request: long(`第${index}件事要查的天气机票酒店股价`, 300),
      appends: Array.from({ length: 10 }, () => long('再补充一个很长很长的条件', 100)),
      status: long('第3轮，正在联网搜索', 50),
    }));
    return {
      tasks,
      prompt: { id: 'prompt_huge', taskId: tasks[0]!.id, question: long('从哪个城市出发', 500), options: Array.from({ length: 50 }, (_, index) => long(`选项${index}`, 80)) },
      recent: Array.from({ length: 50 }, (_, index) => ({ role: index % 2 === 0 ? ('user' as const) : ('assistant' as const), text: long('很长的一句对话内容', 200) })),
      message: long('用户说了一段非常非常长的话', 1_000),
    };
  }

  it('输出上限 256 与判定层的预算口径一致', () => {
    expect(ROUTER_MAX_TOKENS).toBe(256);
    expect(ROUTER_OUTPUT_TOKENS).toBe(ROUTER_MAX_TOKENS);
    expect(ROUTER_CONTEXT_TOKENS).toBe(4096);
  });

  it('token 估算：中文每字 1 token、ASCII 约 3 字符 1 token、四字节字符按 2', () => {
    expect(estimateTokens('改成上海')).toBe(4);
    expect(estimateTokens('task_3f9a1c2e')).toBe(5);
    expect(estimateTokens('好😀')).toBe(3);
    expect(estimateTokens('')).toBe(0);
  });

  it('超长输入：请求体估算（含 20% 余量）+ 256 输出仍 ≤ 4096；各项按上限截断，待答提问所属的任务保证在列', () => {
    const input = hugeInput();
    const messages = buildRouterMessages(input);
    expect(fitsRouterBudget(messages)).toBe(true);
    const estimate = estimateRouterTokens(messages);
    expect(Math.ceil(estimate * (1 + ROUTER_TOKEN_MARGIN)) + ROUTER_OUTPUT_TOKENS).toBeLessThanOrEqual(ROUTER_CONTEXT_TOKENS);
    const user = messages.find((message) => message.role === 'user')!.content;
    // 活任务最多 5 个，提问所属的最旧任务（task_00000000）被换进来、最新的那个在
    const listed = [...user.matchAll(/^\d+\. id=(task_\d+)/gm)].map((match) => match[1]);
    expect(listed).toHaveLength(5);
    expect(listed).toContain('task_00000000');
    expect(listed).toContain('task_00000019');
    // 每个原始需求 ≤80 字、最近追加 ≤2 条每条 ≤40 字、新消息 ≤300 字、最近对话合计 ≤300 字、选项 ≤6 个
    for (const line of user.split('\n').filter((item) => /^\d+\. id=/.test(item))) {
      const request = /：「([^」]*)」/.exec(line)![1]!;
      expect(Array.from(request).length).toBeLessThanOrEqual(80);
      const appends = [...line.matchAll(/「([^」]*)」/g)].slice(1).map((match) => match[1]!);
      expect(appends.length).toBeLessThanOrEqual(2);
      for (const item of appends) expect(Array.from(item).length).toBeLessThanOrEqual(40);
    }
    const said = /用户刚说：「([^」]*)」/.exec(user)![1]!;
    expect(Array.from(said).length).toBeLessThanOrEqual(300);
    const dialogue = user.split('\n').filter((line) => /^(用户|助手)：/.test(line)).map((line) => line.replace(/^(用户|助手)：/, ''));
    expect(dialogue.reduce((sum, line) => sum + Array.from(line).length, 0)).toBeLessThanOrEqual(300);
    const options = /｜选项：(.*)$/m.exec(user)![1]!.split('、');
    expect(options.length).toBeLessThanOrEqual(6);
    // system 段原样不动（静态前缀）
    expect(messages[0]).toEqual({ role: 'system', content: ROUTER_SYSTEM_PROMPT });
  });

  it('常规输入不截断：任务需求、追加、对话、新消息原样进请求', () => {
    const [, user] = buildRouterMessages(INPUT);
    for (const fragment of ['查明天北京的天气', '订周五去上海的机票', '要经济舱', '帮我订周五去上海的机票', '用户刚说：「从北京走」']) {
      expect(user!.content).toContain(fragment);
    }
    expect(user!.content).not.toContain('…');
  });
});

describe('前台提示词与路由器语义一致', () => {
  it('固定委派协议保持 main 的训练分布口径，只多两句与训练模板一致的话；查询引导只在 queryTaskProgressEnabled 打开时追加', async () => {
    const { FOREGROUND_DELEGATION_PROTOCOL } = await import('../src/plugins/interaction-bridge');
    // main 的口径：查询形态只做描述，不主动鼓励；不编 task_id；进度查询不可用时只说明仍在处理
    // 2026-10-16 版协议：查进度也走带 message 的委派，不再有 task_id 只读查询形态
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('进度查询需要进行一次查询委派');
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('唯一委派入口是 delegate_task');
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('不编造进度');
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('不朗读内部 id 或回复标记');
    // 新需求直接发起（2026-10-16 版本文字）
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('有新的需求时也直接用 delegate_task 发起');
    // 等待期间继续正常听说
    expect(FOREGROUND_DELEGATION_PROTOCOL).toContain('等待期间继续正常听说');
    // 主动鼓励查询形态的话不进固定协议
    for (const removed of ['催进度用查询形态', '不知道任务号就留空', '游标', '已有后台任务时消息交给该任务处理']) {
      expect(FOREGROUND_DELEGATION_PROTOCOL).not.toContain(removed);
    }
    // 查询引导：开关关时提示词里没有，打开才追加（默认开 → 显式关掉对照）
    const off = await createHarness({ progress: false });
    expect(JSON.stringify(off.init.system)).not.toContain('进度查询纪律');
    const on = await createHarness({ progress: true });
    // 2026-10-16 版进度查询纪律：催问哪个任务 + 只问步骤；不再有 task_id 描述
    expect(JSON.stringify(on.init.system)).toContain('进度查询纪律');
  });
});

describe('委派路由器 · 整栈（真实 bridge + brain，桩判定模型）', () => {
  it('new：不同的新需求另开并行任务；倒序完成也各自回填自己的调用，恰好闭合一次', async () => {
    const router = new RouterStub(() => json({ route: 'new', reason: '与查天气无关' }));
    const h = await createHarness({ router });
    h.delegate('weather', { message: 'Check Beijing weather' });
    expect(router.requests).toHaveLength(0); // 本会话第一句：规则直判 new，不调模型
    h.delegate('rates', { message: 'Check exchange rates' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    expect(router.requests).toHaveLength(1);
    expect(router.requests[0]![0]).toEqual({ role: 'system', content: ROUTER_SYSTEM_PROMPT });
    await vi.waitFor(() => expect(h.llm.pending).toBe(2));
    // 倒序完成：后开的汇率任务先出结论
    h.llm.release(final('USD/CNY 7.1'), h.llm.indexOf('Check exchange rates'));
    await vi.waitFor(() => expect(h.resultOf('rates')).toContain('USD/CNY 7.1'));
    expect(h.resultOf('weather')).toBeUndefined();
    h.llm.release(final('Beijing sunny'));
    await vi.waitFor(() => expect(h.resultOf('weather')).toContain('Beijing sunny'));
    expectEachClosedOnce(h, ['weather', 'rates']);
    // 路由留痕：新任务上有一条 control「路由：新建独立任务…」
    const rates = h.ctx.brain.list().find((task) => task.request === 'Check exchange rates')!;
    expect(h.ctx.brain.messages(rates.id)?.some((m) => m.kind === 'control' && m.content.startsWith('路由：新建独立任务'))).toBe(true);
  });

  it('append：改参数进同一任务的 mailbox，结论回最新调用、旧调用静默闭合', async () => {
    const router = new RouterStub((messages) => json({ route: 'append', taskId: taskIdIn(messages, 'Beijing') }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    h.delegate('modify', { message: 'Change to Shanghai' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.list()).toHaveLength(1);
    await advance(h, toolRound());
    expect(h.llm.requests[1]!.some((m) => m.content.includes('【追加指令】Change to Shanghai'))).toBe(true);
    h.llm.release(final('Shanghai sunny'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    expect(h.resultOf('modify')).toContain('Shanghai sunny');
  });

  it('answer：口头回答走 respond（不进 mailbox、不等提问超时），结论回答复那次调用', async () => {
    const router = new RouterStub((messages) => json({ route: 'answer', promptId: promptIdIn(messages) }));
    const h = await createHarness({ router, userPrompt: true });
    h.delegate('flight', { message: '帮我查明天的机票' });
    // 提问轮：ask_user 挂起等回答（不会有下一次后台请求），等提问卡出现
    h.llm.release(askRound('查机票前先确认：从哪个城市出发？', ['北京', '上海']));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const [prompt] = h.ctx.userPrompt.list(h.sessionId);
    expect(prompt?.kind).toBe('question');
    h.delegate('answer', { message: '从上海走' });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(0));
    const task = h.ctx.brain.list()[0]!;
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0); // 没进 mailbox
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const lastRequest = h.llm.requests.at(-1)!;
    expect(lastRequest.some((m) => m.role === 'tool' && m.content === '[用户回答·口头] 补充：从上海走')).toBe(true);
    h.llm.release(final('按上海出发查的：最早 7 点一班'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('answer')).toContain('最早 7 点一班');
    expect(h.resultOf('flight')).toBe(brainPlugin.PIPE_IGNORE_ACK);
  });

  it('answer：口头回答超过作答上限（2000 字）截断后照样提交，不当成「提问已关闭」改投 mailbox', async () => {
    const router = new RouterStub((messages) => json({ route: 'answer', promptId: promptIdIn(messages) }));
    const h = await createHarness({ router, userPrompt: true });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.llm.release(askRound('查机票前先确认：有什么要求？'));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const submitted: unknown[] = [];
    const respond = h.ctx.userPrompt.respond.bind(h.ctx.userPrompt);
    h.ctx.userPrompt.respond = (id: string, input: unknown) => {
      submitted.push(input);
      return respond(id, input);
    };
    const long = '经济舱靠窗'.repeat(500); // 2500 字
    h.delegate('answer', { message: long });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(0));
    // 提交的是截到上限的原话（一次就成，不是先失败再回落）
    expect(submitted).toEqual([{ freeText: long.slice(0, 2_000), source: 'voice' }]);
    const task = h.ctx.brain.list()[0]!;
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0); // 没进 mailbox
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    expect(h.llm.requests.at(-1)!.some((m) => m.role === 'tool' && m.content.startsWith('[用户回答·口头] 补充：经济舱靠窗'))).toBe(true);
    expect(h.ctx.brain.list()).toHaveLength(1);
  });

  it('cancel：口头取消立即生效（不等下一轮）；确认语落在新挂的这条调用上，原调用回【忽略】，各闭合一次', async () => {
    const router = new RouterStub((messages) => json({ route: 'cancel', taskId: taskIdIn(messages, 'Beijing') }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('cancel', { message: 'Never mind' });
    // 进入 cancelling 的同一刻就闭合了前台调用（打断线：只让最新管道出声），不等 ReAct 退出
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled'));
    expect(h.ctx.brain.observe(task.id)?.cancelReason).toBe('voice');
    expectEachClosedOnce(h, ['first', 'cancel']);
    // 口头取消的确认语（带任务简称，可直接口播）只给这次「算了」的调用；原委派调用无事实可说 → 【忽略】
    expect(h.resultOf('cancel')).toContain(`「${brainPlugin.shortTaskName('Check Beijing weather')}」已经停了`);
    expect(h.resultOf('cancel')).not.toContain(brainPlugin.TASK_CANCELLED_BACKFILL_NOTICE);
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    // 停止落定（cancelled）时管道已全部闭合：不重复回填
    await tick();
    expectEachClosedOnce(h, ['first', 'cancel']);
  });

  it('query：催进度立即回一句进度话，原调用留给结论', async () => {
    const router = new RouterStub(() => json({ route: 'query' }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    await advance(h, toolRound('Looking it up'));
    h.delegate('ping', { message: 'Is it done yet?' });
    await vi.waitFor(() => expect(h.resultOf('ping')).toBeDefined());
    expect(h.resultOf('ping')).toMatch(/还在办：/);
    expect(h.resultOf('ping')).not.toMatch(/第\d+轮/);
    expect(h.resultOf('first')).toBeUndefined();
    h.llm.release(final('Beijing sunny'));
    await vi.waitFor(() => expect(h.resultOf('first')).toContain('Beijing sunny'));
    expectEachClosedOnce(h, ['first', 'ping']);
  });

  it.each([
    ['模型抛错', () => { throw new Error('router down'); }],
    ['输出不合法', () => '这句应该追加'],
    ['编造任务号', () => json({ route: 'append', taskId: 'task_made_up' })],
  ] as const)('回落（%s）：追加到最新任务', async (_label, decide) => {
    const h = await createHarness({ router: new RouterStub(decide) });
    h.delegate('first', { message: 'Check Beijing weather' });
    h.delegate('next', { message: 'Change to Shanghai' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.messages(task.id)?.some((m) => m.kind === 'control' && m.content.includes('回落规则'))).toBe(true);
  });

  it('回落（判定超时，llm 模式）：超过 brain-router.timeoutMs 不等了，最新任务在等回答就当作回答', async () => {
    const h = await createHarness({ router: new RouterStub(() => new Promise<string>(() => {})), routerConfig: { timeoutMs: 200, mode: 'llm' }, userPrompt: true });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.llm.release(askRound('从哪个城市出发？'));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const started = Date.now();
    h.delegate('answer', { message: '上海' });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(0), { timeout: 2_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    await vi.waitFor(() => expect(h.llm.requests.at(-1)!.some((m) => m.role === 'tool' && m.content.includes('上海'))).toBe(true));
  });

  it('回落（判定超时，llm 模式）：正在等出发城市时说「对了，今天是几号来着」——不当答案提交、提问照旧挂着，另开新任务（冒烟第 10 条）', async () => {
    const router = new RouterStub(() => new Promise<string>(() => {})); // 判定一直不回：按超时回落
    const h = await createHarness({ router, userPrompt: true, routerConfig: { timeoutMs: 200, mode: 'llm' } });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.llm.release(askRound('查机票前先确认：从哪个城市出发？', ['北京', '上海']));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const task = h.ctx.brain.list()[0]!;
    h.delegate('date', { message: '对了，今天是几号来着' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2), { timeout: 2_000 });
    expect(router.requests).toHaveLength(1); // llm 模式：问过模型，超时才回落
    expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1); // 没有被当成回答提交
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0); // 也没塞给卡在提问上的机票任务
    const dateTask = h.ctx.brain.list().find((item) => item.id !== task.id)!;
    expect(dateTask.request).toBe('对了，今天是几号来着');
    expect(h.ctx.brain.messages(dateTask.id)?.some((m) => m.kind === 'control' && m.content.includes('回落规则'))).toBe(true);
    h.ctx.userPrompt.cancelForTask(task.id);
  });

  it('hybrid（默认）：规则有把握的直接执行、不调模型，control 留痕写「规则判定」；拿不准的照样问模型', async () => {
    const router = new RouterStub(() => json({ route: 'new', reason: '模型说另开' }));
    const h = await createHarness({ router });
    h.delegate('first', { message: '查一下北京明天的天气' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('ping', { message: '查到了吗' }); // 规则：查进度，把握 0.92 → 当场回进度话
    await vi.waitFor(() => expect(h.resultOf('ping')).toBeDefined());
    expect(router.requests).toHaveLength(0);
    expect(h.resultOf('ping')).toMatch(/还在办/);
    expect(h.ctx.brain.messages(task.id)?.some((m) => m.kind === 'control' && m.content.includes('（规则判定，把握 0.92）'))).toBe(true);
    h.delegate('modify', { message: '改成上海' }); // 规则：追加标记 → 进 mailbox，不调模型
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1));
    expect(router.requests).toHaveLength(0);
    h.delegate('unsure', { message: 'Also check the exchange rate' }); // 英文：规则判不出 → 问模型 → new
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    expect(router.requests).toHaveLength(1);
    const rates = h.ctx.brain.list().find((item) => item.id !== task.id)!;
    expect(h.ctx.brain.messages(rates.id)?.some((m) => m.kind === 'control' && /模型判定；规则把握 0\.\d\d，交给模型/.test(m.content))).toBe(true);
  });

  it('rules 模式：完全不调模型；规则判不出的按追加处理（即便桩模型会说另开）', async () => {
    const router = new RouterStub(() => json({ route: 'new' }));
    const h = await createHarness({ router, routerConfig: { mode: 'rules' } });
    h.delegate('first', { message: '查一下北京明天的天气' });
    h.delegate('second', { message: 'Exchange rates' });
    h.delegate('third', { message: '顺便帮我把会议纪要整理一下' }); // 规则：新需求标记 + 无关 → 另开
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    const weather = h.ctx.brain.list().find((task) => task.request === '查一下北京明天的天气')!;
    expect(h.ctx.brain.snapshot(weather.id)?.pendingSends).toBe(1);
    expect(router.requests).toHaveLength(0);
  });

  it('并行上限：已到 maxParallelTasks 时「另开」降级为追加到最新任务', async () => {
    const h = await createHarness({ router: new RouterStub(() => json({ route: 'new' })), routerConfig: { maxParallelTasks: 2 } });
    h.delegate('a', { message: 'Task A' });
    h.delegate('b', { message: 'Task B' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    h.delegate('c', { message: 'Task C' });
    const latest = h.ctx.brain.list().find((task) => task.request === 'Task B')!;
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(latest.id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.list()).toHaveLength(2);
    expect(h.ctx.brain.messages(latest.id)?.some((m) => m.kind === 'control' && m.content.includes('上限 2'))).toBe(true);
  });

  /** 起 open 个未收尾的任务（Task A、Task B…）+ 一个正在最后一轮（收尾中）的 Task C，然后把并行上限收到 2。 */
  async function capScenario(router: RouterStub, open: string[]) {
    const h = await createHarness({ router, routerConfig: { maxParallelTasks: 3 } });
    for (const [index, request] of open.entries()) h.delegate(`open_${index}`, { message: request });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(open.length));
    h.ctx.configCenter.set('brain', 'maxRounds', 1); // 只影响之后开跑的任务：C 第 1 轮就是最后一轮
    h.delegate('c', { message: 'Task C' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(open.length + 1));
    const byRequest = (request: string) => h.ctx.brain.list().find((task) => task.request === request)!;
    await vi.waitFor(() => expect(h.ctx.brain.isFinalizing(byRequest('Task C').id)).toBe(true));
    for (const request of open) expect(h.ctx.brain.isFinalizing(byRequest(request).id)).toBe(false);
    h.ctx.configCenter.set('brain-router', 'maxParallelTasks', 2);
    return { h, byRequest };
  }

  it('并行上限只数未收尾的活任务：收尾中的不算——1 个未收尾 + 1 个收尾中（上限 2），新需求照常另开', async () => {
    const { h, byRequest } = await capScenario(new RouterStub(() => json({ route: 'new' })), ['Task A']);
    h.delegate('d', { message: 'Task D' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(3));
    expect(h.ctx.brain.snapshot(byRequest('Task A').id)?.pendingSends).toBe(0);
  });

  it('并行上限不被收尾中的最新任务绕过：2 个未收尾 + 最新的收尾中（上限 2），「另开」追加到最新的未收尾任务', async () => {
    const { h, byRequest } = await capScenario(new RouterStub(() => json({ route: 'new' })), ['Task A', 'Task B']);
    h.delegate('d', { message: 'Task D' });
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(byRequest('Task B').id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.list()).toHaveLength(3);
  });

  it('「追加被拒回落新建」同样过并行上限：目标在收尾、上限已满时改追加到最新的未收尾任务', async () => {
    const router = new RouterStub(() => json({ route: 'new' }));
    const { h, byRequest } = await capScenario(router, ['Task A', 'Task B']);
    const target = byRequest('Task C').id;
    router.decide = () => json({ route: 'append', taskId: target });
    h.delegate('e', { message: 'Change C a bit' });
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(byRequest('Task B').id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.list()).toHaveLength(3);
  });

  it('串行：前一句还在判定时后到的话排队，按到达顺序执行（先开任务、后追加）', async () => {
    let releaseFirst!: (text: string) => void;
    const decisions: Array<(messages: LlmMessage[]) => string | Promise<string>> = [
      () => new Promise<string>((resolve) => { releaseFirst = resolve; }),
      (messages) => json({ route: 'append', taskId: taskIdIn(messages, 'Exchange') }),
    ];
    const router = new RouterStub((messages) => decisions.shift()!(messages));
    const h = await createHarness({ router });
    h.delegate('weather', { message: 'Beijing weather' });
    h.delegate('rates', { message: 'Exchange rates' }); // 判定挂起
    h.delegate('rates_more', { message: 'Add the euro too' }); // 排队：必须等 rates 先落地
    await tick();
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(router.requests).toHaveLength(1);
    releaseFirst(json({ route: 'new' }));
    await vi.waitFor(() => expect(router.requests).toHaveLength(2));
    const rates = await vi.waitFor(() => {
      const found = h.ctx.brain.list().find((task) => task.request === 'Exchange rates');
      expect(found).toBeDefined();
      return found!;
    });
    await vi.waitFor(() => expect(h.ctx.brain.snapshot(rates.id)?.pendingSends).toBe(1));
    expect(h.ctx.brain.pipesOf(rates.id).map((pipe) => pipe.toolCallId)).toEqual(['rates', 'rates_more']);
  });

  it('判定在途时任务暂缓收尾：判定落地把追加投进来后结论重算，用户不会先听到过期答案', async () => {
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('modify', { message: 'Change to Shanghai' }); // 判定挂起
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.llm.release(final('Stale Beijing answer')); // 结论在判定落地前就到了
    await tick();
    await tick();
    expect(h.results()).toHaveLength(0); // 没收尾、没回填过期答案
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');
    decide(json({ route: 'append', taskId: task.id }));
    await vi.waitFor(() => expect(h.llm.pending).toBe(1)); // 带着追加重算一轮
    expect(h.llm.requests.at(-1)!.some((m) => m.content.includes('【追加指令】Change to Shanghai'))).toBe(true);
    h.llm.release(final('Shanghai sunny'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.resultOf('modify')).toContain('Shanghai sunny');
    expect(h.resultOf('first')).toBe(brainPlugin.PIPE_IGNORE_ACK);
  });

  it('判定在途时任务被用户停止：暂缓收尾当场放行，停止立即落定（不等判定超时、不等停止宽限）', async () => {
    // 判定挂住且超时调大：暂缓收尾若不随停止放行，ReAct 要等 6s（timeoutMs + 1s）才退出，停止会拖满 5s 宽限
    const router = new RouterStub(() => new Promise<string>(() => {}));
    const h = await createHarness({ router, routerConfig: { timeoutMs: 5_000 } });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('modify', { message: 'Change to Shanghai' }); // 判定挂起 → 本会话任务暂缓收尾
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.llm.release(final('Stale Beijing answer')); // 结论到了，卡在「等判定落地」
    await tick();
    await tick();
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');
    expect(h.results()).toHaveLength(0);

    const stoppedAt = Date.now();
    expect(h.ctx.brain.cancel(task.id, { reason: 'user_stop' })).toBe(true);
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled'), { timeout: 1_500 });
    expect(Date.now() - stoppedAt).toBeLessThan(1_000);
    // ReAct 已真正退出（不是宽限到点硬落）：终态进度不带「后台进程可能仍在退出」
    expect(h.ctx.brain.latestProgress(task.id)?.phase).toBe('cancelled');
    expect(h.ctx.brain.latestProgress(task.id)?.note ?? '').not.toContain('仍在退出');
    // 过期结论没有提交、没有回填；原调用拿到停止按钮的契约字面量
    expect(h.ctx.brain.observe(task.id)?.result).toBeUndefined();
    expect(h.resultOf('first')).toBe(brainPlugin.TASK_CANCELLED_BACKFILL_NOTICE);
    expect(h.resultOf('modify')).toBeUndefined(); // 还在判定中，由判定落地后的执行闭合
  });

  it('判定期间调用被前台模型放弃：判定落地后不再执行（不建任务、不追加、不回填）', async () => {
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('rates', { message: 'Exchange rates' }); // 判定挂起
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.ctx.o5.handleServerEvent({ type: 'response.tool_call.aborted', tool_call_id: 'rates', stage: 'executing', reason: 'aborted', source: 'abort' });
    decide(json({ route: 'new' }));
    await tick();
    await tick();
    expect(h.ctx.brain.list()).toHaveLength(1); // 没为被放弃的调用新建任务
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
    expect(h.ctx.brain.pipesOf(task.id).map((pipe) => pipe.toolCallId)).toEqual(['first']);
    expect(h.resultOf('rates')).toBeUndefined(); // 放弃的调用此后绝不回填
    h.llm.release(final('Beijing sunny'));
    await vi.waitFor(() => expect(h.resultOf('first')).toContain('Beijing sunny'));
    expectEachClosedOnce(h, ['first']);
  });

  it('口头取消到达时任务已在停止中（停止按钮抢先）：如实确认「停了」，这次调用由路由器一次闭合', async () => {
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router });
    // 后台卡在一个不理会取消信号的工具里：停止后要等宽限（5s）才落定，cancelling 窗口足够长
    h.ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'stuck_tool', description: 'never returns', parameters: { type: 'object', properties: {} } } },
      execute: () => new Promise(() => {}),
    });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.llm.release({ content: '', toolCalls: [{ id: 'bg_stuck', name: 'stuck_tool', arguments: '{}' }] });
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('waiting_tool'));
    h.delegate('cancel', { message: 'Never mind' }); // 判定挂起
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.ctx.brain.cancel(task.id, { reason: 'user_stop' }); // 停止按钮抢先
    await vi.waitFor(() => expect(h.resultOf('first')).toBe(brainPlugin.TASK_CANCELLED_BACKFILL_NOTICE));
    expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelling');
    decide(json({ route: 'cancel', taskId: task.id }));
    await vi.waitFor(() => expect(h.resultOf('cancel')).toBeDefined());
    expect(h.resultOf('cancel')).toContain(`「${brainPlugin.shortTaskName('Check Beijing weather')}」已经停了`);
    expect(h.ctx.brain.observe(task.id)?.cancelReason).toBe('user_stop'); // 不重复发起停止、不改写原因
    expectEachClosedOnce(h, ['first', 'cancel']);
  });

  it('判定期间任务被用户停止：排队的追加不另开任务接着做，如实说已停；停止之后才说的话照常新建', async () => {
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('modify', { message: 'Change to Shanghai' }); // 判定挂起
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.ctx.brain.cancel(task.id, { reason: 'user_stop' }); // 用户点了停止（比这句话晚）
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled'));
    decide(json({ route: 'append', taskId: task.id }));
    await vi.waitFor(() => expect(h.resultOf('modify')).toBeDefined());
    expect(h.resultOf('modify')).toContain(`「${brainPlugin.shortTaskName('Check Beijing weather')}」已经停了`);
    expect(h.ctx.brain.list()).toHaveLength(1); // 没有违背「停止」另开任务接着做
    expectEachClosedOnce(h, ['first', 'modify']);
    // 停止之后用户再提：本会话已无活任务，照常新建
    h.delegate('again', { message: 'Check Shanghai weather' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
  });

  it('判定期间会话结束：排队的话不再建任务、不写垂死连接', async () => {
    let release!: (text: string) => void;
    const h = await createHarness({ router: new RouterStub(() => new Promise<string>((resolve) => { release = resolve; })) });
    h.delegate('first', { message: 'Beijing weather' });
    h.delegate('second', { message: 'Exchange rates' });
    await tick();
    h.duplex.stop();
    release(json({ route: 'new' }));
    await tick();
    await tick();
    expect(h.ctx.brain.list().filter((task) => task.request === 'Exchange rates')).toHaveLength(0);
    expect(h.results()).toHaveLength(0);
  });

  it('判定在途时会话结束且「让后台做完」：暂缓收尾当场放行，任务立即收尾落 done、只补记工具日志；判定落地后不执行', async () => {
    // 判定挂住且超时调大：会话结束若不放行暂缓收尾，任务要等 6s（timeoutMs + 1s）才收尾
    let decide!: (text: string) => void;
    const router = new RouterStub(() => new Promise<string>((resolve) => { decide = resolve; }));
    const h = await createHarness({ router, routerConfig: { timeoutMs: 5_000 } });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.delegate('modify', { message: 'Change to Shanghai' }); // 判定挂起 → 本会话任务暂缓收尾
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.llm.release(final('Beijing sunny')); // 结论到了，卡在「等判定落地」
    await tick();
    await tick();
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');

    const endedAt = Date.now();
    h.duplex.stop({ keepBackground: true });
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('done'), { timeout: 1_500 });
    expect(Date.now() - endedAt).toBeLessThan(1_000);
    expect(h.ctx.brain.observe(task.id)?.result).toContain('Beijing sunny');
    // 会话已关：不往已关闭的连接回填；首调用的工具日志只补记最终结论（一条终态记录）
    const toolLog = (id: string) =>
      h.ctx.sqlite.db.prepare('SELECT status, result FROM tool_call_log WHERE tool_call_id = ?').get(id) as { status: string; result: string } | undefined;
    await vi.waitFor(() => expect(toolLog('first')?.status).toBe('done'));
    expect(toolLog('first')?.result).toContain('Beijing sunny');
    expect(h.results()).toHaveLength(0);
    // 判定中的那句随会话收口（管道 session_gone，未回填）；判定落地后也不再执行（不建任务、不追加）
    expect(toolLog('modify')).toMatchObject({ status: 'cancelled' });
    decide(json({ route: 'new' }));
    await tick();
    await tick();
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends ?? 0).toBe(0);
    expect(h.results()).toHaveLength(0);
  });

  it('路由器关闭：同会话不同需求仍追加到最新任务（完全回到旧行为，不调判定模型）', async () => {
    const router = new RouterStub(() => json({ route: 'new' }));
    const h = await createHarness({ router });
    h.ctx.configCenter.set('brain-router', 'enabled', false);
    h.delegate('first', { message: 'Beijing weather' });
    h.delegate('second', { message: 'Exchange rates' });
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.snapshot(h.ctx.brain.list()[0]!.id)?.pendingSends).toBe(1);
    expect(router.requests).toHaveLength(0);
  });
});
