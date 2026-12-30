/**
 * 委派路由器（判定层，纯逻辑）：前台 delegate_task(message) 到达、本会话已有后台任务时，
 * 判定这句话是 追加到哪个任务 / 另开并行任务 / 回答后台提问 / 取消 / 查进度。
 *
 * 三种模式（brain-router.mode）：
 * - hybrid（默认）：先跑规则引擎（router-rules.ts），把握度 ≥ RULE_CONFIDENT 直接采用（0ms、不发请求），
 *   拿不准再调判定模型；模型不可用 / 超时 / 失败 / 输出不合法时回落到规则的结论；
 * - llm：每句都调判定模型（本会话没有活任务时照旧规则直判 new），失败同样回落规则；
 * - rules：纯规则，不需要模型。
 * 每次判定都先跑规则引擎，结论里带上它的 {decision, confidence, reason}（RouteVerdict.rules）——模型判的也留着
 * 规则当时怎么看，留痕时写明是规则判的还是模型判的。
 * 判定模型：一次无工具、temperature 0 的调用，严格 JSON 输出，id 只能从给定列表里选；请求整体控制在 4096 token 的
 * 上下文内（输出 256，见 buildRouterMessages 的截断与 estimateRouterTokens）。
 * 执行（挂管道 / 新建任务 / respond / cancel / 回进度）在 interaction-bridge 里做，本文件不碰任何服务。
 *
 * 提示词纪律：静态判定规则放 system（跨调用不变，吃得到 KV 缓存），会变的任务列表/对话/新消息全放 user。
 */
import { z } from 'zod';
import type { LlmMessage } from '../brain';
import { RULE_CONFIDENT, judgeByRules, type RuleJudgement } from './router-rules';

export { RULE_CONFIDENT, judgeByRules, type RuleId, type RuleJudgement } from './router-rules';

/** 路由模式（brain-router.mode）。 */
export type RouterMode = 'hybrid' | 'llm' | 'rules';

export type RouteDecision =
  | { route: 'append'; taskId: string }
  | { route: 'new' }
  | { route: 'answer'; promptId: string; taskId: string }
  /** 全停时固定判定开始时的其余任务，执行时不能再扩大范围。 */
  | { route: 'cancel'; taskId: string; additionalTaskIds?: readonly string[] }
  | { route: 'query'; taskId: string };

export type RouteKind = RouteDecision['route'];

/** 指标 kind：一次路由判定的时延（value=ms；payload.route / payload.via）。 */
export const METRIC_KIND_DELEGATION_ROUTE = 'delegation_route_ms';

/**
 * 判定结果 + 来源 + 一句理由（留痕用）。via：rule=规则直接采用 / llm=模型判定 /
 * fallback=要问模型却没问成（不可用 / 超时 / 失败 / 输出不合法），回落到规则的结论。
 */
export interface RouteVerdict {
  decision: RouteDecision;
  via: 'rule' | 'llm' | 'fallback';
  reason: string;
  /** 规则引擎对这句话的判断（每次都先跑）：via=rule / fallback 时就是采用的结论；via=llm 时是交给模型前规则的看法。 */
  rules: RuleJudgement;
  /** 判定时的路由模式（留痕措辞用：hybrid 下模型判定 = 规则把握不够才问的）。 */
  mode: RouterMode;
}

export interface RouterTask {
  id: string;
  /** 原始需求。 */
  request: string;
  /** 最近的追加/回答原话（旧→新）。 */
  appends: string[];
  /** 一句进度描述（「第 2 轮，正在联网搜索」「在等用户回答」）。 */
  status?: string;
}

export interface RouterPrompt {
  id: string;
  taskId: string;
  question: string;
  options: string[];
}

export interface RouterInput {
  /** 本会话活任务（旧→新）。 */
  tasks: RouterTask[];
  /** 本会话待回答提问的队首（多个提问排队时只认屏幕上正在展示的那一张）。 */
  prompt?: RouterPrompt;
  /** 最近几句对话（旧→新）。 */
  recent: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** 用户刚说的这句话（delegate_task 的 message）。 */
  message: string;
}

/**
 * 判定模型的上下文预算：整个请求（system + user + 输出）要放得进 4096 token 的小模型——输出取 256（一行 JSON 足够，
 * 关思考后实测 20–30 token），输入按 CJK 每字约 1 token 保守估算、再留 20% 余量。
 */
