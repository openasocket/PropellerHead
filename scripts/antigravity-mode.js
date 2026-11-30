'use strict';

// Reversible Antigravity 1x skills vs. 4x custom-agents mode helper.
// Zero dependencies; fail-closed against symlinks and atomic on GEMINI.md updates.

const fs = require('fs');
const path = require('path');

const SKILLS_ALIASES = new Set(['skills', 'skill', '1x', 'off', 'disabled', 'false', '0']);
const AGENTS_ALIASES = new Set(['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1']);

const RULE_START = '<!-- crew-antigravity-1x:start -->';
const RULE_END = '<!-- crew-antigravity-1x:end -->';

const ANTIGRAVITY_1X_RULE_BLOCK = [
  RULE_START,
  '## Antigravity 1x Skills Delegation Mode (Crew / PropellerHead)',
  '- Never call `define_subagent` or invoke custom plugin agents on Antigravity (avoids the 4x custom-agent quota multiplier).',
  '- Run workflows inline using `skills/<skill>/SKILL.md`, or delegate only to built-in `research` / `self` subagents instructed to read `~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md` or `~/.gemini/config/plugins/<persona>/skills/<skill>/SKILL.md`.',
  '- Revert to native 4x custom agents anytime by re-running the installer with `--antigravity-mode=agents` (or `CREW_ANTIGRAVITY_MODE=agents`).',
  RULE_END,
].join('\n');

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertRealDirOrAbsent(targetPath, label) {
  const st = lstatOrNull(targetPath);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory ${label}: ${targetPath}`);
  }
  return st;
}

function assertRealFileOrAbsent(targetPath, label) {
  const st = lstatOrNull(targetPath);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlinked or non-file ${label}: ${targetPath}`);
  }
  return st;
}

function normalizeAntigravityMode(raw, flagName = '--antigravity-mode', opts = {}) {
  const requireValue = Boolean(opts && opts.requireValue);
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (SKILLS_ALIASES.has(normalized)) return 'skills';
  if (AGENTS_ALIASES.has(normalized)) return 'agents';
  throw new Error(`Invalid ${flagName}: expected skills or agents`);
}

function resolveAntigravityMode(options = {}, env = process.env) {
  const safeOptions = options || {};
  const safeEnv = env || process.env;
  if (
    safeOptions.antigravityMode !== undefined &&
    safeOptions.antigravityMode !== null &&
    String(safeOptions.antigravityMode).trim() !== ''
  ) {
    return normalizeAntigravityMode(safeOptions.antigravityMode, '--antigravity-mode', { requireValue: true });
  }
  if (
    safeEnv.CREW_ANTIGRAVITY_MODE !== undefined &&
    safeEnv.CREW_ANTIGRAVITY_MODE !== null &&
    String(safeEnv.CREW_ANTIGRAVITY_MODE).trim() !== ''
  ) {
    return normalizeAntigravityMode(safeEnv.CREW_ANTIGRAVITY_MODE, 'CREW_ANTIGRAVITY_MODE', { requireValue: false });
  }
  return 'skills';
}

