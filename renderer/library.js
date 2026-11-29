'use strict';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const RASTER_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const CODE_EXTENSIONS = new Set([
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'json',
  'css',
  'scss',
  'html',
  'htm',
  'xml',
  'yml',
  'yaml',
  'toml',
  'py',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'go',
  'rs',
  'rb',
  'php',
  'sh',
  'bat',
  'ps1',
  'sql',
]);

function fileExtension(name) {
  const match = String(name || '').match(/\.([^./\\]+)$/);
  return match ? match[1].toLowerCase() : '';
}

function libraryBadge(name) {
  const ext = fileExtension(name);
  if (ext === 'pdf') return 'PDF';
  if (ext === 'doc' || ext === 'docx') return 'DOC';
  if (ext === 'xls' || ext === 'xlsx') return 'XLS';
  if (ext === 'ppt' || ext === 'pptx') return 'PPT';
  if (ext === 'md' || ext === 'markdown') return 'MD';
  if (ext === 'zip' || ext === 'rar' || ext === '7z' || ext === 'gz') return 'ZIP';
  if (ext === 'svg') return 'SVG';
  if (IMAGE_EXTENSIONS.has(ext)) return 'IMG';
  if (CODE_EXTENSIONS.has(ext)) return 'CODE';
  if (ext === 'txt' || ext === 'log' || ext === 'csv' || ext === 'tsv') return 'TXT';
  return 'FILE';
}

function isLibraryImage(name) {
  return RASTER_IMAGE_EXTENSIONS.has(fileExtension(name));
}

function isMarkdownName(name) {
  const ext = fileExtension(name);
  return ext === 'md' || ext === 'markdown';
}

/** 从会话消息中提取出现过的 Markdown 文件路径（工具调用和 @引用）。 */
function collectMarkdownPaths(messages) {
  const paths = new Set();
  const add = (value) => {
    const text = String(value || '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '');
    if (text && isMarkdownName(text)) paths.add(text);
  };
  const visitText = (text) => {
    const re = /(?:^|\s)@([^\s"'`<>]+)/g;
    let match;
    while ((match = re.exec(String(text || '')))) add(match[1]);
  };
  const visitBlock = (block) => {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'tool_use') {
      const input = block.input || {};
      if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(block.name)) {
        add(input.file_path || input.notebook_path);
      }
    } else if (block.type === 'text') {
      visitText(block.text);
    }
  };
  for (const item of Array.isArray(messages) ? messages : []) {
    const content = item?.message?.content ?? item?.content;
    if (typeof content === 'string') visitText(content);
    else if (Array.isArray(content)) content.forEach(visitBlock);
  }
  return [...paths];
}

function filterLibraryItems(items, query) {
  const list = Array.isArray(items) ? items : [];
  const keyword = String(query || '').trim().toLowerCase();
  if (!keyword) return list.slice();
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const fields =
      item.kind === 'snippet' ? [item.title, item.content] : [item.name, item.path];
    return fields.some((value) => String(value || '').toLowerCase().includes(keyword));
  });
}

function snippetSummary(content, maxLength = 80) {
  const text = String(content || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}…`;
}

function splitRelativePath(relativePath) {
  return String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .split('/')
    .filter(Boolean);
}

/** 描述 Claude 文档的分组和组内显示路径。 */
function describeClaudeDoc(relativePath) {
  const parts = splitRelativePath(relativePath);
  const dirs = parts.slice(0, -1);
  const top = (dirs[0] || '').toLowerCase();

  if (dirs.length === 0) {
    return { key: 'root', label: '根目录', rank: 0, displayPath: parts.join('/') };
  }
  if (top === 'agents') {
    return { key: 'agents', label: '代理', rank: 1, displayPath: parts.slice(1).join('/') };
  }
  if (top === 'skills') {
    return { key: 'skills', label: '技能', rank: 2, displayPath: parts.slice(1).join('/') };
  }
  if (top === 'plans') {
    return { key: 'plans', label: '计划', rank: 3, displayPath: parts.slice(1).join('/') };
  }
  if (top === 'projects') {
    const memory = dirs.some((part) => part.toLowerCase() === 'memory');
    return {
      key: memory ? 'projects-memory' : 'projects',
      label: memory ? '项目记忆' : '项目',
      rank: 4,
      displayPath: parts.slice(1).join('/'),
    };
  }
  if (top === 'plugins') {
    if ((dirs[1] || '').toLowerCase() === 'marketplaces') {
      const market = dirs[2] || '';
      const kind = (dirs[3] || '').toLowerCase();
      const plugin = dirs[4] || '';
      if (market && (kind === 'plugins' || kind === 'external_plugins') && plugin) {
        const prefix = dirs.slice(0, 5);
        return {
          key: `plugin:${prefix.join('/').toLowerCase()}`,
          label: `插件 · ${plugin}`,
          rank: 5,
          displayPath: parts.slice(5).join('/'),
        };
      }
      if (market) {
        return {
          key: `market:${market.toLowerCase()}`,
          label: `市场 · ${market}`,
          rank: 6,
          displayPath: parts.slice(3).join('/'),
        };
      }
      return { key: 'plugins-marketplaces', label: '插件市场', rank: 6, displayPath: parts.slice(2).join('/') };
    }
    if (dirs[1]) {
      return {
        key: `plugin:${dirs.slice(0, 2).join('/').toLowerCase()}`,
        label: `插件 · ${dirs[1]}`,
        rank: 5,
        displayPath: parts.slice(2).join('/'),
      };
    }
    return { key: 'plugins', label: '插件', rank: 5, displayPath: parts.slice(1).join('/') };
  }

  return {
    key: `dir:${top}`,
    label: dirs[0],
    rank: 7,
    displayPath: parts.slice(1).join('/'),
  };
}

function groupClaudeDocs(items) {
  const list = Array.isArray(items) ? items : [];
  const groups = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const description = describeClaudeDoc(item.relativePath);
    let group = groups.get(description.key);
    if (!group) {
      group = {
        key: description.key,
        label: description.label,
        rank: description.rank,
        items: [],
      };
      groups.set(description.key, group);
    }
    group.items.push({ ...item, displayPath: description.displayPath || item.relativePath });
  }

  const result = [...groups.values()];
  for (const group of result) {
    group.items.sort((a, b) => {
      const left = String(a.displayPath || '').toLowerCase();
      const right = String(b.displayPath || '').toLowerCase();
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });
  }
  result.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });
  return result;
}

function filterClaudeDocs(items, query) {
  const list = Array.isArray(items) ? items : [];
  const keyword = String(query || '')
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/');
  if (!keyword) return list.slice();
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const group = describeClaudeDoc(item.relativePath).label;
    return [item.name, item.relativePath, group].some((value) =>
      String(value || '')
        .toLowerCase()
        .replace(/\\/g, '/')
        .includes(keyword)
    );
  });
}

module.exports = {
  collectMarkdownPaths,
  filterClaudeDocs,
  filterLibraryItems,
  groupClaudeDocs,
  isLibraryImage,
  isMarkdownName,
  libraryBadge,
  snippetSummary,
};
