/**
 * 后台任务中间消息的新类别（components/workspace/taskEvents.ts + TaskEventView.tsx + 活动流）：
 * - 词表：progress / tool_call / tool_result / control / assistant / thinking / subagent / question / answer，
 *   未知类别不炸、原样显示类别名；
 * - 思考（thinking）默认折叠、弱化：只露「思考 · N 字」与一行预览，点开才看全文；
 * - 工具调用 / 结果原样保留（不当 Markdown），其余按 Markdown；自带卡片随行渲染；
 * - 活动流紧凑行、wire 回灌（hydrate）同样认新类别；
 * - 对话页任务卡：带 tool.runId 的 subagent 行折进子智能体子行，不再单独成步（components/agent-runs/agentRunText.foldAgentRunSteps）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrainTaskMessage, WireEventRecord } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { TASK_EVENT_KINDS, isTaskEventKind, taskEventLabel, taskEventStyle } from '../src/components/workspace/taskEvents';
import { TaskEventBody, TaskEventKindPill, ThinkFold } from '../src/components/workspace/TaskEventView';
import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { rebuildDelegationMessages } from '../src/store/hydrate';
import { foldAgentRunSteps } from '../src/components/agent-runs/agentRunText';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity;

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

const msg = (seq: number, kind: string, content: string, extra: Partial<BrainTaskMessage> = {}): BrainTaskMessage =>
  ({ seq, taskId: 't-1', role: 'assistant', kind: kind as BrainTaskMessage['kind'], content, iteration: 1, ts: 1_000 + seq, ...extra }) as BrainTaskMessage;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('类别词表与口径', () => {
  it('九个已知类别；未知类别不算已知', () => {
    expect(TASK_EVENT_KINDS).toEqual(['progress', 'tool_call', 'tool_result', 'control', 'assistant', 'thinking', 'subagent', 'question', 'answer']);
    for (const kind of TASK_EVENT_KINDS) expect(isTaskEventKind(kind)).toBe(true);
    expect(isTaskEventKind('mystery')).toBe(false);
    expect(isTaskEventKind(undefined)).toBe(false);
  });

  it('思考默认折叠；工具调用 / 结果原样；其余 Markdown；未知类别中性原样', () => {
    expect(taskEventStyle('thinking')).toMatchObject({ folded: true, tone: 'weak' });
    expect(taskEventStyle('tool_call')).toMatchObject({ markdown: false, folded: false });
    expect(taskEventStyle('tool_result')).toMatchObject({ markdown: false });
    for (const kind of ['progress', 'control', 'assistant', 'subagent', 'question', 'answer']) expect(taskEventStyle(kind).markdown).toBe(true);
    expect(taskEventStyle('mystery')).toEqual({ tone: 'neutral', markdown: false, folded: false });
  });

  it('徽标文案：已知类别取文案包，未知类别原样', () => {
    expect(taskEventLabel('subagent', zh.taskKinds)).toBe('子智能体');
    expect(taskEventLabel('mystery', zh.taskKinds)).toBe('mystery');
  });
});

describe('TaskEventKindPill / TaskEventBody', () => {
  it('每个类别都有徽标文案（六语都非空）', () => {
    for (const kind of TASK_EVENT_KINDS) {
      expect(render(<TaskEventKindPill kind={kind} />)).toContain(`>${zh.taskKinds[kind]}<`);
    }
    for (const locale of ['en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const labels = getMessages(locale).activity.taskKinds;
      for (const kind of TASK_EVENT_KINDS) expect(labels[kind].trim()).not.toBe('');
    }
    expect(render(<TaskEventKindPill kind="mystery" />)).toContain('>mystery<');
  });

  it('英文界面：徽标跟着语言走', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    expect(render(<TaskEventKindPill kind="tool_call" />)).toContain('>Tool call<');
  });

  it('思考：折叠态只露字数与一行预览，全文不进 DOM 的展开区；任务行前面已有徽标，不再重复「思考」字样', () => {
    const text = '先查一下日程。\n然后对比两个时间段，挑出冲突最少的那个。'.repeat(8);
    const html = render(<TaskEventBody event={msg(1, 'thinking', text)} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`aria-label="${zh.think.expand}"`);
    expect(html).not.toContain(`<span>${zh.think.label}</span>`);
    expect(render(<ThinkFold text={text} />)).toContain(`<span>${zh.think.label}</span>`);
    expect(html).toContain(zh.think.chars(text.length));
    // 预览压成一行并截断（不含换行）
    expect(html).toContain('先查一下日程。 然后对比两个时间段');
    expect(html).not.toContain(text);
  });

  it('实时思考：标签换「思考中…」；可默认展开并带打字光标', () => {
    const html = render(<ThinkFold text="正在想" live defaultOpen />);
    expect(html).toContain(zh.think.live);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('cpm-typing-caret');
  });

  it('工具调用原样保留（不解析 Markdown）；回答按 Markdown；自带卡片随行渲染', () => {
    const call = render(<TaskEventBody event={msg(2, 'tool_call', '[web_search] {"query": "**北京** 天气"}')} />);
    expect(call).toContain('**北京**');
    const answer = render(<TaskEventBody event={msg(3, 'answer', '选 **周三**')} />);
    expect(answer).toContain('<strong>周三</strong>');
    const withCard = render(<TaskEventBody event={msg(4, 'tool_result', '[web_search] 3 条', { card: { type: 'text', title: '搜索结果卡', lines: ['三条命中'], emoji: null, tone: null } as never })} />);
    expect(withCard).toContain('搜索结果卡');
  });
});

describe('活动流过程组与回灌认新类别', () => {
  it('ActivityStream：新类别的中间消息收进过程组、展开体一行一步，不炸', () => {
    const html = render(
      <ActivityStream
        transcript={[]}
        delegationEvents={[]}
        delegationMessages={{ 't-1': [msg(1, 'tool_call', '[calendar] 查日程'), msg(2, 'subagent', '子 Agent 汇报：三个空档'), msg(3, 'thinking', '内部推理'), msg(4, 'mystery', '未知类别的内容')] }}
        delegations={[]}
        interrupts={[]}
      />,
    );
    // 没有状态也没有终态：按进行中处理，流尾自动展开
    expect(html).toContain('cpm-process-group');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain(`>${zh.taskKinds.tool_call}</b>`);
    expect(html).toContain(`>${zh.taskKinds.subagent}</b>`);
    expect(html).toContain(`>${zh.taskKinds.thinking}</b>`);
    expect(html).toContain('>mystery</b>');
    expect(html).toContain('子 Agent 汇报：三个空档');
  });

  it('hydrate：wire delegation.message 的新类别保留（以前只认三种，其余整条丢弃）', () => {
    const row = (ordinal: number, kind: string): WireEventRecord => ({
      sessionId: 'interaction-1',
      generation: 1,
      ordinal,
      direction: 'down',
      eventType: 'delegation.message',
      eventJson: JSON.stringify({ type: 'delegation.message', delegationId: 't-1', seq: ordinal, role: 'assistant', kind, content: `c${ordinal}`, iteration: 1, ts: ordinal }),
      sizeBytes: 10,
      createdAt: ordinal,
    });
    const rebuilt = rebuildDelegationMessages([row(1, 'progress'), row(2, 'tool_call'), row(3, 'thinking'), row(4, 'answer'), row(5, '')]);
    expect(rebuilt['t-1']?.map((item) => item.kind)).toEqual(['progress', 'tool_call', 'thinking', 'answer']);
  });
});

describe('任务卡步骤折叠：子智能体进度进子行', () => {
  it('带 tool.runId 的 subagent 行从步骤里折掉；没有 runId 的旧 subagent 行与 run_agent 的 tool_call / tool_result 照旧', () => {
    const steps: BrainTaskMessage[] = [
      msg(1, 'tool_call', 'run_agent {"task":"整理 docs"}', { tool: { name: 'run_agent', callId: 'call_1' } }),
      msg(2, 'subagent', '[子 Agent claude] 开始：Claude Code（acp）', { tool: { name: 'run_agent', runId: 'ar_1a2b3c4d' } }),
      msg(3, 'subagent', '[子 Agent claude] 调用 Read：docs/README.md', { tool: { name: 'run_agent', runId: 'ar_1a2b3c4d' } }),
      msg(4, 'subagent', '[子 Agent codex] 旧消息，没有 runId'),
      msg(5, 'tool_result', '[run_agent] 子智能体 claude 完成', { tool: { name: 'run_agent', callId: 'call_1' } }),
    ];
    expect(foldAgentRunSteps(steps).map((step) => step.seq)).toEqual([1, 4, 5]);
    expect(foldAgentRunSteps([])).toEqual([]);
  });
});
