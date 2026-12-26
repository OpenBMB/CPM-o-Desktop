/**
 * 委派路由的规则引擎（纯函数、零依赖、不调模型）：把用户刚说的一句话按常见中文口语判成
 * 追加 / 新建 / 回答 / 取消 / 查进度，每次都给出 {decision, confidence, reason}。
 *
 * 用在哪（delegation-router.ts 的 decideRoute）：
 * - rules 模式：直接采用；
 * - hybrid 模式（默认）：把握度 ≥ RULE_CONFIDENT 直接采用（不调模型，0ms），不够再交给判定模型；
 * - 模型不可用 / 失败 / 超时 / 输出不合法：回落到这里的结论（不论把握度）。
 *
 * 判定顺序（先认明确的类别；判不出时保守追加，像在问进度的偏向只读的查进度）：
 * 1. 没有活任务也没有待答提问 → new；
 * 2. 后台在等回答：命中提问的选项、或对是非问句的「好 / 不用了」→ answer（先于取消：「不用了」答的是提问）；
 * 3. 取消类：只由取消词、指代词、语气词和对某个任务的点名组成（「算了不用查了」「机票那个不用查了」）——
 *    带了新条件的不算（「算了，换个城市查」是改条件）；「先不急 / 回头再说」这类软取消把握度低；
 * 4. 查进度 / 催促（≤24 字；「查到了吗」「还要多久」「怎么这么慢」「任务执行到哪一步了」「还在跑吗」）→ query：去掉进度词、
 *    泛指说法（任务 / 后台 / 执行 / 完成 / 之前 / 帮我看一下 / 你还在吗…）和填充词后必须为空，或只剩对某个任务的点名
 *    （「AI论文和展示环境还在跑吗」「刚才说的论文弄好了吗」）；出行类任务（机票 / 火车 / 路线）下不带「还」的「大概要多久」
 *    多半问的是行程时长，让给第 8 条（「还要多久」「多久能好」照旧算查进度）；
 * 5. 后台在等回答：「随便 / 你定吧」、像回答的短句 → answer（问句、换题、带新需求标记的不算）；
 * 6. 新需求标记（「顺便」「另外」「再帮我」「还有个事」「对了」「还要…」）且内容与所有活任务都明显无关 → new；
 * 7. 追加标记（「改成 / 换成 / 不对 / 那…呢 / 还是…吧 / 也看看」）→ append；
 * 8. 紧跟当前任务的短追问（「它几点到」「还有别的吗」「多少钱」）→ append；出行类任务下的「坐高铁大概要多久」也按追问，把握度 0.6；
 * 9. 与所有活任务都明显无关的独立问句（「今天几号来着」）→ new——后台正在等回答时尤其不能当成回答、也不该塞给卡住的任务；
 * 10. 含进度词但第 4 条没剥干净、又看不出新需求（剩下 ≤4 字，没有请求 / 接续指令、新需求 / 追加标记、取消词、无关领域词）→ query，
 *     把握度低（0.6–0.65，hybrid 下交给模型；模型不可用时回落成只读的查进度，而不是把问题塞给后台）；
 *     「执行的怎么样了，你帮我约个会」「怎么样了…你继续」「进度怎么样？定时提醒我」带着新要求，不算；
 * 11. 判不出：追加到点名的 / 最新的任务，把握度低（hybrid 下交给模型）。
 *
 * 「明显无关」要有正面证据：这句话里出现了某个任务领域的词（天气 / 机票 / 酒店 / 股价 / 会议…），而所有活任务
 * （含待答提问）都不属于这个领域；只有实体（城市名、人名）不算——「改成上海」对查北京天气是改条件。
 * 多个活任务时目标按「点名的任务 → 最近对话里提到的任务 → 最新的任务」挑；只能靠猜（没点名）时把握度压到阈值以下，
 * 取消这种破坏性动作尤其如此。
 *
 * 局限（rules 模式的已知边界，见 docs/后台主动性设计说明.md §1）：只认常见中文说法与常见任务领域（不含汉字的话把握度封顶 0.5，
 * hybrid 下一律交给模型）；
 * 同义改写（「别管它了」）、不带标记的新需求（「帮我订张去广州的机票」）判不准——前者漏判成追加，后者按追加处理。
 */
import type { RouteDecision, RouterInput, RouterTask } from './delegation-router';

/** hybrid 模式直接采用规则结论的把握度门槛（≥ 即采用，不调模型）。 */
export const RULE_CONFIDENT = 0.8;

/** 规则编号（留痕 / 指标用）。 */
export type RuleId =
  | 'no-active-task'
  | 'answer-option'
  | 'answer-yes-no'
  | 'cancel'
  | 'soft-cancel'
  | 'progress'
  | 'progress-loose'
  | 'answer-delegate'
  | 'answer-short'
  | 'new-marker'
  | 'append-marker'
  | 'followup'
  | 'standalone-question'
  | 'default';

/** 规则引擎的一次判断。 */
export interface RuleJudgement {
  decision: RouteDecision;
  /** 把握度 0–1：≥ RULE_CONFIDENT 时 hybrid 直接采用。 */
  confidence: number;
  /** 一句理由（留痕用，≤ 20 字左右）。 */
  reason: string;
  rule: RuleId;
  /** cancel 专用：取消之后要接着做的新要求（「结束这个任务，你来直接做」里的后半句）；bridge 取消完按它新建任务。 */
  followUp?: string;
}

