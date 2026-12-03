import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Type } from '@google/genai';
import { GeminiLlmProvider } from './gemini-llm.provider';
import { GroqLlmProvider } from './groq-llm.provider';
import { LlmRouterService } from './llm-router.service';
import { LlmProviderError } from './llm-provider.types';
import { GeminiFunctionCallingService } from '../intelligence/gemini-function-calling.service';
import {
  CieCoachService,
  PERSONALIZED_GEMINI_CONSENT_VERSION,
  PERSONALIZED_GROQ_CONSENT_VERSION,
} from '../intelligence/cie-coach.service';
import { AiService } from '../ai.service';

describe('Multi-Provider AI Architecture (Groq + Gemini)', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AI_PROVIDER;
    delete process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_PERSONALIZED_DATA_ENABLED;
    delete process.env.GROQ_PERSONALIZED_OPERATOR_CONFIRMATION;
    delete process.env.GEMINI_PERSONALIZED_DATA_ENABLED;
    delete process.env.GEMINI_PERSONALIZED_OPERATOR_CONFIRMATION;
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  describe('LlmRouterService provider selection & missing keys', () => {
    it('defaults to gemini when AI_PROVIDER is absent', () => {
      const router = new LlmRouterService(
        new GeminiLlmProvider(),
        new GroqLlmProvider(),
      );
      expect(router.getActiveProviderId()).toBe('gemini');
      expect(router.getAdapter().providerId).toBe('gemini');
    });

    it('selects groq when AI_PROVIDER=groq', () => {
      process.env.AI_PROVIDER = 'groq';
      const router = new LlmRouterService(
        new GeminiLlmProvider(),
        new GroqLlmProvider(),
      );
      expect(router.getActiveProviderId()).toBe('groq');
      expect(router.getAdapter().providerId).toBe('groq');
    });

    it('fails with auth LlmProviderError when GROQ_API_KEY is missing', async () => {
      const groq = new GroqLlmProvider();
      expect(groq.isConfigured()).toBe(false);
      await expect(
        groq.generate({
          systemInstruction: 'test',
          messages: [{ role: 'user', text: 'hi' }],
          deadlineMs: 5000,
        }),
      ).rejects.toMatchObject({
        provider: 'groq',
        category: 'auth',
        retryable: false,
      });
    });

    it('fails with auth LlmProviderError when GEMINI_API_KEY is missing', async () => {
      const gemini = new GeminiLlmProvider();
      expect(gemini.isConfigured()).toBe(false);
      await expect(
        gemini.generate({
          systemInstruction: 'test',
          messages: [{ role: 'user', text: 'hi' }],
          deadlineMs: 5000,
        }),
      ).rejects.toMatchObject({
        provider: 'gemini',
        category: 'auth',
        retryable: false,
      });
    });
  });

  describe('GroqLlmProvider translation, timeout cancellation & error classification', () => {
    it('normalizes @google/genai uppercase types to lowercase JSON Schema and matches tool_call_id', () => {
      const groq = new GroqLlmProvider();
      const tools = groq.toGroqTools([
        {
          name: 'lookupFoods',
          description: 'Search catalog',
          parameters: {
            type: Type.OBJECT,
            properties: {
              query: { type: Type.STRING },
              limit: { type: Type.INTEGER },
            },
            required: ['query'],
          },
        },
      ]);
      expect(tools[0].function.parameters.type).toBe('object');
      expect(tools[0].function.parameters.properties.query.type).toBe('string');
      expect(tools[0].function.parameters.properties.limit.type).toBe('integer');

      const messages = groq.toGroqMessages('sys', [
        { role: 'user', text: 'Prawn curry' },
        {
          role: 'assistant',
          toolCalls: [{ id: 'call_abc', name: 'lookupFoods', args: { query: 'prawn curry' } }],
        },
        {
          role: 'tool',
          toolCallId: 'call_abc',
          toolName: 'lookupFoods',
          toolResult: { foods: [{ name: 'Prawn Curry', calories: 260 }] },
        },
      ]);
      expect(messages[2].tool_calls[0].id).toBe('call_abc');
      expect(messages[3]).toEqual({
        role: 'tool',
        tool_call_id: 'call_abc',
        content: JSON.stringify({ foods: [{ name: 'Prawn Curry', calories: 260 }] }),
      });
    });

    it('cancels in-flight Groq fetch via AbortController when deadlineMs elapses', async () => {
      process.env.GROQ_API_KEY = 'gsk_synthetic_test_key';
      const groq = new GroqLlmProvider();
      global.fetch = jest.fn((_url: any, init: any) => {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as any;

      await expect(
        groq.generate({
          systemInstruction: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          deadlineMs: 30,
        }),
      ).rejects.toMatchObject({
        provider: 'groq',
        category: 'timeout',
        retryable: true,
        status: 408,
      });
    });

    it('retries once on 429 rate-limit with fallback model, and does NOT retry 404', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_synthetic_test_key';
      const groq = new GroqLlmProvider();
      const generateSpy = jest
        .spyOn(groq, 'generate')
        .mockRejectedValueOnce(
          new LlmProviderError('rate limited', 'groq', 'rate_limit', true, 429),
        )
        .mockResolvedValueOnce({
          provider: 'groq',
          modelUsed: 'openai/gpt-oss-120b',
          text: 'Recovered',
          toolCalls: [],
          latencyMs: 120,
        });

      const router = new LlmRouterService(new GeminiLlmProvider(), groq);
      const budget = router.createBudget();
      const res = await router.executeBoundedTurn(
        {
          systemInstruction: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
        },
        budget,
      );
      expect(res.modelUsed).toBe('openai/gpt-oss-120b');
      expect(budget.retryCount).toBe(1);
      expect(generateSpy).toHaveBeenCalledTimes(2);

      // 404 is non-retryable
      generateSpy.mockRejectedValueOnce(
        new LlmProviderError('not found', 'groq', 'not_found', false, 404),
      );
      await expect(
        router.executeBoundedTurn(
          { systemInstruction: 'sys', messages: [{ role: 'user', text: 'hi' }] },
          router.createBudget(),
        ),
      ).rejects.toMatchObject({ category: 'not_found', retryable: false });
    });
  });

  describe('Coach Tool-Calling, Grounding, RAG Citations & Provenance with Groq', () => {
    it('executes real tool loop with Groq and produces accurate Groq + CalTrack Evidence provenance', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_synthetic_test_key';

      const groq = new GroqLlmProvider();
      jest
        .spyOn(groq, 'generate')
        .mockResolvedValueOnce({
          provider: 'groq',
          modelUsed: 'openai/gpt-oss-20b',
          text: '',
          toolCalls: [
            {
              id: 'call_rag_1',
              name: 'searchNutritionKnowledge',
              args: { query: 'protein muscle recovery', limit: 2 },
            },
          ],
          latencyMs: 180,
        })
        .mockResolvedValueOnce({
          provider: 'groq',
          modelUsed: 'openai/gpt-oss-20b',
          text: JSON.stringify({
            reply:
              'Protein supports muscle protein synthesis after exercise, with roughly 20g to 40g per meal commonly studied.',
            factRefs: ['tool_1.searchNutritionKnowledge.evidence.0.title'],
            citationIds: ['rag_1'],
            usesModelEstimate: false,
          }),
          toolCalls: [],
          latencyMs: 210,
        });

      const router = new LlmRouterService(new GeminiLlmProvider(), groq);
      const dispatcher: any = {
        isToolAllowed: (name: string) =>
          ['lookupFoods', 'searchNutritionKnowledge'].includes(name),
        dispatchBatch: jest.fn().mockResolvedValue([
          {
            tool: 'searchNutritionKnowledge',
            callId: 'call_rag_1',
            success: true,
            data: {
              query: 'protein muscle recovery',
              evidence: [
                {
                  title: 'ISSN Protein Position Stand',
                  content: '20-40g protein supports muscle protein synthesis.',
                  sourceTitle: 'Journal of the ISSN',
                  sourceUrl: 'https://example.org/issn-protein',
                  provenance: 'Curated Nutrition Reference',
                },
              ],
            },
          },
        ]),
      };

      const fnService = new GeminiFunctionCallingService(dispatcher, router);
      const cache = new Map<string, string>();
      const redis: any = {
        get: jest.fn(async (k: string) => cache.get(k) || null),
        set: jest.fn(async (k: string, v: string) => void cache.set(k, v)),
        del: jest.fn(async (k: string) => void cache.delete(k)),
      };
      const coach = new CieCoachService(fnService, redis);

      const result = await coach.handleCoachMessage(
        'user-groq-1',
        'What does protein do for muscle recovery?',
        '2026-12-03',
        'Asia/Colombo',
      );

      expect(result.provenance.responseAuthor).toBe('groq');
      expect(result.provenance.source).toBe('rag');
      expect(result.provenance.label).toBe('Groq + CalTrack Evidence');
      expect(result.provenance.modelUsed).toBe('openai/gpt-oss-20b');
      expect(result.provenance.citations).toHaveLength(1);
      expect(result.provenance.citations?.[0].title).toBe('Journal of the ISSN');
      expect(Array.from(cache.keys())[0]).toContain('cie:groq-context:');
    });
  });

  describe('Provider-specific privacy gates & conversation isolation', () => {
    it('blocks personalized Groq mode by default and rejects Gemini consent transferred to Groq', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_synthetic_test_key';
      // Even if Gemini personalized is enabled, Groq must stay blocked!
      process.env.GEMINI_PERSONALIZED_DATA_ENABLED = 'true';
      process.env.GEMINI_PERSONALIZED_OPERATOR_CONFIRMATION =
        'PAID_DATA_TERMS_CONFIRMED';

      const router = new LlmRouterService(
        new GeminiLlmProvider(),
        new GroqLlmProvider(),
      );
      const fnService = new GeminiFunctionCallingService({} as any, router);
      const redis: any = {
        get: jest.fn(async () => null),
        set: jest.fn(),
        del: jest.fn(),
      };
      const coach = new CieCoachService(fnService, redis);

      await expect(
        coach.handleCoachMessage(
          'user-1',
          'How much protein have I consumed today?',
          '2026-12-03',
          'Asia/Colombo',
          {
            personalizedConsent: true,
            consentVersion: PERSONALIZED_GEMINI_CONSENT_VERSION,
          },
        ),
      ).rejects.toThrow(ForbiddenException);

      try {
        await coach.handleCoachMessage(
          'user-1',
          'How much protein have I consumed today?',
          '2026-12-03',
          'Asia/Colombo',
          {
            personalizedConsent: true,
            consentVersion: PERSONALIZED_GROQ_CONSENT_VERSION,
          },
        );
      } catch (err: any) {
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.getResponse().code).toBe('PERSONALIZED_GROQ_REQUIRED');
      }
    });
  });

  describe('Ingredient Creator via Groq', () => {
    it('parses structured food estimate from Groq with serving consistency and groq_estimate provenance', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_synthetic_test_key';

      const groq = new GroqLlmProvider();
      jest.spyOn(groq, 'generate').mockResolvedValueOnce({
        provider: 'groq',
        modelUsed: 'openai/gpt-oss-20b',
        text: JSON.stringify({
          isFood: true,
          message: 'Estimated Sri Lankan Chicken Kurma.',
          name: 'Chicken Kurma',
          portionDescription: '1 bowl',
          servingGrams: 250,
          confidence: 'medium',
          assumptions: ['Coconut milk and cashew gravy'],
          kcalPerServing: 420,
          proteinPerServing: 26,
          carbsPerServing: 14,
          fatPerServing: 28,
          emoji: '🍛',
          category: 'Curries',
        }),
        toolCalls: [],
        latencyMs: 195,
      });

      const router = new LlmRouterService(new GeminiLlmProvider(), groq);
      const aiService = new AiService(router);

      const res = await aiService.parsePrompt('Chicken kurma');
      expect(res.suggestedFood).toBeDefined();
      expect(res.suggestedFood?.name).toBe('Chicken Kurma');
      expect(res.suggestedFood?.kcalPerServing).toBe(420);
      expect(res.suggestedFood?.sourceKind).toBe('groq_estimate');
      expect(res.suggestedFood?.isEstimate).toBe(true);
      expect(res.provenance.source).toBe('groq');
      expect(res.provenance.label).toBe('Groq AI');
      expect(res.provenance.responseAuthor).toBe('groq');
      expect(res.provenance.modelUsed).toBe('openai/gpt-oss-20b');
    });

    it('fails cleanly when AI_PROVIDER=groq and GROQ_API_KEY is missing', async () => {
      process.env.AI_PROVIDER = 'groq';
      const router = new LlmRouterService(
        new GeminiLlmProvider(),
        new GroqLlmProvider(),
      );
      const aiService = new AiService(router);
      await expect(aiService.parsePrompt('Chicken kurma')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});
