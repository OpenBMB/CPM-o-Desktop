/**
 * 委派路由判定的小模型客户端：端点 / 密钥 / 模型由 brain 按 brain-router 配置给出（留空继承任务模型），
 * 单次、无工具、temperature 0、输出上限 256。
 *
 * 与 ReAct 客户端（OpenAiLlmClient / AnthropicLlmClient）分开写的原因：判定调用要压时延——
 * 不重试 5xx、不带工具定义，超时由调用方的 AbortSignal 统一掐断。
 * 协议分流同 ReAct：模型名 claude-* 走 Anthropic Messages，其余 OpenAI-compatible。
 *
 * 两个可选参数按「端点 + 模型」自适应（拒收即去掉重发，换端点或模型后复位）：
 * - 关思考（brain-router.disableThinking，默认开）：判定只要一行 JSON，思考型模型先想再答会拖到秒级以上——
 *   按模型带上常见的关思考参数（GLM 系 thinking:{type:"disabled"}、Qwen 系 enable_thinking:false + chat_template_kwargs 等）；
 *   带着它收到 400 / 422（错误体是不是 JSON 都认）就去掉重发一次；
 * - temperature:0：部分新模型（如 claude-sonnet-5）报 400「temperature is deprecated」——只在报错点名时去掉重发。
 * 记住的口径与 brain 的 parallel_tool_calls 回退一致：报错点名了该参数、或去掉后重发成功，才对当前「端点 + 模型」
 * 记住并打 warn；与它无关的 400（重发照样失败）不记，免得把关思考永久关掉。
 */
import type { ToolDefinition } from '@cpmo/protocol';
import { anthropicMessagesUrl, buildPayload, parseAnthropicResponse, usesAnthropicMessages } from './anthropic-client';
import { chatCompletionTokens } from './chat-completion-tokens';
import type { LlmChatResponse, LlmClient, LlmMessage } from './index';

/**
 * 判定输出上限 256：一行 JSON 关思考后实测 20–30 token；整个请求要放得进 4096 上下文的小模型
 * （输入侧截断与估算见 interaction-bridge/delegation-router.ts 的 buildRouterMessages）。
 * 思考关不掉的端点会把推理 token 也算进来、可能把 JSON 截断——那次判定按输出不合法回落规则，不影响正确性。
 */
export const ROUTER_MAX_TOKENS = 256;

const ANTHROPIC_VERSION = '2023-06-01';

export interface RouterLlmSettings {
  endpoint: string;
  model: string;
  /** 判定时关闭思考（brain-router.disableThinking）。 */
  disableThinking?: boolean;
}

interface ChatCompletionBody {
  choices?: Array<{ message?: { content?: string | null } }>;
  error?: { message?: string };
  message?: string;
}

/** 可被端点拒收、拒收后去掉重发的可选参数。 */
type OptionalParam = 'thinking' | 'temperature';

/**
 * 按模型带的关思考参数（OpenAI 兼容端点）。只给已知支持的模型族带——认不出的不带（不白白多一次 400 往返）。
 * Anthropic Messages 默认不开思考（判定请求不带 thinking 块），无需参数。
 *
 * Qwen 系两种写法一起带：百炼（DashScope）认顶层 enable_thinking；vLLM / SGLang 自部署只认
 * chat_template_kwargs.enable_thinking、顶层那个静默忽略——2026-10 在一个自部署的 Qwen3.5 9B 判定模型上实测：
 * 只带顶层参数时照样思考满 256 token（finish=length、正文为空），带上 chat_template_kwargs 后 0.5–1s 出 JSON。
 * 两家对另一种写法都不报错（同次实测 qwen3.7-plus 带两种照常 200）。
 */
export function thinkingOffParams(model: string): Record<string, unknown> | undefined {
  const name = model.toLowerCase();
  if (/(^|[^a-z])(glm|chatglm|zhipu)/.test(name)) return { thinking: { type: 'disabled' } };
  if (/(^|[^a-z])(qwen|qwq)/.test(name)) return { enable_thinking: false, chat_template_kwargs: { enable_thinking: false } };
  if (/(^|[^a-z])(doubao|seed)/.test(name)) return { thinking: { type: 'disabled' } };
  return undefined;
}

/** 错误说明里点名了 temperature（「temperature is deprecated」「unsupported parameter: temperature」…）。 */
function rejectsTemperature(detail: string): boolean {
  return /temperature/i.test(detail);
}

/** 错误说明点名了这个可选参数（点名 = 确认拒收，当即记住）。 */
function namesParam(param: OptionalParam, detail: string): boolean {
  return param === 'temperature' ? rejectsTemperature(detail) : /thinking/i.test(detail);
}

export class RouterLlmClient implements LlmClient {
  /** 被当前「端点 + 模型」拒收过的可选参数（换端点或模型即复位）。 */
  private rejected: { key: string; params: Set<OptionalParam> } = { key: '', params: new Set() };

