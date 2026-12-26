/**
 * 子智能体子行（components/agent-runs/AgentRunRow）静态渲染（纯 Node，renderToStaticMarkup）：
 * 显示名 + 「子智能体」、第 N 轮委派、状态与用时、正在哪个工具、工具调用数、排队 / 等待文案；panel 变体出状态徽章；
 * 旧行 / 另一实例（没有 origin / stats）照样渲染不炸；六语各渲染一次（文案跟语言走，不写死）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRunSummary } from '@cpmo/protocol';

// 组件依赖链上的 store 载入时会碰 window：载入前摆一个最小的 window（vi.hoisted 先于 import 执行）
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { AgentRunRow } from '../src/components/agent-runs/AgentRunRow';
import { AgentRunStatusTag } from '../src/components/agent-runs/AgentRunStatusTag';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const LOCALES: readonly Locale[] = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'];

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

/** 静态渲染会把文本里的 ' " & 转成实体（法语 « d'outil »）：期望串按同样规则转一下再比。 */
function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function run(overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return {
    runId: 'ar_1a2b3c4d',
    profile: 'claude',
    label: 'Claude Code',
    status: 'running',
    task: '整理 docs 目录并生成索引',
    taskId: 't-1',
    createdAt: 1_000,
    startedAt: 2_000,
    origin: { iteration: 3, toolCallId: 'call_1' },
    stats: { toolCalls: 12, toolErrors: 0, notes: 7 },
    currentTool: 'Edit docs/index.md',
    progressText: '目录里有 14 个文件',
    ...overrides,
  };
}

describe('AgentRunRow（card）', () => {
  for (const locale of LOCALES) {
    it(`${locale}：运行中子行 = 显示名 + 子智能体 · 第 3 轮委派 · 运行中 用时 · 正在 Edit · 12 次工具调用`, () => {
      seedStore(useLocaleStore, { preference: locale, locale });
      const words = getMessages(locale).chat.agentRuns;
      const html = render(<AgentRunRow run={run()} now={2_000 + 133_000} />);
      expect(html).toContain(esc(words.row('Claude Code')));
      expect(html).toContain(esc(words.delegatedRound(3)));
      expect(html).toContain(esc(words.status.running));
      expect(html).toContain(esc(words.current('Edit docs/index.md')));
      expect(html).toContain(esc(words.toolCalls(12)));
      expect(html).toContain(esc(getMessages(locale).common.duration.minutes(2)));
      expect(html).toContain('data-status="running"');
      expect(html).toContain(`aria-label="${esc(words.expand)}"`);
      expect(html).not.toContain('undefined');
    });
  }

  it('排队中：排队：前面 1 个；等待授权：等你批准：…；提问：等你回答：…', () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const words = getMessages('zh-CN').chat.agentRuns;
    const queued = render(<AgentRunRow run={run({ status: 'queued', startedAt: undefined, queueAhead: 1, currentTool: undefined })} />);
    expect(queued).toContain(esc(words.queueAhead(1)));
    expect(queued).toContain(esc(words.status.queued));
    expect(queued).not.toContain(esc(words.current('Edit docs/index.md')));
    const approval = render(<AgentRunRow run={run({ waiting: { kind: 'approval', text: 'Bash npm test', since: 1 } })} />);
    expect(approval).toContain(esc(words.waiting.approval('Bash npm test')));
    const question = render(<AgentRunRow run={run({ waiting: { kind: 'question', text: '用哪个库？', since: 1 } })} />);
    expect(question).toContain(esc(words.waiting.question('用哪个库？')));
  });

  it('已完成：状态 + 用时 + 结果摘要；失败：原因；旧行 / 另一实例没有 origin / stats 也渲染', () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const words = getMessages('zh-CN').chat.agentRuns;
    const done = render(<AgentRunRow run={run({ status: 'succeeded', endedAt: 50_000, durationMs: 48_000, currentTool: undefined, resultSummary: '已生成 3 个文件' })} />);
    expect(done).toContain(esc(words.status.succeeded));
    expect(done).toContain('已生成 3 个文件');
    expect(done).toContain(esc(getMessages('zh-CN').common.duration.seconds(48)));
    expect(done).not.toContain(esc(words.current('Edit docs/index.md')));
    const failed = render(<AgentRunRow run={run({ status: 'timeout', durationMs: 182_000, currentTool: undefined, error: '子智能体超时（7200 秒）' })} />);
    expect(failed).toContain(esc(words.status.timeout));
    expect(failed).toContain('子智能体超时（7200 秒）');
    const legacy = render(<AgentRunRow run={{ runId: 'run_old', profile: 'codex', label: 'Codex', status: 'failed', task: '', taskId: 't-old', createdAt: 1, legacy: true, error: '退出码 1' }} />);
    expect(legacy).toContain(esc(words.row('Codex')));
    expect(legacy).toContain('退出码 1');
    expect(legacy).not.toContain('第 ');
    expect(legacy).not.toContain('undefined');
  });
});

describe('AgentRunRow（panel）与状态徽章', () => {
  it('panel：状态徽章 + 显示名 + 用时 + 详情 + 工具数；另一实例附说明', () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const words = getMessages('zh-CN').chat.agentRuns;
    const html = render(<AgentRunRow variant="panel" run={run()} now={2_000 + 133_000} onOpen={() => undefined} />);
    expect(html).toContain('ant-tag-processing');
    expect(html).toContain(esc(words.status.running));
    expect(html).toContain('Claude Code');
    expect(html).toContain(esc(words.current('Edit docs/index.md')));
    expect(html).toContain(esc(words.toolCalls(12)));
    expect(html).toContain('role="button"');
    const other = render(<AgentRunRow variant="panel" run={run({ otherInstance: true })} />);
    expect(other).toContain(esc(words.otherInstance));
  });

  it('七态徽章六语都有文案；timeout 归失败红、cancelled 归停止灰', () => {
    for (const locale of LOCALES) {
      seedStore(useLocaleStore, { preference: locale, locale });
      const words = getMessages(locale).chat.agentRuns;
      for (const status of ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout', 'interrupted'] as const) {
        expect(render(<AgentRunStatusTag status={status} />)).toContain(words.status[status]);
      }
    }
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    expect(render(<AgentRunStatusTag status="timeout" />)).toContain('ant-tag-red');
    expect(render(<AgentRunStatusTag status="cancelled" />)).not.toContain('ant-tag-red');
  });
});
