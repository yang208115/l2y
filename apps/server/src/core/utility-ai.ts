import type {
  ChatMessage,
  ProviderModelOption,
  SafetyGuardUtilityReview,
  UpdateUtilityAiSettingsInput,
  UtilityAiModelsRequest,
  UtilityAiSettingsStatus,
  UtilityAiTestRequest,
  UtilityAiTestResult,
} from '@l2y/shared';
import {
  buildUtilityNoThinkingOptions,
  createUtilityLanguageModel,
  DEFAULT_UTILITY_AI_PROVIDER,
  DEFAULT_UTILITY_AI_TARGET_LANGUAGE,
  isUnsupportedThinkingParamError,
  redactSecrets,
  resolveUtilityAiConfig,
  updateUtilityAiSettings,
  UTILITY_PLAN_SHARED_INSTRUCTIONS,
  utilityAiStatus,
  validateUtilityHttpUrl,
  type ResolvedUtilityAiConfig,
  type UtilityNoThinkingOptions,
} from './utility-ai/config.js';
import {
  buildSafetyReviewPrompt,
  parseSafetyReviewResponse,
  UTILITY_SAFETY_REVIEW_INSTRUCTIONS,
  type SafetyApprovalReviewInput,
} from './utility-ai/safety-review.js';
import {
  AsyncSemaphore,
  fetchUtilityModels,
  generateSessionTitleOp,
  reviewSafetyApprovalOp,
  testUtilityConnection,
  translatePlanOp,
  translateReasoningOp,
  type UtilityAiServiceOptions,
  type UtilityServiceRuntime,
} from './utility-ai/service-ops.js';
import {
  buildReasoningTranslationPrompt,
  buildTitleContextPrompt,
  detectInvalidTranslation,
  formatPlanPrefix,
  sanitizeGeneratedTitle,
  sanitizeTranslatedText,
  shouldSkipAutoTranslation,
  splitLongPlanChunks,
} from './utility-ai/translation-prompts.js';

export type {
  ResolvedUtilityAiConfig,
  SafetyApprovalReviewInput,
  UtilityAiServiceOptions,
  UtilityNoThinkingOptions,
};

export {
  buildReasoningTranslationPrompt,
  buildSafetyReviewPrompt,
  buildTitleContextPrompt,
  buildUtilityNoThinkingOptions,
  createUtilityLanguageModel,
  DEFAULT_UTILITY_AI_PROVIDER,
  DEFAULT_UTILITY_AI_TARGET_LANGUAGE,
  detectInvalidTranslation,
  formatPlanPrefix,
  isUnsupportedThinkingParamError,
  parseSafetyReviewResponse,
  redactSecrets,
  resolveUtilityAiConfig,
  sanitizeGeneratedTitle,
  sanitizeTranslatedText,
  shouldSkipAutoTranslation,
  splitLongPlanChunks,
  updateUtilityAiSettings,
  UTILITY_PLAN_SHARED_INSTRUCTIONS,
  UTILITY_SAFETY_REVIEW_INSTRUCTIONS,
  utilityAiStatus,
  validateUtilityHttpUrl,
};

export class UtilityAiService {
  private readonly runtime: UtilityServiceRuntime;

  constructor(private readonly options: UtilityAiServiceOptions) {
    this.runtime = {
      options,
      semaphore: new AsyncSemaphore(Math.max(1, options.maxConcurrency ?? 2)),
      unsupportedNoThinkingTargets: new Set<string>(),
    };
  }

  getStatus(): UtilityAiSettingsStatus {
    return utilityAiStatus(this.options.settings, this.options.siwc);
  }

  updateSettings(input: UpdateUtilityAiSettingsInput): UtilityAiSettingsStatus {
    return updateUtilityAiSettings(this.options.settings, input, this.options.siwc);
  }

  async fetchModels(override?: UtilityAiModelsRequest): Promise<{
    source: 'live' | 'preset';
    models: ProviderModelOption[];
    warning?: string;
  }> {
    return fetchUtilityModels(this.options, override);
  }

  async testConnection(override?: UtilityAiTestRequest): Promise<UtilityAiTestResult> {
    return testUtilityConnection(this.runtime, override);
  }

  async translateReasoning(
    text: string,
    options?: { signal?: AbortSignal; force?: boolean; targetLanguage?: string },
  ): Promise<string | null> {
    return translateReasoningOp(this.runtime, text, options);
  }

  async translatePlan(
    plan: string,
    options?: { signal?: AbortSignal; force?: boolean; targetLanguage?: string },
  ): Promise<string | null> {
    return translatePlanOp(this.runtime, plan, options);
  }

  async generateSessionTitle(params: {
    workspacePath?: string;
    messages: ChatMessage[];
    currentPrompt?: string;
    plan?: string;
    signal?: AbortSignal;
    targetLanguage?: string;
  }): Promise<string | null> {
    return generateSessionTitleOp(this.runtime, params);
  }

  async reviewSafetyApproval(
    input: SafetyApprovalReviewInput,
  ): Promise<SafetyGuardUtilityReview | null> {
    return reviewSafetyApprovalOp(this.runtime, input);
  }
}