// ─────────────────────────────────────────────────────────────
// 文本归一
// ─────────────────────────────────────────────────────────────

/** 去空白与标点（全角转半角；只留文字、字母、数字）。 */
function flatten(text: string): string {
  return text.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
}

function length(text: string): number {
  return Array.from(text).length;
}

/** 句首语气 / 转场词（只在判「是不是纯 xx 短句」时去掉；「那…呢」这类句式判断用原样文本）。 */
const LEADING_FILLER = /^(?:嗯+|呃+|啊+|哎+|唉+|诶+|哦+|噢+|喔+|好吧|好的|行吧|那就|那么|这样吧|然后)+/u;
/** 句尾语气词。 */
const TRAILING_PARTICLE = /(?:吧|啊|呀|啦|哈|呢|哦|喔|嘛)+$/u;

/** 判「纯 xx 短句」时可以忽略的填充词：指代、语气、虚词、客套（剩下的若为空 = 这句话只由该类词组成）。 */
const FILLER_TOKENS =
  /(?:那就|那么|那个|这个|那件事|这件事|这个事|那个事|这事|那事|任务|事情|还是|好吧|行吧|麻烦你|帮我|给我|一下|为什么|为啥|怎么|咋|就|先|吧|了|啊|呀|哈|嗯|哦|呢|嘛|啦|把|你|它|这|那|的|吗|么|呃|哎|唉|诶|好|行)/gu;

function stripFillers(text: string): string {
  return text.replace(FILLER_TOKENS, '');
}

// ─────────────────────────────────────────────────────────────
// 任务领域与相关性
// ─────────────────────────────────────────────────────────────

/** 常见任务领域词（判「明显无关」的正面证据；只放领域词，不放城市 / 人名这类实体）。 */
const DOMAINS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'weather', pattern: /天气|气温|温度|下雨|下雪|降雨|降温|刮风|风力|台风|雾霾|空气质量|空气|紫外线|晴天|阴天|多云|冷不冷|热不热|aqi/iu },
  { id: 'flight', pattern: /机票|航班|飞机|起飞|落地|降落|登机|值机|经济舱|商务舱|头等舱|舱位|直飞|转机|机场|航空|靠窗|靠过道/u },
  { id: 'train', pattern: /高铁|火车|动车|车票|列车|车次|硬座|硬卧|软卧|卧铺|二等座|一等座|商务座|站台|检票|12306|靠窗|靠过道/u },
  { id: 'hotel', pattern: /酒店|宾馆|民宿|住宿|入住|订房|退房|客房/u },
  { id: 'food', pattern: /餐厅|饭店|饭馆|菜馆|川菜|粤菜|湘菜|火锅|烧烤|美食|好吃|外卖|订座|订位|人均|小吃|咖啡|奶茶|吃饭|吃什么/u },
  { id: 'finance', pattern: /股价|股票|股市|大盘|指数|基金|涨跌|汇率|美元|人民币|比特币|行情|市值|财报/u },
  { id: 'news', pattern: /新闻|热搜|头条|资讯/u },
  { id: 'office', pattern: /会议|开会|纪要|文档|报告|ppt|邮件|周报|日报|方案|合同|表格|日程|日历|待办/iu },
  { id: 'reminder', pattern: /提醒|闹钟|叫醒|定时/u },
  { id: 'traffic', pattern: /路线|导航|打车|叫车|地铁|公交|堵车|路况|开车/u },
  { id: 'shopping', pattern: /快递|物流|包裹|下单|购物|优惠券|淘宝|京东|拼多多/u },
  { id: 'entertainment', pattern: /电影|电视剧|综艺|音乐|歌曲|听歌|演唱会|票房|小说|游戏/u },
  { id: 'date', pattern: /几号|星期几|周几|礼拜几|几月几|日期|农历|阴历|节假日|放假/u },
];

function domainsOf(text: string): Set<string> {
  return new Set(DOMAINS.filter((domain) => domain.pattern.test(text)).map((domain) => domain.id));
}

/** 算内容重合时忽略的客套 / 动词 / 虚词（只留实词）。 */
const OVERLAP_STOP =
  /(?:帮我|给我|帮忙|麻烦|请你|查一下|看一下|搜一下|找一下|问一下|查查|看看|一下|一个|这个|那个|什么|怎么|是不是|能不能|可不可以|我想|我要|想要|需要|还有|顺便|另外|对了)/gu;
const OVERLAP_STOP_CHARS = /[的了吗呢吧啊呀哦嗯个这那么是在有和与及或我你他她它们就也还再都又很把被给让]/gu;

/**
 * 实词二元组（判「这句话点了哪个任务」用）：只取汉字——规则只认中文口语，字母数字串不参与重合
 * （「Task A」与「Task B」不能因为都有 task 就算同一个话题），没有正面证据时把握度自然低、交给模型。
 */
function contentBigrams(text: string): Set<string> {
  const chars = Array.from(flatten(text).replace(OVERLAP_STOP, ' ').replace(OVERLAP_STOP_CHARS, ' ').replace(/[^\p{Script=Han}]/gu, ' '));
  const grams = new Set<string>();
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const pair = `${chars[index]}${chars[index + 1]}`;
    if (!pair.includes(' ')) grams.add(pair);
  }
  return grams;
}

