'use strict';
// Shared by every propellerhead hook: levels, persona (danny|dani), per-session state,
// unified $CREW_CONFIG_DIR helper, token budgeting, guard telemetry counters, hook I/O.
// Zero dependencies, no network, writes only its own state files.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  CORE_PERSONA_PRIORITIES,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  RESERVED_PERSONA_IDS,
  getHomeDir,
  resolveCrewConfigDir,
  validatePersonaDescriptor,
  loadRegistryPersonas,
  getRegisteredPersonas,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
  detectHarness,
} = require('./ensemble');

const LEVELS = ['lite', 'full', 'paranoid'];
const DEFAULT_LEVEL = 'full';
const PERSONAS = ['danny', 'dani'];
const DEFAULT_PERSONA = 'danny';

function normalizeLevel(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'ultra') return 'paranoid';
  return v === 'off' || LEVELS.includes(v) ? v : null;
}

function normalizePersona(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'danny' || v === 'daniel') return 'danny';
  if (v === 'dani' || v === 'daniella') return 'dani';
  return null;
}

function personaLabel(persona) {
  return normalizePersona(persona) === 'dani' ? 'Decomp Dani (Daniella)' : 'Decomp Danny (Daniel)';
}

function configBase(env = process.env) {
  const safeEnv = env || process.env;
  return safeEnv.XDG_CONFIG_HOME || path.join(getHomeDir(safeEnv), '.config');
}

function crewConfigDir(env = process.env) {
  return resolveCrewConfigDir(env);
}

function claudeDir(env = process.env) {
  const safeEnv = env || process.env;
  const raw = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' ? safeEnv.CLAUDE_CONFIG_DIR.trim() : '';
  return raw ? path.resolve(raw) : path.join(getHomeDir(safeEnv), '.claude');
}

function claudeDirs(env = process.env) {
  const safeEnv = env || process.env;
  const active = claudeDir(safeEnv);
  const defaultRoot = path.resolve(path.join(getHomeDir(safeEnv), '.claude'));
  return active !== defaultRoot ? [active, defaultRoot] : [active];
}

function telemetryDir(env = process.env) {
  return path.join(configBase(env), 'propellerhead', 'telemetry');
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  assertNoAncestorSymlinks(filePath, 'state file');
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomicNoFollow(filePath, content, 'state file', mode);
}

function readJsonObjectSafe(filePath, maxBytes = 256 * 1024, label = 'json file') {
  try {
    const st = assertNotSymlinkIfExists(filePath, label);
    if (!st) return null;
    const raw = readRegularFileBounded(filePath, maxBytes, label);
    return parseJsonPlainObject(raw, label);
  } catch {
    return null;
  }
}

function estimateTokens(text) {
  const str = String(text || '');
  if (!str) return 0;
  return Math.ceil(Buffer.byteLength(str, 'utf8') / 4);
}

function truncateToTokenBudget(text, maxTokens = 800) {
  const str = String(text || '');
  const limit = Math.max(1, Number(maxTokens) || 800);
  const maxChars = limit * 4;
  if (str.length <= maxChars) return str;
  const cut = str.slice(0, Math.max(0, maxChars - 3)).trimEnd();
  return cut + '...';
}

// PROPELLERHEAD_LEVEL beats the config file; anything unreadable falls back to full.
function defaultLevel(env = process.env) {
  const fromEnv = normalizeLevel(env.PROPELLERHEAD_LEVEL);
  if (fromEnv) return fromEnv;
  const cfg = readJsonObjectSafe(path.join(configBase(env), 'propellerhead', 'config.json'), 256 * 1024, 'config.json');
  return (cfg && normalizeLevel(cfg.defaultLevel)) || DEFAULT_LEVEL;
}

function defaultPersona(env = process.env) {
  const fromEnv = normalizePersona(env.PROPELLERHEAD_PERSONA);
  if (fromEnv) return fromEnv;
  const cfg = readJsonObjectSafe(path.join(configBase(env), 'propellerhead', 'config.json'), 256 * 1024, 'config.json');
  return (cfg && normalizePersona(cfg.defaultPersona)) || DEFAULT_PERSONA;
}

// One file per session, so parallel agents in the same project (Maestro, worktrees)
// never flip each other's level. Session ids are hashed: never used as a path.
function stateDir(env = process.env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return env.PROPELLERHEAD_STATE_DIR || path.join(os.tmpdir(), `propellerhead-${uid}`);
}

function statePath(sessionId, env = process.env) {
  if (!sessionId) return null;
  const key = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
  return path.join(stateDir(env), key);
}

function readLevel(sessionId, env = process.env) {
  const file = statePath(sessionId, env);
  if (file) {
    try {
      const st = assertNotSymlinkIfExists(file, 'session state');
      if (st) {
        const v = normalizeLevel(readRegularFileBounded(file, 1024, 'session state', stateDir(env)));
        if (v) return v;
      }
    } catch { /* no state yet */ }
  }
  return defaultLevel(env);
}

