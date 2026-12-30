import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { LOCAL_O55_ENDPOINT, type InteractionServerMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenter from '../src/plugins/config-center';
import * as fork from '../src/plugins/fork';
import * as taskSession from '../src/plugins/task-session';
import * as o5 from '../src/plugins/o5-adapter';
import * as brain from '../src/plugins/brain';
import * as transcript from '../src/plugins/session-transcript';
import * as memory from '../src/plugins/foreground-memory';
import * as bridge from '../src/plugins/interaction-bridge';

const contexts: Context[] = [];
const duplexes: Array<{ stop(): void }> = [];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function until(predicate: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const duplex of duplexes.splice(0)) duplex.stop();
  await tick();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function setupLocal(options: { endpoint?: string; queueGate?: boolean; token?: string } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenter);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.endpoint ?? LOCAL_O55_ENDPOINT);
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v5');
  ctx.configCenter.set('o5-adapter', 'generateAudio', true);
  if (options.queueGate !== undefined) ctx.configCenter.set('o5-adapter', 'queueGate', options.queueGate);
  if (options.token !== undefined) ctx.configCenter.set('o5-adapter', 'backendToken', options.token);
  ctx.plugin(fork);
  ctx.plugin(taskSession);
  ctx.plugin(o5, { tokenCounter: { count: async () => ({ tokens: 10, method: 'sdk' }) } });
  ctx.plugin(brain, { llm: { chat: async () => ({ content: 'ok', toolCalls: [] }) } });
  ctx.plugin(transcript);
  ctx.plugin(memory, {
    compressor: { compress: async () => ({ schemaVersion: 1, summary: '', events: [] }) },
    autoStart: false,
  });
  let connections = 0;
  ctx.plugin(bridge, {
    connect: async () => {
      connections += 1;
    },
  });
  await tick();
  ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 20000);
  return { ctx, connections: () => connections };
}

describe('local MiniCPM-o 5.5 single-slot session rotation and LivePilot', () => {
  it('falls back to single-connection rotation even with sessionPrefillEnabled on', async () => {
    const { ctx, connections } = await setupLocal();
    expect(ctx.configCenter.get('interaction', 'sessionPrefillEnabled')).toBe(true);
    expect(ctx.o5.supportsConcurrentStandby).toBe(false);

    const preparedSpy = vi.spyOn(ctx.o5, 'createPreparedSession');
    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplexes.push(duplex);
    duplex.onMessage((m) => messages.push(m));
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, memoryNamespace: 'local-rot' } });
    await tick();

    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'local-gen-1' });
    await until(() => messages.some((m) => m.type === 'session.state' && m.backendPhase === 'ready'));
    expect(connections()).toBe(1);

    ctx.o5.handleServerEvent({
      type: 'response.unit.committed',
      metrics: { kv_cache_length: 20001 },
    });
    await until(() => connections() === 2);
    expect(preparedSpy).not.toHaveBeenCalled();

    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'local-gen-2' });
    await until(() => messages.filter((m) => m.type === 'session.state').at(-1)?.switching === false);
    expect(ctx.o5.sessionGeneration).toBe(2);
  });

  it('skips LivePilot standby preconnect on LOCAL_O55_ENDPOINT and cancels stale standby', async () => {
    const { ctx } = await setupLocal({ endpoint: 'ws://cloud.invalid/v1/realtime' });
    const connectSpy = vi.spyOn(o5.O5WsClient.prototype, 'connect').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(o5.O5WsClient.prototype, 'close');
    const standbyParams = {
      taskPrompt: 'livepilot',
      tools: [{ type: 'function' as const, function: { name: 'delegate_task', description: 'run', parameters: { type: 'object', properties: {} } } }],
    };

    // Cloud endpoint opens a standby socket as expected.
    ctx.o5.prepareLivePilot(standbyParams);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // Switching to local O5.5 cancels the existing standby and never opens a new one.
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', LOCAL_O55_ENDPOINT);
    ctx.o5.prepareLivePilot(standbyParams);
    expect(closeSpy).toHaveBeenCalled();
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('skips competing readCuaText sockets while a local O5.5 session is active', async () => {
    const { ctx } = await setupLocal({ token: 'secret-cloud-token', queueGate: false });
    const connectSpy = vi.spyOn(o5.O5WsClient.prototype, 'connect').mockResolvedValue(undefined);

    ctx.o5.resetTransport({ mediaMode: 'audio', fc: true, livePilotAudio: true });
    ctx.o5.setSession('sess-active', 1);
    const result = await ctx.o5.readCuaText('完成', new AbortController().signal);
    expect(result).toBeUndefined();
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('strips cloud auth headers and forces local gateway queueGate options in idle readCuaText', async () => {
    const { ctx } = await setupLocal({ token: 'secret-cloud-token', queueGate: false });
    let captured: { headers: Record<string, string>; queueGateEnabled: boolean; queueDoneTimeoutMs: number } | undefined;
    vi.spyOn(o5.O5WsClient.prototype, 'connect').mockImplementation(async function (this: o5.O5WsClient) {
      const internal = this as unknown as {
        headers: Record<string, string>;
        queueGateEnabled: boolean;
        queueDoneTimeoutMs: number;
      };
      captured = {
        headers: { ...internal.headers },
        queueGateEnabled: internal.queueGateEnabled,
        queueDoneTimeoutMs: internal.queueDoneTimeoutMs,
      };
      this.dispatch({ type: 'session.closed', reason: 'test_done' });
    });

    ctx.o5.resetTransport({ mediaMode: 'audio', fc: true, livePilotAudio: true });
    const result = await ctx.o5.readCuaText('完成', new AbortController().signal);
    expect(result).toBeUndefined();
    expect(captured).toBeDefined();
    expect(captured!.headers).toEqual({});
    expect(captured!.queueGateEnabled).toBe(true);
    expect(captured!.queueDoneTimeoutMs).toBeGreaterThanOrEqual(120_000);
  });
});
