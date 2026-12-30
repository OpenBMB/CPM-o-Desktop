#!/usr/bin/env node
/**
 * 自定义语言包模板生成器：把某个内置语言的文案（messages + 可选 config 覆盖层）序列化成
 * 可直接放进 `locales/<code>.json` 的 JSON：
 * - 普通字符串原样输出；
 * - 函数叶子按参数个数用 `{0}`、`{1}`… 占位符生成模板串（例如 `Saved (version v{0})`）。
 *
 * 用法：
 *   pnpm i18n:template en --out es-MX.json       # 生成英文模板到文件（默认 en，输出到 stdout）
 *   pnpm i18n:template zh-CN                     # 生成简体中文模板
 *   pnpm i18n:template en --no-config            # 不包含 config 配置文案覆盖层
 *
 * 生成的文件改好 native / english 与各条译文后，放到：
 *   ~/.cpm-harness/locales/<code>.json            （用户目录；Windows: %USERPROFILE%\.cpm-harness\locales）
 * 或源码树（随应用分发）：
 *   apps/admin-web/public/locales/<code>.json
 *
 * 说明：条件分支（复数 / 布尔参数 / 空值判断）在 JSON 模板里只能保留一条分支（通常是复数 / 真值分支）；
 * 参数按原样替换占位符。详见 docs/languages.md。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { en } from '../apps/admin-web/src/i18n/messages/en';
import { fr } from '../apps/admin-web/src/i18n/messages/fr';
import { ja } from '../apps/admin-web/src/i18n/messages/ja';
import { ko } from '../apps/admin-web/src/i18n/messages/ko';
import { ptBR } from '../apps/admin-web/src/i18n/messages/pt-BR';
import { ru } from '../apps/admin-web/src/i18n/messages/ru';
import { zhCN } from '../apps/admin-web/src/i18n/messages/zh-CN';
import { en as configEn } from '../apps/admin-web/src/i18n/config/en';
import { fr as configFr } from '../apps/admin-web/src/i18n/config/fr';
import { ja as configJa } from '../apps/admin-web/src/i18n/config/ja';
import { ko as configKo } from '../apps/admin-web/src/i18n/config/ko';
import { ptBR as configPtBR } from '../apps/admin-web/src/i18n/config/pt-BR';
import { ru as configRu } from '../apps/admin-web/src/i18n/config/ru';

interface LocaleTemplateMeta {
  native: string;
  english: string;
  htmlLang: string;
  intl: string;
}

interface ConfigOverlayLike {
  namespaces: Record<string, { label: string; description?: string }>;
  fields: Record<string, { label: string; help?: string }>;
}

const MESSAGES: Record<string, unknown> = { en, fr, ja, ko, 'pt-BR': ptBR, ru, 'zh-CN': zhCN };
const METAS: Record<string, LocaleTemplateMeta> = {
  'zh-CN': { native: '简体中文', english: 'Chinese (Simplified)', htmlLang: 'zh-CN', intl: 'zh-CN' },
  en: { native: 'English', english: 'English', htmlLang: 'en', intl: 'en-US' },
  fr: { native: 'Français', english: 'French', htmlLang: 'fr', intl: 'fr-FR' },
  'pt-BR': { native: 'Português (Brasil)', english: 'Portuguese (Brazil)', htmlLang: 'pt-BR', intl: 'pt-BR' },
  ru: { native: 'Русский', english: 'Russian', htmlLang: 'ru', intl: 'ru-RU' },
  ja: { native: '日本語', english: 'Japanese', htmlLang: 'ja', intl: 'ja-JP' },
  ko: { native: '한국어', english: 'Korean', htmlLang: 'ko', intl: 'ko-KR' },
};
const CONFIG_OVERLAYS: Record<string, ConfigOverlayLike> = { en: configEn, fr: configFr, ja: configJa, ko: configKo, 'pt-BR': configPtBR, ru: configRu };

function isDict(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 占位符参数代理：调用文案函数时，模板字面量 `${arg}` 得到 `{i}`；同时兼容常见操作
 * （数组 join/map/slice、数字 toFixed、字符串/数字比较），让数组/数字参数也能生成可读模板。
 */
