import { Injectable, Logger } from '@nestjs/common';
import { GeminiLlmProvider } from './gemini-llm.provider';
import { GroqLlmProvider } from './groq-llm.provider';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  LlmProviderError,
  LlmProviderId,
} from './llm-provider.types';

export interface RequestBudget {
  startedAtMs: number;
  deadlineAtMs: number;
  retriesRemaining: number;
  retryCount: number;
  modelCalls: number;
}

@Injectable()
export class LlmRouterService {
  private readonly logger = new Logger(LlmRouterService.name);

  constructor(
    private readonly geminiProvider: GeminiLlmProvider,
    private readonly groqProvider: GroqLlmProvider,
  ) {}

  /**
   * Resolves active provider from AI_PROVIDER.
   * Defaults to 'gemini' when absent so existing deployments are not silently switched.
   */
  public getActiveProviderId(): LlmProviderId {
    const raw = (process.env.AI_PROVIDER || '').trim().toLowerCase();
    if (raw === 'groq') {
      return 'groq';
    }
    return 'gemini';
  }

  public getAdapter(providerId?: LlmProviderId): LlmProviderAdapter {
    const id = providerId || this.getActiveProviderId();
    return id === 'groq' ? this.groqProvider : this.geminiProvider;
  }

  /**
   * Cross-provider fallback is intentionally disabled for this experiment unless explicitly enabled.
   */
  public isCrossProviderFallbackEnabled(): boolean {
    return process.env.AI_CROSS_PROVIDER_FALLBACK_ENABLED === 'true';
  }

  public getEndToEndDeadlineMs(): number {
    const parsed = Number(process.env.AI_REQUEST_DEADLINE_MS);
    return Number.isFinite(parsed) && parsed >= 3000 && parsed <= 60000
      ? parsed
      : 22000;
  }

  public getTurnTimeoutMs(): number {
    const parsed = Number(process.env.AI_TURN_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed >= 2000 && parsed <= 30000
      ? parsed
      : 10000;
  }

  public getMaxRetries(): number {
    const parsed = Number(process.env.AI_MAX_RETRIES_PER_REQUEST);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 3 ? parsed : 1;
  }

  public createBudget(): RequestBudget {
    const now = Date.now();
    return {
      startedAtMs: now,
      deadlineAtMs: now + this.getEndToEndDeadlineMs(),
      retriesRemaining: this.getMaxRetries(),
      retryCount: 0,
      modelCalls: 0,
    };
  }

  public remainingBudgetMs(budget: RequestBudget): number {
    return Math.max(0, budget.deadlineAtMs - Date.now());
  }

  /**
   * Executes a single model turn within the shared end-to-end request budget,
   * using bounded backoff + jitter and same-provider fallback model on transient errors.
   */
  public async executeBoundedTurn(
    request: Omit<LlmGenerateRequest, 'deadlineMs'>,
    budget: RequestBudget,
    providerId?: LlmProviderId,
  ): Promise<LlmGenerateResponse> {
    const adapter = this.getAdapter(providerId);
    const remaining = this.remainingBudgetMs(budget);
    if (remaining < 400) {
      throw new LlmProviderError(
        'End-to-end AI request deadline exceeded before model turn.',
        adapter.providerId,
        'timeout',
        false,
        408,
      );
    }

    const turnDeadlineMs = Math.min(this.getTurnTimeoutMs(), remaining);
    budget.modelCalls += 1;

    try {
      return await adapter.generate({
        ...request,
        deadlineMs: turnDeadlineMs,
      });
    } catch (error: unknown) {
      const classified = adapter.classifyError(error);
      const fallbackModel = adapter.getFallbackModel();
      const primaryModel = request.modelOverride || adapter.getPrimaryModel();

      if (
        !classified.retryable ||
        budget.retriesRemaining <= 0 ||
        !fallbackModel ||
        fallbackModel === primaryModel
      ) {
        throw classified;
      }

      const backoffMs = 250 + Math.floor(Math.random() * 150);
      const remainingAfterBackoff =
        this.remainingBudgetMs(budget) - backoffMs;
      if (remainingAfterBackoff < 800) {
        throw classified;
      }

      budget.retriesRemaining -= 1;
      budget.retryCount += 1;
      this.logger.warn(
        `Transient ${adapter.providerId} error (${classified.category}, status=${classified.status ?? 'n/a'}). Retrying once with fallback model ${fallbackModel} after ${backoffMs}ms.`,
      );

      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      budget.modelCalls += 1;

      return await adapter.generate({
        ...request,
        modelOverride: fallbackModel,
        deadlineMs: Math.min(
          this.getTurnTimeoutMs(),
          this.remainingBudgetMs(budget),
        ),
      });
    }
  }
}
