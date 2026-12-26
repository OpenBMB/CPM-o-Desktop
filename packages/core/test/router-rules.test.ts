/**
 * 委派路由规则引擎（router-rules.ts）：每类说法的判定、把握度与目标任务的挑法，以及不该误判的边界
 * （带新条件的「算了…」不是取消、问句不当回答、只撞上一个城市名不算点名、字母串不算话题重合、光有指代不算追问）。
 * hybrid 模式只在把握度 ≥ RULE_CONFIDENT 时直接采用规则——所以这里对「该有把握 / 不该有把握」逐条断言。
 */
import { describe, expect, it } from 'vitest';
import { RULE_CONFIDENT, judgeByRules } from '../src/plugins/interaction-bridge/router-rules';
import type { RouterInput, RouterPrompt, RouterTask } from '../src/plugins/interaction-bridge/delegation-router';

const WEATHER: RouterTask = { id: 'task_weather', request: '查一下北京明天的天气', appends: [], status: '第1轮，正在联网搜索' };
const FLIGHT: RouterTask = { id: 'task_flight', request: '帮我查一下明天去成都的机票', appends: [], status: '在等你回答' };
const FOOD: RouterTask = { id: 'task_food', request: '推荐几家望京附近评价好的川菜馆', appends: [] };
const TRAIN: RouterTask = { id: 'task_train', request: '查一下明天北京到上海的高铁票', appends: [] };
const STOCK: RouterTask = { id: 'task_stock', request: '再帮我查一下特斯拉最新的股价', appends: [] };
const CITY: RouterPrompt = { id: 'prompt_city', taskId: FLIGHT.id, question: '从哪个城市出发？', options: [] };
const CITY_OPTIONS: RouterPrompt = { ...CITY, options: ['北京', '上海'] };

const RECENT_STOCK_LAST: RouterInput['recent'] = [
  { role: 'user', text: '帮我查一下北京明天的天气' },
  { role: 'assistant', text: '好的，我帮你查一下北京明天的天气。' },
  { role: 'user', text: '再帮我查一下特斯拉最新的股价' },
  { role: 'assistant', text: '好，我也让后台查一下特斯拉的股价。' },
];

function judge(message: string, tasks: RouterTask[] = [WEATHER], extra: Partial<RouterInput> = {}) {
  return judgeByRules({ tasks, recent: [], ...extra, message });
}

const confident = (message: string, tasks?: RouterTask[], extra?: Partial<RouterInput>) =>
  judge(message, tasks, extra).confidence >= RULE_CONFIDENT;

