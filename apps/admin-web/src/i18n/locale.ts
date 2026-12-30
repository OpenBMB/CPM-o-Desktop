/**
 * 界面语言（i18n）核心：支持的语言、系统语言探测、用户偏好（跟随系统 / 指定语言）与持久化。
 *
 * - 内置 zh-CN / en / fr / pt-BR / ru / ja / ko；此外用户与随包语言包目录下的 `<code>.json`（见 customLocales.ts）
 *   也会注册成运行期语言（类型上拆成 BuiltinLocale 与 Locale：静态地图只用 BuiltinLocale，运行期语言可为任意自定义码）；
 * - 偏好 'auto' = 跟随系统（navigator.languages，桌面客户端里即 macOS 系统语言）：
 *   每个系统语言标签依次匹配：自定义语言精确匹配（大小写不敏感）→ 内置语言码精确匹配（装了 pt-PT 包时 pt-BR 系统仍用内置 pt-BR）→ 自定义语言主语言子标签匹配（es-* → es-MX）→ 内置语言；都不支持回落英文；
 *   自定义语言包异步加载完成后调用 finishCustomLocaleLoad() 会重算当前语言（解析结果变化即生效，并触发 revision）；
 * - 偏好存 localStorage 键 `cpm-admin.locale`（值 'auto' 或语言码，可被演示台 / 脚本在首帧前预置）；URL `?lang=<码>` 同样写入；
 * - 文案对象按语言整包提供（messages/<locale> 或自定义 JSON），缺项在运行时回落 en → zh-CN；
 * - 配置字段标签 / 说明是服务端注册表给的中文，前端用 config/<locale> 覆盖层或自定义 JSON 的 `config` 按 namespace.key 替换（见 config/index.ts）。
 */
import { create } from 'zustand';

export const LOCALES = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const;
/** 内置语言码（静态文案包 / 配置覆盖层 / antd 地图的键）。 */
export type BuiltinLocale = (typeof LOCALES)[number];
/** 运行期语言码：内置七语或自定义语言包代码（如 es-MX）。 */
export type Locale = BuiltinLocale | (string & {});
/** 用户偏好：跟随系统或指定语言。 */
export type LocalePreference = 'auto' | Locale;

/** 自定义语言包文件名白名单（与 admin-server 的 i18n-locales.ts 同口径）。 */
export const CUSTOM_LOCALE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const LOCALE_STORAGE_KEY = 'cpm-admin.locale';
export const LOCALE_QUERY = 'lang';
/** 系统语言不在支持列表时的回落。 */
export const FALLBACK_LOCALE: Locale = 'en';
/** 文案结构与配置覆盖层的基准语言（服务端原文语言）。 */
export const SOURCE_LOCALE: BuiltinLocale = 'zh-CN';

export interface LocaleMeta {
  /** 该语言自己的写法（切换器里展示）。 */
  native: string;
  /** 英文名（无障碍 / 日志）。 */
  english: string;
  /** HTML lang 属性。 */
  htmlLang: string;
  /** Intl / toLocaleString 用的 BCP 47 标签。 */
  intl: string;
}

const BUILTIN_LOCALE_META: Record<BuiltinLocale, LocaleMeta> = {
  'zh-CN': { native: '简体中文', english: 'Chinese (Simplified)', htmlLang: 'zh-CN', intl: 'zh-CN' },
  en: { native: 'English', english: 'English', htmlLang: 'en', intl: 'en-US' },
  fr: { native: 'Français', english: 'French', htmlLang: 'fr', intl: 'fr-FR' },
  'pt-BR': { native: 'Português (Brasil)', english: 'Portuguese (Brazil)', htmlLang: 'pt-BR', intl: 'pt-BR' },
  ru: { native: 'Русский', english: 'Russian', htmlLang: 'ru', intl: 'ru-RU' },
  ja: { native: '日本語', english: 'Japanese', htmlLang: 'ja', intl: 'ja-JP' },
  ko: { native: '한국어', english: 'Korean', htmlLang: 'ko', intl: 'ko-KR' },
};

/**
 * 语言元数据：内置七项静态提供；运行期索引自定义语言码（如 `LOCALE_META['es-MX']`）时由 Proxy 回落已注册元数据
 * 或按代码派生的兜底元数据（保证 html lang / Intl 不抛）。
 */
