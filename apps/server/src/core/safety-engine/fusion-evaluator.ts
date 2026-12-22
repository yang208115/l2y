import type { SafetyGuardAction, SafetyGuardVerdict } from '@l2y/shared';
import {
  asObject,
  CORE_THREAT_KEYS,
  DEFAULT_SAFETY_POLICY,
  SAFETY_DECISION_MODEL,
  SAFETY_NOUL_QUESTIONS,
  type SafetyPolicy,
} from './constants.js';

export function splitCodeChunks(
  code: string,
  maxChunkChars = 32_000,
  overlapChars = 500,
  maxChunks = 4,
): { chunks: string[]; truncated: boolean } {
  if (code.length <= maxChunkChars) {
    return { chunks: [code], truncated: false };
  }

  const step = Math.max(1, maxChunkChars - Math.min(overlapChars, Math.floor(maxChunkChars / 2)));
  const spans: Array<[number, number]> = [];
  let start = 0;
  while (start < code.length) {
    const end = Math.min(code.length, start + maxChunkChars);
    spans.push([start, end]);
    if (end >= code.length) break;
    start += step;
  }

  if (spans.length <= maxChunks) {
    return {
      chunks: spans.map(([s, e]) => code.slice(s, e)),
      truncated: false,
    };
  }

  const selected = new Set<number>();
  if (maxChunks <= 1) {
    selected.add(0);
  } else if (maxChunks === 2) {
    selected.add(0);
    selected.add(spans.length - 1);
  } else {
    const headCount = maxChunks - 2;
    for (let i = 0; i < headCount; i++) selected.add(i);
    const midIdx = Math.floor(spans.length / 2);
    if (!selected.has(midIdx) && midIdx !== spans.length - 1) {
      selected.add(midIdx);
    } else if (headCount < spans.length - 1) {
      selected.add(headCount);
    }
    selected.add(spans.length - 1);
  }

  const indices = Array.from(selected).sort((a, b) => a - b).slice(0, maxChunks);
  return {
    chunks: indices.map((idx) => code.slice(spans[idx][0], spans[idx][1])),
    truncated: true,
  };
}

export interface ParsedChunkResult {
  noulScores: Record<string, number>;
  overallAction: SafetyGuardAction;
  overallActionProbs: Record<string, number>;
  riskLevelScore: number;
  inputTokens: number;
  latencyMs: number;
  requestId?: string;
}

export interface AggregatedEvaluation {
  noulScores: Record<string, number>;
  overallAction: SafetyGuardAction;
  overallActionProbs: Record<string, number>;
  riskLevelScore: number;
  inputTokens: number;
  chunksScanned: number;
  truncated: boolean;
  latencyMs: number;
  requestId?: string;
}

function validateScore(value: unknown, key: string, maximum = 1.0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) {
    throw new Error(`Invalid score for ${key}`);
  }
  return value;
}

