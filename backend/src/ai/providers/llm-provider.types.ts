export type LlmProviderId = 'gemini' | 'groq';

export type LlmErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'unavailable'
  | 'timeout'
  | 'bad_request'
  | 'not_found'
  | 'unknown';

export interface LlmToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface LlmToolCall {
  id?: string;
  name: string;
  args: Record<string, any>;
}

export interface LlmMessage {
  role: 'user' | 'assistant' | 'tool';
  text?: string;
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolResult?: unknown;
  rawProviderParts?: any[];
}

export interface LlmJsonSchemaConfig {
  name: string;
  schema: Record<string, any>;
  strict?: boolean;
}

export interface LlmGenerateRequest {
  systemInstruction: string;
  messages: LlmMessage[];
  tools?: LlmToolDeclaration[];
  toolChoice?: 'auto' | 'required' | 'none';
  responseFormat?: {
    type: 'json_object' | 'json_schema';
    jsonSchema?: LlmJsonSchemaConfig;
  };
  temperature?: number;
  maxOutputTokens?: number;
  deadlineMs: number;
  signal?: AbortSignal;
  modelOverride?: string;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface LlmGenerateResponse {
  provider: LlmProviderId;
  modelUsed: string;
  text: string;
  toolCalls: LlmToolCall[];
  usage?: LlmUsage;
  latencyMs: number;
  rawProviderParts?: any[];
}

export class LlmProviderError extends Error {
  constructor(
    message: string,
    public readonly provider: LlmProviderId,
    public readonly category: LlmErrorCategory,
    public readonly retryable: boolean,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmProviderError';
  }
}

export interface LlmProviderAdapter {
  readonly providerId: LlmProviderId;
  getPrimaryModel(): string;
  getFallbackModel(): string;
  isConfigured(): boolean;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  classifyError(error: unknown): LlmProviderError;
}

export interface LlmSanitizedTimings {
  provider: LlmProviderId;
  firstModelCallMs?: number;
  toolExecutionMs?: number;
  finalGenerationMs?: number;
  correctionCallMs?: number;
  retryCount: number;
  modelCalls: number;
  totalDurationMs: number;
}
