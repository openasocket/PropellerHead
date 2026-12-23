#!/usr/bin/env node
'use strict';

const { migrateCodexConfig } = require('./codex-config');
// Cross-platform (Windows, macOS, Linux) auto-discovery installer & updater for PropellerHead.
// Finds all installed local AI coding agent harnesses compatible with PropellerHead (Claude Code,
// Codex, GitHub Copilot CLI, Grok CLI, Antigravity CLI, Gemini CLI, Pi, Oh My Pi, OpenCode,
// Kilo Code), updates their plugins/caches to the current PropellerHead release, and atomically
// registers PropellerHead's drop-in presence descriptor in $CREW_CONFIG_DIR/registry/personas/.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
  appendLineNoFollow,
  copyTreeSafe,
  copyFileSafe,
} = require('../lib/fs-safe');
const { syncCursorHarness, mergeCursorHooksJson } = require('./cursor-sync');
const {
  resolveCrewConfigDir,
  validatePersonaDescriptor,
  MAX_PERSONA_DESCRIPTOR_BYTES,
} = require('../hooks/ensemble');
const {
  normalizeToolingMode,
  resolveToolingIntegrationOptions,
  persistStandaloneToolingConfig,
} = require('../hooks/tooling');
const {
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');

const ROOT = path.resolve(__dirname, '..');
const REPO_SLUG = 'openasocket/PropellerHead';
const REPO_URL = 'https://github.com/openasocket/PropellerHead';
const REPO_GIT_URL = 'https://github.com/openasocket/PropellerHead.git';
const MAX_PRESENCE_LINE_BYTES = 4096;
const CLAUDE_BRIDGE_START = '<!-- crew-claude-bridge:start -->';
const CLAUDE_BRIDGE_END = '<!-- crew-claude-bridge:end -->';
const CLAUDE_DEFAULT_IMPORT_LINE = '@~/.claude/CLAUDE.md';
const MAX_CLAUDE_MD_BYTES = 256 * 1024;

const CANONICAL_HARNESSES = Object.freeze([
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
]);
const SUPPORTED_HARNESSES = Object.freeze([...CANONICAL_HARNESSES, 'cursor']);
const SUPPORTED_HARNESS_SET = new Set(SUPPORTED_HARNESSES);

const HARNESS_DISPLAY_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  copilot: 'GitHub Copilot CLI',
  grok: 'Grok CLI',
  antigravity: 'Antigravity CLI',
  gemini: 'Gemini CLI',
  pi: 'Pi / Oh My Pi',
  opencode: 'OpenCode / Kilo',
  cursor: 'Cursor',
});

function parseHarnessValue(raw, flagName = '--harness') {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid ${flagName}: expected non-empty harness ID(s) from: ${SUPPORTED_HARNESSES.join(', ')}`);
  }
  const parts = raw.split(',');
  const out = [];
  for (const part of parts) {
    const id = part.trim().toLowerCase();
    if (!id) {
      throw new Error(`Invalid ${flagName}: empty harness ID in "${raw}". Allowed: ${SUPPORTED_HARNESSES.join(', ')}`);
    }
    if (!SUPPORTED_HARNESS_SET.has(id)) {
      throw new Error(`Invalid ${flagName}: unsupported harness "${id}". Allowed: ${SUPPORTED_HARNESSES.join(', ')}`);
    }
    out.push(id);
  }
  return out;
}

function normalizeSelectedHarnesses(harnesses) {
  if (harnesses === undefined || harnesses === null) return null;
  if (typeof harnesses === 'string') {
    return [...new Set(parseHarnessValue(harnesses, '--harness'))];
  }
  if (Array.isArray(harnesses)) {
    if (harnesses.length === 0) {
      throw new Error(`Invalid --harness: expected at least one harness from: ${SUPPORTED_HARNESSES.join(', ')}`);
    }
    const deduped = new Set();
    for (const item of harnesses) {
      for (const id of parseHarnessValue(item, '--harness')) {
        deduped.add(id);
      }
    }
    return [...deduped];
  }
  throw new Error(`Invalid --harness: expected string or array of harness IDs from: ${SUPPORTED_HARNESSES.join(', ')}`);
}

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'INSTALL.md',
  'SPEC.md',
  'CREW_PROTOCOL.md',
  'crew-persona.json',
  'package.json',
  'plugin.json',
  'gemini-extension.json',
  '.claude-plugin',
  '.cursor-plugin',
  'rules',
  '.codex-plugin',
  '.crew/sparks.example.yaml',
  '.github/copilot-instructions.md',
  '.github/plugin',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'lib',
  'engine',
  'assets/badge.svg',
  'assets/seal.svg',
  'assets/favicon.ico',
];

const SAFE_WIN_PATHEXT = new Set(['.exe', '.cmd', '.bat']);
const DANGEROUS_GIT_ENV_VARS = [
  'NODE_OPTIONS',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_EXEC_PATH',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
];
const GIT_SAFE_CONFIG_ARGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
];

function readCurrentVersion() {
  const raw = readRegularFileBounded(path.join(ROOT, 'package.json'), 1024 * 1024, 'package.json', ROOT);
  const parsed = parseJsonPlainObject(raw, 'package.json');
  return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.2.5';
}

function getHomeDir(env = process.env) {
  return (env && (env.HOME || env.USERPROFILE)) || os.homedir();
}

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOOLING_KEYS = new Set(['engine', 'graphTool', 'toolInstaller', 'datasets', 'foundryBuiltins']);
const SAFE_TOOLING_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const CANONICAL_DROPIN_DESCRIPTOR_FIELDS = Object.freeze([
  'schemaVersion',
  'id',
  'handle',
  'version',
  'kind',
  'squad',
  'pipelinePriority',
  'storeFile',
  'wireEnvelope',
  'alterEgos',
  'themePosture',
  'gates',
  'pushbackDomain',
  'skills',
  'memoryNamespace',
  'enclaveAware',
  'installerScript',
]);

function validateToolingPathEntry(val, fieldLabel, rootDir = null, options = {}) {
  const expectDirectory = Boolean(options && options.expectDirectory);
  if (typeof val !== 'string' || val.length === 0 || val !== val.trim()) {
    throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must be a non-empty relative repo-contained path`);
  }
  if (
    /[\0\x01-\x1f\x7f]/.test(val) ||
    val.startsWith('/') ||
    val.startsWith('\\') ||
    val.startsWith('~') ||
    path.isAbsolute(val) ||
    /^[A-Za-z]:/.test(val) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(val) ||
    val.split(/[\\/]/).some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must be a relative repo-contained path`);
  }
  if (rootDir) {
    const resolvedRoot = path.resolve(rootDir);
    const resolved = path.resolve(resolvedRoot, val);
    const rel = path.relative(resolvedRoot, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must be a relative repo-contained path`);
    }
    assertNoAncestorSymlinks(resolved, `tooling.${fieldLabel}`, resolvedRoot);
    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" target does not exist: ${val}`);
    }
    if (expectDirectory) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must be a non-symlink directory: ${val}`);
      }
    } else if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must be a regular non-symlink file: ${val}`);
    }
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolved);
    if (!realTarget.startsWith(realRoot + path.sep)) {
      throw new Error(`Invalid crew-persona.json: "tooling.${fieldLabel}" must remain within repo root`);
    }
  }
}

function validateOptionalToolingMetadata(tooling, rootDir = null) {
  if (!tooling || typeof tooling !== 'object' || Array.isArray(tooling)) {
    throw new Error('Invalid crew-persona.json: "tooling" must be a JSON object');
  }
  for (const key of Object.keys(tooling)) {
    if (DANGEROUS_OBJECT_KEYS.has(key) || !ALLOWED_TOOLING_KEYS.has(key)) {
      throw new Error(`Invalid crew-persona.json: unknown or forbidden "tooling.${key}" field`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(tooling, 'engine') && tooling.engine !== undefined) {
    if (Array.isArray(tooling.engine)) {
      if (tooling.engine.length === 0) {
        throw new Error('Invalid crew-persona.json: "tooling.engine" array must not be empty');
      }
      const seenEngines = new Set();
      for (let i = 0; i < tooling.engine.length; i += 1) {
        const entry = tooling.engine[i];
        validateToolingPathEntry(entry, `engine[${i}]`, rootDir);
        if (seenEngines.has(entry)) {
          throw new Error(`Invalid crew-persona.json: duplicate entry in "tooling.engine": ${entry}`);
        }
        seenEngines.add(entry);
      }
    } else {
      validateToolingPathEntry(tooling.engine, 'engine', rootDir);
    }
  }
  if (Object.prototype.hasOwnProperty.call(tooling, 'graphTool') && tooling.graphTool !== undefined) {
    const gt = tooling.graphTool;
    if (
      typeof gt !== 'string' ||
      gt.length === 0 ||
      gt !== gt.trim() ||
      /[\0\x01-\x1f\x7f/\\:]/.test(gt) ||
      gt.includes('..') ||
      !SAFE_TOOLING_ID_RE.test(gt)
    ) {
      throw new Error('Invalid crew-persona.json: "tooling.graphTool" must be a clean tool identifier');
    }
  }
  if (Object.prototype.hasOwnProperty.call(tooling, 'toolInstaller') && tooling.toolInstaller !== undefined) {
    validateToolingPathEntry(tooling.toolInstaller, 'toolInstaller', rootDir);
  }
  for (const listField of ['datasets', 'foundryBuiltins']) {
    if (!Object.prototype.hasOwnProperty.call(tooling, listField) || tooling[listField] === undefined) continue;
    const arr = tooling[listField];
    if (!Array.isArray(arr)) {
      throw new Error(`Invalid crew-persona.json: "tooling.${listField}" must be an array`);
    }
    for (let i = 0; i < arr.length; i += 1) {
      const entry = arr[i];
      if (
        typeof entry !== 'string' ||
        entry !== entry.trim() ||
        !SAFE_TOOLING_ID_RE.test(entry) ||
        entry.includes('..')
      ) {
        throw new Error(`Invalid crew-persona.json: "tooling.${listField}[${i}]" must be a clean identifier`);
      }
    }
  }
}

function loadAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  const raw = readRegularFileBounded(manifestPath, MAX_PERSONA_DESCRIPTOR_BYTES, 'crew-persona.json', rootDir);
  const parsed = parseJsonPlainObject(raw, 'crew-persona.json');
  for (const key of Object.keys(parsed)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) {
      throw new Error(`Invalid crew-persona.json: forbidden key "${key}"`);
    }
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`crew-persona.json schemaVersion must be 1 (got ${parsed.schemaVersion})`);
  }
  const check = validatePersonaDescriptor(parsed, raw);
  if (!check.ok) {
    throw new Error(`Invalid crew-persona.json: ${check.reason}`);
  }
  if (parsed.tooling !== undefined) {
    validateOptionalToolingMetadata(parsed.tooling, rootDir);
  }
  return { raw, manifest: parsed, normalized: check.descriptor };
}

