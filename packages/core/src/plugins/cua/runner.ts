/**
 * CUA 指令执行（「指令操作」模式）：消费 CuaPlanStream 的工具调用流（act / find / check / say / draw），
 * 把行命令里的 @"目标" / @tN 用本机解析器定位（无障碍树 → 视觉 grounding 模型），再交给原生辅助进程执行；
 * 每一步的开始 / 结束推成 cua.event，屏幕上的光标 / 圈选 / 提示 / 墨迹推成覆盖层事件。
 *
 * 逻辑移植自 freefall（live/agent.py）：模型只描述目标、不写坐标；指针动作的原始坐标必须落在某个
 * 已解析目标附近（RAW_TOLERANCE_PX），否则拒绝；fail-stop（一行失败后面的行不执行，结果交回模型）；
 * 输入后按回车要求先看到新画面（no_fresh_frame）；check 要求动作后的新画面（否则 no_fresh_frame）。
 */
import { randomUUID } from 'node:crypto';
import type { CuaAnswerMessage, CuaCommandResult, CuaCursorMode, CuaEvent, CuaOverlayEvent, CuaOverlayState, CuaRoute } from '@cpmo/protocol';
import type { CuaConversation, CuaTurn } from './conversation';
import { lineVerb, parseLine, POINTER_VERBS, REF_VERBS, type LineCommand } from './commands';
import { DrawBudget, GRID, NORM1000, gridToPx, type DrawArgs, type DrawSpec } from './draw';
import { normalizeAppName, validAppName } from './app-names';
import { shortcutCaps } from './livepilot-overlay';
import { Resolver, pxToGlobal, type Found } from './resolve';
import {
  ACT_LINE_LIMIT,
  CuaPlanStream,
  renderUserContent,
  type CuaPlanMessage,
  type CuaPlannerConfig,
  type CuaPromptLanguage,
  type CuaToolCall,
} from './planner';
import type { CuaActuator, CuaHelperElement, CuaHelperObserveResult, CuaScreenshot } from './types';

export interface CuaRunOptions {
  commandId: string;
  route: CuaRoute;
  command: string;
  /** 已在跑的规划（asr 路线投机命中时复用；缺省现建）。 */
  plan?: CuaPlanStream;
  /** 规划用的屏幕快照（plan 缺省时用；undefined = 现取一次）。 */
  screen?: CuaHelperObserveResult;
  emit: (event: CuaEvent) => void;
  signal?: AbortSignal;
  /** 时延拆分（asr 路线：说完 → 定稿；定稿 ASR 耗时；是否命中投机规划）。 */
  timing?: { endpointMs?: number; asrMs?: number; speculativeHit?: boolean };
  /** 覆盖层事件出口（缺省用 deps.overlay）。 */
  overlay?: (event: CuaOverlayEvent) => void;
  /** 提示词 / 工具定义 / 消息脚手架语言（缺省 zh）。 */
  locale?: CuaPromptLanguage;
}

export interface CuaRunnerDeps {
  actuator: CuaActuator | undefined;
  plannerConfig: (locale?: CuaPromptLanguage) => CuaPlannerConfig;
  installedApps: () => readonly string[];
  /** fresh：动作执行后再规划，不用缓存的快照。 */
  observe: (options?: { fresh?: boolean }) => Promise<CuaHelperObserveResult | undefined>;
  /** 动作后的等待：界面稳定就提前结束，maxMs 是上限（缺省定长等待）。actionEndedAt：最近一个动作结束的 performance.now()。 */
  waitSettled?: (maxMs: number, actionEndedAt?: number) => Promise<void>;
  confirmRisky: () => boolean;
  dryRun: () => boolean;
  maxRounds: () => number;
  maxSteps: () => number;
  /** 跨指令的对话历史（缺省不带历史）。 */
  conversation?: CuaConversation;
  /** 覆盖层事件出口（光标 / 圈选 / 提示 / 墨迹）；缺省不发。 */
  overlay?: (event: CuaOverlayEvent) => void;
  /** 测试注入（缺省全局 fetch）。 */
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

/** 辅助进程错误码（"<code>: <英文说明>"）→ 桌宠气泡上的中文；不认识的原样返回。 */
export function friendlyHelperError(message: string): string {
  const code = message.split(':', 1)[0]?.trim() ?? '';
  const detail = message.slice(code.length + 1).trim();
  switch (code) {
    case 'no_accessibility':
      return '没有「辅助功能」权限：到 系统设置 › 隐私与安全性 › 辅助功能 打开 CPM-o Desktop，然后退出并重新打开应用';
    case 'no_screen':
      return '没有「屏幕录制」权限：到 系统设置 › 隐私与安全性 › 屏幕录制 打开 CPM-o Desktop，然后退出并重新打开应用';
    case 'element_not_found':
      return '界面上没找到要操作的元素（界面可能已变化）';
    case 'app_not_found':
      return `没找到应用：${detail}`;
    case 'file_not_found':
      return `没找到文件或文件夹：${detail}`;
    case 'no_fresh_frame':
      return '输入后还没看到界面更新，没有按回车（先用 check 或看屏幕确认）';
    case 'timeout':
      return '操作超时';
    case 'helper_unavailable':
    case 'helper_not_running':
    case 'helper_exited':
      return '电脑操作辅助进程不可用';
    default:
      return message;
  }
}

/** 行命令 / 工具调用执行中途的「可预期失败」（message 已是中文原因）。 */
class LineError extends Error {
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const RAW_TOLERANCE_PX = 16;
const ELEMENT_TABLE_SIZE = 80;
/** 动作后等新画面的上限（check / 回车守卫）。 */
const FRESH_FRAME_WAIT_MS = 1_200;
const FRESH_FRAME_POLL_MS = 120;
/** 不算「动作数」的动词：等待、看屏幕、提示、指向、记录、完成、绘制。 */
const PASSIVE_VERBS = new Set(['wait', 'say', 'done', 'note', 'point', 'inspect', 'clear']);
const DRAW_BRIEF: Record<string, string> = {
  box: '框选',
  highlight: '高亮',
  circle: '圈出',
  ellipse: '圈出',
  line: '画线',
  arrow: '画箭头',
  stroke: '画线',
  step: '标注步骤',
  label: '加标签',
  card: '加卡片',
  text: '写文字',
  pen: '画墨迹',
  marker: '画墨迹',
  erase: '擦除',
  answer: '答案卡片',
  clear: '清除绘制',
};

/** 模型回的文字像不像在提问（像就当 ask，不像就当汇报结果）。 */
export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  return /[?？]\s*$/.test(t) || /[吗呢][。.!！]?\s*$/.test(t) || /请问|请说明|请告诉|是指|哪一个|哪个/.test(t);
}

/** 截图变化低于这个比例（且元素列表一模一样）算「屏幕没变」。 */
const NO_CHANGE_FRACTION = 0.01;

/** 告诉模型上一轮动作没起作用。 */
export const NO_CHANGE_NOTE = '执行后屏幕没有任何变化：刚才的动作可能没起作用，先 check 或 observe 确认，不要原样重复，换一种做法';
/** NO_CHANGE_NOTE 的英文版。 */
export const NO_CHANGE_NOTE_EN =
  'The screen did not change after the action: it may not have taken effect. Use check or observe to confirm first; do not repeat the same action — try a different approach.';

// ─── MiniCPM-o 5.5 freefall live 会话（o5 路线：MiniCPM-o 5.5 直接调用工具，本插件负责定位与执行） ───

/** MiniCPM-o 5.5 发来的一次工具调用。 */
export interface CuaLiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  rawArgs: string;
  invalid?: boolean;
}

/** 一次工具调用的结果：text 是给 MiniCPM-o 5.5 的 JSON 字符串（tool 回包内容）。 */
export interface CuaLiveCallOutcome {
  ok: boolean;
  text: string;
  label: string;
}

/** 一条 live 会话（一条 MiniCPM-o 5.5 会话一个）：整个会话共用一个 commandId 与持久上下文（refs / stepNo / 屏幕…）。 */
export interface CuaLiveSession {
  readonly busy?: boolean;
  readonly chatMuted?: boolean;
  readonly commandId: string;
  answer?(message: CuaAnswerMessage): void;
  speechStart?(): void;
  speechEnd?(): void;
  firstReminder?(audioMs: number, paused: boolean): void;
  clauseBreak?(): void;
  typedInput?(text: string): void;
  callTool(call: CuaLiveToolCall): Promise<CuaLiveCallOutcome>;
  close(): void;
}

function elementSignature(screen: CuaHelperObserveResult): string {
  return JSON.stringify([
    screen.app?.name,
    screen.window?.title,
    screen.focused?.role,
    screen.focused?.title,
    (screen.elements ?? []).map((item) => [item.role, item.title, item.value, item.frame?.map(Math.round)]),
  ]);
}

/**
 * 动作前后屏幕「基本没变」：两边都有截图，截图是同一帧或变化 < 1%，并且可读元素完全一样。
 * 只看截图会把输入几个字这类小变化当成没变，所以两样都没变才算；没有截图时不下结论。
 */