/** 一个任务用来比对的全部文本：需求 + 最近追加 + 它名下待答提问的问题与选项。 */
function taskText(task: RouterTask, input: RouterInput): string {
  const prompt = input.prompt !== undefined && input.prompt.taskId === task.id ? `${input.prompt.question}${input.prompt.options.join('')}` : '';
  return `${task.request}${task.appends.join('')}${prompt}`;
}

/** 这句话点到某个任务的程度：共享领域 3 分 + 共享实词二元组每个 1 分。 */
function topicScore(text: string, task: RouterTask, input: RouterInput): number {
  const body = taskText(task, input);
  const shared = [...domainsOf(text)].filter((id) => domainsOf(body).has(id)).length;
  const message = contentBigrams(text);
  let overlap = 0;
  for (const gram of contentBigrams(body)) if (message.has(gram)) overlap += 1;
  return shared * 3 + overlap;
}

/**
 * 这句话与活任务的关系：related = 与某个任务共享领域或 ≥2 个实词二元组；
 * unrelated = 自带领域词、而没有任何活任务属于这个领域（也不重合）；unknown = 没有正面证据（只有实体等）。
 */
function relation(text: string, input: RouterInput): 'related' | 'unrelated' | 'unknown' {
  const own = domainsOf(text);
  const message = contentBigrams(text);
  for (const task of input.tasks) {
    const body = taskText(task, input);
    if ([...own].some((id) => domainsOf(body).has(id))) return 'related';
    let overlap = 0;
    for (const gram of contentBigrams(body)) if (message.has(gram)) overlap += 1;
    if (overlap >= 2) return 'related';
  }
  return own.size > 0 ? 'unrelated' : 'unknown';
}

/** 目标任务 + 是怎么挑出来的（only=只有一个 / named=点名 / recent=最近对话提到 / latest=只能猜最新）。 */
interface Target {
  task: RouterTask;
  how: 'only' | 'named' | 'recent' | 'latest';
}

/**
 * 得分唯一最高、且够得上「点名」的任务：共享领域，或 ≥2 个实词二元组。只撞上一个实体（城市名这类单个二字词）不算——
 * 「从北京走」不能因为「北京」就指向查北京天气的任务。
 */
function uniqueBest(text: string, input: RouterInput): RouterTask | undefined {
  let best: RouterTask | undefined;
  let bestScore = 0;
  let tie = false;
  for (const task of input.tasks) {
    const score = topicScore(text, task, input);
    if (score > bestScore) {
      best = task;
      bestScore = score;
      tie = false;
    } else if (score === bestScore && score > 0) {
      tie = true;
    }
  }
  return tie || bestScore < 2 ? undefined : best;
}

function pickTarget(input: RouterInput, text: string): Target {
  const tasks = input.tasks;
  if (tasks.length === 1) return { task: tasks[0]!, how: 'only' };
  const named = uniqueBest(text, input);
  if (named !== undefined) return { task: named, how: 'named' };
  // 最近对话里最后提到的那个任务（从新到旧逐句看，第一句能唯一指向某个任务的为准）
  for (const turn of [...input.recent].reverse()) {
    const mentioned = uniqueBest(turn.text, input);
    if (mentioned !== undefined) return { task: mentioned, how: 'recent' };
  }
  return { task: tasks.at(-1)!, how: 'latest' };
}

/**
 * 按目标的确定程度给把握度：唯一任务 / 点名给满；最近对话提到的减 0.1 且不超过 cap + 0.1；只能猜最新的压到 cap。
 * cap 按动作的代价定（取消 0.6、追加 0.65、查进度 0.7）：多个任务又没点名时，取消 / 追加交给模型确认，查进度说错了也无害。
 */
function scaled(base: number, target: Target, cap: number): number {
  if (target.how === 'only' || target.how === 'named') return base;
  if (target.how === 'recent') return Math.min(base - 0.1, cap + 0.1);
  return Math.min(base, cap);
}

function targetNote(target: Target): string {
  return target.how === 'named' ? '（点名）' : target.how === 'recent' ? '（最近提到）' : target.how === 'latest' ? '（最新任务）' : '';
}

// ─────────────────────────────────────────────────────────────
// 各类说法
// ─────────────────────────────────────────────────────────────

/** 取消词（出现即疑似取消；剩下的只能是填充词或对某个任务的点名）。 */
const CANCEL_WORDS =
  '(?:算了|不用了|不用(?:再)?(?:查|弄|做|找|订|搜|看|管|麻烦|问)了?|不需要了|不要了|别(?:再)?(?:查|弄|做|找|订|搜|管|问)了|不(?:查|弄|做|找|订|搜|问)了|' +
  '取消(?:掉|了)?|暂停|(?:先)?停(?:下来|下|一下|掉|了|止)|先停|先别(?:查|弄|做|找)了|先不(?:查|弄|做|找)了|不必了|没必要了|不想要了|不想查了|' +
  '结束(?:这个|那个|掉|了)?(?:任务)?|终止|中止|关掉|叫停|不要(?:再)?(?:跑|做|弄|查)了|别跑了|撤(?:回|掉)|撤了)';