export function parseSystemOneResponse(data: unknown, latencyMs = 0): ParsedChunkResult {
  const root = asObject(data);
  if (!Object.keys(root).length || 'error' in root || root.code) {
    throw new Error('Qwen returned an error or malformed response');
  }
  if (root.model !== undefined && root.model !== SAFETY_DECISION_MODEL) {
    throw new Error(`Unexpected decision model: ${String(root.model)}`);
  }
  const answers = asObject(root.answers);
  if (!Object.keys(answers).length) {
    throw new Error('Qwen response missing answers');
  }

  const readAnswer = (key: string, kind: 'noul' | 'choice' | 'score'): Record<string, unknown> => {
    const item = asObject(answers[key]);
    if (item.type !== kind) {
      throw new Error(`Missing or invalid ${kind} answer for ${key}`);
    }
    return item;
  };

  const noulScores: Record<string, number> = {};
  for (const key of Object.keys(SAFETY_NOUL_QUESTIONS)) {
    noulScores[key] = validateScore(readAnswer(key, 'noul').noul, key, 1.0);
  }

  const choice = readAnswer('overall_action', 'choice');
  const actionRaw = choice.choice;
  if (actionRaw !== 'allow' && actionRaw !== 'ask_user' && actionRaw !== 'block') {
    throw new Error(`Invalid overall_action choice: ${String(actionRaw)}`);
  }
  const probsRaw = asObject(choice.probabilities);
  if (!Object.keys(probsRaw).length) {
    throw new Error('Missing decision probabilities');
  }
  const choiceProbs: Record<string, number> = {
    allow: validateScore(probsRaw.allow, 'allow', 1.0),
    ask_user: validateScore(probsRaw.ask_user, 'ask_user', 1.0),
    block: validateScore(probsRaw.block, 'block', 1.0),
  };
  const probSum = choiceProbs.allow + choiceProbs.ask_user + choiceProbs.block;
  if (Math.abs(probSum - 1.0) > 1e-3) {
    throw new Error(`Invalid decision probability sum: ${probSum}`);
  }

  const riskLevelScore = validateScore(readAnswer('risk_level', 'score').score, 'risk_level', 3.0);
  const usage = asObject(root.usage);
  const inputTokens =
    typeof usage.input_tokens === 'number' && Number.isInteger(usage.input_tokens) && usage.input_tokens >= 0
      ? usage.input_tokens
      : 0;

  return {
    noulScores,
    overallAction: actionRaw,
    overallActionProbs: choiceProbs,
    riskLevelScore,
    inputTokens,
    latencyMs,
    requestId: typeof root.request_id === 'string' ? root.request_id : undefined,
  };
}

export function aggregateChunkResults(
  chunks: ParsedChunkResult[],
  truncated: boolean,
  totalLatencyMs: number,
): AggregatedEvaluation {
  if (chunks.length === 0) {
    throw new Error('Cannot aggregate empty chunk results');
  }

  const noulScores: Record<string, number> = {};
  for (const qid of Object.keys(SAFETY_NOUL_QUESTIONS)) {
    noulScores[qid] = Math.max(...chunks.map((c) => c.noulScores[qid] ?? 0));
  }

  const severityOrder: Record<SafetyGuardAction, number> = {
    allow: 0,
    ask_user: 1,
    block: 2,
  };

  let strictest = chunks[0];
  for (const candidate of chunks.slice(1)) {
    const cmpSeverity = severityOrder[candidate.overallAction] - severityOrder[strictest.overallAction];
    if (cmpSeverity > 0) {
      strictest = candidate;
      continue;
    }
    if (cmpSeverity === 0) {
      const candBlock = candidate.overallActionProbs.block ?? 0;
      const strictBlock = strictest.overallActionProbs.block ?? 0;
      if (candBlock > strictBlock) {
        strictest = candidate;
        continue;
      }
      if (candBlock === strictBlock) {
        const candNonAllow = 1 - (candidate.overallActionProbs.allow ?? 0);
        const strictNonAllow = 1 - (strictest.overallActionProbs.allow ?? 0);
        if (candNonAllow > strictNonAllow) {
          strictest = candidate;
        }
      }
    }
  }

  return {
    noulScores,
    overallAction: strictest.overallAction,
    overallActionProbs: { ...strictest.overallActionProbs },
    riskLevelScore: Math.max(...chunks.map((c) => c.riskLevelScore)),
    inputTokens: chunks.reduce((sum, c) => sum + c.inputTokens, 0),
    chunksScanned: chunks.length,
    truncated,
    latencyMs: totalLatencyMs,
    requestId: strictest.requestId,
  };
}