describe('规则引擎 · 各类说法', () => {
  it('没有活任务 → new（把握 1）', () => {
    expect(judgeByRules({ tasks: [], recent: [], message: '查天气' })).toMatchObject({ decision: { route: 'new' }, confidence: 1, rule: 'no-active-task' });
  });

  it('取消：纯取消短句有把握；点名某个任务的取消挑中它；带新条件的不是取消', () => {
    for (const message of ['算了不用查了', '那就取消吧', '不用了', '别查了', '停一下', '算了算了']) {
      expect(judge(message), message).toMatchObject({ decision: { route: 'cancel', taskId: WEATHER.id }, rule: 'cancel' });
      expect(confident(message), message).toBe(true);
    }
    // 点名：机票那个较早、天气较新——取消的是机票
    expect(judge('机票那个不用查了', [FLIGHT, WEATHER])).toMatchObject({ decision: { route: 'cancel', taskId: FLIGHT.id }, confidence: 0.95 });
    // 带了新条件：改条件，不是取消
    expect(judge('算了换个城市查').decision).toEqual({ route: 'append', taskId: WEATHER.id });
    expect(judge('算了，改成上海').decision).toEqual({ route: 'append', taskId: WEATHER.id });
    // 「取消」后面跟着别的事（不是点名在办任务）：不是取消这个任务
    expect(judge('帮我取消明天的订单').decision.route).not.toBe('cancel');
    // 「不用看评分」是条件，不是取消
    expect(judge('不用看评分', [FOOD]).decision.route).not.toBe('cancel');
  });

  it.each(['成都的机票不用查了', '机票都不用查了', '首都机场的机票取消吧'])('「%s」只取消点名的任务', (message) => {
    const flight = { ...FLIGHT, request: '查一下从首都机场去成都的机票' };
    const verdict = judge(message, [flight, WEATHER]);
    expect(verdict.decision).toEqual({ route: 'cancel', taskId: FLIGHT.id });
  });

  it.each([
    '两个任务都不要停下来', '都不要取消', '别取消机票', '别把机票取消了', '不用取消所有任务', '不要把任务都停了',
    '算了，别取消机票', '算了，别取消，你来直接做', '都不要停下来，先放一放', '任务都取消了吗？', '为什么都停了', '帮我取消所有的订单',
  ])('「%s」不触发任务取消', (message) => {
    expect(judge(message, [FLIGHT, WEATHER]).decision.route).not.toBe('cancel');
  });

  it.each([
    '全部取消吧', '把任务都停了', '所有的任务都取消', '都不用查了', '都别查了', '请帮我取消所有后台任务',
    '算了，全部取消吧', '所有任务都先暂停', '都先停一下', '先停下所有任务', '现在把所有任务都取消',
  ])('「%s」明确要求全停', (message) => {
    expect(judge(message, [FLIGHT, WEATHER]).decision).toEqual({ route: 'cancel', taskId: WEATHER.id, additionalTaskIds: [FLIGHT.id] });
  });

  it.each(['成都的机票取消，天气继续查', '全部取消，天气除外', '把这个任务全部取消'])('「%s」不能扩大为全部任务', (message) => {
    expect(judge(message, [FLIGHT, WEATHER]).decision).not.toHaveProperty('additionalTaskIds');
  });

  it('取消：多个任务又没点名时按最近对话挑目标，但把握度压到门槛以下（破坏性动作交给模型确认）', () => {
    const verdict = judge('那个取消吧', [WEATHER, STOCK], { recent: RECENT_STOCK_LAST });
    expect(verdict.decision).toEqual({ route: 'cancel', taskId: STOCK.id });
    expect(verdict.confidence).toBeLessThan(RULE_CONFIDENT);
    // 没有对话线索：猜最新的，把握度更低
    expect(judge('取消吧', [WEATHER, STOCK]).confidence).toBeLessThanOrEqual(0.6);
  });

  it('软取消（先不急 / 回头再说）：判 cancel 但把握度低；「不着急，慢慢查」不是取消', () => {
    expect(judge('这个先不急', [FOOD])).toMatchObject({ decision: { route: 'cancel', taskId: FOOD.id }, rule: 'soft-cancel' });
    expect(confident('这个先不急', [FOOD])).toBe(false);
    expect(judge('先不急，慢慢查', [FOOD]).decision.route).not.toBe('cancel');
  });

  it('查进度 / 催促：短句有把握；点名的任务优先；「为什么这么慢」也是催进度', () => {
    for (const message of ['查到了吗', '好了没', '还要多久？', '怎么样了', '为什么这么慢？']) {
      expect(judge(message), message).toMatchObject({ decision: { route: 'query', taskId: WEATHER.id }, rule: 'progress' });
      expect(confident(message), message).toBe(true);
    }
    expect(judge('天气查到了吗', [WEATHER, STOCK]).decision).toEqual({ route: 'query', taskId: WEATHER.id });
    // 带了新条件的不是纯催进度
    expect(judge('查到了吗，顺便看看上海的').rule).not.toBe('progress');
  });

  it('待答提问：命中选项 / 「随便你定」/ 像回答的短句 → answer；问句、换题、带新需求标记的不算', () => {
    const answer = { route: 'answer', promptId: CITY.id, taskId: FLIGHT.id };
    expect(judge('从北京走', [FLIGHT], { prompt: CITY_OPTIONS })).toMatchObject({ decision: answer, rule: 'answer-option', confidence: 0.95 });
    expect(judge('随便，你定吧', [FLIGHT], { prompt: CITY_OPTIONS })).toMatchObject({ decision: answer, rule: 'answer-delegate' });
    expect(judge('上海', [FLIGHT], { prompt: CITY })).toMatchObject({ decision: answer, rule: 'answer-short' });
    expect(confident('上海', [FLIGHT], { prompt: CITY })).toBe(true);
    // 提问挂在较早的任务上照样认
    expect(judge('上海', [FLIGHT, WEATHER], { prompt: CITY }).decision).toEqual(answer);
    // 换题问句：不当回答，按与在办任务无关的新问题另开
    expect(judge('今天几号来着', [FLIGHT], { prompt: CITY })).toMatchObject({ decision: { route: 'new' }, rule: 'standalone-question', confidence: 0.85 });
    expect(judge('对了，今天是几号来着', [FLIGHT], { prompt: CITY })).toMatchObject({ decision: { route: 'new' }, rule: 'new-marker' });
    // 光是应声不算回答（交给模型）；问出发城市却说「要经济舱」：可能是别的条件，把握度降下来
    expect(judge('好', [FLIGHT], { prompt: CITY }).rule).not.toBe('answer-short');
    expect(judge('要经济舱', [FLIGHT], { prompt: CITY })).toMatchObject({ decision: answer });
    expect(confident('要经济舱', [FLIGHT], { prompt: CITY })).toBe(false);
  });

  it('待答是非问句：「不用了」是回答（不是取消任务）；命中选项先于取消；单字选项只认完全相同', () => {
    const yesNo: RouterPrompt = { id: 'prompt_hotel', taskId: FLIGHT.id, question: '要不要顺便订酒店？', options: [] };
    expect(judge('不用了', [FLIGHT], { prompt: yesNo })).toMatchObject({ decision: { route: 'answer', promptId: yesNo.id }, rule: 'answer-yes-no' });
    expect(judge('不是', [FLIGHT], { prompt: yesNo }).rule).toBe('answer-yes-no');
    const keepOrCancel: RouterPrompt = { id: 'prompt_keep', taskId: FLIGHT.id, question: '要继续查还是取消？', options: ['继续', '取消'] };
    expect(judge('取消', [FLIGHT], { prompt: keepOrCancel }).decision.route).toBe('answer');
    // 单字选项（是 / 否）：「是」才算选了，「今天是几号」不算
    const single: RouterPrompt = { id: 'prompt_go', taskId: FLIGHT.id, question: '确认按这个时间订吗？', options: ['是', '否'] };
    expect(judge('是', [FLIGHT], { prompt: single }).rule).toBe('answer-option');
    expect(judge('今天是几号', [FLIGHT], { prompt: single }).rule).not.toBe('answer-option');
  });

  it('目标任务正挂着（非是非）提问时，取消类短句可能是在答题：仍判 cancel，但把握度压到门槛以下交给模型', () => {
    const verdict = judge('算了不用查了', [FLIGHT], { prompt: CITY });
    expect(verdict.decision).toEqual({ route: 'cancel', taskId: FLIGHT.id });
    expect(verdict.confidence).toBeLessThan(RULE_CONFIDENT);
    // 提问挂在别的任务上：取消这个任务照样有把握
    expect(judge('天气不用查了', [FLIGHT, WEATHER], { prompt: CITY })).toMatchObject({ decision: { route: 'cancel', taskId: WEATHER.id }, confidence: 0.95 });
  });

  it('新需求标记 + 话题与所有活任务明显无关 → new（有把握）；话题相关的不算', () => {
    expect(judge('顺便帮我把会议纪要整理一下')).toMatchObject({ decision: { route: 'new' }, rule: 'new-marker', confidence: 0.9 });
    expect(judge('对了还要订酒店', [TRAIN])).toMatchObject({ decision: { route: 'new' }, confidence: 0.9 });
    expect(judge('另外帮我看看今天的股价')).toMatchObject({ decision: { route: 'new' }, confidence: 0.9 });
    // 话题相关（同是天气）：标记说是新事、话题又像同一件——交给模型
    expect(judge('另外帮我查一下后天的天气').decision).toEqual({ route: 'append', taskId: WEATHER.id });
    expect(confident('另外帮我查一下后天的天气')).toBe(false);
    // 「对了，要靠窗的」：补条件（同属机票），不是新需求
    expect(judge('对了，要靠窗的', [FLIGHT]).decision).toEqual({ route: 'append', taskId: FLIGHT.id });
    // 看不出关系（没有领域词）不算无关：「顺便按优先级排个序」是接着整理待办，按追加、低把握（交给模型）
    const todo: RouterTask = { id: 'task_todo', request: '把昨天的会议纪要整理成待办', appends: [] };
    expect(judge('顺便按优先级排个序', [todo]).decision).toEqual({ route: 'append', taskId: todo.id });
    expect(confident('顺便按优先级排个序', [todo])).toBe(false);
  });

  it('追加标记：改成 / 换成 / 不对 / 那…呢 / 还是…吧 / 也看看 → append（单任务有把握）', () => {
    for (const message of ['改成上海', '换成后天', '不对，是上海', '那明天呢', '那上海的呢', '还是上海吧', '帮我也看看上海']) {
      expect(judge(message), message).toMatchObject({ decision: { route: 'append', taskId: WEATHER.id }, rule: 'append-marker' });
      expect(confident(message), message).toBe(true);
    }
    // 「是不是」是问句，不是「不是…」的纠错
    expect(judge('明天是不是下雨').rule).not.toBe('append-marker');
  });

  it('紧跟当前任务的短追问 → append；光有指代不算追问（「别管它了」交给模型）', () => {
    expect(judge('它几点到', [TRAIN])).toMatchObject({ decision: { route: 'append', taskId: TRAIN.id }, rule: 'followup' });
    expect(judge('还有别的吗', [FOOD])).toMatchObject({ decision: { route: 'append', taskId: FOOD.id }, rule: 'followup' });
    expect(judge('人均别超过一百', [FOOD])).toMatchObject({ decision: { route: 'append', taskId: FOOD.id }, rule: 'followup' });
    expect(confident('它几点到', [TRAIN])).toBe(true);
    expect(judge('别管它了', [WEATHER, STOCK], { recent: RECENT_STOCK_LAST }).rule).not.toBe('followup');
    expect(confident('别管它了', [WEATHER, STOCK], { recent: RECENT_STOCK_LAST })).toBe(false);
  });

  it('判不出：追加（单任务追加到它，多任务挑点名 / 最近提到 / 最新），把握度都低于门槛', () => {
    expect(judge('我改主意了，看看广州的')).toMatchObject({ decision: { route: 'append', taskId: WEATHER.id }, rule: 'default' });
    expect(confident('我改主意了，看看广州的')).toBe(false);
    // 不带标记的新需求：规则判不出（rules 模式的已知局限），按追加、低把握
    expect(judge('帮我订一张周五去广州的机票')).toMatchObject({ decision: { route: 'append', taskId: WEATHER.id }, rule: 'default' });
    expect(confident('帮我订一张周五去广州的机票')).toBe(false);
  });
});