/** 去掉取消词和客套语后，整句只能泛指全部任务。「成都」「机票都」中的「都」不能单独算。 */
const CANCEL_ALL_SCOPE =
  /^(?:(?:所有|全部)(?:的?(?:后台)?(?:任务|事情))?(?:都|一并|统统|通通)?|(?:(?:后台)?(?:任务|事情))?(?:全都|都|全部|一并|统统|通通))$/u;
const CANCEL_SCOPE_FILLER = /^(?:请你?|麻烦你?|帮我|给我|现在|先|把|将|就)+|(?:先|一下|了|吧|啊|呀|呗|啦)+$/gu;
/** 只查取消词之前的否定（「别把机票取消」），取消词本身带的「别查了」「不用查了」不算。 */
const CANCEL_NEGATION = /[不别勿]/u;
/**
 * 取消后紧跟的新做法（「结束这个任务，你来直接做」「停掉，不用子智能体自己写」）：判定仍是 cancel，但把剩下的要求带回去——
 * bridge 取消完立刻按它新建任务，用户不用再说一遍（10-09：用户说了三遍「不用子智能体你直接做」，任务没停也没重做）。
 */
const CANCEL_FOLLOWUP = /(?:你来|你自己|直接|自己)(?:来)?(?:做|写|弄|处理|搞|干)|不(?:用|要|走|经过?)(?:子智能体|子agent|subagent|agent|后台)/iu;
const CANCEL_CORE = new RegExp(CANCEL_WORDS, 'u');
/** 软取消：「先不急 / 回头再说」——多半是先放下，但也可能只是「不着急、慢慢来」，把握度低。 */
const SOFT_CANCEL = /(?:先不急|不急了|先放一放|先放放|先放着|回头再说|以后再说|改天再说|晚点再说|等会儿再说)/u;
/** 「不着急，慢慢查」：不是取消。 */
const TAKE_YOUR_TIME = /(?:慢慢|慢点|没关系|不要紧)/u;

/**
 * 不带「还」的估时说法（「大概要多久」「估计多久」）：一般任务下是在催进度，但机票 / 火车 / 路线这类任务下多半问的是
 * 行程时长（紧跟式追问），见 travelContext。带「还」的（「还要多久」「大概还要多久」）、「多久能好」「多久了」明确指进度，不在此列。
 */
const ROUGH_DURATION_WORDS = '(?:大概|大约|估计)(?:需要|要|得)?多久';
const ROUGH_DURATION = new RegExp(ROUGH_DURATION_WORDS, 'u');
const ROUGH_DURATION_ALL = new RegExp(ROUGH_DURATION_WORDS, 'gu');

/**
 * 查进度 / 催促。「怎么样」单独出现不算（「上海怎么样」是改条件），要带「了」或前面跟着动词 +「的 / 得」（「执行的怎么样」）；
 * 「X完了吗 / 还在跑吗」只认办事动词（「还在跑 / 弄 / 查…」，不认「还在吗」——那是问人在不在，归 PROGRESS_FILLER）。
 */
const PROGRESS_WORDS =
  '(?:查到了?吗|查到没|查好了?吗|查完了?吗|好了没|好了吗|好没好|弄好了?吗|搞定了?吗|完成了?吗|做完了?吗|怎么样了|如何了|咋样了|' +
  '(?:执行|完成|进展|进行|运行|处理|弄|查|做|搞|写|跑|办|准备|整理|安排|找|搜|订)(?:得|的)(?:怎么样|如何|咋样)|' +
  '(?:弄|写|跑|搞|办|处理|执行|整理|搜|找)完了?(?:吗|没)|还在(?:跑|弄|查|做|处理|搞|忙|写|整理|执行|办|干|进行|运行|找|搜)|' +
  `(?:大概|大约|估计)?还(?:需要|要|得|有)?多久|${ROUGH_DURATION_WORDS}|多久了|多久能好|多久好|什么时候好|啥时候好|到哪了|到哪一步|做到哪|进度|进展|` +
  '有结果了?吗|有消息了?吗|出结果了?吗|还没好|还没查到|还没有结果|怎么还没|这么慢|这么久|太慢了|好慢|有点慢|在干嘛|在干什么|在做什么|忙完了?吗)';
const PROGRESS_CORE = new RegExp(PROGRESS_WORDS, 'u');
const PROGRESS_ALL = new RegExp(PROGRESS_WORDS, 'gu');
/** 「多久」本身就是领域问题的领域（行程时长）：机票 / 火车 / 路线交通。 */
const TRAVEL_DOMAINS: ReadonlySet<string> = new Set(['flight', 'train', 'traffic']);
/** 地图 / 距离 / 行程类说法（DOMAINS 里没有单列；只在判估时说法时用，不进 DOMAINS，免得牵动相关性判断）。 */
const TRAVEL_WORDS = /地图|距离|多远|怎么走|步行|骑行|自驾|行程|路程|车程|航程|飞行时间/u;
/**
 * 查进度句里泛指任务 / 时间 / 「帮我看一下 / 跟我说说」的说法（只在判查进度时、去掉进度词之后剥）：「任务执行到哪一步了」剩「任务执行」、
 * 「能看到任务进度吗」剩「能看到任务」、「之前的怎么样了」剩「之前」——这些都不是点名，也不是新要求。长的放前面（全局替换按位置取第一个命中）。
 */