// Atomically registers ONLY PropellerHead's drop-in descriptor in `$CREW_CONFIG_DIR/registry/personas/propellerhead.json`
// and appends a single `<4096B` LF-only presence event to `$CREW_CONFIG_DIR/registry/presence.jsonl`.
// On `--dry-run`, logs target paths cleanly without creating directories or writing files.
function registerCrewPresence(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const rootDir = options.rootDir || ROOT;

  const { manifest } = loadAndValidatePersonaManifest(rootDir);
  const crewDir = resolveCrewConfigDir(env);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const targetPath = path.join(personasDir, `${manifest.id}.json`);
  const presencePath = path.join(registryDir, 'presence.jsonl');

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      registered: false,
      id: manifest.id,
      version: manifest.version,
      targetPath,
      presencePath,
      action: `would register ${manifest.id} -> ${targetPath}`,
    };
  }

  for (const checkDir of [registryDir, personasDir]) {
    if (fs.existsSync(checkDir) && fs.lstatSync(checkDir).isSymbolicLink()) {
      throw new Error(`Refusing to write into symlinked registry directory: ${checkDir}`);
    }
  }
  assertNoAncestorSymlinks(targetPath, 'persona descriptor', crewDir);
  assertNoAncestorSymlinks(presencePath, 'presence log', crewDir);
  fs.mkdirSync(personasDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlinked persona descriptor: ${targetPath}`);
  }
  if (fs.existsSync(presencePath) && fs.lstatSync(presencePath).isSymbolicLink()) {
    throw new Error(`Refusing to append to symlinked presence log: ${presencePath}`);
  }

  // Atomic tmp + rename write of ONLY our own persona descriptor
  // Allowlist canonical descriptor fields (omitting installerTargets and tooling) so Rust #[serde(deny_unknown_fields)] accepts the drop-in JSON.
  const dropInDescriptor = {};
  for (const key of CANONICAL_DROPIN_DESCRIPTOR_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(manifest, key) && manifest[key] !== undefined) {
      dropInDescriptor[key] = manifest[key];
    }
  }
  const serialized = JSON.stringify(dropInDescriptor, null, 2) + '\n';
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSONA_DESCRIPTOR_BYTES) {
    throw new Error(`Serialized descriptor exceeds ${MAX_PERSONA_DESCRIPTOR_BYTES} bytes`);
  }
  writeAtomicNoFollow(targetPath, serialized, 'persona descriptor', 0o600, crewDir);

  // Append one <4096B LF-only JSONL presence event
  const presenceEvent = {
    tsIso: new Date().toISOString(),
    event: 'installed',
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
  };
  const presenceLine = JSON.stringify(presenceEvent).replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(presenceLine, 'utf8') >= MAX_PRESENCE_LINE_BYTES) {
    throw new Error(`Presence event exceeds < ${MAX_PRESENCE_LINE_BYTES} UTF-8 bytes`);
  }
  appendLineNoFollow(presencePath, presenceLine, 'presence log', 0o600, crewDir);

  return {
    ok: true,
    dryRun: false,
    registered: true,
    id: manifest.id,
    version: manifest.version,
    targetPath,
    presencePath,
    action: `registered ${manifest.id} -> ${targetPath}`,
  };
}

function validateWindowsCmdPath(value, label = 'path') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Invalid Windows cmd ${label}: must be a non-empty string`);
  }
  if (/["\r\n\0%/&|<>^!]|\\$/.test(value)) {
    throw new Error(`Invalid Windows cmd ${label}: contains unsafe characters`);
  }
  return value;
}

function validateWindowsCmdArg(value, label = 'arg') {
  if (typeof value !== 'string') {
    throw new Error(`Invalid Windows cmd ${label}: must be a string`);
  }
  if (/["\r\n\0%&|<>^!]|\\$/.test(value)) {
    throw new Error(`Invalid Windows cmd ${label}: contains unsafe characters`);
  }
  return value;
}

function formatWindowsCmdShim(scriptPath) {
  validateWindowsCmdPath(scriptPath, 'scriptPath');
  return `@echo off\r\nnode "${scriptPath}" %*\r\n`;
}

function findBinaryOnPath(binaryName, env = process.env) {
  const safeEnv = env || process.env;
  if (Object.prototype.hasOwnProperty.call(safeEnv, 'PATH') && String(safeEnv.PATH || '').trim() === '') {
    return null;
  }
  const isWin = process.platform === 'win32';
  const home = getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = (safeEnv.PATH || '').split(pathSep).filter(Boolean);
  const extraDirs = isWin
    ? [
        path.join(home, '.grok', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, 'AppData', 'Local', 'Programs'),
      ]
    : [
        path.join(home, '.grok', 'bin'),
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const searchDirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin
    ? (safeEnv.PATHEXT
        ? String(safeEnv.PATHEXT)
            .split(';')
            .map((e) => e.trim())
            .filter((e) => e && SAFE_WIN_PATHEXT.has(e.toLowerCase()))
        : ['.exe', '.cmd', '.bat'])
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function resolveWindowsCliInvocation(binPath, args, env = process.env) {
  if (process.platform !== 'win32') {
    return { binary: binPath, args };
  }
  const cleaned = String(binPath).replace(/(?<![.\s])[.\s]+$/, '');
  if (/\.ps1$/i.test(cleaned)) {
    throw new Error('Refusing direct .ps1 execution without safe pwsh launcher');
  }
  if (!/\.(cmd|bat)$/i.test(cleaned)) {
    return { binary: binPath, args };
  }
  const siblingPs1 = `${cleaned.slice(0, -4)}.ps1`;
  let siblingStat = null;
  try {
    siblingStat = fs.lstatSync(siblingPs1);
  } catch {
    siblingStat = null;
  }
  if (!siblingStat) {
    throw new Error(`Refusing Windows .cmd/.bat shim execution without sibling .ps1 script: ${binPath}`);
  }
  assertNoAncestorSymlinks(siblingPs1, 'sibling .ps1 script');
  if (siblingStat.isSymbolicLink() || !siblingStat.isFile()) {
    throw new Error(`Refusing unsafe sibling .ps1 script: ${siblingPs1}`);
  }
  const safePathEnv = {
    ...(env || process.env),
    PATHEXT: '.EXE',
  };
  const pwsh = findBinaryOnPath('pwsh', safePathEnv) || findBinaryOnPath('powershell', safePathEnv);
  if (!pwsh || /\.(cmd|bat|ps1)$/i.test(pwsh)) {
    throw new Error('Refusing Windows .ps1 execution: neither pwsh.exe nor powershell.exe found on PATH');
  }
  return {
    binary: pwsh,
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, ...args],
  };
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 25000, cwd = ROOT) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  let invocation;
  try {
    invocation = resolveWindowsCliInvocation(binPath, args, env);
  } catch (err) {
    return {
      ok: false,
      status: -1,
      stdout: '',
      stderr: err && err.message ? err.message : String(err),
    };
  }
  const res = spawnSync(invocation.binary, invocation.args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function buildSafeGitEnv(env = process.env) {
  const safeEnv = { ...(env || process.env) };
  for (const key of DANGEROUS_GIT_ENV_VARS) {
    delete safeEnv[key];
  }
  safeEnv.GIT_TERMINAL_PROMPT = '0';
  return safeEnv;
}

function maybeAutoPullRepo(repoDir = ROOT, env = process.env, options = {}) {
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    return { attempted: false, pulled: false, skipped: true, reason: 'not-a-git-repo', error: null };
  }
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin) {
    return { attempted: false, pulled: false, skipped: true, reason: 'git-not-found', error: null };
  }
  const safeEnv = buildSafeGitEnv(env);
  const runGit = (gitArgs, timeoutMs = 5000) =>
    runCliSafe(gitBin, [...GIT_SAFE_CONFIG_ARGS, ...gitArgs], safeEnv, timeoutMs, repoDir);

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRes.ok || branchRes.stdout !== 'main') {
    return {
      attempted: false,
      pulled: false,
      skipped: true,
      reason: branchRes.ok ? `non-main-branch:${branchRes.stdout}` : 'branch-check-failed',
      error: branchRes.ok ? null : branchRes.stderr || `exit ${branchRes.status}`,
    };
  }

  const remoteRes = runGit(['remote', 'get-url', 'origin']);
  if (!remoteRes.ok || !remoteRes.stdout) {
    return {
      attempted: false,
      pulled: false,
      skipped: true,
      reason: 'missing-origin-remote',
      error: remoteRes.stderr || null,
    };
  }

  const statusRes = runGit(['status', '--porcelain']);
  if (!statusRes.ok || statusRes.stdout !== '') {
    return {
      attempted: false,
      pulled: false,
      skipped: true,
      reason: statusRes.ok ? 'dirty-working-tree' : 'status-check-failed',
      error: statusRes.ok ? null : statusRes.stderr || `exit ${statusRes.status}`,
    };
  }

  const pullTimeout = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 15000;
  const pullRes = runGit(['pull', '--ff-only', 'origin', 'main', '--tags'], pullTimeout);
  if (!pullRes.ok) {
    return {
      attempted: true,
      pulled: false,
      skipped: false,
      reason: 'pull-failed',
      error: pullRes.stderr || pullRes.stdout || `exit ${pullRes.status}`,
    };
  }
  return { attempted: true, pulled: true, skipped: false, reason: null, error: null };
}

