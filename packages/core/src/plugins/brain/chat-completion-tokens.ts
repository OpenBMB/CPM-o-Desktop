import { sameOrigin } from './router-config';

/** OpenAI 新模型拒绝 max_tokens，其他兼容端点仍沿用原参数。 */
export function chatCompletionTokens(endpoint: string, limit: number) {
  return sameOrigin(endpoint, 'https://api.openai.com')
    ? { max_completion_tokens: limit }
    : { max_tokens: limit };
}
