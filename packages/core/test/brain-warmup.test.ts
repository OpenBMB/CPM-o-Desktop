/**
 * brain 会话预热单测（warmupEnabled）：
 * - 开关默认关：warmup 是 no-op；
 * - 开启后：注入客户端收到一发最小请求；新鲜窗口内重复 warmup 去重；
 * - 预热失败：永不抛错、不盖新鲜章（下次会话重试）；
 * - 真实端点路径：fetchImpl 收到输出上限为 1 token 的 /chat/completions 请求；
 * - 未配置 API Key（无 key 无注入）：直接跳过（skipped=unconfigured）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

class CountingLlm implements LlmClient {
  calls: LlmMessage[][] = [];
  failNext = false;

  async chat(messages: LlmMessage[], _tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    this.calls.push(messages);
    if (this.failNext) throw new Error('warmup boom');
    return { content: 'pong', toolCalls: [] };
  }
}

async function createCtx(options: { llm?: LlmClient; fetchImpl?: typeof fetch } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, options);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('brain 会话预热（warmupEnabled）', () => {
  it('开关默认关：warmup 为 no-op，不打任何请求（skipped=disabled）', async () => {
    const llm = new CountingLlm();
    const ctx = await createCtx({ llm });
    const result = await ctx.brain.warmup('sess_w0');
    expect(llm.calls).toHaveLength(0);
    expect(result).toMatchObject({ warmed: false, ok: true, skipped: 'disabled' });
  });

  it('开启后打一发最小请求；新鲜窗口内重复 warmup 去重（skipped=fresh）', async () => {
    const llm = new CountingLlm();
    const ctx = await createCtx({ llm });
    ctx.configCenter.set('brain', 'warmupEnabled', true);
    const first = await ctx.brain.warmup('sess_w1');
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]![0]!.content).toBe('ping');
    expect(first).toMatchObject({ warmed: true, ok: true });
    // 新鲜窗口内的第二次会话开场：跳过，不再打
    const second = await ctx.brain.warmup('sess_w2');
    expect(llm.calls).toHaveLength(1);
    expect(second).toMatchObject({ warmed: false, skipped: 'fresh' });
  });

  it('预热失败：永不抛错（ok=false），且不盖新鲜章——下次 warmup 重试', async () => {
    const llm = new CountingLlm();
    llm.failNext = true;
    const ctx = await createCtx({ llm });
    ctx.configCenter.set('brain', 'warmupEnabled', true);
    const failed = await ctx.brain.warmup('sess_w3');
    expect(failed).toMatchObject({ warmed: false, ok: false });
    expect(llm.calls).toHaveLength(1);
    llm.failNext = false;
    const retried = await ctx.brain.warmup('sess_w4'); // 上次失败未盖章 → 重试
    expect(llm.calls).toHaveLength(2);
    expect(retried).toMatchObject({ warmed: true, ok: true });
  });

  it.each([
    ['https://api.openai.com/v1', 'max_completion_tokens', 'max_tokens'],
    ['https://llm.test/v1', 'max_tokens', 'max_completion_tokens'],
  ])('%s：预热只请求一个 token', async (endpoint, expected, excluded) => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    }) as typeof fetch;
    const ctx = await createCtx({ fetchImpl });
    ctx.configCenter.set('brain', 'warmupEnabled', true);
    ctx.configCenter.set('brain', 'endpoint', endpoint);
    ctx.configCenter.set('brain', 'apiKey', 'sk-test');
    await ctx.brain.warmup('sess_w5');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('/chat/completions');
    expect(requests[0]!.body[expected]).toBe(1);
    expect(requests[0]!.body).not.toHaveProperty(excluded);
  });

  it('未配置 API Key（无 key 无注入客户端）：无可预热，直接跳过（skipped=unconfigured）', async () => {
    const requests: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const ctx = await createCtx({ fetchImpl });
    ctx.configCenter.set('brain', 'warmupEnabled', true);
    const result = await ctx.brain.warmup('sess_w6');
    expect(requests).toHaveLength(0);
    expect(result).toMatchObject({ warmed: false, skipped: 'unconfigured' });
  });
});
