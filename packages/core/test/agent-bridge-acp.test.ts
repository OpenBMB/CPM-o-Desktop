/**
 * agent-runner 桥接层：ACP 驱动 + 客户端（真子进程跑测试替身 fixtures/fake-acp-agent.mjs）：
 * 握手（不声明 fs/terminal）、事件归一化、审批 allow / deny / 超时 / 内置工具直放、取消（session/cancel → 宽限 → kill）、
 * 续接（resume / load 回放不计入 / 不支持则新开）、fs/terminal 回标准错误、表单提问、启动失败与异常退出、
 * 启动文件 0600 写入与清理，以及经 ACP mcpServers 连 MCP 桥的端到端提问。
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAcpAgent, type AcpRunOptions } from '../src/plugins/agent-runner/bridge/acp-driver';
import { ACP_ADAPTERS } from '../src/plugins/agent-runner/adapters';
import { childProcessSpawn } from '../src/plugins/agent-runner/bridge/acp-spawn';
import { AgentMcpBridge } from '../src/plugins/agent-runner/bridge/mcp-bridge';
import { acpMcpServers, endpointFromRegistration } from '../src/plugins/agent-runner/bridge/mcp-config';
import type {
  AgentAnswer,
  AgentBridgeHandlers,
  AgentEvent,
  AgentPermissionAsk,
  AgentQuestion,
  AgentRunIdentity,
} from '../src/plugins/agent-runner/types';

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-acp-agent.mjs');
const RUN: AgentRunIdentity = { runId: 'run-1', taskId: 'task-1', profile: 'grok', policy: 'ask-all' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'acp-test-'));
  dirs.push(d);
  return d;
}

interface Harness {
  events: AgentEvent[];
  asks: AgentQuestion[];
  authorizations: Array<{ req: AgentPermissionAsk; signal?: AbortSignal }>;
  log: () => Array<{ method?: string; params?: Record<string, unknown> }>;
  options: (scenario: string, extra?: Partial<AcpRunOptions> & { env?: Record<string, string> }) => AcpRunOptions;
}

function harness(
  decide: (req: AgentPermissionAsk) => Promise<'allow' | 'deny'> = async () => 'allow',
  answer: (q: AgentQuestion) => Promise<AgentAnswer> = async () => ({ values: [], freeText: '', deferred: true }),
): Harness {
  const dir = tempDir();
  const logPath = path.join(dir, 'agent-log.jsonl');
  const h: Harness = {
    events: [],
    asks: [],
    authorizations: [],
    log: () =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [],
    options: (scenario, extra = {}) => {
      const { env: extraEnv, ...rest } = extra;
      const handlers: AgentBridgeHandlers = {
        ask: async (_run, q) => {
          h.asks.push(q);
          return answer(q);
        },
        authorize: (_run, req, signal) => {
          h.authorizations.push({ req, ...(signal !== undefined ? { signal } : {}) });
          return decide(req);
        },
        progress: () => undefined,
      };
      return {
        run: RUN,
        spawn: childProcessSpawn,
        handlers,
        launch: { cmd: process.execPath, args: [FIXTURE], env: { FAKE_ACP_SCENARIO: scenario, FAKE_ACP_LOG: logPath, ...extraEnv } },
        cwd: dir,
        env: { PATH: process.env.PATH ?? '' },
        prompt: '做点事',
        onEvent: (e) => h.events.push(e),
        timeouts: { cancelGraceMs: 300, exitGraceMs: 500 },
        ...rest,
      };
    },
  };
  return h;
}

function permissionOutcome(text: string): unknown {
  const m = /PERMISSION:(.*)$/.exec(text);
  return m?.[1] !== undefined ? JSON.parse(m[1]) : undefined;
}

describe('ACP 驱动：握手与事件', () => {
  it('原轮已经完成、正在等追加回执时单独取消运行，不能报成功后再补跑', async () => {
    const cancel = new AbortController();
    const adapter = ACP_ADAPTERS.codex;
    const result = await runAcpAgent(harness().options('basic', {
      env: { FAKE_ACP_INFO_NAME: adapter.pkg, FAKE_ACP_INFO_VERSION: adapter.version, FAKE_ACP_STEERING: 'hang' },
      signal: cancel.signal,
      subscribeFollowUps: (deliver) => {
        const pending = deliver('只读文件');
        return async () => {
          cancel.abort();
          await pending;
        };
      },
    }));
    expect(result).toMatchObject({ isError: true, error: '运行已取消' });
  });

  it('initialize 不声明 fs / terminal；事件归一化；汇总本轮文本与用量', async () => {
    const h = harness();
    const result = await runAcpAgent(h.options('basic', { mcpServers: [{ type: 'http', name: 'x', url: 'http://127.0.0.1:1/mcp', headers: [] }] }));
    expect(result).toMatchObject({ text: 'Hello world', isError: false, stopReason: 'end_turn', sessionId: 'sess-new-1', resumed: false });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: 0.0123 });
    expect(result.agentInfo).toEqual({ name: 'fake-acp', version: '0.0.1' });
    const init = h.log().find((m) => m.method === 'initialize');
    expect(init?.params?.protocolVersion).toBe(1);
    expect(init?.params?.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    const sessionNew = h.log().find((m) => m.method === 'session/new');
    expect(sessionNew?.params?.mcpServers).toEqual([{ type: 'http', name: 'x', url: 'http://127.0.0.1:1/mcp', headers: [] }]);
    expect(h.events).toEqual([
      { kind: 'session', sessionId: 'sess-new-1' },
      { kind: 'thinking', text: '想一想' },
      { kind: 'plan', steps: ['[x] 读代码', '[~] 改代码', '[ ] 跑测试'] },
      { kind: 'tool_start', callId: 't1', name: 'Read a.ts', input: '{"path":"a.ts"}' },
      { kind: 'tool_end', callId: 't1', name: 'Read a.ts', output: 'file body' },
      { kind: 'tool_start', callId: 't2', name: 'Run make' },
      { kind: 'tool_end', callId: 't2', name: 'Run make', output: '{"exit":2}', isError: true },
      { kind: 'text', text: 'Hello ' },
      { kind: 'text', text: 'world' },
      { kind: 'usage', costUsd: 0.0123 },
      { kind: 'usage', inputTokens: 10, outputTokens: 5 },
      { kind: 'final', text: 'Hello world', isError: false },
    ]);
  });

  it('agent 未声明的 MCP 传输（sse）不注入并给出提示；声明了的（http）照常注入', async () => {
    const h = harness();
    const result = await runAcpAgent(
      h.options('basic', {
        mcpServers: [
          { type: 'http', name: 'h', url: 'http://127.0.0.1:1/mcp', headers: [] },
          { type: 'sse', name: 's', url: 'http://127.0.0.1:1/sse', headers: [] },
        ],
      }),
    );
    expect(result.isError).toBe(false);
    expect(result.warnings).toEqual(['agent 未声明 MCP sse 传输支持，未注入 MCP server：s']);
    const sessionNew = h.log().find((m) => m.method === 'session/new');
    expect((sessionNew?.params?.mcpServers as Array<{ name: string }>).map((m) => m.name)).toEqual(['h']);
  });

  it('非 JSON 噪声行被忽略；max_tokens 记为错误收尾', async () => {
    const h = harness();
    expect((await runAcpAgent(h.options('garbage'))).isError).toBe(false);
    const cut = await runAcpAgent(h.options('max-tokens'));
    expect(cut).toMatchObject({ text: 'cut', isError: true, stopReason: 'max_tokens' });
    expect(cut.error).toContain('max_tokens');
  });

  it('fs / terminal 请求回标准 Method not found（-32601）', async () => {
    const h = harness();
    expect((await runAcpAgent(h.options('fs'))).text).toBe('FS:-32601,-32601');
  });
});

describe('ACP 驱动：审批', () => {
  it('allow → allow_once；deny → reject_once；授权卡拿到工具名 / 参数 / 风险', async () => {
    const allow = harness(async () => 'allow');
    const r1 = await runAcpAgent(allow.options('permission'));
    expect(permissionOutcome(r1.text)).toEqual({ outcome: { outcome: 'selected', optionId: 'ok-once' } });
    expect(allow.authorizations[0]?.req).toEqual({ tool: 'Run ls', input: '{"command":"ls -la"}', risk: 'exec', targets: { paths: [], complete: true } });
    expect(allow.events.some((e) => e.kind === 'permission_request' && e.tool === 'Run ls')).toBe(true);
    const deny = harness(async () => 'deny');
    const r2 = await runAcpAgent(deny.options('permission'));
    expect(permissionOutcome(r2.text)).toEqual({ outcome: { outcome: 'selected', optionId: 'no-once' } });
  });

  it('没有一次性选项时退到 always；选项都不认识时回 cancelled', async () => {
    const h = harness(async () => 'allow');
    expect(permissionOutcome((await runAcpAgent(h.options('permission-no-once'))).text)).toEqual({
      outcome: { outcome: 'selected', optionId: 'ok-always' },
    });
    const odd = harness(async () => 'deny');
    expect(permissionOutcome((await runAcpAgent(odd.options('permission-odd'))).text)).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('我方超时（handlers 一直不答）→ 按拒绝处理，并 abort 传给 handlers 的 signal', async () => {
    const h = harness(() => new Promise(() => undefined));
    const result = await runAcpAgent(h.options('permission', { timeouts: { permissionMs: 150, cancelGraceMs: 300, exitGraceMs: 500 } }));
    expect(permissionOutcome(result.text)).toEqual({ outcome: { outcome: 'selected', optionId: 'no-once' } });
    expect(h.authorizations[0]?.signal?.aborted).toBe(true);
  });

  it('MCP 桥内置工具（mcp__cpm_harness__ask_user）的审批直接放行，不打扰用户', async () => {
    const h = harness(async () => 'deny');
    const result = await runAcpAgent(h.options('bridge-permission', { bridgeServerName: 'cpm_harness' }));
    expect(permissionOutcome(result.text)).toEqual({ outcome: { outcome: 'selected', optionId: 'ok-once' } });
    expect(h.authorizations).toHaveLength(0);
  });
});

describe('ACP 驱动：取消', () => {
  it('prompt 中取消：发 session/cancel，agent 回 cancelled 后正常收尾', async () => {
    const h = harness();
    const controller = new AbortController();
    const result = await runAcpAgent(
      h.options('hang', {
        signal: controller.signal,
        onEvent: (event) => {
          h.events.push(event);
          if (event.kind === 'text' && event.text === 'partial') controller.abort();
        },
      }),
    );
    expect(result).toMatchObject({ isError: true, stopReason: 'cancelled', error: '运行已取消', text: 'partial [cancelled]' });
    expect(h.log().some((m) => m.method === 'session/cancel' && m.params?.sessionId === 'sess-new-1')).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('agent 不理 cancel 也不理 SIGTERM：宽限后 SIGKILL，拿到已流出的文本', async () => {
    const h = harness();
    const controller = new AbortController();
    const started = Date.now();
    const result = await runAcpAgent(
      h.options('hang', {
        signal: controller.signal,
        onEvent: (event) => {
          h.events.push(event);
          if (event.kind === 'text' && event.text === 'partial') controller.abort();
        },
        env: { FAKE_ACP_IGNORE_CANCEL: '1', FAKE_ACP_IGNORE_SIGTERM: '1', FAKE_ACP_STAY: '1' },
      }),
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ isError: true, stopReason: 'cancelled', text: 'partial' });
    expect(result.exitCode).toBeNull();
  });

  it('取消时挂起的审批立即以 cancelled 收场', async () => {
    const controller = new AbortController();
    const h = harness(() => {
      controller.abort();
      return new Promise(() => undefined);
    });
    const result = await runAcpAgent(h.options('permission-hang', { signal: controller.signal }));
    expect(permissionOutcome(result.text.replace(' [cancelled]', ''))).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(result.stopReason).toBe('cancelled');
  });

  it('启动前已取消：不启动进程', async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const result = await runAcpAgent(h.options('basic', { signal: controller.signal }));
    expect(result).toMatchObject({ isError: true, stopReason: 'cancelled' });
    expect(h.log()).toHaveLength(0);
  });
});

describe('ACP 驱动：续接', () => {
  it('声明 session/resume → 用 resume 续上原会话', async () => {
    const h = harness();
    const result = await runAcpAgent(h.options('basic', { resumeSessionId: 'sess-old', env: { FAKE_ACP_RESUME: '1', FAKE_ACP_LOAD: '1' } }));
    expect(result).toMatchObject({ resumed: true, sessionId: 'sess-old', text: 'Hello world' });
    expect(h.log().map((m) => m.method)).toContain('session/resume');
    expect(h.log().map((m) => m.method)).not.toContain('session/new');
  });

  it('只声明 loadSession → 用 load 续上；回放的历史不产出事件、不计入文本', async () => {
    const h = harness();
    const result = await runAcpAgent(h.options('basic', { resumeSessionId: 'sess-old', env: { FAKE_ACP_LOAD: '1' } }));
    expect(result).toMatchObject({ resumed: true, sessionId: 'sess-old', text: 'Hello world' });
    expect(JSON.stringify(h.events)).not.toContain('OLD HISTORY');
  });

  it('不支持续接 / 续接失败 → 新开会话并给出原因', async () => {
    const unsupported = harness();
    const r1 = await runAcpAgent(unsupported.options('basic', { resumeSessionId: 'sess-old' }));
    expect(r1).toMatchObject({ resumed: false, sessionId: 'sess-new-1' });
    expect(r1.resumeError).toContain('不支持续接');
    const missing = harness();
    const r2 = await runAcpAgent(missing.options('basic', { resumeSessionId: 'gone', env: { FAKE_ACP_LOAD: '1' } }));
    expect(r2).toMatchObject({ resumed: false, sessionId: 'sess-new-1', isError: false });
    expect(r2.resumeError).toContain('session not found');
  });
});

describe('ACP 驱动：表单提问 / 失败 / 启动文件 / MCP 桥端到端', () => {
  it('elicitation/create 表单逐字段提问并回填（选项标题映射回 const，整数解析）', async () => {
    const answers: Record<string, AgentAnswer> = {
      数据库: { values: ['PostgreSQL'], freeText: '', deferred: false },
      端口: { values: [], freeText: '5432', deferred: false },
      备注: { values: [], freeText: '', deferred: true },
    };
    const h = harness(undefined, async (q) => answers[q.question.split('\n')[1] ?? ''] ?? { values: [], freeText: '', deferred: true });
    const result = await runAcpAgent(h.options('elicitation'));
    expect(result.text).toBe('ELICIT:{"action":"accept","content":{"db":"pg","port":5432}}');
    expect(h.asks.map((q) => q.options)).toEqual([['PostgreSQL', 'MySQL'], undefined, undefined]);
  });

  it('可执行文件不存在 / 启动即退出 / 中途崩溃 / 协议版本不符 / 需要登录：都给出清晰错误', async () => {
    const h = harness();
    const missing = await runAcpAgent({ ...h.options('basic'), launch: { cmd: '/nonexistent/acp-agent', args: [] } });
    expect(missing.isError).toBe(true);
    expect(missing.error).toContain('未找到可执行文件');
    const early = await runAcpAgent(h.options('exit-on-init'));
    expect(early.error).toContain('提前退出');
    expect(early.error).toContain('cannot start: missing config');
    const crash = await runAcpAgent(h.options('crash'));
    expect(crash).toMatchObject({ isError: true, sessionId: 'sess-new-1', exitCode: 3 });
    expect(crash.error).toContain('boom: fatal error');
    expect((await runAcpAgent(h.options('bad-version'))).error).toContain('协议版本不受支持');
    expect((await runAcpAgent(h.options('auth-required'))).error).toContain('需要先在本机登录');
    expect(h.events.filter((e) => e.kind === 'final').every((e) => e.kind === 'final' && e.isError === true)).toBe(true);
  });

  it('launch.files 启动前以 0600 写入、结束后删除；launch.env 覆盖基础环境；cwd 生效', async () => {
    const h = harness();
    const dir = tempDir();
    const file = path.join(dir, 'nested', 'patch.yml');
    const opts = h.options('echo-env', { env: { FAKE_ACP_ECHO_ENV: 'FOO,PATH_SET', FAKE_ACP_READ_FILE: file, FOO: 'from-launch' } });
    opts.env = { ...opts.env, FOO: 'from-base', PATH_SET: 'yes' };
    opts.launch.files = [{ path: file, content: 'secret: 1\n', mode: 0o600 }];
    const result = await runAcpAgent(opts);
    const echoed = JSON.parse(result.text);
    expect(echoed.env).toEqual({ FOO: 'from-launch', PATH_SET: 'yes' });
    expect(echoed.file).toEqual({ content: 'secret: 1\n', mode: '600' });
    expect(realpathSync(echoed.cwd)).toBe(realpathSync(opts.cwd));
    expect(existsSync(file)).toBe(false);
  });

  it('经 ACP mcpServers 连上 MCP 桥：agent 调 ask_user 拿到用户回答、report_progress 进进度流', async () => {
    const progress: string[] = [];
    const bridge = new AgentMcpBridge({
      ask: async (run, q) => ({ values: [q.options?.[0] ?? ''], freeText: `${run.runId}`, deferred: false }),
      authorize: async () => 'deny',
      progress: (_run, note) => progress.push(note),
    });
    try {
      const reg = await bridge.register(RUN);
      const h = harness();
      const result = await runAcpAgent(h.options('mcp-ask', { mcpServers: acpMcpServers(endpointFromRegistration(reg)) }));
      expect(result.text).toBe('MCP:[用户回答] 选择：pg；补充：run-1');
      expect(progress).toEqual(['开始提问']);
      await reg.revoke();
    } finally {
      await bridge.stop();
    }
  });
});