describe('规则引擎 · 目标任务与相关性的边界', () => {
  it('只撞上一个城市名不算点名：「从北京走」不因「北京」指向查北京天气，按最近对话挑机票任务', () => {
    const verdict = judge('从北京走', [WEATHER, FLIGHT], { recent: [{ role: 'user', text: '帮我订周五去成都的机票' }] });
    expect(verdict.decision).toEqual({ route: 'append', taskId: FLIGHT.id });
    expect(verdict.confidence).toBeLessThan(RULE_CONFIDENT);
  });

  it('字母串不算话题重合：「Task B」对「Task A」没有把握（英文交给模型）', () => {
    const verdict = judge('Task B', [{ id: 'task_a', request: 'Task A', appends: [] }]);
    expect(verdict.rule).toBe('default');
    expect(verdict.confidence).toBeLessThan(RULE_CONFIDENT);
  });

  it('改条件里出现新城市不算「无关」：「改成上海」对查北京天气是追加，不是新需求', () => {
    expect(judge('改成上海').decision.route).toBe('append');
    expect(judge('顺便看看上海的').decision.route).toBe('append');
  });

  it('把握度两位小数、在 0–1 之间；理由不为空', () => {
    for (const message of ['算了', '查到了吗', '改成上海', '顺便帮我订个酒店', 'Hello there', '']) {
      const verdict = judge(message);
      expect(verdict.confidence).toBeGreaterThanOrEqual(0);
      expect(verdict.confidence).toBeLessThanOrEqual(1);
      expect(Number.isInteger(Math.round(verdict.confidence * 100))).toBe(true);
      expect(verdict.reason.length).toBeGreaterThan(0);
    }
  });
});