function writeLevel(sessionId, level, env = process.env) {
  const file = statePath(sessionId, env);
  if (file) {
    atomicWriteFile(file, level, 0o600);
  }
  try {
    const dir = stateDir(env);
    assertNoAncestorSymlinks(dir, 'stateDir');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(path.join(dir, '.propellerhead-active'), level, 0o600);
  } catch { /* best-effort */ }
}

// Local-only security telemetry counter for PreToolUse guard blocks (never records secret values).
function guardStatsPath(env = process.env) {
  return path.join(stateDir(env), 'guard-stats.json');
}

function recordGuardBlock(sessionId, kind, cwd = process.cwd(), env = process.env) {
  try {
    const file = guardStatsPath(env);
    assertNoAncestorSymlinks(file, 'guard-stats.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const parsed = readJsonObjectSafe(file, 1024 * 1024, 'guard-stats.json');
    const data = parsed || { total: 0, sessions: {}, projects: {} };
    if (!data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) {
      data.sessions = {};
    }
    if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) {
      data.projects = {};
    }
    data.total = (Number(data.total) || 0) + 1;
    const sid = String(sessionId || 'default');
    const proj = path.basename(path.resolve(cwd || process.cwd())) || 'default';
    data.sessions[sid] = (Number(data.sessions[sid]) || 0) + 1;
    if (!data.projects[proj] || typeof data.projects[proj] !== 'object' || Array.isArray(data.projects[proj])) {
      data.projects[proj] = { blocks: 0, byKind: {} };
    }
    if (!data.projects[proj].byKind || typeof data.projects[proj].byKind !== 'object' || Array.isArray(data.projects[proj].byKind)) {
      data.projects[proj].byKind = {};
    }
    data.projects[proj].blocks = (Number(data.projects[proj].blocks) || 0) + 1;
    data.projects[proj].byKind[kind] = (Number(data.projects[proj].byKind[kind]) || 0) + 1;
    atomicWriteFile(file, JSON.stringify(data), 0o600);
  } catch { /* best-effort */ }
}

function readGuardStats(env = process.env) {
  const parsed = readJsonObjectSafe(guardStatsPath(env), 1024 * 1024, 'guard-stats.json');
  if (!parsed) return { total: 0, sessions: {}, projects: {} };
  return {
    total: Number(parsed.total) || 0,
    sessions: parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions) ? parsed.sessions : {},
    projects: parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects) ? parsed.projects : {},
  };
}

// Hooks get one JSON object on stdin. Never hang the session on a stuck pipe or unbounded payload.
const MAX_INPUT = 4 * 1024 * 1024;

function readInput(timeoutMs = 1000) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(raw.replace(/^\uFEFF/, '') || '{}')); } catch { resolve({}); }
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      if (raw.length < MAX_INPUT) raw += c.slice(0, MAX_INPUT - raw.length);
      if (raw.length >= MAX_INPUT) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    setTimeout(finish, timeoutMs).unref();
  });
}

function emitContext(event, text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

function emitDeny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
}

const SKILL = path.join(__dirname, '..', 'skills', 'propellerhead', 'SKILL.md');

// The ruleset is the propellerhead skill body, so /propellerhead and the hooks never drift apart.
function rules(level, persona = DEFAULT_PERSONA) {
  let body;
  try {
    body = readRegularFileBounded(SKILL, 256 * 1024, 'SKILL.md', path.resolve(__dirname, '..'))
      .replace(/\r\n/g, '\n')
      .replace(/^---[\s\S]*?---\s*/, '');
  } catch {
    body = 'Slice every feature into an atomic, conflict-free dependency DAG with pre-mortem defenses; strip every bug and incident down to its root state transition, banned symptom trap, sibling variants, and permanent invariant.';
  }
  const label = personaLabel(persona);
  return `PROPELLERHEAD MODE ACTIVE (${label}), level: ${level}. Switch: /propellerhead|/danny|/decomp lite|full|paranoid|off.\n\n${body.trim()}`;
}

module.exports = {
  LEVELS,
  DEFAULT_LEVEL,
  PERSONAS,
  DEFAULT_PERSONA,
  normalizeLevel,
  normalizePersona,
  personaLabel,
  defaultLevel,
  defaultPersona,
  stateDir,
  statePath,
  readLevel,
  writeLevel,
  configBase,
  crewConfigDir,
  resolveCrewConfigDir,
  claudeDir,
  claudeDirs,
  telemetryDir,
  atomicWriteFile,
  estimateTokens,
  truncateToTokenBudget,
  recordGuardBlock,
  readGuardStats,
  readInput,
  emitContext,
  emitDeny,
  rules,
  CORE_PERSONA_PRIORITIES,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  RESERVED_PERSONA_IDS,
  getHomeDir,
  validatePersonaDescriptor,
  loadRegistryPersonas,
  getRegisteredPersonas,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
  detectHarness,
};
