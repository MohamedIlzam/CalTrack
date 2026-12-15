import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { resolveDiaryDate } from '../../common/date.util';
import { RedisService } from '../../redis/redis.service';
import {
  CoachHistoryEntry,
  CoachPrivacyMode,
  GeminiFunctionCallingService,
} from './gemini-function-calling.service';
import { AiProvenance } from '../provenance.types';
import { LlmProviderId } from '../providers/llm-provider.types';

export const PERSONALIZED_GEMINI_CONSENT_VERSION = '2026-11-22';
export const PERSONALIZED_GROQ_CONSENT_VERSION = '2026-12-03-groq';
const CONTEXT_TTL_SECONDS = 1800;
const MAX_HISTORY_MESSAGES = 12;

interface StoredConversationMessage extends CoachHistoryEntry {
  mode: CoachPrivacyMode;
}

interface StoredConversationState {
  messages: StoredConversationMessage[];
  updatedAt: number;
}

export interface CoachPrivacyRequest {
  personalizedConsent?: boolean;
  consentVersion?: string;
  consentProvider?: LlmProviderId;
}

@Injectable()
export class CieCoachService {
  private readonly logger = new Logger(CieCoachService.name);
  private readonly memoryContextCache = new Map<
    string,
    StoredConversationState
  >();

  constructor(
    private readonly geminiFunctionCalling: GeminiFunctionCallingService,
    private readonly redisService: RedisService,
  ) {}

  private getActiveProviderId(): LlmProviderId {
    return typeof this.geminiFunctionCalling.getActiveProviderId === 'function'
      ? this.geminiFunctionCalling.getActiveProviderId()
      : 'gemini';
  }

  /**
   * The operator must explicitly attest to an eligible paid/data-processing configuration
   * for the active provider. An API key alone never enables transmission of personal records.
   */
  public isPersonalizedModeConfigured(
    provider: LlmProviderId = this.getActiveProviderId(),
  ): boolean {
    if (provider === 'groq') {
      return (
        process.env.GROQ_PERSONALIZED_DATA_ENABLED === 'true' &&
        process.env.GROQ_PERSONALIZED_OPERATOR_CONFIRMATION ===
          'GROQ_DATA_TERMS_CONFIRMED'
      );
    }
    return (
      process.env.GEMINI_PERSONALIZED_DATA_ENABLED === 'true' &&
      process.env.GEMINI_PERSONALIZED_OPERATOR_CONFIRMATION ===
        'PAID_DATA_TERMS_CONFIRMED'
    );
  }

  public isPrivacySafePrompt(prompt: string): boolean {
    const sensitivePatterns = [
      /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
      /bearer\s+[a-zA-Z0-9._-]+/i,
      /(?:password|api[_ -]?key|access[_ -]?token|secret)\s*[:=]/i,
      /\b(?:\+?\d[\d\s()-]{7,}\d)\b/,
      /\b(?:home address|date of birth|passport|national id)\s*[:=]/i,
      /\bmy name is\b/i,
      /\b(?:diagnosed with|medical record|medication|prescription|blood sugar|blood pressure)\b/i,
    ];
    return !sensitivePatterns.some((pattern) => pattern.test(prompt));
  }

  private static readonly CORE_VOCABULARY = [
    'today',
    'yesterday',
    'tonight',
    'week',
    'month',
    'nutrients',
    'nutrition',
    'calories',
    'protein',
    'carbs',
    'habits',
    'eating',
    'intake',
    'meals',
    'weight',
    'height',
    'target',
    'targets',
    'goal',
    'goals',
    'profile',
    'diary',
    'history',
    'summary',
    'consumed',
    'logged',
    'remaining',
    'enough',
    'compare',
    'gaining',
    'losing',
    'myself',
    'should',
  ];

