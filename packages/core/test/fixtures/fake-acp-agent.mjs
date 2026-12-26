#!/usr/bin/env node
/**
 * 测试替身：最小 ACP agent（NDJSON JSON-RPC over stdio），只给 agent-bridge-acp 测试用。
 * 场景由环境变量 FAKE_ACP_SCENARIO 选；收到的每条消息追加写入 FAKE_ACP_LOG（JSONL）供断言。
 * 其它开关：FAKE_ACP_LOAD=1 声明 loadSession；FAKE_ACP_RESUME=1 声明 session/resume；
 * FAKE_ACP_IGNORE_CANCEL=1 忽略 session/cancel；FAKE_ACP_IGNORE_SIGTERM=1 忽略 SIGTERM；FAKE_ACP_STAY=1 stdin 结束也不退出。
 * FAKE_ACP_SET_MODE=1 支持 session/set_mode（=fail 时回错误）；FAKE_ACP_INITIAL_MODE 设 session/new 回的 currentModeId；
 * FAKE_ACP_INFO_NAME / FAKE_ACP_INFO_VERSION 改 agentInfo（扮演钉版本适配器）；FAKE_ACP_IMAGE=1 声明 promptCapabilities.image。
 * FAKE_ACP_GATE_FILE：coding 场景里提示词带「慢慢做」的一轮，等这个文件出现才收尾（测试借它让一轮一直「在跑」）。
 */
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';

const env = process.env;
const scenario = env.FAKE_ACP_SCENARIO ?? 'basic';
let nextId = 1000;
const waiting = new Map();
let buffer = '';

if (env.FAKE_ACP_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});

