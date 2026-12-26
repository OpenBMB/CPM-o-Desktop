/**
 * 子智能体运行抽屉正文（components/agent-runs/AgentRunDrawer 的 AgentRunDetailBody）静态渲染：
 * 字段网格（档位 / 模式 / 策略 / 委派回合 + 由谁委派 / 工作目录 / CLI 会话 + 续接提示 / 用量 / 日志 / 停止方）、在等用户、
 * 进度时间线、结果、错误；运行中出「停止该子智能体」、另一实例禁用并说明、已结束不出按钮；旧行只有最少字段也不炸；六语文案跟语言走。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRunDetail } from '@cpmo/protocol';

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

import { AgentRunDetailBody } from '../src/components/agent-runs/AgentRunDrawer';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function detail(overrides: Partial<AgentRunDetail> = {}): AgentRunDetail {
  return {
    runId: 'ar_1a2b3c4d',
    profile: 'claude',
    label: 'Claude Code',
    driver: 'claude',
    mode: 'acp',
    status: 'running',
    task: '整理 docs 目录并生成索引',
    taskId: 't-1',
    taskRequest: '整理 docs',
    createdAt: 1_000,
    startedAt: 2_000,
    origin: { iteration: 3, toolCallId: 'call_1' },
    stats: { toolCalls: 12, toolErrors: 1, notes: 7 },
    currentTool: 'Edit docs/index.md',
    policy: 'workspace-auto',
    taskText: '把 docs 目录整理成索引，输出 index.md',
    timeline: [
      { at: 3_000, text: '开始：Claude Code（acp）' },
      { at: 4_000, text: '调用 Read：docs/README.md' },
    ],
    workdir: '.',
    workdirAbs: '/tmp/ws/t-1',
    logPath: '/tmp/ws/t-1/.cpm-agent/ar_1a2b3c4d.jsonl',
    agentSessionId: 'sess-new-1',
    waitingAll: [{ kind: 'approval', text: 'Bash npm test', since: 5_000, promptId: 'p1' }],
    usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.0123 },
    ...overrides,
  };
}

describe('AgentRunDetailBody', () => {
  it('运行中：全部字段 + 在等用户 + 时间线 + 停止按钮（zh-CN）', () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const words = getMessages('zh-CN').chat.agentRuns;
    const html = render(<AgentRunDetailBody run={detail()} now={2_000 + 133_000} onStop={() => undefined} />);
    expect(html).toContain(words.status.running);
    expect(html).toContain(getMessages('zh-CN').common.duration.minutes(2));
    expect(html).toContain(`${words.fields.profile}</span>`);
    expect(html).toContain('claude');
    expect(html).toContain(`${words.fields.mode} acp`);
    expect(html).toContain('workspace-auto');
    expect(html).toContain(`${words.delegatedRound(3)} · ${words.delegatedBy('整理 docs')}`);
    expect(html).toContain('/tmp/ws/t-1');
    expect(html).toContain('sess-new-1');
    expect(html).toContain(words.resumeHint);
    expect(html).toContain(`${words.toolCalls(12)}（${words.toolErrors(1)}）`);
    expect(html).toContain('in 100 · out 20 · $0.0123');
    expect(html).toContain('ar_1a2b3c4d.jsonl');
    expect(html).toContain(words.waiting.approval('Bash npm test'));
    expect(html).toContain('调用 Read：docs/README.md');
    expect(html).toContain('把 docs 目录整理成索引');
    expect(html).toContain(`aria-label="${words.stop}"`);
    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain('undefined');
  });

  it('另一实例：停止按钮禁用并说明；已结束：不出按钮，出结果 / 停止方；失败：出错误', () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const words = getMessages('zh-CN').chat.agentRuns;
    const other = render(<AgentRunDetailBody run={detail({ otherInstance: true, waitingAll: undefined })} now={3_000} onStop={() => undefined} />);
    expect(other).toContain(words.otherInstance);
    expect(other).toContain('disabled=""');
    const done = render(
      <AgentRunDetailBody
        run={detail({ status: 'cancelled', endedAt: 50_000, durationMs: 48_000, waitingAll: undefined, resultText: '## 完成\\n已生成 **3** 个文件', cancel: { by: '管理界面', reason: '用户点了停止', at: 50_000 } })}
        now={99_000}
        onStop={() => undefined}
      />,
    );
    expect(done).toContain(words.status.cancelled);
    expect(done).toContain(getMessages('zh-CN').common.duration.seconds(48));
    expect(done).not.toContain(`aria-label="${words.stop}"`);
    expect(done).toContain('管理界面');
    expect(done).toContain('用户点了停止');
    expect(done).toContain(`${words.fields.result}</div>`);
    const failed = render(<AgentRunDetailBody run={detail({ status: 'timeout', waitingAll: undefined, error: '子智能体超时（7200 秒）' })} now={3_000} />);
    expect(failed).toContain(words.status.timeout);
    expect(failed).toContain('子智能体超时（7200 秒）');
  });

  it('旧行：只有最少字段也渲染（旧版记录标签、无进度）；六语都能渲染', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as Locale[]) {
      seedStore(useLocaleStore, { preference: locale, locale });
      const words = getMessages(locale).chat.agentRuns;
      const legacy = render(<AgentRunDetailBody run={{ runId: 'run_old', profile: 'codex', label: 'Codex', status: 'failed', task: '', taskId: 't-old', createdAt: 1, legacy: true, timeline: [], error: '退出码 1' }} now={2} />);
      expect(legacy).toContain(esc(words.legacy));
      expect(legacy).toContain(esc(words.noProgress));
      expect(legacy).toContain(esc(words.status.failed));
      expect(legacy).not.toContain('undefined');
      const full = render(<AgentRunDetailBody run={detail()} now={3_000} onStop={() => undefined} />);
      expect(full).toContain(esc(words.delegatedRound(3)));
      expect(full).toContain(esc(words.waiting.approval('Bash npm test')));
      expect(full).toContain(`aria-label="${esc(words.stop)}"`);
    }
  });
});