export const ROUTER_CONTEXT_TOKENS = 4096;
/** 判定输出上限（与 brain/router-llm.ts 的 ROUTER_MAX_TOKENS 一致；这里不 import 是为了让判定层不依赖客户端实现）。 */
export const ROUTER_OUTPUT_TOKENS = 256;
/** token 估算的余量（估出来的输入 ×1.2 再加输出要 ≤ 上下文）。 */
export const ROUTER_TOKEN_MARGIN = 0.2;
/** 每条消息的模板开销（角色标记、分隔符）按这个算。 */
const MESSAGE_OVERHEAD_TOKENS = 8;

/** 判定请求的截断档位：第一档是常规上限，万一超预算（比如改长了 system）再逐档收紧。 */
interface ClipLevel {
  /** 活任务最多几个（取最新的；待答提问所属的任务保证在内）。 */
  tasks: number;
  /** 每个原始需求最多几个字。 */
  request: number;
  /** 最近追加最多几条、每条几个字。 */
  appends: number;
  append: number;
  /** 一句进度最多几个字。 */
  status: number;
  /** 待答提问：问题几个字、选项几个、每个选项几个字。 */
  question: number;
  options: number;
  option: number;
  /** 最近对话合计最多几个字（从最新往回取）。 */
  recent: number;
  /** 新消息最多几个字。 */
  message: number;
}

const CLIP_LEVELS: readonly ClipLevel[] = [
  { tasks: 5, request: 80, appends: 2, append: 40, status: 24, question: 80, options: 6, option: 20, recent: 300, message: 300 },
  { tasks: 5, request: 60, appends: 1, append: 30, status: 16, question: 60, options: 4, option: 16, recent: 150, message: 200 },
  { tasks: 3, request: 40, appends: 0, append: 0, status: 0, question: 40, options: 3, option: 12, recent: 0, message: 120 },
];
const REASON_CHARS = 40;

/** 判定提示词默认值（纯字符串在 brain/router-prompt.ts：brain-router 配置面拿它当 systemPrompt 默认值，避免循环引用）。 */
import { ROUTER_SYSTEM_PROMPT } from '../brain/router-prompt';

export { ROUTER_SYSTEM_PROMPT };

/** 压空白后截到 max 个字以内（含末尾的省略号）。 */
function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return max <= 1 ? chars.slice(0, Math.max(0, max)).join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * 保守的 token 估算：ASCII 约 3 个字符 1 token；其余（中日韩文字、全角标点）每字按 1 token，四字节字符（emoji 等）按 2。
 * 真实分词器对中文通常更省（约 0.6–0.8 token / 字），所以按这个口径算得下 = 真放得下。
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) ascii += 1;
    else wide += code > 0xffff ? 2 : 1;
  }
  return wide + Math.ceil(ascii / 3);
}

/** 一次判定请求的输入 token 估算（不含余量与输出）。 */
export function estimateRouterTokens(messages: readonly LlmMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content) + MESSAGE_OVERHEAD_TOKENS, 0);
}

/** 这组判定消息放不放得进上下文：输入估算 ×(1+余量) + 输出 ≤ 4096。 */
export function fitsRouterBudget(messages: readonly LlmMessage[]): boolean {
  return Math.ceil(estimateRouterTokens(messages) * (1 + ROUTER_TOKEN_MARGIN)) + ROUTER_OUTPUT_TOKENS <= ROUTER_CONTEXT_TOKENS;
}

/** 规则直判：本会话没有活任务、也没有待答提问 → new（不必调模型）。其余情况返回 undefined。 */
export function ruleRoute(input: RouterInput): RouteVerdict | undefined {
  if (input.tasks.length === 0 && input.prompt === undefined) {
    const rules = judgeByRules(input);
    return { decision: rules.decision, via: 'rule', reason: rules.reason, rules, mode: 'rules' };
  }
  return undefined;
}

/** 规则结论包成回落判定（why = 为什么没用上模型）。 */
function fallbackFrom(rules: RuleJudgement, why: string, mode: RouterMode): RouteVerdict {
  return { decision: rules.decision, via: 'fallback', reason: `${why}；${rules.reason}`, rules, mode };
}

/** 回落判定（模型不可用 / 超时 / 输出不合法）：采用规则引擎的结论（不论把握度）。 */
export function fallbackRoute(input: RouterInput, why: string, mode: RouterMode = 'llm'): RouteVerdict {
  return fallbackFrom(judgeByRules(input), why, mode);
}

/**
 * 不问模型就能定下来的判定（同步、不发请求）：本会话没有活任务 / rules 模式 / hybrid 下规则把握够 / 判定模型不可用（回落规则）。
 * 返回 undefined = 这句话要问模型。
 */
