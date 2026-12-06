'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SKILL_NAME_RE = /^[\p{L}\p{N}._-]{1,64}$/u;

function sanitizeSkillName(name) {
  const value = String(name || '').trim();
  if (/[\\/]/.test(value)) throw new Error('技能名称不合法');
  if (SKILL_NAME_RE.test(value) && value !== '.' && value !== '..') return value;
  const slugify = require('slugify');
  const slug = slugify(value, { lower: true, strict: true, trim: true });
  if (SKILL_NAME_RE.test(slug) && slug !== '.' && slug !== '..') return slug;
  throw new Error('技能名称不合法，请改成字母、数字、中文、点、横线或下划线');
}

function parseSkillFrontmatter(text) {
  const source = String(text || '');
  const result = { name: '', description: '' };
  if (!source.startsWith('---')) return result;
  try {
    const matter = require('gray-matter');
    const parsed = matter(source).data || {};
    result.name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    result.description =
      typeof parsed.description === 'string' ? parsed.description.trim() : '';
    return result;
  } catch {
    /* 兼容非标准 frontmatter，退回逐行解析 */
  }
  const end = source.indexOf('\n---', 3);
  if (end < 0) return result;
  const block = source.slice(3, end);
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^(name|description)\s*:\s*(.*)$/i);
    if (!match) continue;
    const value = match[2].trim().replace(/^["']|["']$/g, '');
    if (match[1].toLowerCase() === 'name') result.name = value;
    else result.description = value;
  }
  return result;
}

function skillMeta(dir) {
  const file = path.join(dir, 'SKILL.md');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const front = parseSkillFrontmatter(text);
  return {
    name: front.name || path.basename(dir),
    description: front.description || '',
    path: dir,
  };
}

function skillsRoot(home) {
  return path.join(home, '.claude', 'skills');
}

function listSkills(home) {
  const root = skillsRoot(home);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const meta = skillMeta(path.join(root, entry.name));
    if (meta) skills.push(meta);
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** 在仓库里找 SKILL.md：优先 subpath，否则最多向下找 3 层。 */
function findSkillDir(root, subpath = '') {
  const resolvedRoot = path.resolve(root);
  const base = subpath ? path.resolve(resolvedRoot, subpath) : resolvedRoot;
  if (base !== resolvedRoot && !base.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('子目录不合法');
  }
  if (fs.existsSync(path.join(base, 'SKILL.md'))) return base;

  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, 'SKILL.md'))) {
        found.push(child);
        continue;
      }
      walk(child, depth + 1);
    }
  };
  walk(base, 0);
  if (found.length === 0) return null;
  if (!subpath && found.length > 1) {
    throw new Error('仓库里有多个技能，请填写技能子目录');
  }
  return found[0];
}

/**
 * 把已经克隆到本地的仓库目录安装到 ~/.claude/skills。
 * 只复制文件，不执行仓库里的任何脚本。
 */
function installSkillFromDir(home, sourceRoot, subpath = '') {
  const skillDir = findSkillDir(sourceRoot, subpath);
  if (!skillDir) throw new Error('仓库里没有找到 SKILL.md');
  const meta = skillMeta(skillDir);
  const name = sanitizeSkillName(meta?.name || path.basename(skillDir));
  const target = path.join(skillsRoot(home), name);
  if (fs.existsSync(target)) throw new Error(`技能 ${name} 已存在`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(skillDir, target, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== '.git' && base !== 'node_modules';
    },
  });
  return { name, description: meta?.description || '', path: target };
}

/** 检查 WorkBuddy/插件专用变量，导入前明确提示而不是盲改脚本。 */
function skillWarnings(skillDir) {
  const warnings = [];
  const scan = (dir, depth) => {
    if (depth > 3 || warnings.length >= 10) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (warnings.length >= 10) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') scan(full, depth + 1);
      } else if (/\.(md|txt|sh|py|js)$/i.test(entry.name)) {
        let text = '';
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (/\$\{CODEBUDDY_SKILL_DIR\}|\$\{CODEBUDDY_PLUGIN_ROOT\}|\.workbuddy[\\/]/i.test(text)) {
          warnings.push(path.relative(skillDir, full));
        }
      }
    }
  };
  scan(skillDir, 0);
  return warnings;
}

function removeSkill(home, name) {
  const safe = sanitizeSkillName(name);
  const target = path.join(skillsRoot(home), safe);
  const root = path.resolve(skillsRoot(home));
  if (!path.resolve(target).startsWith(`${root}${path.sep}`)) {
    throw new Error('技能路径不合法');
  }
  if (!fs.existsSync(target)) throw new Error('技能不存在');
  fs.rmSync(target, { recursive: true, force: true });
  return { name: safe };
}

module.exports = {
  skillsRoot,
  sanitizeSkillName,
  parseSkillFrontmatter,
  skillMeta,
  listSkills,
  findSkillDir,
  installSkillFromDir,
  skillWarnings,
  removeSkill,
};
