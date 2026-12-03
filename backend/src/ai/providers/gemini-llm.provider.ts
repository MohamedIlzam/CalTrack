import { Injectable } from '@nestjs/common';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmMessage,
  LlmProviderAdapter,
  LlmProviderError,
  LlmToolCall,
} from './llm-provider.types';

@Injectable()
export class GeminiLlmProvider implements LlmProviderAdapter {
  public readonly providerId = 'gemini' as const;

  public getPrimaryModel(): string {
    return process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  }

  public getFallbackModel(): string {
    return process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';
  }

  public isConfigured(): boolean {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  private toGeminiContents(messages: LlmMessage[]): any[] {
    const contents: any[] = [];
    for (const msg of messages) {
      if (msg.role === 'user') {
        contents.push({
          role: 'user',
          parts: [{ text: msg.text || '' }],
        });
      } else if (msg.role === 'assistant') {
        if (msg.rawProviderParts && msg.rawProviderParts.length > 0) {
          contents.push({
            role: 'model',
            parts: msg.rawProviderParts,
          });
        } else if (msg.toolCalls && msg.toolCalls.length > 0) {
          contents.push({
            role: 'model',
            parts: msg.toolCalls.map((call) => ({
              functionCall: {
                id: call.id,
                name: call.name,
                args: call.args || {},
              },
            })),
          });
        } else {
          contents.push({
            role: 'model',
            parts: [{ text: msg.text || '' }],
          });
        }
      } else if (msg.role === 'tool') {
        const part = {
          functionResponse: {
            id: msg.toolCallId,
            name: msg.toolName || 'unknown',
            response: {
              output: msg.toolResult ?? { error: 'Missing tool result' },
            },
          },
        };
        const prev = contents[contents.length - 1];
        // Group consecutive tool responses into a single user turn as Gemini expects
        if (prev && prev.role === 'user' && prev.parts.every((p: any) => p.functionResponse)) {
          prev.parts.push(part);
        } else {
          contents.push({
            role: 'user',
            parts: [part],
          });
        }
      }
    }
    return contents;
  }

  public async generate(
    request: LlmGenerateRequest,
  ): Promise<LlmGenerateResponse> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new LlmProviderError(
        'GEMINI_API_KEY is not configured.',
        'gemini',
        'auth',
        false,
      );
    }

    const model = request.modelOverride || this.getPrimaryModel();
    const startMs = Date.now();
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey });

    const config: Record<string, any> = {
      systemInstruction: request.systemInstruction,
      temperature: request.temperature ?? 0.3,
      maxOutputTokens: request.maxOutputTokens ?? 650,
    };

    if (request.tools && request.tools.length > 0) {
      config.tools = [{ functionDeclarations: request.tools as any }];
      if (request.toolChoice) {
        const modeMap: Record<string, string> = {
          auto: 'AUTO',
          required: 'ANY',
          none: 'NONE',
        };
        config.toolConfig = {
          functionCallingConfig: {
            mode: modeMap[request.toolChoice] || 'AUTO',
          },
        };
      }
    }

    if (request.responseFormat) {
      config.responseMimeType = 'application/json';
      if (
        request.responseFormat.type === 'json_schema' &&
        request.responseFormat.jsonSchema?.schema
      ) {
        config.responseJsonSchema = request.responseFormat.jsonSchema.schema;
      }
    }

    const controller = new AbortController();
    let timeoutHandle: NodeJS.Timeout | undefined;
    const onExternalAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        throw new LlmProviderError(
          'Gemini request aborted before dispatch',
          'gemini',
          'timeout',
          true,
          408,
        );
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(
          new LlmProviderError(
            `Gemini request timed out after ${request.deadlineMs}ms`,
            'gemini',
            'timeout',
            true,
            408,
          ),
        );
      }, request.deadlineMs);
    });

    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model,
          contents: this.toGeminiContents(request.messages),
          config: {
            ...config,
            abortSignal: controller.signal,
          },
        }),
        timeoutPromise,
      ]);

      const parts = response?.candidates?.[0]?.content?.parts || [];
      const directCalls = Array.isArray((response as any)?.functionCalls)
        ? (response as any).functionCalls
        : [];
      const partCalls = parts
        .filter((part: any) => part?.functionCall)
        .map((part: any) => part.functionCall);
      const rawCalls = directCalls.length > 0 ? directCalls : partCalls;

      const toolCalls: LlmToolCall[] = rawCalls
        .filter((call: any) => typeof call?.name === 'string')
        .map((call: any) => ({
          id: call.id,
          name: call.name,
          args: call.args || {},
        }));

      const text = String(
        response?.text ||
          parts.find((part: any) => typeof part?.text === 'string')?.text ||
          '',
      ).trim();

      const usageMeta = (response as any)?.usageMetadata;
      return {
        provider: 'gemini',
        modelUsed: model,
        text,
        toolCalls,
        usage: usageMeta
          ? {
              promptTokens: usageMeta.promptTokenCount,
              completionTokens: usageMeta.candidatesTokenCount,
              totalTokens: usageMeta.totalTokenCount,
            }
          : undefined,
        latencyMs: Date.now() - startMs,
        rawProviderParts: parts,
      };
    } catch (error: unknown) {
      throw this.classifyError(error);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  public classifyError(error: unknown): LlmProviderError {
    if (error instanceof LlmProviderError) {
      return error;
    }
    const err = error as any;
    const status = typeof err?.status === 'number' ? err.status : err?.code;
    const msg = String(err?.message || 'Unknown Gemini error');
    const lower = msg.toLowerCase();

    if (
      status === 404 ||
      lower.includes('404') ||
      lower.includes('not found') ||
      lower.includes('no longer available')
    ) {
      return new LlmProviderError(msg, 'gemini', 'not_found', false, 404);
    }
    if (status === 401 || status === 403 || lower.includes('api key')) {
      return new LlmProviderError(msg, 'gemini', 'auth', false, status || 401);
    }
    if (
      status === 429 ||
      lower.includes('429') ||
      lower.includes('resource_exhausted') ||
      lower.includes('too many requests')
    ) {
      return new LlmProviderError(msg, 'gemini', 'rate_limit', true, 429);
    }
    if (
      status === 408 ||
      err?.name === 'AbortError' ||
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      lower.includes('aborted')
    ) {
      return new LlmProviderError(msg, 'gemini', 'timeout', true, 408);
    }
    if (
      status === 503 ||
      status === 502 ||
      status === 500 ||
      lower.includes('503') ||
      lower.includes('unavailable') ||
      lower.includes('high demand') ||
      lower.includes('spikes in demand')
    ) {
      return new LlmProviderError(
        msg,
        'gemini',
        'unavailable',
        true,
        typeof status === 'number' ? status : 503,
      );
    }
    if (status === 400) {
      return new LlmProviderError(msg, 'gemini', 'bad_request', false, 400);
    }
    return new LlmProviderError(
      msg,
      'gemini',
      'unknown',
      false,
      typeof status === 'number' ? status : undefined,
    );
  }
}