export const LOCALE_META: Record<Locale, LocaleMeta> = new Proxy(
  { ...BUILTIN_LOCALE_META } as Record<string, LocaleMeta>,
  {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !Object.prototype.hasOwnProperty.call(target, prop)) {
        return CUSTOM_META.get(prop) ?? normalizeMeta(undefined, prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  },
) as Record<Locale, LocaleMeta>;

export function isBuiltinLocale(value: unknown): value is BuiltinLocale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** 内置语言码判断（旧名保留）。 */
export function isLocale(value: unknown): value is BuiltinLocale {
  return isBuiltinLocale(value);
}

function isReservedBuiltinCode(code: string): boolean {
  const lower = code.toLowerCase();
  return LOCALES.some((builtin) => builtin.toLowerCase() === lower);
}

/** 合法的自定义语言码：白名单格式且不占用内置语言码。 */
export function isCustomLocaleCode(value: unknown): value is string {
  return typeof value === 'string' && CUSTOM_LOCALE_CODE_PATTERN.test(value) && !isReservedBuiltinCode(value);
}

function normalizeMeta(meta: Partial<LocaleMeta> | undefined, code: string): LocaleMeta {
  const native = typeof meta?.native === 'string' && meta.native.trim() !== '' ? meta.native.trim() : code;
  const english = typeof meta?.english === 'string' && meta.english.trim() !== '' ? meta.english.trim() : native;
  const htmlLangRaw = typeof meta?.htmlLang === 'string' ? meta.htmlLang.trim() : '';
  const htmlLang = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(htmlLangRaw) ? htmlLangRaw : /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(code) ? code : 'en';
  let intl = 'en';
  for (const raw of [typeof meta?.intl === 'string' ? meta.intl.trim() : '', code]) {
    if (raw === '') continue;
    try {
      const canonical = Intl.getCanonicalLocales(raw.replace(/_/g, '-'));
      if (canonical.length > 0 && canonical[0] !== undefined && canonical[0] !== '') {
        intl = canonical[0];
        break;
      }
    } catch {
      // 试下一个
    }
  }
  return { native, english, htmlLang, intl };
}

const CUSTOM_META = new Map<string, LocaleMeta>();

/** 注册一个自定义语言包的元数据（重复注册覆盖旧值）。 */
export function registerCustomLocaleMeta(code: string, meta?: Partial<LocaleMeta>): void {
  if (!isCustomLocaleCode(code)) return;
  CUSTOM_META.set(code, normalizeMeta(meta, code));
}

/** 清空自定义语言包元数据（刷新 / 测试重置用）。 */
export function unregisterAllCustomLocales(): void {
  CUSTOM_META.clear();
}

/** 已注册的自定义语言码（排序稳定：按 code 字典序）。 */
export function customLocaleCodes(): readonly string[] {
  return [...CUSTOM_META.keys()].sort((a, b) => a.localeCompare(b));
}

/** 内置或已注册自定义语言（自定义码大小写不敏感匹配）。 */
export function isKnownLocale(value: unknown): value is Locale {
  if (isBuiltinLocale(value)) return true;
  return typeof value === 'string' && (CUSTOM_META.has(value) || findCustomExact(value, customLocaleCodes()) !== undefined);
}

/** 任一时刻可选的全部语言（内置在前，自定义在后）。 */
export function availableLocales(): Locale[] {
  return [...LOCALES, ...customLocaleCodes()];
}

/** 语言元数据；未注册的自定义码按代码派生（保证 html lang / Intl 不抛）。 */
export function localeMeta(locale: Locale): LocaleMeta {
  if (isBuiltinLocale(locale)) return LOCALE_META[locale];
  return CUSTOM_META.get(locale) ?? normalizeMeta(undefined, locale);
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, '-');
}

function primaryOf(tag: string): string {
  return normalizeTag(tag).split('-')[0] ?? '';
}

function findCustomExact(tag: string, codes: readonly string[]): string | undefined {
  const wanted = normalizeTag(tag);
  if (wanted === '') return undefined;
  return codes.find((code) => normalizeTag(code) === wanted);
}

function findCustomPrimary(tag: string, codes: readonly string[]): string | undefined {
  const primary = primaryOf(tag);
  if (primary === '') return undefined;
  return codes.find((code) => primaryOf(code) === primary);
}