export function screenUnchanged(before: CuaHelperObserveResult | undefined, after: CuaHelperObserveResult | undefined): boolean {
  const a = before?.screenshot;
  const b = after?.screenshot;
  if (before === undefined || after === undefined || a === undefined || b === undefined) return false;
  const sameShot =
    a === b ||
    a.base64 === b.base64 ||
    (a.seq !== undefined && b.seq === a.seq) ||
    (a.seq !== undefined && b.sinceSeq === a.seq && b.changedFraction !== undefined && b.changedFraction < NO_CHANGE_FRACTION);
  return sameShot && elementSignature(before) === elementSignature(after);
}

/** 工具调用 → 一句可读描述（日志 / 事件）。 */
export function describeStep(call: CuaToolCall): string {
  const text = (key: string, max = 24): string => {
    const value = call.args[key];
    const raw = typeof value === 'string' ? value : '';
    return raw.length > max ? `${raw.slice(0, max)}…` : raw;
  };
  switch (call.name) {
    case 'act': {
      const lines = Array.isArray(call.args.lines) ? call.args.lines : [];
      return lines.length === 1 ? String(lines[0]).slice(0, 60) : `执行 ${lines.length} 条命令`;
    }
    case 'find':
      return `查找「${text('target')}」`;
    case 'check':
      return `核验：${text('question')}`;
    case 'say':
      return `提示：${text('text')}`;
    case 'draw':
      return '屏幕标注';
    default:
      return call.name;
  }
}

/** 解析到的目标 → 简短人话名（AX 的 `button "发送"` 取引号里的；grounder 的本来就是描述文字）。 */
export function foundShortLabel(found: Found): string | undefined {
  const m = /"([^"]+)"/.exec(found.label);
  const text = (m !== null ? m[1]! : found.label).trim();
  return text === '' ? undefined : text;
}

