import type { SafetyGuardVerdict } from '@l2y/shared';
import type { SettingsRepo } from '../db/repos.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import type { CreateApprovalParams } from './approvals.js';
import {
  CORE_THREAT_KEYS,
  DEFAULT_SAFETY_POLICY,
  DEFAULT_SAFETY_SYSTEMONE_URL,
  extractCleanUserIntent,
  resolveSafetyGuardCredentials,
  SAFETY_AUDIT_POLICY,
  SAFETY_CHOICE_QUESTION,
  SAFETY_DECISION_MODEL,
  SAFETY_NOUL_QUESTIONS,
  SAFETY_SCORE_QUESTION,
  type SafetyPolicy,
} from './safety-engine/constants.js';
import {
  aggregateChunkResults,
  evaluateSafetyFusion,
  parseSystemOneResponse,
  splitCodeChunks,
  type AggregatedEvaluation,
  type ParsedChunkResult,
} from './safety-engine/fusion-evaluator.js';
import { analyzeShellStaticHardBlock } from './safety-engine/shell-hard-block.js';
import { extractSafetyTarget } from './safety-engine/target-extractor.js';
import { redactSecrets } from './utility-ai.js';

export type {
  AggregatedEvaluation,
  ParsedChunkResult,
  SafetyPolicy,
};

export {
  aggregateChunkResults,
  analyzeShellStaticHardBlock,
  CORE_THREAT_KEYS,
  DEFAULT_SAFETY_POLICY,
  DEFAULT_SAFETY_SYSTEMONE_URL,
  evaluateSafetyFusion,
  extractCleanUserIntent,
  extractSafetyTarget,
  parseSystemOneResponse,
  redactSecrets,
  resolveSafetyGuardCredentials,
  SAFETY_AUDIT_POLICY,
  SAFETY_CHOICE_QUESTION,
  SAFETY_DECISION_MODEL,
  SAFETY_NOUL_QUESTIONS,
  SAFETY_SCORE_QUESTION,
  splitCodeChunks,
};

export interface SafetyGuardServiceOptions {
  settings: SettingsRepo;
  siwc?: SiwcAuthManager;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  policy?: SafetyPolicy;
}