function send(msg) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}
function respond(id, result) {
  send({ id, result });
}
function fail(id, code, message) {
  send({ id, error: { code, message } });
}
function request(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
function update(sessionId, upd) {
  send({ method: 'session/update', params: { sessionId, update: upd } });
}
function say(sessionId, text) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

const PERMISSION_OPTIONS = [
  { optionId: 'ok-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'ok-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no-once', name: 'Reject', kind: 'reject_once' },
  { optionId: 'no-always', name: 'Always reject', kind: 'reject_always' },
];

let pendingPrompt; // { id, sessionId }
let sessionMcpServers = [];

async function onPrompt(id, params) {
  const sid = params.sessionId;
  pendingPrompt = { id, sessionId: sid };
  const done = (stopReason, extra = {}) => {
    pendingPrompt = undefined;
    respond(id, { stopReason, ...extra });
  };
  switch (scenario) {
    case 'basic': {
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想' } });
      update(sid, {
        sessionUpdate: 'plan',
        entries: [
          { content: '读代码', priority: 'high', status: 'completed' },
          { content: '改代码', priority: 'high', status: 'in_progress' },
          { content: '跑测试', priority: 'low', status: 'pending' },
        ],
      });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a.ts', kind: 'read', status: 'pending', rawInput: { path: 'a.ts' } });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: 'file body' });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Run make', kind: 'execute', status: 'failed', rawOutput: { exit: 2 } });
      update(sid, { sessionUpdate: 'available_commands_update', availableCommands: [] });
      say(sid, 'Hello ');
      say(sid, 'world');
      update(sid, { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.0123, currency: 'USD' } });
      return done('end_turn', { usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 } });
    }
    case 'permission':
    case 'permission-no-once':
    case 'permission-odd': {
      const options =
        scenario === 'permission'
          ? PERMISSION_OPTIONS
          : scenario === 'permission-no-once'
            ? PERMISSION_OPTIONS.filter((o) => o.kind.endsWith('always'))
            : [{ optionId: 'proceed', name: 'Proceed', kind: 'other' }];
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'Run ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls -la' } });
      const res = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'p1', title: 'Run ls', kind: 'execute', rawInput: { command: 'ls -la' } },
        options,
      });
      say(sid, `PERMISSION:${JSON.stringify(res.result ?? res.error)}`);
      return done('end_turn');
    }
    case 'permission-read-always': {
      // 工作区内只读、但代理只给「一直允许」：标准档也必须问用户
      const res = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'r1', title: 'Read a.ts', kind: 'read', rawInput: { path: 'a.ts' }, locations: [{ path: 'a.ts' }] },
        options: PERMISSION_OPTIONS.filter((o) => o.kind !== 'allow_once'),
      });
      say(sid, `PERMISSION:${JSON.stringify(res.result ?? res.error)}`);
      return done('end_turn');
    }
    case 'permission-default-no': {
      // claude-agent-acp 的形状：Claude 标了 defaultToNo（安全检查类）时拒绝选项排第一；工作区内的写入、带 _meta.claudeCode.toolName
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Write notes.txt', kind: 'edit', status: 'pending', rawInput: { file_path: 'notes.txt', content: 'x' }, locations: [{ path: 'notes.txt' }] });
      const res = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'w1', title: 'Write notes.txt', kind: 'edit', rawInput: { file_path: 'notes.txt', content: 'x' }, locations: [{ path: 'notes.txt' }] },
        options: [
          { optionId: 'reject', name: 'No', kind: 'reject_once' },
          { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
        ],
      });
      say(sid, `PERMISSION:${JSON.stringify(res.result ?? res.error)}`);
      // 同一轮里再来一个普通（允许排第一）的工作区内写入：照策略走
      const plain = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'w2', title: 'Write ok.txt', kind: 'edit', rawInput: { file_path: 'ok.txt', content: 'y' }, locations: [{ path: 'ok.txt' }] },
        options: [
          { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
          { optionId: 'allow-with-updates', name: "Yes, and don't ask again", kind: 'allow_always' },
          { optionId: 'reject', name: 'No', kind: 'reject_once' },
        ],
      });
      say(sid, ` PLAIN:${JSON.stringify(plain.result ?? plain.error)}`);
      return done('end_turn');
    }
    case 'bridge-permission': {
      const res = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'b1', name: 'mcp__cpm_harness__ask_user', title: 'mcp__cpm_harness__ask_user', kind: 'other' },
        options: PERMISSION_OPTIONS,
      });
      say(sid, `PERMISSION:${JSON.stringify(res.result)}`);
      return done('end_turn');
    }
    case 'permission-hang': {
      const res = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'h1', title: 'rm -rf build', kind: 'delete' },
        options: PERMISSION_OPTIONS,
      });
      say(sid, `PERMISSION:${JSON.stringify(res.result)}`);
      return; // 由 session/cancel 收尾
    }
    case 'hang':
      say(sid, 'partial');
      return;
    case 'fs': {
      const a = await request('fs/read_text_file', { sessionId: sid, path: '/etc/hosts' });
      const b = await request('terminal/create', { sessionId: sid, command: 'ls' });
      say(sid, `FS:${a.error?.code},${b.error?.code}`);
      return done('end_turn');
    }
    case 'elicitation': {
      const res = await request('elicitation/create', {
        mode: 'form',
        sessionId: sid,
        message: '需要连接参数',
        requestedSchema: {
          type: 'object',
          properties: {
            db: { type: 'string', title: '数据库', oneOf: [{ const: 'pg', title: 'PostgreSQL' }, { const: 'my', title: 'MySQL' }] },
            port: { type: 'integer', title: '端口' },
            note: { type: 'string', title: '备注' },
          },
          required: ['db', 'port'],
        },
      });
      say(sid, `ELICIT:${JSON.stringify(res.result)}`);
      return done('end_turn');
    }
    case 'echo-env': {
      const names = (env.FAKE_ACP_ECHO_ENV ?? '').split(',').filter(Boolean);
      const picked = Object.fromEntries(names.map((n) => [n, env[n] ?? null]));
      const file = env.FAKE_ACP_READ_FILE;
      const fileInfo = file ? { content: readFileSync(file, 'utf8'), mode: (statSync(file).mode & 0o777).toString(8) } : null;
      say(sid, JSON.stringify({ cwd: process.cwd(), env: picked, file: fileInfo }));
      return done('end_turn');
    }
    case 'crash':
      process.stderr.write('boom: fatal error in fake agent\n');
      process.exit(3);
      return;
    case 'max-tokens':
      say(sid, 'cut');
      return done('max_tokens');
    case 'flood-text': {
      // 3MB 文本分 48 片流出（每片 64KB），再正常收尾：驱动侧本轮文本要有上限
      const piece = 'z'.repeat(65_536);
      for (let i = 0; i < 48; i += 1) say(sid, piece);
      return done('end_turn');
    }
    case 'coding': {
      // coding 前台：正文 + 结尾一行口播摘要（FAKE_ACP_SUMMARY 可换摘要文案）
      // 只看用户的话（运行说明之前）：运行说明里可能引用别的会话的标题（同目录提醒），不算
      if (env.FAKE_ACP_GATE_FILE && JSON.stringify(params.prompt ?? '').split('\\n---\\n')[0].includes('慢慢做')) {
        while (!existsSync(env.FAKE_ACP_GATE_FILE)) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (pendingPrompt?.id !== id) return; // 被取消了
        }
      }
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Edit README.md', kind: 'edit', status: 'completed', rawInput: { path: 'README.md' } });
      say(sid, '已在 README.md 里加了「安装」一节。\n\n');
      say(sid, `【口播摘要】${env.FAKE_ACP_SUMMARY ?? 'README 加好了安装说明，不需要你再做什么。'}`);
      return done('end_turn');
    }
    case 'mcp-ask': {
      // 用 session/new 拿到的 mcpServers 连 MCP 桥，真走一遍 ask_user / report_progress
      const server = sessionMcpServers[0];
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const headers = Object.fromEntries((server?.headers ?? []).map((h) => [h.name, h.value]));
      const client = new Client({ name: 'fake-acp', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
      await client.callTool({ name: 'report_progress', arguments: { note: '开始提问' } });
      const res = await client.callTool({ name: 'ask_user', arguments: { question: '用哪个库？', options: ['pg', 'mysql'] } });
      await client.close();
      say(sid, `MCP:${res.content?.[0]?.text}`);
      return done('end_turn');
    }
    default:
      return done('end_turn');
  }
}