function copyTreeFiltered(srcDir, destDir, stopDir = null) {
  assertNoAncestorSymlinks(destDir, 'install target', stopDir);
  assertNoSymlinksInTree(destDir, 'install target');
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    copyTreeSafe(srcPath, destPath, `install item ${item}`, stopDir);
  }
}

function getLatestCommitSha(env = process.env) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin) return '';
  const res = runCliSafe(gitBin, [...GIT_SAFE_CONFIG_ARGS, 'rev-parse', 'HEAD'], buildSafeGitEnv(env), 5000, ROOT);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function skipHorizontalWs(text, pos) {
  let p = pos;
  while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1;
  return p;
}

function advanceNewline(text, pos) {
  if (pos >= text.length) return pos;
  if (text[pos] === '\r' && text[pos + 1] === '\n') return pos + 2;
  if (text[pos] === '\r' || text[pos] === '\n') return pos + 1;
  return pos;
}

function advancePastLine(text, pos) {
  let p = pos;
  while (p < text.length && text[p] !== '\r' && text[p] !== '\n') p += 1;
  return advanceNewline(text, p);
}

function skipTomlArrayWsAndComments(text, pos) {
  let p = pos;
  while (p < text.length) {
    const ch = text[p];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      p += 1;
      continue;
    }
    if (ch === '#') {
      p = advancePastLine(text, p);
      continue;
    }
    break;
  }
  return p;
}

function parseTomlSingleLineString(text, pos, label) {
  const quote = text[pos];
  let p = pos + 1;
  if (quote === "'") {
    while (p < text.length) {
      const ch = text[p];
      if (ch === '\r' || ch === '\n') {
        throw new Error(`Invalid Grok config.toml: unclosed literal string in ${label}`);
      }
      if (ch === "'") {
        return { value: text.slice(pos + 1, p), nextPos: p + 1 };
      }
      p += 1;
    }
    throw new Error(`Invalid Grok config.toml: unclosed literal string in ${label}`);
  }

  let out = '';
  while (p < text.length) {
    const ch = text[p];
    if (ch === '\r' || ch === '\n') {
      throw new Error(`Invalid Grok config.toml: unclosed basic string in ${label}`);
    }
    if (ch === '"') {
      return { value: out, nextPos: p + 1 };
    }
    if (ch === '\\') {
      p += 1;
      if (p >= text.length || text[p] === '\r' || text[p] === '\n') {
        throw new Error(`Invalid Grok config.toml: invalid escape in ${label}`);
      }
      const esc = text[p];
      p += 1;
      if (esc === '"' || esc === '\\') out += esc;
      else if (esc === 'b') out += '\b';
      else if (esc === 'f') out += '\f';
      else if (esc === 'n') out += '\n';
      else if (esc === 'r') out += '\r';
      else if (esc === 't') out += '\t';
      else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(p, p + 4))) {
        out += String.fromCodePoint(parseInt(text.slice(p, p + 4), 16));
        p += 4;
      } else if (esc === 'U' && /^[0-9a-fA-F]{8}$/.test(text.slice(p, p + 8))) {
        out += String.fromCodePoint(parseInt(text.slice(p, p + 8), 16));
        p += 8;
      } else {
        throw new Error(`Invalid Grok config.toml: unsupported escape \\${esc} in ${label}`);
      }
      continue;
    }
    out += ch;
    p += 1;
  }
  throw new Error(`Invalid Grok config.toml: unclosed basic string in ${label}`);
}

function skipTomlMultilineOrSingleString(text, pos) {
  const quote = text[pos];
  if (text.slice(pos, pos + 3) === quote.repeat(3)) {
    const delim = quote.repeat(3);
    let p = pos + 3;
    while (p < text.length) {
      if (quote === '"' && text[p] === '\\') {
        p += 2;
        continue;
      }
      if (text.slice(p, p + 3) === delim) {
        return p + 3;
      }
      p += 1;
    }
    return text.length;
  }
  let p = pos + 1;
  while (p < text.length) {
    if (quote === '"' && text[p] === '\\') {
      p += 2;
      continue;
    }
    if (text[p] === quote || text[p] === '\r' || text[p] === '\n') {
      return text[p] === quote ? p + 1 : p;
    }
    p += 1;
  }
  return text.length;
}

