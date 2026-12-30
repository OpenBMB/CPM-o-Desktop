/**
 * memory_l2 类别名（utils/memoryKinds + i18n memory.kinds）：记忆页 L2「类别」列与成果页卡片标签 / 筛选用同一份本地化文案——
 * - 已知类别各语言都有名字（core 真实写入的 artifact / note / distilled，成果页的 run，演示 / 旧数据的 fact）；
 * - 旧写法 distill 按 distilled 显示；不认识的类别原样显示，也不会撞上 toString 之类的原型属性；
 * - 记忆页 L2 表、成果页卡片与筛选里不再出现英文原值。
 * 本仓前端测试没有 DOM：renderToStaticMarkup + MemoryRouter + QueryClientProvider（数据预先 setQueryData 进缓存）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import MemoryPage from '../src/pages/MemoryPage';
import ArtifactsPage from '../src/pages/ArtifactsPage';
import { getMessages } from '../src/i18n/messages';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { memoryKindLabel } from '../src/utils/memoryKinds';
import type { MemoryL2Entry } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const LOCALES: Locale[] = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'];
const zh = getMessages('zh-CN').memory.kinds;

function entry(id: string, kind: string, title: string): MemoryL2Entry {
  return { id, taskId: null, kind, title, preview: `${title}的内容`, createdAt: 1_700_000_000_000 };
}

const L2: MemoryL2Entry[] = [
  entry('l2_a', 'artifact', '降噪耳机对比'),
  entry('l2_n', 'note', '周会要点'),
  entry('l2_d', 'distilled', '用户买耳机更看重降噪'),
  entry('l2_f', 'fact', '杭州周末天气'),
  entry('l2_x', 'distill', '旧写法的提炼'),
  entry('l2_u', 'mystery_kind', '不认识的类别'),
];

function render(node: React.ReactElement, l2: MemoryL2Entry[]): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['memory'], { l1: [], l2, indexHealth: { namespace: 'default', l2Total: l2.length, ftsRows: l2.length, vecRows: l2.length, vectorEnabled: true, segmenterEnabled: true } });
  client.setQueryData(['executor', 'runs', 100], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 页面里某个 Tag 的文字（antd Tag 渲染成 <span class="ant-tag …">文字</span>）。 */
const tagTexts = (html: string): string[] => [...html.matchAll(/<span class="ant-tag[^"]*"[^>]*>([^<]*)<\/span>/g)].map((match) => match[1] as string);

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('memoryKindLabel', () => {
  it('中文：已知类别给中文名（工件 / 笔记 / 提炼 / 事实 / 命令输出）', () => {
    expect(memoryKindLabel(zh, 'artifact')).toBe('工件');
    expect(memoryKindLabel(zh, 'note')).toBe('笔记');
    expect(memoryKindLabel(zh, 'distilled')).toBe('提炼');
    expect(memoryKindLabel(zh, 'fact')).toBe('事实');
    expect(memoryKindLabel(zh, 'run')).toBe('命令输出');
  });

  it('旧写法 distill 与 distilled 同名', () => {
    for (const locale of LOCALES) {
      const labels = getMessages(locale).memory.kinds;
      expect(memoryKindLabel(labels, 'distill')).toBe(memoryKindLabel(labels, 'distilled'));
    }
  });

  it('不认识的类别原样显示；原型属性名也原样显示', () => {
    expect(memoryKindLabel(zh, 'mystery_kind')).toBe('mystery_kind');
    expect(memoryKindLabel(zh, '')).toBe('');
    expect(memoryKindLabel(zh, 'toString')).toBe('toString');
    expect(memoryKindLabel(zh, 'constructor')).toBe('constructor');
    expect(memoryKindLabel(zh, '__proto__')).toBe('__proto__');
  });

  it('每种语言都给已知类别起了名字，且不是英文原值（en 除外大小写）', () => {
    for (const locale of LOCALES) {
      const labels = getMessages(locale).memory.kinds;
      for (const kind of ['artifact', 'note', 'distilled', 'fact', 'run']) {
        const label = memoryKindLabel(labels, kind);
        expect(label, `${locale}.${kind}`).not.toBe(kind);
        expect(label.length, `${locale}.${kind}`).toBeGreaterThan(0);
      }
    }
    expect(memoryKindLabel(getMessages('en').memory.kinds, 'artifact')).toBe('Artifact');
  });
});

describe('记忆页 L2「类别」列', () => {
  it('显示本地化类别名，不出英文原值；不认识的原样', () => {
    const tags = tagTexts(render(<MemoryPage />, L2));
    for (const label of ['工件', '笔记', '提炼', '事实', 'mystery_kind']) expect(tags).toContain(label);
    for (const raw of ['artifact', 'note', 'distilled', 'distill', 'fact']) expect(tags).not.toContain(raw);
    expect(tags.filter((tag) => tag === '提炼')).toHaveLength(2);
  });

  it('切到英文：同一列跟着界面语言走', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const tags = tagTexts(render(<MemoryPage />, L2));
    for (const label of ['Artifact', 'Note', 'Distilled', 'Fact']) expect(tags).toContain(label);
  });
});

describe('成果页类别标签与筛选', () => {
  it('卡片标签与筛选项用同一份文案（工件 / 笔记 / 命令输出）', () => {
    const html = render(<ArtifactsPage />, L2);
    const tags = tagTexts(html);
    expect(tags).toContain(zh.artifact);
    expect(tags).toContain(zh.note);
    expect(html).toContain(`${zh.artifact} 1`);
    expect(html).toContain(`${zh.note} 1`);
    expect(html).toContain(`${zh.run} 0`);
  });
});
