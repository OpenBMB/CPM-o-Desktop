/**
 * 子智能体默认全走 ACP 之后的回归（N1）：
 * - Claude 适配器的 ACP 安全对等：建会话后强制 session/set_mode default（适配器会把工作区 .claude/settings.local.json 的
 *   permissions.defaultMode 当初始模式；切不过去就拒跑），「默认拒绝」（拒绝选项排第一 = Claude 的 defaultToNo）任何档位都问人；
 * - 适配器缓存：npm 缓存位置 / npx 目录哈希 / 完整性判定、已缓存直接用宿主 node 起入口、未缓存经 npx；进程工作目录不在任务工作区；
 * - 预热：已缓存只握手、缓存坏了删目录重下、下载失败翻成人话；网关给出适配器状态与预热进度；就绪说明；
 * - 下载失败的人话说明（各类 npm / 网络错误）。
 * 全部用测试替身（fixtures/fake-acp-agent.mjs 扮演适配器、假 npx 扮演下载）；唯一用到真 npx 的用例把源指到 127.0.0.1:9、缓存指到
 * 临时目录（连接立即被拒，不连外网、不碰真实 npm 缓存）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { UserPrompt } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import {
  ACP_ADAPTERS,
  ADAPTER_PROCESS_DIR,
  ADAPTER_INSTALL_QUIET_MS,
  adapterCacheStatus,
  clearIncompleteAdapterCache,
  adapterFailureText,
  adapterLoginText,
  explainAdapterFailure,
  isAdapterLoginError,
  nodeSatisfies,
  npmCacheDir,
  npxInstallDir,
  processGroupSpawn,
  resolveAdapterLaunch,
  warmAdapter,
  type AcpAdapterDriver,
  type AdapterWarmupProgress,
} from '../src/plugins/agent-runner/adapters';
import { clearAgentBinaryCache } from '../src/plugins/agent-runner/binaries';
import type { AgentSpawn } from '../src/plugins/agent-runner/bridge/acp-spawn';
import { CLAUDE_ACP_DEFAULT_NO_NOTE, claudeAcpPermissionHint } from '../src/plugins/agent-runner/bridge/agent-policy';
import { planAcpLaunch } from '../src/plugins/agent-runner/bridge/acp-commands';
import { runAcpAgent } from '../src/plugins/agent-runner/bridge/acp-driver';
import { childProcessSpawn, collectTail } from '../src/plugins/agent-runner/bridge/acp-spawn';
import type { AcpRequestPermissionRequest } from '../src/plugins/agent-runner/bridge/acp-types';
import type { AgentBridgeHandlers, AgentPermissionAsk } from '../src/plugins/agent-runner/types';

const ACP_FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const tmpRoots: string[] = [];
const contexts: Context[] = [];
const savedEnv = new Map<string, string | undefined>();

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-acpdef-'));
  tmpRoots.push(dir);
  return dir;
}

/** 临时改宿主环境变量（测完还原）：缓存检测按 process.env 算 npm 缓存目录。 */
function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * 在 cacheDir 里按 npx 的布局装一个假适配器（入口 = 测试替身 ACP agent）。complete=false 模拟下载中断（没有隐藏锁文件）；
 * lockKey='realpath' 模拟安装根落在符号链接下时 arborist 写的锁文件键（从字面路径走到真实路径的相对路径，2026-10-02 真机实测）。
 */
function installFakeAdapter(
  cacheDir: string,
  driver: AcpAdapterDriver,
  opts: { complete?: boolean; version?: string; entry?: string; engines?: string; lockKey?: 'plain' | 'realpath' } = {},
): { dir: string; entry: string } {
  const info = ACP_ADAPTERS[driver];
  const dir = npxInstallDir(info.spec, cacheDir);
  const pkgDir = path.join(dir, 'node_modules', ...info.pkg.split('/'));
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  const entry = path.join(pkgDir, 'dist', 'index.js');
  fs.writeFileSync(entry, opts.entry ?? `await import(${JSON.stringify(pathToFileURL(ACP_FIXTURE).href)});\n`);
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: info.pkg, version: opts.version ?? info.version, type: 'module', bin: { [info.bin]: 'dist/index.js' }, engines: { node: opts.engines ?? '>=18' } }),
  );
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { [info.pkg]: `^${info.version}` } }));
  if (opts.complete !== false) {
    const key = opts.lockKey === 'realpath' ? path.relative(dir, fs.realpathSync(pkgDir)) : `node_modules/${info.pkg}`;
    fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { [key]: { version: opts.version ?? info.version } } }));
  }
  return { dir, entry };
}

