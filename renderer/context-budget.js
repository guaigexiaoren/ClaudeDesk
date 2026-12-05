'use strict';

const BUCKETS = [
  { id: 'system', label: '系统', colorVar: '--ctx-system', ids: ['system_prompt'] },
  {
    id: 'tools',
    label: '工具',
    colorVar: '--ctx-tools',
    ids: ['system_tools', 'mcp_tools', 'mcp_instructions'],
  },
  { id: 'memory', label: '记忆', colorVar: '--ctx-memory', ids: ['memory_files'] },
  { id: 'extensions', label: '扩展', colorVar: '--ctx-extensions', ids: ['custom_agents', 'skills'] },
  { id: 'messages', label: '对话', colorVar: '--ctx-messages', ids: ['messages'] },
  {
    id: 'buffer',
    label: '预留',
    colorVar: '--ctx-buffer',
    ids: ['autocompact_buffer', 'compact_buffer'],
  },
];

const OTHER = { id: 'other', label: '其他', colorVar: '--ctx-other' };

function matchBucket(category) {
  const id = String(category.id || '').trim();
  for (const bucket of BUCKETS) {
    if (bucket.ids.includes(id)) return bucket;
  }
  // 旧 CLI 可能没有 id，只能按名称回退
  const name = String(category.name || '').toLowerCase();
  if (!name) return OTHER;
  if (name.includes('system prompt')) return BUCKETS[0];
  if (name.includes('tool') || name.includes('mcp')) return BUCKETS[1];
  if (name.includes('memory') || name.includes('claude.md')) return BUCKETS[2];
  if (name.includes('agent') || name.includes('skill')) return BUCKETS[3];
  if (name.includes('message') || name.includes('conversation') || name.includes('history')) {
    return BUCKETS[4];
  }
  if (name.includes('buffer') || name.includes('compact') || name.includes('reserve')) {
    return BUCKETS[5];
  }
  return OTHER;
}

function shareIntegers(items) {
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  if (!total) return new Map();
  const entries = items.map((item, index) => {
    const exact = (item.tokens / total) * 100;
    const base = Math.floor(exact);
    return { id: item.id, index, base, frac: exact - base };
  });
  let remaining = 100 - entries.reduce((sum, item) => sum + item.base, 0);
  const order = [...entries].sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let i = 0; remaining > 0 && order.length > 0; i += 1, remaining -= 1) {
    order[i % order.length].base += 1;
  }
  return new Map(entries.map((item) => [item.id, item.base]));
}

function formatTokenShort(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/**
 * 把 SDK 的 getContextUsage 结果整理成圆环分段。
 * 返回 null 表示没有可用数据（不显示假数据）。
 */
function buildContextRing(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maxTokens = Number(raw.maxTokens);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;

  const categories = Array.isArray(raw.categories) ? raw.categories : [];
  const totals = new Map();
  for (const category of categories) {
    if (!category || typeof category !== 'object') continue;
    const kind = category.kind;
    if (kind === 'free' || kind === 'deferred') continue;
    const tokens = Number(category.tokens);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;
    const bucket = kind === 'used' || kind === 'buffer' ? matchBucket(category) : OTHER;
    totals.set(bucket.id, (totals.get(bucket.id) || 0) + tokens);
  }

  const order = [...BUCKETS, OTHER];
  const buckets = order
    .filter((bucket) => (totals.get(bucket.id) || 0) > 0)
    .map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      colorVar: bucket.colorVar,
      tokens: totals.get(bucket.id),
    }));

  const segments = [];
  let offset = 0;
  for (const bucket of buckets) {
    let percent = (bucket.tokens / maxTokens) * 100;
    if (offset + percent > 100) percent = 100 - offset;
    if (percent <= 0) break;
    segments.push({ ...bucket, percent, offset });
    offset += percent;
  }

  const rawTotal = Number(raw.totalTokens);
  const usedTokens = Number.isFinite(rawTotal) && rawTotal >= 0
    ? rawTotal
    : buckets.reduce((sum, bucket) => sum + bucket.tokens, 0);

  // 没有分类明细时，至少画一段“已用”，避免圆环看起来是空的
  if (!segments.length && usedTokens > 0) {
    segments.push({
      id: 'used',
      label: '已用',
      colorVar: OTHER.colorVar,
      tokens: usedTokens,
      percent: Math.min(100, (usedTokens / maxTokens) * 100),
      offset: 0,
    });
  }

  const shares = shareIntegers(buckets);
  const percent = Number.isFinite(Number(raw.percentage))
    ? Number(raw.percentage)
    : (usedTokens / maxTokens) * 100;
  const parts = buckets.map((bucket) => `${bucket.label} ${shares.get(bucket.id) || 0}%`);
  const tooltip = `上下文 ${Math.round(percent)}% · ${formatTokenShort(usedTokens)} / ${formatTokenShort(maxTokens)}${
    parts.length ? `；${parts.join('、')}` : ''
  }`;

  return {
    percent,
    ringPercent: Math.min(100, segments.reduce((sum, segment) => sum + segment.percent, 0)),
    usedTokens,
    maxTokens,
    segments,
    buckets: buckets.map((bucket) => ({ ...bucket, share: shares.get(bucket.id) || 0 })),
    tooltip,
  };
}

function buildContextTip(ring) {
  if (!ring) return null;
  return {
    head: `上下文 ${Math.round(ring.percent)}% · ${formatTokenShort(ring.usedTokens)} / ${formatTokenShort(ring.maxTokens)}`,
    rows: ring.buckets.map((bucket) => ({
      label: bucket.label,
      colorVar: bucket.colorVar,
      value: `${formatTokenShort(bucket.tokens)} · ${bucket.share}%`,
    })),
  };
}

module.exports = { buildContextRing, buildContextTip, formatTokenShort };