  private editDistance(a: string, b: string): number {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 2) return 99;
    const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const temp = dp[j];
        dp[j] =
          a[i - 1] === b[j - 1]
            ? prev
            : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = temp;
      }
    }
    return dp[b.length];
  }

  private normalizeTokensWithTypoTolerance(message: string): string[] {
    const rawTokens = message
      .toLowerCase()
      .replace(/[^a-z0-9'\s-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);

    return rawTokens.map((token) => {
      if (token.length < 4) return token;
      if (CieCoachService.CORE_VOCABULARY.includes(token)) return token;
      const maxDist = token.length >= 7 ? 2 : 1;
      for (const word of CieCoachService.CORE_VOCABULARY) {
        if (Math.abs(word.length - token.length) <= maxDist) {
          if (this.editDistance(token, word) <= maxDist) {
            return word;
          }
        }
      }
      return token;
    });
  }

  /**
   * Lightweight, typo-tolerant, context-aware intent classifier for selecting
   * the privacy gate without extra LLM calls or brittle exact-match regexes.
   */
  public hasPersonalConsumptionIntent(
    message: string,
    previousMode?: CoachPrivacyMode,
  ): boolean {
    const tokens = this.normalizeTokensWithTypoTolerance(message);
    const normalized = tokens.join(' ');
    const tokenSet = new Set(tokens);

    const selfRefTokens = new Set([
      'i',
      'me',
      'my',
      'mine',
      'myself',
      "i'm",
      'im',
      "i've",
      'ive',
    ]);
    const hasSelfRef = tokens.some((t) => selfRefTokens.has(t));

    // Explicit personal phrases (natural variations)
    if (
      /\b(tell me about me|tell me about myself|about me|who am i|how am i doing|am i doing|am i eating enough)\b/.test(
        normalized,
      )
    ) {
      return true;
    }

    const personalDomainTokens = new Set([
      'profile',
      'diary',
      'history',
      'summary',
      'habits',
      'patterns',
      'pattern',
      'intake',
      'consumed',
      'logged',
      'remaining',
      'weight',
      'height',
      'bmi',
      'target',
      'targets',
      'goal',
      'goals',
      'nutrients',
      'macros',
      'calories',
      'protein',
      'carbs',
      'fat',
      'gaining',
      'losing',
      'today',
      'yesterday',
      'tonight',
      'week',
      'month',
      'enough',
      'need',
      'more',
      'eat',
      'ate',
      'eaten',
      'had',
      'have',
      'eating',
      'meal',
      'meals',
      'food',
    ]);

    const hasPersonalDomainSignal = tokens.some((t) =>
      personalDomainTokens.has(t),
    );

    // Self-reference + any nutrition/diary/goal/habit/time domain token
    if (hasSelfRef && hasPersonalDomainSignal) {
      return true;
    }

    // Explicit summary/history phrases even if pronoun omitted
    if (
      (tokenSet.has('weekly') ||
        tokenSet.has('monthly') ||
        tokenSet.has('7-day') ||
        tokenSet.has('30-day')) &&
      (tokenSet.has('summary') || tokenSet.has('history'))
    ) {
      return true;
    }

    return previousMode === 'personalized' && this.isReferentialFollowUp(normalized);
  }

  private isReferentialFollowUp(message: string): boolean {
    return /\b(it|that|this|the previous|how much more|what else|anything else|remaining|do i need|what about|why was|more)\b/i.test(
      message,
    );
  }

  public isAmbiguousRequest(
    message: string,
    hasHistory: boolean,
  ): boolean {
    if (hasHistory) return false;
    const tokens = this.normalizeTokensWithTypoTolerance(message);
    if (tokens.length === 0) return true;
    // Allow greetings and single-word food queries, only flag truly underspecified queries
    const ambiguousSingletons = new Set([
      'stats',
      'status',
      'info',
      'details',
      'more',
      'what',
      'why',
      'how',
      'check',
      'compare',
    ]);
    return tokens.length === 1 && ambiguousSingletons.has(tokens[0]);
  }

  public getStatus(): {
    activeProvider: LlmProviderId;
    model: string;
    personalizedOperatorConfigured: boolean;
    consentVersion: string;
  } {
    const activeProvider = this.getActiveProviderId();
    const model =
      typeof this.geminiFunctionCalling.getActiveModelName === 'function'
        ? this.geminiFunctionCalling.getActiveModelName()
        : activeProvider === 'groq'
          ? process.env.GROQ_MODEL || 'openai/gpt-oss-20b'
          : process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    return {
      activeProvider,
      model,
      personalizedOperatorConfigured:
        this.isPersonalizedModeConfigured(activeProvider),
      consentVersion:
        activeProvider === 'groq'
          ? PERSONALIZED_GROQ_CONSENT_VERSION
          : PERSONALIZED_GEMINI_CONSENT_VERSION,
    };
  }

  private contextKey(
    userId: string,
    provider: LlmProviderId = 'gemini',
  ): string {
    return `cie:${provider}-context:${userId}`;
  }

  private async getContext(
    userId: string,
    provider: LlmProviderId,
  ): Promise<StoredConversationState> {
    const memKey = `${provider}:${userId}`;
    try {
      const cached = await this.redisService.get(
        this.contextKey(userId, provider),
      );
      if (cached) {
        const parsed = JSON.parse(cached) as StoredConversationState;
        if (
          parsed.updatedAt &&
          Date.now() - parsed.updatedAt <= CONTEXT_TTL_SECONDS * 1000
        )
          return parsed;
      }
    } catch (error: any) {
      this.logger.warn(`Redis conversation read unavailable: ${error.message}`);
    }
    const memory = this.memoryContextCache.get(memKey);
    if (memory && Date.now() - memory.updatedAt <= CONTEXT_TTL_SECONDS * 1000)
      return memory;
    this.memoryContextCache.delete(memKey);
    return { messages: [], updatedAt: Date.now() };
  }

  private async saveContext(
    userId: string,
    provider: LlmProviderId,
    state: StoredConversationState,
  ): Promise<void> {
    const memKey = `${provider}:${userId}`;
    const bounded: StoredConversationState = {
      messages: state.messages.slice(-MAX_HISTORY_MESSAGES).map((entry) => ({
        ...entry,
        text: entry.text.slice(0, 1800),
      })),
      updatedAt: Date.now(),
    };
    this.memoryContextCache.set(memKey, bounded);
    try {
      await this.redisService.set(
        this.contextKey(userId, provider),
        JSON.stringify(bounded),
        CONTEXT_TTL_SECONDS,
      );
    } catch (error: any) {
      this.logger.warn(
        `Redis conversation write unavailable: ${error.message}`,
      );
    }
  }

  public async clearConversation(userId: string): Promise<void> {
    const providers: LlmProviderId[] = ['gemini', 'groq'];
    for (const provider of providers) {
      this.memoryContextCache.delete(`${provider}:${userId}`);
      try {
        await this.redisService.del(this.contextKey(userId, provider));
      } catch (error: any) {
        this.logger.warn(
          `Redis conversation reset unavailable: ${error.message}`,
        );
      }
    }
  }

  private assertPersonalizedAccess(
    privacy: CoachPrivacyRequest,
    provider: LlmProviderId,
  ): void {
    const operatorConfigured = this.isPersonalizedModeConfigured(provider);
    if (provider === 'groq') {
      const consentValid =
        privacy.personalizedConsent === true &&
        privacy.consentVersion === PERSONALIZED_GROQ_CONSENT_VERSION &&
        (!privacy.consentProvider || privacy.consentProvider === 'groq');
      if (!operatorConfigured || !consentValid) {
        throw new ForbiddenException({
          code: 'PERSONALIZED_GROQ_REQUIRED',
          message: !operatorConfigured
            ? 'Personalized Groq AI is disabled until the operator confirms Groq ZDR/DPA terms and applicable health-data eligibility.'
            : 'Personalized Groq AI requires provider-specific informed opt-in before nutrition records can be sent to Groq.',
          provider: 'groq',
          operatorConfigured,
          consentRequired: !consentValid,
          consentVersion: PERSONALIZED_GROQ_CONSENT_VERSION,
        });
      }
      return;
    }

    const consentValid =
      privacy.personalizedConsent === true &&
      privacy.consentVersion === PERSONALIZED_GEMINI_CONSENT_VERSION &&
      (!privacy.consentProvider || privacy.consentProvider === 'gemini');
    if (!operatorConfigured || !consentValid) {
      throw new ForbiddenException({
        code: 'PERSONALIZED_GEMINI_REQUIRED',
        message: !operatorConfigured
          ? 'Personalized AI is disabled until the operator confirms an eligible paid Gemini configuration and data-processing terms.'
          : 'Personalized AI requires your informed opt-in before nutrition records can be sent to Gemini.',
        provider: 'gemini',
        operatorConfigured,
        consentRequired: !consentValid,
        consentVersion: PERSONALIZED_GEMINI_CONSENT_VERSION,
      });
    }
  }

  async handleCoachMessage(
    userId: string,
    message: string,
    dateStr?: string,
    timeZone?: string,
    privacy: CoachPrivacyRequest = {},
  ): Promise<{ reply: string; provenance: AiProvenance }> {
    const trimmed = message.trim();
    if (!this.isPrivacySafePrompt(trimmed)) {
      throw new BadRequestException({
        code: 'SENSITIVE_CONTENT_REJECTED',
        message:
          'Remove credentials, contact details, medical records, or other sensitive information before sending this message to Gemini.',
      });
    }

    const activeProvider = this.getActiveProviderId();
    const resolved = resolveDiaryDate(dateStr, timeZone);
    const context = await this.getContext(userId, activeProvider);
    const previousMode = context.messages[context.messages.length - 1]?.mode;
    const privacyMode: CoachPrivacyMode = this.hasPersonalConsumptionIntent(
      trimmed,
      previousMode,
    )
      ? 'personalized'
      : 'generic';
    if (privacyMode === 'personalized')
      this.assertPersonalizedAccess(privacy, activeProvider);

    if (this.isAmbiguousRequest(trimmed, context.messages.length > 0)) {
      return {
        reply:
          'Could you clarify what you would like to check? You can ask about a specific food (for example, "prawn curry calories"), a nutrition topic, or — with personalized access enabled — your daily intake, targets, or eating habits.',
        provenance: {
          source: 'caltrack_local',
          label: 'CalTrack Local',
          details: 'Clarification for underspecified request',
          responseAuthor: 'caltrack_local',
          personalDataMode: 'not_requested',
          claimsValidated: true,
        },
      };
    }

    if (context.messages.length === 0 && this.isReferentialFollowUp(trimmed)) {
      return {
        reply:
          'That follow-up no longer has an active reference in our recent conversation. Could you name the food, date, or nutrient you are asking about?',
        provenance: {
          source: 'caltrack_local',
          label: 'CalTrack Local',
          details: 'Clarification for expired or unreferenced follow-up',
          responseAuthor: 'caltrack_local',
          personalDataMode: 'not_requested',
          claimsValidated: true,
        },
      };
    }

    // Generic mode never receives personalized turns. Personalized mode may use prior generic turns.
    const history = context.messages
      .filter(
        (entry) => privacyMode === 'personalized' || entry.mode === 'generic',
      )
      .filter((entry) => this.isPrivacySafePrompt(entry.text))
      .slice(-8)
      .map(({ role, text }) => ({ role, text }));

    const generated = await this.geminiFunctionCalling.generateCoachResponse({
      authenticatedUserId: userId,
      prompt: trimmed,
      currentDate: resolved.dateStr,
      timeZone: timeZone || 'Asia/Colombo',
      privacyMode,
      history,
    });

    await this.saveContext(userId, activeProvider, {
      messages: [
        ...context.messages,
        { role: 'user', text: trimmed, mode: privacyMode },
        { role: 'model', text: generated.reply, mode: privacyMode },
      ],
      updatedAt: Date.now(),
    });

    const responseAuthor: 'gemini' | 'groq' =
      generated.provider === 'groq' ? 'groq' : 'gemini';
    const providerDisplayName = responseAuthor === 'groq' ? 'Groq' : 'Gemini';
    const hasRag = generated.factualSources.includes('rag_evidence');
    const hasCalTrackData = generated.factualSources.some((source) =>
      ['user_records', 'caltrack_database'].includes(source),
    );
    const source: AiProvenance['source'] = hasRag
      ? 'rag'
      : hasCalTrackData
        ? 'hybrid'
        : responseAuthor;
    return {
      reply: generated.reply,
      provenance: {
        source,
        label: hasRag
          ? `${providerDisplayName} + CalTrack Evidence`
          : hasCalTrackData
            ? `${providerDisplayName} + CalTrack Data`
            : `${providerDisplayName} AI`,
        details: `Generated by ${providerDisplayName} (${generated.modelUsed}); authoritative claims validated against supplied facts`,
        responseAuthor,
        modelUsed: generated.modelUsed,
        factualSources: generated.factualSources,
        citations: generated.citations.map(({ title, url, provenance }) => ({
          title,
          url,
          provenance,
        })),
        personalDataMode:
          privacyMode === 'personalized' ? 'permitted' : 'not_requested',
        claimsValidated: generated.claimsValidated,
      },
    };
  }
}
