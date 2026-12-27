/**
 * cua 插件纯逻辑单测（指令操作模式）：行命令语法、绘制语法与预算、应用名、AX 匹配 / grounding 回复解析、
 * 多工具规划流（假 SSE）、执行器（假辅助进程 + 假模型）、覆盖层事件。
 * 不起辅助进程、不连真模型。
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { RELEASE_PROFILE, type CuaEvent, type CuaOverlayEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { AgentBusService } from '../src/services/agent-bus';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as cuaPlugin from '../src/plugins/cua';
import type { CuaAsrWorkerData, CuaAsrWorkerEvent } from '../src/plugins/cua/asr-worker';
import { CuaAsrAudioSession, textSimilarity } from '../src/plugins/cua/audio-session';
import { CuaConversation, type CuaTurn } from '../src/plugins/cua/conversation';
import { lineVerb, parseLine } from '../src/plugins/cua/commands';
import { DrawBudget, asksForSecret, parseDrawLine, stripLinks, toFrame, gridToPx } from '../src/plugins/cua/draw';
import { appKey, normalizeAppName, validAppName } from '../src/plugins/cua/app-names';
import { matchAx, parseGrounderReply, pxToGlobal, globalToPx } from '../src/plugins/cua/resolve';
import {
  CUA_LIVE_TOOL_NAMES,
  CUA_PLANNER_TOOL_DEFS,
  CUA_PLANNER_TOOL_DEFS_EN,
  CuaPlanStream,
  DEFAULT_CUA_O5_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  SAME_SCREEN_TEXT,
  SAME_SCREEN_TEXT_EN,
  buildPlanMessages,
  cuaPlannerToolDefs,
  cuaPromptLanguage,
  formatScreen,
  renderUserContent,
  type CuaPlannerConfig,
  type CuaUserContent,
} from '../src/plugins/cua/planner';
import { CuaRunner, NO_CHANGE_NOTE, NO_CHANGE_NOTE_EN, describeStep, looksLikeQuestion, screenUnchanged } from '../src/plugins/cua/runner';
import type { CuaActuator, CuaHelperObserveResult, CuaScreenshot } from '../src/plugins/cua/types';

const CONFIG: CuaPlannerConfig = {
  endpoint: 'https://llm.example/v1',
  model: 'm',
  apiKey: 'k',
  extraBody: {},
  timeoutMs: 5_000,
  systemPrompt: 'SYS',
};

// ────────────────────────────── 行命令语法 ──────────────────────────────

describe('commands.parseLine', () => {
  it('点击 / 双击 / 滚动 / 拖动 / 等待 / 输入', () => {
    expect(parseLine('click 10 20', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'click', args: { x: 10, y: 20, button: 'left', count: 1 } } });
    expect(parseLine('click 10 20 right', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'click', args: { button: 'right' } } });
    expect(parseLine('click 10 20 x2', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'click', args: { count: 2 } } });
    expect(parseLine('double 10 20', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'double', args: { x: 10, y: 20 } } });
    expect(parseLine('scroll 5 6 0 -5', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'scroll', args: { x: 5, y: 6, dx: 0, dy: -5 } } });
    expect(parseLine('drag 1 2 30 40', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'drag', args: { x1: 1, y1: 2, x2: 30, y2: 40 } } });
    expect(parseLine('wait 300')).toMatchObject({ ok: true, command: { verb: 'wait', args: { ms: 300 } } });
    expect(parseLine('type "你好"')).toMatchObject({ ok: true, command: { verb: 'type', args: { text: '你好' } } });
    expect(parseLine('press cmd+a')).toMatchObject({ ok: true, command: { verb: 'press', args: { keys: ['cmd', 'a'] } } });
    expect(parseLine('open "Safari"')).toMatchObject({ ok: true, command: { verb: 'open', args: { text: 'Safari' } } });
  });

  it('宽松写法：列表符号、编号、反引号、括号、中文引号、逗号分隔', () => {
    expect(parseLine('- `click 10, 20`', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'click' } });
    expect(parseLine('1. click(10, 20)', 1000, 800)).toMatchObject({ ok: true, command: { verb: 'click', args: { x: 10, y: 20 } } });
    expect(parseLine('type “你好”')).toMatchObject({ ok: true, command: { verb: 'type', args: { text: '你好' } } });
  });

  it('越界坐标、缺参数、超长文本、不认识的行', () => {
    expect(parseLine('click 2000 10', 1000, 800)).toMatchObject({ ok: false });
    expect(parseLine('click 10', 1000, 800)).toMatchObject({ ok: false });
    expect(parseLine('wait 999999')).toMatchObject({ ok: true, command: { args: { ms: 10_000 } } });
    expect(parseLine('type "' + 'a'.repeat(2001) + '"')).toMatchObject({ ok: false });
    expect(parseLine('hello world')).toMatchObject({ ok: false, notCommand: true });
    expect(parseLine('')).toMatchObject({ ok: false, notCommand: true });
  });

  it('元素行：press #N / type #N / focus #N / point #N', () => {
    expect(parseLine('press #3')).toMatchObject({ ok: true, command: { verb: 'press', args: { n: 3 } } });
    expect(parseLine('click #2')).toMatchObject({ ok: true, command: { verb: 'click', args: { n: 2 } } });
    expect(parseLine('type #4 "abc"')).toMatchObject({ ok: true, command: { verb: 'type', args: { n: 4, text: 'abc' } } });
    expect(parseLine('focus #1')).toMatchObject({ ok: true, command: { verb: 'focus', args: { n: 1 } } });
    expect(parseLine('point #5 "发送"')).toMatchObject({ ok: true, command: { verb: 'point', args: { n: 5, label: '发送' } } });
    expect(parseLine('click #0')).toMatchObject({ ok: false });
  });

  it('绘制动词与 ink 前缀', () => {
    const a = parseLine('circle 100 100 30 "这里"', 1000, 800);
    expect(a.ok && a.command.draw?.verb).toBe('circle');
    expect(a.ok && a.command.draw?.args.r).toBe(30);
    const b = parseLine('ink arrow 10 10 90 90 color=red', 1000, 800);
    expect(b.ok && b.command.draw?.verb).toBe('arrow');
    expect(b.ok && b.command.draw?.args.color).toBe('red');
    const c = parseLine('badge 2 50 50 "第二步"', 1000, 800);
    expect(c.ok && c.command.draw?.verb).toBe('step');
    expect(c.ok && c.command.draw?.args.n).toBe(2);
  });

  it('lineVerb 规范化动词', () => {
    expect(lineVerb('tap 1 2')?.verb).toBe('click');
    expect(lineVerb('ink box 0 0 10 10')?.verb).toBe('box');
    expect(lineVerb('随便写点什么')).toBeNull();
  });
});

// ────────────────────────────── 绘制 ──────────────────────────────

describe('draw.parseDrawLine', () => {
  const opts = { width: 1000, height: 800 };

  it('形状与选项', () => {
    const box = parseDrawLine('box 10 20 100 50 "下载" @b1 keep color=#ff0000 width=3', opts);
    expect(box?.ok && box.spec.verb).toBe('box');
    if (box?.ok) {
      expect(box.spec.args).toMatchObject({ x: 10, y: 20, w: 100, h: 50, label: '下载', id: 'b1', keep: true, color: '#ff0000', width: 3 });
    }
    const arrow = parseDrawLine('arrow 10 10 100 100 straight', opts);
    expect(arrow?.ok && arrow.spec.args.straight).toBe(true);
    const pen = parseDrawLine('marker 10 10 20 0 0 20 speed=fast', opts);
    expect(pen?.ok && pen.spec.args.speed).toBe(1600);
    expect(pen?.ok && pen.spec.args.moves).toEqual([[20, 0], [0, 20]]);
    const er = parseDrawLine('erase @b1', opts);
    expect(er?.ok && er.spec.args.id).toBe('b1');
    const clear = parseDrawLine('clear', opts);
    expect(clear?.ok && clear.spec.verb).toBe('clear');
  });

  it('拒绝：超出截图、索要密码、透明度过低、坏选项、冒用系统图标', () => {
    expect(parseDrawLine('box 900 700 200 200', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('circle 10 10 0', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('label 10 10 "enter your password"', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('box 1 1 10 10 color=#ff000010', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('circle 50 50 10 width=99', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('label 10 10 "x" icon=apple.logo', opts)).toMatchObject({ ok: false });
    expect(parseDrawLine('circle 50 50 10 bogus=1', opts)).toMatchObject({ ok: false });
  });

  it('散文（首字母大写且不是几何）不是绘制指令', () => {
    expect(parseDrawLine('Label the field', opts)).toBeNull();
    expect(asksForSecret('Please enter your verification code')).toBe(true);
    expect(asksForSecret('The circle is here')).toBe(false);
    expect(stripLinks('see [docs](https://x.y) or <https://a.b>')).toBe('see docs or https://a.b');
  });

  it('0-1000 网格换算', () => {
    const spec = parseDrawLine('circle 500 500 100', { width: 1001, height: 1001 });
    expect(spec?.ok).toBe(true);
    if (spec?.ok) {
      const framed = toFrame(spec.spec, 1200, 800);
      expect('args' in framed && framed.args.x).toBe(gridToPx(500, 1200));
      expect('args' in framed && framed.args.r).toBeGreaterThan(0);
    }
  });

  it('DrawBudget：每回合条数、保留数、answer 张数', () => {
    const budget = new DrawBudget({ perTurn: 2, perWindow: 10, maxKept: 1, answersPerTurn: 1 });
    const mk = (line: string) => {
      const r = parseDrawLine(line, opts);
      if (!r?.ok) throw new Error(line);
      return r.spec;
    };
    expect(budget.check(mk('label 10 10 "a" keep @k1'), 0)).toBeNull();
    expect(budget.check(mk('label 10 10 "b" keep @k2'), 0)).toContain('最多保留');
    expect(budget.check(mk('label 10 10 "c"'), 0)).toBeNull();
    expect(budget.check(mk('label 10 10 "d"'), 0)).toContain('本回合绘制太多');
    budget.newTurn();
    expect(budget.check(mk('answer "x"'), 1)).toBeNull();
    expect(budget.check(mk('answer "y"'), 1)).toContain('答案卡片');
  });
});

// ────────────────────────────── 应用名 ──────────────────────────────

describe('app-names', () => {
  it('合法性校验', () => {
    expect(validAppName('Safari')).toBe(true);
    expect(validAppName('微信')).toBe(true);
    expect(validAppName('')).toBe(false);
    expect(validAppName('应用名')).toBe(false);
    expect(validAppName('a/b')).toBe(false);
    expect(validAppName('a;b')).toBe(false);
  });
  it('别称与归一', () => {
    expect(normalizeAppName('谷歌浏览器')).toBe('Google Chrome');
    expect(normalizeAppName('  Safari 浏览器 ')).toBe('Safari');
    expect(appKey('飞书.app')).toBe('feishu');
    expect(appKey('Lark')).toBe('feishu');
  });
});

// ────────────────────────────── 解析器 ──────────────────────────────

describe('resolve.matchAx', () => {
  const cand = (id: string, role: string, title: string, y: number, x = 10): { id: string; role: string; title: string; value: string; px: { x: number; y: number; w: number; h: number }; frame: [number, number, number, number] } => ({
    id,
    role,
    title,
    value: '',
    px: { x, y, w: 80, h: 24 },
    frame: [x, y, 80, 24],
  });

  it('按词命中 + 角色加权；中文整词包含', () => {
    const cands = [cand('e1', 'AXButton', '发送', 100), cand('e2', 'AXStaticText', '发送', 10), cand('e3', 'AXTextField', '搜索', 200)];
    const m = matchAx('发送按钮', cands);
    expect(m?.candidate.id).toBe('e1');
    const zh = matchAx('搜索框', cands);
    expect(zh?.candidate.id).toBe('e3');
    expect(matchAx('不存在的东西', cands)).toBeNull();
  });

  it('序数词：第二个结果', () => {
    const cands = [cand('e1', 'AXRow', 'result Apple', 100), cand('e2', 'AXRow', 'result Banana', 150), cand('e3', 'AXRow', 'result Cherry', 200)];
    const m = matchAx('second result', cands, 0.3);
    expect(m?.candidate.id).toBe('e2');
  });

  it('截图坐标 ↔ 全局点换算', () => {
    const s: CuaScreenshot = { base64: 'A', mime: 'image/jpeg', width: 1000, height: 500, scale: 0.5, originX: 100, originY: 50 };
    expect(pxToGlobal(s, 200, 100)).toEqual([200, 100]);
    expect(globalToPx(s, 200, 100)).toEqual([200, 100]);
  });
});

describe('resolve.parseGrounderReply', () => {
  it('像素模式与 0-1000 网格', () => {
    expect(parseGrounderReply('click 100 200', 1000, 800, false)).toEqual({ x: 100, y: 200 });
    expect(parseGrounderReply('say "not found"', 1000, 800, false)).toBeNull();
    expect(parseGrounderReply('click 500 500', 1000, 800, true)).toEqual({ x: 500, y: 400 });
  });
});

// ────────────────────────────── 规划流 ──────────────────────────────

interface PlannerScriptStep {
  calls?: Array<{ name: string; args: unknown }>;
  text?: string;
}

/** 假模型：规划按脚本顺序应答（SSE 流式）；grounding / 核验（无 tools 的请求）按 opts 答 JSON。 */
function fakeModel(script: PlannerScriptStep[], opts: { grounder?: string; check?: string } = {}): { fetchImpl: typeof fetch; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  let plannerIndex = 0;
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push(body);
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : undefined;
    const isPlanner = tools !== undefined && tools.some((t) => t.function?.name === 'act');
    if (!isPlanner) {
      const messages = body.messages as Array<{ role: string; content: unknown }>;
      const system = typeof messages[0]?.content === 'string' ? messages[0].content : '';
      const text = system.includes('verifier') ? (opts.check ?? 'yes') : (opts.grounder ?? 'click 100 200');
      return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
    }
    const step = script[Math.min(plannerIndex, script.length - 1)] ?? { text: '完成' };
    plannerIndex += 1;
    const encoder = new TextEncoder();
    const lines: string[] = [];
    if (step.calls !== undefined) {
      step.calls.forEach((call, index) => {
        const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args);
        lines.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index, id: `c${plannerIndex}_${index}`, function: { name: call.name, arguments: args.slice(0, 5) } }] } }] })}\n\n`);
        if (args.length > 5) lines.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: args.slice(5) } }] } }] })}\n\n`);
      });
      lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
    } else {
      lines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: step.text ?? '' } }] })}\n\n`);
      lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
    }
    lines.push('data: [DONE]\n\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(line));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('CuaPlanStream', () => {
  it('流式切出工具调用：参数跨块累积，闭合才产出', async () => {
    const { fetchImpl } = fakeModel([{ calls: [{ name: 'act', args: { lines: ['click @"下载"', 'type "abc"'] } }] }]);
    const stream = new CuaPlanStream(CONFIG, { command: '下载', installedApps: ['Safari'] }, fetchImpl);
    const got: Array<{ name: string; args: Record<string, unknown> }> = [];
    for await (const call of stream) got.push({ name: call.name, args: call.args });
    await stream.done;
    expect(got).toHaveLength(1);
    expect(got[0]?.name).toBe('act');
    expect(got[0]?.args).toEqual({ lines: ['click @"下载"', 'type "abc"'] });
    expect(stream.timing.firstToolMs).toBeGreaterThanOrEqual(0);
  });

  it('一次回多个工具调用（index 0 / 1）', async () => {
    const { fetchImpl } = fakeModel([{ calls: [{ name: 'say', args: { text: 'hi' } }, { name: 'find', args: { target: '发送' } }] }]);
    const stream = new CuaPlanStream(CONFIG, { command: 'x' }, fetchImpl);
    const names: string[] = [];
    for await (const call of stream) names.push(call.name);
    await stream.done;
    expect(names).toEqual(['say', 'find']);
  });

  it('坏 JSON 参数在流结束时标记 invalid', async () => {
    const { fetchImpl } = fakeModel([{ calls: [{ name: 'act', args: '{"lines": [oops' }] }]);
    const stream = new CuaPlanStream(CONFIG, { command: 'x' }, fetchImpl);
    const got = [];
    for await (const call of stream) got.push(call);
    await stream.done;
    expect(got[0]?.invalid).toBe(true);
  });

  it('不调工具直接回文字', async () => {
    const { fetchImpl } = fakeModel([{ text: '你是想打开哪个应用？' }]);
    const stream = new CuaPlanStream(CONFIG, { command: 'x' }, fetchImpl);
    await stream.done;
    expect(stream.text).toBe('你是想打开哪个应用？');
    expect(stream.snapshot()).toHaveLength(0);
  });
});

// ────────────────────────────── 提示词 ──────────────────────────────

describe('buildPlanMessages / formatScreen', () => {
  it('应用清单放在系统提示（缓存前缀），屏幕与指令放在用户消息', () => {
    const messages = buildPlanMessages({ systemPrompt: 'SYS' }, { command: '打开微信', installedApps: ['微信', '计算器'] });
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toContain('微信');
    const user = messages[1]?.content as CuaUserContent;
    expect(user.at(-1)).toEqual({ type: 'text', text: '指令：打开微信' });
  });

  it('历史轮次展开成 user → assistant(tool_calls) → tool，再是本轮 user + append', () => {
    const turn: CuaTurn = {
      user: [{ type: 'text', text: 'S1' }, { type: 'text', text: '指令：A' }],
      full: [{ type: 'text', text: 'S1' }, { type: 'text', text: '指令：A' }],
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'act', arguments: '{"lines":["click @\\"发送\\""]}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      ],
      result: '已执行：点击',
    };
    const messages = buildPlanMessages(
      { systemPrompt: 'SYS' },
      { command: '发给张三', turns: [turn], append: [{ role: 'assistant', content: '', tool_calls: [] }, { role: 'tool', tool_call_id: 'c2', content: '{}' }] },
    );
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user', 'assistant', 'tool']);
    expect(messages[2]).toMatchObject({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'act' } }] });
    expect(messages[3]).toMatchObject({ tool_call_id: 'call_1', content: '{"ok":true}' });
  });

  it('formatScreen 元素编号 #N 与截图说明', () => {
    const shot: CuaScreenshot = { base64: 'AAAA', mime: 'image/jpeg', width: 1280, height: 800, scale: 1, originX: 0, originY: 0 };
    const text = formatScreen({ app: { name: '访达' }, elements: [{ id: 'e1', role: 'AXButton', title: '下载' }], screenshot: shot });
    expect(text).toContain('#1 AXButton "下载"');
    expect(text).toContain('@"描述" 或 #N');
  });
});

const SHOT_A: CuaScreenshot = { base64: 'AAAA', mime: 'image/jpeg', width: 1280, height: 800, scale: 1.2, originX: 0, originY: 0, seq: 5 };
const SHOT_B: CuaScreenshot = { ...SHOT_A, base64: 'BBBB', seq: 9 };
const screenOf = (shot: CuaScreenshot, title = '下载'): CuaHelperObserveResult =>
  ({
    app: { name: '访达' },
    elements: [{ id: 'e1', role: 'AXStaticText', title, frame: [100, 100, 80, 24] }],
    screenshot: shot,
  }) as never;
const turnOf = (screen: CuaHelperObserveResult): CuaTurn => {
  const user = renderUserContent({ command: 'x', screen });
  return { user, full: user, screen, result: '已执行：x' };
};

describe('renderUserContent', () => {
  it('截图 → 屏幕文字 → 指令', () => {
    const content = renderUserContent({ command: '点下载', screen: screenOf(SHOT_A) });
    expect(content.map((part) => part.type)).toEqual(['image_url', 'text', 'text']);
    expect(content[2]).toEqual({ type: 'text', text: '指令：点下载' });
  });

  it('和上一轮同一帧、元素也一样：不重发截图，只写同上', () => {
    const content = renderUserContent({ command: '再点一下', screen: screenOf(SHOT_A), turns: [turnOf(screenOf(SHOT_A))] });
    expect(content).toEqual([{ type: 'text', text: SAME_SCREEN_TEXT }, { type: 'text', text: '指令：再点一下' }]);
  });

  it('同一帧但元素变了：不重发截图；换了帧就重发截图', () => {
    const sameImage = renderUserContent({ command: 'y', screen: screenOf(SHOT_A, '文稿'), turns: [turnOf(screenOf(SHOT_A))] });
    expect(sameImage.map((part) => part.type)).toEqual(['text', 'text']);
    expect((sameImage[0] as { text: string }).text).toContain('和上一轮的截图相同');
    const newImage = renderUserContent({ command: 'y', screen: screenOf(SHOT_B), turns: [turnOf(screenOf(SHOT_A))] });
    expect(newImage[0]?.type).toBe('image_url');
  });
});

describe('CuaConversation', () => {
  it('超过轮数砍到后一半，第一轮换回带图的完整内容', () => {
    const conversation = new CuaConversation({ maxTurns: () => 4 });
    const screen = screenOf(SHOT_A);
    const full = renderUserContent({ command: 'x', screen });
    const same: CuaTurn = { user: [{ type: 'text', text: SAME_SCREEN_TEXT }, { type: 'text', text: '指令：x' }], full, screen, result: 'ok' };
    conversation.commit([turnOf(screen), same, same, same, same]);
    const turns = conversation.current();
    expect(turns).toHaveLength(2);
    expect(turns[0]?.user).toBe(full);
    expect(turns[1]?.user[0]).toEqual({ type: 'text', text: SAME_SCREEN_TEXT });
  });

  it('闲置过久清空；maxTurns=0 不记历史', () => {
    let now = 0;
    const conversation = new CuaConversation({ maxTurns: () => 8, idleResetMs: 1000, now: () => now });
    conversation.commit([turnOf(screenOf(SHOT_A))]);
    now = 500;
    expect(conversation.current()).toHaveLength(1);
    now = 2000;
    expect(conversation.current()).toHaveLength(0);
    const off = new CuaConversation({ maxTurns: () => 0 });
    off.commit([turnOf(screenOf(SHOT_A))]);
    expect(off.current()).toHaveLength(0);
  });
});

// ────────────────────────────── 执行器 ──────────────────────────────

function runnerHarness(script: PlannerScriptStep[], opts: { grounder?: string; check?: string; screen?: () => CuaHelperObserveResult | undefined; confirmRisky?: boolean } = {}) {
  const world = fakeModel(script, opts);
  const requests: Array<{ op: string; args: Record<string, unknown> }> = [];
  const actuator: CuaActuator = {
    request: async <T>(op: string, args?: Record<string, unknown>) => {
      requests.push({ op, args: args ?? {} });
      return { result: {} as T, ms: 1, rttMs: 1 };
    },
  };
  const events: CuaEvent[] = [];
  const overlays: CuaOverlayEvent[] = [];
  let observeCount = 0;
  const observe = async (options?: { fresh?: boolean }) => {
    void options;
    observeCount += 1;
    return opts.screen !== undefined ? opts.screen() : observeCount === 1 ? screenOf(SHOT_A) : screenOf(SHOT_B);
  };
  const runner = new CuaRunner({
    actuator,
    plannerConfig: () => CONFIG,
    installedApps: () => ['访达', 'Safari'],
    observe,
    confirmRisky: () => opts.confirmRisky === true,
    dryRun: () => false,
    maxRounds: () => 4,
    maxSteps: () => 12,
    overlay: (event) => overlays.push(event),
    fetchImpl: world.fetchImpl,
  });
  return { runner, requests, events, overlays, plannerCalls: world.calls };
}

describe('CuaRunner（指令操作）', () => {
  it('act: click @"下载" 经无障碍解析 → 全局点点击 + 覆盖层圈选/光标；第二轮回文字收尾', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['click @"下载"'] } }] }, { text: '已点击下载。' }]);
    const result = await h.runner.run({ commandId: 'cmd1', route: 'asr', command: '点下载', emit: (e) => h.events.push(e) });
    expect(result.ok).toBe(true);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.op).toBe('mouse.click');
    // AX 元素 frame [100,100,80,24] 全局点 → 中心 (140, 112)（scale=1.2、origin 0）
    expect(h.requests[0]?.args).toMatchObject({ x: 140, y: 112 });
    expect(h.overlays.some((e) => e.kind === 'ring' && e.label?.includes('下载'))).toBe(true);
    expect(h.overlays.some((e) => e.kind === 'cursor' && e.mode === 'click')).toBe(true);
    expect(h.events.some((e) => e.kind === 'action' && e.status === 'done' && e.label === '点击「下载」')).toBe(true);
    expect(h.events.some((e) => e.kind === 'done' && e.ok === true)).toBe(true);
  });

  it('act: 元素行 press #1 → ui.press {id:e1}；type #1 → ui.set_value', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['press #1', 'type #1 "你好"'] } }] }, { text: '完成' }]);
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.requests.map((r) => r.op)).toEqual(['ui.press', 'ui.set_value']);
    expect(h.requests[0]?.args).toEqual({ id: 'e1' });
    expect(h.requests[1]?.args).toEqual({ id: 'e1', text: '你好' });
  });

  it('act: 写原始坐标（远离任何已解析目标）被拒绝', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['click 500 400'] } }] }, { text: '还没做成，原因是坐标不对' }]);
    const result = await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.requests).toHaveLength(0);
    expect(result.ok).toBe(false); // 模型收到错误后收尾，但什么也没做成
    const toolMsg = h.plannerCalls[1]?.messages as Array<{ role: string; content?: string }>;
    expect(toolMsg.some((m) => m.role === 'tool' && String(m.content).includes('不要写原始坐标'))).toBe(true);
  });

  it('act: 无障碍没命中时走视觉 grounding 模型（click 100 200）', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['click @"提交按钮"'] } }] }, { text: '完成' }], { grounder: 'click 100 200' });
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.requests[0]?.op).toBe('mouse.click');
    // 截图坐标 (100,200) → 全局点 (0 + 100*1.2, 0 + 200*1.2)
    expect(h.requests[0]?.args).toMatchObject({ x: 120, y: 240 });
  });

  it('find 返回引用 t1，act 里 @t1 可用', async () => {
    const h = runnerHarness([{ calls: [{ name: 'find', args: { target: '下载' } }] }, { calls: [{ name: 'act', args: { lines: ['move @t1'] } }] }, { text: '完成' }]);
    const result = await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(result.ok).toBe(true);
    const findMsg = (h.plannerCalls[1]?.messages as Array<{ role: string; content?: string }>).filter((m) => m.role === 'tool').at(-1);
    expect(findMsg?.content).toContain('"ref":"t1"');
    expect(h.requests.map((r) => r.op)).toEqual(['mouse.move']);
    expect(h.requests[0]?.args).toMatchObject({ x: 140, y: 112 });
  });

  it('type 之后马上 press return：看不到新画面就拒绝（no_fresh_frame）', async () => {
    const same = screenOf(SHOT_A);
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['type "hello"', 'press return'] } }] }, { text: '完成' }], { screen: () => same });
    const result = await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(result.ok).toBe(true);
    expect(h.requests.map((r) => r.op)).toEqual(['key.type']);
    const toolMsg = (h.plannerCalls[1]?.messages as Array<{ role: string; content?: string }>).filter((m) => m.role === 'tool').at(-1);
    expect(toolMsg?.content).toContain('没有按回车');
    expect(toolMsg?.content).toContain('"input_dispatched":true');
    expect(toolMsg?.content).toContain('"submit_dispatched":false');
  });

  it('type 之后界面变了：press return 放行', async () => {
    let n = 0;
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['type "hello"', 'press return'] } }] }, { text: '完成' }], {
      screen: () => {
        n += 1;
        return n <= 1 ? screenOf(SHOT_A) : screenOf(SHOT_B);
      },
    });
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.requests.map((r) => r.op)).toEqual(['key.type', 'key.press']);
    expect(h.requests[1]?.args).toEqual({ keys: 'return' });
  });

  it('say 工具 → cua.event kind=say + 覆盖层提示', async () => {
    const h = runnerHarness([{ calls: [{ name: 'say', args: { text: '已经帮你打开了' } }] }, { text: '完成' }]);
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.events.some((e) => e.kind === 'say' && e.text === '已经帮你打开了')).toBe(true);
    expect(h.overlays.some((e) => e.kind === 'hint' && e.text === '已经帮你打开了')).toBe(true);
  });

  it('draw 工具 → 覆盖层 ink（坐标换算到全局点）+ 预算', async () => {
    const h = runnerHarness([{ calls: [{ name: 'draw', args: { lines: ['circle 100 100 20 "这里"'] } }] }, { text: '完成' }]);
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    const ink = h.overlays.find((e) => e.kind === 'ink');
    expect(ink).toBeDefined();
    if (ink !== undefined && ink.kind === 'ink') {
      expect(ink.verb).toBe('circle');
      expect(ink.args.x).toBe(120);
      expect(ink.args.r).toBe(24);
    }
  });

  it('check 工具：动作后无新画面 → no_fresh_frame；有 → yes', async () => {
    const same = screenOf(SHOT_A);
    const noFresh = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['press #1'] } }] }, { calls: [{ name: 'check', args: { question: '打开了吗' } }] }, { text: '完成' }], { screen: () => same });
    await noFresh.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => noFresh.events.push(e) });
    const noFreshReqs = noFresh.plannerCalls.filter((c) => Array.isArray(c.tools));
    const msg1 = (noFreshReqs[2]?.messages as Array<{ role: string; content?: string }>).filter((m) => m.role === 'tool').at(-1);
    expect(msg1?.content).toContain('no_fresh_frame');

    let n = 0;
    const fresh = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['press #1'] } }] }, { calls: [{ name: 'check', args: { question: '打开了吗' } }] }, { text: '完成' }], {
      check: 'yes',
      screen: () => {
        n += 1;
        return n <= 2 ? screenOf(SHOT_A) : screenOf(SHOT_B);
      },
    });
    await fresh.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => fresh.events.push(e) });
    const freshReqs = fresh.plannerCalls.filter((c) => Array.isArray(c.tools));
    const msg2 = (freshReqs[2]?.messages as Array<{ role: string; content?: string }>).filter((m) => m.role === 'tool').at(-1);
    expect(msg2?.content).toContain('"answer":"yes"');
  });

  it('done 行结束指令，结果 ok', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['say "好了"', 'done "搞定"'] } }] }]);
    const result = await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(result.ok).toBe(true);
    expect(result.summary).toBe('搞定');
    expect(h.plannerCalls).toHaveLength(1);
  });

  it('confirmRisky 开着：元素表里叫「删除」的按钮先确认（ask）', async () => {
    const screen = (): CuaHelperObserveResult =>
      ({ app: { name: '访达' }, elements: [{ id: 'e9', role: 'AXButton', title: '删除', frame: [10, 10, 60, 24] }], screenshot: SHOT_A }) as never;
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['click #1'] } }] }], { screen, confirmRisky: true });
    const result = await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(result.ok).toBe(false);
    expect(h.requests).toHaveLength(0);
    expect(h.events.some((e) => e.kind === 'ask')).toBe(true);
  });

  it('open 行：应用名归一后 app.open；链接走 url.open', async () => {
    const h = runnerHarness([{ calls: [{ name: 'act', args: { lines: ['open "谷歌浏览器"', 'open "https://example.com"'] } }] }, { text: '完成' }]);
    await h.runner.run({ commandId: 'c', route: 'asr', command: 'x', emit: (e) => h.events.push(e) });
    expect(h.requests[0]).toEqual({ op: 'app.open', args: { name: 'Google Chrome' } });
    expect(h.requests[1]).toEqual({ op: 'url.open', args: { url: 'https://example.com' } });
  });
});

describe('CuaAsrAudioSession 提前规划', () => {
  async function replay(partial: string, final: string, early?: string) {
    const events: CuaAsrWorkerEvent[] = [
      { type: 'ready' },
      { type: 'speech_start' },
      { type: 'partial', text: partial, stable: true },
    ];
    if (early !== undefined) events.push({ type: 'early', text: early, asrMs: 1 });
    events.push({ type: 'endpoint', text: final, asrMs: 2, quietMs: 300, speechMs: 700, reusedEarly: early === final });

    // 让假模型回写各自的转写文本，直接检查执行器收到的内容。
    const h = runnerHarness([partial, early ?? final].map((value) => ({
      calls: [{ name: 'act', args: { lines: [`type "${value.trim()}"`, 'done "完成"'] } }],
    })));
    let session: CuaAsrAudioSession | undefined;
    try {
      const done = await new Promise<CuaEvent>((resolve, reject) => {
        session = new CuaAsrAudioSession({
          workerScript: path.resolve(__dirname, 'fixtures/fake-cua-asr-worker.cjs'),
          workerData: events as unknown as CuaAsrWorkerData,
          runner: h.runner,
          speculative: () => true,
          observe: async () => screenOf(SHOT_A),
          emit: (event) => {
            h.events.push(event);
            if (event.kind === 'error') reject(new Error(event.message));
            if (event.kind === 'done') resolve(event);
          },
        });
      });
      expect(done.ok).toBe(true);
      expect(h.events.find((e) => e.kind === 'command')?.text).toBe(final);
      expect(JSON.stringify(h.plannerCalls[0]?.messages)).toContain(partial);
      const typed = h.requests.filter((r) => r.op === 'key.type').map((r) => r.args.text);
      return { hit: done.timing?.speculativeHit, typed, calls: h.plannerCalls };
    } finally {
      session?.close();
    }
  }

  it.each([
    ['请输入订单编号123456', '请输入订单编号123457'],
    ['请输入订单编号一二三四五六', '请输入订单编号一二三四五七'],
    ['请点击页面上的提交按钮', '请勿点击页面上的提交按钮'],
    ['请在金额栏输入1.23', '请在金额栏输入123'],
    ['请输入文件名 A B', '请输入文件名 AB'],
  ])('定稿改字后按新指令重新规划：%s → %s', async (partial, final) => {
    const { hit, typed, calls } = await replay(partial, final);
    expect(typed).toEqual([final]);
    expect(hit).toBe(false);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]?.messages)).toContain(final);
  });

  it.each(['请输入订单编号123456', ' 请输入订单编号123456 '])('定稿相同（忽略首尾空白）则直接使用提前规划：%s', async (partial) => {
    const final = '请输入订单编号123456';
    const { hit, typed, calls } = await replay(partial, final);
    expect(hit).toBe(true);
    expect(typed).toEqual([final]);
    expect(calls).toHaveLength(1);
  });

  it('提前定稿修正了数字时直接使用正确的计划', async () => {
    const final = '请输入订单编号123457';
    const { hit, typed, calls } = await replay('请输入订单编号123456', final, final);
    expect(hit).toBe(true);
    expect(typed).toEqual([final]);
    expect(calls).toHaveLength(2);
  });

  it('跳过更近但改了数字的提前定稿，保留匹配的中途稿', async () => {
    const final = '请输入订单编号123456';
    const { hit, typed, calls } = await replay(final, final, '请输入订单编号123457');
    expect(hit).toBe(true);
    expect(typed).toEqual([final]);
    expect(calls).toHaveLength(2);
  });
});

describe('runner 小工具', () => {
  it('screenUnchanged：同帧同元素才是没变', () => {
    expect(screenUnchanged(screenOf(SHOT_A), screenOf(SHOT_A))).toBe(true);
    expect(screenUnchanged(screenOf(SHOT_A), screenOf(SHOT_A, '文稿'))).toBe(false);
    expect(screenUnchanged(screenOf(SHOT_A), screenOf(SHOT_B))).toBe(false);
  });

  it('looksLikeQuestion', () => {
    expect(looksLikeQuestion('你是想打开哪个？')).toBe(true);
    expect(looksLikeQuestion('已打开')).toBe(false);
  });

  it('describeStep 工具调用', () => {
    expect(describeStep({ id: '1', name: 'find', args: { target: '发送' }, rawArgs: '' })).toBe('查找「发送」');
    expect(describeStep({ id: '1', name: 'check', args: { question: '打开了吗' }, rawArgs: '' })).toBe('核验：打开了吗');
    expect(describeStep({ id: '1', name: 'say', args: { text: 'hi' }, rawArgs: '' })).toBe('提示：hi');
  });

  it('textSimilarity', () => {
    expect(textSimilarity('打开浏览器', '打开浏览器。')).toBe(1);
    expect(textSimilarity('打开浏览器', '打开计算器')).toBeLessThan(0.7);
  });

  it('NO_CHANGE_NOTE 提到换做法', () => {
    expect(NO_CHANGE_NOTE).toContain('换一种做法');
    expect(NO_CHANGE_NOTE_EN).toContain('different approach');
  });
});

// ────────────────────────────── 指令模式独立配置 / 双语提示词 / 预热开关 ──────────────────────────────

const cuaContexts: Context[] = [];

async function createCuaContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(cuaPlugin);
  ctx.configFile = undefined;
  await ctx.start();
  cuaContexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const ctx of cuaContexts.splice(0)) await ctx.stop();
});

describe('cuaConfigSpec（指令模式配置）', () => {
  it('defaults：独立模型走 RELEASE_PROFILE.cua；预热默认开；双语提示词非空；旧键不在 defaults / schema', () => {
    const defaults = cuaPlugin.cuaConfigSpec.defaults as Record<string, unknown>;
    expect(defaults.prewarmEnabled).toBe(true);
    expect(defaults.llmEndpoint).toBe(RELEASE_PROFILE.cua.endpoint);
    expect(defaults.llmModel).toBe(RELEASE_PROFILE.cua.model);
    expect(defaults.systemPromptZh).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
    expect(defaults.systemPromptEn).toBe(DEFAULT_CUA_SYSTEM_PROMPT_EN);
    expect(defaults.o5PromptZh).toBe(DEFAULT_CUA_O5_PROMPT_ZH);
    expect(defaults.o5PromptEn).toBe(DEFAULT_CUA_O5_PROMPT_EN);
    for (const key of ['systemPromptZh', 'systemPromptEn', 'o5PromptZh', 'o5PromptEn']) {
      expect(typeof defaults[key]).toBe('string');
      expect((defaults[key] as string).trim().length).toBeGreaterThan(20);
    }
    const shape = cuaPlugin.cuaConfigSpec.schema.shape as Record<string, unknown>;
    for (const key of ['systemPrompt', 'o5Instruction', 'o5TaskPrompt', 'o5SpeechGate']) {
      expect(defaults).not.toHaveProperty(key);
      expect(shape).not.toHaveProperty(key);
    }
    expect(cuaPlugin.cuaConfigSpec.blankMeansUnset).toEqual(['helperPath', 'systemPromptZh', 'systemPromptEn', 'o5PromptZh', 'o5PromptEn']);
    for (const key of ['prewarmEnabled', 'systemPromptZh', 'systemPromptEn', 'o5PromptZh', 'o5PromptEn']) {
      expect(cuaPlugin.cuaConfigSpec.uiHints).toHaveProperty(key);
    }
    expect(cuaPlugin.cuaConfigSpec.uiHints.prewarmEnabled?.label).toBe('开启预热');
    expect(cuaPlugin.cuaConfigSpec.uiHints.prewarmEnabled?.tier).toBe('common');
  });

  it('LivePilot uses its own command path and closes on a permission change', async () => {
    const ctx = await createCuaContext();
    ctx.configCenter.set('cua', 'route', 'livepilot');
    ctx.configCenter.set('cua', 'llmApiKey', 'stub');
    ctx.configCenter.set('cua', 'dryRun', true);
    ctx.configCenter.set('cua', 'prewarmEnabled', false);
    expect(ctx.cua.status().route).toBe('livepilot');
    expect((await ctx.cua.runCommand('打开')).summary).toContain('incomplete');
    const session = ctx.cua.openLiveSession({ emit() {} });
    const call = { id: 'pause', name: 'delegate_task', args: { cmd: 'pause' }, rawArgs: '{}' };
    expect((await session.callTool(call)).ok).toBe(true);
    ctx.configCenter.set('cua', 'screenshot', 'off');
    expect((await session.callTool({ ...call, id: 'again' })).ok).toBe(false);
  });

  it('旧库里的旧键被 zod 剥离（无需迁移）', () => {
    const parsed = cuaPlugin.cuaConfigSpec.schema.parse({
      ...(cuaPlugin.cuaConfigSpec.defaults as Record<string, unknown>),
      systemPrompt: 'legacy',
      o5Instruction: 'legacy',
      o5TaskPrompt: 'legacy',
      o5SpeechGate: 'reject',
    }) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('systemPrompt');
    expect(parsed).not.toHaveProperty('o5Instruction');
    expect(parsed).not.toHaveProperty('o5TaskPrompt');
    expect(parsed).not.toHaveProperty('o5SpeechGate');
    expect(parsed.systemPromptZh).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
  });

  /**
   * 推荐哪些模型是**发行口径里的数据**（`RELEASE_PROFILE.cua.recommended`，各发行版由导出 overlay 整份替换），
   * 所以这里钉的是「文案 == 当前这棵树声明的那份清单」，而不是某几个模型名的字面量：
   * 每棵树都断到它自己那份真值，而换一套发行口径不需要改这条用例。
   */
  it('uiHints 文案：指令模式模型独立于后台任务模型 + 推荐模型按发行口径的清单拼', () => {
    const hints = cuaPlugin.cuaConfigSpec.uiHints;
    const picks = RELEASE_PROFILE.cua.recommended;
    for (const [key, help] of [['llmEndpoint', hints.llmEndpoint?.help], ['llmModel', hints.llmModel?.help]] as const) {
      expect(typeof help, key).toBe('string');
      expect(help, key).toContain('独立于后台任务模型');
      if (picks.length === 0) {
        expect(help, key).toContain('任何 OpenAI 兼容模型均可');
      } else {
        for (const pick of picks) expect(help, `${key} / ${pick.model}`).toContain(`${pick.label}（${pick.model}）`);
        expect(help, key).toContain('其他 OpenAI 兼容模型也可');
      }
    }
    expect(hints.llmApiKey?.help).toContain('独立于后台任务模型');
  });
});

describe('cuaPromptLanguage / 双语工具与提示词', () => {
  it('locale：zh 开头或空 → zh；其他 → en', () => {
    expect(cuaPromptLanguage(undefined)).toBe('zh');
    expect(cuaPromptLanguage('')).toBe('zh');
    expect(cuaPromptLanguage('zh')).toBe('zh');
    expect(cuaPromptLanguage('zh-CN')).toBe('zh');
    expect(cuaPromptLanguage('zh-Hans')).toBe('zh');
    expect(cuaPromptLanguage('ZH-cn')).toBe('zh');
    expect(cuaPromptLanguage('en')).toBe('en');
    expect(cuaPromptLanguage('en-US')).toBe('en');
    expect(cuaPromptLanguage('ja')).toBe('en');
    expect(cuaPromptLanguage('fr-FR')).toBe('en');
  });

  it('工具定义中英同名不同 description，参数结构与 required 一致', () => {
    const zh = cuaPlannerToolDefs('zh');
    const en = cuaPlannerToolDefs('en');
    expect(cuaPlannerToolDefs()).toBe(CUA_PLANNER_TOOL_DEFS);
    expect(cuaPlannerToolDefs('en')).toBe(CUA_PLANNER_TOOL_DEFS_EN);
    expect([...CUA_LIVE_TOOL_NAMES]).toEqual(['act', 'find', 'check', 'say', 'draw']);
    expect(zh.map((tool) => tool.function.name)).toEqual(['act', 'find', 'check', 'say', 'draw']);
    expect(en.map((tool) => tool.function.name)).toEqual(['act', 'find', 'check', 'say', 'draw']);
    zh.forEach((zhTool, index) => {
      const enTool = en[index]!;
      expect(enTool.function.name).toBe(zhTool.function.name);
      expect(enTool.function.description).not.toBe(zhTool.function.description);
      expect(enTool.function.description).toMatch(/^[\x20-\x7e]+$/); // 纯英文（可打印 ASCII）
      const zhParams = zhTool.function.parameters as { properties: Record<string, { type?: string; description?: string }>; required: string[] };
      const enParams = enTool.function.parameters as typeof zhParams;
      expect(Object.keys(enParams.properties)).toEqual(Object.keys(zhParams.properties));
      expect(enParams.required).toEqual(zhParams.required);
      for (const key of Object.keys(zhParams.properties)) {
        expect(enParams.properties[key]?.type).toEqual(zhParams.properties[key]?.type);
        if (zhParams.properties[key]?.description !== undefined) {
          expect(enParams.properties[key]?.description).not.toBe(zhParams.properties[key]?.description);
          expect(enParams.properties[key]?.description).toMatch(/^[\x20-\x7e]+$/);
        }
      }
    });
  });

  it('O5 提示词中英各一份：只提 act/find/check/say/draw，不含 task 工具，语法与中文规则一致', () => {
    for (const prompt of [DEFAULT_CUA_O5_PROMPT_ZH, DEFAULT_CUA_O5_PROMPT_EN]) {
      expect(prompt).not.toMatch(/\btask\b/i);
      for (const tool of ['act', 'find', 'check', 'say', 'draw']) expect(prompt).toContain(tool);
      for (const syntax of ['click @"', 'double @"', 'move @"', 'scroll @"', 'type "', 'press enter', 'press cmd+a', 'wait 300', 'open "Safari"', '@t1', '#N']) {
        expect(prompt).toContain(syntax);
      }
      expect(prompt).toContain('12');
      expect(prompt).toContain('CPM-o Desktop');
    }
    expect(DEFAULT_CUA_O5_PROMPT_ZH).toContain('最新一帧就是当前屏幕');
    expect(DEFAULT_CUA_O5_PROMPT_ZH).toContain('J E V');
    expect(DEFAULT_CUA_O5_PROMPT_ZH).toContain('不可逆');
    expect(DEFAULT_CUA_O5_PROMPT_EN).toContain('newest frame is the current screen');
    expect(DEFAULT_CUA_O5_PROMPT_EN).toContain('J E V');
    expect(DEFAULT_CUA_O5_PROMPT_EN).toContain('irreversible');
    expect(DEFAULT_CUA_SYSTEM_PROMPT_EN).toContain('click @"target"');
    expect(DEFAULT_CUA_SYSTEM_PROMPT_EN).toContain('press cmd+a');
    expect(DEFAULT_CUA_SYSTEM_PROMPT_EN).toContain('Never write pixel coordinates');
    expect(DEFAULT_CUA_SYSTEM_PROMPT_EN).toContain('#N');
  });

  it('locale=en：formatScreen / renderUserContent 用英文脚手架；zh 输出保持原样', () => {
    const screen = screenOf(SHOT_A);
    const zh = formatScreen(screen, 80, 'attached');
    expect(zh.startsWith('【屏幕快照】')).toBe(true);
    expect(zh).toContain('前台应用: 访达');
    expect(zh).toContain('元素:');
    expect(zh).toContain('【截图】见本条消息的附图');
    expect(zh).toContain('@"描述" 或 #N');
    const en = formatScreen(screen, 80, 'attached', 'en');
    expect(en.startsWith('[Screen snapshot]')).toBe(true);
    expect(en).toContain('Frontmost app: 访达');
    expect(en).toContain('Elements:');
    expect(en).toContain('#1 AXStaticText "下载"');
    expect(en).toContain('[Screenshot] shown in the attached image');
    expect(en).toContain('never raw coordinates');
    expect(formatScreen(screen, 80, 'previous', 'en')).toContain('same as the previous turn');
    expect(formatScreen(undefined, 80, 'attached', 'en')).toContain('[Screen snapshot] unavailable');
    expect(formatScreen({ ...screen, truncated: true }, 80, 'attached', 'en')).toContain('(too many elements, truncated)');
    expect(renderUserContent({ command: '点下载', screen }).at(-1)).toEqual({ type: 'text', text: '指令：点下载' });
    const contentEn = renderUserContent({ command: '点下载', screen }, 'en');
    expect(contentEn.at(-1)).toEqual({ type: 'text', text: 'Instruction: 点下载' });
    const same = renderUserContent({ command: '再点', screen, turns: [turnOf(screen)] }, 'en');
    expect(same).toEqual([{ type: 'text', text: SAME_SCREEN_TEXT_EN }, { type: 'text', text: 'Instruction: 再点' }]);
    // 英文历史轮次同样按「同上」比较；zh 的 SAME_SCREEN_TEXT 不受影响
    expect(SAME_SCREEN_TEXT_EN).not.toBe(SAME_SCREEN_TEXT);
    const messages = buildPlanMessages({ systemPrompt: 'SYS', locale: 'en' }, { command: 'open Safari', installedApps: ['Safari', 'Notes'] });
    expect(messages[0]?.content).toBe('SYS\nInstalled apps: Safari, Notes');
    const messagesZh = buildPlanMessages({ systemPrompt: 'SYS' }, { command: '打开 Safari', installedApps: ['Safari', '备忘录'] });
    expect(messagesZh[0]?.content).toBe('SYS\n已安装应用：Safari、备忘录');
  });

  it('CuaPlanStream 按 config.locale 发英文工具定义与指令前缀', async () => {
    const { fetchImpl, calls } = fakeModel([{ calls: [{ name: 'say', args: { text: 'ok' } }] }]);
    const stream = new CuaPlanStream({ ...CONFIG, locale: 'en', systemPrompt: 'SYS-EN' }, { command: 'click it', installedApps: ['Safari'] }, fetchImpl);
    for await (const call of stream) expect(call.name).toBe('say');
    await stream.done;
    const body = calls[0]!;
    const tools = body.tools as Array<{ function: { description: string } }>;
    expect(tools[0]?.function.description).toContain('Run a list of line commands');
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toBe('SYS-EN\nInstalled apps: Safari');
    const user = messages[1]?.content as Array<{ type: string; text?: string }>;
    expect(user.at(-1)).toEqual({ type: 'text', text: 'Instruction: click it' });
  });
});

describe('CuaCenter 提示词 / 预热开关', () => {
  it('plannerPrompt / o5Prompt：按语言选、空白回退默认；plannerConfig 带 locale 与对应 systemPrompt', async () => {
    const ctx = await createCuaContext();
    const cua = ctx.cua;
    expect(cua.plannerPrompt('zh-CN')).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
    expect(cua.plannerPrompt(undefined)).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
    expect(cua.plannerPrompt('en-US')).toBe(DEFAULT_CUA_SYSTEM_PROMPT_EN);
    expect(cua.o5Prompt('zh')).toBe(DEFAULT_CUA_O5_PROMPT_ZH);
    expect(cua.o5Prompt('en')).toBe(DEFAULT_CUA_O5_PROMPT_EN);
    // 空白回退默认
    ctx.configCenter.set('cua', 'systemPromptZh', '   ');
    ctx.configCenter.set('cua', 'systemPromptEn', '  ');
    ctx.configCenter.set('cua', 'o5PromptZh', '');
    ctx.configCenter.set('cua', 'o5PromptEn', '\n');
    expect(cua.plannerPrompt('zh')).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
    expect(cua.plannerPrompt('en')).toBe(DEFAULT_CUA_SYSTEM_PROMPT_EN);
    expect(cua.o5Prompt('zh')).toBe(DEFAULT_CUA_O5_PROMPT_ZH);
    expect(cua.o5Prompt('en')).toBe(DEFAULT_CUA_O5_PROMPT_EN);
    // 自定义优先
    ctx.configCenter.set('cua', 'systemPromptEn', 'EN CUSTOM');
    ctx.configCenter.set('cua', 'o5PromptZh', 'ZH O5 CUSTOM');
    expect(cua.plannerPrompt('en')).toBe('EN CUSTOM');
    expect(cua.plannerPrompt('zh')).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
    expect(cua.o5Prompt('zh')).toBe('ZH O5 CUSTOM');
    expect(cua.o5Prompt('en')).toBe(DEFAULT_CUA_O5_PROMPT_EN);
    const enConfig = cua.plannerConfig('en-US');
    expect(enConfig.locale).toBe('en');
    expect(enConfig.systemPrompt).toBe('EN CUSTOM');
    expect(enConfig.endpoint).toBe(RELEASE_PROFILE.cua.endpoint);
    expect(enConfig.model).toBe(RELEASE_PROFILE.cua.model);
    const zhConfig = cua.plannerConfig(undefined);
    expect(zhConfig.locale).toBe('zh');
    expect(zhConfig.systemPrompt).toBe(DEFAULT_CUA_SYSTEM_PROMPT);
  });

  it('prewarmEnabled=false：prewarm / warmUp / onSpeechStart 都不发预热请求', async () => {
    const ctx = await createCuaContext();
    const cua = ctx.cua;
    ctx.configCenter.set('cua', 'llmApiKey', 'test-key');
    ctx.configCenter.set('cua', 'prewarmEnabled', false);
    expect(cua.prewarmEnabled).toBe(false);
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    cua.prewarm();
    cua.warmUp();
    cua.onSpeechStart();
    cua.prewarm('en');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prewarmEnabled=true：prewarm 发一次 max_tokens=1 的请求，工具定义随 locale 切换', async () => {
    const ctx = await createCuaContext();
    const cua = ctx.cua;
    ctx.configCenter.set('cua', 'llmApiKey', 'test-key');
    expect(cua.prewarmEnabled).toBe(true);
    const calls: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response('{"usage":{"prompt_tokens":1}}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchSpy);
    cua.prewarm('en');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(calls[0]?.max_tokens).toBe(1);
    expect(calls[0]?.stream).toBe(false);
    const tools = calls[0]?.tools as Array<{ function: { description: string } }>;
    expect(tools[0]?.function.description).toContain('Run a list of line commands');
    const messages = calls[0]?.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toBe(DEFAULT_CUA_SYSTEM_PROMPT_EN);
    // 节流：同一轮里再调不重复发
    cua.prewarm('en');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

// ────────────────────────────── O5 freefall live 会话 ──────────────────────────────

function liveHarness(opts: { check?: string; grounder?: string; maxSteps?: number } = {}) {
  const world = fakeModel([{ text: 'unused' }], { ...(opts.check !== undefined ? { check: opts.check } : {}), ...(opts.grounder !== undefined ? { grounder: opts.grounder } : {}) });
  const requests: Array<{ op: string; args: Record<string, unknown> }> = [];
  const actuator: CuaActuator = {
    request: async <T>(op: string, args?: Record<string, unknown>) => {
      requests.push({ op, args: args ?? {} });
      return { result: {} as T, ms: 1, rttMs: 1 };
    },
  };
  const events: CuaEvent[] = [];
  const overlays: CuaOverlayEvent[] = [];
  const observeCalls: Array<{ fresh?: boolean }> = [];
  let observeCount = 0;
  const observe = async (options?: { fresh?: boolean }) => {
    observeCalls.push(options ?? {});
    observeCount += 1;
    return observeCount === 1 ? screenOf(SHOT_A) : screenOf(SHOT_B);
  };
  const locales: Array<string | undefined> = [];
  const runner = new CuaRunner({
    actuator,
    plannerConfig: (locale) => {
      locales.push(locale);
      return { ...CONFIG, ...(locale !== undefined ? { locale } : {}), systemPrompt: locale === 'en' ? 'SYS-EN' : 'SYS-ZH' };
    },
    installedApps: () => ['访达', 'Safari'],
    observe,
    waitSettled: async () => {},
    confirmRisky: () => false,
    dryRun: () => false,
    maxRounds: () => 4,
    maxSteps: () => opts.maxSteps ?? 12,
    overlay: (event) => overlays.push(event),
    fetchImpl: world.fetchImpl,
  });
  return { runner, requests, events, overlays, observeCalls, locales, plannerCalls: world.calls };
}

describe('CuaRunner.beginLiveSession（O5 freefall）', () => {
  it('跨调用 find → act @t1 → check → say → draw：同一 commandId、step 递增、refs 保留、动作后 fresh observe、close 发 done', async () => {
    const h = liveHarness({ check: 'yes' });
    const emit = (event: CuaEvent): void => h.events.push(event);
    const session = h.runner.beginLiveSession({ emit, overlay: (event) => h.overlays.push(event), locale: 'en' });
    expect(session.commandId).toMatch(/^cua-live-[0-9a-f]{8}$/);
    // 会话开始：presence listening
    expect(h.overlays[0]).toMatchObject({ kind: 'presence', on: true, state: 'listening' });

    // 1) find：首次调用，先 observe()（非 fresh）
    const findOut = await session.callTool({ id: 'c1', name: 'find', args: { target: '下载' }, rawArgs: '{"target":"下载"}' });
    expect(findOut.ok).toBe(true);
    expect(findOut.label).toBe('查找「下载」');
    const findResult = JSON.parse(findOut.text) as Record<string, unknown>;
    expect(findResult).toMatchObject({ ok: true, found: true, ref: 't1', via: 'ax' });
    expect(h.observeCalls).toEqual([{}]);
    expect(h.overlays.some((e) => e.kind === 'presence' && e.state === 'working')).toBe(true);

    // 2) act move @t1：refs 跨调用保留（不再解析），real action → lastActAt 记下；step 续着 find 的 1 变 2
    const actOut = await session.callTool({ id: 'c2', name: 'act', args: { lines: ['move @t1'] }, rawArgs: '{}' });
    expect(actOut.ok).toBe(true);
    expect(JSON.parse(actOut.text)).toMatchObject({ ok: true, done: ['移到「下载」'] });
    expect(h.requests).toEqual([{ op: 'mouse.move', args: { x: 140, y: 112 } }]);
    expect(h.observeCalls).toHaveLength(1); // 没有动作前不取新画面

    // 3) check：上次调用做过真实动作 → 先等界面稳定（waitSettled）再 observe({fresh:true}) 更新屏幕；清掉 lastActAt → check 不再等一次
    const checkOut = await session.callTool({ id: 'c3', name: 'check', args: { question: '下载按钮还在吗' }, rawArgs: '{}' });
    expect(checkOut.ok).toBe(true);
    expect(JSON.parse(checkOut.text)).toMatchObject({ ok: true, answer: 'yes' });
    expect(h.observeCalls).toEqual([{}, { fresh: true }]);

    // 4) say：无真实动作 → 直接执行，不再 observe
    const sayOut = await session.callTool({ id: 'c4', name: 'say', args: { text: '已经点了' }, rawArgs: '{}' });
    expect(sayOut.ok).toBe(true);
    expect(JSON.parse(sayOut.text)).toMatchObject({ ok: true, text: '已经点了' });
    expect(h.observeCalls).toHaveLength(2);
    expect(h.events.some((e) => e.kind === 'say' && e.text === '已经点了')).toBe(true);

    // 5) draw：用当前屏幕（SHOT_B）的坐标系换算全局点
    const drawOut = await session.callTool({ id: 'c5', name: 'draw', args: { lines: ['circle @"下载" 20'] }, rawArgs: '{}' });
    expect(drawOut.ok).toBe(true);
    const ink = h.overlays.find((e) => e.kind === 'ink');
    expect(ink).toBeDefined();
    if (ink !== undefined && ink.kind === 'ink') {
      expect(ink.verb).toBe('circle');
      expect(ink.args.x).toBeCloseTo(140.4, 1);
      expect(ink.args.r).toBe(24);
    }

    // 所有事件的 commandId 都是同一个会话级 id，route 固定 o5
    const withId = h.events.filter((e) => e.commandId !== undefined);
    expect(withId.length).toBeGreaterThan(0);
    for (const event of withId) {
      expect(event.commandId).toBe(session.commandId);
      expect(event.route).toBe('o5');
    }
    // step 序号跨调用持续递增（find=1, act=2, check=3, say=4, draw=5）
    const doneSteps = h.events.filter((e) => e.kind === 'action' && e.status === 'done').map((e) => e.step);
    expect(doneSteps).toEqual([1, 2, 3, 4, 5]);
    // plannerConfig 收到了 locale
    expect(h.locales.every((locale) => locale === 'en')).toBe(true);

    // close：done 事件 + presence done；幂等；1.4s 后 presence off
    vi.useFakeTimers();
    session.close();
    const done = h.events.filter((e) => e.kind === 'done');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ commandId: session.commandId, route: 'o5', ok: true });
    expect((done[0]?.message ?? '').length).toBeGreaterThan(0);
    expect(h.overlays.at(-1)).toMatchObject({ kind: 'presence', on: true, state: 'done' });
    session.close();
    expect(h.events.filter((e) => e.kind === 'done')).toHaveLength(1);
    vi.advanceTimersByTime(1_500);
    expect(h.overlays.at(-1)).toMatchObject({ kind: 'presence', on: false });
    vi.useRealTimers();

    // closed 后调用 → cancelled
    const cancelled = await session.callTool({ id: 'c6', name: 'say', args: { text: 'hi' }, rawArgs: '{}' });
    expect(cancelled).toEqual({ ok: false, text: JSON.stringify({ ok: false, error: 'cancelled' }), label: 'say' });
  });

  it('未知工具 / 坏参数 → ok:false 的可解析 JSON；失败后 presence error；close 报 ok:false', async () => {
    const h = liveHarness();
    const session = h.runner.beginLiveSession({ emit: (event) => h.events.push(event), overlay: (event) => h.overlays.push(event) });
    const unknown = await session.callTool({ id: 'u1', name: 'task', args: { op: 'delegate', text: 'x' }, rawArgs: '{}' });
    expect(unknown.ok).toBe(false);
    expect(unknown.label).toBe('task');
    expect(JSON.parse(unknown.text)).toMatchObject({ ok: false, error: 'unknown tool task' });
    expect(h.overlays.at(-1)).toMatchObject({ kind: 'presence', on: true, state: 'error' });

    const invalid = await session.callTool({ id: 'b1', name: 'act', args: {}, rawArgs: '{oops', invalid: true });
    expect(invalid.ok).toBe(false);
    expect(String((JSON.parse(invalid.text) as { error?: string }).error)).toContain('参数不是合法 JSON');

    session.close();
    const done = h.events.find((e) => e.kind === 'done');
    expect(done).toMatchObject({ commandId: session.commandId, route: 'o5', ok: false });
    expect(h.overlays.some((e) => e.kind === 'presence' && e.state === 'error')).toBe(true);
  });

  it('从未调用就 close → done ok:true；外部 signal 已 abort → callTool 回 cancelled', async () => {
    const h = liveHarness();
    const controller = new AbortController();
    const aborted = h.runner.beginLiveSession({ emit: (event) => h.events.push(event), overlay: (event) => h.overlays.push(event), signal: controller.signal });
    controller.abort();
    const out = await aborted.callTool({ id: 'a1', name: 'find', args: { target: '下载' }, rawArgs: '{}' });
    expect(out).toEqual({ ok: false, text: JSON.stringify({ ok: false, error: 'cancelled' }), label: 'find' });
    aborted.close();

    const h2 = liveHarness();
    const idle = h2.runner.beginLiveSession({ emit: (e) => h2.events.push(e), overlay: (e) => h2.overlays.push(e) });
    idle.close();
    expect(h2.events.find((e) => e.kind === 'done')).toMatchObject({ commandId: idle.commandId, route: 'o5', ok: true });
    expect(h2.overlays.at(-1)).toMatchObject({ kind: 'presence', on: true, state: 'done' });
  });

  it('每次调用重置 actionCount / maxSteps：单次 act 受 maxSteps 限制，下一次调用重新计数', async () => {
    const h = liveHarness({ maxSteps: 1 });
    const session = h.runner.beginLiveSession({ emit: (event) => h.events.push(event), overlay: (event) => h.overlays.push(event) });
    const first = await session.callTool({ id: 's1', name: 'act', args: { lines: ['press #1'] }, rawArgs: '{}' });
    expect(first.ok).toBe(true);
    const second = await session.callTool({ id: 's2', name: 'act', args: { lines: ['press #1'] }, rawArgs: '{}' });
    expect(second.ok).toBe(true);
    expect(h.requests.map((r) => r.op)).toEqual(['ui.press', 'ui.press']);
    // 同一次 act 里超过 maxSteps 的行仍被拦（两步上限 1）
    const third = await session.callTool({ id: 's3', name: 'act', args: { lines: ['press #1', 'press #1'] }, rawArgs: '{}' });
    expect(third.ok).toBe(false);
    expect(third.text).toContain('超过 1 步上限');
    expect(h.requests.map((r) => r.op)).toEqual(['ui.press', 'ui.press', 'ui.press']);
    // step 持续递增：s1=1, s2=2, s3 第一步=3
    const doneSteps = h.events.filter((e) => e.kind === 'action' && e.status === 'done').map((e) => e.step);
    expect(doneSteps).toEqual([1, 2, 3]);
    session.close();
  });
});

describe('CuaRunner.run(locale=en)', () => {
  it('请求体用英文工具定义 / 指令前缀 / 英文 system 提示', async () => {
    const world = fakeModel([{ calls: [{ name: 'say', args: { text: 'ok' } }] }, { text: 'done' }]);
    const seenLocales: Array<string | undefined> = [];
    const events: CuaEvent[] = [];
    const runner = new CuaRunner({
      actuator: { request: async <T>() => ({ result: {} as T, ms: 1, rttMs: 1 }) },
      plannerConfig: (locale) => {
        seenLocales.push(locale);
        return { ...CONFIG, locale: locale ?? 'zh', systemPrompt: locale === 'en' ? 'SYS-EN' : 'SYS-ZH' };
      },
      installedApps: () => ['Safari'],
      observe: async () => screenOf(SHOT_A),
      confirmRisky: () => false,
      dryRun: () => true,
      maxRounds: () => 1,
      maxSteps: () => 12,
      fetchImpl: world.fetchImpl,
    });
    await runner.run({ commandId: 'e1', route: 'asr', command: 'say hi', locale: 'en', emit: (event) => events.push(event) });
    expect(seenLocales.length).toBeGreaterThan(0);
    expect(seenLocales.every((locale) => locale === 'en')).toBe(true);
    const body = world.calls[0]!;
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toBe('SYS-EN\nInstalled apps: Safari');
    const user = messages[1]?.content as Array<{ type: string; text?: string }>;
    expect(user.at(-1)).toEqual({ type: 'text', text: 'Instruction: say hi' });
    const tools = body.tools as Array<{ function: { description: string } }>;
    expect(tools[0]?.function.description).toContain('Run a list of line commands');
  });
});
