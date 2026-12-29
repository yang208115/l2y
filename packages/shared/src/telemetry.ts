export {
  accumulateStreamCharCounts,
  computeSpeedTokPerSec,
  computeStepDecodeMs,
  createEmptyCharCounts,
  estimateTokensFromCharCounts,
  isAuxiliarySample,
  isBufferedTailFlush,
  normalizeModelIdentity,
  resolveRequestSpeed,
  resolveSampleDuration,
  summarizeRequestSpeed,
  summarizeTtftValues,
  type ModelIdentity,
  type PerformanceRequestSample,
  type ResolveRequestSpeedInput,
  type ResolvedRequestSpeed,
  type StreamCharCounts,
  type SummarizeRequestSpeedOptions,
  type SummarizeRequestSpeedResult,
  type SummarizeTtftResult,
} from './telemetry/speed.js';

export {
  estimateApiEquivalentUsd,
  estimateCacheSavingsUsd,
  estimateSampleCostUsd,
  resolveModelPricing,
  type ModelPricing,
  type PricingLookupOptions,
} from './telemetry/pricing.js';

export {
  aggregatePerformanceStats,
  extractTaskPerformanceSamples,
  sanitizeTaskTelemetry,
  summarizePerformanceFromSamples,
  type ExtractedTaskSamplesResult,
  type SanitizeTaskTelemetryOptions,
  type SummarizePerformanceInput,
} from './telemetry/task-summary.js';

export {
  advanceLiveStreamSpeedState,
  computeLiveSpeedReading,
  createLiveStreamSpeedState,
  type LiveSpeedReading,
  type LiveStreamSpeedState,
} from './telemetry/live-speed.js';