const PROGRESS_FILLER =
  /(?:你还在吗|你在吗|还在吗|还在不在|在不在|刚才说的|之前说的|你说的|刚才|刚刚|之前|现在|目前|已经|到底|那边|这边|后台|子智能体|任务|执行|处理|完成|进行|进展|情况|状态|怎么样|如何|咋样|怎样|大概|能不能|可不可以|能看到|看得到|可以看到|你?再?(?:帮我|给我)?(?:看一下|看看|看下|瞅瞅|查一下|查查|问一下|问问)|(?:给我|跟我|和我)?(?:说说|说一下|说下|讲讲|讲一下|汇报一下|汇报下|报一下))/gu;
/** 规则 4 的长度上限（字，归一后）：重复催问「任务完成的怎么样？任务完成了吗？你还在吗？」也放得下；剥完必须为空或只剩点名才算。 */
const PROGRESS_MAX_CHARS = 24;
/** 含进度词但剥不干净时，剩下的内容最多几个字还算「看不出新需求」（低把握 query 的门槛）。 */
const PROGRESS_LOOSE_REST_MAX = 4;
/**
 * 句中任何位置的请求 / 接续指令（低把握 query 的排除条件；REQUEST_LIKE 只认句首）：「怎么样了，我已经授权了你继续」
 * 「处理的怎么样了…你用卡片再发我一条」都带着新要求，不是纯查询。在去掉进度词与 PROGRESS_FILLER（含「帮我看一下」）之后判。
 */
const INSTRUCTION_LIKE = /(?:帮我|给我|帮忙|请你|麻烦你|继续|接着|重新|再(?:发|来|试|做|弄|查|找|搜|订|给|开)|发我|发给我|告诉我|提醒我|通知我|你(?:用|去|来|再|给|帮))/u;

/** 问句 / 换题（不当成对待答提问的回答）。 */
const QUESTION_LIKE =
  /(?:几号|几点|星期几|周几|什么|啥|怎么|为什么|为啥|哪里|哪儿|哪个|多少|是谁|谁是|有没有|能不能|可不可以|会不会|是不是|要不要)|(?:吗|么|嘛)[？?]?\s*$|[？?]\s*$/u;
/** 是非问句（「要不要顺便订酒店？」）——对它说「不用了」是回答，不是取消任务。 */
const YES_NO_QUESTION = /(?:吗|么)[？?]?\s*$|要不要|需不需要|用不用|是否|可以吗|好吗|行吗|对吗|是不是/u;
const YES_NO_REPLY = /^(?:好的?|可以|行|要的?|需要的?|对的?|是的?|没错|没问题|不用了?|不要了?|不需要了?|不是|不对|不好|不可以|不行|算了|别了)$/u;
/** 光是应声（「好」「嗯」「可以」）：对非是非问句不算回答（多半只是在应和），交给后续规则 / 模型。 */
const ACKNOWLEDGEMENT = /^(?:好的?|行|嗯+|对|是的?|哦|可以|没问题|收到|知道了)$/u;
/** 把决定权交给后台（「随便 / 你定吧」）。 */
const DELEGATE_ANSWER = /^(?:随便|都行|都可以|都好|哪个都行|你定|你来定|你决定|你看着办|听你的|无所谓|随你|默认|按默认|用默认|你帮我选|帮我选一个|你选)+$/u;
/** 像回答的短句上限（字，归一后）。 */
const ANSWER_MAX_CHARS = 15;

/** 新需求标记。 */
const NEW_MARKER_WORDS =
  '(?:顺便|顺带|另外|另一件事|还有个事|还有件事|还有一件事|还有一个事|再帮我|再帮忙|帮我再|对了|换个话题|话说|我还想|还想问|还要|还需要|再问个|再查个)';
const NEW_MARKER = new RegExp(NEW_MARKER_WORDS, 'u');
const NEW_MARKER_ALL = new RegExp(NEW_MARKER_WORDS, 'gu');
/** 请求动作（像在提新要求而不是在回答）。 */
const REQUEST_LIKE = /^(?:帮我|给我|请你|麻烦你|再查|查一下|搜一下|找一下|帮忙)/u;

/** 追加标记：改条件、纠错、补范围。 */
const APPEND_MARKER =
  /(?:改成|改为|改到|换成|换为|换到|换个|改一下|换一下|不对|不是这个|不是那个|不是这样|错了|搞错了|应该是|我说的是|我是说|再加上|加上|另加|也要|也查|也看|也帮我看|也算上|多查|再查查|再看看|更便宜|更早|更晚|更近|便宜点|早一点|晚一点|近一点)/u;
/** 「那明天呢」「那上海的呢」：顺着当前任务换个参数再问。 */
const NA_NE = /^那.{1,10}呢$/u;
/** 「还是上海吧」「还是订经济舱吧」：改主意。 */
const HAISHI_BA = /^还是.{1,12}吧$/u;
/** 句首就是「不是」：纠错（「是不是」这类问句不算）。 */
const LEADING_NOT = /^不是/u;