function onMessage(msg) {
  if (env.FAKE_ACP_LOG) appendFileSync(env.FAKE_ACP_LOG, `${JSON.stringify(msg)}\n`);
  if (msg.method === undefined) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    resolve?.(msg);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      if (scenario === 'exit-on-init') {
        process.stderr.write('cannot start: missing config\n');
        process.exit(7);
      }
      return respond(id, {
        protocolVersion: scenario === 'bad-version' ? 99 : 1,
        ...(env.FAKE_ACP_STEERING ? { _meta: { steering: { supported: true } } } : {}),
        agentCapabilities: {
          loadSession: env.FAKE_ACP_LOAD === '1',
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: env.FAKE_ACP_RESUME === '1' ? { resume: {} } : {},
          ...(env.FAKE_ACP_IMAGE === '1' ? { promptCapabilities: { image: true } } : {}),
        },
        authMethods: [],
        agentInfo: { name: env.FAKE_ACP_INFO_NAME ?? 'fake-acp', version: env.FAKE_ACP_INFO_VERSION ?? '0.0.1' },
      });
    case 'session/new':
      if (scenario === 'auth-required') return fail(id, -32000, 'Authentication required');
      sessionMcpServers = params.mcpServers ?? [];
      return respond(id, {
        sessionId: 'sess-new-1',
        ...(env.FAKE_ACP_INITIAL_MODE ? { modes: { currentModeId: env.FAKE_ACP_INITIAL_MODE, availableModes: [{ id: 'default', name: 'Default' }, { id: env.FAKE_ACP_INITIAL_MODE, name: env.FAKE_ACP_INITIAL_MODE }] } } : {}),
      });
    case 'session/set_mode':
      if (env.FAKE_ACP_SET_MODE === 'mismatch') {
        update(params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
        return respond(id, {});
      }
      if (env.FAKE_ACP_SET_MODE === '1') return respond(id, {});
      if (env.FAKE_ACP_SET_MODE === 'fail') return fail(id, -32602, `Mode ${params.modeId} is not available in this session`);
      return fail(id, -32601, `Method not found: ${method}`);
    case 'session/load':
      if (params.sessionId !== 'sess-old') return fail(id, -32602, 'session not found');
      update(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
      say(params.sessionId, 'OLD HISTORY');
      return respond(id, {});
    case 'session/resume':
      if (params.sessionId !== 'sess-old' && params.sessionId !== env.FAKE_ACP_RESUMABLE) return fail(id, -32602, 'session not found');
      return respond(id, {});
    case 'session/prompt':
      void onPrompt(id, params);
      return;
    case '_session/steering': {
      const outcome = env.FAKE_ACP_STEERING;
      if (!outcome || outcome === 'unsupported') return fail(id, -32601, 'Method not found');
      if (outcome === 'hang') return;
      if (outcome === 'late') {
        // 原轮先结束，已发出的追加稍后才收到确认。
        respond(pendingPrompt.id, { stopReason: 'end_turn' });
        pendingPrompt = undefined;
        setTimeout(() => respond(id, { outcome: 'injected' }), 100);
        return;
      }
      return respond(id, { outcome, ...(outcome === 'promptRequired' ? { reason: 'noRunningTurn' } : {}) });
    }
    case 'session/cancel': {
      if (env.FAKE_ACP_IGNORE_CANCEL === '1' || pendingPrompt === undefined) return;
      const cancelled = pendingPrompt;
      pendingPrompt = undefined;
      // 同一块 stdin 里可能先到审批回执、再到 cancel，让前一条回执的 await 先恢复。
      queueMicrotask(() => {
        say(cancelled.sessionId, ' [cancelled]');
        respond(cancelled.id, { stopReason: 'cancelled' });
      });
      return;
    }
    default:
      if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) onMessage(JSON.parse(line));
  }
});
process.stdin.on('end', () => {
  if (env.FAKE_ACP_STAY !== '1') process.exit(0);
});
if (scenario === 'garbage') {
  process.stdout.write('this is not json\n');
  process.stdout.write('{"broken": \n');
}