/** 单个 BCP 47 标签 → 内置语言（zh-* 一律简体中文，pt-* 一律巴西葡语；子标签忽略）；不认识回 undefined。 */
export function matchBuiltinLocale(tag: string): BuiltinLocale | undefined {
  const primary = primaryOf(tag);
  switch (primary) {
    case 'zh':
      return 'zh-CN';
    case 'en':
      return 'en';
    case 'fr':
      return 'fr';
    case 'pt':
      return 'pt-BR';
    case 'ru':
      return 'ru';
    case 'ja':
      return 'ja';
    case 'ko':
      return 'ko';
    default:
      return undefined;
  }
}

/**
 * 单个 BCP 47 标签 → 语言：自定义精确匹配（大小写不敏感）→ 内置语言码精确匹配 → 自定义主语言子标签匹配（es-ES / es → es-MX）→ 内置语言。
 * customCodes 缺省取当前已注册的自定义语言码。
 */
export function matchLocale(tag: string, customCodes: readonly string[] = customLocaleCodes()): Locale | undefined {
  const exact = findCustomExact(tag, customCodes);
  if (exact !== undefined) return exact;
  const builtin = LOCALES.find((code) => normalizeTag(code) === normalizeTag(tag));
  if (builtin !== undefined) return builtin;
  const primary = findCustomPrimary(tag, customCodes);
  if (primary !== undefined) return primary;
  return matchBuiltinLocale(tag);
}

/** 系统 / 浏览器语言列表（按优先级）→ 第一个受支持的语言；都不支持回落英文。 */
export function detectLocale(languages: readonly string[], customCodes: readonly string[] = customLocaleCodes()): Locale {
  for (const tag of languages) {
    const hit = matchLocale(tag, customCodes);
    if (hit !== undefined) return hit;
  }
  return FALLBACK_LOCALE;
}

function systemLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  const list = navigator.languages !== undefined && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
  return list.filter((tag): tag is string => typeof tag === 'string' && tag !== '');
}

function canonicalCustomCode(code: string, codes: readonly string[] = customLocaleCodes()): string | undefined {
  return findCustomExact(code, codes);
}

/** 偏好 → 实际生效的语言（未知自定义码在加载完成前先回落英文基准；加载完成后由 finishCustomLocaleLoad 重算）。 */
export function resolveLocale(
  preference: LocalePreference,
  languages: readonly string[] = systemLanguages(),
  customCodes: readonly string[] = customLocaleCodes(),
): Locale {
  if (preference === 'auto') return detectLocale(languages, customCodes);
  if (isBuiltinLocale(preference)) return preference;
  return findCustomExact(preference, customCodes) ?? FALLBACK_LOCALE;
}

function isLocalePreferenceKnown(value: unknown): value is LocalePreference {
  return value === 'auto' || isKnownLocale(value);
}
/** 兼容旧导出名：只认 auto / 内置语言 / 当前已注册的自定义语言。 */
export function isLocalePreference(value: unknown): value is LocalePreference {
  return isLocalePreferenceKnown(value);
}

export function readLocalePreference(): LocalePreference {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreferenceKnown(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

/** store 初始化用：自定义语言码在加载前先保留（加载完成后未知码会回到 auto，行为与旧版对未知值一致）。 */
function readStoredPreference(): LocalePreference {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === null || raw === 'auto') return 'auto';
    if (isLocalePreferenceKnown(raw)) return raw;
    if (isCustomLocaleCode(raw)) return raw;
    return 'auto';
  } catch {
    return 'auto';
  }
}

function writeLocalePreference(preference: LocalePreference): void {
  try {
    if (preference === 'auto') window.localStorage.removeItem(LOCALE_STORAGE_KEY);
    else window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    // 写不进 localStorage（隐私模式）：本次会话内 store 仍生效
  }
}

function normalizePreference(preference: LocalePreference): LocalePreference {
  if (preference === 'auto') return 'auto';
  if (isBuiltinLocale(preference)) return preference;
  if (isReservedBuiltinCode(preference)) return matchBuiltinLocale(preference) ?? 'auto';
  return canonicalCustomCode(preference) ?? preference;
}