/** 假 npx：被当成 npx 调用时先把假适配器「装」进缓存目录，再扮演适配器；其余命令照常按进程组起。 */
function fakeNpxSpawn(cacheDir: string, opts: { failWith?: string; seen?: string[][] } = {}): AgentSpawn {
  return (cmd, args, spawnOpts) => {
    opts.seen?.push([cmd, ...args]);
    if (path.basename(cmd) !== 'npx') return processGroupSpawn(cmd, args, spawnOpts);
    if (opts.failWith !== undefined) {
      const script = `process.stderr.write(${JSON.stringify(opts.failWith)} + '\\n'); process.exit(1);`;
      return processGroupSpawn(process.execPath, ['-e', script], spawnOpts);
    }
    const spec = args[args.indexOf('-y') + 1] ?? '';
    const driver = (Object.keys(ACP_ADAPTERS) as AcpAdapterDriver[]).find((id) => ACP_ADAPTERS[id].spec === spec) ?? 'claude';
    installFakeAdapter(cacheDir, driver);
    return processGroupSpawn(process.execPath, [ACP_FIXTURE], spawnOpts);
  };
}

async function center(tier: 'cautious' | 'standard' | 'hands-off' = 'standard'): Promise<{ ctx: Context; root: string; prompts: UserPrompt[] }> {
  const root = tmp();
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('permission', 'tier', tier);
  const prompts: UserPrompt[] = [];
  ctx.userPrompt.subscribe((event) => {
    if (event.type === 'opened') prompts.push(event.prompt);
  });
  return { ctx, root, prompts };
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function readJsonl(file: string): Array<{ method?: string; params?: Record<string, unknown> }> {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> }) : [];
}

function permissionRequest(kinds: string[]): AcpRequestPermissionRequest {
  return { sessionId: 's', toolCall: { toolCallId: 't' }, options: kinds.map((kind, index) => ({ optionId: `o${index}`, name: kind, kind })) };
}

