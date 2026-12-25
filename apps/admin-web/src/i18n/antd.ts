/**
 * antd 组件库自带语言包与本应用语言的映射（日期选择器、分页、空态等内置文案）。
 * 自定义语言包没有 antd 组件文案，索引任意自定义 code 时回落 enUS（见 docs/languages.md）。
 */
import type { Locale as AntdLocale } from 'antd/es/locale';
import enUS from 'antd/locale/en_US';
import frFR from 'antd/locale/fr_FR';
import jaJP from 'antd/locale/ja_JP';
import koKR from 'antd/locale/ko_KR';
import ptBR from 'antd/locale/pt_BR';
import ruRU from 'antd/locale/ru_RU';
import zhCN from 'antd/locale/zh_CN';
import type { BuiltinLocale, Locale } from './locale';

const BUILTIN_ANTD_LOCALES: Record<BuiltinLocale, AntdLocale> = {
  'zh-CN': zhCN,
  en: enUS,
  fr: frFR,
  'pt-BR': ptBR,
  ru: ruRU,
  ja: jaJP,
  ko: koKR,
};

/** 内置七语的 antd 语言包；索引自定义语言码时由 Proxy 回落 enUS。 */
export const ANTD_LOCALES: Record<Locale, AntdLocale> = new Proxy(
  { ...BUILTIN_ANTD_LOCALES } as Record<string, AntdLocale>,
  {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !Object.prototype.hasOwnProperty.call(target, prop)) return enUS;
      return Reflect.get(target, prop, receiver);
    },
  },
) as Record<Locale, AntdLocale>;

/** 当前语言的 antd 语言包；自定义语言码回落英文（antd 没有对应组件文案）。 */
export function antdLocaleFor(locale: Locale): AntdLocale {
  return ANTD_LOCALES[locale] ?? enUS;
}
