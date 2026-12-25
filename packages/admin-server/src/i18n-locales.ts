/**
 * 自定义语言包扫描与校验（`<code>.json`）。
 *
 * 两个来源合并（同名 code 用户目录优先；用户文件坏了就退回随包那一份）：
 * - 用户目录：`<CPMO_HOME>/locales`（旧名 `CPM_HARNESS_HOME` 照旧识别；缺省 `~/.cpm-harness/locales`，macOS / Linux / Windows 同规则）；
 * - 随包目录：随 admin-web 构建分发的 `locales`（源码树 `apps/admin-web/public/locales` → Vite 构建到
 *   `apps/admin-web/dist/locales` → 桌面 payload 随 `apps/admin-web/dist` 一起拷；运行时按 `webDist` 或模块位置推导）。
 *
 * 每次请求重新读盘（不缓存），用户改文件后刷新页面即生效。文件名白名单（防路径穿越）、大小上限 2MB；
 * JSON 坏了/字段类型不对不抛错：列表里标记 valid=false + error，详情接口回错，客户端忽略不可用项。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveProductHome } from './app-info';

/** 内置语言（这些 code 不能被自定义文件占用；客户端静态地图只认它们）。 */
export const BUILTIN_LOCALE_CODES: readonly string[] = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'];

/** 文件名（去掉 .json）= 语言码；只允许字母数字开头，后面字母数字 / _ / -。 */
export const CUSTOM_LOCALE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** 单个语言包文件大小上限（字节）。 */
export const CUSTOM_LOCALE_MAX_BYTES = 2 * 1024 * 1024;

/** messages 嵌套深度上限（防超深 JSON 拖爆递归）。 */
const MAX_MESSAGE_DEPTH = 32;

export type CustomLocaleSource = 'bundled' | 'user';

export type CustomLocaleError = 'file_too_large' | 'read_error' | 'invalid_json' | 'invalid_root' | 'missing_messages' | 'invalid_messages';

export interface CustomLocaleNamespaceText {
  label: string;
  description?: string;
}

export interface CustomLocaleFieldText {
  label: string;
  help?: string;
}

/** 可选 `config` 块（与前端 ConfigOverlay 同形）。 */
export interface CustomLocaleConfigOverlay {
  namespaces: Record<string, CustomLocaleNamespaceText>;
  fields: Record<string, CustomLocaleFieldText>;
}

/** GET /api/v1/i18n/locales 的一项（坏文件也列出，valid=false + error，便于排查；客户端只注册 valid 的）。 */
export interface CustomLocaleSummary {
  code: string;
  native: string;
  english: string;
  htmlLang: string;
  intl: string;
  source: CustomLocaleSource;
  valid: boolean;
  error?: string;
  hasConfig: boolean;
}

/** GET /api/v1/i18n/locales/:code 的响应体（已校验/清洗后的语言包）。 */
export interface CustomLocalePayload {
  code: string;
  native: string;
  english: string;
  htmlLang: string;
  intl: string;
  messages: Record<string, unknown>;
  config?: CustomLocaleConfigOverlay;
}

export interface CustomLocaleDirs {
  userDir: string;
  bundledDir?: string;
}

export interface CustomLocaleDirOptions {
  env?: NodeJS.ProcessEnv;
  userDir?: string;
  bundledDir?: string;
  webDist?: string;
}

interface CustomLocaleRecord {
  summary: CustomLocaleSummary;
  payload?: CustomLocalePayload;
}

