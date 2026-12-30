/**
 * 文案包同构校验：每种语言的叶子键路径必须与 zh-CN 完全一致（TS 类型已强制，这里再兜运行时 + 报出具体差异），
 * 带参数的文案两边都必须是函数；回落合并不丢键。
 */
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en';
import { fr } from '../src/i18n/messages/fr';
import { ja } from '../src/i18n/messages/ja';
import { ko } from '../src/i18n/messages/ko';
import { ptBR } from '../src/i18n/messages/pt-BR';
import { ru } from '../src/i18n/messages/ru';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { getMessages, leafPaths, withFallback } from '../src/i18n/messages';

const PACKS = { en, fr, 'pt-BR': ptBR, ru, ja, ko } as const;

function leafAt(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);
}

describe('message packs', () => {
  const reference = leafPaths(zhCN).sort();

  it('zh-CN 基准至少有 common 面且无空叶子', () => {
    expect(reference.length).toBeGreaterThan(20);
    for (const path of reference) {
      const value = leafAt(zhCN, path);
      expect(typeof value === 'string' ? value !== '' : typeof value === 'function', path).toBe(true);
    }
  });

  for (const [name, pack] of Object.entries(PACKS)) {
    it(`${name} 与 zh-CN 键结构一致，函数/字串类型一致，字串非空`, () => {
      expect(leafPaths(pack).sort()).toEqual(reference);
      for (const path of reference) {
        const ours = leafAt(pack, path);
        const theirs = leafAt(zhCN, path);
        expect(typeof ours, path).toBe(typeof theirs);
        if (typeof ours === 'string') expect(ours !== '', path).toBe(true);
      }
    });
  }

  it('回落合并：目标语言缺键时补英文、再补中文，不改变已有叶子', () => {
    const merged = withFallback({ common: { save: 'Enregistrer' } }, { common: { save: 'Save', cancel: 'Cancel' }, extra: { x: 1 } });
    expect(merged).toEqual({ common: { save: 'Enregistrer', cancel: 'Cancel' }, extra: { x: 1 } });
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      expect(leafPaths(getMessages(locale)).sort()).toEqual(reference);
    }
    expect(getMessages('zh-CN').common.save).toBe('保存');
    expect(getMessages('en').common.save).toBe('Save');
  });
});
