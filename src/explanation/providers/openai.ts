import {cachedInput} from './prompt-cache.js';
import {estimateTokens} from '../../inference/tokens.js';
import { openAIStrictSchema } from './structured-output.js';
import { SanitizedProviderError, sanitizeProviderFailure } from './error.js';
import type { Provider, Usage } from './types.js';
import type { InferenceControl, StructuredRequest } from '../../inference/types.js';

/** Explicit cloud transport. Credentials are read only at transmission time. */
export function createOpenAIProvider(options: {
  model: string;
  chatgpt?: { accessToken: string; accountBinding: string; expiresAt: number };
  contextTokens?: number;
  maxOutputTokens?: number;
  onResponse?: (response: unknown) => void;
}): Provider & { verifyModel(control?: InferenceControl): Promise<void> } {
  const contextTokens = options.contextTokens ?? 32768;
  const outputLimit = options.maxOutputTokens ?? 2048;
  if (![contextTokens, outputLimit].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('Invalid OpenAI token limits');
  async function request(route: string, control: InferenceControl, body?: unknown) {
    const key = options.chatgpt?.accessToken ?? process.env.OPENAI_API_KEY;
    if (options.chatgpt && options.chatgpt.expiresAt <= Date.now()) throw Error('ChatGPT session expired');
    if (!key) throw Error('OPENAI_API_KEY is missing');
    const signal = AbortSignal.any([
      AbortSignal.timeout(control.timeoutMs ?? 120000),
      ...(control.signal ? [control.signal] : []),
    ]);
    try {
      const response = await fetch('https://api.openai.com/v1/' + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal,
      });
      if (response.ok && options.chatgpt && route === 'responses') {
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '', size = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) throw Error('Subscription stream ended without completion');
            size += value.length;
            if (size > 4 * 1024 * 1024) throw Error('OpenAI response limit exceeded');
            buffer += decoder.decode(value, { stream: true });
            buffer = buffer.replace(/\r\n/g, '\n');
            let end: number;
            while ((end = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
              const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              if (!data || data === '[DONE]') continue;
              const event = JSON.parse(data);
              if (event.type === 'response.completed') return event.response;
              if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error')
                throw new SanitizedProviderError(sanitizeProviderFailure(response.status,
                  { error: event.response?.error ?? event.error ?? { code: event.code, message: event.message } }, response.headers.get('x-request-id'), key));
            }
          }
        } finally { await reader.cancel(); }
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body!.getReader();
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          size += chunk.length;
          if (size > 4 * 1024 * 1024) throw Error('OpenAI response limit exceeded');
          chunks.push(chunk);
        }
      } finally { await reader.cancel(); }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!response.ok) {
        let failure: unknown;
        try { failure = JSON.parse(text); } catch { /* Never expose raw bodies. */ }
        throw new SanitizedProviderError(sanitizeProviderFailure(response.status, failure, response.headers.get('x-request-id'), key));
      }
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof SanitizedProviderError) throw error;
      // Never propagate transport errors, headers or response error bodies containing secrets.
      if (error instanceof Error && /^OpenAI (HTTP \d+|response limit exceeded)$/.test(error.message)) throw error;
      throw Error('OpenAI request failed or cancelled; no retry attempted');
    }
  }
  return {
    id: options.chatgpt ? 'chatgpt-plan' : 'openai-responses', location: 'cloud', implementationVersion: 'responses-v5-stable-schema-count',
    ...(options.chatgpt ? { billingMode: 'chatgpt-plan' as const } : {}),
    settings: { endpoint: 'https://api.openai.com/v1/responses', model: options.model,
      promptCaching: options.chatgpt ? 'implicit-unverified' : 'model-supported-prefix', reasoningEffort: 'low', store: false, strict: true, contextTokens,
      ...(options.chatgpt ? { accountBinding: options.chatgpt.accountBinding, stream: true, outputTokenCap: 'unsupported' } : { serviceTier: 'default', maxOutputTokens: outputLimit }) },
    enforcesTokenLimits: !options.chatgpt,
    getModelLimits: async () => ({ contextTokens, inputOverheadTokens: 4096, maxOutputTokens: outputLimit }),
    async verifyModel(control = {}) {
      const model = await request(options.chatgpt ? 'models' : 'models/' + encodeURIComponent(options.model), control);
      if (options.chatgpt ? !model.models?.some((m: any) => m.slug === options.model && m.visibility === 'list') : model.id !== options.model) throw Error('OpenAI model identity mismatch');
    },
    async generate(r: StructuredRequest) {
      if (r.model !== options.model) throw Error('OpenAI model selection mismatch');
      const maxOutput = Math.min(r.maxOutputTokens ?? outputLimit, outputLimit);
      const estimate = estimateTokens(r, r.model).safetyBound;
      if (estimate > (r.maxInputTokens ?? contextTokens - maxOutput) || estimate + maxOutput > contextTokens)
        throw new SanitizedProviderError({httpStatus:null,code:'local_input_budget_exceeded',message:'OneMinute Analyzer stopped this request before transmission because its input safety allowance was exceeded. No inference was sent.',requestId:null});
      const response = await request('responses', r, {
        model: r.model, ...cachedInput(r,!!options.chatgpt), reasoning: { effort: 'low' },
        store: false,
        ...(options.chatgpt ? { stream: true } : { stream: false, max_output_tokens: maxOutput, truncation: 'disabled', service_tier: 'default' }),
        text: { format: { type: 'json_schema', name: 'change_explanation', strict: true, schema: openAIStrictSchema(r.schema) } },
      });
      const usage: Usage = {
        inputTokens: response.usage?.input_tokens,
        outputTokens: response.usage?.output_tokens,
        cachedInputTokens: response.usage?.input_tokens_details?.cached_tokens,
        cacheWriteTokens: response.usage?.input_tokens_details?.cache_write_tokens,
        cacheWrite30mTokens: response.usage?.input_tokens_details?.cache_write_tokens_details?.ttl_30m_tokens,
        cacheWrite12hTokens: response.usage?.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens,
        reasoningTokens: response.usage?.output_tokens_details?.reasoning_tokens,
      };
      if ([usage.inputTokens,usage.cachedInputTokens,usage.cacheWriteTokens].every(n=>Number.isSafeInteger(n)&&n!>=0)) {
        const ordinary=usage.inputTokens!-usage.cachedInputTokens!-usage.cacheWriteTokens!;
        if(ordinary<0) throw Error('Invalid provider cache accounting');
        usage.uncachedInputTokens=ordinary;
      }
      const content = (response.output ?? []).filter((v: any) => v.type === 'message')
        .flatMap((v: any) => v.content ?? []).filter((v: any) => v.type === 'output_text')
        .map((v: any) => v.text).join('');
      options.onResponse?.({ model: response.model, responseId: response.id, status: response.status, content, usage });
      if (response.status !== 'completed') throw Error('OpenAI response incomplete; no retry attempted');
      // API aliases may resolve to dated model IDs; preserve the actual ID in the audit above.
      if (response.model !== r.model && !response.model?.startsWith(r.model + '-'))
        throw Error('OpenAI response model mismatch');
      return { model: r.model, data: JSON.parse(content), usage };
    },
  };
}
