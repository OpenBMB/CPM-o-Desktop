import { afterEach, describe, expect, it, vi } from 'vitest';
import { brainConfigSpec, OpenAiLlmClient, RouterLlmClient, ROUTER_MAX_TOKENS } from '../src/plugins/brain';

const official = 'https://api.openai.com/v1/';
const messages = [{ role: 'user' as const, content: 'ping' }];

function captureRequests() {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  vi.stubGlobal('fetch', fetchImpl);
  return { bodies, fetchImpl };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Chat Completions 输出上限', () => {
  it.each([
    [official, 'max_completion_tokens', 'max_tokens'],
    ['https://api.openai.com.example.org/v1', 'max_tokens', 'max_completion_tokens'],
  ])('%s：检测、指定输出上限的对话和路由使用同一种参数', async (endpoint, expected, excluded) => {
    const { bodies, fetchImpl } = captureRequests();
    const settings = { endpoint, model: 'gpt-5-mini', timeoutMs: 5000 };
    const key = () => 'test';
    const check = await brainConfigSpec.checkConnection!(settings, key);
    expect(check.ok).toBe(true);
    await new OpenAiLlmClient(() => ({ ...settings, maxTokens: 42 }), key).chat(messages);
    await new RouterLlmClient(() => settings, key, fetchImpl).chat(messages);
    expect(bodies.map((body) => body[expected])).toEqual([8, 42, ROUTER_MAX_TOKENS]);
    for (const body of bodies) expect(body).not.toHaveProperty(excluded);
  });

  it('未指定输出上限时不发送任何上限参数', async () => {
    const { bodies } = captureRequests();
    const client = new OpenAiLlmClient(
      () => ({ endpoint: official, model: 'gpt-5-mini', timeoutMs: 5000 }),
      () => 'test',
    );
    await client.chat(messages);
    expect(bodies[0]).not.toHaveProperty('max_tokens');
    expect(bodies[0]).not.toHaveProperty('max_completion_tokens');
  });
});