describe('Claude 适配器（ACP）安全对等', () => {
  it('启动计划：claude 建会话后强制 set_mode default 且必须成功；带「默认拒绝」提示；openhands 仍是可失败的 always-ask；codex 不切', () => {
    for (const policy of ['ask-all', 'workspace-auto', 'auto-all'] as const) {
      const plan = planAcpLaunch('claude', { configDir: '/c', policy });
      expect(plan.sessionMode).toBe('default');
      expect(plan.sessionModeRequired).toBe(true);
      expect(plan.permissionHint).toBe(claudeAcpPermissionHint);
      expect(plan.sessionMeta).toEqual({ claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } });
    }
    const openhands = planAcpLaunch('openhands', { configDir: '/c' });
    expect(openhands.sessionMode).toBe('always-ask');
    expect(openhands.sessionModeRequired).toBeUndefined();
    expect(openhands.permissionHint).toBeUndefined();
    const codex = planAcpLaunch('codex', { configDir: '/c' });
    expect(codex.sessionMode).toBeUndefined();
    expect(codex.permissionHint).toBeUndefined();
  });

  it('「默认拒绝」识别：拒绝选项排第一才算；允许排第一 / 没有选项 / 形状不对都不算', () => {
    expect(claudeAcpPermissionHint(permissionRequest(['reject_once', 'allow_once']))).toBe(CLAUDE_ACP_DEFAULT_NO_NOTE);
    expect(claudeAcpPermissionHint(permissionRequest(['reject_always', 'allow_once', 'allow_always']))).toBe(CLAUDE_ACP_DEFAULT_NO_NOTE);
    expect(claudeAcpPermissionHint(permissionRequest(['allow_once', 'allow_always', 'reject_once']))).toBeUndefined();
    expect(claudeAcpPermissionHint(permissionRequest([]))).toBeUndefined();
    expect(claudeAcpPermissionHint({ sessionId: 's', toolCall: {}, options: 'junk' } as unknown as AcpRequestPermissionRequest)).toBeUndefined();
    expect(CLAUDE_ACP_DEFAULT_NO_NOTE.startsWith('【')).toBe(true); // 前端按「【」开头放进 notice
  });

  it('真子进程：必须的 set_mode 失败 → 不发 prompt、按失败收尾并说明原因；代理不认 set_mode 同样拒跑', async () => {
    for (const setMode of ['fail', undefined]) {
      const dir = tmp();
      const logFile = path.join(dir, 'log.jsonl');
      const result = await runAcpAgent({
        run: { runId: 'r', taskId: 't', profile: 'claude', policy: 'auto-all' },
        spawn: childProcessSpawn,
        handlers: { ask: async () => ({ values: [], freeText: '', deferred: true }), authorize: async () => 'allow', progress: () => undefined },
        launch: { cmd: process.execPath, args: [ACP_FIXTURE], env: { FAKE_ACP_LOG: logFile, FAKE_ACP_INITIAL_MODE: 'auto', ...(setMode !== undefined ? { FAKE_ACP_SET_MODE: setMode } : {}) } },
        cwd: dir,
        env: { PATH: process.env.PATH ?? '' },
        prompt: '写个文件',
        sessionMode: 'default',
        sessionModeRequired: true,
        timeouts: { cancelGraceMs: 300, exitGraceMs: 500 },
      });
      expect(result.isError).toBe(true);
      expect(result.error).toContain('没能把子智能体切到逐项确认模式（default）');
      expect(result.error).toContain('.claude/settings.local.json');
      const sent = readJsonl(logFile);
      expect(sent.some((message) => message.method === 'session/set_mode')).toBe(true);
      expect(sent.some((message) => message.method === 'session/prompt')).toBe(false);
    }
  });

  it('真子进程：初始模式被改成 auto 时先切回 default 再发 prompt', async () => {
    const dir = tmp();
    const logFile = path.join(dir, 'log.jsonl');
    const result = await runAcpAgent({
      run: { runId: 'r', taskId: 't', profile: 'claude', policy: 'workspace-auto' },
      spawn: childProcessSpawn,
      handlers: { ask: async () => ({ values: [], freeText: '', deferred: true }), authorize: async () => 'allow', progress: () => undefined },
      launch: { cmd: process.execPath, args: [ACP_FIXTURE], env: { FAKE_ACP_LOG: logFile, FAKE_ACP_INITIAL_MODE: 'auto', FAKE_ACP_SET_MODE: '1' } },
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      prompt: '写个文件',
      sessionMode: 'default',
      sessionModeRequired: true,
      timeouts: { cancelGraceMs: 300, exitGraceMs: 500 },
    });
    expect(result.isError).toBe(false);
    const methods = readJsonl(logFile).map((message) => message.method).filter(Boolean);
    expect(methods.indexOf('session/set_mode')).toBeGreaterThan(methods.indexOf('session/new'));
    expect(methods.indexOf('session/prompt')).toBeGreaterThan(methods.indexOf('session/set_mode'));
    expect(readJsonl(logFile).find((message) => message.method === 'session/set_mode')?.params).toEqual({ sessionId: 'sess-new-1', modeId: 'default' });
  });

  it('真子进程（放手档）：「默认拒绝」的工作区内写入也转给用户（forceAsk + 注明），普通写入照策略自动放行、只选单次允许', async () => {
    const dir = tmp();
    const asks: AgentPermissionAsk[] = [];
    // 模拟 agent-runner 的回调：forceAsk 的交给「用户」（这里拒绝），其余按放手档放行
    const handlers: AgentBridgeHandlers = {
      ask: async () => ({ values: [], freeText: '', deferred: true }),
      authorize: async (_run, request) => {
        asks.push(request);
        return request.forceAsk === true ? 'deny' : 'allow';
      },
      progress: () => undefined,
    };
    const plan = planAcpLaunch('claude', { configDir: dir, policy: 'auto-all' });
    const result = await runAcpAgent({
      run: { runId: 'r', taskId: 't', profile: 'claude', policy: 'auto-all' },
      spawn: childProcessSpawn,
      handlers,
      launch: { cmd: process.execPath, args: [ACP_FIXTURE], env: { FAKE_ACP_SCENARIO: 'permission-default-no', FAKE_ACP_SET_MODE: '1' } },
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      prompt: '写两个文件',
      ...(plan.sessionMode !== undefined ? { sessionMode: plan.sessionMode } : {}),
      sessionModeRequired: plan.sessionModeRequired === true,
      ...(plan.permissionHint !== undefined ? { permissionHint: plan.permissionHint } : {}),
      timeouts: { cancelGraceMs: 300, exitGraceMs: 500 },
    });
    expect(result.isError).toBe(false);
    expect(asks).toHaveLength(2);
    expect(asks[0]).toMatchObject({ forceAsk: true, note: CLAUDE_ACP_DEFAULT_NO_NOTE, risk: 'write' });
    expect(asks[1]?.forceAsk).toBeUndefined();
    expect(result.text).toContain('PERMISSION:{"outcome":{"outcome":"selected","optionId":"reject"}}');
    // 放手档放行普通请求时也只选单次允许：不选 allow_always（适配器会把规则写进工作区 .claude/settings.local.json）
    expect(result.text).toContain('PLAIN:{"outcome":{"outcome":"selected","optionId":"allow-once"}}');
  });
});