type ReadResult =
  | { ok: true; payload: CustomLocalePayload; source: CustomLocaleSource }
  | { ok: false; reason: 'invalid_code' | 'not_found' | 'invalid'; error?: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 内置语言码判断（大小写不敏感：EN.json 也不允许占用内置 en）。 */
export function isReservedLocaleCode(code: string): boolean {
  const lower = code.toLowerCase();
  return BUILTIN_LOCALE_CODES.some((builtin) => builtin.toLowerCase() === lower);
}

export function isCustomLocaleCode(value: unknown): value is string {
  return typeof value === 'string' && CUSTOM_LOCALE_CODE_PATTERN.test(value) && !isReservedLocaleCode(value);
}

/** Intl 标签兜底：非法标签回退 en（避免前端 toLocaleString 抛 RangeError）。 */
function safeIntlTag(candidate: string | undefined, code: string): string {
  for (const raw of [candidate, code]) {
    if (raw === undefined) continue;
    const normalized = raw.trim().replace(/_/g, '-');
    if (normalized === '') continue;
    try {
      const canonical = Intl.getCanonicalLocales(normalized);
      if (canonical.length > 0 && canonical[0] !== undefined && canonical[0] !== '') return canonical[0];
    } catch {
      // 试下一个
    }
  }
  return 'en';
}

function safeHtmlLang(candidate: string | undefined, code: string): string {
  if (candidate !== undefined && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(candidate)) return candidate;
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(code) ? code : 'en';
}

/** 只保留字符串叶子与普通对象（其它类型静默丢弃 → 前端按缺项回落）；限制深度并防原型污染键。 */
function sanitizeMessages(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return value;
  if (!isPlainObject(value) || depth >= MAX_MESSAGE_DEPTH) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const clean = sanitizeMessages(child, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** 可选 config 块：非对象 / 缺 label 的条目丢弃；两边都空视作没有 config。 */
function sanitizeConfigOverlay(value: unknown): CustomLocaleConfigOverlay | undefined {
  if (!isPlainObject(value)) return undefined;
  const namespaces: Record<string, CustomLocaleNamespaceText> = {};
  if (isPlainObject(value.namespaces)) {
    for (const [namespace, entry] of Object.entries(value.namespaces)) {
      if (!isPlainObject(entry)) continue;
      const label = nonEmptyString(entry.label);
      if (label === undefined) continue;
      const description = nonEmptyString(entry.description);
      namespaces[namespace] = description !== undefined ? { label, description } : { label };
    }
  }
  const fields: Record<string, CustomLocaleFieldText> = {};
  if (isPlainObject(value.fields)) {
    for (const [id, entry] of Object.entries(value.fields)) {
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

function invalidSummary(code: string, source: CustomLocaleSource, error: CustomLocaleError): CustomLocaleSummary {
  return {
    code,
    native: code,
    english: code,
    htmlLang: safeHtmlLang(undefined, code),
    intl: safeIntlTag(undefined, code),
    source,
    valid: false,
    error,
    hasConfig: false,
  };
}

function readLocaleFile(file: string, code: string, source: CustomLocaleSource): CustomLocaleRecord {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { summary: invalidSummary(code, source, 'read_error') };
  }
  if (!stat.isFile()) return { summary: invalidSummary(code, source, 'read_error') };
  if (stat.size > CUSTOM_LOCALE_MAX_BYTES) return { summary: invalidSummary(code, source, 'file_too_large') };

  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { summary: invalidSummary(code, source, 'read_error') };
  }
  if (Buffer.byteLength(raw, 'utf8') > CUSTOM_LOCALE_MAX_BYTES) {
    return { summary: invalidSummary(code, source, 'file_too_large') };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { summary: invalidSummary(code, source, 'invalid_json') };
  }
  if (!isPlainObject(parsed)) return { summary: invalidSummary(code, source, 'invalid_root') };
  if (!Object.prototype.hasOwnProperty.call(parsed, 'messages')) {
    return { summary: invalidSummary(code, source, 'missing_messages') };
  }
  if (!isPlainObject(parsed.messages)) return { summary: invalidSummary(code, source, 'invalid_messages') };
  const messages = sanitizeMessages(parsed.messages, 0);
  if (!isPlainObject(messages)) return { summary: invalidSummary(code, source, 'invalid_messages') };

  const native = nonEmptyString(parsed.native) ?? code;
  const english = nonEmptyString(parsed.english) ?? native;
  const htmlLang = safeHtmlLang(nonEmptyString(parsed.htmlLang), code);
  const intl = safeIntlTag(nonEmptyString(parsed.intl), code);
  const config = sanitizeConfigOverlay(parsed.config);
  const summary: CustomLocaleSummary = {
    code,
    native,
    english,
    htmlLang,
    intl,
    source,
    valid: true,
    hasConfig: config !== undefined,
  };
  const payload: CustomLocalePayload = {
    code,
    native,
    english,
    htmlLang,
    intl,
    messages,
    ...(config !== undefined ? { config } : {}),
  };
  return { summary, payload };
}

function scanLocalesDir(dir: string | undefined, source: CustomLocaleSource): Map<string, CustomLocaleRecord> {
  const records = new Map<string, CustomLocaleRecord>();
  if (dir === undefined) return records;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return records;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name.toLowerCase().endsWith('.json')) continue;
    const code = name.slice(0, -'.json'.length);
    if (!isCustomLocaleCode(code)) continue;
    records.set(code, readLocaleFile(path.join(dir, name), code, source));
  }
  return records;
}

/** 随包 + 用户目录合并（同名 code：用户文件有效则覆盖；用户文件非法时保留有效的随包那份）。 */
function mergedLocaleRecords(dirs: CustomLocaleDirs): Map<string, CustomLocaleRecord> {
  const merged = scanLocalesDir(dirs.bundledDir, 'bundled');
  for (const [code, record] of scanLocalesDir(dirs.userDir, 'user')) {
    const existing = merged.get(code);
    if (record.summary.valid || existing === undefined || !existing.summary.valid) {
      merged.set(code, record);
    }
  }
  return merged;
}

/** 列出全部自定义语言包元数据（含坏文件，按 code 排序）。 */
export function listCustomLocales(dirs: CustomLocaleDirs): CustomLocaleSummary[] {
  return [...mergedLocaleRecords(dirs).values()].map((record) => record.summary).sort((a, b) => a.code.localeCompare(b.code));
}

/** 按 code 取一个语言包（code 大小写不敏感匹配文件名；内置语言码/非法码不收）。 */
export function readCustomLocale(dirs: CustomLocaleDirs, code: string): ReadResult {
  const trimmed = code.trim();
  if (!isCustomLocaleCode(trimmed)) return { ok: false, reason: 'invalid_code' };
  const records = mergedLocaleRecords(dirs);
  const exact = records.get(trimmed);
  const record =
    exact ??
    [...records.values()].find((item) => item.summary.code.toLowerCase() === trimmed.toLowerCase());
  if (record === undefined) return { ok: false, reason: 'not_found' };
  if (!record.summary.valid || record.payload === undefined) {
    return { ok: false, reason: 'invalid', ...(record.summary.error !== undefined ? { error: record.summary.error } : {}) };
  }
  return { ok: true, payload: record.payload, source: record.summary.source };
}

/** 用户语言包目录：`<resolveProductHome()>/locales`（CPMO_HOME > CPM_HARNESS_HOME > ~/.cpm-harness）。 */
export function resolveUserLocalesDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveProductHome(env), 'locales');
}

/**
 * 随包语言包目录：优先 `webDist/locales`（桌面与打包布局里 admin-web 的 public 被 Vite 拷进 dist），
 * 否则按模块位置找源码树 `apps/admin-web/public/locales` 或构建产物 `apps/admin-web/dist/locales`。
 */
export function resolveBundledLocalesDir(webDist?: string): string | undefined {
  const candidates: string[] = [];
  const resolvedWeb = webDist?.trim();
  if (resolvedWeb !== undefined && resolvedWeb !== '') candidates.push(path.join(path.resolve(resolvedWeb), 'locales'));
  const moduleRoot = path.resolve(__dirname, '../../..');
  candidates.push(path.join(moduleRoot, 'apps/admin-web/public/locales'));
  candidates.push(path.join(moduleRoot, 'apps/admin-web/dist/locales'));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // 试下一个
    }
  }
  return undefined;
}

export function resolveCustomLocaleDirs(options: CustomLocaleDirOptions = {}): CustomLocaleDirs {
  const userDir = options.userDir ?? resolveUserLocalesDir(options.env);
  const bundledDir = options.bundledDir ?? resolveBundledLocalesDir(options.webDist);
  return bundledDir !== undefined ? { userDir, bundledDir } : { userDir };
}
