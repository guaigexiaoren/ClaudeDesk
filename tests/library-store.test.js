'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LibraryStore,
  classifyLibraryPreview,
  deriveSnippetTitle,
} = require('../electron/library-store');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-library-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, content = 'hello') {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

test('添加文件：跳过重复、缺失和目录，并记录大小', async (t) => {
  const dir = tempDir(t);
  const alpha = writeFile(dir, 'alpha.md', '# alpha');
  const beta = writeFile(dir, 'nested/beta.txt', 'beta');
  const folder = path.join(dir, 'folder');
  fs.mkdirSync(folder);

  const store = new LibraryStore(dir);
  const result = await store.addFiles([alpha, beta, alpha, folder, path.join(dir, 'missing.txt')]);

  assert.equal(result.added, 2);
  assert.equal(result.skipped, 3);
  const items = await store.list();
  assert.equal(items.length, 2);
  const alphaItem = items.find((item) => item.path === alpha);
  assert.equal(alphaItem.name, 'alpha.md');
  assert.equal(alphaItem.exists, true);
  assert.equal(alphaItem.size, Buffer.byteLength('# alpha'));

  const again = await store.addFiles([alpha]);
  assert.equal(again.added, 0);
  assert.equal(again.skipped, 1);
});

test('原文件删除后仍保留条目，但标记为不存在', async (t) => {
  const dir = tempDir(t);
  const target = writeFile(dir, 'gone.txt', 'gone');
  const store = new LibraryStore(dir);
  await store.addFiles([target]);
  fs.rmSync(target);

  const items = await store.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].exists, false);
  assert.equal((await store.list())[0].name, 'gone.txt');
});

test('片段：标题留空自动取首行，可编辑、持久化、删除', async (t) => {
  const dir = tempDir(t);
  const store = new LibraryStore(dir);
  const created = await store.saveSnippet({
    title: '',
    content: '  第一行标题  \n正文内容',
  });

  assert.equal(created.item.title, '第一行标题');
  assert.equal(created.items.length, 1);

  const updated = await store.saveSnippet({
    id: created.item.id,
    title: '新标题',
    content: '新的正文',
  });
  assert.equal(updated.item.title, '新标题');
  assert.equal(updated.items.length, 1);

  const reloaded = new LibraryStore(dir);
  const items = await reloaded.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '新标题');
  assert.equal(items[0].content, '新的正文');

  const removed = await reloaded.remove(created.item.id);
  assert.equal(removed.item.id, created.item.id);
  assert.deepEqual(await reloaded.list(), []);
});

test('片段拒绝空正文，并限制正文长度', async (t) => {
  const dir = tempDir(t);
  const store = new LibraryStore(dir);

  await assert.rejects(store.saveSnippet({ content: '   ' }), /内容不能为空/);
  await assert.rejects(
    store.saveSnippet({ content: 'x'.repeat(200001) }),
    /不能超过 200000 字/
  );
});

test('预览分类：图片、文本和未知格式', () => {
  assert.deepEqual(classifyLibraryPreview('photo.PNG'), {
    kind: 'image',
    ext: '.png',
    mediaType: 'image/png',
  });
  assert.equal(classifyLibraryPreview('readme.md').kind, 'text');
  assert.equal(classifyLibraryPreview('script.js').kind, 'text');
  assert.equal(classifyLibraryPreview('report.pdf').kind, 'unsupported');
});

test('片段标题裁剪到 40 字', () => {
  const title = deriveSnippetTitle(`${'很长的标题'.repeat(20)}\n正文`);
  assert.ok(title.endsWith('…'));
  assert.equal(title.length, 41);
});
