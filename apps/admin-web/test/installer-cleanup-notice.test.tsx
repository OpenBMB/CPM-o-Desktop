/**
 * 安装包善后提示（components/InstallerCleanupNotice）与 utils/formatBytes：
 * - 正文静态标记含安装包文件名（只取路径最后一段）与格式化后的大小、「记住选择」勾选、[保留] [删除]；size 为 null 时不带括号；
 * - 按钮回调带上勾选状态：勾选态在 InstallerCleanupNoticeBody 的 useState 里，无状态的 InstallerCleanupNoticeView
 *   直接调函数拿元素树点按钮，remember 原样传给 onKeep / onDelete；提交中另一个按钮禁用；
 * - 六语文案形状可取（函数 / 字串类型，带参文案含参数；全量同构由 i18n-parity 管）；
 * - formatBytes：取整 / 一位小数 / 非正数口径。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记，纯视图直接调函数拿元素树点按钮。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button, Checkbox } from 'antd';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 本仓前端测试没有 DOM：语言 store 载入时就碰 window——先摆一个最小的 window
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

import { InstallerCleanupNoticeBody, InstallerCleanupNoticeView, installerFileName } from '../src/components/InstallerCleanupNotice';
import type { AppPendingInstaller } from '../src/api/app';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { formatBytes } from '../src/utils/formatBytes';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').shell.installerCleanup;
const LOCALES: readonly Locale[] = ['zh-CN', 'en', 'fr', 'pt-BR', 'ja', 'ko', 'ru'];

const PENDING: AppPendingInstaller = {
  file: '/Users/me/Downloads/CPM-Harness-0.2.24-arm64.dmg',
  version: '0.2.24',
  size: 83_980_000,
  mode: 'auto',
  at: '2026-10-12T12:00:00.000Z',
};

/** 元素树里按谓词找（只展开宿主元素 / props 里的 children，不渲染组件内部）。 */
function find(node: ReactNode, predicate: (element: ReactElement) => boolean): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  return find((node.props as { children?: ReactNode }).children, predicate);
}

type ButtonElement = ReactElement<{ onClick: () => void; type?: string; loading?: boolean; disabled?: boolean }>;

/** 纯视图直接调函数拿元素树：主按钮是「删除」，另一颗是「保留」。 */
function buttons(view: ReactElement): { keep: ButtonElement; del: ButtonElement } {
  const del = find(view, (element) => element.type === Button && (element.props as { type?: string }).type === 'primary') as ButtonElement | undefined;
  const keep = find(view, (element) => element.type === Button && (element.props as { type?: string }).type !== 'primary') as ButtonElement | undefined;
  if (del === undefined || keep === undefined) throw new Error('buttons not found');
  return { keep, del };
}

