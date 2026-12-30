/**
 * 「能力」页文案面（i18n/messages/<locale>/capabilities.ts）：六语带参文案都把参数带出来；en / fr / ru 不串中文
 * （键结构一致由 i18n-parity.test.ts 管）。
 */
import { describe, expect, it } from 'vitest';
import { LOCALES } from '../src/i18n/locale';
import { getMessages, leafPaths } from '../src/i18n/messages';

const CJK = /[一-鿿]/;

function leafAt(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);
}

describe('capabilities 文案面', () => {
  for (const locale of LOCALES) {
    it(`${locale}：带参文案把参数带出来`, () => {
      const t = getMessages(locale).capabilities;
      expect(t.overview.enabledOf(3, 14)).toMatch(/3.*14/);
      expect(t.background.mcpSummary(40, 7)).toMatch(/40.*7/);
      expect(t.overview.mcpServers(5, 2)).toMatch(/5.*2/);
      expect(t.drawer.source.mcp('github-tools')).toContain('github-tools');
      expect(t.row.heavy('8.2k')).toContain('8.2k');
      expect(t.tabs.dynamicPending(4)).toContain('4');
      expect(t.toast.directRemoved('mcp_x')).toContain('mcp_x');
      expect(t.row.switchAria.frontend('my_tool')).toContain('my_tool');
    });
  }

  for (const locale of ['en', 'fr', 'pt-BR', 'ru'] as const) {
    it(`${locale}：没有中文残留`, () => {
      const t = getMessages(locale).capabilities;
      for (const path of leafPaths(t)) {
        const leaf = leafAt(t, path);
        const text = typeof leaf === 'function' ? String((leaf as (...args: unknown[]) => string)(1, 2)) : String(leaf);
        expect(CJK.test(text), `${locale}.${path}: ${text}`).toBe(false);
      }
    });
  }
});