interface LocaleState {
  preference: LocalePreference;
  /** 实际生效的语言（preference 为 auto 时按系统语言解析）。 */
  locale: Locale;
  /** 自定义语言包注册 / 重新解析的版本号（让只订阅 locale 的组件也能在注册后重新渲染）。 */
  revision: number;
  setPreference(preference: LocalePreference): void;
}

export const useLocaleStore = create<LocaleState>()((set) => {
  const preference = readStoredPreference();
  return {
    preference,
    locale: resolveLocale(preference),
    revision: 0,
    setPreference: (next) => {
      const normalized = normalizePreference(next);
      writeLocalePreference(normalized);
      set((state) => ({ preference: normalized, locale: resolveLocale(normalized), revision: state.revision }));
    },
  };
});

/** 当前生效语言（组件里用；同时订阅 revision，自定义语言包加载完成后会重新渲染）。 */
export function useLocale(): Locale {
  const locale = useLocaleStore((state) => state.locale);
  useLocaleStore((state) => state.revision);
  return locale;
}

type CustomLocaleLoadState = 'idle' | 'loading' | 'ready';
let customLocaleLoadState: CustomLocaleLoadState = 'idle';
let pendingUrlLocale: string | undefined;

/** 开始加载自定义语言包（由 customLocales.ts 调用）。 */
export function markCustomLocalesLoading(): void {
  customLocaleLoadState = 'loading';
}

export function customLocaleLoadStateOf(): CustomLocaleLoadState {
  return customLocaleLoadState;
}

/**
 * 自定义语言包加载结束（成功 / 失败 / 无目录都走这里）：
 * - 有待定的 `?lang=<自定义码>` 且刚注册了该语言 → 应用；
 * - localStorage 里的自定义偏好已不存在（文件被删 / 无目录）→ 回到 auto（等同旧版对未知存储值的处理）；
 * - 重算 auto 偏好的解析结果（如系统 pt-PT 在 pt-BR 加载后从 en 变为 pt-BR），并 bumps revision 触发重渲染。
 */
export function finishCustomLocaleLoad(): void {
  customLocaleLoadState = 'ready';
  if (pendingUrlLocale !== undefined) {
    const raw = pendingUrlLocale;
    pendingUrlLocale = undefined;
    const builtin = matchBuiltinLocale(raw);
    const canonical = builtin ?? canonicalCustomCode(raw);
    if (canonical !== undefined) useLocaleStore.getState().setPreference(canonical);
  }
  const state = useLocaleStore.getState();
  const preference = state.preference;
  if (preference !== 'auto' && !isBuiltinLocale(preference) && !isKnownLocale(preference)) {
    writeLocalePreference('auto');
    useLocaleStore.setState({ preference: 'auto', locale: resolveLocale('auto'), revision: state.revision + 1 });
    return;
  }
  const normalized = normalizePreference(preference);
  useLocaleStore.setState({
    preference: normalized,
    locale: resolveLocale(normalized),
    revision: state.revision + 1,
  });
}

/** 重置加载状态与待定 URL 预设（测试用）。 */
export function resetCustomLocaleLoadState(): void {
  customLocaleLoadState = 'idle';
  pendingUrlLocale = undefined;
}

/** URL 预置：`?lang=<语言码|auto>` → 写入偏好（演示台 / 截图脚本用）。返回是否处理了。 */
export function applyLocaleUrlPreset(search: string = window.location.search): boolean {
  const raw = new URLSearchParams(search).get(LOCALE_QUERY);
  if (raw === null) return false;
  if (raw === 'auto') {
    useLocaleStore.getState().setPreference('auto');
    return true;
  }
  const builtin = matchBuiltinLocale(raw);
  if (builtin !== undefined) {
    useLocaleStore.getState().setPreference(builtin);
    return true;
  }
  const custom = canonicalCustomCode(raw);
  if (custom !== undefined) {
    useLocaleStore.getState().setPreference(custom);
    return true;
  }
  // 自定义语言包还在加载：先记下，加载完成后若存在该语言再生效（没有就忽略，行为与旧版一致）
  if (customLocaleLoadState === 'loading' && isCustomLocaleCode(raw)) {
    pendingUrlLocale = raw;
    return true;
  }
  return false;
}

/** Intl 标签（toLocaleString / Intl.DateTimeFormat 用；自定义语言包按它的 intl / 代码派生，坏标签回落 en）。 */
export function intlTag(locale: Locale): string {
  return localeMeta(locale).intl;
}