function renderView(overrides: Partial<React.ComponentProps<typeof InstallerCleanupNoticeView>> = {}): ReactElement {
  return InstallerCleanupNoticeView({
    pending: PENDING,
    words: zh,
    remember: false,
    onRememberChange: () => undefined,
    busy: null,
    onKeep: () => undefined,
    onDelete: () => undefined,
    ...overrides,
  });
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('installerFileName', () => {
  it('取路径最后一段；没有斜杠就是原串', () => {
    expect(installerFileName(PENDING.file)).toBe('CPM-Harness-0.2.24-arm64.dmg');
    expect(installerFileName('CPM-Harness.dmg')).toBe('CPM-Harness.dmg');
  });
});

describe('InstallerCleanupNoticeBody（静态标记）', () => {
  it('正文含文件名与格式化后的大小、「记住选择」勾选、[保留] [删除]；主按钮是删除', () => {
    const html = renderToStaticMarkup(<InstallerCleanupNoticeBody pending={PENDING} words={zh} onKeep={() => undefined} onDelete={() => undefined} />);
    expect(html).toContain('安装包 CPM-Harness-0.2.24-arm64.dmg（80.1 MB）还留在「下载」文件夹里，要删除吗？');
    expect(html).not.toContain('/Users/me/Downloads');
    expect(html).toContain(zh.remember);
    expect(html).toContain(`>${zh.keep}</span>`);
    expect(html).toContain(`>${zh.delete}</span>`);
    expect(html).toContain('ant-btn-primary');
    // 初始没勾选
    expect(html).not.toContain('ant-checkbox-checked');
  });

  it('size 为 null：不带括号', () => {
    const html = renderToStaticMarkup(
      <InstallerCleanupNoticeBody pending={{ ...PENDING, size: null }} words={zh} onKeep={() => undefined} onDelete={() => undefined} />,
    );
    expect(html).toContain('安装包 CPM-Harness-0.2.24-arm64.dmg还留在「下载」文件夹里，要删除吗？');
    expect(html).not.toContain('（）');
  });
});

describe('InstallerCleanupNoticeView（元素树点按钮）', () => {
  it('没勾「记住」：onKeep / onDelete 拿到 false', () => {
    const onKeep = vi.fn();
    const onDelete = vi.fn();
    const { keep, del } = buttons(renderView({ onKeep, onDelete }));
    keep.props.onClick();
    del.props.onClick();
    expect(onKeep).toHaveBeenCalledWith(false);
    expect(onDelete).toHaveBeenCalledWith(false);
  });

  it('勾了「记住」：回调拿到 true；勾选框本身反映 remember 并把变化交给 onRememberChange', () => {
    const onKeep = vi.fn();
    const onDelete = vi.fn();
    const onRememberChange = vi.fn();
    const view = renderView({ remember: true, onRememberChange, onKeep, onDelete });
    const { keep, del } = buttons(view);
    del.props.onClick();
    keep.props.onClick();
    expect(onDelete).toHaveBeenCalledWith(true);
    expect(onKeep).toHaveBeenCalledWith(true);
    const checkbox = find(view, (element) => element.type === Checkbox) as ReactElement<{ checked: boolean; onChange: (event: { target: { checked: boolean } }) => void }>;
    expect(checkbox.props.checked).toBe(true);
    checkbox.props.onChange({ target: { checked: false } });
    expect(onRememberChange).toHaveBeenCalledWith(false);
  });

  it('提交中：点的那颗转圈、另一颗禁用，勾选框也禁用', () => {
    const { keep, del } = buttons(renderView({ busy: 'delete' }));
    expect(del.props.loading).toBe(true);
    expect(keep.props.disabled).toBe(true);
    const idle = buttons(renderView({ busy: 'keep' }));
    expect(idle.keep.props.loading).toBe(true);
    expect(idle.del.props.disabled).toBe(true);
    const html = renderToStaticMarkup(renderView({ busy: 'keep' }));
    expect(html).toContain('ant-checkbox-disabled');
  });
});

describe('六语文案形状', () => {
  it('shell.installerCleanup 与 about.update.cleanup 每种语言都可取：带参文案含参数，字串非空', () => {
    for (const locale of LOCALES) {
      const m = getMessages(locale);
      const words = m.shell.installerCleanup;
      expect(words.updated('0.2.24'), locale).toContain('0.2.24');
      const leftover = words.leftover('x.dmg', '80.1 MB');
      expect(leftover, locale).toContain('x.dmg');
      expect(leftover, locale).toContain('80.1 MB');
      expect(words.leftover('x.dmg', ''), locale).not.toContain('80.1 MB');
      expect(words.deleted('x.dmg'), locale).toContain('x.dmg');
      expect(words.notDeleted('x.dmg'), locale).toContain('x.dmg');
      expect(words.failed('boom'), locale).toContain('boom');
      for (const key of ['remember', 'keep', 'delete'] as const) expect(words[key].length, `${locale}.${key}`).toBeGreaterThan(0);
      const pref = m.about.update.cleanup;
      for (const key of ['label', 'ask', 'delete', 'keep', 'hint'] as const) expect(pref[key].length, `${locale}.${key}`).toBeGreaterThan(0);
      expect(pref.saveFailed('boom'), locale).toContain('boom');
    }
  });
});

describe('formatBytes', () => {
  it('B 取整、KB/MB/GB 一位小数、≥100 取整；非正数 / 非有限值为 0 B', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(100 * 1024)).toBe('100 KB');
    expect(formatBytes(83_980_000)).toBe('80.1 MB');
    expect(formatBytes(2.5 * 1024 ** 3)).toBe('2.5 GB');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});
