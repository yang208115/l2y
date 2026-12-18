import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatDurationCompact,
  formatLatencyMs,
  formatPercentOneDecimal,
  formatSpeedTokPerSec,
  formatUsdCost,
} from '../src/format.ts';

test('formatSpeedTokPerSec formats settled, approximate, and empty states', () => {
  assert.equal(formatSpeedTokPerSec(undefined), '—');
  assert.equal(formatSpeedTokPerSec(0), '—');
  assert.equal(formatSpeedTokPerSec(undefined, { empty: '-- tok/s' }), '-- tok/s');
  assert.equal(formatSpeedTokPerSec(150.6), '150.6 tok/s');
  assert.equal(formatSpeedTokPerSec(142.34, { approximate: true }), '~142.3 tok/s');
});

test('formatDurationCompact formats sub-second, seconds, minutes, and hours cleanly', () => {
  assert.equal(formatDurationCompact(undefined), '—');
  assert.equal(formatDurationCompact(0), '0s');
  assert.equal(formatDurationCompact(40), '<0.1s');
  assert.equal(formatDurationCompact(600), '0.6s');
  assert.equal(formatDurationCompact(5000), '5s');
  assert.equal(formatDurationCompact(75_000), '1m 15s');
  assert.equal(formatDurationCompact(120_000), '2m');
  assert.equal(formatDurationCompact(3_660_000), '1h 1m');
  assert.equal(formatDurationCompact(7_200_000), '2h');
});

test('formatUsdCost formats unknown, zero, sub-cent, and standard USD costs', () => {
  assert.equal(formatUsdCost(undefined), '—');
  assert.equal(formatUsdCost(0), '$0.00');
  assert.equal(formatUsdCost(0.002), '<$0.01');
  assert.equal(formatUsdCost(0.36), '$0.36');
  assert.equal(formatUsdCost(1.5), '$1.50');
});

test('formatPercentOneDecimal formats missing, bounded, and clamped percentages', () => {
  assert.equal(formatPercentOneDecimal(undefined), '—');
  assert.equal(formatPercentOneDecimal(0), '0.0%');
  assert.equal(formatPercentOneDecimal(86.6), '86.6%');
  assert.equal(formatPercentOneDecimal(120), '100.0%');
});

test('formatLatencyMs matches agy-powertools ms / trimmed-s / compact duration formatting', () => {
  assert.equal(formatLatencyMs(undefined), '—');
  assert.equal(formatLatencyMs(-5), '—');
  assert.equal(formatLatencyMs(0), '0ms');
  assert.equal(formatLatencyMs(420), '420ms');
  assert.equal(formatLatencyMs(1500), '1.5s');
  assert.equal(formatLatencyMs(2000), '2s');
  assert.equal(formatLatencyMs(12_400), '12s');
  assert.equal(formatLatencyMs(75_000), '1m 15s');
});