/** 行命令 → 桌宠气泡上的一句话。target：由 @"描述" 解析到的目标名（指针动作才有）。 */
export function describeCommand(cmd: LineCommand, elements?: readonly CuaHelperElement[], target?: string): string {
  const a = cmd.args;
  const short = (value: string | undefined, max = 16): string => {
    const t = (value ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
  };
  const targetName = (): string => {
    if (a.n === undefined) return '';
    const el = elements?.[a.n - 1];
    return el !== undefined ? `「${short(el.title !== '' && el.title !== undefined ? el.title : el.value ?? el.role, 12)}」` : `#${a.n}`;
  };
  const named = target !== undefined && target !== '' ? `「${short(target, 16)}」` : undefined;
  switch (cmd.verb) {
    case 'click':
      if (a.n !== undefined) return `点击 ${targetName()}`;
      if (a.button === 'right') return named !== undefined ? `右键${named}` : `右键 (${a.x}, ${a.y})`;
      if ((a.count ?? 1) > 1) return named !== undefined ? `双击${named}` : `双击 (${a.x}, ${a.y})`;
      return named !== undefined ? `点击${named}` : `点击 (${a.x}, ${a.y})`;
    case 'double':
      return named !== undefined ? `双击${named}` : `双击 (${a.x}, ${a.y})`;
    case 'move':
      return named !== undefined ? `移到${named}` : '移动鼠标';
    case 'drag':
      return named !== undefined ? `拖动${named}` : `拖动 (${a.x1}, ${a.y1}) → (${a.x2}, ${a.y2})`;
    case 'scroll':
      return named !== undefined ? `滚动${named}` : '滚动';
    case 'type':
      return a.n !== undefined ? `在 ${targetName()} 填入「${short(a.text)}」` : `输入「${short(a.text)}」`;
    case 'press':
      if (a.n !== undefined) return `点击 ${targetName()}`;
      return `按 ${(a.keys ?? []).join('+')}`;
    case 'focus':
      return `定位 ${targetName()}`;
    case 'open':
      return `打开「${short(a.text, 24)}」`;
    case 'wait':
      return `等待 ${a.ms ?? 0}ms`;
    case 'inspect':
      return '查看区域';
    case 'say':
      return `提示：${short(a.text, 20)}`;
    case 'done':
      return '完成';
    case 'note':
      return '记录';
    case 'point':
      return a.n !== undefined ? `指向 ${targetName()}` : `指向 (${a.x}, ${a.y})`;
    default:
      if (cmd.draw !== undefined) return DRAW_BRIEF[cmd.draw.verb] ?? `绘制 ${cmd.draw.verb}`;
      return cmd.verb;
  }
}

/** 高风险动作（confirmRisky 开着时要用户确认）：退出类快捷键、名为退出/删除/注销之类的元素。 */
const RISKY_ELEMENT = /^(退出|退出登录|立即退出|删除|彻底删除|永久删除|抹掉|注销|关机|重启|清空|格式化|quit|force quit|delete|erase|log out|sign out|shut down|restart|format)$/i;
const RISKY_COMBOS = new Set(['cmd+q', 'cmd+shift+q', 'cmd+option+escape']);

function isRisky(cmd: LineCommand, elements: readonly CuaHelperElement[]): boolean {
  if (cmd.verb === 'press' && cmd.args.n === undefined) {
    const combo = (cmd.args.keys ?? []).join('+');
    return RISKY_COMBOS.has(combo);
  }
  if ((cmd.verb === 'click' || cmd.verb === 'press') && cmd.args.n !== undefined) {
    const el = elements[cmd.args.n - 1];
    if (el === undefined) return false;
    const name = (el.title || el.value || '').trim();
    return RISKY_ELEMENT.test(name);
  }
  return false;
}

interface StopSignal {
  kind: 'done' | 'ask' | 'error';
  ok: boolean;
  message: string;
}

interface RunContext {
  commandId: string;
  route: CuaRoute;
  command: string;
  emit: (event: CuaEvent) => void;
  overlay: (event: CuaOverlayEvent) => void;
  signal: AbortSignal | undefined;
  refs: Map<string, Found>;
  screen: CuaHelperObserveResult | undefined;
  shot: CuaScreenshot | undefined;
  elements: CuaHelperElement[];
  resolver: Resolver;
  budget: DrawBudget;
  stepNo: number;
  actionCount: number;
  maxSteps: number;
  lastActAt: number | undefined;
  lastActionEndedAt: number | undefined;
  lastCursor: { x: number; y: number } | undefined;
  /** 最近一次 type 之后的待确认输入（回车前要先看到新画面 / 界面里出现输入的文字）。 */
  pendingInput: { text: string; at: number; beforeBase64: string | undefined } | undefined;
  /** 最近一次解析（resolveLine）得到的已定位目标，用于光标 label / 圈选。 */
  lastFound: Found | undefined;
  stop: StopSignal | undefined;
  notes: string[];
  doneLabels: string[];
  firstStepAt: number | undefined;
  /** 各步执行耗时（ms，写日志用）。 */
  stepTimes: string[];
}

function overlayEvent(partial: Record<string, unknown>): CuaOverlayEvent {
  return { type: 'cua.overlay', ts: Date.now(), ...partial } as CuaOverlayEvent;
}

function stopKind(ctx: RunContext): StopSignal['kind'] | undefined {
  return ctx.stop?.kind;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 解析一条 @ 引用：@"描述" / @'描述' / @tN（前缀字符在 group1）。 */
const REF_RE = /(^|[\s(,])@(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(t\d+)\b)/g;

function unescapeQuoted(text: string): string {
  return text.replace(/\\(.)/g, '$1');
}

function isUrlLike(text: string): boolean {
  return /^(https?:\/\/|mailto:|www\.)\S+$/i.test(text.trim());
}

function isPathLike(text: string): boolean {
  return /^(\/|~\/|\.\.?\/)/.test(text.trim());
}

function clampAmount(n: number): number {
  return Math.max(1, Math.min(100, Math.round(Math.abs(n))));
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

/** 把截图坐标系下的绘制参数换算成全局桌面点（覆盖层用）。元素引用在调用方先展开。 */
function drawArgsToGlobal(spec: DrawSpec, shot: CuaScreenshot): DrawArgs {
  const s = shot.scale;
  const ox = shot.originX;
  const oy = shot.originY;
  const a: DrawArgs = { ...spec.args };
  if (spec.element !== undefined) return a;
  if (a.x !== undefined && a.y !== undefined) {
    a.x = round1(ox + a.x * s);
    a.y = round1(oy + a.y * s);
  }
  if (a.x1 !== undefined && a.y1 !== undefined) {
    a.x1 = round1(ox + a.x1 * s);
    a.y1 = round1(oy + a.y1 * s);
  }
  if (a.x2 !== undefined && a.y2 !== undefined) {
    a.x2 = round1(ox + a.x2 * s);
    a.y2 = round1(oy + a.y2 * s);
  }
  if (a.w !== undefined) a.w = round1(a.w * s);
  if (a.h !== undefined) a.h = round1(a.h * s);
  if (a.r !== undefined) a.r = round1(a.r * s);
  if (a.pts !== undefined) a.pts = a.pts.map(([px, py]) => [round1(ox + (px ?? 0) * s), round1(oy + (py ?? 0) * s)]);
  if (a.moves !== undefined) a.moves = a.moves.map(([dx, dy]) => [round1((dx ?? 0) * s), round1((dy ?? 0) * s)]);
  return a;
}

/** 元素引用（`box #N` 等）展开成元素框的几何参数（全局点）。 */
function elementDrawGeometry(verb: string, frame: [number, number, number, number], args: DrawArgs): DrawArgs {
  const [fx, fy, fw, fh] = frame;
  const cx = fx + fw / 2;
  const cy = fy + fh / 2;
  const out: DrawArgs = { ...args };
  delete out.el;
  switch (verb) {
    case 'box':
    case 'highlight':
    case 'ellipse':
      out.x = fx;
      out.y = fy;
      out.w = Math.max(1, fw);
      out.h = Math.max(1, fh);
      break;
    case 'circle':
      out.x = cx;
      out.y = cy;
      out.r = Math.max(8, Math.max(fw, fh) / 2 + 6);
      break;
    case 'arrow':
      out.x1 = fx - 16;
      out.y1 = fy + fh + 16;
      out.x2 = cx;
      out.y2 = cy;
      break;
    case 'step':
    case 'label':
      out.x = fx;
      out.y = Math.max(0, fy - 28);
      break;
    case 'card':
      out.x = fx;
      out.y = fy + fh + 10;
      break;
    case 'answer':
      out.x = fx;
      out.y = fy;
      break;
    default:
      out.x = cx;
      out.y = cy;
  }
  return out;
}

export class CuaRunner {
  constructor(private readonly deps: CuaRunnerDeps) {}

  /** 新建一次规划（asr 路线投机用；o5 路线 run() 内部也走它）。缺省带上当前对话历史。 */
  startPlan(
    command: string,
    screen: CuaHelperObserveResult | undefined,
    options: { turns?: readonly CuaTurn[]; instruction?: string; append?: readonly CuaPlanMessage[]; locale?: CuaPromptLanguage } = {},
  ): CuaPlanStream {
    const turns = options.turns ?? this.deps.conversation?.current() ?? [];
    return new CuaPlanStream(
      this.deps.plannerConfig(options.locale),
      {
        command,
        ...(screen !== undefined ? { screen } : {}),
        installedApps: this.deps.installedApps(),
        ...(turns.length > 0 ? { turns } : {}),
        ...(options.append !== undefined && options.append.length > 0 ? { append: options.append } : {}),
        ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
      },
      this.deps.fetchImpl,
    );
  }

  async run(options: CuaRunOptions): Promise<CuaCommandResult> {
    const { commandId, route, emit, signal } = options;
    const locale = options.locale ?? 'zh';
    const t0 = performance.now();
    const ts = (): number => Date.now();
    const overlay = options.overlay ?? this.deps.overlay ?? ((): void => {});
    emit({ type: 'cua.event', kind: 'command', commandId, route, text: options.command, ts: ts() });

    const plannerCfg = this.deps.plannerConfig(locale);
    const resolver = new Resolver({
      endpoint: plannerCfg.endpoint,
      model: plannerCfg.model,
      apiKey: plannerCfg.apiKey,
      extraBody: plannerCfg.extraBody,
      ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
    });

    let plan = options.plan;
    let screen = options.screen ?? plan?.input.screen;
    if (screen === undefined) screen = await this.deps.observe();
    const screen0 = screen;
    const historyTurns = options.plan !== undefined ? plan?.input.turns ?? [] : this.deps.conversation?.current() ?? [];

    const ctx: RunContext = {
      commandId,
      route,
      command: options.command,
      emit,
      overlay,
      signal,
      refs: new Map(),
      screen,
      shot: screen?.screenshot,
      elements: (screen?.elements ?? []).slice(0, ELEMENT_TABLE_SIZE),
      resolver,
      budget: new DrawBudget({ perTurn: ACT_LINE_LIMIT, maxKept: 8 }),
      stepNo: 0,
      actionCount: 0,
      maxSteps: Math.max(1, this.deps.maxSteps()),
      lastActAt: undefined,
      lastActionEndedAt: undefined,
      lastCursor: undefined,
      pendingInput: undefined,
      lastFound: undefined,
      stop: undefined,
      notes: [],
      doneLabels: [],
      firstStepAt: undefined,
      stepTimes: [],
    };

    overlay(overlayEvent({ kind: 'presence', on: true, state: 'thinking' }));
    overlay(overlayEvent({ kind: 'clear' }));

    const maxRounds = Math.max(1, this.deps.maxRounds());
    const turns: CuaTurn[] = [];
    let ok = true;
    let summary = '';
    let commandMessages: CuaPlanMessage[] = [...(plan?.input.append ?? [])];
    const planTimes: string[] = [];
    const planned: string[] = [];
    const stepTimes: string[] = [];
    let executedAny = false;

    const setScreen = (value: CuaHelperObserveResult | undefined): void => {
      ctx.screen = value;
      ctx.shot = value?.screenshot;
      ctx.elements = (value?.elements ?? []).slice(0, ELEMENT_TABLE_SIZE);
    };

    try {
      for (let round = 1; round <= maxRounds; round += 1) {
        if (plan === undefined) {
          plan = new CuaPlanStream(
            this.deps.plannerConfig(locale),
            {
              command: options.command,
              ...(screen0 !== undefined ? { screen: screen0 } : {}),
              installedApps: this.deps.installedApps(),
              ...(historyTurns.length > 0 ? { turns: historyTurns } : {}),
              ...(commandMessages.length > 0 ? { append: commandMessages } : {}),
            },
            this.deps.fetchImpl,
          );
        }
        const currentPlan = plan;
        const roundStartMessages = commandMessages.length;
        emit({ type: 'cua.event', kind: 'planning', commandId, route, text: options.command, ts: ts() });
        overlay(overlayEvent({ kind: 'presence', on: true, state: 'thinking' }));
        let callsInRound = 0;
        const roundDone: string[] = [];
        let aborted = false;

        try {
          for await (const call of currentPlan) {
            if (signal?.aborted === true) {
              aborted = true;
              currentPlan.abort();
              break;
            }
            callsInRound += 1;
            const outcome = await this.dispatchTool(ctx, call);
            const assistantMsg: CuaPlanMessage = {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.rawArgs !== '' ? call.rawArgs : JSON.stringify(call.args) } }],
            };
            const toolMsg: CuaPlanMessage = { role: 'tool', tool_call_id: call.id, content: JSON.stringify(outcome.result) };
            commandMessages.push(assistantMsg, toolMsg);
            roundDone.push(outcome.label);
            if (outcome.ok) executedAny = true;
            else planned.push(`${call.name}✗ ${JSON.stringify(outcome.result).slice(0, 160)}`);
            if (ctx.stop !== undefined) break;
          }
        } catch (error) {
          ok = false;
          summary = `执行出错：${error instanceof Error ? error.message : String(error)}`;
          ctx.stop = { kind: 'error', ok: false, message: summary };
        }
        await currentPlan.done;
        {
          const t = currentPlan.timing;
          const ms = (value: number | undefined): string => (value === undefined ? '-' : String(Math.round(value)));
          const seen = currentPlan.input.screen;
          const front = seen === undefined ? '无快照' : `前台 ${seen.app?.name ?? '?'}${seen.window?.title ? `「${seen.window.title.slice(0, 30)}」` : ''} 元素${seen.elements?.length ?? 0}${seen.truncated === true ? '+' : ''}`;
          planTimes.push(
            `第${round}轮 ${front} 首调${ms(t.firstToolMs)}/完${ms(t.doneMs)}ms${t.hedge === 'won' ? '（补发胜出）' : t.hedge === 'sent' ? '（补发未用上）' : ''} 缓存${t.cachedTokens ?? '-'}/${t.promptTokens ?? '-'}tok${seen?.screenshot !== undefined ? ' 带图' : ''}`,
          );
        }

        // 本轮的消息记进对话历史（本条指令的各轮拼起来）
        const roundMessages = commandMessages.slice(roundStartMessages);
        const roundResult = roundDone.length > 0 ? `已执行：${roundDone.join('，')}` : '没有执行动作';
        turns.push({
          user: currentPlan.content,
          full: currentPlan.fullContent,
          ...(currentPlan.input.screen !== undefined ? { screen: currentPlan.input.screen } : {}),
          ...(roundMessages.length > 0 ? { messages: roundMessages } : {}),
          ...(currentPlan.text.trim() !== '' ? { text: currentPlan.text.trim() } : {}),
          result: roundResult,
        });

        if (signal?.aborted === true || aborted) {
          ok = false;
          summary = '已取消';
          break;
        }
        if (ctx.stop !== undefined) {
          const stop = ctx.stop;
          ok = stop.ok;
          summary = stop.message;
          if (stop.kind === 'ask') {
            emit({ type: 'cua.event', kind: 'ask', commandId, route, message: stop.message, ts: ts() });
          } else if (stop.kind === 'error') {
            emit({ type: 'cua.event', kind: 'error', commandId, route, message: stop.message, ts: ts() });
          }
          break;
        }
        if (currentPlan.error !== undefined && !currentPlan.aborted) {
          ok = false;
          summary = `规划失败：${currentPlan.error.message}`;
          emit({ type: 'cua.event', kind: 'error', commandId, route, message: summary, ts: ts() });
          break;
        }
        if (callsInRound === 0) {
          const reply = currentPlan.text.trim();
          const hadToolCalls = ctx.stepNo > 0;
          if (reply !== '' && looksLikeQuestion(reply) && !executedAny) {
            const question = reply.slice(0, 120);
            emit({ type: 'cua.event', kind: 'ask', commandId, route, message: question, ts: ts() });
            ok = false;
            summary = `需要补充：${question}`;
          } else if (executedAny || ctx.doneLabels.length > 0 || hadToolCalls) {
            ok = executedAny || (ctx.doneLabels.length > 0 && ctx.stop === undefined);
            summary = reply !== '' ? reply.slice(0, 200) : ok ? '已完成' : '没有做成';
          } else if (reply !== '') {
            const question = reply.slice(0, 120);
            emit({ type: 'cua.event', kind: 'ask', commandId, route, message: question, ts: ts() });
            ok = false;
            summary = `需要补充：${question}`;
          } else {
            ok = false;
            summary = '没有可执行的动作';
            emit({ type: 'cua.event', kind: 'error', commandId, route, message: summary, ts: ts() });
          }
          break;
        }
        if (round === maxRounds) {
          ok = false;
          summary = `做了 ${maxRounds} 轮还没做完，已停下`;
          emit({ type: 'cua.event', kind: 'error', commandId, route, message: summary, ts: ts() });
          break;
        }
        // 下一轮：看新屏幕，把新画面作为一条 user 消息接在后面，模型据此决定下一步
        const before = ctx.screen;
        const fresh = await this.deps.observe({ fresh: true });
        setScreen(fresh);
        if (fresh !== undefined) {
          if (screenUnchanged(before, fresh)) {
            commandMessages.push({ role: 'user', content: locale === 'en' ? NO_CHANGE_NOTE_EN : NO_CHANGE_NOTE });
          } else {
            const instruction =
              locale === 'en'
                ? `(Screen updated; continue with the instruction: ${options.command})`
                : `（屏幕已更新，继续完成指令：${options.command}）`;
            commandMessages.push({
              role: 'user',
              content: renderUserContent({ command: options.command, screen: fresh, turns: [], instruction }, locale),
            });
          }
        }
        plan = undefined;
      }
    } finally {
      this.deps.conversation?.commit(turns);
    }

    if (ok && summary === '') summary = ctx.doneLabels.length > 0 ? `已完成：${ctx.doneLabels.join('，')}` : '已完成';
    if (ctx.stop?.kind === 'done') {
      ok = true;
      summary = ctx.stop.message !== '' ? ctx.stop.message : summary;
    }
    const finalOk = ok && ctx.stop?.kind !== 'ask' && ctx.stop?.kind !== 'error';
    overlay(overlayEvent({ kind: 'presence', on: true, state: finalOk ? 'done' : ctx.stop?.kind === 'ask' ? 'waiting' : 'error', label: summary.slice(0, 60) }));
    if (!finalOk) {
      const last = ctx.lastCursor;
      if (last !== undefined) overlay(overlayEvent({ kind: 'cursor', mode: 'fail', x: last.x, y: last.y }));
    }
    const hideTimer = setTimeout(() => overlay(overlayEvent({ kind: 'presence', on: false })), 1_400);
    hideTimer.unref?.();

    {
      const total = performance.now() - t0;
      const first = ctx.firstStepAt !== undefined ? ctx.firstStepAt - t0 : undefined;
      const fromSpeech =
        first !== undefined && options.timing?.endpointMs !== undefined
          ? `说完→首动作 ${Math.round(options.timing.endpointMs + first)}ms（说完→定稿 ${Math.round(options.timing.endpointMs)}，定稿→首动作 ${Math.round(first)}）`
          : first !== undefined
            ? `收到指令→首动作 ${Math.round(first)}ms`
            : '没有动作';
      const spec = options.timing?.speculativeHit === undefined ? '' : options.timing.speculativeHit ? '，提前规划命中' : '，提前规划未命中';
      this.deps.log?.(
        `[cua] 指令「${options.command}」${finalOk ? '✓' : '✗'} ${summary}\n` +
          `      耗时：${fromSpeech}${spec}；总 ${Math.round(total)}ms；规划 ${planTimes.join('；') || '-'}；执行(ms) ${stepTimes.join('，') || '-'}\n` +
          `      执行：${ctx.doneLabels.join(' → ') || '（无）'}${planned.length > 0 ? `\n      问题：${planned.slice(0, 6).join('；')}` : ''}`,
      );
    }
    const firstStepMs = ctx.firstStepAt !== undefined ? ctx.firstStepAt - t0 : undefined;
    emit({
      type: 'cua.event',
      kind: 'done',
      commandId,
      route,
      ok: finalOk,
      message: summary,
      ms: performance.now() - t0,
      timing: {
        ...(options.timing?.endpointMs !== undefined ? { endpointMs: options.timing.endpointMs } : {}),
        ...(options.timing?.asrMs !== undefined ? { asrMs: options.timing.asrMs } : {}),
        ...(firstStepMs !== undefined ? { planFirstStepMs: firstStepMs } : {}),
        ...(options.timing?.speculativeHit !== undefined ? { speculativeHit: options.timing.speculativeHit } : {}),
      },
      ts: ts(),
    });
    return { commandId, ok: finalOk, summary, steps: ctx.doneLabels.length };
  }

  // ─────────────────────────────── MiniCPM-o 5.5 freefall live 会话 ───────────────────────────────

  /**
   * 开一条 o5 路线 live 会话：MiniCPM-o 5.5 直接调用 act / find / check / say / draw，本会话跨工具调用保留同一份上下文
   * （refs / stepNo / 预算 / 待确认输入 / 屏幕快照），route 固定 o5、commandId 会话级。
   * 每次调用前按需刷新屏幕：上次调用做过真实动作就先等界面稳定再取新画面，随后清掉 lastActAt（避免 check 再等一次）。
   */
  beginLiveSession(options: {
    emit: (event: CuaEvent) => void;
    overlay?: (event: CuaOverlayEvent) => void;
    signal?: AbortSignal;
    locale?: CuaPromptLanguage;
  }): CuaLiveSession {
    const locale = options.locale ?? 'zh';
    const commandId = `cua-live-${randomUUID().slice(0, 8)}`;
    const overlay = options.overlay ?? this.deps.overlay ?? ((): void => {});
    const internal = new AbortController();
    const external = options.signal;
    const onExternalAbort = (): void => internal.abort();
    if (external?.aborted === true) internal.abort();
    else external?.addEventListener('abort', onExternalAbort, { once: true });

    const plannerCfg = this.deps.plannerConfig(locale);
    const resolver = new Resolver({
      endpoint: plannerCfg.endpoint,
      model: plannerCfg.model,
      apiKey: plannerCfg.apiKey,
      extraBody: plannerCfg.extraBody,
      ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
    });
    const ctx: RunContext = {
      commandId,
      route: 'o5',
      command: '',
      emit: options.emit,
      overlay,
      signal: internal.signal,
      refs: new Map(),
      screen: undefined,
      shot: undefined,
      elements: [],
      resolver,
      budget: new DrawBudget({ perTurn: ACT_LINE_LIMIT, maxKept: 8 }),
      stepNo: 0,
      actionCount: 0,
      maxSteps: Math.max(1, this.deps.maxSteps()),
      lastActAt: undefined,
      lastActionEndedAt: undefined,
      lastCursor: undefined,
      pendingInput: undefined,
      lastFound: undefined,
      stop: undefined,
      notes: [],
      doneLabels: [],
      firstStepAt: undefined,
      stepTimes: [],
    };
    const setScreen = (value: CuaHelperObserveResult | undefined): void => {
      ctx.screen = value;
      ctx.shot = value?.screenshot;
      ctx.elements = (value?.elements ?? []).slice(0, ELEMENT_TABLE_SIZE);
    };
    let closed = false;
    /** 最近一次调用的整体成败（从未调用算 ok）。 */
    let lastOk = true;
    let lastLabel = '';
    const cancelledText = JSON.stringify({ ok: false, error: 'cancelled' });
    const cancelledOutcome = (label: string): CuaLiveCallOutcome => ({ ok: false, text: cancelledText, label });
    const setPresence = (state: CuaOverlayState, label?: string): void => {
      overlay(overlayEvent({ kind: 'presence', on: true, state, ...(label !== undefined && label !== '' ? { label } : {}) }));
    };

    setPresence('listening');

    const callTool = async (call: CuaLiveToolCall): Promise<CuaLiveCallOutcome> => {
      if (closed || internal.signal.aborted) return cancelledOutcome(call.name);
      ctx.stop = undefined;
      ctx.actionCount = 0;
      ctx.maxSteps = Math.max(1, this.deps.maxSteps());
      ctx.firstStepAt = undefined;
      ctx.notes = [];
      ctx.doneLabels = [];
      ctx.stepTimes = [];
      ctx.lastFound = undefined;
      setPresence('working');
      try {
        if (ctx.lastActAt !== undefined) {
          // 上次调用做过真实动作：先等界面稳定，再取动作之后的新画面；清掉 lastActAt 让 check 直接用这张
          await this.pause(FRESH_FRAME_WAIT_MS, ctx.lastActionEndedAt);
          const fresh = await this.deps.observe({ fresh: true });
          if (fresh !== undefined) setScreen(fresh);
          ctx.lastActAt = undefined;
        } else if (ctx.screen === undefined) {
          const first = await this.deps.observe();
          if (first !== undefined) setScreen(first);
        }
        if (closed || internal.signal.aborted) {
          lastOk = false;
          setPresence('error');
          return cancelledOutcome(call.name);
        }
        const outcome = await this.dispatchTool(ctx, {
          id: call.id,
          name: call.name,
          args: call.args,
          rawArgs: call.rawArgs,
          ...(call.invalid === true ? { invalid: true } : {}),
          at: performance.now(),
        });
        if (closed || internal.signal.aborted) {
          lastOk = false;
          setPresence('error');
          return { ok: false, text: cancelledText, label: outcome.label };
        }
        lastOk = outcome.ok;
        lastLabel = outcome.label;
        setPresence(outcome.ok ? 'listening' : 'error');
        return { ok: outcome.ok, text: JSON.stringify(outcome.result), label: outcome.label };
      } catch (error) {
        lastOk = false;
        const message = error instanceof Error ? error.message : String(error);
        lastLabel = message;
        setPresence('error');
        return { ok: false, text: JSON.stringify({ ok: false, error: message }), label: call.name };
      }
    };

    const close = (): void => {
      if (closed) return;
      closed = true;
      internal.abort();
      external?.removeEventListener('abort', onExternalAbort);
      const ok = lastOk;
      setPresence(ok ? 'done' : 'error', ok ? '' : lastLabel.slice(0, 60));
      options.emit({
        type: 'cua.event',
        kind: 'done',
        commandId,
        route: 'o5',
        ok,
        message: ok ? (locale === 'en' ? 'Done' : '已完成') : locale === 'en' ? 'Not completed' : '未完成',
        ts: Date.now(),
      });
      const hideTimer = setTimeout(() => overlay(overlayEvent({ kind: 'presence', on: false })), 1_400);
      hideTimer.unref?.();
    };

    return { commandId, callTool, close };
  }

  // ─────────────────────────────── 工具分发 ───────────────────────────────

  private async dispatchTool(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    if (call.invalid === true) {
      return { ok: false, result: { ok: false, error: `${call.name}: 参数不是合法 JSON` }, label: describeStep(call) };
    }
    switch (call.name) {
      case 'act':
        return this.runAct(ctx, call);
      case 'find':
        return this.runFind(ctx, call);
      case 'check':
        return this.runCheck(ctx, call);
      case 'say':
        return this.runSay(ctx, call);
      case 'draw':
        return this.runDraw(ctx, call);
      default:
        return { ok: false, result: { ok: false, error: `unknown tool ${call.name}` }, label: call.name };
    }
  }

  private emitAction(ctx: RunContext, step: number, action: string, label: string, status: 'running' | 'done' | 'failed' | 'skipped', extra: { message?: string; ms?: number; args?: string } = {}): void {
    ctx.emit({
      type: 'cua.event',
      kind: 'action',
      commandId: ctx.commandId,
      route: ctx.route,
      step,
      action,
      label,
      status,
      ...(extra.args !== undefined ? { args: extra.args } : {}),
      ...(extra.message !== undefined ? { message: extra.message } : {}),
      ...(extra.ms !== undefined ? { ms: extra.ms } : {}),
      ts: Date.now(),
    });
  }

  private cursor(ctx: RunContext, mode: CuaCursorMode, x: number, y: number, extra: Record<string, unknown> = {}): void {
    ctx.lastCursor = { x, y };
    ctx.overlay(overlayEvent({ kind: 'cursor', mode, x, y, ...extra }));
  }

  private state(ctx: RunContext, state: CuaOverlayState): void {
    ctx.overlay(overlayEvent({ kind: 'presence', on: true, state }));
  }

  private hint(ctx: RunContext, id: string, x: number, y: number, text: string, tone: 'info' | 'ok' | 'warn' = 'info', ttlMs = 4_000): void {
    ctx.overlay(overlayEvent({ kind: 'hint', id, x, y, text: text.slice(0, 240), tone, ttlMs }));
  }

  // ─────────────────────────────── act ───────────────────────────────

  private async runAct(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    const raw = call.args.lines;
    const lines: string[] =
      typeof raw === 'string'
        ? raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '')
        : Array.isArray(raw)
          ? raw.filter((l): l is string => typeof l === 'string').map((l) => l.trim()).filter((l) => l !== '')
          : [];
    if (lines.length === 0) return { ok: false, result: { ok: false, done: [], error: 'no lines' }, label: 'act' };
    if (lines.length > ACT_LINE_LIMIT) {
      return { ok: false, result: { ok: false, done: [], error: `act 每次最多 ${ACT_LINE_LIMIT} 行，本次一行都没执行` }, label: 'act' };
    }
    const done: string[] = [];
    const cancelled = (label: string) => ({ ok: false, result: { ok: false, done, error: 'cancelled' }, label });
    for (const line of lines) {
      if (ctx.signal?.aborted) return cancelled('act');
      if (ctx.stop !== undefined) break;
      if (ctx.actionCount >= ctx.maxSteps) {
        ctx.stop = { kind: 'error', ok: false, message: `操作超过 ${ctx.maxSteps} 步，已停下` };
        return { ok: false, result: { ok: false, done, error: `超过 ${ctx.maxSteps} 步上限` }, label: 'act' };
      }
      let resolved: { line: string; cmd: LineCommand };
      try {
        resolved = await this.resolveLine(ctx, line);
      } catch (error) {
        if (ctx.signal?.aborted) return cancelled('act');
        if (error instanceof LineError) {
          const extra = error.code === 'no_fresh_frame' ? { input_dispatched: true, submit_dispatched: false, outcome_verified: false } : {};
          return { ok: false, result: { ok: false, done, error: error.message, ...extra }, label: 'act' };
        }
        return { ok: false, result: { ok: false, done, error: error instanceof Error ? error.message : String(error) }, label: 'act' };
      }
      // 视觉定位可能跨过取消或会话关闭，不再发起新步骤。
      if (ctx.signal?.aborted) return cancelled('act');
      const { cmd } = resolved;
      const step = ctx.stepNo + 1;
      ctx.stepNo = step;
      const targetName = ctx.lastFound !== undefined ? foundShortLabel(ctx.lastFound) : undefined;
      const label = describeCommand(cmd, ctx.elements, targetName);
      const action = cmd.draw !== undefined ? 'draw' : cmd.verb;
      if (this.deps.confirmRisky() && isRisky(cmd, ctx.elements)) {
        this.emitAction(ctx, step, action, label, 'skipped', { message: '需要确认' });
        ctx.stop = { kind: 'ask', ok: false, message: `「${label}」需要你确认后再做` };
        return { ok: false, result: { ok: false, done, error: `「${label}」不可逆，等用户确认` }, label };
      }
      if (ctx.firstStepAt === undefined) ctx.firstStepAt = performance.now();
      this.emitAction(ctx, step, action, label, 'running', { args: line.slice(0, 120) });
      const startedAt = performance.now();
      try {
        await this.executeLine(ctx, cmd, line, step);
        if (!PASSIVE_VERBS.has(cmd.verb) && cmd.draw === undefined) {
          ctx.actionCount += 1;
          ctx.lastActAt = performance.now();
          ctx.lastActionEndedAt = ctx.lastActAt;
        }
        done.push(label);
        ctx.doneLabels.push(label);
        ctx.emit({ type: 'cua.event', kind: 'action', commandId: ctx.commandId, route: ctx.route, step, action, label, status: 'done', ms: performance.now() - startedAt, ts: Date.now() });
        ctx.stepTimes.push(`${action} ${Math.round(performance.now() - startedAt)}`);
        if (stopKind(ctx) === 'done') break;
      } catch (error) {
        if (ctx.signal?.aborted && error === ctx.signal.reason) {
          this.emitAction(ctx, step, action, label, 'skipped');
          return cancelled(label);
        }
        const reason = error instanceof LineError ? error.message : friendlyHelperError(error instanceof Error ? error.message : String(error));
        const extra = error instanceof LineError ? error.extra : {};
        ctx.emit({ type: 'cua.event', kind: 'action', commandId: ctx.commandId, route: ctx.route, step, action, label, status: 'failed', message: reason, ms: performance.now() - startedAt, ts: Date.now() });
        this.state(ctx, 'error');
        if (ctx.lastCursor !== undefined) this.cursor(ctx, 'fail', ctx.lastCursor.x, ctx.lastCursor.y);
        return { ok: false, result: { ok: false, done, error: reason, ...extra }, label };
      }
    }
    return { ok: true, result: { ok: true, done, ...(ctx.stop?.kind === 'done' ? { summary: ctx.stop.message } : {}) }, label: 'act' };
  }

  /**
   * 把一行里的 @"描述" / @tN 换成坐标（截图像素），返回解析好的命令。
   * 解析不到目标 / 写了原始坐标 / 不是命令 → 抛 LineError（消息即为给模型看的原因）。
   */
  private async resolveLine(ctx: RunContext, rawLine: string): Promise<{ line: string; cmd: LineCommand }> {
    const parsed = lineVerb(rawLine);
    if (parsed === null) throw new LineError('unknown_command', `not a command: ${JSON.stringify(rawLine)}`);
    let resolved = parsed.cleaned;
    ctx.lastFound = undefined;
    if (REF_VERBS.has(parsed.verb)) {
      const matches = [...resolved.matchAll(REF_RE)];
      if (matches.length > 0) {
        let out = '';
        let pos = 0;
        let used = 0;
        for (const m of matches) {
          if (parsed.verb === 'point' && used > 0) continue;
          const prefix = m[1] ?? '';
          const descRaw = m[2] ?? m[3];
          const refKey = m[4];
          let found: Found | null;
          if (descRaw !== undefined) {
            const desc = unescapeQuoted(descRaw);
            const stored = ctx.refs.get(desc);
            if (stored !== undefined) {
              found = stored;
            } else {
              found = await ctx.resolver.find(desc, ctx.screen);
              if (found === null) throw new LineError('not_found', `could not find ${JSON.stringify(desc)} on screen`);
              this.addRef(ctx, found);
            }
          } else if (refKey !== undefined) {
            found = ctx.refs.get(refKey) ?? null;
            if (found === null) throw new LineError('unknown_ref', `unknown ref ${refKey}`);
          } else {
            found = null;
          }
          if (found === null) throw new LineError('not_found', `could not find target in ${JSON.stringify(rawLine)}`);
          ctx.lastFound = found;
          this.showFound(ctx, found);
          out += resolved.slice(pos, m.index ?? 0) + prefix + `${Math.round(found.x)} ${Math.round(found.y)}`;
          pos = (m.index ?? 0) + m[0].length;
          used += 1;
        }
        out += resolved.slice(pos);
        resolved = out;
      }
    }
    const shot = ctx.shot;
    const result = parseLine(resolved, shot?.width, shot?.height);
    if (!result.ok) {
      if (result.notCommand === true) throw new LineError('unknown_command', `not a command: ${JSON.stringify(rawLine)}`);
      throw new LineError('bad_line', `bad line ${JSON.stringify(rawLine)}: ${result.reason}`);
    }
    const cmd = result.command;
    if (POINTER_VERBS.has(cmd.verb) && cmd.args.n === undefined) {
      const pts: Array<[number, number]> =
        cmd.verb === 'drag'
          ? [
              [cmd.args.x1 ?? -1, cmd.args.y1 ?? -1],
              [cmd.args.x2 ?? -1, cmd.args.y2 ?? -1],
            ]
          : [[cmd.args.x ?? -1, cmd.args.y ?? -1]];
      for (const [x, y] of pts) {
        const near = [...ctx.refs.values()].some((f) => Math.abs(f.x - x) <= RAW_TOLERANCE_PX && Math.abs(f.y - y) <= RAW_TOLERANCE_PX);
        if (!near) throw new LineError('raw_coords', `${JSON.stringify(rawLine)}: 用 @"描述" 或 find 引用（@tN），不要写原始坐标`);
      }
    }
    return { line: resolved, cmd };
  }

  /** 截图坐标 → 全局点；如果正好是最近解析到的目标（px 取整后相同），直接用目标的精确全局点。 */
  private pointToGlobal(ctx: RunContext, shot: CuaScreenshot, x: number, y: number): [number, number] {
    const found = ctx.lastFound;
    if (found !== undefined && Math.round(found.x) === x && Math.round(found.y) === y) return [found.gx, found.gy];
    return pxToGlobal(shot, x, y);
  }

  private addRef(ctx: RunContext, found: Found): string {
    const key = `t${ctx.refs.size + 1}`;
    ctx.refs.set(key, found);
    return key;
  }

  /** 目标定位后：覆盖层圈选（有框就圈框，没有就圈点）。 */
  private showFound(ctx: RunContext, found: Found): void {
    const key = this.addRefKey(ctx, found);
    const frame = found.frame;
    if (frame !== undefined) {
      const small = frame[2] <= 40 && frame[3] <= 40;
      ctx.overlay(
        overlayEvent({
          kind: 'ring',
          id: key,
          x: frame[0],
          y: frame[1],
          w: frame[2],
          h: frame[3],
          ...(found.label !== '' ? { label: found.label.slice(0, 60) } : {}),
          tone: small ? 'point' : 'target',
          ttlMs: 2_600,
        }),
      );
    }
  }

  private addRefKey(ctx: RunContext, found: Found): string {
    for (const [key, value] of ctx.refs) if (value === found) return key;
    return this.addRef(ctx, found);
  }

  // ─────────────────────────────── 行执行 ───────────────────────────────

  private async executeLine(ctx: RunContext, cmd: LineCommand, rawLine: string, step: number): Promise<void> {
    if (cmd.draw !== undefined) {
      this.drawSpec(ctx, cmd.draw, cmd.raw);
      return;
    }
    const a = cmd.args;
    const shot = ctx.shot;
    switch (cmd.verb) {
      case 'say': {
        const text = (a.text ?? '').slice(0, 300);
        if (text === '') return;
        ctx.emit({ type: 'cua.event', kind: 'say', commandId: ctx.commandId, route: ctx.route, text, ts: Date.now() });
        const at = ctx.lastCursor ?? { x: shot !== undefined ? shot.originX + shot.width * shot.scale * 0.5 : 400, y: shot !== undefined ? shot.originY + shot.height * shot.scale * 0.5 : 300 };
        this.hint(ctx, 'say', at.x, at.y, text, 'info', 4_500);
        return;
      }
      case 'done':
        ctx.stop = { kind: 'done', ok: true, message: (a.text ?? '').trim() || '已完成' };
        return;
      case 'note':
        if (a.text !== undefined && a.text.trim() !== '') ctx.notes.push(a.text.trim());
        return;
      case 'point':
        this.showPoint(ctx, cmd);
        return;
      case 'wait': {
        const ms = Math.max(0, Math.min(10_000, a.ms ?? 0));
        if (ctx.lastCursor !== undefined) this.cursor(ctx, 'wait', ctx.lastCursor.x, ctx.lastCursor.y);
        this.state(ctx, 'waiting');
        if (!(this.deps.dryRun() && ms > 0)) await this.pause(ms, ctx.lastActionEndedAt);
        this.state(ctx, 'working');
        return;
      }
      case 'inspect': {
        const fresh = await this.deps.observe({ fresh: true });
        if (fresh !== undefined) {
          ctx.screen = fresh;
          ctx.shot = fresh.screenshot;
          ctx.elements = (fresh.elements ?? []).slice(0, ELEMENT_TABLE_SIZE);
        }
        return;
      }
      case 'focus': {
        const el = this.elementAt(ctx, a.n);
        this.state(ctx, 'working');
        await this.helper(ctx, 'ui.focus', { id: el.id });
        return;
      }
      default:
        break;
    }

    // 元素行（press #N / click #N / type #N "..."）：按元素 id 操作
    if (a.n !== undefined) {
      const el = this.elementAt(ctx, a.n);
      const frame = el.frame;
      const gx = frame !== undefined ? frame[0] + frame[2] / 2 : shot !== undefined ? shot.originX + shot.width * shot.scale * 0.5 : 0;
      const gy = frame !== undefined ? frame[1] + frame[3] / 2 : shot !== undefined ? shot.originY + shot.height * shot.scale * 0.5 : 0;
      if (cmd.verb === 'click' || cmd.verb === 'press') {
        const riskyLabel = (el.title !== undefined && el.title !== '' ? el.title : el.value) ?? el.role;
        this.cursor(ctx, 'click', gx, gy, { label: riskyLabel.slice(0, 40) });
        this.state(ctx, 'working');
        await this.helper(ctx, 'ui.press', { id: el.id });
        ctx.pendingInput = undefined;
        return;
      }
      if (cmd.verb === 'type') {
        const text = a.text ?? '';
        this.cursor(ctx, 'type', gx, gy);
        this.state(ctx, 'working');
        await this.helper(ctx, 'ui.set_value', { id: el.id, text });
        return;
      }
      throw new LineError('bad_line', `${cmd.verb} 不支持元素 #${a.n}`);
    }

    if (shot === undefined) throw new LineError('no_screen', '没有「屏幕录制」权限：看不到屏幕，无法定位或执行鼠标动作');

    switch (cmd.verb) {
      case 'move': {
        const [gx, gy] = this.pointToGlobal(ctx, shot, a.x ?? 0, a.y ?? 0);
        this.state(ctx, 'working');
        this.cursor(ctx, 'move', gx, gy, ctx.lastFound !== undefined ? { label: ctx.lastFound.label.slice(0, 40) } : {});
        await this.helper(ctx, 'mouse.move', { x: round1(gx), y: round1(gy) });
        return;
      }
      case 'click':
      case 'double': {
        const [gx, gy] = this.pointToGlobal(ctx, shot, a.x ?? 0, a.y ?? 0);
        const isDouble = cmd.verb === 'double' || (a.count ?? 1) >= 2;
        const isRight = cmd.verb === 'click' && a.button === 'right';
        const mode = isRight ? 'right' : isDouble ? 'double' : 'click';
        const extra = ctx.lastFound !== undefined ? { label: ctx.lastFound.label.slice(0, 40) } : {};
        this.state(ctx, 'working');
        this.cursor(ctx, mode, gx, gy, extra);
        if (isRight) {
          await this.helper(ctx, 'mouse.right_click', { x: round1(gx), y: round1(gy) });
        } else if (isDouble) {
          await this.helper(ctx, 'mouse.double_click', { x: round1(gx), y: round1(gy) });
        } else {
          await this.helper(ctx, 'mouse.click', { x: round1(gx), y: round1(gy), button: a.button ?? 'left', count: a.count ?? 1 });
        }
        ctx.pendingInput = undefined;
        return;
      }
      case 'drag': {
        const [g1x, g1y] = this.pointToGlobal(ctx, shot, a.x1 ?? 0, a.y1 ?? 0);
        const [g2x, g2y] = this.pointToGlobal(ctx, shot, a.x2 ?? 0, a.y2 ?? 0);
        this.state(ctx, 'working');
        this.cursor(ctx, 'drag', g1x, g1y, { x2: g2x, y2: g2y });
        await this.helper(ctx, 'mouse.drag', { x: round1(g1x), y: round1(g1y), x2: round1(g2x), y2: round1(g2y) });
        ctx.pendingInput = undefined;
        return;
      }
      case 'scroll': {
        const [gx, gy] = this.pointToGlobal(ctx, shot, a.x ?? 0, a.y ?? 0);
        const dx = a.dx ?? 0;
        const dy = a.dy ?? 0;
        let direction: 'up' | 'down' | 'left' | 'right';
        let amount: number;
        if (Math.abs(dy) >= Math.abs(dx)) {
          direction = dy >= 0 ? 'down' : 'up';
          amount = clampAmount(dy);
        } else {
          direction = dx >= 0 ? 'right' : 'left';
          amount = clampAmount(dx);
        }
        this.state(ctx, 'working');
        this.cursor(ctx, 'scroll', gx, gy, { dx, dy });
        await this.helper(ctx, 'mouse.scroll', { x: round1(gx), y: round1(gy), direction, amount });
        return;
      }
      case 'type': {
        const text = a.text ?? '';
        if (text === '') throw new LineError('bad_line', 'type 需要非空文字');
        if (ctx.lastCursor !== undefined) this.cursor(ctx, 'type', ctx.lastCursor.x, ctx.lastCursor.y);
        this.state(ctx, 'working');
        await this.helper(ctx, 'key.type', { text });
        ctx.pendingInput = { text, at: performance.now(), beforeBase64: ctx.shot?.base64 };
        return;
      }
      case 'press': {
        const keys = (a.keys ?? []).join('+');
        if (keys === '') throw new LineError('bad_line', 'press 需要按键名');
        const isReturn = keys === 'return' || keys === 'enter';
        if (isReturn && ctx.pendingInput !== undefined) {
          const verified = await this.verifyPendingInput(ctx);
          if (!verified) {
            throw new LineError('no_fresh_frame', '输入后还没看到界面更新，没有按回车（先用 check 或看屏幕确认输入是否生效）', {
              input_dispatched: true,
              submit_dispatched: false,
              outcome_verified: false,
            });
          }
          ctx.pendingInput = undefined;
        }
        this.state(ctx, 'working');
        if (ctx.lastCursor !== undefined) this.cursor(ctx, 'type', ctx.lastCursor.x, ctx.lastCursor.y);
        await this.helper(ctx, 'key.press', { keys });
        return;
      }
      case 'open': {
        const raw = (a.text ?? '').trim();
        if (raw === '') throw new LineError('bad_line', 'open 需要应用名或链接');
        this.state(ctx, 'working');
        if (isUrlLike(raw)) {
          await this.helper(ctx, 'url.open', { url: raw });
          return;
        }
        if (isPathLike(raw)) {
          await this.helper(ctx, 'file.open', { name: raw });
          return;
        }
        if (!validAppName(raw)) throw new LineError('bad_line', `应用名不合法：${JSON.stringify(raw)}`);
        const name = normalizeAppName(raw);
        if (!validAppName(name)) throw new LineError('bad_line', `应用名不合法：${JSON.stringify(raw)}`);
        await this.helper(ctx, 'app.open', { name });
        ctx.pendingInput = undefined;
        return;
      }
      default:
        throw new LineError('bad_line', `不支持的指令：${rawLine}`);
    }
  }

  private elementAt(ctx: RunContext, n: number | undefined): CuaHelperElement {
    if (n === undefined) throw new LineError('bad_line', '缺少元素编号');
    const el = ctx.elements[n - 1];
    if (el === undefined) throw new LineError('element_missing', `元素表里没有 #${n}`);
    return el;
  }

  private showPoint(ctx: RunContext, cmd: LineCommand): void {
    const a = cmd.args;
    this.state(ctx, 'working');
    if (a.n !== undefined) {
      const el = this.elementAt(ctx, a.n);
      const frame = el.frame;
      const label = a.label ?? (el.title !== undefined && el.title !== '' ? el.title : el.value ?? el.role);
      const gx = frame !== undefined ? frame[0] + frame[2] / 2 : ctx.lastCursor?.x ?? 0;
      const gy = frame !== undefined ? frame[1] + frame[3] / 2 : ctx.lastCursor?.y ?? 0;
      this.cursor(ctx, 'move', gx, gy, { label: label.slice(0, 60) });
      ctx.overlay(
        overlayEvent({
          kind: 'ring',
          id: `point-${a.n}`,
          x: frame !== undefined ? frame[0] : gx - 16,
          y: frame !== undefined ? frame[1] : gy - 16,
          w: frame !== undefined ? frame[2] : 32,
          h: frame !== undefined ? frame[3] : 32,
          ...(label !== '' ? { label: label.slice(0, 60) } : {}),
          tone: 'point',
          ttlMs: 3_500,
        }),
      );
      return;
    }
    const shot = ctx.shot;
    if (shot === undefined) throw new LineError('no_screen', '没有「屏幕录制」权限：看不到屏幕');
    const [gx, gy] = this.pointToGlobal(ctx, shot, a.x ?? 0, a.y ?? 0);
    this.cursor(ctx, 'move', gx, gy, a.label !== undefined ? { label: a.label } : {});
    ctx.overlay(
      overlayEvent({
        kind: 'ring',
        id: 'point',
        x: gx - 16,
        y: gy - 16,
        w: 32,
        h: 32,
        ...(a.label !== undefined && a.label !== '' ? { label: a.label } : {}),
        tone: 'point',
        ttlMs: 3_500,
      }),
    );
  }

  /** 输入后确认：看新画面，或元素表里出现了刚输入的文字。 */
  private async verifyPendingInput(ctx: RunContext): Promise<boolean> {
    const pending = ctx.pendingInput;
    if (pending === undefined) return true;
    const snippet = pending.text.slice(0, 12).trim();
    const deadline = performance.now() + 800;
    while (true) {
      ctx.signal?.throwIfAborted();
      const fresh = await this.deps.observe({ fresh: true });
      if (fresh !== undefined) {
        ctx.screen = fresh;
        ctx.shot = fresh.screenshot;
        ctx.elements = (fresh.elements ?? []).slice(0, ELEMENT_TABLE_SIZE);
        const shot = fresh.screenshot;
        if (shot !== undefined && pending.beforeBase64 !== undefined && shot.base64 !== pending.beforeBase64) return true;
        if (snippet !== '' && (fresh.elements ?? []).some((el) => (el.value ?? '').includes(snippet))) return true;
      }
      if (performance.now() >= deadline) return false;
      await sleep(FRESH_FRAME_POLL_MS);
    }
  }

  // ─────────────────────────────── find / check / say / draw ───────────────────────────────

  private async runFind(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    const target = typeof call.args.target === 'string' ? call.args.target.trim() : '';
    const anchor = typeof call.args.anchor === 'string' ? call.args.anchor.trim() : '';
    const label = describeStep(call);
    const step = (ctx.stepNo += 1);
    if (target === '') return { ok: false, result: { ok: false, error: 'find 需要 target' }, label };
    this.emitAction(ctx, step, 'find', label, 'running');
    const startedAt = performance.now();
    const query = anchor !== '' ? `${target}（在「${anchor}」那一行）` : target;
    const found = await ctx.resolver.find(query, ctx.screen);
    if (found === null) {
      this.emitAction(ctx, step, 'find', label, 'done', { ms: performance.now() - startedAt });
      return { ok: true, result: { ok: true, found: false, target }, label };
    }
    const key = this.addRef(ctx, found);
    this.showFound(ctx, found);
    const gx = found.gx;
    const gy = found.gy;
    this.cursor(ctx, 'move', gx, gy, { label: found.label.slice(0, 40) });
    this.emitAction(ctx, step, 'find', label, 'done', { ms: performance.now() - startedAt });
    return { ok: true, result: { ok: true, found: true, ref: key, label: found.label, via: found.via }, label };
  }

  private async runCheck(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    const question = typeof call.args.question === 'string' ? call.args.question.trim() : '';
    const label = describeStep(call);
    const step = (ctx.stepNo += 1);
    if (question === '') return { ok: false, result: { ok: false, error: 'check 需要 question' }, label };
    this.emitAction(ctx, step, 'check', label, 'running');
    const startedAt = performance.now();
    this.state(ctx, 'thinking');
    // 刚做过动作：要求看动作之后的新画面（否则 no_fresh_frame，别拿旧画面下结论）
    if (ctx.lastActAt !== undefined) {
      const fresh = await this.waitFreshScreen(ctx, ctx.lastActAt);
      if (!fresh) {
        this.emitAction(ctx, step, 'check', label, 'failed', { message: 'no_fresh_frame', ms: performance.now() - startedAt });
        return { ok: false, result: { ok: false, error: 'no_fresh_frame' }, label };
      }
    }
    const answer = await ctx.resolver.check(question, ctx.screen);
    this.state(ctx, 'working');
    if (answer === 'unknown') {
      this.emitAction(ctx, step, 'check', label, 'failed', { message: 'unverified', ms: performance.now() - startedAt });
      return { ok: false, result: { ok: false, error: 'unverified' }, label };
    }
    this.emitAction(ctx, step, 'check', label, 'done', { ms: performance.now() - startedAt });
    return { ok: true, result: { ok: true, answer, question }, label };
  }

  /** 等一张「动作之后」的新画面：截图变了就算（最多等 1.2s）。 */
  private async waitFreshScreen(ctx: RunContext, _afterAt: number): Promise<boolean> {
    const before = ctx.shot?.base64;
    const beforeSeq = ctx.shot?.seq;
    const deadline = performance.now() + FRESH_FRAME_WAIT_MS;
    while (performance.now() < deadline) {
      await sleep(FRESH_FRAME_POLL_MS);
      const fresh = await this.deps.observe({ fresh: true });
      const shot = fresh?.screenshot;
      if (fresh !== undefined && shot !== undefined) {
        const changed = shot.base64 !== before || (shot.seq !== undefined && beforeSeq !== undefined && shot.seq !== beforeSeq);
        if (changed) {
          ctx.screen = fresh;
          ctx.shot = shot;
          ctx.elements = (fresh.elements ?? []).slice(0, ELEMENT_TABLE_SIZE);
          return true;
        }
      }
    }
    return false;
  }

  private async runSay(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    const text = typeof call.args.text === 'string' ? call.args.text.trim().slice(0, 300) : '';
    const label = describeStep(call);
    if (text === '') return { ok: false, result: { ok: false, error: 'say 需要 text' }, label };
    const step = (ctx.stepNo += 1);
    this.emitAction(ctx, step, 'say', label, 'running');
    ctx.emit({ type: 'cua.event', kind: 'say', commandId: ctx.commandId, route: ctx.route, text, ts: Date.now() });
    const shot = ctx.shot;
    const at = ctx.lastCursor ?? {
      x: shot !== undefined ? shot.originX + shot.width * shot.scale * 0.5 : 400,
      y: shot !== undefined ? shot.originY + shot.height * shot.scale * 0.5 : 300,
    };
    this.hint(ctx, 'say', at.x, at.y, text, 'info', 5_000);
    this.emitAction(ctx, step, 'say', label, 'done');
    return { ok: true, result: { ok: true, text }, label };
  }

  private async runDraw(ctx: RunContext, call: CuaToolCall): Promise<{ ok: boolean; result: Record<string, unknown>; label: string }> {
    const raw = call.args.lines;
    const lines: string[] =
      typeof raw === 'string'
        ? raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '')
        : Array.isArray(raw)
          ? raw.filter((l): l is string => typeof l === 'string').map((l) => l.trim()).filter((l) => l !== '')
          : [];
    const label = describeStep(call);
    if (lines.length === 0) return { ok: false, result: { ok: false, error: 'no lines' }, label };
    if (lines.length > ACT_LINE_LIMIT) return { ok: false, result: { ok: false, error: `draw 每次最多 ${ACT_LINE_LIMIT} 行` }, label };
    const step = (ctx.stepNo += 1);
    this.emitAction(ctx, step, 'draw', label, 'running');
    const startedAt = performance.now();
    const done: string[] = [];
    try {
      for (const line of lines) {
        let resolvedLine = line;
        const parsedVerb = lineVerb(line);
        if (parsedVerb === null) throw new LineError('bad_line', `${JSON.stringify(line)}: 不是绘制指令`);
        if (REF_RE.test(resolvedLine)) {
          REF_RE.lastIndex = 0;
          // 绘制里的 @"目标" 一律换成目标中心（元素框由解析结果提供）
          let out = '';
          let pos = 0;
          const matches = [...resolvedLine.matchAll(REF_RE)];
          for (const m of matches) {
            const prefix = m[1] ?? '';
            const descRaw = m[2] ?? m[3];
            const refKey = m[4];
            let found: Found | null;
            if (descRaw !== undefined) {
              const desc = unescapeQuoted(descRaw);
              found = ctx.refs.get(desc) ?? null;
              if (found === null) {
                found = await ctx.resolver.find(desc, ctx.screen);
                if (found === null) throw new LineError('not_found', `could not find ${JSON.stringify(desc)} on screen`);
                this.addRef(ctx, found);
              }
            } else if (refKey !== undefined) {
              found = ctx.refs.get(refKey) ?? null;
              if (found === null) throw new LineError('unknown_ref', `unknown ref ${refKey}`);
            } else {
              found = null;
            }
            if (found === null) throw new LineError('not_found', `could not find target in ${JSON.stringify(line)}`);
            ctx.lastFound = found;
            this.showFound(ctx, found);
            out += resolvedLine.slice(pos, m.index ?? 0) + prefix + `${Math.round(found.x)} ${Math.round(found.y)}`;
            pos = (m.index ?? 0) + m[0].length;
          }
          out += resolvedLine.slice(pos);
          resolvedLine = out;
        }
        REF_RE.lastIndex = 0;
        const shot = ctx.shot;
        const parsed = parseLine(resolvedLine, shot?.width, shot?.height);
        if (!parsed.ok || parsed.command.draw === undefined) {
          const reason = !parsed.ok ? parsed.reason : '不是绘制指令';
          throw new LineError('bad_line', `${JSON.stringify(line)}: ${reason}`);
        }
        this.drawSpec(ctx, parsed.command.draw, parsed.command.raw);
        done.push(parsed.command.raw);
      }
    } catch (error) {
      const reason = error instanceof LineError ? error.message : error instanceof Error ? error.message : String(error);
      this.emitAction(ctx, step, 'draw', label, 'failed', { message: reason, ms: performance.now() - startedAt });
      return { ok: false, result: { ok: false, done, error: reason }, label };
    }
    this.emitAction(ctx, step, 'draw', label, 'done', { ms: performance.now() - startedAt });
    return { ok: true, result: { ok: true, done }, label };
  }

  /** 执行一条绘制：预算检查 → 换算全局点 → 发覆盖层 ink 事件。 */
  private drawSpec(ctx: RunContext, spec: DrawSpec, raw: string): void {
    if (spec.verb === 'clear') {
      ctx.budget.cleared();
      ctx.overlay(overlayEvent({ kind: 'clear' }));
      return;
    }
    if (spec.verb === 'erase') {
      const rejected = ctx.budget.check(spec, performance.now());
      if (rejected !== null) throw new LineError('draw_budget', rejected);
      const args = ctx.shot !== undefined ? drawArgsToGlobal(spec, ctx.shot) : spec.args;
      ctx.overlay(overlayEvent({ kind: 'erase', ...(spec.args.id !== undefined ? { id: spec.args.id } : {}), ...(args.x !== undefined ? { args: { x: args.x, y: args.y, w: args.w, h: args.h } } : {}) }));
      return;
    }
    const rejected = ctx.budget.check(spec, performance.now());
    if (rejected !== null) throw new LineError('draw_budget', rejected);
    let args: DrawArgs;
    if (spec.element !== undefined) {
      const el = this.elementAt(ctx, spec.element);
      if (el.frame === undefined) throw new LineError('bad_line', `元素 #${spec.element} 没有位置`);
      args = elementDrawGeometry(spec.verb, el.frame, spec.args);
    } else {
      const shot = ctx.shot;
      if (shot === undefined) throw new LineError('no_screen', '没有「屏幕录制」权限：看不到屏幕，无法绘制');
      args = drawArgsToGlobal(spec, shot);
    }
    const id = spec.args.id ?? `ink-${Math.random().toString(36).slice(2, 8)}`;
    ctx.overlay(overlayEvent({ kind: 'ink', id, verb: spec.verb, args: args as Record<string, unknown>, raw }));
  }

  // ─────────────────────────────── 辅助进程 ───────────────────────────────

  private async helper(ctx: RunContext, op: string, args: Record<string, unknown>, timeoutMs = 5_000): Promise<unknown> {
    const actuator = this.deps.actuator;
    if (actuator === undefined) throw new Error('helper_unavailable: 电脑操作辅助进程不可用');
    // 步骤开始后仍可能等待输入核验，派发前再检查一次。已经发出的动作无法撤回。
    ctx.signal?.throwIfAborted();
    const f = ctx.screen?.window?.frame;
    if (f && /^(?:mouse|ui|key)\./.test(op)) {
      ctx.overlay(overlayEvent({ kind: 'ring', tone: 'window', id: 'cua-window', x: f[0], y: f[1], w: f[2], h: f[3], ttlMs: 3000 }));
    }
    if (op === 'key.press' || op === 'key.type' || op === 'ui.set_value') {
      const shot = ctx.shot;
      const x = f ? f[0] + f[2] / 2 : shot ? shot.originX + shot.width * shot.scale / 2 : ctx.lastCursor?.x ?? 150;
      const y = f ? f[1] + f[3] - 42 : shot ? shot.originY + shot.height * shot.scale - 90 : ctx.lastCursor?.y ?? 110;
      ctx.overlay(overlayEvent({ kind: 'keycap', x, y, keys: shortcutCaps(op === 'key.press' ? args.keys : undefined) }));
    }
    const response = await actuator.request(op, args, { timeoutMs, ...(this.deps.dryRun() ? { dry: true } : {}) });
    return response.result;
  }

  /** 定长等待，或（有 waitSettled 时）界面稳定就提前结束。 */
  private async pause(ms: number, lastActionEndedAt?: number): Promise<void> {
    if (this.deps.waitSettled !== undefined) return this.deps.waitSettled(ms, lastActionEndedAt);
    await sleep(ms);
  }
}
