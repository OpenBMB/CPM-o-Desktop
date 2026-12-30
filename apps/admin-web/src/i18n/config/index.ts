/**
 * 配置注册表文案覆盖层：服务端注册表（core 插件 schema）的 namespace 标签 / 说明与字段标签 / 说明是中文原文，
 * 前端按当前语言用本目录的覆盖层替换（namespace.key 定位）。缺项回落：目标语言 → en → 服务端原文。
 *
 * 覆盖层文件（config/<locale>.ts）由 docs/config-reference.md 生成 / 翻译，键必须与注册表一致（有测试对照 config.example.json）。
 * 自定义语言包可在 JSON 里带可选 `config` 块（{ namespaces, fields }，与 ConfigOverlay 同形）；没带就按 en 覆盖层 → 服务端原文回落。
 * 只替换展示文案（label / help / description），绝不改 key / kind / value / enumOptions。
 */
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../../types/api';
import { isBuiltinLocale, SOURCE_LOCALE, type BuiltinLocale, type Locale } from '../locale';
import { en } from './en';
import { fr } from './fr';
import { ja } from './ja';
import { ko } from './ko';
import { ptBR } from './pt-BR';
import { ru } from './ru';

export interface NamespaceText {
  label: string;
  description?: string;
}

export interface FieldText {
  label: string;
  help?: string;
}

export interface ConfigOverlay {
  namespaces: Record<string, NamespaceText>;
  /** 键为 `namespace.fieldKey`。 */
  fields: Record<string, FieldText>;
}

/**
 * 自带插件的覆盖层（本发行独有的 core 插件，其 namespace / 字段说明只有装了它才有意义）：
 * `./internal/*.ts` 各导出一份 `overlays`，在模块求值期并进来；目录缺席（公开发行）时 glob 得到空集。
 */
const EXTRA = import.meta.glob<{ overlays?: Partial<Record<BuiltinLocale, ConfigOverlay>> }>('./internal/*.ts', { eager: true });

function mergeOverlay(base: ConfigOverlay, extra: ConfigOverlay): ConfigOverlay {
  return { namespaces: { ...base.namespaces, ...extra.namespaces }, fields: { ...base.fields, ...extra.fields } };
}

function withExtras(base: Partial<Record<BuiltinLocale, ConfigOverlay>>): Partial<Record<BuiltinLocale, ConfigOverlay>> {
  const out: Partial<Record<BuiltinLocale, ConfigOverlay>> = { ...base };
  for (const mod of Object.values(EXTRA)) {
    for (const [locale, overlay] of Object.entries(mod.overlays ?? {}) as [BuiltinLocale, ConfigOverlay][]) {
      const own = out[locale];
      out[locale] = own === undefined ? overlay : mergeOverlay(own, overlay);
    }
  }
  return out;
}

const OVERLAYS: Partial<Record<BuiltinLocale, ConfigOverlay>> = withExtras({ en, fr, 'pt-BR': ptBR, ru, ja, ko });
/** 回落基准（en + 自带插件的 en 条目）。 */
const BASE: ConfigOverlay = OVERLAYS.en ?? en;

/** 自定义语言包的 config 覆盖层（注册时清洗；未注册 / 坏形状视作没有，回落 en → 服务端原文）。 */
const CUSTOM_OVERLAYS = new Map<string, ConfigOverlay>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 清洗自定义语言包的 `config` 块：非法条目丢弃；两边都空返回 undefined。 */
export function normalizeConfigOverlay(raw: unknown): ConfigOverlay | undefined {
  if (!isPlainObject(raw)) return undefined;
  const namespaces: Record<string, NamespaceText> = {};
  if (isPlainObject(raw.namespaces)) {
    for (const [namespace, entry] of Object.entries(raw.namespaces)) {
      if (!isPlainObject(entry)) continue;
      const label = nonEmptyString(entry.label);
      if (label === undefined) continue;
      const description = nonEmptyString(entry.description);
      namespaces[namespace] = description !== undefined ? { label, description } : { label };
    }
  }
  const fields: Record<string, FieldText> = {};
  if (isPlainObject(raw.fields)) {
    for (const [id, entry] of Object.entries(raw.fields)) {
      if (!isPlainObject(entry)) continue;
      const label = nonEmptyString(entry.label);
      if (label === undefined) continue;
      const help = nonEmptyString(entry.help);
      fields[id] = help !== undefined ? { label, help } : { label };
    }
  }
  if (Object.keys(namespaces).length === 0 && Object.keys(fields).length === 0) return undefined;
  return { namespaces, fields };
}

/** 注册自定义语言包的配置覆盖层（清掉旧值；清洗后为空则当没带 config）。 */
export function registerCustomLocaleConfig(code: string, raw: unknown): void {
  const overlay = normalizeConfigOverlay(raw);
  if (overlay === undefined) CUSTOM_OVERLAYS.delete(code);
  else CUSTOM_OVERLAYS.set(code, overlay);
}

/** 清空自定义语言包配置覆盖层（不传 code 清全部）。 */
export function unregisterCustomLocaleConfig(code?: string): void {
  if (code === undefined) CUSTOM_OVERLAYS.clear();
  else CUSTOM_OVERLAYS.delete(code);
}

export function getConfigOverlay(locale: Locale): ConfigOverlay | undefined {
  if (isBuiltinLocale(locale)) return OVERLAYS[locale];
  return CUSTOM_OVERLAYS.get(locale);
}

function pickNamespace(locale: Locale, namespace: string): NamespaceText | undefined {
  const own = getConfigOverlay(locale)?.namespaces[namespace];
  const base = BASE.namespaces[namespace];
  if (own === undefined) return base;
  return { label: own.label, description: own.description ?? base?.description };
}

function pickField(locale: Locale, namespace: string, key: string): FieldText | undefined {
  const id = `${namespace}.${key}`;
  const own = getConfigOverlay(locale)?.fields[id];
  const base = BASE.fields[id];
  if (own === undefined) return base;
  return { label: own.label, help: own.help ?? base?.help };
}

function localizeField(locale: Locale, namespace: string, field: ConfigFieldDescriptor): ConfigFieldDescriptor {
  const text = pickField(locale, namespace, field.key);
  if (text === undefined) return field;
  return {
    ...field,
    uiHint: {
      ...field.uiHint,
      label: text.label,
      ...(text.help !== undefined ? { help: text.help } : {}),
    },
  };
}

/** 按语言替换注册表描述里的展示文案；zh-CN（原文语言）原样返回。 */
export function localizeDescriptor(descriptor: ConfigNamespaceDescriptor, locale: Locale): ConfigNamespaceDescriptor {
  if (locale === SOURCE_LOCALE) return descriptor;
  const text = pickNamespace(locale, descriptor.namespace);
  return {
    ...descriptor,
    ...(text !== undefined ? { label: text.label, ...(text.description !== undefined ? { description: text.description } : {}) } : {}),
    fields: descriptor.fields.map((field) => localizeField(locale, descriptor.namespace, field)),
  };
}

export function localizeDescriptors(descriptors: ConfigNamespaceDescriptor[], locale: Locale): ConfigNamespaceDescriptor[] {
  return locale === SOURCE_LOCALE ? descriptors : descriptors.map((descriptor) => localizeDescriptor(descriptor, locale));
}