function skipGenericTomlStatement(text, pos) {
  let p = pos;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (p < text.length) {
    const ch = text[p];
    if (ch === '"' || ch === "'") {
      p = skipTomlMultilineOrSingleString(text, p);
      continue;
    }
    if (ch === '#') {
      while (p < text.length && text[p] !== '\r' && text[p] !== '\n') p += 1;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if ((ch === '\r' || ch === '\n') && bracketDepth === 0 && braceDepth === 0) {
      return advanceNewline(text, p);
    }
    p += 1;
  }
  return p;
}

function parseTableHeaderLine(text, pos) {
  const isArrayTable = text[pos + 1] === '[';
  let p = pos + (isArrayTable ? 2 : 1);
  const nameStart = p;
  while (p < text.length && text[p] !== '\r' && text[p] !== '\n') {
    const ch = text[p];
    if (ch === '"' || ch === "'") {
      p = skipTomlMultilineOrSingleString(text, p);
      continue;
    }
    if (ch === ']') {
      const inner = text.slice(nameStart, p).trim();
      if (isArrayTable) {
        if (text[p + 1] !== ']') {
          p += 1;
          continue;
        }
        p += 2;
      } else {
        p += 1;
      }
      const after = skipHorizontalWs(text, p);
      if (after < text.length && text[after] !== '\r' && text[after] !== '\n' && text[after] !== '#') {
        return null;
      }
      return {
        isArrayTable,
        name: inner,
        nextPos: advancePastLine(text, after),
      };
    }
    p += 1;
  }
  return null;
}

function parseTomlEnabledArray(text, valStart, collected) {
  if (valStart >= text.length || text[valStart] !== '[') {
    throw new Error('Invalid Grok config.toml: [plugins].enabled must be a TOML array');
  }
  let cur = valStart + 1;
  while (true) {
    cur = skipTomlArrayWsAndComments(text, cur);
    if (cur >= text.length) {
      throw new Error('Invalid Grok config.toml: unclosed [plugins].enabled array');
    }
    if (text[cur] === ']') {
      cur += 1;
      break;
    }
    if (text[cur] !== '"' && text[cur] !== "'") {
      throw new Error('Invalid Grok config.toml: [plugins].enabled array items must be quoted strings');
    }
    const strRes = parseTomlSingleLineString(text, cur, '[plugins].enabled');
    const clean = strRes.value.trim();
    if (!clean || /[\r\n\0]/.test(clean)) {
      throw new Error('Invalid Grok config.toml: [plugins].enabled items must be non-empty plugin IDs');
    }
    collected.add(clean);
    cur = strRes.nextPos;

    cur = skipTomlArrayWsAndComments(text, cur);
    if (cur >= text.length) {
      throw new Error('Invalid Grok config.toml: unclosed [plugins].enabled array');
    }
    if (text[cur] === ',') {
      cur += 1;
      continue;
    }
    if (text[cur] === ']') {
      cur += 1;
      break;
    }
    throw new Error('Invalid Grok config.toml: expected "," or "]" in [plugins].enabled array');
  }

  const after = skipHorizontalWs(text, cur);
  if (after < text.length && text[after] !== '\r' && text[after] !== '\n' && text[after] !== '#') {
    throw new Error('Invalid Grok config.toml: unexpected trailing token after [plugins].enabled array');
  }
  return {
    bracketEnd: cur,
    lineEndWithNl: advancePastLine(text, after),
  };
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId) {
  const text = String(tomlContent || '');
  if (!/^[a-z0-9-]+$/.test(String(pluginId || ''))) {
    throw new Error(`Invalid Grok plugin ID "${pluginId}"`);
  }

  let pos = 0;
  let inPlugins = false;
  let pluginsSectionSeen = false;
  let pluginsInsertPos = -1;
  const collected = new Set();
  const enabledSpans = [];

  while (pos < text.length) {
    const lineStart = pos;
    const p = skipHorizontalWs(text, pos);
    if (p >= text.length) break;
    if (text[p] === '\r' || text[p] === '\n') {
      pos = advanceNewline(text, p);
      continue;
    }
    if (text[p] === '#') {
      pos = advancePastLine(text, p);
      continue;
    }
    if (text[p] === '[') {
      const hdr = parseTableHeaderLine(text, p);
      if (hdr) {
        const isPlugins = !hdr.isArrayTable && hdr.name === 'plugins';
        if (inPlugins && !isPlugins && pluginsInsertPos === -1) {
          pluginsInsertPos = lineStart;
        }
        inPlugins = isPlugins;
        if (isPlugins) pluginsSectionSeen = true;
        pos = hdr.nextPos;
        continue;
      }
    }

    if (inPlugins) {
      let keyName = null;
      let afterKey = p;
      if (text[p] === '"' || text[p] === "'") {
        const keyStr = parseTomlSingleLineString(text, p, '[plugins] key');
        keyName = keyStr.value;
        afterKey = keyStr.nextPos;
      } else {
        const keyMatch = /^[A-Za-z0-9_-]+/.exec(text.slice(p));
        if (keyMatch) {
          keyName = keyMatch[0];
          afterKey = p + keyName.length;
        }
      }
      const eqPos = skipHorizontalWs(text, afterKey);
      if (keyName === 'enabled' && text[eqPos] === '=') {
        const valStart = skipHorizontalWs(text, eqPos + 1);
        const parsedArr = parseTomlEnabledArray(text, valStart, collected);
        enabledSpans.push({
          lineStart,
          stmtStart: p,
          bracketEnd: parsedArr.bracketEnd,
          lineEndWithNl: parsedArr.lineEndWithNl,
        });
        pos = parsedArr.lineEndWithNl;
        continue;
      }
    }

    pos = skipGenericTomlStatement(text, p);
  }

  collected.add(pluginId);
  const formattedArray = `enabled = [${[...collected].map((item) => JSON.stringify(item)).join(', ')}]`;

  if (!pluginsSectionSeen) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return (text ? text.trimEnd() + `${eol}${eol}` : '') + `[plugins]${eol}${formattedArray}${eol}`;
  }

  if (enabledSpans.length === 0) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    if (pluginsInsertPos >= 0) {
      const before = text.slice(0, pluginsInsertPos);
      const after = text.slice(pluginsInsertPos);
      const sep = before.endsWith('\n') || before.endsWith('\r') || before === '' ? '' : eol;
      return `${before}${sep}${formattedArray}${eol}${after}`;
    }
    const sep = text.endsWith('\n') || text.endsWith('\r') || text === '' ? '' : eol;
    return `${text}${sep}${formattedArray}${eol}`;
  }

  let result = '';
  let cursor = 0;
  for (let i = 0; i < enabledSpans.length; i += 1) {
    const span = enabledSpans[i];
    if (i === 0) {
      result += text.slice(cursor, span.stmtStart) + formattedArray;
      cursor = span.bracketEnd;
    } else {
      result += text.slice(cursor, span.lineStart);
      cursor = span.lineEndWithNl;
    }
  }
  result += text.slice(cursor);
  return result;
}

function assertPlainSubObject(parent, key, label) {
  if (parent[key] === undefined) return {};
  if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
    throw new Error(`Invalid ${label}: "${key}" must be a JSON object`);
  }
  return parent[key];
}

function reconcileStandaloneSkills(skillsDir, mirrorSkills, stopDir, labelPrefix) {
  const resolvedSkillsDir = path.resolve(skillsDir);
  if (mirrorSkills) {
    const srcSkills = path.join(ROOT, 'skills');
    if (!fs.existsSync(srcSkills)) return { mirrored: 0, pruned: 0 };
    assertNoAncestorSymlinks(resolvedSkillsDir, `${labelPrefix} skills dir`, stopDir);
    assertNotSymlinkIfExists(resolvedSkillsDir, `${labelPrefix} skills dir`);
    fs.mkdirSync(resolvedSkillsDir, { recursive: true });
    let mirrored = 0;
    for (const ent of fs.readdirSync(srcSkills, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (!fs.existsSync(path.join(srcSkills, ent.name, 'SKILL.md'))) continue;
      copyTreeSafe(
        path.join(srcSkills, ent.name),
        path.join(resolvedSkillsDir, ent.name),
        `${labelPrefix} skill ${ent.name}`,
        stopDir
      );
      mirrored += 1;
    }
    return { mirrored, pruned: 0 };
  }

  assertNoAncestorSymlinks(resolvedSkillsDir, `${labelPrefix} skills dir`, stopDir);
  const dirStat = assertNotSymlinkIfExists(resolvedSkillsDir, `${labelPrefix} skills dir`);
  if (!dirStat) return { mirrored: 0, pruned: 0 };
  if (!dirStat.isDirectory()) {
    throw new Error(`Refusing non-directory ${labelPrefix} skills path: ${resolvedSkillsDir}`);
  }
  let pruned = 0;
  for (const entry of fs.readdirSync(resolvedSkillsDir)) {
    if (entry !== 'propellerhead' && !entry.startsWith('propellerhead-')) continue;
    const entryPath = path.join(resolvedSkillsDir, entry);
    const st = fs.lstatSync(entryPath);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      fs.rmSync(entryPath, { recursive: true, force: true });
      pruned += 1;
    }
  }
  return { mirrored: 0, pruned };
}

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function resolveStopDir(targetRoot, home) {
  const resolvedHome = path.resolve(home);
  const resolvedTarget = path.resolve(targetRoot);
  const insideHome =
    resolvedTarget === resolvedHome || resolvedTarget.startsWith(`${resolvedHome}${path.sep}`);
  return insideHome ? resolvedHome : path.dirname(resolvedTarget);
}

