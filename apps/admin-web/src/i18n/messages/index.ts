/**
 * 文案包入口：按当前语言取整包，缺项深度回落 en → zh-CN（类型上要求同构，运行时再兜一层保险）。
 *
 * 自定义语言包（JSON）按内置 en 包的结构转回运行期文案树：
 * - 参考包对应叶子是函数 → JSON 里是字符串模板，占位符 `{0}`、`{1}`… 对应第 0/1/… 个参数，加载时重建成插值函数；
 * - 参考包对应叶子是普通字符串 → JSON 里是普通字符串；
 * - 缺失键 / 类型不匹配 / 多余键：忽略，由 withFallback 回落 en → zh-CN。
 * 条件逻辑（复数、布尔参数、空值判断）在 JSON 模板里无法表达：模板只有一条分支，限制见 docs/languages.md。
 */
import { useMemo } from 'react';
import { isBuiltinLocale, SOURCE_LOCALE, useLocale, type BuiltinLocale, type Locale } from '../locale';
import { en } from './en';
import { fr } from './fr';
import { ja } from './ja';
import { ko } from './ko';
import { ptBR } from './pt-BR';
import { ru } from './ru';
import { zhCN, type Messages } from './zh-CN';

export type { Messages } from './zh-CN';

const PACKS: Record<BuiltinLocale, Messages> = { 'zh-CN': zhCN, en, fr, 'pt-BR': ptBR, ru, ja, ko };
const CUSTOM_PACKS = new Map<string, Messages>();

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深度合并：primary 缺的键用 fallback 补（对象递归，叶子按 primary 优先）。 */
export function withFallback<T extends Dict>(primary: Dict, fallback: T): T {
  const out: Dict = { ...fallback };
  for (const [key, value] of Object.entries(primary)) {
    const base = fallback[key];
    out[key] = isDict(value) && isDict(base) ? withFallback(value, base) : value;
  }
  return out as T;
}

/** 模板占位符：`{0}`、`{1}`…（单遍替换，参数内容里出现的花括号不会被再次展开）。 */
export const TEMPLATE_PLACEHOLDER_PATTERN = /\{(\d+)\}/g;

export function interpolateTemplate(template: string, args: readonly unknown[]): string {
  return template.replace(TEMPLATE_PLACEHOLDER_PATTERN, (_match, index: string) => {
    const value = args[Number(index)];
    return value === undefined || value === null ? '' : String(value);
  });
}

/** 把 JSON 模板字符串重建成文案函数（`(...args) => 模板替换`）。 */
export function makeTemplateFunction(template: string): (...args: unknown[]) => string {
  return (...args: unknown[]): string => interpolateTemplate(template, args);
}

const MAX_TEMPLATE_DEPTH = 32;

function convertCustomNode(template: unknown, reference: unknown, depth: number): unknown {
  if (typeof reference === 'function') {
    return typeof template === 'string' ? makeTemplateFunction(template) : undefined;
  }
  if (typeof reference === 'string') {
    return typeof template === 'string' ? template : undefined;
  }
  if (isDict(reference)) {
    if (!isDict(template) || depth >= MAX_TEMPLATE_DEPTH) return undefined;
    const out: Dict = {};
    for (const [key, referenceChild] of Object.entries(reference)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!Object.prototype.hasOwnProperty.call(template, key)) continue;
      const converted = convertCustomNode(template[key], referenceChild, depth + 1);
      if (converted !== undefined) out[key] = converted;
    }
    return out;
  }
  return undefined;
}

/**
 * 按内置参考包结构（默认 en）把自定义 JSON messages 转成可合并的文案包。
 * 返回的对象只含合法且存在于参考包的键；调用方用 withFallback 补缺。
 */
export function convertCustomMessages(template: Dict, reference: Dict = en as unknown as Dict): Dict {
  const converted = convertCustomNode(template, reference, 0);
  return isDict(converted) ? converted : {};
}

/** 注册一个自定义语言包的文案（覆盖旧注册并清掉解析缓存）。 */
export function registerCustomLocaleMessages(code: string, template: Dict): void {
  CUSTOM_PACKS.set(code, convertCustomMessages(template) as unknown as Messages);
  RESOLVED.delete(code);
}

/** 清空自定义语言包文案（不传 code 清全部）。 */
export function unregisterCustomLocaleMessages(code?: string): void {
  if (code === undefined) CUSTOM_PACKS.clear();
  else CUSTOM_PACKS.delete(code);
  RESOLVED.clear();
}

const RESOLVED = new Map<Locale, Messages>();

/** 某语言的完整文案（内置：缺项回落 en → zh-CN；自定义：缺项回落 en → zh-CN，未加载时直接给英文基准）。 */
export function getMessages(locale: Locale): Messages {
  const cached = RESOLVED.get(locale);
  if (cached !== undefined) return cached;
  const base = withFallback(en as unknown as Dict, zhCN as unknown as Dict) as Messages;
  if (isBuiltinLocale(locale)) {
    const resolved = locale === SOURCE_LOCALE ? zhCN : locale === 'en' ? base : (withFallback(PACKS[locale] as unknown as Dict, base as unknown as Dict) as Messages);
    RESOLVED.set(locale, resolved);
    return resolved;
  }
  const custom = CUSTOM_PACKS.get(locale);
  if (custom === undefined) return base;
  const resolved = withFallback(custom as unknown as Dict, base as unknown as Dict) as Messages;
  RESOLVED.set(locale, resolved);
  return resolved;
}

/** 当前语言的文案（组件里用：`const m = useMessages(); m.shell.newSession`）。 */
export function useMessages(): Messages {
  const locale = useLocale();
  return useMemo(() => getMessages(locale), [locale]);
}

/** 递归列出叶子键路径（同构校验用）。 */
export function leafPaths(value: unknown, prefix = ''): string[] {
  if (!isDict(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix === '' ? key : `${prefix}.${key}`));
}
