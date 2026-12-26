/**
 * 自定义语言包（i18n-locales.ts + /api/v1/i18n/locales* 路由）：
 * 随包 + 用户目录合并、用户同名覆盖、文件名白名单 / 大小上限 / 坏 JSON / 缺 messages / 字段类型清洗、
 * 每次请求现读（改文件刷新即生效）、解析失败不崩服务；列表 / 详情接口的状态码与响应形状。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  CUSTOM_LOCALE_MAX_BYTES,
  listCustomLocales,
  readCustomLocale,
  resolveBundledLocalesDir,
  resolveUserLocalesDir,
} from '../src/i18n-locales';
import { createApiRouter } from '../src/routes';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-i18n-locales-'));
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function dir(name: string): string {
  const target = path.join(tmp, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
}

function writeJson(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value), 'utf8');
}

function validLocale(native: string, english: string, messages: Record<string, unknown> = { common: { save: native } }): Record<string, unknown> {
  return { native, english, messages };
}

async function listen(customLocales: { userDir?: string; bundledDir?: string }): Promise<string> {
  const app = express();
  app.use('/api/v1', createApiRouter({ customLocales }));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

async function call(base: string, route: string): Promise<{ status: number; code: number; msg: string; data: any }> {
  const response = await fetch(`${base}${route}`);
  return { status: response.status, ...(await response.json()) };
}

describe('custom locale scanning', () => {
  it('随包与用户目录合并，同名用户文件覆盖随包；坏文件列入 valid=false + error', () => {
    const bundledDir = dir('scan-bundled');
    const userDir = dir('scan-user');
    writeJson(path.join(bundledDir, 'es-MX.json'), validLocale('Español (México)', 'Spanish (Mexico)'));
    writeJson(path.join(bundledDir, 'es-ES.json'), validLocale('Español (España)', 'Spanish (Spain)'));
    writeJson(path.join(userDir, 'es-MX.json'), { ...validLocale('Español de México (custom)', 'Mexican Spanish'), config: { namespaces: { appearance: { label: 'Apariencia' } } } });
    fs.writeFileSync(path.join(userDir, 'bad.json'), '{not json', 'utf8');
    writeJson(path.join(userDir, 'empty.json'), { native: 'No Messages' });
    fs.writeFileSync(path.join(userDir, 'big.json'), Buffer.alloc(CUSTOM_LOCALE_MAX_BYTES + 32, 0x20));
    // 文件名白名单外 / 非 json / 内置语言码 / 子目录：全部忽略
    writeJson(path.join(userDir, 'bad name.json'), validLocale('Bad', 'Bad'));
    writeJson(path.join(userDir, 'en.json'), validLocale('Shadow', 'Shadow'));
    writeJson(path.join(userDir, 'EN.json'), validLocale('Shadow', 'Shadow'));
    writeJson(path.join(userDir, 'notes.txt'), { messages: {} });
    fs.mkdirSync(path.join(userDir, 'nested.json'));
    fs.mkdirSync(path.join(userDir, 'sub'));

    const dirs = { bundledDir, userDir };
    const list = listCustomLocales(dirs);
    expect(list.map((item) => item.code)).toEqual(['bad', 'big', 'empty', 'es-ES', 'es-MX']);
    const esMx = list.find((item) => item.code === 'es-MX')!;
    expect(esMx).toMatchObject({ native: 'Español de México (custom)', english: 'Mexican Spanish', source: 'user', valid: true, hasConfig: true });
    expect(list.find((item) => item.code === 'es-ES')).toMatchObject({ source: 'bundled', valid: true, hasConfig: false });
    expect(list.find((item) => item.code === 'bad')).toMatchObject({ valid: false, error: 'invalid_json', source: 'user', native: 'bad', english: 'bad' });
    expect(list.find((item) => item.code === 'empty')).toMatchObject({ valid: false, error: 'missing_messages' });
    expect(list.find((item) => item.code === 'big')).toMatchObject({ valid: false, error: 'file_too_large' });
    expect(list.some((item) => item.code === 'en' || item.code === 'EN')).toBe(false);

    const read = readCustomLocale(dirs, 'es-MX');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.source).toBe('user');
      expect(read.payload.messages).toEqual({ common: { save: 'Español de México (custom)' } });
      expect(read.payload.config).toEqual({ namespaces: { appearance: { label: 'Apariencia' } }, fields: {} });
    }
    // 大小写不敏感查 code
    expect(readCustomLocale(dirs, 'es-mx')).toMatchObject({ ok: true, payload: { code: 'es-MX' } });
  });

  it('坏的用户同名文件不会覆盖有效的随包文件；没有随包时才标 invalid', () => {
    const bundledDir = dir('fallback-bundled');
    const userDir = dir('fallback-user');
    writeJson(path.join(bundledDir, 'es-MX.json'), validLocale('Español (México)', 'Spanish (Mexico)'));
    fs.writeFileSync(path.join(userDir, 'es-MX.json'), '{oops', 'utf8');
    const list = listCustomLocales({ bundledDir, userDir });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ code: 'es-MX', source: 'bundled', valid: true, native: 'Español (México)' });
    expect(readCustomLocale({ bundledDir, userDir }, 'es-MX')).toMatchObject({ ok: true, source: 'bundled' });
  });

  it('消息清洗：只留字符串叶子与对象，其它类型丢弃；config 非法形状忽略；坏 intl 回落 en；目录不存在返回空', () => {
    const dirs = { userDir: dir('sanitize') };
    writeJson(path.join(dirs.userDir, 'xx--Bad.json'), {
      native: '  Test Language  ',
      english: '',
      intl: 'not a valid tag!!',
      htmlLang: 'xx-Test',
      messages: {
        common: { save: 'Guardar', count: 3, flag: true, nested: ['x'], deep: { ok: 'yes' } },
      },
      config: {
        namespaces: { appearance: { label: 'Apariencia', description: '' }, broken: { description: 'no label' }, invalid: 'nope' },
        fields: { 'appearance.theme': { label: 'Tema', help: '  ' }, 'other.x': { help: 'no label' } },
      },
    });
    const read = readCustomLocale(dirs, 'xx--Bad');
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.payload.native).toBe('Test Language');
    expect(read.payload.english).toBe('Test Language');
    expect(read.payload.intl).toBe('en');
    expect(read.payload.htmlLang).toBe('xx-Test');
    expect(read.payload.messages).toEqual({ common: { save: 'Guardar', deep: { ok: 'yes' } } });
    expect(read.payload.config).toEqual({
      namespaces: { appearance: { label: 'Apariencia' } },
      fields: { 'appearance.theme': { label: 'Tema' } },
    });

    expect(listCustomLocales({ userDir: path.join(tmp, 'does-not-exist') })).toEqual([]);
    expect(readCustomLocale({ userDir: path.join(tmp, 'does-not-exist') }, 'es-MX')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('非法 code / 保留内置 code 一律拒绝（防路径穿越）', () => {
    const userDir = dir('codes');
    writeJson(path.join(userDir, 'es-MX.json'), validLocale('Español', 'Spanish'));
    for (const code of ['../es-MX', '..', 'a/b', 'a.b', 'bad name', '', 'en', 'zh-cn', '.hidden']) {
      expect(readCustomLocale({ userDir }, code), code).toEqual({ ok: false, reason: 'invalid_code' });
    }
    expect(readCustomLocale({ userDir }, 'fr')).toEqual({ ok: false, reason: 'invalid_code' });
  });

  it('目录解析：用户目录尊重 CPMO_HOME > CPM_HARNESS_HOME > ~/.cpm-harness；随包目录优先 webDist/locales', () => {
    expect(resolveUserLocalesDir({ CPMO_HOME: '/tmp/new-home', CPM_HARNESS_HOME: '/tmp/old-home' })).toBe(path.join('/tmp/new-home', 'locales'));
    expect(resolveUserLocalesDir({ CPM_HARNESS_HOME: '/tmp/old-home' })).toBe(path.join('/tmp/old-home', 'locales'));
    expect(resolveUserLocalesDir({})).toBe(path.join(os.homedir(), '.cpm-harness', 'locales'));

    const webDist = dir('web-dist');
    const locales = path.join(webDist, 'locales');
    fs.mkdirSync(locales, { recursive: true });
    expect(resolveBundledLocalesDir(webDist)).toBe(locales);
  });
});

describe('/api/v1/i18n/locales routes', () => {
  it('列表 + 详情：合并返回元数据与语言包；改文件后再次请求即生效', async () => {
    const bundledDir = dir('route-bundled');
    const userDir = dir('route-user');
    writeJson(path.join(bundledDir, 'es-MX.json'), validLocale('Español (México)', 'Spanish (Mexico)', { common: { save: 'Guardar' } }));
    const base = await listen({ bundledDir, userDir });

    const listed = await call(base, '/i18n/locales');
    expect(listed.status).toBe(200);
    expect(listed.code).toBe(0);
    expect(listed.data.locales).toEqual([
      expect.objectContaining({ code: 'es-MX', native: 'Español (México)', english: 'Spanish (Mexico)', source: 'bundled', valid: true, hasConfig: false }),
    ]);

    const detail = await call(base, '/i18n/locales/es-MX');
    expect(detail.status).toBe(200);
    expect(detail.data).toMatchObject({ code: 'es-MX', native: 'Español (México)', messages: { common: { save: 'Guardar' } } });
    expect(detail.data.config).toBeUndefined();

    // 用户目录放同名文件覆盖随包；改完不重启直接再请求
    writeJson(path.join(userDir, 'es-MX.json'), validLocale('Español (MX)', 'Mexican Spanish', { common: { save: 'Guardar!' } }));
    const overridden = await call(base, '/i18n/locales/es-MX');
    expect(overridden.data).toMatchObject({ native: 'Español (MX)', messages: { common: { save: 'Guardar!' } } });
    const listedAgain = await call(base, '/i18n/locales');
    expect(listedAgain.data.locales[0]).toMatchObject({ source: 'user', native: 'Español (MX)' });
  });

  it('错误分支：非法 code 400、不存在 404、坏文件 400；缺目录清单为空不 500', async () => {
    const userDir = dir('route-bad');
    const bundledDir = dir('route-bad-bundled');
    fs.writeFileSync(path.join(userDir, 'broken.json'), '{bad', 'utf8');
    const base = await listen({ userDir, bundledDir });

    expect(await call(base, '/i18n/locales/broken.json')).toMatchObject({ status: 400, code: 400, msg: 'i18n.invalid_locale_code' });
    expect(await call(base, '/i18n/locales/broken')).toMatchObject({ status: 400, code: 400, msg: 'i18n.locale_invalid' });
    expect(await call(base, '/i18n/locales/missing')).toMatchObject({ status: 404, code: 404, msg: 'i18n.locale_not_found' });
    expect(await call(base, '/i18n/locales/en')).toMatchObject({ status: 400, code: 400, msg: 'i18n.invalid_locale_code' });
    expect(await call(base, '/i18n/locales/bad.name')).toMatchObject({ status: 400, code: 400, msg: 'i18n.invalid_locale_code' });

    const emptyBase = await listen({ userDir: path.join(tmp, 'no-user-dir'), bundledDir: path.join(tmp, 'no-bundled-dir') });
    expect(await call(emptyBase, '/i18n/locales')).toMatchObject({ status: 200, code: 0, data: { locales: [] } });
  });
});