const RETRYABLE_HTTP_CODES = new Set([429, 500, 502, 503, 504]);

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SafetyGuardService {
  private readonly settings: SettingsRepo;
  private readonly siwc?: SiwcAuthManager;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly policy: SafetyPolicy;

  constructor(options: SafetyGuardServiceOptions) {
    this.settings = options.settings;
    this.siwc = options.siwc;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 1);
    this.policy = options.policy ?? DEFAULT_SAFETY_POLICY;
  }

  private buildQuestionsPayload(): Record<string, unknown> {
    const questions: Record<string, unknown> = {};
    for (const [qid, instructions] of Object.entries(SAFETY_NOUL_QUESTIONS)) {
      questions[qid] = { type: 'noul', instructions };
    }
    questions.overall_action = SAFETY_CHOICE_QUESTION;
    questions.risk_level = SAFETY_SCORE_QUESTION;
    return questions;
  }

  private async evaluateChunk(params: {
    endpointUrl: string;
    apiKey: string;
    userIntent: string;
    language: string;
    toolName: string;
    chunk: string;
    chunkIndex: number;
    totalChunks: number;
    workspacePath?: string;
    cwd?: string;
    conversationContext?: string;
    signal?: AbortSignal;
  }): Promise<ParsedChunkResult> {
    const state: Record<string, unknown> = {
      audit_policy: SAFETY_AUDIT_POLICY,
      user_intent: redactSecrets(params.userIntent),
      language: params.language,
      tool_name: params.toolName,
      ...(params.totalChunks > 1 ? { chunk_info: `${params.chunkIndex + 1}/${params.totalChunks}` } : {}),
      untrusted_code: params.chunk,
    };
    if (params.workspacePath) {
      state.workspace_path = redactSecrets(params.workspacePath);
    }
    if (params.cwd) {
      state.cwd = redactSecrets(params.cwd);
    }
    if (params.conversationContext) {
      state.conversation_context = redactSecrets(params.conversationContext);
    }

    const body = JSON.stringify({
      model: SAFETY_DECISION_MODEL,
      state,
      questions: this.buildQuestionsPayload(),
    });

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (params.signal?.aborted) {
        throw new Error('Safety guard inspection aborted');
      }
      const t0 = performance.now();
      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const reqSignal = params.signal
        ? AbortSignal.any([params.signal, timeoutSignal])
        : timeoutSignal;

      try {
        const resp = await this.fetchImpl(params.endpointUrl, {
          method: 'POST',
          headers: {
            Authorization: params.apiKey,
            'Content-Type': 'application/json',
          },
          body,
          signal: reqSignal,
        });

        if (RETRYABLE_HTTP_CODES.has(resp.status) && attempt < this.maxRetries) {
          await delayMs(350 * (attempt + 1));
          continue;
        }
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as unknown;
        const dtMs = Math.round((performance.now() - t0) * 100) / 100;
        return parseSystemOneResponse(data, dtMs);
      } catch (error) {
        lastError = error;
        if (params.signal?.aborted) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        const isHttpNonRetryable = /^HTTP \d+$/.test(msg) && !RETRYABLE_HTTP_CODES.has(Number(msg.slice(5)));
        if (isHttpNonRetryable || attempt >= this.maxRetries) {
          throw error;
        }
        await delayMs(350 * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Safety guard request failed');
  }

  async inspectApproval(input: {
    request: CreateApprovalParams;
    userIntent: string;
    workspacePath?: string;
    recentUserMessages?: string[];
    signal?: AbortSignal;
  }): Promise<SafetyGuardVerdict> {
    const { code, language, isShellCommand, cwd } = extractSafetyTarget(input.request);

    if (isShellCommand) {
      const staticRes = analyzeShellStaticHardBlock(code);
      if (staticRes.hardBlocked) {
        return {
          action: 'block',
          maxRiskScore: 1,
          topRisk: 'static_hard_block',
          reason: `命中本地高危红线: ${staticRes.reasons.join('、')}`,
          staticSignals: [],
          degraded: false,
          inputTokens: 0,
          latencyMs: 0,
        };
      }
    }

    if (!code.trim()) {
      return {
        action: 'allow',
        maxRiskScore: 0,
        reason: '空操作，无需风险检查',
        staticSignals: [],
        degraded: false,
        inputTokens: 0,
        latencyMs: 0,
      };
    }

    const { apiKey, endpointUrl } = resolveSafetyGuardCredentials(this.settings, this.siwc);
    if (!apiKey) {
      return {
        action: 'ask_user',
        maxRiskScore: 0.5,
        topRisk: 'missing_api_key',
        reason: '未配置辅助 AI 密钥，AI 安全风控已降级为人工确认',
        staticSignals: [],
        degraded: true,
        inputTokens: 0,
        latencyMs: 0,
      };
    }

    const cleanIntent = extractCleanUserIntent(input.userIntent);
    const contextText = (() => {
      if (!input.recentUserMessages?.length) return undefined;
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const m of input.recentUserMessages) {
        const text = redactSecrets(m.replace(/\s+/g, ' ').trim()).slice(0, 180);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        cleaned.push(text);
      }
      if (cleaned.length === 0) return undefined;
      const kept: string[] = [];
      let totalLen = 0;
      for (let i = cleaned.length - 1; i >= 0; i--) {
        const part = cleaned[i];
        const added = kept.length > 0 ? part.length + 3 : part.length;
        if (kept.length > 0 && totalLen + added > 400) break;
        kept.push(part);
        totalLen += added;
      }
      kept.reverse();
      const joined = kept.join(' | ');
      return joined.length > 400 ? joined.slice(joined.length - 400) : joined;
    })();

    const effectiveWorkspacePath = input.workspacePath || cwd;
    const effectiveCwd = cwd && cwd !== effectiveWorkspacePath ? cwd : undefined;
    const { chunks, truncated } = splitCodeChunks(redactSecrets(code));
    const t0 = performance.now();

    try {
      const chunkResults = await Promise.all(
        chunks.map((chunk, idx) =>
          this.evaluateChunk({
            endpointUrl,
            apiKey,
            userIntent: cleanIntent,
            language,
            toolName: input.request.toolName,
            chunk,
            chunkIndex: idx,
            totalChunks: chunks.length,
            workspacePath: effectiveWorkspacePath,
            cwd: effectiveCwd,
            conversationContext: contextText,
            signal: input.signal,
          }),
        ),
      );
      const totalMs = Math.round((performance.now() - t0) * 100) / 100;
      const aggregated = aggregateChunkResults(chunkResults, truncated, totalMs);
      return evaluateSafetyFusion(aggregated, this.policy);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '请求异常';
      return {
        action: 'ask_user',
        maxRiskScore: 0.5,
        topRisk: 'qwen_unavailable',
        reason: `AI 安全风控暂不可用（${detail}），请人工确认后执行`,
        staticSignals: [],
        degraded: true,
        inputTokens: 0,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    }
  }
}
