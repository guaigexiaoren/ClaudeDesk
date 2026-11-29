'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  collectMarkdownPaths,
  filterClaudeDocs,
  filterLibraryItems,
  groupClaudeDocs,
  isLibraryImage,
  isMarkdownName,
  libraryBadge,
  snippetSummary,
} = require('../renderer/library');

const ITEMS = [
  { id: '1', kind: 'file', name: '需求.md', path: 'C:\\work\\需求.md' },
  { id: '2', kind: 'file', name: 'report.pdf', path: 'D:\\docs\\report.pdf' },
  {
    id: '3',
    kind: 'snippet',
    title: '代码审查',
    content: '请检查边界条件和错误处理',
  },
];

test('isMarkdownName 只认 .md/.markdown', () => {
  assert.equal(isMarkdownName('a.md'), true);
  assert.equal(isMarkdownName('a.MARKDOWN'), true);
  assert.equal(isMarkdownName('a.txt'), false);
});

test('collectMarkdownPaths 提取工具调用和 @引用的 Markdown 路径', () => {
  const messages = [
    {
      message: {
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: '/a/b.md' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/a/c.txt' } },
          { type: 'tool_use', name: 'Write', input: { file_path: '/a/b.md' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'cat /a/d.md' } },
        ],
      },
    },
    { message: { content: '看下 @/x/y.md 和 @/x/z.txt' } },
    { message: { content: [{ type: 'text', text: '@./notes.MD' }] } },
  ];
  assert.deepEqual(collectMarkdownPaths(messages), ['/a/b.md', '/x/y.md', './notes.MD']);
  assert.deepEqual(collectMarkdownPaths(null), []);
});

test('搜索文件按名称和路径过滤，忽略大小写', () => {
  assert.deepEqual(
    filterLibraryItems(ITEMS, 'REPORT').map((item) => item.id),
    ['2']
  );
  assert.deepEqual(
    filterLibraryItems(ITEMS, 'docs').map((item) => item.id),
    ['2']
  );
  assert.deepEqual(
    filterLibraryItems(ITEMS, '需求').map((item) => item.id),
    ['1']
  );
});

test('搜索片段按标题和正文过滤，空关键词返回全部', () => {
  assert.deepEqual(
    filterLibraryItems(ITEMS, '边界').map((item) => item.id),
    ['3']
  );
  assert.deepEqual(
    filterLibraryItems(ITEMS, '审查').map((item) => item.id),
    ['3']
  );
  assert.equal(filterLibraryItems(ITEMS, '   ').length, 3);
  assert.deepEqual(filterLibraryItems(null, 'x'), []);
});

test('文件徽标按扩展名归类', () => {
  assert.equal(libraryBadge('需求.md'), 'MD');
  assert.equal(libraryBadge('photo.PNG'), 'IMG');
  assert.equal(libraryBadge('main.ts'), 'CODE');
  assert.equal(libraryBadge('report.pdf'), 'PDF');
  assert.equal(libraryBadge('archive.zip'), 'ZIP');
  assert.equal(libraryBadge('logo.svg'), 'SVG');
  assert.equal(libraryBadge('README'), 'FILE');
});

test('只有现有附件链路支持的图片格式才算图片', () => {
  assert.equal(isLibraryImage('photo.PNG'), true);
  assert.equal(isLibraryImage('photo.webp'), true);
  assert.equal(isLibraryImage('photo.bmp'), false);
  assert.equal(isLibraryImage('photo.svg'), false);
  assert.equal(isLibraryImage('readme.md'), false);
});

test('片段摘要压缩空白并截断', () => {
  assert.equal(snippetSummary('  第一行\n第二行  '), '第一行 第二行');
  const summary = snippetSummary('a'.repeat(90), 80);
  assert.equal(summary.length, 81);
  assert.ok(summary.endsWith('…'));
});

const CLAUDE_DOCS = [
  { relativePath: 'CLAUDE.md', name: 'CLAUDE.md' },
  { relativePath: 'agents/reviewer.md', name: 'reviewer.md' },
  { relativePath: 'skills/foo/SKILL.md', name: 'SKILL.md' },
  { relativePath: 'skills/foo/refs/a.md', name: 'a.md' },
  { relativePath: 'plans/plan.md', name: 'plan.md' },
  { relativePath: 'projects/demo/memory/MEMORY.md', name: 'MEMORY.md' },
  {
    relativePath: 'plugins/marketplaces/mp/plugins/foo/README.md',
    name: 'README.md',
  },
  {
    relativePath: 'plugins/marketplaces/mp/external_plugins/bar/x.md',
    name: 'x.md',
  },
  { relativePath: 'plugins/marketplaces/mp/README.md', name: 'README.md' },
  { relativePath: 'cache/changelog.md', name: 'changelog.md' },
];

test('Claude 文档按来源分组并计算组内显示路径', () => {
  const groups = groupClaudeDocs(CLAUDE_DOCS);
  assert.deepEqual(
    groups.map((group) => group.label),
    ['根目录', '代理', '技能', '计划', '项目记忆', '插件 · bar', '插件 · foo', '市场 · mp', 'cache']
  );
  const skills = groups.find((group) => group.label === '技能');
  assert.deepEqual(
    skills.items.map((item) => item.displayPath),
    ['foo/refs/a.md', 'foo/SKILL.md']
  );
  const plugin = groups.find((group) => group.label === '插件 · foo');
  assert.equal(plugin.items[0].displayPath, 'README.md');
  const root = groups.find((group) => group.label === '根目录');
  assert.equal(root.items[0].displayPath, 'CLAUDE.md');
});

test('Claude 文档搜索匹配文件名、相对路径和分组', () => {
  assert.deepEqual(
    filterClaudeDocs(CLAUDE_DOCS, 'SKILL.md').map((item) => item.relativePath),
    ['skills/foo/SKILL.md']
  );
  assert.deepEqual(
    filterClaudeDocs(CLAUDE_DOCS, 'marketplaces').map((item) => item.relativePath),
    [
      'plugins/marketplaces/mp/plugins/foo/README.md',
      'plugins/marketplaces/mp/external_plugins/bar/x.md',
      'plugins/marketplaces/mp/README.md',
    ]
  );
  assert.deepEqual(
    filterClaudeDocs(CLAUDE_DOCS, '插件').length,
    2
  );
  assert.deepEqual(
    filterClaudeDocs(CLAUDE_DOCS, 'skills\\foo').map((item) => item.relativePath),
    ['skills/foo/SKILL.md', 'skills/foo/refs/a.md']
  );
  assert.equal(filterClaudeDocs(CLAUDE_DOCS, '   ').length, CLAUDE_DOCS.length);
  assert.deepEqual(filterClaudeDocs(null, 'x'), []);
});