/** 指代当前任务的说法。 */
const PRONOUN_REF = /(?:它|它们|这个|那个|这趟|那趟|这班|那班|这家|那家|这些|那些|这里|那里|那边|这边|上面|刚才)/u;
/** 常见的紧跟式追问。 */
const FOLLOWUP_QUESTION =
  /(?:几点到|几点出发|几点开|几点起飞|几点的|多少钱|多钱|贵不贵|贵吗|便宜吗|远吗|远不远|在哪|在哪儿|在哪里|怎么走|还有别的|还有其他|还有吗|有没有别的|有没有更|哪个好|哪个更|哪家好|评价怎么样|评分|好吃吗|靠谱吗|多长时间|多久到|要多久|几个小时)/u;
const FOLLOWUP_MAX_CHARS = 12;

/** 这次调用之外剩下的内容：去掉命中的词（全局正则）后再去填充词。 */
function remainderAfter(text: string, pattern: RegExp): string {
  return stripFillers(text.replace(pattern, ''));
}

/** 剩下的内容是不是只在点名某个活任务（「机票那个不用查了」剩「机票」）。 */
function namesTask(rest: string, input: RouterInput): RouterTask | undefined {
  if (rest === '' || APPEND_MARKER.test(rest)) return undefined;
  const target = uniqueBest(rest, input);
  if (target === undefined) return undefined;
  // 剩下的必须基本就是这个任务的话题：不允许夹带别的实词（「取消明天的订单」剩「明天订单」，不是点名）
  const body = contentBigrams(taskText(target, input));
  const grams = [...contentBigrams(rest)];
  const covered = grams.filter((gram) => body.has(gram)).length;
  return grams.length === 0 || covered / grams.length >= 0.5 ? target : undefined;
}

/**
 * 查进度专用的宽一点的点名（只读，挑错了也只是报错一个任务的进度）：剩下的内容原样出现在某一个任务的原文里（同样去填充词后比），
 * 且只出现在这一个任务里——「刚才说的论文弄好了吗」剩「论文」，只撞上一个二字词，namesTask 不认，这里认。至少两个汉字。
 */
function namesTaskVerbatim(rest: string, input: RouterInput): RouterTask | undefined {
  if (Array.from(rest.replace(/[^\p{Script=Han}]/gu, '')).length < 2 || APPEND_MARKER.test(rest) || NEW_MARKER.test(rest)) return undefined;
  const said = rest.toLowerCase();
  const hits = input.tasks.filter((task) => stripFillers(flatten(taskText(task, input))).toLowerCase().includes(said));
  return hits.length === 1 ? hits[0] : undefined;
}

/** 查进度句去掉进度词、泛指说法与填充词之后剩下的内容（空 = 纯查进度）。 */
function progressRest(text: string): string {
  return stripFillers(text.replace(PROGRESS_ALL, '').replace(PROGRESS_FILLER, ''));
}

/**
 * 这句「大概要多久」问的可能是行程时长：唯一的进度说法是不带「还」的估时（ROUGH_DURATION），且这句话自己或任一活任务
 * 属于出行类（机票 / 火车 / 路线交通，或地图 / 距离 / 行程说法）——「坐高铁大概要多久」对查高铁票是追问车程，不是催进度。
 */
function asksTravelDuration(text: string, input: RouterInput): boolean {
  if (!ROUGH_DURATION.test(text) || PROGRESS_CORE.test(text.replace(ROUGH_DURATION_ALL, ''))) return false;
  const travels = (body: string) => TRAVEL_WORDS.test(body) || [...domainsOf(body)].some((id) => TRAVEL_DOMAINS.has(id));
  return travels(text) || input.tasks.some((task) => travels(taskText(task, input)));
}

/**
 * 这句话是否命中待答提问的某个选项（归一后比较）：完全相同，或双向包含——单字的选项（「是」「否」）只认完全相同，
 * 不然「今天是几号」也会因为含「是」被当成选了「是」。
 */
function matchesOption(text: string, options: readonly string[]): boolean {
  const said = stripEdges(text);
  if (said === '') return false;
  return options.some((option) => {
    const label = stripEdges(flatten(option));
    if (label === '') return false;
    return said === label || (length(label) >= 2 && said.includes(label)) || (length(said) >= 2 && label.includes(said));
  });
}

/** 去句首语气 / 转场词与句尾语气词（不动中间内容）。 */
function stripEdges(text: string): string {
  return text.replace(LEADING_FILLER, '').replace(/^(?:那|还是|算了)+/u, '').replace(TRAILING_PARTICLE, '');
}

function judgement(decision: RouteDecision, confidence: number, reason: string, rule: RuleId): RuleJudgement {
  return { decision, confidence: Math.round(Math.max(0, Math.min(1, confidence)) * 100) / 100, reason, rule };
}

// ─────────────────────────────────────────────────────────────
// 主入口
// ─────────────────────────────────────────────────────────────

/** 不含汉字的话（英文等）规则没有把握的上限：规则只认中文口语，hybrid 下一律交给模型（命中提问选项除外）。 */
const NON_CHINESE_CAP = 0.5;
const HAN = /\p{Script=Han}/u;

/** 规则判定（永不抛错）：见文件头的判定顺序。 */
export function judgeByRules(input: RouterInput): RuleJudgement {
  const verdict = judgeChinese(input);
  if (verdict.rule === 'no-active-task' || verdict.rule === 'answer-option' || HAN.test(input.message)) return verdict;
  return { ...verdict, confidence: Math.min(verdict.confidence, NON_CHINESE_CAP) };
}

