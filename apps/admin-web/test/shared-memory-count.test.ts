/**
 * 开始页「会话选项 › 记忆空间」里共同记忆的条数（utils/sharedMemoryCount）：
 * - GET /memory 的 l2 只回最近 MEMORY_OVERVIEW_L2_LIMIT 条：没回满 = 确切条数，回满 = 只是下限；
 * - 0 条写「暂无」，不再出「0+ 条」；确切条数不带「+」；只有回满才写「N+ 条」；
 * - l2 属于 core 当前命名空间，它不是共同记忆（default）时不给条数；接口没回来也不给；
 * - 各语言同一套三态（en / fr / ru 单复数）。
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '../src/i18n/messages';
import type { MemoryL2Entry, MemoryOverview } from '../src/types/api';
import { MEMORY_OVERVIEW_L2_LIMIT, sharedMemoryCount, sharedMemoryLabel } from '../src/utils/sharedMemoryCount';

const zh = getMessages('zh-CN').start.options;

function l2(count: number): MemoryL2Entry[] {
  return Array.from({ length: count }, (_, index) => ({ id: `l2_${index}`, taskId: null, kind: 'note', title: `t${index}`, preview: '', createdAt: index }));
}

function overview(count: number, namespace?: string): Pick<MemoryOverview, 'l2' | 'indexHealth'> {
  return {
    l2: l2(count),
    ...(namespace !== undefined ? { indexHealth: { namespace, l2Total: count, ftsRows: count, vecRows: count, vectorEnabled: true, segmenterEnabled: true } } : {}),
  };
}

describe('sharedMemoryCount', () => {
  it('接口还没回来：不给条数', () => {
    expect(sharedMemoryCount(undefined)).toBeUndefined();
  });

  it('没回满：确切条数（含 0）', () => {
    expect(sharedMemoryCount(overview(0))).toEqual({ kind: 'exact', count: 0 });
    expect(sharedMemoryCount(overview(12, 'default'))).toEqual({ kind: 'exact', count: 12 });
    expect(sharedMemoryCount(overview(MEMORY_OVERVIEW_L2_LIMIT - 1))).toEqual({ kind: 'exact', count: MEMORY_OVERVIEW_L2_LIMIT - 1 });
  });

  it('回满上限：只是下限', () => {
    expect(MEMORY_OVERVIEW_L2_LIMIT).toBe(100);
    expect(sharedMemoryCount(overview(MEMORY_OVERVIEW_L2_LIMIT))).toEqual({ kind: 'atLeast', count: MEMORY_OVERVIEW_L2_LIMIT });
  });

  it('当前命名空间不是共同记忆：不给条数（免得把别的空间的数写到共同记忆头上）', () => {
    expect(sharedMemoryCount(overview(7, 'work'))).toBeUndefined();
  });
});

describe('sharedMemoryLabel', () => {
  it('中文：没数 / 暂无 / N 条 / N+ 条', () => {
    expect(sharedMemoryLabel(zh, undefined)).toBe('共同记忆');
    expect(sharedMemoryLabel(zh, { kind: 'exact', count: 0 })).toBe('共同记忆 · 暂无');
    expect(sharedMemoryLabel(zh, { kind: 'exact', count: 1 })).toBe('共同记忆 · 1 条');
    expect(sharedMemoryLabel(zh, { kind: 'exact', count: 37 })).toBe('共同记忆 · 37 条');
    expect(sharedMemoryLabel(zh, { kind: 'atLeast', count: 100 })).toBe('共同记忆 · 100+ 条');
  });

  it('不再出现「0+」', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const words = getMessages(locale).start.options;
      expect(sharedMemoryLabel(words, sharedMemoryCount(overview(0))), locale).not.toMatch(/0\+|\b0\b/);
    }
  });

  it('确切条数不带「+」，只有回满才带', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const words = getMessages(locale).start.options;
      expect(sharedMemoryLabel(words, { kind: 'exact', count: 5 }), locale).not.toContain('+');
      expect(sharedMemoryLabel(words, { kind: 'exact', count: 5 }), locale).toContain('5');
    }
    expect(sharedMemoryLabel(getMessages('ko').start.options, { kind: 'atLeast', count: 100 })).toBe('공유 메모리 · 100개 이상');
    expect(sharedMemoryLabel(getMessages('ja').start.options, { kind: 'atLeast', count: 100 })).toBe('共有メモリ · 100+ 件');
  });

  it('单复数：en / fr / ru', () => {
    const en = getMessages('en').start.options;
    expect(sharedMemoryLabel(en, { kind: 'exact', count: 1 })).toBe('Shared memory · 1 entry');
    expect(sharedMemoryLabel(en, { kind: 'exact', count: 2 })).toBe('Shared memory · 2 entries');
    expect(sharedMemoryLabel(en, { kind: 'exact', count: 0 })).toBe('Shared memory · empty');
    const fr = getMessages('fr').start.options;
    expect(sharedMemoryLabel(fr, { kind: 'exact', count: 1 })).toBe('Mémoire partagée · 1 entrée');
    expect(sharedMemoryLabel(fr, { kind: 'exact', count: 3 })).toBe('Mémoire partagée · 3 entrées');
    const ru = getMessages('ru').start.options;
    expect(sharedMemoryLabel(ru, { kind: 'exact', count: 1 })).toBe('Общая память · 1 запись');
    expect(sharedMemoryLabel(ru, { kind: 'exact', count: 3 })).toBe('Общая память · 3 записи');
    expect(sharedMemoryLabel(ru, { kind: 'exact', count: 5 })).toBe('Общая память · 5 записей');
  });
});