  constructor(
    private readonly settings: () => RouterLlmSettings,
    private readonly apiKey: () => string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly warn: (message: string) => void = () => {},
  ) {}

  async chat(messages: LlmMessage[], _tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    const settings = this.settings();
    const key = `${settings.endpoint}|${settings.model}`;
    if (this.rejected.key !== key) this.rejected = { key, params: new Set() };
    const anthropic = usesAnthropicMessages(settings.model);
    const thinking = anthropic || settings.disableThinking === false ? undefined : thinkingOffParams(settings.model);
    const memory = this.rejected;
    /** 本次去掉重发、还没确认的参数（重发成功才记住）。 */
    const unconfirmed = new Map<OptionalParam, { status: number; detail: string }>();
    const remember = (param: OptionalParam, status: number, detail: string): void => {
      memory.params.add(param);
      this.warn(`委派路由判定：端点拒收 ${param === 'temperature' ? 'temperature' : '关思考参数'}（http ${status}：${detail.slice(0, 160)}），已去掉重发并对 ${settings.model} 记住`);
    };
    for (let attempt = 0; ; attempt += 1) {
      const send = {
        temperature: !memory.params.has('temperature') && !unconfirmed.has('temperature'),
        thinking: thinking !== undefined && !memory.params.has('thinking') && !unconfirmed.has('thinking'),
      };
      const reply = anthropic ? await this.postAnthropic(settings, messages, send.temperature, signal) : await this.postOpenAi(settings, messages, send, thinking, signal);
      if (reply.ok) {
        for (const [param, failure] of unconfirmed) remember(param, failure.status, failure.detail); // 去掉后成功：确认是它
        return reply.response;
      }
      // 400 / 422 且确实带了可能被拒的可选参数：去掉它重发一次（temperature 被点名就去 temperature，否则去关思考参数）
      const retryable = (reply.status === 400 || reply.status === 422) && attempt < 2;
      const drop: OptionalParam | undefined = !retryable
        ? undefined
        : send.temperature && rejectsTemperature(reply.detail)
          ? 'temperature'
          : send.thinking
            ? 'thinking'
            : undefined;
      if (drop === undefined) throw new Error(`router llm http ${reply.status}: ${reply.detail}`);
      if (namesParam(drop, reply.detail)) remember(drop, reply.status, reply.detail);
      else unconfirmed.set(drop, { status: reply.status, detail: reply.detail });
    }
  }

  private async postAnthropic(
    settings: RouterLlmSettings,
    messages: LlmMessage[],
    temperature: boolean,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; response: LlmChatResponse } | { ok: false; status: number; detail: string }> {
    const key = this.apiKey();
    const payload = {
      ...buildPayload(settings.model, messages, undefined, false, false),
      max_tokens: ROUTER_MAX_TOKENS,
      ...(temperature ? { temperature: 0 } : {}),
    };
    const response = await this.fetchImpl(anthropicMessagesUrl(settings.endpoint), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
        ...(key !== '' ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
    const { body, text } = await readBody(response);
    if (!response.ok || body === null) return { ok: false, status: response.status, detail: errorDetail(body, text) };
    return { ok: true, response: parseAnthropicResponse(body as Parameters<typeof parseAnthropicResponse>[0]) };
  }

  private async postOpenAi(
    settings: RouterLlmSettings,
    messages: LlmMessage[],
    send: { temperature: boolean; thinking: boolean },
    thinking: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; response: LlmChatResponse } | { ok: false; status: number; detail: string }> {
    const response = await this.fetchImpl(`${settings.endpoint.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey()}` },
      body: JSON.stringify({
        model: settings.model,
        messages,
        ...(send.temperature ? { temperature: 0 } : {}),
        ...chatCompletionTokens(settings.endpoint, ROUTER_MAX_TOKENS),
        ...(send.thinking && thinking !== undefined ? thinking : {}),
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    const { body, text } = await readBody(response);
    if (!response.ok || body === null) return { ok: false, status: response.status, detail: errorDetail(body, text) };
    const parsed = body as ChatCompletionBody;
    return { ok: true, response: { content: parsed.choices?.[0]?.message?.content ?? '', toolCalls: [] } };
  }
}

/** 读响应体：先取文本再试 JSON（错误体不是 JSON 时也拿得到原文）。 */
async function readBody(response: Response): Promise<{ body: unknown; text: string }> {
  const text = await response.text().catch(() => '');
  try {
    return { body: text === '' ? null : (JSON.parse(text) as unknown), text };
  } catch {
    return { body: null, text };
  }
}

function errorDetail(body: unknown, text: string): string {
  const parsed = body as { error?: { message?: string } | string; message?: string } | null;
  const message =
    typeof parsed?.error === 'object' ? parsed.error?.message : typeof parsed?.error === 'string' ? parsed.error : parsed?.message;
  return (message ?? text ?? '').toString().trim() || 'bad response';
}
