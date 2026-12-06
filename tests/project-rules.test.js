'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  projectRulesPath,
  readProjectRules,
  writeProjectRules,
  listProjectRuleFiles,
} = require('../electron/project-rules');

function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-rules-'));
  return dir;
}

test('读写项目根目录和 .claude 规则文件', () => {
  const dir = tempProject();
  try {
    assert.equal(readProjectRules(dir, 'root').exists, false);
    writeProjectRules(dir, 'root', '# 根规则');
    assert.equal(readProjectRules(dir, 'root').content, '# 根规则');
    assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));

    writeProjectRules(dir, 'claude', '# claude 规则');
    assert.equal(readProjectRules(dir, 'claude').content, '# claude 规则');
    assert.ok(fs.existsSync(path.join(dir, '.claude', 'CLAUDE.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('保存时备份旧内容', () => {
  const dir = tempProject();
  try {
    writeProjectRules(dir, 'root', 'v1');
    const result = writeProjectRules(dir, 'root', 'v2');
    assert.ok(result.backup);
    assert.equal(fs.readFileSync(result.backup, 'utf8'), 'v1');
    assert.equal(readProjectRules(dir, 'root').content, 'v2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('拒绝非法规则类型和超大内容', () => {
  const dir = tempProject();
  try {
    assert.throws(() => projectRulesPath(dir, 'nope'), /未知/);
    assert.throws(() => writeProjectRules(dir, 'root', 'x'.repeat(200_001)), /太长/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接逃出项目目录时拒绝', () => {
  const dir = tempProject();
  const outside = tempProject();
  try {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(outside, 'evil.md'), 'x');
    fs.symlinkSync(outside, path.join(dir, '.claude', 'rules'), 'dir');
    assert.throws(() => listProjectRuleFiles(dir), /项目目录内/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('列出 .claude/rules 下的 Markdown', () => {
  const dir = tempProject();
  try {
    fs.mkdirSync(path.join(dir, '.claude', 'rules', 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'rules', 'api', 'style.md'), '# style');
    fs.writeFileSync(path.join(dir, '.claude', 'rules', 'ignore.txt'), 'x');
    assert.deepEqual(listProjectRuleFiles(dir), [path.join('.claude', 'rules', 'api', 'style.md')]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