export function syncRoute(input: RouterInput, mode: RouterMode, modelAvailable: boolean): RouteVerdict | undefined {
  return syncFrom(judgeByRules(input), mode, modelAvailable);
}

function syncFrom(rules: RuleJudgement, mode: RouterMode, modelAvailable: boolean): RouteVerdict | undefined {
  if (rules.rule === 'no-active-task' || mode === 'rules' || (mode === 'hybrid' && rules.confidence >= RULE_CONFIDENT)) {
    return { decision: rules.decision, via: 'rule', reason: rules.reason, rules, mode };
  }
  if (!modelAvailable) return fallbackFrom(rules, '判定模型不可用', mode);
  return undefined;
}

/** 截出给模型看的任务列表：最新的 level.tasks 个，待答提问所属的任务保证在内（顶掉最旧的那个）。 */
function visibleTasks(input: RouterInput, limit: number): RouterTask[] {
  const newest = input.tasks.slice(-limit);
  const owner = input.prompt !== undefined ? input.tasks.find((task) => task.id === input.prompt!.taskId) : undefined;
  if (owner === undefined || newest.includes(owner) || limit === 0) return newest;
  return [owner, ...newest.slice(1)].sort((a, b) => input.tasks.indexOf(a) - input.tasks.indexOf(b));
}

/** 最近对话：从最新往回取，合计不超过 maxChars 字（单句超长时截断那一句）。 */
function visibleRecent(recent: RouterInput['recent'], maxChars: number): RouterInput['recent'] {
  const picked: RouterInput['recent'] = [];
  let left = maxChars;
  for (const turn of [...recent].reverse()) {
    if (left <= 0) break;
    const text = clip(turn.text, left);
    picked.unshift({ role: turn.role, text });
    left -= Array.from(text).length;
  }
  return picked;
}