function isClaudeProfileDirectory(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    for (const marker of ['settings.json', '.claude.json', 'plugins', 'projects']) {
      if (lstatExists(path.join(dirPath, marker))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function discoverClaudeConfigRoots(home, env = process.env, binPath = null) {
  const safeEnv = env || process.env;
  const explicit = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' && safeEnv.CLAUDE_CONFIG_DIR.trim()
    ? safeEnv.CLAUDE_CONFIG_DIR.trim()
    : '';
  if (explicit) {
    const root = path.resolve(explicit);
    return lstatExists(root) || binPath ? [root] : [];
  }

  const roots = [];
  const defaultRoot = path.join(home, '.claude');
  if (lstatExists(defaultRoot) || binPath) {
    roots.push(defaultRoot);
  }

  try {
    const homeSt = fs.lstatSync(home);
    if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
      const entries = fs.readdirSync(home).sort();
      for (const name of entries) {
        if (!/^\.claude-[A-Za-z0-9._-]+$/.test(name)) continue;
        const candidate = path.join(home, name);
        if (isClaudeProfileDirectory(candidate)) {
          roots.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable home directory
  }

  return roots;
}

function hasClaudeDefaultImport(text, defaultClaudeRoot = null) {
  const src = String(text || '');
  const resolvedDefaultMd =
    typeof defaultClaudeRoot === 'string' && defaultClaudeRoot.trim()
      ? path.join(path.resolve(defaultClaudeRoot.trim()), 'CLAUDE.md')
      : '';
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('@')) continue;
    const ref = line.slice(1).trim();
    if (
      ref === '~/.claude/CLAUDE.md' ||
      ref === '$HOME/.claude/CLAUDE.md' ||
      (resolvedDefaultMd && ref === resolvedDefaultMd)
    ) {
      return true;
    }
  }
  return false;
}

function stripMarkedBlocksLinear(text, startMarker, endMarker) {
  const src = String(text || '');
  if (!startMarker || !endMarker) return src;
  let out = '';
  let cursor = 0;
  while (cursor < src.length) {
    const startIdx = src.indexOf(startMarker, cursor);
    if (startIdx === -1) {
      out += src.slice(cursor);
      break;
    }
    out += src.slice(cursor, startIdx);
    const endIdx = src.indexOf(endMarker, startIdx + startMarker.length);
    if (endIdx === -1) {
      out += src.slice(startIdx);
      break;
    }
    cursor = endIdx + endMarker.length;
  }
  return out;
}

function syncSecondaryClaudeMdHygiene(claudeRoot, home, stopDir = null, env = process.env) {
  if (typeof claudeRoot !== 'string' || !claudeRoot.trim() || claudeRoot.includes('\0')) {
    throw new Error('Invalid Claude config root');
  }
  const resolvedRoot = path.resolve(claudeRoot.trim());
  const defaultRoot = path.resolve(path.join(home, '.claude'));
  const claudeMdPath = path.join(resolvedRoot, 'CLAUDE.md');

  if (resolvedRoot === defaultRoot) {
    return {
      changed: false,
      isSecondary: false,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  const effStop = stopDir || resolveStopDir(resolvedRoot, home);
  assertNoAncestorSymlinks(claudeMdPath, 'Claude CLAUDE.md', effStop);
  const mdStat = assertNotSymlinkIfExists(claudeMdPath, 'Claude CLAUDE.md');
  if (mdStat && !mdStat.isFile()) {
    throw new Error(`Invalid Claude CLAUDE.md: must be a regular file (${claudeMdPath})`);
  }
  const existing = mdStat
    ? readRegularFileBounded(claudeMdPath, MAX_CLAUDE_MD_BYTES, 'Claude CLAUDE.md', effStop)
    : '';

  let defaultText = '';
  let defaultClaudeMdExists = false;
  let defaultHasCrewBridge = false;
  try {
    const defStop = resolveStopDir(defaultRoot, home);
    const defMdPath = path.join(defaultRoot, 'CLAUDE.md');
    assertNoAncestorSymlinks(defMdPath, 'Default Claude CLAUDE.md', defStop);
    const defStat = assertNotSymlinkIfExists(defMdPath, 'Default Claude CLAUDE.md');
    if (defStat && defStat.isFile() && defStat.size > 0 && defStat.size <= MAX_CLAUDE_MD_BYTES) {
      defaultText = readRegularFileBounded(defMdPath, MAX_CLAUDE_MD_BYTES, 'Default Claude CLAUDE.md', defStop);
      defaultClaudeMdExists = Boolean(defaultText.trim());
      defaultHasCrewBridge = defaultText.includes(CLAUDE_BRIDGE_START) && defaultText.includes(CLAUDE_BRIDGE_END);
    }
  } catch {
    defaultClaudeMdExists = false;
    defaultHasCrewBridge = false;
  }

  if (!defaultClaudeMdExists) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  const safeEnv = env || process.env;
  const noDefaultImport = String(safeEnv.CREW_CLAUDE_NO_IMPORT || '').trim() === '1';

  let bodyText = existing.replace(/\r\n/g, '\n').trim();
  let inheritedDefaultClaudeMd = false;
  if (!noDefaultImport) {
    if (!hasClaudeDefaultImport(bodyText, defaultRoot)) {
      bodyText = bodyText
        ? `${CLAUDE_DEFAULT_IMPORT_LINE}\n\n${bodyText}`
        : CLAUDE_DEFAULT_IMPORT_LINE;
    }
    inheritedDefaultClaudeMd = true;
  } else if (hasClaudeDefaultImport(bodyText, defaultRoot)) {
    inheritedDefaultClaudeMd = true;
  }

  let deduplicatedBridge = false;
  if (
    inheritedDefaultClaudeMd &&
    defaultHasCrewBridge &&
    bodyText.includes(CLAUDE_BRIDGE_START) &&
    bodyText.includes(CLAUDE_BRIDGE_END)
  ) {
    bodyText = stripMarkedBlocksLinear(bodyText, CLAUDE_BRIDGE_START, CLAUDE_BRIDGE_END)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    deduplicatedBridge = true;
  }

  if (!inheritedDefaultClaudeMd && !deduplicatedBridge) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  const next = bodyText ? `${bodyText}\n` : '';
  if (next === existing) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd,
      deduplicatedBridge,
      path: claudeMdPath,
    };
  }

  writeAtomicNoFollow(claudeMdPath, next, 'Claude CLAUDE.md', 0o600, effStop);
  return {
    changed: true,
    isSecondary: true,
    inheritedDefaultClaudeMd,
    deduplicatedBridge,
    path: claudeMdPath,
  };
}

function syncSingleClaudeConfigRoot(claudeRoot, binPath, home, version, commitSha, opts) {
  const stopDir = resolveStopDir(claudeRoot, home);
  assertNoAncestorSymlinks(claudeRoot, 'Claude config root', stopDir);
  const rootSt = assertNotSymlinkIfExists(claudeRoot, 'Claude config root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Claude config root: must be a directory (${claudeRoot})`);
  }

  const pluginsRoot = path.join(claudeRoot, 'plugins');
  assertNoAncestorSymlinks(pluginsRoot, 'Claude plugins root', stopDir);
  const pluginsSt = assertNotSymlinkIfExists(pluginsRoot, 'Claude plugins root');
  if (pluginsSt && !pluginsSt.isDirectory()) {
    throw new Error(`Invalid Claude plugins root: must be a directory (${pluginsRoot})`);
  }

  const mpDir = path.join(pluginsRoot, 'marketplaces', 'propellerhead');
  const cacheParent = path.join(pluginsRoot, 'cache', 'propellerhead', 'propellerhead');
  const targetCacheDir = path.join(cacheParent, version);
  const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
  const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
  const settingsFile = path.join(claudeRoot, 'settings.json');
  const claudeMdFile = path.join(claudeRoot, 'CLAUDE.md');
  const isSecondary = path.resolve(claudeRoot) !== path.resolve(path.join(home, '.claude'));

  // Validate existing configs and secondary CLAUDE.md safety BEFORE mutating disk
  if (isSecondary) {
    assertNoAncestorSymlinks(claudeMdFile, 'Claude CLAUDE.md', stopDir);
    const mdSt = assertNotSymlinkIfExists(claudeMdFile, 'Claude CLAUDE.md');
    if (mdSt) {
      if (!mdSt.isFile()) {
        throw new Error(`Invalid Claude CLAUDE.md: must be a regular file (${claudeMdFile})`);
      }
      readRegularFileBounded(claudeMdFile, MAX_CLAUDE_MD_BYTES, 'Claude CLAUDE.md', stopDir);
    }
  }

  const knownStat = assertNotSymlinkIfExists(knownMpFile, 'known_marketplaces.json');
  if (knownStat) assertNoAncestorSymlinks(knownMpFile, 'known_marketplaces.json', stopDir);
  const known = knownStat
    ? parseJsonPlainObject(readRegularFileBounded(knownMpFile, 1024 * 1024, 'known_marketplaces.json', stopDir), 'known_marketplaces.json')
    : {};

  const installedStat = assertNotSymlinkIfExists(installedFile, 'installed_plugins.json');
  if (installedStat) assertNoAncestorSymlinks(installedFile, 'installed_plugins.json', stopDir);
  const data = installedStat
    ? parseJsonPlainObject(readRegularFileBounded(installedFile, 1024 * 1024, 'installed_plugins.json', stopDir), 'installed_plugins.json')
    : { version: 2, plugins: {} };
  data.plugins = assertPlainSubObject(data, 'plugins', 'installed_plugins.json');

  const settingsStat = assertNotSymlinkIfExists(settingsFile, 'claude settings.json');
  if (settingsStat) assertNoAncestorSymlinks(settingsFile, 'claude settings.json', stopDir);
  const s = settingsStat
    ? parseJsonPlainObject(readRegularFileBounded(settingsFile, 1024 * 1024, 'claude settings.json', stopDir), 'claude settings.json')
    : {};
  s.enabledPlugins = assertPlainSubObject(s, 'enabledPlugins', 'claude settings.json');
  s.extraKnownMarketplaces = assertPlainSubObject(s, 'extraKnownMarketplaces', 'claude settings.json');

  const actions = [];
  if (binPath && !opts.noHooks) {
    const defaultClaudeRoot = path.resolve(path.join(home, '.claude'));
    const rootEnv =
      path.resolve(claudeRoot) === defaultClaudeRoot && !(opts.env && opts.env.CLAUDE_CONFIG_DIR)
        ? opts.env
        : { ...(opts.env || {}), CLAUDE_CONFIG_DIR: claudeRoot };
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], rootEnv);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', 'propellerhead'], rootEnv);
    const up = runCliSafe(binPath, ['plugin', 'update', 'propellerhead@propellerhead'], rootEnv);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', 'propellerhead@propellerhead'], rootEnv);
    }
    actions.push('CLI updated');
  }

  fs.mkdirSync(pluginsRoot, { recursive: true });
  copyTreeFiltered(ROOT, mpDir, stopDir);
  copyTreeFiltered(ROOT, targetCacheDir, stopDir);
  const cacheParentStat = assertNotSymlinkIfExists(cacheParent, 'claude cache parent');
  if (cacheParentStat && cacheParentStat.isDirectory()) {
    for (const sub of fs.readdirSync(cacheParent)) {
      const subPath = path.join(cacheParent, sub);
      const subStat = assertNotSymlinkIfExists(subPath, 'claude cache entry');
      if (sub !== version && subStat && subStat.isDirectory()) {
        copyTreeFiltered(ROOT, subPath, stopDir);
      }
    }
  }

  const nowIso = new Date().toISOString();
  known.propellerhead = {
    source: { source: 'github', repo: REPO_SLUG },
    installLocation: mpDir,
    lastUpdated: nowIso,
  };
  writeAtomicNoFollow(knownMpFile, JSON.stringify(known, null, 2) + '\n', 'known_marketplaces.json', 0o600, stopDir);

  const prevEntry = Array.isArray(data.plugins['propellerhead@propellerhead']) && data.plugins['propellerhead@propellerhead'][0];
  data.plugins['propellerhead@propellerhead'] = [
    {
      scope: (prevEntry && prevEntry.scope) || 'user',
      installPath: targetCacheDir,
      version,
      installedAt: (prevEntry && prevEntry.installedAt) || nowIso,
      lastUpdated: nowIso,
      ...(commitSha ? { gitCommitSha: commitSha } : {}),
    },
  ];
  writeAtomicNoFollow(installedFile, JSON.stringify(data, null, 2) + '\n', 'installed_plugins.json', 0o600, stopDir);

  s.enabledPlugins['propellerhead@propellerhead'] = !opts.noHooks;
  s.extraKnownMarketplaces.propellerhead = {
    source: { source: 'github', repo: REPO_SLUG },
  };
  writeAtomicNoFollow(settingsFile, JSON.stringify(s, null, 2) + '\n', 'claude settings.json', 0o600, stopDir);

  const mdHygiene = syncSecondaryClaudeMdHygiene(claudeRoot, home, stopDir, opts.env);
  if (opts.noHooks) {
    actions.push(`cache synced (no-hooks) -> v${version}`);
  } else {
    actions.push(`cache synced -> v${version}`);
  }
  if (mdHygiene.deduplicatedBridge) {
    actions.push('deduplicated CLAUDE.md bridge');
  } else if (mdHygiene.inheritedDefaultClaudeMd && mdHygiene.changed) {
    actions.push('linked @~/.claude/CLAUDE.md');
  }
  return { claudeRoot, note: actions.join(' · '), mdHygiene };
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const roots = discoverClaudeConfigRoots(home, opts.env, binPath);
  if (roots.length === 0) {
    return { id: 'claude', harness: HARNESS_DISPLAY_LABELS.claude, detected: false, action: 'skipped (not installed)' };
  }
  const profileNames = roots.map((r) => path.basename(r));
  const profileSuffix = roots.length > 1
    ? ` across ${roots.length} profiles (${profileNames.join(', ')})`
    : '';

  if (opts.dryRun) {
    return {
      id: 'claude',
      harness: HARNESS_DISPLAY_LABELS.claude,
      detected: true,
      binary: binPath || roots[0],
      profiles: profileNames,
      action: `would update${profileSuffix} to v${version}`,
    };
  }

  let primaryNote = `cache synced -> v${version}`;
  for (let i = 0; i < roots.length; i += 1) {
    const synced = syncSingleClaudeConfigRoot(roots[i], binPath, home, version, commitSha, opts);
    if (i === 0) primaryNote = synced.note;
  }

  return {
    id: 'claude',
    harness: HARNESS_DISPLAY_LABELS.claude,
    detected: true,
    binary: binPath || roots[0],
    profiles: profileNames,
    action: `${primaryNote}${profileSuffix}`,
  };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = opts.env.CODEX_HOME || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) return { id: 'codex', harness: HARNESS_DISPLAY_LABELS.codex, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'codex', harness: HARNESS_DISPLAY_LABELS.codex, detected: true, binary: binPath || codexRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'add', 'propellerhead@propellerhead'], opts.env);
  }

  assertNoAncestorSymlinks(codexRoot, 'codex root', home);
  assertNotSymlinkIfExists(codexRoot, 'codex root');
  fs.mkdirSync(codexRoot, { recursive: true });

  const cacheParent = path.join(codexRoot, 'plugins', 'cache', 'propellerhead', 'propellerhead');
  const targetCacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, targetCacheDir, home);
  const cacheParentStat = assertNotSymlinkIfExists(cacheParent, 'codex cache parent');
  if (cacheParentStat && cacheParentStat.isDirectory()) {
    for (const sub of fs.readdirSync(cacheParent)) {
      const subPath = path.join(cacheParent, sub);
      const subStat = assertNotSymlinkIfExists(subPath, 'codex cache entry');
      if (sub !== version && subStat && subStat.isDirectory()) {
        copyTreeFiltered(ROOT, subPath, home);
      }
    }
  }

  const codexConfig = path.join(codexRoot, 'config.toml');
  assertNoAncestorSymlinks(codexConfig, 'codex config.toml', home);
  const cfgStat = assertNotSymlinkIfExists(codexConfig, 'codex config.toml');
  let toml = cfgStat ? readRegularFileBounded(codexConfig, 2 * 1024 * 1024, 'codex config.toml', home) : '';
  let changed = false;
  if (!toml.includes('[marketplaces.propellerhead]')) {
    toml = (toml ? toml.trimEnd() + '\n\n' : '') + `[marketplaces.propellerhead]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`;
    changed = true;
  }
  if (!toml.includes('[plugins."propellerhead@propellerhead"]')) {
    toml = (toml ? toml.trimEnd() + '\n\n' : '') + '[plugins."propellerhead@propellerhead"]\nenabled = true\n';
    changed = true;
  } else {
    const lines = toml.split('\n');
    let inPropellerheadPluginSection = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        inPropellerheadPluginSection = trimmed === '[plugins."propellerhead@propellerhead"]';
      } else if (inPropellerheadPluginSection) {
        const eqIdx = lines[i].indexOf('=');
        if (eqIdx !== -1 && lines[i].slice(0, eqIdx).trim() === 'enabled') {
          const rhsTrimmed = lines[i].slice(eqIdx + 1).trim();
          if (
            rhsTrimmed === 'false' ||
            rhsTrimmed.startsWith('false ') ||
            rhsTrimmed.startsWith('false\t') ||
            rhsTrimmed.startsWith('false#')
          ) {
            lines[i] = `${lines[i].slice(0, eqIdx + 1)} true${lines[i].endsWith('\r') ? '\r' : ''}`;
            changed = true;
          }
        }
      }
    }
    if (changed) toml = lines.join('\n');
  }
  if (changed) {
    writeAtomicNoFollow(codexConfig, toml, 'codex config.toml', 0o600, home);
  }

  const skillSync = reconcileStandaloneSkills(path.join(codexRoot, 'skills'), Boolean(opts.mirrorSkills), home, 'codex');
  actions.push(`cache synced -> v${version}`);
  if (skillSync.mirrored > 0) actions.push(`mirrored ${skillSync.mirrored} skills`);
  if (skillSync.pruned > 0) actions.push(`pruned ${skillSync.pruned} duplicate skills`);

  return { id: 'codex', harness: HARNESS_DISPLAY_LABELS.codex, detected: true, binary: binPath || codexRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) return { id: 'grok', harness: HARNESS_DISPLAY_LABELS.grok, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'grok', harness: HARNESS_DISPLAY_LABELS.grok, detected: true, binary: binPath || grokRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
  }

  assertNoAncestorSymlinks(grokRoot, 'grok root', home);
  assertNotSymlinkIfExists(grokRoot, 'grok root');
  fs.mkdirSync(grokRoot, { recursive: true });

  const installedDir = path.join(grokRoot, 'installed-plugins');
  assertNoAncestorSymlinks(installedDir, 'grok installed-plugins', home);
  assertNotSymlinkIfExists(installedDir, 'grok installed-plugins');
  fs.mkdirSync(installedDir, { recursive: true });

  const entries = fs.readdirSync(installedDir).filter((e) => e.startsWith('propellerhead'));
  const targetFolder = entries[0] || 'propellerhead-local';
  const targetPath = path.join(installedDir, targetFolder);
  copyTreeFiltered(ROOT, targetPath, home);

  const regFile = path.join(installedDir, 'registry.json');
  const nowIso = new Date().toISOString();
  const regStat = assertNotSymlinkIfExists(regFile, 'grok registry.json');
  const reg = regStat
    ? parseJsonPlainObject(readRegularFileBounded(regFile, 1024 * 1024, 'grok registry.json', home), 'grok registry.json')
    : { version: 1, repos: {} };
  reg.repos = assertPlainSubObject(reg, 'repos', 'grok registry.json');
  const existing = reg.repos[targetFolder];
  reg.repos[targetFolder] = {
    kind: {
      type: 'Git',
      url: REPO_URL,
      commit: commitSha || (existing && existing.kind && existing.kind.commit) || 'HEAD',
    },
    installed_at: (existing && existing.installed_at) || nowIso,
    updated_at: nowIso,
    path: targetPath,
    plugins: { propellerhead: {} },
  };
  writeAtomicNoFollow(regFile, JSON.stringify(reg, null, 2) + '\n', 'grok registry.json', 0o600, home);
  actions.push(`synced ${targetFolder} -> v${version}`);

  const cfgFile = path.join(grokRoot, 'config.toml');
  assertNoAncestorSymlinks(cfgFile, 'grok config.toml', home);
  const cfgStat = assertNotSymlinkIfExists(cfgFile, 'grok config.toml');
  const raw = cfgStat ? readRegularFileBounded(cfgFile, 2 * 1024 * 1024, 'grok config.toml', home) : '';
  const updated = mergeGrokEnabledPluginsToml(raw, 'propellerhead');
  if (updated !== raw) {
    writeAtomicNoFollow(cfgFile, updated, 'grok config.toml', 0o600, home);
    actions.push('enabled in config.toml');
  }

  const skillSync = reconcileStandaloneSkills(path.join(grokRoot, 'skills'), Boolean(opts.mirrorSkills), home, 'grok');
  if (skillSync.mirrored > 0) actions.push(`mirrored ${skillSync.mirrored} skills`);
  if (skillSync.pruned > 0) actions.push(`pruned ${skillSync.pruned} duplicate skills`);

  return { id: 'grok', harness: HARNESS_DISPLAY_LABELS.grok, detected: true, binary: binPath || grokRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginDir = path.join(home, '.gemini', 'config', 'plugins', 'propellerhead');
  const hasDir = fs.existsSync(path.join(home, '.gemini', 'config', 'plugins'));
  const antigravityMode = resolveAntigravityMode({ antigravityMode: opts && opts.antigravityMode }, opts && opts.env);
  if (!binPath && !hasDir) return { id: 'antigravity', harness: HARNESS_DISPLAY_LABELS.antigravity, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return {
      id: 'antigravity',
      harness: HARNESS_DISPLAY_LABELS.antigravity,
      detected: true,
      binary: binPath || agyPluginDir,
      action: `would update to v${version} (mode=${antigravityMode})`,
    };
  }

  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
  }
  assertNoAncestorSymlinks(agyPluginDir, 'antigravity plugin dir', home);
  const pluginDirLstat = assertNotSymlinkIfExists(agyPluginDir, 'antigravity plugin dir');
  if (hasDir || pluginDirLstat) {
    for (const checkPath of [
      agyPluginDir,
      path.join(agyPluginDir, 'agents'),
      path.join(agyPluginDir, 'agents.disabled'),
    ]) {
      assertNotSymlinkIfExists(checkPath, 'antigravity plugin path');
    }
    copyTreeFiltered(ROOT, agyPluginDir, home);
    applyAntigravityPluginMode(agyPluginDir, antigravityMode);
    syncAntigravityGlobalRule(home, antigravityMode);
    return {
      id: 'antigravity',
      harness: HARNESS_DISPLAY_LABELS.antigravity,
      detected: true,
      binary: binPath || agyPluginDir,
      action: `synced ~/.gemini/config/plugins/propellerhead -> v${version} (mode=${antigravityMode})`,
    };
  }
  return {
    id: 'antigravity',
    harness: HARNESS_DISPLAY_LABELS.antigravity,
    detected: true,
    binary: binPath || agyPluginDir,
    action: `CLI ran (plugin dir not present; mode=${antigravityMode})`,
  };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) return { id: 'gemini', harness: HARNESS_DISPLAY_LABELS.gemini, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'gemini', harness: HARNESS_DISPLAY_LABELS.gemini, detected: true, binary: binPath || geminiExtRoot, action: `would update to v${version}` };
  }

  assertNoAncestorSymlinks(geminiExtRoot, 'gemini extensions dir', home);
  assertNotSymlinkIfExists(geminiExtRoot, 'gemini extensions dir');
  fs.mkdirSync(geminiExtRoot, { recursive: true });
  const extDir = path.join(geminiExtRoot, 'propellerhead');
  copyTreeFiltered(ROOT, extDir, home);
  return { id: 'gemini', harness: HARNESS_DISPLAY_LABELS.gemini, detected: true, binary: binPath || extDir, action: `synced ~/.gemini/extensions/propellerhead -> v${version}` };
}

