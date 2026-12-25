/**
 * 停止相关小件的静态渲染（纯 Node，renderToStaticMarkup）：cancelling 徽章「正在停止…」、停止区三态
 * （可停止=停止钮 / cancelling=禁用态 / 终态=不渲染）、停止原因副文案、「已打断」标签；六语停止文案齐全。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

// 组件依赖链上的 store 载入时会碰 window（dev 调试口）：载入前摆一个最小的 window（vi.hoisted 先于 import 执行）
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

import { DelegationStatusBadge, DelegationStopButton } from '../src/components/workspace/DelegationBubbles';
import { InterruptedTag } from '../src/components/workspace/InterruptedTag';
import { TaskStopNote } from '../src/components/workspace/TaskStopParts';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

// 静态渲染读的是语言 store 的初始态（useSyncExternalStore 的服务端快照）：期望文案按同一语言取，不写死某种语言
const chat = getMessages(useLocaleStore.getState().locale).chat;

describe('停止小件渲染', () => {
  it('cancelling 徽章写「正在停止…」，沿用处理中（running）色义', () => {
    const html = render(<DelegationStatusBadge status="cancelling" />);
    expect(html).toContain(chat.taskCard.status.cancelling);
    expect(html).toContain('ant-tag-processing');
  });

  it('停止区：可停止=停止钮；cancelling=禁用态「正在停止…」；终态不渲染', () => {
    const running = render(<DelegationStopButton delegationId="d1" status="running" />);
    expect(running).toContain(`aria-label="${chat.taskStop.stopTaskAria('d1')}"`);
    expect(running).not.toContain('disabled');
    const cancelling = render(<DelegationStopButton delegationId="d1" status="cancelling" />);
    expect(cancelling).toContain(`aria-label="${chat.taskStop.cancelling}"`);
    expect(cancelling).toContain('disabled');
    expect(cancelling).not.toContain(chat.taskStop.stopTaskAria('d1'));
    expect(render(<DelegationStopButton delegationId="d1" status="cancelled" />)).toBe('');
  });

  it('停止原因副文案：原因 · 前台已不再等待 · 停得太久；无可说时不渲染', () => {
    const html = render(<TaskStopNote cancelReason="session_end" frontDetached slow />);
    expect(html).toContain([chat.taskStop.reasons.session_end, chat.taskStop.frontDetached, chat.taskStop.cancellingSlow].join(' · '));
    expect(render(<TaskStopNote frontDetached={false} />)).toBe('');
  });

  it('「已打断」小标签', () => {
    expect(render(<InterruptedTag />)).toContain(chat.transcript.interrupted);
  });
});

describe('子任务文案六语', () => {
  it('标签 / 所属父任务 / 计数各语言都有，且不是中文原文', () => {
    const zh = getMessages('zh-CN').chat.subtasks;
    expect(zh.tag).toBe('子任务');
    expect(zh.count(2, 3)).toBe('子任务 2/3');
    for (const locale of ['en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const words = getMessages(locale).chat.subtasks;
      expect(words.tag).not.toBe(zh.tag);
      expect(words.parent).not.toBe(zh.parent);
      expect(words.count(2, 3)).toContain('2/3');
      expect(words.expand(3)).toContain('3');
    }
  });
});

describe('停止文案六语', () => {
  it('zh-CN 基准与各语言都有「正在停止…」与六种停止原因', () => {
    expect(getMessages('zh-CN').chat.taskStop.cancelling).toBe('正在停止…');
    expect(getMessages('zh-CN').chat.taskStop.confirmDetail).toContain('后台任务已取消。');
    for (const locale of ['en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const words = getMessages(locale).chat.taskStop;
      expect(words.cancelling).not.toBe(getMessages('zh-CN').chat.taskStop.cancelling);
      expect(Object.keys(words.reasons).sort()).toEqual(['model_abort', 'restart', 'session_end', 'timeout', 'user_stop', 'voice']);
    }
  });
});
