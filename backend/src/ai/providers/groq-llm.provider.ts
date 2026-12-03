import { Injectable } from '@nestjs/common';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmMessage,
  LlmProviderAdapter,
  LlmProviderError,
  LlmToolCall,
  LlmToolDeclaration,
} from './llm-provider.types';

const GROQ_CHAT_COMPLETIONS_URL =
  'https://api.groq.com/openai/v1/chat/completions';

@Injectable()
export class GroqLlmProvider implements LlmProviderAdapter {
  public readonly providerId = 'groq' as const;

  public getPrimaryModel(): string {
    return process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
  }

  public getFallbackModel(): string {
    return process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-120b';
  }

  public isConfigured(): boolean {
    return Boolean(process.env.GROQ_API_KEY?.trim());
  }

  /**
   * Normalizes JSON schema types (e.g. @google/genai Type.OBJECT -> "object")
   * so shared tool declarations work cleanly with Groq's OpenAI-compatible API.
   */
  public normalizeSchema(schema: any): any {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) {
      return schema.map((item) => this.normalizeSchema(item));
    }
    const normalized: Record<string, any> = {};
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'type' && typeof value === 'string') {
        normalized[key] = value.toLowerCase();
      } else if (key === 'type' && Array.isArray(value)) {
        normalized[key] = value.map((v) =>
          typeof v === 'string' ? v.toLowerCase() : v,
        );
      } else {
        normalized[key] = this.normalizeSchema(value);
      }
    }
    return normalized;
  }

  public toGroqTools(tools: LlmToolDeclaration[]): any[] {
    return tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: this.normalizeSchema(tool.parameters || { type: 'object', properties: {} }),
      },
    }));
  }

  public toGroqMessages(
    systemInstruction: string,
    messages: LlmMessage[],
  ): any[] {
    const groqMessages: any[] = [
      {
        role: 'system',
        content: systemInstruction,
      },
    ];

    for (const msg of messages) {
      if (msg.role === 'user') {
        groqMessages.push({
          role: 'user',
          content: msg.text || '',
        });
      } else if (msg.role === 'assistant') {
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          groqMessages.push({
            role: 'assistant',
            content: msg.text || null,
            tool_calls: msg.toolCalls.map((call, index) => ({
              id: call.id || `call_${index + 1}`,
              type: 'function',
              function: {
                name: call.name,
                arguments: JSON.stringify(call.args || {}),
              },
            })),
          });
        } else {
          groqMessages.push({
            role: 'assistant',
            content: msg.text || '',
          });
        }
      } else if (msg.role === 'tool') {
        groqMessages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId || 'call_1',
          content:
            typeof msg.toolResult === 'string'
              ? msg.toolResult
              : JSON.stringify(msg.toolResult ?? { error: 'Missing tool result' }),
        });
      }
    }

    return groqMessages;
  }

  public async generate(
    request: LlmGenerateRequest,
  ): Promise<LlmGenerateResponse> {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      throw new LlmProviderError(
        'GROQ_API_KEY is not configured.',
        'groq',
        'auth',
        false,
      );
    }

    const model = request.modelOverride || this.getPrimaryModel();
    const startMs = Date.now();

    const body: Record<string, any> = {
      model,
      messages: this.toGroqMessages(request.systemInstruction, request.messages),
      temperature: request.temperature ?? 0.3,
      max_completion_tokens: request.maxOutputTokens ?? 650,
    };

    const hasTools = Boolean(request.tools && request.tools.length > 0);
    if (hasTools) {
      body.tools = this.toGroqTools(request.tools!);
      if (request.toolChoice) {
        body.tool_choice = request.toolChoice;
      }
    } else if (request.responseFormat) {
      // Groq restricts combining tool calling with strict structured outputs,
      // so response_format is only applied on non-tool turns.
      if (
        request.responseFormat.type === 'json_schema' &&
        request.responseFormat.jsonSchema
      ) {
        body.response_format = {
          type: 'json_schema',
          json_schema: {
            name: request.responseFormat.jsonSchema.name,
            strict: request.responseFormat.jsonSchema.strict ?? true,
            schema: this.normalizeSchema(
              request.responseFormat.jsonSchema.schema,
            ),
          },
        };
      } else {
        body.response_format = { type: 'json_object' };
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const onExternalAbort = () => controller.abort();

    if (request.signal) {
      if (request.signal.aborted) {
        throw new LlmProviderError(
          'Groq request aborted before dispatch',
          'groq',
          'timeout',
          true,
          408,
        );
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.deadlineMs);

    try {
      const response = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawBody = await response.text();
      let json: any = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        json = null;
      }

      if (!response.ok) {
        const errMessage =
          json?.error?.message ||
          `Groq API HTTP ${response.status}: ${response.statusText}`;
        throw this.classifyHttpError(response.status, errMessage);
      }

      const choice = json?.choices?.[0];
      const message = choice?.message || {};
      const rawToolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls
        : [];

      const toolCalls: LlmToolCall[] = rawToolCalls
        .filter((tc: any) => typeof tc?.function?.name === 'string')
        .map((tc: any, index: number) => {
          let parsedArgs: Record<string, any> = {};
          if (typeof tc.function.arguments === 'string') {
            try {
              parsedArgs = JSON.parse(tc.function.arguments || '{}');
            } catch {
              parsedArgs = {};
            }
          } else if (
            tc.function.arguments &&
            typeof tc.function.arguments === 'object'
          ) {
            parsedArgs = tc.function.arguments;
          }
          return {
            id: tc.id || `call_${index + 1}`,
            name: tc.function.name,
            args: parsedArgs,
          };
        });

      const text =
        typeof message.content === 'string' ? message.content.trim() : '';

      return {
        provider: 'groq',
        modelUsed: json?.model || model,
        text,
        toolCalls,
        usage: json?.usage
          ? {
              promptTokens: json.usage.prompt_tokens,
              completionTokens: json.usage.completion_tokens,
              totalTokens: json.usage.total_tokens,
            }
          : undefined,
        latencyMs: Date.now() - startMs,
      };
    } catch (error: unknown) {
      if (timedOut) {
        throw new LlmProviderError(
          `Groq request timed out after ${request.deadlineMs}ms`,
          'groq',
          'timeout',
          true,
          408,
        );
      }
      throw this.classifyError(error);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private classifyHttpError(status: number, message: string): LlmProviderError {
    if (status === 401 || status === 403) {
      return new LlmProviderError(message, 'groq', 'auth', false, status);
    }
    if (status === 404) {
      return new LlmProviderError(message, 'groq', 'not_found', false, 404);
    }
    if (status === 429) {
      return new LlmProviderError(message, 'groq', 'rate_limit', true, 429);
    }
    if (status === 408) {
      return new LlmProviderError(message, 'groq', 'timeout', true, 408);
    }
    if (status >= 500) {
      return new LlmProviderError(message, 'groq', 'unavailable', true, status);
    }
    if (status === 400) {
      return new LlmProviderError(message, 'groq', 'bad_request', false, 400);
    }
    return new LlmProviderError(message, 'groq', 'unknown', false, status);
  }

  public classifyError(error: unknown): LlmProviderError {
    if (error instanceof LlmProviderError) {
      return error;
    }
    const err = error as any;
    const status = typeof err?.status === 'number' ? err.status : err?.code;
    const msg = String(err?.message || 'Unknown Groq error');
    const lower = msg.toLowerCase();

    if (typeof status === 'number' && status >= 400 && status < 600) {
      return this.classifyHttpError(status, msg);
    }
    if (
      err?.name === 'AbortError' ||
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      lower.includes('aborted')
    ) {
      return new LlmProviderError(msg, 'groq', 'timeout', true, 408);
    }
    if (
      lower.includes('fetch failed') ||
      lower.includes('econnreset') ||
      lower.includes('enotfound') ||
      lower.includes('network')
    ) {
      return new LlmProviderError(msg, 'groq', 'unavailable', true, 503);
    }
    return new LlmProviderError(msg, 'groq', 'unknown', false);
  }
}