function syncCopilotCli(binPath, home, version, opts) {
  const copilotRoot = (opts.env && opts.env.COPILOT_HOME) || path.join(home, '.copilot');
  const hasDir = fs.existsSync(copilotRoot);
  if (!binPath && !hasDir) return { id: 'copilot', harness: HARNESS_DISPLAY_LABELS.copilot, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'copilot', harness: HARNESS_DISPLAY_LABELS.copilot, detected: true, binary: binPath || copilotRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', 'propellerhead@propellerhead'], opts.env);
    if (!up.ok) runCliSafe(binPath, ['plugin', 'install', 'propellerhead@propellerhead'], opts.env);
    actions.push(`CLI updated -> v${version}`);
  }
  const pluginsDir = path.join(copilotRoot, 'plugins');
  assertNoAncestorSymlinks(pluginsDir, 'copilot plugins dir', home);
  assertNotSymlinkIfExists(copilotRoot, 'copilot root');
  assertNotSymlinkIfExists(pluginsDir, 'copilot plugins dir');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const dest = path.join(pluginsDir, 'propellerhead');
  copyTreeFiltered(ROOT, dest, home);
  actions.push(`synced ~/.copilot/plugins/propellerhead -> v${version}`);
  return { id: 'copilot', harness: HARNESS_DISPLAY_LABELS.copilot, detected: true, binary: binPath || copilotRoot, action: actions.join(' · ') };
}

