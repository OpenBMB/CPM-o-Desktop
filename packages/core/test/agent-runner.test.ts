/**
 * agent-runner 中心单测（§9.5 三件套之三）：二进制缺失 / 未启用 / 未知档位的清晰错误、插件总开关、
 * 旧配置兼容（自定义档位 stream-json 解析）、阻断策略不误拦任务正文、codex 驱动端到端（任务经 stdin、MCP 桥注入
 * token 不进 argv）、超时、并发上限排队与排队中取消、workdir 解析、进度上总线、run_agent 工具（动态描述、≤8KB 结果）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { Context } from 'cordis';
import { TOOL_RESULT_MAX_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { BrainToolExecutor, createRunAgentTool } from '../src/plugins/brain/tools';
import { clearAgentBinaryCache } from '../src/plugins/agent-runner/binaries';

const NODE_BIN = process.execPath;
const FIXTURE = path.resolve(__dirname, 'fixtures/fake-headless-cli.mjs');

const contexts: Context[] = [];
const tmpRoots: string[] = [];

async function createTestContext(): Promise<{ ctx: Context; root: string; fakeBin: string }> {
  const ctx = new Context();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-agent-'));
  tmpRoots.push(root);
  const fakeBin = path.join(root, 'fake-codex');
  fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${NODE_BIN}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  return { ctx, root, fakeBin };
}

function setProfiles(ctx: Context, profiles: Record<string, unknown>): void {
  ctx.configCenter.set('agent-runner', 'profiles', profiles);
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('agent-runner 档位与错误', () => {
  it('二进制缺失：返回清晰错误结果（含安装提示），不 throw', async () => {
    const { ctx } = await createTestContext();
    setProfiles(ctx, { claude: { binPath: '/nonexistent/no-such-claude-bin', mode: 'interactive', timeoutMs: 5_000 } });
    const result = await ctx.agentRunner.run('说你好');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('未找到 Claude Code 可执行文件');
    expect(result.error).toContain('/nonexistent/no-such-claude-bin');
    expect(result.exitCode).toBeNull();
  });

  it('档位未启用 / 未知档位：清晰错误结果（未知档位列出已启用的）', async () => {
    const { ctx } = await createTestContext();
    setProfiles(ctx, { claude: { enabled: false } });
    const disabled = await ctx.agentRunner.run('任务', 'claude');
    expect(disabled.ok).toBe(false);
    expect(disabled.error).toContain('未启用');
    const unknown = await ctx.agentRunner.run('任务', 'gemini');
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain('未知 agent 档位');
    // 内置六档始终可见（旧库没有它们也一样）
    expect(ctx.agentRunner.profiles().map((profile) => profile.name)).toEqual(['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh']);
  });

  it('旧配置兼容：自定义档位（node 跑脚本）按 generic 驱动解析 stream-json，result 成为最终产出，进度带内容上总线', async () => {
    const { ctx } = await createTestContext();
    const script =
      "console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s-legacy'}));" +
      // 进度节流 ≥2s：「开始」立即发，2.1s 后的工具调用进下一个窗口
      "setTimeout(() => console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:'Bash',input:{command:'echo hi'}}]},parent_tool_use_id:null})), 2100);" +
      "setTimeout(() => console.log(JSON.stringify({type:'result',result:'任务完成'})), 2200);";
    setProfiles(ctx, { fake: { binPath: NODE_BIN, extraArgs: ['-e', script], timeoutMs: 10_000, enabled: true } });
    const summaries: string[] = [];
    ctx.bus.subscribe('agent-runner', (message) => summaries.push(message.summary), { subscriber: 'test:agent-runner' });
    const result = await ctx.agentRunner.run('随便什么任务', 'fake');
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.driver).toBe('generic');
    expect(result.resultText).toBe('任务完成');
    expect(result.sessionId).toBe('s-legacy');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(summaries.some((summary) => summary.includes('开始'))).toBe(true);
    expect(summaries.some((summary) => summary.includes('调用 Bash'))).toBe(true);
  });

  it('任务正文里出现 sudo / shutdown 不被阻断模式误拦（只匹配可执行文件与非载荷参数）', async () => {
    const { ctx } = await createTestContext();
    const script = "console.log(JSON.stringify({type:'result',result:'ok:'+process.argv.at(-1)}))";
    setProfiles(ctx, { fake: { binPath: NODE_BIN, extraArgs: ['-e', script], timeoutMs: 10_000 } });
    const result = await ctx.agentRunner.run('请检查 sudo 配置，不要 shutdown 机器', 'fake');
    expect(result.ok).toBe(true);
    expect(result.resultText).toBe('ok:请检查 sudo 配置，不要 shutdown 机器');
  });

  it('插件总开关 agent-runner.enabled=false：直接返回停用说明，不起进程', async () => {
    const { ctx } = await createTestContext();
    setProfiles(ctx, { fake: { binPath: NODE_BIN, extraArgs: ['-e', 'process.exit(0)'] } });
    ctx.configCenter.set('agent-runner', 'enabled', false);
    const result = await ctx.agentRunner.run('任务', 'fake');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('已停用');
    expect(ctx.executor.listRuns(result.taskId)).toHaveLength(0);
  });
});

describe('codex 驱动端到端（假 CLI）', () => {
  it('exec --json --skip-git-repo-check -C <workdir>，任务经 stdin；MCP 桥 token 走环境变量、不进 argv 与日志', async () => {
    const { ctx, root, fakeBin } = await createTestContext();
    const logFile = path.join(root, 'codex.json');
    setProfiles(ctx, {
      codex: { enabled: true, mode: 'headless', binPath: fakeBin, env: { FAKE_LOG: logFile, FAKE_READ_STDIN: '1', FAKE_ECHO_ENV: 'CPM_HARNESS_MCP_TOKEN' } },
    });
    const result = await ctx.agentRunner.run('列出文件并说明', 'codex', { taskId: 'task-codex-1', workdir: 'sub/dir' });
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('headless');
    expect(result.resultText).toBe('收到任务：列出文件并说明');
    expect(result.sessionId).toBe('th_fake_1');
    expect(result.workdir).toBe(path.join('sub', 'dir'));
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
    const seen = JSON.parse(fs.readFileSync(logFile, 'utf8')) as { argv: string[]; cwd: string; env: Record<string, string | null>; stdin: string };
    expect(seen.argv.slice(0, 5)).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', result.workdirAbs]);
    // 未装 user-prompt（权限中心缺席）= 不问，按放手档：danger-full-access
    expect(result.policy).toBe('auto-all');
    expect(seen.argv).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access', '-c', 'approval_policy="never"']));
    expect(seen.argv.some((arg) => arg.startsWith('mcp_servers.cpm_harness.url="http://127.0.0.1:'))).toBe(true);
    expect(seen.stdin).toBe('列出文件并说明');
    const token = seen.env.CPM_HARNESS_MCP_TOKEN ?? '';
    expect(token).toMatch(/^cpmmcp_/);
    expect(seen.argv.join(' ')).not.toContain(token);
    expect(fs.readFileSync(result.logPath ?? '', 'utf8')).not.toContain(token);
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(result.workdirAbs ?? ''));
  });

  it('超时：killed=timeout，说明里指到 timeoutMs 旋钮；非 0 退出：带 stderr 尾部', async () => {
    const { ctx, fakeBin } = await createTestContext();
    setProfiles(ctx, { codex: { enabled: true, mode: 'headless', binPath: fakeBin, timeoutMs: 300, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '5000' } } });
    const timedOut = await ctx.agentRunner.run('慢任务', 'codex');
    expect(timedOut.ok).toBe(false);
    expect(timedOut.killed).toBe('timeout');
    expect(timedOut.error).toContain('timeoutMs');
    setProfiles(ctx, { codex: { enabled: true, mode: 'headless', binPath: fakeBin, env: { FAKE_SCENARIO: 'fail' } } });
    const failed = await ctx.agentRunner.run('坏任务', 'codex');
    expect(failed.ok).toBe(false);
    expect(failed.exitCode).toBe(2);
    expect(failed.error).toContain('model not configured');
  });
});

describe('并发上限与工作目录', () => {
  it('maxConcurrent=1：第二个运行排队（进度报排队），前一个结束后才开始；排队中的运行可被 cancelTask 撤掉', async () => {
    const { ctx, fakeBin } = await createTestContext();
    ctx.configCenter.set('agent-runner', 'maxConcurrent', 1);
    setProfiles(ctx, { codex: { enabled: true, mode: 'headless', binPath: fakeBin, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '400' } } });
    const summaries: string[] = [];
    ctx.bus.subscribe('agent-runner', (message) => summaries.push(message.summary), { subscriber: 'test:queue' });
    const startedAt = Date.now();
    const first = ctx.agentRunner.run('一', 'codex', { taskId: 'q-1' });
    const second = ctx.agentRunner.run('二', 'codex', { taskId: 'q-2' });
    const third = ctx.agentRunner.run('三', 'codex', { taskId: 'q-3' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    ctx.executor.cancelTask('q-3');
    const [a, b, c] = await Promise.all([first, second, third]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(750); // 串行跑完两个 400ms
    expect(c.ok).toBe(false);
    expect(c.killed).toBe('cancelled');
    expect(c.error).toContain('排队中');
    expect(summaries.some((summary) => summary.includes('排队中'))).toBe(true);
  });

  it('workdir：相对子目录自动创建；绝对路径 / 越出工作区拒绝；默认根目录被占用时自动分开目录', async () => {
    const { ctx, fakeBin } = await createTestContext();
    setProfiles(ctx, { codex: { enabled: true, mode: 'headless', binPath: fakeBin, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '300' } } });
    const absolute = await ctx.agentRunner.run('x', 'codex', { taskId: 'w-1', workdir: '/etc' });
    expect(absolute.error).toContain('相对路径');
    const escape = await ctx.agentRunner.run('x', 'codex', { taskId: 'w-1', workdir: '../other' });
    expect(escape.error).toContain('越出');
    const [one, two] = await Promise.all([
      ctx.agentRunner.run('一', 'codex', { taskId: 'w-2' }),
      ctx.agentRunner.run('二', 'codex', { taskId: 'w-2' }),
    ]);
    expect([one.workdir, two.workdir].filter((dir) => dir === '.')).toHaveLength(1);
    const isolated = [one, two].find((result) => result.workdir !== '.');
    expect(isolated?.workdir).toMatch(/^agent-/);
    expect(isolated?.notes?.join(' ')).toContain('自动改用 workdir');
  });
});

describe('子智能体检测网关（就绪清单 / 设置页卡片）', () => {
  it('六个内置档位 + 自定义档位；可执行文件 + --version（带缓存）；默认 ACP 的 claude/codex 检测 npx 并显示钉版本适配器', async () => {
    const { ctx, root } = await createTestContext();
    const versionBin = path.join(root, 'fake-version');
    fs.writeFileSync(versionBin, '#!/bin/sh\necho "fake-cli 9.9.9"\n', { mode: 0o755 });
    setProfiles(ctx, {
      claude: { binPath: '/nonexistent/claude-bin', mode: 'interactive' },
      codex: { enabled: true, binPath: versionBin, mode: 'headless' },
      opencode: { enabled: true, binPath: versionBin, mode: 'headless' },
      grok: { mode: 'acp', binPath: versionBin },
      mine: { binPath: versionBin, driver: 'generic' },
    });
    const { createAgentRunnerGateway } = await import('../src/plugins/agent-runner');
    clearAgentBinaryCache();
    const gateway = createAgentRunnerGateway(ctx.agentRunner);
    const before = gateway.list();
    expect(before.map((item) => item.name)).toEqual(['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh', 'mine']);
    expect(before.find((item) => item.name === 'claude')).toMatchObject({ found: false, isDefault: true, mode: 'interactive', questions: 'native', approvals: true });
    const after = await gateway.refresh();
    const byName = Object.fromEntries(after.map((item) => [item.name, item]));
    expect(byName.codex).toMatchObject({ enabled: true, found: true, version: 'fake-cli 9.9.9', mode: 'headless', modeExplicit: true, approvals: false, questions: 'mcp', viaNpx: false });
    expect(byName.opencode).toMatchObject({ mode: 'headless', modeExplicit: true });
    expect(byName.grok).toMatchObject({ mode: 'acp', found: true, approvals: true });
    expect(byName.mine).toMatchObject({ driver: 'generic', builtin: false, enabled: true, mode: 'headless', questions: 'none' });
    expect(byName.claude?.error).toContain('未找到可执行文件');
    // 没写 mode = 默认 acp：claude / codex 改查 npx，版本显示钉死的适配器。
    // npm 缓存指向空目录：本机若已预热过适配器（~/.npm/_npx 里有），提示会变成「已缓存在本机」，这条用例就随机器状态变了
    const savedNpmCache = process.env.npm_config_cache;
    process.env.npm_config_cache = path.join(root, 'empty-npm-cache');
    onTestFinished(() => {
      if (savedNpmCache === undefined) delete process.env.npm_config_cache;
      else process.env.npm_config_cache = savedNpmCache;
    });
    setProfiles(ctx, { codex: { enabled: true } });
    const acpList = await gateway.refresh();
    const acp = acpList.find((item) => item.name === 'codex');
    expect(acp).toMatchObject({ mode: 'acp', modeExplicit: false, viaNpx: true, approvals: true, questions: 'mcp' });
    expect(acpList.find((item) => item.name === 'claude')).toMatchObject({ mode: 'acp', modeExplicit: false, viaNpx: true, approvals: true, questions: 'mcp' });
    if (acp?.found === true) expect(acp.version).toContain('@agentclientprotocol/codex-acp@2.4.0');
    expect(acp?.installHint).toContain('npx');
  });
});

describe('run_agent 工具', () => {
  it('描述与 profile 取值按已启用档位动态生成；结果 ≤8KB（后台）且带完整输出 fullText；前台面仍截 2048B', async () => {
    const { ctx, fakeBin } = await createTestContext();
    setProfiles(ctx, { claude: { enabled: false }, codex: { enabled: true, mode: 'headless', binPath: fakeBin, env: { FAKE_SCENARIO: 'long-output' } } });
    ctx.configCenter.set('agent-runner', 'defaultProfile', 'codex');
    const tool = createRunAgentTool(ctx);
    const definition = tool.definition.function;
    expect(definition.description).toContain('codex（默认）=Codex');
    expect(definition.description).toContain('workdir');
    expect((definition.parameters as { properties: { profile: { enum?: string[] } } }).properties.profile.enum).toEqual(['codex']);
    const executor = new BrainToolExecutor();
    executor.register(tool, 'builtin');
    const result = await executor.execute('run_agent', JSON.stringify({ task: '写长文', workdir: 'docs' }), { taskId: 'tool-1', surface: 'background' });
    const bytes = Buffer.byteLength(result.spoken, 'utf8');
    expect(bytes).toBeGreaterThan(TOOL_RESULT_MAX_BYTES);
    expect(bytes).toBeLessThanOrEqual(8_192);
    expect(result.spoken).toContain('[子智能体 codex（Codex）｜无头单轮｜放手] 完成');
    expect(result.spoken).toContain('完整日志：');
    expect(result.spoken).toContain('结尾结论');
    expect(result.fullText?.length).toBeGreaterThan(9_000);
    const front = await executor.execute('run_agent', JSON.stringify({ task: '写长文' }), { taskId: 'tool-2', surface: 'frontend' });
    expect(Buffer.byteLength(front.spoken, 'utf8')).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    const bad = await executor.execute('run_agent', JSON.stringify({ profile: 'codex' }), { taskId: 'tool-3' });
    expect(bad.spoken).toContain('参数错误');
  });
});