function renderRouterMessages(input: RouterInput, level: ClipLevel, systemPrompt: string): LlmMessage[] {
  const lines: string[] = ['正在办的后台任务（旧→新）：'];
  const tasks = visibleTasks(input, level.tasks);
  tasks.forEach((task, index) => {
    const appends = level.appends > 0 ? task.appends.slice(-level.appends) : [];
    const appendText = appends.length > 0 ? `｜最近追加：${appends.map((item) => `「${clip(item, level.append)}」`).join('')}` : '';
    const status = task.status !== undefined && level.status > 0 ? `｜进度：${clip(task.status, level.status)}` : '';
    lines.push(`${index + 1}. id=${task.id}：「${clip(task.request, level.request)}」${appendText}${status}`);
  });
  if (tasks.length === 0) lines.push('（无）');
  if (input.prompt !== undefined) {
    const options = input.prompt.options.slice(0, level.options).map((option) => clip(option, level.option));
    const optionText = options.length > 0 ? `｜选项：${options.join('、')}` : '';
    lines.push(
      '后台在等用户回答的问题：',
      `- id=${input.prompt.id}（任务 ${input.prompt.taskId}）：「${clip(input.prompt.question, level.question)}」${optionText}`,
    );
  }
  const recent = level.recent > 0 ? visibleRecent(input.recent, level.recent) : [];
  if (recent.length > 0) {
    lines.push('最近对话：');
    for (const turn of recent) lines.push(`${turn.role === 'user' ? '用户' : '助手'}：${turn.text}`);
  }
  lines.push(`用户刚说：「${clip(input.message, level.message)}」`, '只输出一行 JSON。');
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * 判定请求：静态规则在 system，动态列表在 user 尾部。输入按档截断——活任务最多 5 个、每个原始需求 ≤80 字、
 * 最近追加 ≤2 条每条 ≤40 字、最近对话合计 ≤300 字、新消息 ≤300 字（待答提问 ≤80 字、选项 ≤6 个每个 ≤20 字）；
 * 估算仍超 4096 预算时逐档收紧（见 CLIP_LEVELS），保证请求放得进 4096 上下文的模型。
 */
export function buildRouterMessages(input: RouterInput, systemPrompt: string = ROUTER_SYSTEM_PROMPT): LlmMessage[] {
  // 配置里的判定提示词（brain-router.systemPrompt）留空 = 用默认
  const system = systemPrompt.trim() !== '' ? systemPrompt : ROUTER_SYSTEM_PROMPT;
  for (const level of CLIP_LEVELS) {
    const messages = renderRouterMessages(input, level, system);
    if (fitsRouterBudget(messages)) return messages;
  }
  return renderRouterMessages(input, CLIP_LEVELS.at(-1)!, system);
}

const routerOutputSchema = z.object({
  route: z.enum(['append', 'new', 'answer', 'cancel', 'query']),
  taskId: z.string().optional(),
  promptId: z.string().optional(),
  reason: z.string().optional(),
});

/** 从模型原文里剥出第一个 JSON 对象（容忍围栏 / 前后缀噪声）；拿不到回 undefined。 */
function extractObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * 解析并校验模型输出：route 合法、id 必须来自给定列表（编出来的 id 一律作废）。
 * 模型点名的 cancel 只停该任务。缺 taskId 时，cancel 优先沿用原话的取消范围，否则与 append/query 一样取最新任务。
 * answer 只认队首提问。不合法回 undefined（调用方回落）。
 */
export function parseRouterOutput(
  text: string,
  input: RouterInput,
  rules = judgeByRules(input),
): Pick<RouteVerdict, 'decision' | 'via' | 'reason'> | undefined {
  const parsed = routerOutputSchema.safeParse(extractObject(text));
  if (!parsed.success) return undefined;
  const { route, taskId, promptId } = parsed.data;
  const reason = clip(parsed.data.reason ?? '', REASON_CHARS) || '模型判定';
  if (route === 'new') return { decision: { route }, via: 'llm', reason };
  if (route === 'answer') {
    const prompt = input.prompt;
    if (prompt === undefined || (promptId !== undefined && promptId !== prompt.id)) return undefined;
    if (!input.tasks.some((task) => task.id === prompt.taskId)) return undefined;
    return { decision: { route, promptId: prompt.id, taskId: prompt.taskId }, via: 'llm', reason };
  }
  if (route === 'cancel' && taskId === undefined && rules.decision.route === 'cancel') {
    return { decision: rules.decision, via: 'llm', reason };
  }
  const target = taskId !== undefined ? input.tasks.find((task) => task.id === taskId) : input.tasks.at(-1);
  if (target === undefined) return undefined;
  return { decision: { route, taskId: target.id }, via: 'llm', reason };
}

/**
 * 完整判定（按模式）：能同步定的先定（见 syncRoute），否则问模型——解析合法就是模型判定，不合法 / 抛错 / 超时回落规则。
 * complete 不可用时传 undefined（直接回落，不发请求）。永不抛错——判定失败只会回落，绝不让一个前台调用悬空。
 */
export async function decideRoute(
  input: RouterInput,
  complete: ((messages: LlmMessage[]) => Promise<string>) | undefined,
  mode: RouterMode,
  systemPrompt: string = ROUTER_SYSTEM_PROMPT,
): Promise<RouteVerdict> {
  const rules = judgeByRules(input);
  const ready = syncFrom(rules, mode, complete !== undefined);
  if (ready !== undefined || complete === undefined) return ready ?? fallbackFrom(rules, '判定模型不可用', mode);
  try {
    const parsed = parseRouterOutput(await complete(buildRouterMessages(input, systemPrompt)), input, rules);
    return parsed !== undefined ? { ...parsed, rules, mode } : fallbackFrom(rules, '判定输出不合法', mode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fallbackFrom(rules, `判定失败（${clip(message, REASON_CHARS)}）`, mode);
  }
}

/** 把握度两位小数（留痕用）。 */
function formatConfidence(value: number): string {
  return value.toFixed(2);
}

/**
 * 留痕文案（control 中间消息 / trace）：一句话说清这次判定，并写明是规则判的还是模型判的——
 * 「（规则判定，把握 0.95）」「（模型判定；规则把握 0.50，交给模型）」「（回落规则，把握 0.50）」。
 */
export function describeVerdict(verdict: RouteVerdict, targetTopic: string | undefined): string {
  const confidence = formatConfidence(verdict.rules.confidence);
  const via =
    verdict.via === 'rule'
      ? `规则判定，把握 ${confidence}`
      : verdict.via === 'llm'
        ? verdict.mode === 'hybrid'
          ? `模型判定；规则把握 ${confidence}，交给模型`
          : '模型判定'
        : `回落规则，把握 ${confidence}`;
  const topic = targetTopic !== undefined ? `『${clip(targetTopic, 24)}』` : '';
  const what: Record<RouteKind, string> = {
    append: `追加到${topic}`,
    new: '新建独立任务（与在办任务并行）',
    answer: `作为对${topic}提问的口头回答`,
    cancel: `取消${topic}`,
    query: `查${topic}的进度`,
  };
  return `路由：${what[verdict.decision.route]}——${verdict.reason}（${via}）`;
}