function syncPi(bins, home, version, opts) {
  const piBin = bins.pi || bins.omp;
  const piDir = path.join(home, '.pi', 'agent', 'extensions');
  const piAgentDir = path.join(home, '.pi', 'agent');
  if (piBin || fs.existsSync(piDir) || fs.existsSync(piAgentDir)) {
    if (opts.dryRun) {
      return { id: 'pi', harness: HARNESS_DISPLAY_LABELS.pi, detected: true, binary: piBin || piDir, action: `would sync pi-extension -> v${version}` };
    }
    if (piBin) runCliSafe(piBin, ['install', ROOT], opts.env);
    return { id: 'pi', harness: HARNESS_DISPLAY_LABELS.pi, detected: true, binary: piBin || piDir, action: `synced pi-extension -> v${version}` };
  }
  return { id: 'pi', harness: HARNESS_DISPLAY_LABELS.pi, detected: false, action: 'skipped (not installed)' };
}

function syncOpenCode(bins, home, version, opts) {
  const ocBin = bins.opencode || bins.kilo;
  const ocDir = path.join(home, '.config', 'opencode', 'plugins');
  if (ocBin || fs.existsSync(path.join(home, '.config', 'opencode'))) {
    if (opts.dryRun) {
      return {
        id: 'opencode',
        harness: HARNESS_DISPLAY_LABELS.opencode,
        detected: true,
        binary: ocBin || ocDir,
        action: opts.noHooks
          ? `would skip opencode hook plugin (no-hooks) -> v${version}`
          : `would sync propellerhead.mjs -> v${version}`,
      };
    }
    if (opts.noHooks) {
      return {
        id: 'opencode',
        harness: HARNESS_DISPLAY_LABELS.opencode,
        detected: true,
        binary: ocBin || ocDir,
        action: `skipped opencode hook plugin (no-hooks) -> v${version}`,
      };
    }
    assertNoAncestorSymlinks(ocDir, 'opencode plugins dir', home);
    assertNotSymlinkIfExists(ocDir, 'opencode plugins dir');
    fs.mkdirSync(ocDir, { recursive: true });
    copyFileSafe(
      path.join(ROOT, '.opencode', 'plugins', 'propellerhead.mjs'),
      path.join(ocDir, 'propellerhead.mjs'),
      'opencode plugin',
      home,
      0o644
    );
    return { id: 'opencode', harness: HARNESS_DISPLAY_LABELS.opencode, detected: true, binary: ocBin || ocDir, action: `synced propellerhead.mjs -> v${version}` };
  }
  return { id: 'opencode', harness: HARNESS_DISPLAY_LABELS.opencode, detected: false, action: 'skipped (not installed)' };
}

function runHarnessSync(id, fn) {
  try {
    return fn();
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    return {
      id,
      harness: HARNESS_DISPLAY_LABELS[id] || id,
      detected: true,
      ok: false,
      error: msg,
      action: `error: ${msg}`,
    };
  }
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const autoPull = options.autoPull === true && !dryRun;
  const mirrorSkills = options.mirrorSkills === true;
  const home = getHomeDir(env);
  const targetHarnesses = normalizeSelectedHarnesses(options.harnesses);
  const selectedSet = targetHarnesses ? new Set(targetHarnesses) : null;
  const include = (id) => !selectedSet || selectedSet.has(id);

  const pull = autoPull
    ? maybeAutoPullRepo(ROOT, env)
    : { attempted: false, pulled: false, skipped: true, reason: dryRun ? 'dry-run' : 'disabled-by-default', error: null };

  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha(env);

  const bins = {
    claude: include('claude') ? findBinaryOnPath('claude', env) : null,
    codex: include('codex') ? findBinaryOnPath('codex', env) : null,
    copilot: include('copilot') ? findBinaryOnPath('copilot', env) : null,
    grok: include('grok') ? findBinaryOnPath('grok', env) : null,
    agy: include('antigravity') ? findBinaryOnPath('agy', env) : null,
    gemini: include('gemini') ? findBinaryOnPath('gemini', env) : null,
    pi: include('pi') ? findBinaryOnPath('pi', env) : null,
    omp: include('pi') ? findBinaryOnPath('omp', env) : null,
    opencode: include('opencode') ? findBinaryOnPath('opencode', env) : null,
    kilo: include('opencode') ? findBinaryOnPath('kilo', env) : null,
  };

  const antigravityMode = resolveAntigravityMode(options, env);
  const noHooks = options.noHooks === true || String((env && env.CREW_MANAGED_INSTALL) || '').trim() === '1';
  const opts = { env, dryRun, antigravityMode, mirrorSkills, noHooks };
  const results = [];
  if (include('claude')) results.push(runHarnessSync('claude', () => syncClaudeCode(bins.claude, home, version, commitSha, opts)));
  if (include('codex')) results.push(runHarnessSync('codex', () => syncCodex(bins.codex, home, version, opts)));
  if (include('grok')) results.push(runHarnessSync('grok', () => syncGrok(bins.grok, home, version, commitSha, opts)));
  if (include('antigravity')) results.push(runHarnessSync('antigravity', () => syncAntigravity(bins.agy, home, version, opts)));
  if (include('gemini')) results.push(runHarnessSync('gemini', () => syncGeminiCli(bins.gemini, home, version, opts)));
  if (include('copilot')) results.push(runHarnessSync('copilot', () => syncCopilotCli(bins.copilot, home, version, opts)));
  if (include('pi')) results.push(runHarnessSync('pi', () => syncPi(bins, home, version, opts)));
  if (include('opencode')) results.push(runHarnessSync('opencode', () => syncOpenCode(bins, home, version, opts)));
  if (include('cursor')) {
    results.push(runHarnessSync('cursor', () => {
      const cursorRes = syncCursorHarness({ rootDir: ROOT, pluginId: 'propellerhead', version, env, home, dryRun, noHooks, syncItems: SYNC_ITEMS });
      return { ...cursorRes, id: 'cursor', harness: cursorRes.harness || HARNESS_DISPLAY_LABELS.cursor };
    }));
  }

  const registry = registerCrewPresence({ env, dryRun });
  const tooling = resolveToolingIntegrationOptions({
    env,
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
    sloptimizePromptPath: options.sloptimizePromptPath,
    graphNavigationPromptPath: options.graphNavigationPromptPath,
  });
  const toolingConfig = persistStandaloneToolingConfig(tooling, { env, dryRun });

  return {
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    antigravityMode,
    mirrorSkills,
    pull,
    targetHarnesses,
    results,
    registry,
    tooling,
    toolingConfig,
  };
}

