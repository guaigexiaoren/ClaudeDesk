'use strict';

const { structuredPatch } = require('diff');

const MAX_HUNKS = 80;
const MAX_LINES = 2000;

function clampHunks(hunks) {
  if (!Array.isArray(hunks)) return [];
  const result = [];
  let lines = 0;
  for (const hunk of hunks.slice(0, MAX_HUNKS)) {
    if (!hunk || !Array.isArray(hunk.lines)) continue;
    const remaining = MAX_LINES - lines;
    if (remaining <= 0) break;
    const linesSlice = hunk.lines.slice(0, remaining);
    lines += linesSlice.length;
    result.push({ ...hunk, lines: linesSlice });
  }
  return result;
}

function countHunks(hunks) {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks || []) {
    for (const line of hunk.lines || []) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return { additions, deletions };
}

/** 从 Write/Edit/MultiEdit 的 tool_use_result 提取逐文件变更。 */
function changeFromToolResult(result) {
  if (!result || typeof result !== 'object') return null;
  const filePath = result.filePath || result.file_path || result.notebook_path || '';
  if (!filePath) return null;

  let hunks = Array.isArray(result.structuredPatch)
    ? result.structuredPatch
    : Array.isArray(result.structuredPatch?.hunks)
      ? result.structuredPatch.hunks
      : [];
  if (
    hunks.length === 0 &&
    (typeof result.originalFile === 'string' || result.originalFile === null) &&
    typeof result.content === 'string'
  ) {
    try {
      const generated = structuredPatch(
        '',
        '',
        result.originalFile || '',
        result.content,
        '',
        '',
        { context: 3 }
      );
      hunks = Array.isArray(generated?.hunks) ? generated.hunks : [];
    } catch {
      hunks = [];
    }
  }
  hunks = clampHunks(hunks);
  if (hunks.length === 0) return null;
  const stats = countHunks(hunks);
  return { filePath, hunks, ...stats };
}

function collectChangesFromMessages(messages) {
  const changes = [];
  for (const message of messages || []) {
    const change = changeFromToolResult(message?.toolUseResult || message?.tool_use_result);
    if (change) changes.push(change);
  }
  return mergeByFile(changes);
}

function mergeByFile(changes) {
  const map = new Map();
  for (const change of changes || []) {
    const current = map.get(change.filePath) || {
      filePath: change.filePath,
      patches: [],
      additions: 0,
      deletions: 0,
    };
    current.patches.push({ hunks: change.hunks });
    current.additions += change.additions;
    current.deletions += change.deletions;
    map.set(change.filePath, current);
  }
  return [...map.values()];
}

module.exports = {
  MAX_HUNKS,
  MAX_LINES,
  clampHunks,
  countHunks,
  changeFromToolResult,
  collectChangesFromMessages,
  mergeByFile,
};
