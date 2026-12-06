'use strict';

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_AUTO_COMPACT_WINDOW = 700_000;
const MIN_AUTO_COMPACT_WINDOW = 100_000;
const MAX_AUTO_COMPACT_WINDOW = 1_000_000;
const CONTEXT_OPTIONS = [200_000, 400_000, 700_000, 1_000_000];

function normalizeEffortLevel(value) {
  return EFFORT_LEVELS.includes(value) ? value : '';
}

function normalizeAutoCompactWindow(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_AUTO_COMPACT_WINDOW;
  return Math.min(
    MAX_AUTO_COMPACT_WINDOW,
    Math.max(MIN_AUTO_COMPACT_WINDOW, Math.round(number))
  );
}

function normalizeSessionPrefs(input = {}) {
  return {
    model: typeof input.model === 'string' && input.model ? input.model : 'default',
    effortLevel: normalizeEffortLevel(input.effortLevel),
    autoCompactWindow: normalizeAutoCompactWindow(input.autoCompactWindow),
  };
}

module.exports = {
  EFFORT_LEVELS,
  CONTEXT_OPTIONS,
  DEFAULT_AUTO_COMPACT_WINDOW,
  MIN_AUTO_COMPACT_WINDOW,
  MAX_AUTO_COMPACT_WINDOW,
  normalizeEffortLevel,
  normalizeAutoCompactWindow,
  normalizeSessionPrefs,
};