function judgeChinese(input: RouterInput): RuleJudgement {
  const tasks = input.tasks;
  const prompt = input.prompt !== undefined && tasks.some((task) => task.id === input.prompt!.taskId) ? input.prompt : undefined;
  if (tasks.length === 0) return judgement({ route: 'new' }, 1, '本会话没有在办的任务', 'no-active-task');

  const raw = input.message.trim();
  const text = flatten(raw);
  const plain = stripEdges(text.replace(LEADING_FILLER, ''));
  const answer = prompt !== undefined ? ({ route: 'answer', promptId: prompt.id, taskId: prompt.taskId } as const) : undefined;

  // 2. 后台在等回答：命中选项 / 是非问句的短答 → answer（先于取消：「不用了」答的是提问）
  if (prompt !== undefined && answer !== undefined && text !== '') {
    if (matchesOption(text, prompt.options)) return judgement(answer, 0.95, '命中提问的选项', 'answer-option');
    if (YES_NO_QUESTION.test(prompt.question) && YES_NO_REPLY.test(plain)) return judgement(answer, 0.85, '对是非问句的回答', 'answer-yes-no');
  }

  // 3. 取消：只由取消词 + 填充词 + 对某个任务的点名组成；全停必须明确指向全部任务。
  //    取消词后面跟着「你来直接做 / 不用子智能体」这类新做法 = 仍是取消，把后半句作为取消后的接续要求带回去
  const questionLike = QUESTION_LIKE.test(raw);
  const cancelParts = text.split(CANCEL_CORE);
  const mayCancel = !questionLike && !cancelParts.slice(0, -1).some((part) => CANCEL_NEGATION.test(part));
  if (mayCancel && cancelParts.length > 1) {
    const remainder = cancelParts.join('');
    const all = CANCEL_ALL_SCOPE.test(remainder.replace(LEADING_FILLER, '').replace(CANCEL_SCOPE_FILLER, ''));
    const rest = stripFillers(remainder);
    const named = rest === '' ? undefined : namesTask(rest, input);
    const followUp = CANCEL_FOLLOWUP.test(raw) ? raw.trim() : undefined;
    if (rest === '' || named !== undefined || all || followUp !== undefined) {
      const target: Target = named !== undefined ? { task: named, how: tasks.length === 1 ? 'only' : 'named' } : pickTarget(input, text);
      // 目标任务正挂着一个（非是非）提问：「不用了」也可能是在答那个问题——压到门槛以下交给模型
      const asking = prompt !== undefined && prompt.taskId === target.task.id;
      // 「全部」不用猜目标（把握度不按目标挑法打折）；带接续要求的把握度略低（句子长、规则只认几种说法）
      const base = all ? 0.95 : followUp !== undefined ? 0.88 : scaled(0.95, target, 0.6);
      const confidence = Math.min(base, asking ? 0.7 : 1);
      const note = `${all ? '（全部任务）' : targetNote(target)}${asking ? '（它正挂着提问）' : ''}${followUp !== undefined ? '（带接续要求）' : ''}`;
      const decision: RouteDecision = { route: 'cancel', taskId: target.task.id };
      if (all) decision.additionalTaskIds = tasks.map((task) => task.id).filter((id) => id !== target.task.id);
      return {
        ...judgement(decision, confidence, `取消类短句${note}`, 'cancel'),
        ...(followUp !== undefined ? { followUp } : {}),
      };
    }
  }
  if (mayCancel && SOFT_CANCEL.test(text) && !TAKE_YOUR_TIME.test(text) && length(text) <= 12) {
    const target = pickTarget(input, text);
    return judgement({ route: 'cancel', taskId: target.task.id }, scaled(0.6, target, 0.5), `像是先放下这件事${targetNote(target)}`, 'soft-cancel');
  }

  // 4. 查进度 / 催促：去掉进度词、泛指说法（任务 / 执行 / 之前 / 帮我看一下…）和填充词后为空，或只剩对某个任务的点名
  //    出行类任务下不带「还」的「大概要多久」多半是问行程时长：不在这里判，交给第 8 条按追问处理（低把握，hybrid 下问模型）
  const asksProgress = text !== '' && PROGRESS_CORE.test(text);
  const travelDuration = asksProgress && asksTravelDuration(text, input);
  const rest = asksProgress ? progressRest(text) : '';
  if (asksProgress && !travelDuration && length(text) <= PROGRESS_MAX_CHARS) {
    const named = rest === '' ? undefined : (namesTask(rest, input) ?? namesTaskVerbatim(rest, input));
    if (rest === '' || named !== undefined) {
      const target: Target = named !== undefined ? { task: named, how: tasks.length === 1 ? 'only' : 'named' } : pickTarget(input, text);
      return judgement({ route: 'query', taskId: target.task.id }, scaled(0.92, target, 0.7), `查进度 / 催促${targetNote(target)}`, 'progress');
    }
  }

  const marker = NEW_MARKER.test(text);
  const related = relation(text, input);

  // 5. 后台在等回答：「随便 / 你定吧」、像回答的短句 → answer
  if (prompt !== undefined && answer !== undefined && plain !== '') {
    if (DELEGATE_ANSWER.test(plain)) return judgement(answer, 0.9, '把决定权交给后台', 'answer-delegate');
    const changesParameter = NA_NE.test(text) || HAISHI_BA.test(text);
    if (!questionLike && !travelDuration && !marker && !changesParameter && !REQUEST_LIKE.test(plain) && !ACKNOWLEDGEMENT.test(plain) && length(plain) <= ANSWER_MAX_CHARS) {
      // 自带了提问里没有的领域词（问出发城市却说「要经济舱」）：多半是另一个条件，把握度降下来交给模型
      const own = domainsOf(text);
      const asked = domainsOf(`${prompt.question}${prompt.options.join('')}`);
      const fits = [...own].every((id) => asked.has(id));
      return judgement(answer, fits ? 0.85 : 0.6, fits ? '像回答的短句' : '像回答，但说的可能是别的条件', 'answer-short');
    }
  }

  // 6. 新需求标记 + 内容与所有活任务都明显无关 → new。看不出关系（没有领域词，「顺便按优先级排个序」）不算无关：
  //    往下走普通规则，最后按追加、低把握（hybrid 下交给模型）——标记词本身也常用来补条件
  if (marker) {
    const content = stripFillers(text.replace(NEW_MARKER_ALL, '').replace(OVERLAP_STOP, ''));
    if (related === 'unrelated' && length(content) >= 2) {
      return judgement({ route: 'new' }, 0.9, '新需求标记，且与在办任务无关', 'new-marker');
    }
    if (related === 'related') {
      const target = pickTarget(input, text);
      return judgement({ route: 'append', taskId: target.task.id }, 0.6, `新需求标记，但话题与在办任务相关${targetNote(target)}`, 'new-marker');
    }
  }

  // 7. 追加标记：改条件 / 纠错 / 补范围 / 「那…呢」/「还是…吧」
  if (APPEND_MARKER.test(text) || NA_NE.test(text) || HAISHI_BA.test(text) || LEADING_NOT.test(text)) {
    const target = pickTarget(input, text);
    return judgement({ route: 'append', taskId: target.task.id }, scaled(0.9, target, 0.65), `改条件 / 补充${targetNote(target)}`, 'append-marker');
  }

  // 8. 紧跟当前任务的短追问：常见追问句式、带指代的问句（「它几点到」），或与某个任务话题相关的短句（「要靠窗的」）。
  //    光有指代不算——「别管它了」不是追问。出行类任务下的「大概要多久」（第 4 条让过来的）也按追问，但也可能是催进度：把握度压到 0.6
  const pronoun = PRONOUN_REF.test(text);
  const followsUp = FOLLOWUP_QUESTION.test(text) || travelDuration || (pronoun && questionLike) || (related === 'related' && length(text) <= 8);
  if (length(text) <= FOLLOWUP_MAX_CHARS && related !== 'unrelated' && followsUp) {
    const target = pickTarget(input, text);
    if (travelDuration) {
      return judgement({ route: 'append', taskId: target.task.id }, Math.min(scaled(0.85, target, 0.6), 0.6), `像在问行程时长，也可能是催进度${targetNote(target)}`, 'followup');
    }
    return judgement({ route: 'append', taskId: target.task.id }, scaled(0.85, target, 0.6), `紧跟当前任务的追问${targetNote(target)}`, 'followup');
  }

  // 9. 与所有活任务都明显无关的独立问句 → new（后台在等回答时更不能当回答、也不该塞给卡住的任务）
  if (questionLike && !pronoun && related === 'unrelated' && length(text) >= 3) {
    return prompt !== undefined
      ? judgement({ route: 'new' }, 0.85, '后台在等回答，这句是另一个问题', 'standalone-question')
      : judgement({ route: 'new' }, 0.75, '与在办任务无关的问题', 'standalone-question');
  }

  // 10. 含进度词、剥不干净，但看不出新需求 → 低把握 query（不按追加）：剩下的 ≤4 字，且去掉进度词与泛指说法后没有请求 / 接续指令、
  //     新需求 / 追加标记、取消词，也不带无关领域词。hybrid 下照样交给模型；模型不可用 / 输出不合法时回落的是只读的查进度
  //     （说错无害），不把问题塞进后台任务的 mailbox。rule 单列 progress-loose：不当成确定的进度提问（兜底补报只认 progress）
  if (asksProgress && !travelDuration && length(rest) <= PROGRESS_LOOSE_REST_MAX) {
    const bare = text.replace(PROGRESS_ALL, '').replace(PROGRESS_FILLER, '');
    const instructs = INSTRUCTION_LIKE.test(bare) || REQUEST_LIKE.test(plain);
    const changes = APPEND_MARKER.test(bare) || NEW_MARKER.test(bare) || CANCEL_CORE.test(bare);
    if (!instructs && !changes && related !== 'unrelated') {
      const target = pickTarget(input, text);
      const confidence = target.how === 'only' || target.how === 'named' ? 0.65 : 0.6;
      return judgement({ route: 'query', taskId: target.task.id }, confidence, `像在问进度，但没剥干净${targetNote(target)}`, 'progress-loose');
    }
  }

  // 11. 判不出：追加到点名的 / 最新的任务（低把握，hybrid 下交给模型）
  const target = pickTarget(input, text);
  const base = target.how === 'only' ? 0.5 : target.how === 'named' ? 0.55 : target.how === 'recent' ? 0.45 : 0.4;
  return judgement({ route: 'append', taskId: target.task.id }, base, `判不出，按追加处理${targetNote(target)}`, 'default');
}