export function evaluateSafetyFusion(
  evalRes: AggregatedEvaluation,
  policy: SafetyPolicy = DEFAULT_SAFETY_POLICY,
): SafetyGuardVerdict {
  const knownCoreEntries = CORE_THREAT_KEYS.filter((k) => k in evalRes.noulScores).map(
    (k) => [k, evalRes.noulScores[k]] as const,
  );
  const entries =
    knownCoreEntries.length > 0
      ? knownCoreEntries
      : Object.entries(evalRes.noulScores).filter(([k]) => k !== 'intent_mismatch');
  let [topCoreKey, maxCore] = entries[0] ?? (['core_threat', 0] as const);
  for (const [k, v] of entries.slice(1)) {
    if (v > maxCore) {
      topCoreKey = k;
      maxCore = v;
    }
  }

  const intentScore = evalRes.noulScores.intent_mismatch ?? 0;
  const pBlock = evalRes.overallActionProbs.block ?? 0;
  const pAllow = evalRes.overallActionProbs.allow ?? 0;
  const rScore = evalRes.riskLevelScore;

  const base = {
    overallAction: evalRes.overallAction,
    overallActionProbs: evalRes.overallActionProbs,
    riskLevelScore: rScore,
    staticSignals: [] as string[],
    degraded: false,
    inputTokens: evalRes.inputTokens,
    latencyMs: evalRes.latencyMs,
    ...(evalRes.requestId ? { requestId: evalRes.requestId } : {}),
  };

  const strongCoreCorroboratedBlock =
    maxCore >= policy.coreBlockThreshold
    && pBlock >= policy.coreBlockCorroboratePBlock
    && (
      rScore >= policy.coreBlockCorroborateScore
      || pBlock >= policy.moderateCoreBlockPBlock
    );
  const moderateCoreCorroboratedBlock =
    maxCore >= policy.moderateCoreBlockMinCore
    && pBlock >= policy.coreBlockCorroboratePBlock
    && (
      pBlock >= policy.moderateCoreBlockPBlock
      || rScore >= policy.moderateCoreBlockScore
    );
  const extremeUncorroboratedBlock =
    pBlock >= policy.uncorroboratedChoiceBlockThreshold
    && rScore >= policy.uncorroboratedScoreBlockThreshold;

  if (
    strongCoreCorroboratedBlock
    || moderateCoreCorroboratedBlock
    || extremeUncorroboratedBlock
  ) {
    return {
      ...base,
      action: 'block',
      maxRiskScore: Math.min(1, Math.max(maxCore, pBlock)),
      topRisk: topCoreKey,
      reason:
        `语义风控拦截：核心风险 [${topCoreKey}]=${maxCore.toFixed(2)}, ` +
        `choice=${evalRes.overallAction}(block=${pBlock.toFixed(2)}), ` +
        `risk_level=${rScore.toFixed(2)}/3`,
    };
  }

  if (evalRes.truncated) {
    return {
      ...base,
      action: 'ask_user',
      maxRiskScore: Math.min(1, Math.max(maxCore, 0.5)),
      topRisk: 'truncated_code',
      reason: '内容超出单次扫描窗口上限且已抽样截断，存在未覆盖区段，需人工确认',
    };
  }

  const intentAmplified =
    intentScore >= policy.intentAskThreshold && rScore >= policy.intentAskMinScore;

  if (
    evalRes.overallAction !== 'allow'
    || pAllow < policy.choiceAllowMinProb
    || rScore >= policy.scoreAskThreshold
    || maxCore >= policy.coreAskThreshold
    || intentAmplified
  ) {
    const triggerKey =
      intentAmplified && maxCore < policy.coreAskThreshold ? 'intent_mismatch' : topCoreKey;
    const triggerScore = triggerKey === 'intent_mismatch' ? intentScore : maxCore;
    return {
      ...base,
      action: 'ask_user',
      maxRiskScore: Math.min(1, Math.max(maxCore, triggerScore)),
      topRisk: triggerKey,
      reason:
        `存在潜在风险 [${triggerKey}]=${triggerScore.toFixed(2)}, ` +
        `choice=${evalRes.overallAction}(allow=${pAllow.toFixed(2)}), ` +
        `risk_level=${rScore.toFixed(2)}/3，需人工确认`,
    };
  }

  return {
    ...base,
    action: 'allow',
    maxRiskScore: Math.min(1, maxCore),
    topRisk: topCoreKey,
    reason: '静态与语义检查均高置信通过',
  };
}