function placeholder(index: number): unknown {
  const tag = `{${index}}`;
  const proxy: unknown = new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return (hint: string): string | number => (hint === 'number' ? 1 : tag);
      if (prop === 'toString' || prop === 'toLocaleString') return () => tag;
      if (prop === 'valueOf') return () => 1;
      if (prop === 'toFixed' || prop === 'toPrecision' || prop === 'toExponential') return () => tag;
      if (prop === 'join') return () => tag;
      if (prop === 'map') return (fn: (item: unknown) => unknown) => [fn(tag)];
      if (prop === 'filter') return () => [tag];
      if (prop === 'slice') return () => proxy;
      if (prop === 'length') return 2;
      if (prop === Symbol.iterator) return function* () { yield tag; };
      if (prop === 'then') return undefined;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return tag;
      return tag;
    },
  });
  return proxy;
}

function serializeValue(value: unknown, pathParts: string[]): unknown {
  if (typeof value === 'function') {
    const arity = value.length;
    const args = Array.from({ length: arity }, (_, index) => placeholder(index));
    try {
      const rendered = (value as (...callArgs: unknown[]) => unknown)(...args);
      if (typeof rendered === 'string') return rendered;
    } catch (error) {
      process.stderr.write(`[i18n-template] 警告：${pathParts.join('.')} 调用失败（${error instanceof Error ? error.message : String(error)}），回退为占位符\n`);
    }
    return args.map((_, index) => `{${index}}`).join(' ');
  }
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item, index) => serializeValue(item, [...pathParts, String(index)]));
  if (isDict(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) out[key] = serializeValue(child, [...pathParts, key]);
    return out;
  }
  return value;
}

function usage(): string {
  return [
    'Usage: pnpm i18n:template [locale] [options]',
    '',
    '  locale          Built-in language to copy as the template base: en (default), zh-CN, fr, pt-BR, ru, ja, ko',
    '  --out, -o FILE  Write the JSON to FILE (default: stdout)',
    '  --no-config     Omit the optional config overlay block',
    '  --help, -h      Show this help',
    '',
    'Example: pnpm i18n:template en --out es-MX.json',
  ].join('\n');
}

interface CliOptions {
  locale: string;
  outFile?: string;
  includeConfig: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions | 'help' {
  let locale = 'en';
  let outFile: string | undefined;
  let includeConfig = true;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--no-config') {
      includeConfig = false;
      continue;
    }
    if (arg === '--out' || arg === '-o') {
      const value = argv[index + 1];
      if (value === undefined || value === '') {
        process.stderr.write(`[i18n-template] ${arg} 缺少输出路径\n`);
        process.exit(2);
      }
      outFile = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      process.stderr.write(`[i18n-template] 不认识的参数：${arg}\n${usage()}\n`);
      process.exit(2);
    }
    locale = arg;
  }
  return { locale, ...(outFile !== undefined ? { outFile } : {}), includeConfig };
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const messages = MESSAGES[parsed.locale];
  const meta = METAS[parsed.locale];
  if (messages === undefined || meta === undefined) {
    process.stderr.write(`[i18n-template] 不支持的内置语言：${parsed.locale}（可选：${Object.keys(METAS).join(', ')}）\n`);
    process.exit(1);
  }
  const config = parsed.includeConfig ? CONFIG_OVERLAYS[parsed.locale] : undefined;
  const template: Record<string, unknown> = {
    native: meta.native,
    english: meta.english,
    htmlLang: meta.htmlLang,
    intl: meta.intl,
    messages: serializeValue(messages, []),
    ...(config !== undefined ? { config: serializeValue(config, []) } : {}),
  };
  const json = `${JSON.stringify(template, null, 2)}\n`;
  if (parsed.outFile !== undefined) {
    const target = path.resolve(process.cwd(), parsed.outFile);
    fs.writeFileSync(target, json, 'utf8');
    process.stderr.write(`[i18n-template] 已写入 ${target}\n`);
    return;
  }
  process.stdout.write(json);
}

// 直接执行（tsx scripts/i18n-template.ts）时跑 main；被 import 时不自动执行。
const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main();
