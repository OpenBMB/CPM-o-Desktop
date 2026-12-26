/**
 * 10-09 对话复盘修复的回归（dialog review）：
 * - MCP 工具按需装载：deferred 工具不进每轮定义、find_tools 命中后只在该任务可见（13 个 server ≈ 8 万 token 把 8k 任务模型打成 400）；
 * - 「说做了没做」守卫：结论说「已在浏览器打开」但从没调 open_path → 补一轮尾注；
 * - 上下文溢出单独分类（口播不再是笼统的「模型出错」）；
 * - open_path 对网页类文件走 file:// URL（默认应用可能是编辑器）；
 * - 会话共享工作区的「已有文件」尾注（同步有界清单）；
 * - 进度口播：这一步跑得久（≥60s）时补「这一步已用多久」，run_agent 时带子智能体一句进展（「已用 30 秒」连说三遍）；
 * - 路由规则：「取消所有任务」带上其余任务 ID；「结束这个任务，你来直接做」= cancel + followUp；整栈：全部停掉 / 停掉后按接续要求另开；
 * - 定位兜底：拿不到位置且配置了默认城市 → 工具结果带 fallback_location 与如实说明。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as brainPlugin from '../src/plugins/brain';
import { BrainToolExecutor, type BrainTool } from '../src/plugins/brain/tools';
import { FIND_TOOLS_TOOL_NAME, createFindToolsTool, searchToolIndex } from '../src/plugins/brain/find-tools';
import { CLAIMED_ACTION_NUDGE_PREFIX, unmetClaimedActions } from '../src/plugins/brain/claimed-actions';
import { failureSpokenNotice, isContextOverflowError } from '../src/plugins/brain/task-stop';
import { openerArgs } from '../src/plugins/brain/native-tools';
import { listWorkspaceArtifactsSync, workspaceFilesNote } from '../src/plugins/brain/subtask-workspace';
import { speakTaskProgress } from '../src/plugins/interaction-bridge/progress-speech';
import { RULE_CONFIDENT, judgeByRules } from '../src/plugins/interaction-bridge/router-rules';
import { withLocationFallback } from '../src/plugins/interaction-bridge';
import type { RouterTask } from '../src/plugins/interaction-bridge/delegation-router';
import { RouterStub, cleanupHarnesses, createHarness, expectEachClosedOnce, final } from './delegation-harness';

afterEach(cleanupHarnesses);

const json = (value: Record<string, unknown>) => JSON.stringify(value);
const tool = (name: string, description: string, deferred = false): BrainTool => ({
  definition: { type: 'function', function: { name, description, parameters: { type: 'object', properties: {} } } },
  ...(deferred ? { deferred: true } : {}),
  execute: async () => ({ spoken: `${name} ok` }),
});
const names = (definitions: Array<{ function: { name: string } }>) => definitions.map((item) => item.function.name);

describe('MCP 工具按需装载（deferred + find_tools）', () => {
  it('deferred 工具不进 definitions()；activateFor 后只在该任务可见；releaseTask 清掉；直接调用也会激活', async () => {
    const executor = new BrainToolExecutor();
    executor.register(tool('shell_like', '本地命令'));
    executor.register(tool('mcp_weather_today', '查询城市今日天气 weather forecast', true));
    expect(names(executor.definitions())).toEqual(['shell_like']);
    expect(names(executor.definitions('t1'))).toEqual(['shell_like']);
    expect(executor.isDeferred('mcp_weather_today')).toBe(true);
    expect(executor.isDeferred('shell_like')).toBe(false);
    expect(executor.deferredIndex().map((item) => item.name)).toEqual(['mcp_weather_today']);
    expect(executor.listTools().find((item) => item.name === 'mcp_weather_today')).toMatchObject({ deferred: true });
    expect(executor.definitionChars('mcp_weather_today')).toBeGreaterThan(40);
    // 激活：未注册 / 非 deferred 的名字忽略
    expect(executor.activateFor('t1', ['mcp_weather_today', 'nope', 'shell_like'])).toEqual(['mcp_weather_today']);
    expect(names(executor.definitions('t1'))).toContain('mcp_weather_today');
    expect(names(executor.definitions('t2'))).not.toContain('mcp_weather_today');
    expect(executor.activatedFor('t1')).toEqual(['mcp_weather_today']);
    executor.releaseTask('t1');
    expect(names(executor.definitions('t1'))).not.toContain('mcp_weather_today');
    // 模型直接点名调用（没先 find）：照常执行并顺手激活，后续轮次带定义
    const result = await executor.execute('mcp_weather_today', '{}', { taskId: 't3' });
    expect(result.spoken).toContain('mcp_weather_today ok');
    expect(executor.activatedFor('t3')).toEqual(['mcp_weather_today']);
  });

  it('searchToolIndex：名字 / 描述关键词命中按分排序、最多 maxHits；没命中给字母序候选', () => {
    const index = [
      { name: 'mcp_amap_geocode', description: '地址转坐标（高德）' },
      { name: 'mcp_weather_forecast', description: '城市天气预报 weather' },
      { name: 'mcp_calendar_list', description: '列出日历事件' },
      { name: 'mcp_weather_alerts', description: '气象预警' },
    ];
    expect(searchToolIndex(index, 'weather').hits.map((hit) => hit.name)).toEqual(['mcp_weather_forecast', 'mcp_weather_alerts']);
    expect(searchToolIndex(index, '天气 预报').hits[0]?.name).toBe('mcp_weather_forecast');
    expect(searchToolIndex(index, 'weather', 1).hits).toHaveLength(1);
    const miss = searchToolIndex(index, 'translate');
    expect(miss.hits).toEqual([]);
    expect(miss.suggestions.map((item) => item.name)).toEqual(['mcp_amap_geocode', 'mcp_calendar_list', 'mcp_weather_alerts', 'mcp_weather_forecast']);
  });

  it('find_tools 工具：索引空 → 说明；命中 → 激活并列出；没命中 → 候选目录', async () => {
    const executor = new BrainToolExecutor();
    const finder = createFindToolsTool(executor);
    expect(finder.definition.function.name).toBe(FIND_TOOLS_TOOL_NAME);
    expect((await finder.execute({ query: 'weather' }, { taskId: 't1' })).spoken).toContain('[无按需工具]');
    executor.register(tool('mcp_weather_forecast', '城市天气预报 weather', true));
    executor.register(tool('mcp_calendar_list', '列出日历事件', true));
    const hit = await finder.execute({ query: 'weather' }, { taskId: 't1' });
    expect(hit.spoken).toContain('[已启用 1 个工具]');
    expect(hit.spoken).toContain('mcp_weather_forecast');
    expect(executor.activatedFor('t1')).toEqual(['mcp_weather_forecast']);
    const miss = await finder.execute({ query: 'translate' }, { taskId: 't1' });
    expect(miss.spoken).toContain('[未找到]');
    expect(miss.spoken).toContain('mcp_calendar_list');
    expect((await finder.execute({ query: '' }, { taskId: 't1' })).spoken).toContain('[参数错误]');
  });
});

describe('「说做了没做」守卫（claimed-actions）', () => {
  it('结论说「已在浏览器打开」但没调 open_path → 尾注；调过就放行；没宣称动作也放行', () => {
    const nudge = unmetClaimedActions('抽奖页面已经写好并在浏览器里打开了，支持输入名单。', new Set(['file_write']));
    expect(nudge).toBeDefined();
    expect(nudge).toContain(CLAIMED_ACTION_NUDGE_PREFIX);
    expect(nudge).toContain('open_path');
    expect(nudge).not.toContain('写文件');
    expect(unmetClaimedActions('抽奖页面已经写好并在浏览器里打开了。', new Set(['file_write', 'open_path']))).toBeUndefined();
    // 说「已保存」但既没 file_write 也没 shell / run_agent
    expect(unmetClaimedActions('报告已保存为 report.md。', new Set())).toContain('写文件');
    expect(unmetClaimedActions('报告已保存为 report.md。', new Set(['shell']))).toBeUndefined();
    expect(unmetClaimedActions('明天北京晴，适合出门。', new Set())).toBeUndefined();
  });
});

describe('上下文溢出分类 / open_path 浏览器优先 / 工作区已有文件', () => {
  it('isContextOverflowError 认得网关几种措辞；口播说法单独一句', () => {
    expect(isContextOverflowError("This model's maximum context length is 8192 tokens. However, you requested 80234 tokens")).toBe(true);
    expect(isContextOverflowError("the input is longer than the model's context length")).toBe(true);
    expect(isContextOverflowError('context_length_exceeded')).toBe(true);
    expect(isContextOverflowError('rate limit exceeded')).toBe(false);
    expect(failureSpokenNotice('context_overflow')).toContain('超出');
  });

  it('openerArgs：网页类文件走 file:// URL，其它文件与网址原样', () => {
    expect(openerArgs('/tmp/ws/report.html', false)).toEqual(['file:///tmp/ws/report.html']);
    expect(openerArgs('/tmp/ws/chart.SVG', false)).toEqual(['file:///tmp/ws/chart.SVG']);
    expect(openerArgs('/tmp/ws/report.pdf', false)).toEqual(['/tmp/ws/report.pdf']);
    expect(openerArgs('https://example.com/a', true)).toEqual(['https://example.com/a']);
  });

  it('listWorkspaceArtifactsSync：隐藏项 / 依赖目录不列、按目录序；workspaceFilesNote 空目录回空串', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-dialog-ws-'));
    try {
      expect(workspaceFilesNote(listWorkspaceArtifactsSync(root, ''))).toBe('');
      fs.writeFileSync(path.join(root, 'report.html'), '<h1>ok</h1>');
      fs.mkdirSync(path.join(root, 'sub'));
      fs.writeFileSync(path.join(root, 'sub', 'notes.md'), '# n');
      fs.writeFileSync(path.join(root, '.hidden'), 'x');
      fs.mkdirSync(path.join(root, 'node_modules'));
      fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'x');
      const listing = listWorkspaceArtifactsSync(root, '');
      expect(listing).toEqual({ files: ['report.html', 'sub/notes.md'], total: 2, truncated: false });
      const note = workspaceFilesNote(listing);
      expect(note).toContain('[工作区已有文件]');
      expect(note).toContain('report.html、sub/notes.md（共 2 个）');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('进度口播：这一步的用时 + 子智能体进展', () => {
  const now = 1_700_000_000_000;
  const base = { request: '帮我用 Codex 盘点近期 AI 新闻做成网页', status: 'running', createdAt: now - 210_000 };
  it('这一步 ≥60s 才补「这一步已用」；run_agent 时带子智能体一句', () => {
    const progress = { round: 6, maxRounds: 100, phase: 'tool' as const, tool: 'run_agent' };
    const line = speakTaskProgress({ ...base, progress, stepStartedAt: now - 150_000, subagentNote: '正在生成页面' }, now);
    // 用时按分秒说（「已用二百一十秒」念着别扭）
    expect(line).toContain('已用3分30秒');
    expect(line).toContain('这一步已用2分30秒');
    expect(line).toContain('子智能体做完，它刚说「正在生成页面」');
    const fresh = speakTaskProgress({ ...base, progress, stepStartedAt: now - 20_000 }, now);
    expect(fresh).toContain('已用3分30秒');
    expect(fresh).not.toContain('这一步');
    expect(fresh).not.toContain('它刚说');
    // 不是 run_agent 的步骤：子智能体那句不带
    const search = speakTaskProgress({ ...base, progress: { ...progress, tool: 'web_search' }, stepStartedAt: now - 90_000, subagentNote: '无关' }, now);
    expect(search).toContain('这一步已用1分30秒');
    expect(search).not.toContain('子智能体');
  });
});

describe('路由规则：取消全部 / 取消后接续', () => {
  const WEATHER: RouterTask = { id: 'task_weather', request: '查一下北京明天的天气', appends: [], status: '第1轮，正在联网搜索' };
  const PAGE: RouterTask = { id: 'task_page', request: '帮我写个抽奖页面', appends: [], status: '第1轮，正在交给子智能体处理' };
  it('「取消所有的任务」→ cancel 带上其余任务 ID，把握够', () => {
    const verdict = judgeByRules({ tasks: [WEATHER, PAGE], recent: [], message: '取消所有的任务呗。' });
    expect(verdict).toMatchObject({ decision: { route: 'cancel', taskId: PAGE.id, additionalTaskIds: [WEATHER.id] }, rule: 'cancel' });
    expect(verdict.confidence).toBeGreaterThanOrEqual(RULE_CONFIDENT);
    expect(verdict.followUp).toBeUndefined();
  });
  it('「结束这个任务，你来直接做」/「停掉，不用子智能体自己写」→ cancel + followUp（整句带回）', () => {
    for (const message of ['结束这个任务，我们不使用子智能体，你来直接做。', '停掉，不用子智能体自己写']) {
      const verdict = judgeByRules({ tasks: [PAGE], recent: [], message });
      expect(verdict, message).toMatchObject({ decision: { route: 'cancel', taskId: PAGE.id }, rule: 'cancel', followUp: message.trim() });
      expect(verdict.confidence, message).toBeGreaterThanOrEqual(RULE_CONFIDENT);
      expect(verdict.decision, message).not.toHaveProperty('additionalTaskIds');
    }
  });
  it('普通取消短句两项都不带', () => {
    const verdict = judgeByRules({ tasks: [WEATHER], recent: [], message: '算了不用查了' });
    expect(verdict.decision).toEqual({ route: 'cancel', taskId: WEATHER.id });
    expect(verdict.decision).not.toHaveProperty('additionalTaskIds');
    expect(verdict.followUp).toBeUndefined();
  });
});

describe('整栈：取消全部 / 取消后按接续要求另开（真实 bridge + brain）', () => {
  it('「取消所有的任务」：两个活任务都停，三个调用各闭合一次', async () => {
    const router = new RouterStub(() => json({ route: 'new' }));
    const h = await createHarness({ router });
    h.delegate('a', { message: '查一下北京明天的天气' });
    h.delegate('b', { message: '顺便帮我把会议纪要整理一下' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    h.delegate('stop', { message: '取消所有的任务呗' });
    await vi.waitFor(() => {
      expect(h.resultOf('a')).toBeDefined();
      expect(h.resultOf('b')).toBeDefined();
      expect(h.resultOf('stop')).toBeDefined();
    });
    // 口头取消（reason=voice）：原调用回填「好，「<任务>」已经停了」（停止按钮才是 TASK_CANCELLED_BACKFILL_NOTICE）
    // 「取消所有」这次调用挂到判定出的那个任务（最新的 b）上：b 的原调用被更新的调用顶替、静默闭合，取消确认由「stop」说；a 自己说
    expect(h.resultOf('a')).toContain('已经停了');
    expect(h.resultOf('b')).toBe(brainPlugin.PIPE_IGNORE_ACK);
    expect(h.resultOf('stop')).toContain('已经停了');
    expect(h.ctx.brain.list().every((task) => task.status === 'cancelling' || task.status === 'cancelled')).toBe(true);
    expect(h.ctx.brain.list().every((task) => task.cancelReason === 'voice')).toBe(true);
    expectEachClosedOnce(h, ['a', 'b', 'stop']);
  });

  it('「结束这个任务，你来直接做」：原任务停掉，按「原需求 + 追加要求」另开新任务，这次调用由新任务的结论闭合', async () => {
    const router = new RouterStub(() => json({ route: 'new' }));
    const h = await createHarness({ router });
    h.delegate('a', { message: '帮我写个抽奖页面' });
    const first = h.ctx.brain.list()[0]!;
    h.delegate('redo', { message: '结束这个任务，不用子智能体，你来直接做' });
    await vi.waitFor(() => expect(h.resultOf('a')).toContain('已经停了'));
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    const fresh = h.ctx.brain.list().find((task) => task.id !== first.id)!;
    expect(fresh.request).toContain('帮我写个抽奖页面');
    expect(fresh.request).toContain('【用户追加要求】结束这个任务，不用子智能体，你来直接做');
    expect(h.ctx.brain.observe(first.id)?.cancelReason).toBe('voice');
    await vi.waitFor(() => expect(h.llm.indexOf('【用户追加要求】')).toBeGreaterThanOrEqual(0));
    // 结论说「已在浏览器打开」但本任务从没调过 open_path：「说做了没做」守卫补一轮，而不是把假话回给用户
    const before = h.llm.requests.length;
    h.llm.release(final('抽奖页面写好了，已在浏览器打开'), h.llm.indexOf('【用户追加要求】'));
    await vi.waitFor(() => expect(h.llm.requests.length).toBe(before + 1));
    const nudged = h.llm.requests[before]!;
    expect(nudged[nudged.length - 1]?.content).toContain(CLAIMED_ACTION_NUDGE_PREFIX);
    expect(nudged[nudged.length - 1]?.content).toContain('open_path');
    expect(h.resultOf('redo')).toBeUndefined();
    h.llm.release(final('抽奖页面写好了，文件在工作区里，还没有打开'));
    await vi.waitFor(() => expect(h.resultOf('redo')).toContain('抽奖页面写好了'));
    expectEachClosedOnce(h, ['a', 'redo']);
  });
});

describe('定位兜底（withLocationFallback）', () => {
  it('granted 原样；拿不到位置且配置了默认城市 → fallback_location + 如实说明；没配置 → 原样', () => {
    const granted = { type: 'client.location.result' as const, requestId: 'loc_1', status: 'granted' as const, latitude: 31.2, longitude: 121.4 };
    expect(withLocationFallback(granted, '北京')).toBe(granted);
    const timeout = { type: 'client.location.result' as const, requestId: 'loc_2', status: 'timeout' as const, message: '浏览器定位请求超时。' };
    const fallen = withLocationFallback(timeout, ' 北京 ');
    expect(fallen).toMatchObject({ status: 'timeout', fallback_location: '北京' });
    expect(fallen.note).toContain('默认城市');
    expect(fallen.note).toContain('不是实时定位');
    expect(withLocationFallback(timeout, '')).toBe(timeout);
    expect(withLocationFallback(timeout, undefined)).toBe(timeout);
  });
});