function formatSyncReport(report) {
  const lines = [
    `PropellerHead Multi-Harness Installer & Updater (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(86),
  ];
  for (const r of report.results) {
    const icon = r.ok === false ? '✗' : (r.detected ? '✓' : '○');
    const name = String(r.harness || HARNESS_DISPLAY_LABELS[r.id] || r.id || 'Unknown').padEnd(20, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(86));
  const updatedCount = report.results.filter((r) => r.detected && r.ok !== false).length;
  lines.push(`  Harnesses updated : ${updatedCount} / ${report.results.length} compatible agent harnesses detected`);
  if (Array.isArray(report.targetHarnesses) && report.targetHarnesses.length > 0) {
    lines.push(`  Target Harnesses  : ${report.targetHarnesses.join(', ')}`);
  }
  if (report.antigravityMode) {
    lines.push(`  Antigravity Mode  : ${report.antigravityMode}`);
  }
  if (report.registry) {
    lines.push(`  Crew Registry     : ${report.registry.action}`);
    lines.push(`  Presence Log      : ${report.registry.presencePath}${report.dryRun ? ' (dry-run; no files written)' : ''}`);
  }
  if (report.tooling) {
    lines.push(`  Tooling Policy    : sloptimize=${report.tooling.sloptimize} · graphNavigation=${report.tooling.graphNavigation}`);
  }
  if (report.toolingConfig) {
    lines.push(`  Tooling Config    : ${report.toolingConfig.configPath}${report.dryRun ? ' (dry-run; no files written)' : ''}`);
  }
  return lines.join('\n');
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    pull: false,
    noPull: false,
    mirrorSkills: false,
    noHooks: false,
    json: false,
    help: false,
    harnesses: null,
    antigravityMode: undefined,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
  };

  function addHarnesses(values) {
    if (!opts.harnesses) opts.harnesses = [];
    for (const id of values) {
      if (!opts.harnesses.includes(id)) opts.harnesses.push(id);
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--pull') {
      opts.pull = true;
      opts.noPull = false;
    } else if (arg === '--no-pull') {
      opts.pull = false;
      opts.noPull = true;
    } else if (arg === '--mirror-skills') opts.mirrorSkills = true;
    else if (arg === '--no-hooks') opts.noHooks = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--harness' || arg === '--harnesses') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Invalid ${arg}: expected comma-separated harness IDs from: ${SUPPORTED_HARNESSES.join(', ')}`);
      }
      addHarnesses(parseHarnessValue(next, arg));
      i += 1;
    } else if (arg.startsWith('--harness=') || arg.startsWith('--harnesses=')) {
      const eqIdx = arg.indexOf('=');
      const flagName = arg.slice(0, eqIdx);
      addHarnesses(parseHarnessValue(arg.slice(eqIdx + 1), flagName));
    } else if (arg === '--antigravity-skills') opts.antigravityMode = 'skills';
    else if (arg === '--antigravity-agents') opts.antigravityMode = 'agents';
    else if (arg === '--antigravity-mode') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Invalid --antigravity-mode: expected skills or agents');
      }
      opts.antigravityMode = normalizeAntigravityMode(next, '--antigravity-mode', { requireValue: true });
      i += 1;
    } else if (arg.startsWith('--antigravity-mode=')) {
      opts.antigravityMode = normalizeAntigravityMode(
        arg.slice('--antigravity-mode='.length),
        '--antigravity-mode',
        { requireValue: true }
      );
    } else if (arg === '--sloptimize') opts.sloptimizeMode = 'enabled';
    else if (arg === '--no-sloptimize') opts.sloptimizeMode = 'disabled';
    else if (arg.startsWith('--sloptimize=')) {
      opts.sloptimizeMode = normalizeToolingMode(arg.slice('--sloptimize='.length), '--sloptimize', { allowEmptyDefault: false });
    } else if (arg === '--graph-nav') opts.graphNavigationMode = 'enabled';
    else if (arg === '--no-graph-nav') opts.graphNavigationMode = 'disabled';
    else if (arg.startsWith('--graph-nav=')) {
      opts.graphNavigationMode = normalizeToolingMode(arg.slice('--graph-nav='.length), '--graph-nav', { allowEmptyDefault: false });
    } else {
      throw new Error(`Unknown installer option: ${String(arg).slice(0, 80)}`);
    }
  }

  return opts;
}

function formatUsage() {
  return [
    'Usage: node scripts/install-all.js [options]',
    '',
    'Options:',
    '  --harness <id[,id...]>                Limit install to selected harness(es) (repeatable/CSV; alias: --harnesses; allowed: claude,codex,copilot,grok,antigravity,gemini,pi,opencode,cursor)',
    '  --antigravity-mode=<skills|agents>    Antigravity delegation mode: skills (1x, default) or agents (4x custom)',
    '  --antigravity-skills                  Use 1x skills mode on Antigravity (default)',
    '  --antigravity-agents                  Restore native 4x custom plugin agents on Antigravity',
    '  --mirror-skills                       Mirror standalone skills into ~/.codex/skills and ~/.grok/skills (default prunes duplicates)',
    '  --no-hooks                            Sync plugin files without enabling standalone Claude/Cursor/OpenCode hooks (managed mode)',
    '  --sloptimize[=auto|enabled|disabled]  Configure SlopTimize (st) token-savings mode (default: CREW_SLOPTIMIZE_MODE or auto)',
    '  --no-sloptimize                       Disable SlopTimize (st) token savings',
    '  --graph-nav[=auto|enabled|disabled]   Configure CrewGraph (crew-graph) graph-navigation mode (default: CREW_GRAPH_NAVIGATION_MODE or auto)',
    '  --no-graph-nav                        Disable CrewGraph (crew-graph) graph navigation',
    '  --dry-run                             Print planned actions without writing files',
    '  --pull                                Opt in to git pull --ff-only origin main --tags before syncing',
    '  --no-pull                             Skip git pull before syncing harnesses (default)',
    '  --json                                Emit machine-readable JSON report',
    '  -h, --help                            Show this help message',
  ].join('\n');
}

if (require.main === module) {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  if (parsed.help) {
    process.stdout.write(formatUsage() + '\n');
    process.exit(0);
  }

  let report;
  try {
    report = syncAllHarnesses({
      dryRun: parsed.dryRun,
      autoPull: Boolean(parsed.pull),
      mirrorSkills: Boolean(parsed.mirrorSkills),
      noHooks: Boolean(parsed.noHooks),
      harnesses: parsed.harnesses,
      antigravityMode: parsed.antigravityMode,
      sloptimizeMode: parsed.sloptimizeMode,
      graphNavigationMode: parsed.graphNavigationMode,
    });
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatSyncReport(report) + '\n');
  }
}

module.exports = {
  CANONICAL_HARNESSES,
  SUPPORTED_HARNESSES,
  HARNESS_DISPLAY_LABELS,
  parseHarnessValue,
  normalizeSelectedHarnesses,
  formatUsage,
  syncCursorHarness,
  mergeCursorHooksJson,
  SYNC_ITEMS,
  resolveCrewConfigDir,
  loadAndValidatePersonaManifest,
  registerCrewPresence,
  findBinaryOnPath,
  validateWindowsCmdPath,
  formatWindowsCmdShim,
  maybeAutoPullRepo,
  mergeGrokEnabledPluginsToml,
  parseCliArgs,
  normalizeToolingMode,
  resolveToolingIntegrationOptions,
  persistStandaloneToolingConfig,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
  syncAllHarnesses,
  formatSyncReport,
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  CLAUDE_DEFAULT_IMPORT_LINE,
  isClaudeProfileDirectory,
  discoverClaudeConfigRoots,
  hasClaudeDefaultImport,
  syncSecondaryClaudeMdHygiene,
};