describe('适配器缓存：位置 / 目录 / 完整性 / 启动方式', () => {
  it('npm 缓存目录：环境变量 → 用户级 .npmrc 的 cache= → ~/.npm；npx 目录 = sha512(规格) 前 16 位（与 npm 7–11 一致）', () => {
    const home = tmp();
    expect(npmCacheDir({ HOME: home }, home)).toBe(path.join(home, '.npm'));
    expect(npmCacheDir({ HOME: home, npm_config_cache: '/x/cache' }, home)).toBe('/x/cache');
    expect(npmCacheDir({ HOME: home, NPM_CONFIG_CACHE: '~/c2' }, home)).toBe(path.join(home, 'c2'));
    fs.writeFileSync(path.join(home, '.npmrc'), '; 注释\nregistry=https://registry.npmmirror.com/\ncache = "${HOME}/my-npm-cache"\n');
    expect(npmCacheDir({ HOME: home }, home)).toBe(path.join(home, 'my-npm-cache'));
    const rc = path.join(home, 'other.npmrc');
    fs.writeFileSync(rc, 'cache=~/rc-cache\n');
    expect(npmCacheDir({ HOME: home, npm_config_userconfig: rc }, home)).toBe(path.join(home, 'rc-cache'));
    // 2026-10-02 本机真实 npx 冷装两个适配器得到的目录名
    expect(path.basename(npxInstallDir(ACP_ADAPTERS.claude.spec, '/c'))).toBe('747dc0f1f9d88cdb');
    expect(path.basename(npxInstallDir(ACP_ADAPTERS.codex.spec, '/c'))).toBe('418c4d09cf1582a6');
    expect(ACP_ADAPTERS.claude).toMatchObject({ pkg: '@agentclientprotocol/claude-agent-acp', version: '0.85.0', bin: 'claude-agent-acp' });
    expect(ACP_ADAPTERS.codex).toMatchObject({ pkg: '@agentclientprotocol/codex-acp', version: '2.1.1', bin: 'codex-acp' });
  });

  it('完整性：没目录 = 未缓存；没有隐藏锁文件（下载中断）/ 版本不对 / 缺入口 = 未缓存并说明；齐全 = 已缓存', () => {
    const cache = tmp();
    const env = { HOME: cache, npm_config_cache: cache };
    expect(adapterCacheStatus('claude', env)).toEqual({ cached: false, dir: npxInstallDir(ACP_ADAPTERS.claude.spec, cache) });
    installFakeAdapter(cache, 'claude', { complete: false });
    expect(adapterCacheStatus('claude', env)).toMatchObject({ cached: false, problem: expect.stringContaining('不完整') });
    const other = tmp();
    installFakeAdapter(other, 'codex', { version: '2.0.0' });
    expect(adapterCacheStatus('codex', { HOME: other, npm_config_cache: other })).toMatchObject({ cached: false });
    const full = tmp();
    const { entry } = installFakeAdapter(full, 'codex');
    expect(adapterCacheStatus('codex', { HOME: full, npm_config_cache: full })).toEqual({ cached: true, dir: npxInstallDir(ACP_ADAPTERS.codex.spec, full), entry, engines: '>=18' });
    fs.rmSync(entry);
    expect(adapterCacheStatus('codex', { HOME: full, npm_config_cache: full })).toMatchObject({ cached: false, problem: expect.stringContaining('入口') });
    // 安装根在符号链接下（macOS 的 /tmp、/var/folders）：锁文件键是「字面路径 → 真实路径」的相对路径，照样认
    const linkedReal = tmp();
    const linked = path.join(tmp(), 'cache-link');
    fs.symlinkSync(linkedReal, linked);
    installFakeAdapter(linked, 'claude', { lockKey: 'realpath' });
    const lock = JSON.parse(fs.readFileSync(path.join(npxInstallDir(ACP_ADAPTERS.claude.spec, linked), 'node_modules', '.package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };
    expect(Object.keys(lock.packages)[0]).toMatch(/^\.\.\//);
    expect(adapterCacheStatus('claude', { HOME: linked, npm_config_cache: linked }).cached).toBe(true);
  });

  it('装到一半的目录（下载被杀）：静默超过阈值才删（另一次运行可能正在下）；完整缓存 / 没目录不动', () => {
    const cache = tmp();
    const env = { HOME: cache, npm_config_cache: cache };
    const { dir } = installFakeAdapter(cache, 'claude', { complete: false });
    const status = adapterCacheStatus('claude', env);
    expect(status.problem).toBeDefined();
    expect(clearIncompleteAdapterCache(status, Date.now())).toBe(false); // 刚写过：可能正在下载
    expect(fs.existsSync(dir)).toBe(true);
    expect(clearIncompleteAdapterCache(status, Date.now() + ADAPTER_INSTALL_QUIET_MS + 1_000)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(clearIncompleteAdapterCache(adapterCacheStatus('claude', env), Date.now() + ADAPTER_INSTALL_QUIET_MS + 1_000)).toBe(false);
    const full = tmp();
    installFakeAdapter(full, 'codex');
    const ok = adapterCacheStatus('codex', { HOME: full, npm_config_cache: full });
    expect(clearIncompleteAdapterCache(ok, Date.now() + ADAPTER_INSTALL_QUIET_MS + 1_000)).toBe(false);
    expect(fs.existsSync(ok.dir)).toBe(true);
  });

  it('启动方式：已缓存 → 宿主 node 直接起入口（不透传 npm 变量）；未缓存 / 宿主 node 太旧 → npx -y 钉版本（透传 npm 源与缓存位置）', () => {
    const cache = tmp();
    const env = { HOME: cache, npm_config_cache: cache, PATH: '' };
    const cold = resolveAdapterLaunch('claude', { env });
    expect(cold).toMatchObject({ cached: false, args: ['-y', '@agentclientprotocol/claude-agent-acp@0.85.0'] });
    expect(path.basename(cold.cmd)).toBe('npx');
    expect(cold.envAllowlist).toEqual(expect.arrayContaining(['npm_config_registry', 'NPM_CONFIG_REGISTRY', 'npm_config_cache', 'npm_config_userconfig']));
    const { entry } = installFakeAdapter(cache, 'claude', { engines: '>=22' });
    const warm = resolveAdapterLaunch('claude', { env, nodePath: '/opt/node', nodeVersion: '22.23.3' });
    expect(warm).toMatchObject({ cmd: '/opt/node', args: [entry], cached: true, envAllowlist: [] });
    expect(resolveAdapterLaunch('claude', { env, nodeVersion: '20.11.0' }).cached).toBe(false);
    expect(nodeSatisfies('>=22', '22.0.0')).toBe(true);
    expect(nodeSatisfies('>=22.5', '22.4.9')).toBe(false);
    expect(nodeSatisfies('^18 || ^20', '16.0.0')).toBe(true); // 认不出的写法按满足
    expect(nodeSatisfies(undefined, '16.0.0')).toBe(true);
  });
});

describe('适配器失败说明（人话）', () => {
  const cases: Array<[string, string, string]> = [
    ['npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/@agentclientprotocol%2fclaude-agent-acp failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org', '连不上 npm 源', 'network'],
    ['npm error code ECONNREFUSED connect ECONNREFUSED 127.0.0.1:9', '连不上 npm 源', 'network'],
    ['agent 无响应：initialize 超时（180000ms）', '下载超时', 'timeout'],
    ['npm error code ETARGET\nnpm error notarget No matching version found for @agentclientprotocol/claude-agent-acp@0.85.0.', '找不到 @agentclientprotocol/claude-agent-acp@0.85.0', 'not-found'],
    ['npm error code EACCES\nnpm error syscall mkdir\nnpm error path /Users/x/.npm/_npx', '没有权限写 npm 的缓存目录', 'permission'],
    ['npm error code ENOSPC no space left on device', '磁盘空间不够', 'disk'],
    ['npm error code EINTEGRITY sha512-abc integrity checksum failed', '校验没通过', 'integrity'],
    ['npm warn EBADENGINE Unsupported engine { required: { node: ">=22" } }', 'Node.js 版本太旧', 'node'],
    ['未找到可执行文件：npx（请先安装该 CLI 或配置 binPath）', '找不到 npx', 'npx-missing'],
    ['agent 进程提前退出（退出码 9009）', '本机', 'local-launch'],
    ['[stderr] "node" 不是内部或外部命令，也不是可运行的程序', '本机', 'local-launch'],
    ["'node' is not recognized as an internal or external command", '本机', 'local-launch'],
    ['未找到可执行文件：C:\\Program Files\\nodejs\\npx.cmd', '找不到 npx', 'npx-missing'],
    ['something completely different', 'Claude 适配器没能启动', 'unknown'],
    ['Failed to load C:\\network\\tools\\adapter.js', '原因尚不明确', 'unknown'],
    ['npm error code ENOTCACHED\nnpm error request to https://registry.example.invalid failed: cache mode is only-if-cached', '原因尚不明确', 'unknown'],
  ];
  it.each(cases)('%s → %s', (raw, expected, reason) => {
    const failure = explainAdapterFailure('claude', raw);
    expect(failure.reason).toBe(reason);
    expect(failure.message).toContain(expected);
    expect(failure.message).toContain('预热适配器');
    expect(failure.message).toContain('原生适配');
    if (reason === 'local-launch' || reason === 'unknown') expect(failure.message).not.toMatch(/检查网络|联网下载/);
    expect(failure.detail.length).toBeLessThanOrEqual(600);
  });

  it('握上手但没登录（ACP auth_required）：说明去终端登录，不自动登录', () => {
    expect(isAdapterLoginError('agent 需要先在本机登录：Authentication required')).toBe(true);
    expect(isAdapterLoginError('Not logged in · Please run /login')).toBe(true);
    expect(isAdapterLoginError('connect ECONNREFUSED')).toBe(false);
    expect(adapterLoginText('claude', 'agent 需要先在本机登录：Authentication required')).toContain('请在终端运行一次 `claude` 按提示登录');
    expect(adapterLoginText('codex', undefined)).toContain('`codex login`');
  });

  it('区分缓存损坏、本地命令缺失和未知原因，保留技术细节', () => {
    expect(explainAdapterFailure('claude', 'Error: Cannot find module', { cached: true })).toMatchObject({ reason: 'cache-broken', message: expect.stringContaining('本机缓存的 Claude 适配器没能启动') });
    expect(explainAdapterFailure('codex', 'spawn node ENOENT', { cached: true }).reason).toBe('local-launch');
    expect(explainAdapterFailure('claude', undefined, { exitCode: 9009 }).reason).toBe('local-launch');
    expect(explainAdapterFailure('codex', 'error token 9009')).toMatchObject({ reason: 'unknown', message: expect.stringContaining('Codex 适配器没能启动') });
    expect(adapterFailureText('claude', 'boom')).toMatch(/（技术细节：boom）$/);
    expect(adapterFailureText('claude', undefined)).not.toContain('技术细节');
    const mixed = explainAdapterFailure('claude', 'agent 进程提前退出（退出码 9009）\n[stderr] "node" 不是内部或外部命令\nnpm error code 1');
    expect(mixed.detail).toContain('退出码 9009');
    expect(mixed.detail).toContain('不是内部或外部命令');
  });
});

// 简体中文 cmd.exe 的“不是内部或外部命令”（CP936）。
const cmdError = Buffer.from('b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1ee', 'hex');

describe('适配器启动诊断', () => {
  it('同一条 stderr 中的 UTF-8、CP936 分行识别，分片位置不影响中文、emoji 或无换行的末行', async () => {
    const utf8 = '原样保留 � 和 🙂\r\n';
    const bytes = Buffer.concat([Buffer.from(utf8), cmdError]);
    for (let i = 1; i < bytes.length; i++) {
      const stream = new PassThrough();
      const tail = collectTail(stream, 'win32');
      stream.write(bytes.subarray(0, i));
      stream.end(bytes.subarray(i));
      expect(await tail()).toBe(utf8 + '不是内部或外部命令');
    }
  });

  it('超长行跨分片仍保留 UTF-8，下一行重新识别编码，尾部保持有界', async () => {
    const stream = new PassThrough();
    const tail = collectTail(stream, 'win32');
    const bytes = Buffer.from('x'.repeat(10_000) + '🙂\n');
    stream.write(bytes.subarray(0, -3));
    stream.write(bytes.subarray(-3));
    stream.end(cmdError);
    const text = await tail();
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).toMatch(/🙂\n不是内部或外部命令$/);
  });

  it('非 Windows 不回退到 CP936', async () => {
    const stream = new PassThrough();
    const tail = collectTail(stream, 'linux');
    stream.end(cmdError);
    expect(await tail()).toBe(cmdError.toString('utf8'));
  });

  it('预热：本机启动命令不存在时保留现有缓存，不重下适配器', async () => {
    const cache = tmp();
    const { entry } = installFakeAdapter(cache, 'claude');
    const spawn: AgentSpawn = () => {
      throw new Error('spawn node ENOENT');
    };
    const result = await warmAdapter('claude', { cwd: tmp(), env: { npm_config_cache: cache }, spawn, pollMs: 5 });
    expect(result).toMatchObject({ ok: false, reason: 'local-launch', downloaded: false, status: { cached: true } });
    expect(fs.existsSync(entry)).toBe(true);
  });

  it('预热：进程先退出也能收到分片 stderr，不把本机启动失败归到网络', async () => {
    const spawn: AgentSpawn = () => {
      const stderr = new PassThrough();
      const bytes = Buffer.from('子进程🙂');
      stderr.write(bytes.subarray(0, 1));
      setImmediate(() => stderr.end(bytes.subarray(1)));
      return { stdin: new PassThrough(), stdout: new PassThrough(), stderr, exited: Promise.resolve(9009), kill: () => undefined };
    };
    const result = await warmAdapter('claude', { cwd: tmp(), env: { npm_config_cache: tmp() }, spawn, pollMs: 5 });
    expect(result.detail).toContain('子进程🙂');
    expect(result.reason).toBe('local-launch');
    expect(result.message).not.toContain('检查网络');
  });

  it.runIf(process.platform === 'win32')('会话和预热：本机命令失败时保留中文和退出码，使用同一分类', async () => {
    const bin = tmp();
    const cache = tmp();
    fs.writeFileSync(path.join(bin, 'stderr.bin'), cmdError);
    fs.writeFileSync(path.join(bin, 'npx.cmd'), '@echo off\r\ntype "%~dp0stderr.bin" 1>&2\r\nexit /b 9009\r\n');
    setEnv('PATH', bin + path.delimiter + process.env.PATH);
    setEnv('npm_config_cache', cache);
    expect(resolveAdapterLaunch('claude').cmd).toBe(path.join(bin, 'npx.cmd'));
    const { ctx } = await center();
    const result = await ctx.agentRunner.run('hello', 'claude', { taskId: 'acp-local-failure' });
    expect(result.error).toContain('不是内部或外部命令');
    expect(result.error).toContain('退出码 9009');
    expect(result.error).not.toContain('检查网络');
    const warm = await warmAdapter('claude', { cwd: tmp(), pollMs: 5 });
    expect(warm.reason).toBe('local-launch');
    expect(warm.detail).toContain('不是内部或外部命令');
    expect(result.error).toContain(warm.message);
  });
});

describe('适配器预热', () => {
  it('已缓存：只握手不下载；缓存坏了：删掉这个规格自己的目录、经 npx 重下并验证', async () => {
    const cache = tmp();
    const cwd = tmp();
    const env = { HOME: cache, npm_config_cache: cache, PATH: process.env.PATH ?? '' };
    installFakeAdapter(cache, 'claude');
    const seen: string[][] = [];
    const ok = await warmAdapter('claude', { cwd, env, spawn: fakeNpxSpawn(cache, { seen }) });
    expect(ok).toMatchObject({ ok: true, downloaded: false, version: '0.0.1', status: { cached: true } });
    expect(ok.message).toContain('已在本机缓存');
    expect(seen.every(([cmd]) => path.basename(cmd ?? '') !== 'npx')).toBe(true);
    // 入口改成立即崩溃：握手失败 → 删目录 → 假 npx 重装 → 验证通过
    installFakeAdapter(cache, 'claude', { entry: 'process.exit(9);\n' });
    const stray = path.join(npxInstallDir(ACP_ADAPTERS.claude.spec, cache), 'stray.txt');
    fs.writeFileSync(stray, 'x');
    const phases: AdapterWarmupProgress['phase'][] = [];
    const repaired = await warmAdapter('claude', { cwd, env, spawn: fakeNpxSpawn(cache, { seen }), onProgress: (progress) => phases.push(progress.phase), pollMs: 20 });
    expect(repaired).toMatchObject({ ok: true, downloaded: true, status: { cached: true } });
    expect(repaired.message).toContain('已下载并验证');
    expect(fs.existsSync(stray)).toBe(false);
    expect(phases).toEqual(expect.arrayContaining(['checking', 'verifying', 'downloading']));
    expect(seen.some(([cmd, ...args]) => path.basename(cmd ?? '') === 'npx' && args.join(' ') === '-y @agentclientprotocol/claude-agent-acp@0.85.0')).toBe(true);
  });

  it('下载失败：按原因给人话 + 技术细节，缓存仍是未缓存', async () => {
    const cache = tmp();
    const env = { HOME: cache, npm_config_cache: cache, PATH: process.env.PATH ?? '' };
    const failed = await warmAdapter('codex', {
      cwd: tmp(),
      env,
      spawn: fakeNpxSpawn(cache, { failWith: 'npm error code ENOTFOUND\nnpm error network getaddrinfo ENOTFOUND registry.npmjs.org' }),
    });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe('network');
    expect(failed.message).toContain('Codex 适配器（约 150 MB）');
    expect(failed.message).toContain('连不上 npm 源');
    expect(failed.detail).toBe('code ENOTFOUND / network getaddrinfo ENOTFOUND registry.npmjs.org');
    expect(failed.status.cached).toBe(false);
  });

  it('真 npx（源指向 127.0.0.1:9、缓存在临时目录）：连接被拒 → 人话失败，不留子进程、不碰真实缓存', async () => {
    const cache = tmp();
    const rc = path.join(cache, 'npmrc');
    fs.writeFileSync(rc, 'registry=http://127.0.0.1:9/\nfetch-retries=0\nfetch-timeout=5000\nupdate-notifier=false\naudit=false\nfund=false\n');
    const env = { HOME: process.env.HOME ?? cache, PATH: process.env.PATH ?? '', npm_config_cache: cache, npm_config_userconfig: rc, LANG: 'C' };
    const result = await warmAdapter('claude', { cwd: tmp(), env, timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/连不上 npm 源|找不到 npx|没能启动/);
    expect(result.message).toContain('预热适配器');
    expect(result.status.cached).toBe(false);
  }, 90_000);
});

describe('运行时（经 agent-runner）：默认 ACP 的 claude 走缓存里的适配器', () => {
  it('已缓存：宿主 node 起入口，进程工作目录是 harness 自己的空目录（不是任务工作区），会话 cwd 是工作区；建会话后切 default', async () => {
    const cache = tmp();
    installFakeAdapter(cache, 'claude');
    setEnv('npm_config_cache', cache);
    setEnv('NPM_CONFIG_CACHE', undefined);
    const { ctx, root } = await center('standard');
    const logFile = path.join(root, 'acp.jsonl');
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { env: { FAKE_ACP_SCENARIO: 'echo-env', FAKE_ACP_LOG: logFile, FAKE_ACP_SET_MODE: '1', FAKE_ACP_INITIAL_MODE: 'acceptEdits' } } });
    const result = await ctx.agentRunner.run('看看环境', 'claude', { taskId: 'acp-cached-1' });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ ok: true, mode: 'acp', driver: 'claude' });
    const echoed = JSON.parse(result.resultText ?? '{}') as { cwd: string };
    expect(fs.realpathSync(echoed.cwd)).toBe(fs.realpathSync(path.join(root, 'ws', ADAPTER_PROCESS_DIR)));
    const sent = readJsonl(logFile);
    expect(fs.realpathSync(String(sent.find((message) => message.method === 'session/new')?.params?.cwd))).toBe(fs.realpathSync(result.workdirAbs ?? ''));
    expect(sent.find((message) => message.method === 'session/set_mode')?.params).toMatchObject({ modeId: 'default' });
    expect(result.notes?.join(' ') ?? '').not.toContain('首次使用');
  });

  it('执行策略（允许清单）拦下缓存适配器的启动：照原文说策略拦截，不误报成「缓存损坏」', async () => {
    const cache = tmp();
    installFakeAdapter(cache, 'claude');
    setEnv('npm_config_cache', cache);
    setEnv('NPM_CONFIG_CACHE', undefined);
    const { ctx } = await center('standard');
    ctx.configCenter.set('executor', 'allowPrefixes', ['npx']);
    const result = await ctx.agentRunner.run('写个文件', 'claude', { taskId: 'acp-policy-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('策略拦截');
    expect(result.error).not.toContain('缓存可能损坏');
  });

  it('已缓存但 CLI 没登录（session/new 回 auth_required）：结果说明去终端登录', async () => {
    const cache = tmp();
    installFakeAdapter(cache, 'claude');
    setEnv('npm_config_cache', cache);
    setEnv('NPM_CONFIG_CACHE', undefined);
    const { ctx } = await center('standard');
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { env: { FAKE_ACP_SCENARIO: 'auth-required' } } });
    const result = await ctx.agentRunner.run('写个文件', 'claude', { taskId: 'acp-auth-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Claude 在这台电脑上还没登录');
    expect(result.error).toContain('`claude`');
  });

  it('未缓存且 npx 下载失败：进度先说「首次使用：正在下载」，结果是人话说明（预热 / 切回原生适配）', async () => {
    const cache = tmp();
    const rc = path.join(cache, 'npmrc');
    fs.writeFileSync(rc, 'registry=http://127.0.0.1:9/\nfetch-retries=0\nfetch-timeout=5000\nupdate-notifier=false\n');
    setEnv('npm_config_cache', cache);
    setEnv('npm_config_userconfig', rc);
    // 经 npx / npm 跑测试时它们会把用户 ~/.npmrc 的源导出成 npm_config_registry，适配器原样透传、压过上面 npmrc 的
    // 127.0.0.1:9——这条用例就会真去下 130 MB 的适配器。源只认临时 npmrc 里那一行
    setEnv('npm_config_registry', undefined);
    setEnv('NPM_CONFIG_REGISTRY', undefined);
    setEnv('NPM_CONFIG_USERCONFIG', undefined);
    const { ctx } = await center('standard');
    const summaries: string[] = [];
    ctx.bus.subscribe('agent-runner', (message) => summaries.push(message.summary), { subscriber: 'test:adapter' });
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { timeoutMs: 60_000 } });
    const result = await ctx.agentRunner.run('写个文件', 'claude', { taskId: 'acp-cold-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/连不上 npm 源|找不到 npx|没能启动|下载超时/);
    expect(result.error).toContain('预热适配器');
    expect(result.error).toContain('原生适配');
    expect(result.notes?.join(' ')).toContain('首次使用：正在联网下载 Claude 适配器（约 130 MB）');
    expect(summaries.some((summary) => summary.includes('首次使用'))).toBe(true);
    expect(fs.existsSync(path.join(npxInstallDir(ACP_ADAPTERS.claude.spec, cache), 'node_modules', '.package-lock.json'))).toBe(false);
  }, 90_000);
});

describe('网关：适配器状态与预热', () => {
  it('默认 ACP 的 claude / codex 带适配器状态与「原生适配」备选；预热进行中 → 完成，状态翻成已缓存', async () => {
    const cache = tmp();
    setEnv('npm_config_cache', cache);
    setEnv('NPM_CONFIG_CACHE', undefined);
    const { ctx } = await center('standard');
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true }, grok: { enabled: true, binPath: '/nonexistent/grok' } });
    const { createAgentRunnerGateway } = await import('../src/plugins/agent-runner');
    clearAgentBinaryCache();
    const gateway = createAgentRunnerGateway(ctx.agentRunner);
    const before = Object.fromEntries(gateway.list().map((item) => [item.name, item]));
    expect(before.claude).toMatchObject({ mode: 'acp', viaNpx: true, nativeMode: 'interactive', adapter: { spec: '@agentclientprotocol/claude-agent-acp@0.85.0', version: '0.85.0', cached: false, downloadMb: 130 } });
    expect(before.claude?.installHint).toContain('预热适配器');
    expect(before.codex).toMatchObject({ mode: 'acp', nativeMode: 'headless', adapter: { cached: false, downloadMb: 150 } });
    expect(before.grok?.adapter).toBeUndefined();
    expect(before.grok?.nativeMode).toBeUndefined();
    // 切到原生适配：不再有适配器状态
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { mode: 'interactive' }, codex: { enabled: true } });
    expect(gateway.list().find((item) => item.name === 'claude')).toMatchObject({ mode: 'interactive', modeExplicit: true, viaNpx: false, nativeMode: 'interactive' });
    expect(gateway.list().find((item) => item.name === 'claude')?.adapter).toBeUndefined();
    // 预热 codex：先把假适配器放进缓存（真实场景由 npx 下载），网关立即返回进行中，随后完成
    installFakeAdapter(cache, 'codex');
    const started = gateway.warmup?.('codex');
    expect(started?.adapter?.warmup).toMatchObject({ state: 'running' });
    const finished = await waitFor(() => {
      const item = gateway.list().find((entry) => entry.name === 'codex');
      return item?.adapter?.warmup?.state !== 'running' ? item : undefined;
    });
    expect(finished.adapter).toMatchObject({ cached: true, warmup: { state: 'ok', downloaded: false } });
    expect(finished.adapter?.warmup?.message).toContain('Codex 适配器 2.1.1 已在本机缓存');
    expect(finished).toMatchObject({ found: true, version: '@agentclientprotocol/codex-acp@2.1.1（已缓存）' });
    expect(gateway.warmup?.('nope')).toBeUndefined();
    // 非适配器档位预热：照常返回状态、不起任务
    expect(gateway.warmup?.('grok')?.adapter).toBeUndefined();
  });
});
