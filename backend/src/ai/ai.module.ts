import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { DiarySummaryService } from './diary-summary.service';
import { NutritionToolsService } from './intelligence/nutrition-tools.service';
import { ToolDispatcherService } from './intelligence/tool-dispatcher.service';
import { GeminiFunctionCallingService } from './intelligence/gemini-function-calling.service';
import { CieCoachService } from './intelligence/cie-coach.service';
import { NutritionRagService } from './intelligence/rag/nutrition-rag.service';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { FoodModule } from '../food/food.module';
import { GeminiLlmProvider } from './providers/gemini-llm.provider';
import { GroqLlmProvider } from './providers/groq-llm.provider';
import { LlmRouterService } from './providers/llm-router.service';

@Module({
  imports: [PrismaModule, RedisModule, FoodModule],
  controllers: [AiController],
  providers: [
    AiService,
    DiarySummaryService,
    NutritionToolsService,
    ToolDispatcherService,
    GeminiLlmProvider,
    GroqLlmProvider,
    LlmRouterService,
    GeminiFunctionCallingService,
    CieCoachService,
    NutritionRagService,
  ],
  exports: [
    AiService,
    DiarySummaryService,
    NutritionToolsService,
    ToolDispatcherService,
    GeminiLlmProvider,
    GroqLlmProvider,
    LlmRouterService,
    GeminiFunctionCallingService,
    CieCoachService,
    NutritionRagService,
  ],
})
export class AiModule {}