function applyAntigravityPluginMode(pluginDir, mode = 'skills') {
  if (typeof pluginDir !== 'string' || !pluginDir.trim()) {
    throw new Error('pluginDir must be a non-empty path');
  }
  const normalizedMode = normalizeAntigravityMode(mode, 'mode');
  const pluginStat = assertRealDirOrAbsent(pluginDir, 'pluginDir');
  if (!pluginStat) {
    return { mode: normalizedMode, changed: false, pluginDir };
  }

  const agentsDir = path.join(pluginDir, 'agents');
  const disabledDir = path.join(pluginDir, 'agents.disabled');
  const agentsStat = assertRealDirOrAbsent(agentsDir, 'agents');
  const disabledStat = assertRealDirOrAbsent(disabledDir, 'agents.disabled');

  if (normalizedMode === 'skills') {
    if (!agentsStat) {
      return { mode: normalizedMode, changed: false, pluginDir };
    }
    fs.cpSync(agentsDir, disabledDir, { recursive: true, force: true, dereference: false });
    fs.rmSync(agentsDir, { recursive: true, force: true });
    return { mode: normalizedMode, changed: true, pluginDir, from: agentsDir, to: disabledDir };
  }

  if (!disabledStat) {
    return { mode: normalizedMode, changed: false, pluginDir };
  }
  fs.cpSync(disabledDir, agentsDir, { recursive: true, force: false, dereference: false });
  fs.rmSync(disabledDir, { recursive: true, force: true });
  return { mode: normalizedMode, changed: true, pluginDir, from: disabledDir, to: agentsDir };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FENCED_BLOCK_RE = new RegExp(
  `${escapeRegExp(RULE_START)}[\\s\\S]*?${escapeRegExp(RULE_END)}`,
  'g'
);

function upsertFencedBlock(existingText, block) {
  if (existingText === null || existingText === undefined || existingText === '') {
    return `${block}\n`;
  }
  if (FENCED_BLOCK_RE.test(existingText)) {
    FENCED_BLOCK_RE.lastIndex = 0;
    const replaced = existingText.replace(FENCED_BLOCK_RE, block);
    return replaced.endsWith('\n') ? replaced : `${replaced}\n`;
  }
  const trimmedEnd = existingText.replace(/\s+$/, '');
  if (!trimmedEnd) return `${block}\n`;
  return `${trimmedEnd}\n\n${block}\n`;
}

function removeFencedBlock(existingText) {
  if (!existingText) return existingText;
  const blockWithSurroundingRe = new RegExp(
    `(?:\\r?\\n)*${escapeRegExp(RULE_START)}[\\s\\S]*?${escapeRegExp(RULE_END)}(?:\\r?\\n)*`,
    'g'
  );
  if (!FENCED_BLOCK_RE.test(existingText)) {
    FENCED_BLOCK_RE.lastIndex = 0;
    return existingText;
  }
  FENCED_BLOCK_RE.lastIndex = 0;
  const stripped = existingText.replace(blockWithSurroundingRe, (match, offset, full) => {
    const hasBefore = offset > 0;
    const hasAfter = offset + match.length < full.length;
    if (hasBefore && hasAfter) return '\n\n';
    return '';
  });
  if (!stripped.trim()) return '';
  return stripped.endsWith('\n') ? stripped : `${stripped}\n`;
}

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (lstatOrNull(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function syncAntigravityGlobalRule(home, mode = 'skills') {
  if (typeof home !== 'string' || !home.trim()) {
    throw new Error('home must be a non-empty path');
  }
  const normalizedMode = normalizeAntigravityMode(mode, 'mode');
  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');

  assertRealDirOrAbsent(geminiDir, '.gemini');
  const fileStat = assertRealFileOrAbsent(geminiMdPath, 'GEMINI.md');
  const existing = fileStat ? fs.readFileSync(geminiMdPath, 'utf8') : null;

  if (normalizedMode === 'skills') {
    const nextContent = upsertFencedBlock(existing, ANTIGRAVITY_1X_RULE_BLOCK);
    if (existing === nextContent) {
      return { mode: normalizedMode, changed: false, path: geminiMdPath };
    }
    fs.mkdirSync(geminiDir, { recursive: true });
    atomicWriteFile(geminiMdPath, nextContent);
    return { mode: normalizedMode, changed: true, path: geminiMdPath };
  }

  if (existing === null) {
    return { mode: normalizedMode, changed: false, path: geminiMdPath };
  }
  const nextContent = removeFencedBlock(existing);
  if (nextContent === existing) {
    return { mode: normalizedMode, changed: false, path: geminiMdPath };
  }
  atomicWriteFile(geminiMdPath, nextContent);
  return { mode: normalizedMode, changed: true, path: geminiMdPath };
}

module.exports = {
  RULE_START,
  RULE_END,
  ANTIGRAVITY_1X_RULE_BLOCK,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};
