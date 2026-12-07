'use strict';

// Shared tri-state tooling policy resolver, standalone persister, and environment-validated
// runtime probe for SlopTimize (`st`) and PropellerGraph (`propeller-graph`) graph navigation.
// Zero dependencies; symlink-hardened and fail-closed.

const fs = require('fs');
const path = require('path');
const { getHomeDir, resolveCrewConfigDir } = require('./ensemble');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');

const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const SAFE_WIN_EXE_EXTS = new Set(['.exe', '.cmd', '.bat']);
const SLOPTIMIZE_PROMPT_REL = 'prompts/sloptimize.md';
const GRAPH_NAVIGATION_PROMPT_REL = 'prompts/graph-navigation.md';
const MAX_CONFIG_BYTES = 256 * 1024;
const CONTROL_CHAR_RE = /[\r\n\0]/;

function normalizeToolingMode(raw, flagName = 'tooling mode', options = {}) {
  const allowEmptyDefault = options.allowEmptyDefault !== false;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (allowEmptyDefault) return 'auto';
    throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === 'on' || normalized === '1' || normalized === 'yes') {
    return 'enabled';
  }
  if (normalized === 'false' || normalized === 'off' || normalized === '0' || normalized === 'no') {
    return 'disabled';
  }
  if (!VALID_TOOLING_MODES.has(normalized)) {
    throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
  }
  return normalized;
}

function tryNormalizeToolingMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  try {
    return normalizeToolingMode(raw, 'tooling mode', { allowEmptyDefault: false });
  } catch {
    return null;
  }
}

function isStDisabledEnv(env = process.env) {
  const safeEnv = env || process.env;
  const raw = String(safeEnv.ST_DISABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function toolingConfigPath(env = process.env) {
  const safeEnv = env || process.env;
  const base = safeEnv.XDG_CONFIG_HOME || path.join(getHomeDir(safeEnv), '.config');
  return path.join(base, 'propellerhead', 'config.json');
}

function validatePromptPath(candidatePath, expectedBasename) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return null;
  if (CONTROL_CHAR_RE.test(candidatePath)) return null;
  if (expectedBasename && path.basename(candidatePath) !== expectedBasename) return null;
  try {
    assertNoAncestorSymlinks(candidatePath, 'prompt path');
    const st = fs.lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return candidatePath;
  } catch {
    return null;
  }
}

function readSafeJsonFile(filePath, maxBytes = MAX_CONFIG_BYTES) {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    const st = assertNotSymlinkIfExists(filePath, 'tooling config');
    if (!st) return null;
    const raw = readRegularFileBounded(filePath, maxBytes, 'tooling config');
    return parseJsonPlainObject(raw, 'tooling config');
  } catch {
    return null;
  }
}

function readPersistedToolingConfig(env = process.env) {
  const cfg = readSafeJsonFile(toolingConfigPath(env));
  if (!cfg || !cfg.toolingIntegration || typeof cfg.toolingIntegration !== 'object' || Array.isArray(cfg.toolingIntegration)) {
    return null;
  }
  const t = cfg.toolingIntegration;
  return {
    sloptimize: tryNormalizeToolingMode(t.sloptimize),
    graphNavigation: tryNormalizeToolingMode(t.graphNavigation),
    sloptimizePromptPath: validatePromptPath(t.sloptimizePromptPath, 'sloptimize.md'),
    graphNavigationPromptPath: validatePromptPath(t.graphNavigationPromptPath, 'graph-navigation.md'),
  };
}

function readCrewRegistryTooling(env = process.env) {
  const safeEnv = env || process.env;
  const registryPath = path.join(resolveCrewConfigDir(safeEnv), 'registry.json');
  const reg = readSafeJsonFile(registryPath);
  if (!reg || !reg.executiveModel || typeof reg.executiveModel !== 'object' || Array.isArray(reg.executiveModel)) {
    return null;
  }
  const exec = reg.executiveModel;
  const t = exec.toolingIntegration && typeof exec.toolingIntegration === 'object' && !Array.isArray(exec.toolingIntegration)
    ? exec.toolingIntegration
    : {};
  return {
    sloptimize: tryNormalizeToolingMode(t.sloptimize),
    graphNavigation: tryNormalizeToolingMode(t.graphNavigation),
    sloptimizePromptPath:
      validatePromptPath(t.sloptimizePromptPath, 'sloptimize.md') ||
      validatePromptPath(exec.sloptimizePromptPath, 'sloptimize.md'),
    graphNavigationPromptPath:
      validatePromptPath(t.graphNavigationPromptPath, 'graph-navigation.md') ||
      validatePromptPath(exec.graphNavigationPromptPath, 'graph-navigation.md'),
  };
}

function resolveToolingIntegrationOptions(options = {}) {
  const env = options.env || process.env;
  const registry = readCrewRegistryTooling(env);
  const persisted = readPersistedToolingConfig(env);

  let sloptimize;
  if (options.sloptimizeMode !== undefined && options.sloptimizeMode !== null && String(options.sloptimizeMode).trim() !== '') {
    sloptimize = normalizeToolingMode(options.sloptimizeMode, '--sloptimize', { allowEmptyDefault: false });
  } else if (env.CREW_SLOPTIMIZE_MODE !== undefined && String(env.CREW_SLOPTIMIZE_MODE).trim() !== '') {
    sloptimize = normalizeToolingMode(env.CREW_SLOPTIMIZE_MODE, 'CREW_SLOPTIMIZE_MODE', { allowEmptyDefault: false });
  } else if (isStDisabledEnv(env)) {
    sloptimize = 'disabled';
  } else if (registry && registry.sloptimize) {
    sloptimize = registry.sloptimize;
  } else if (persisted && persisted.sloptimize) {
    sloptimize = persisted.sloptimize;
  } else {
    sloptimize = 'auto';
  }

  let graphNavigation;
  if (options.graphNavigationMode !== undefined && options.graphNavigationMode !== null && String(options.graphNavigationMode).trim() !== '') {
    graphNavigation = normalizeToolingMode(options.graphNavigationMode, '--graph-nav', { allowEmptyDefault: false });
  } else if (env.CREW_GRAPH_NAVIGATION_MODE !== undefined && String(env.CREW_GRAPH_NAVIGATION_MODE).trim() !== '') {
    graphNavigation = normalizeToolingMode(env.CREW_GRAPH_NAVIGATION_MODE, 'CREW_GRAPH_NAVIGATION_MODE', { allowEmptyDefault: false });
  } else if (registry && registry.graphNavigation) {
    graphNavigation = registry.graphNavigation;
  } else if (persisted && persisted.graphNavigation) {
    graphNavigation = persisted.graphNavigation;
  } else {
    graphNavigation = 'auto';
  }

  const sloptimizePromptPath =
    validatePromptPath(options.sloptimizePromptPath, 'sloptimize.md') ||
    validatePromptPath(env.CREW_SLOPTIMIZE_PROMPT, 'sloptimize.md') ||
    (registry && registry.sloptimizePromptPath) ||
    (persisted && persisted.sloptimizePromptPath) ||
    null;

  const graphNavigationPromptPath =
    validatePromptPath(options.graphNavigationPromptPath, 'graph-navigation.md') ||
    validatePromptPath(env.CREW_GRAPH_NAVIGATION_PROMPT, 'graph-navigation.md') ||
    (registry && registry.graphNavigationPromptPath) ||
    (persisted && persisted.graphNavigationPromptPath) ||
    null;

  return {
    sloptimize,
    graphNavigation,
    sloptimizePromptPath,
    graphNavigationPromptPath,
    stDisabled: sloptimize === 'disabled' || isStDisabledEnv(env),
  };
}

function persistStandaloneToolingConfig(tooling, options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const configPath = toolingConfigPath(env);
  const configDir = path.dirname(configPath);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      persisted: false,
      configPath,
      tooling,
      action: `would persist tooling (sloptimize=${tooling.sloptimize}, graphNavigation=${tooling.graphNavigation}) -> ${configPath}`,
    };
  }

  if (fs.existsSync(configDir) && fs.lstatSync(configDir).isSymbolicLink()) {
    throw new Error(`Refusing to write into symlinked config directory: ${configDir}`);
  }
  if (fs.existsSync(configPath) && fs.lstatSync(configPath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlinked config file: ${configPath}`);
  }
  assertNoAncestorSymlinks(configPath, 'tooling config');

  const existing = readSafeJsonFile(configPath) || {};
  const merged = {
    ...existing,
    toolingIntegration: {
      sloptimize: tooling.sloptimize,
      graphNavigation: tooling.graphNavigation,
      sloptimizePromptPath: tooling.sloptimizePromptPath || null,
      graphNavigationPromptPath: tooling.graphNavigationPromptPath || null,
      updatedAt: new Date().toISOString(),
    },
  };

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeAtomicNoFollow(configPath, JSON.stringify(merged, null, 2) + '\n', 'tooling config', 0o600);

  return {
    ok: true,
    dryRun: false,
    persisted: true,
    configPath,
    tooling,
    action: `persisted tooling (sloptimize=${tooling.sloptimize}, graphNavigation=${tooling.graphNavigation}) -> ${configPath}`,
  };
}

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key];
  }
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function findExecutableOnPath(binaryName, env = process.env) {
  const safeEnv = env || process.env;
  const rawPath = String(getEnvCaseInsensitive(safeEnv, 'PATH') || '');
  if (!rawPath) return null;
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const dirs = rawPath.split(sep).filter(Boolean);
  const rawPathext = isWin ? getEnvCaseInsensitive(safeEnv, 'PATHEXT') : null;
  const exts = isWin
    ? (rawPathext
        ? String(rawPathext)
            .split(';')
            .map((e) => e.trim())
            .filter((e) => e && SAFE_WIN_EXE_EXTS.has(e.toLowerCase()))
        : ['.exe', '.cmd', '.bat'])
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (isWin) return candidate;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function isNonSymlinkDir(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isNonSymlinkFile(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isRegularExecutableNoSymlink(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || CONTROL_CHAR_RE.test(candidatePath)) {
    return false;
  }
  try {
    const resolved = path.resolve(candidatePath);
    assertNoAncestorSymlinks(resolved, 'propeller-graph binary');
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(resolved, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findPropellerGraphExecutable(env = process.env) {
  const safeEnv = env || process.env;
  const fromPath = findExecutableOnPath('propeller-graph', safeEnv);
  if (fromPath) return fromPath;

  const rawXdg = String(getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME') || '').trim();
  const home = getHomeDir(safeEnv);
  const configBase = rawXdg || (home ? path.join(home, '.config') : '');
  if (!configBase || CONTROL_CHAR_RE.test(configBase)) return null;

  const binDir = path.join(configBase, 'propellerhead', 'bin');
  const binNames = process.platform === 'win32'
    ? ['propeller-graph.exe', 'propeller-graph']
    : ['propeller-graph'];
  for (const binName of binNames) {
    const candidate = path.join(binDir, binName);
    if (isRegularExecutableNoSymlink(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function probeWorktreeTooling(cwd = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  const safeCwd = cwd || process.cwd();
  const hasSt = Boolean(findExecutableOnPath('st', safeEnv));
  const hasPropellerGraph = Boolean(findPropellerGraphExecutable(safeEnv));

  const graphOutDir = path.join(safeCwd, '.propellerhead-graph');
  const graphFile = path.join(graphOutDir, 'graph.json');
  const hasWorktreeGraph = isNonSymlinkDir(graphOutDir) && isNonSymlinkFile(graphFile);

  const hasSloptimizeDir = isNonSymlinkDir(path.join(safeCwd, '.sloptimize'));
  const hasSlopServerEnv = Boolean(safeEnv && String(safeEnv.SLOP_SERVER_URL || '').trim());

  const isGraphReady =
    (hasSt && (hasWorktreeGraph || hasSloptimizeDir || hasSlopServerEnv)) ||
    (hasPropellerGraph && hasWorktreeGraph);

  return {
    hasSt,
    hasPropellerGraph,
    hasWorktreeGraph,
    hasSloptimizeDir,
    hasSlopServerEnv,
    isGraphReady,
  };
}

function resolveRuntimeToolingState(cwd = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  const persisted = readPersistedToolingConfig(safeEnv);
  const registry = readCrewRegistryTooling(safeEnv);

  const sloptimizeMode =
    tryNormalizeToolingMode(safeEnv.CREW_SLOPTIMIZE_MODE) ||
    (persisted && persisted.sloptimize) ||
    (registry && registry.sloptimize) ||
    'auto';

  const graphNavigationMode =
    tryNormalizeToolingMode(safeEnv.CREW_GRAPH_NAVIGATION_MODE) ||
    (persisted && persisted.graphNavigation) ||
    (registry && registry.graphNavigation) ||
    'auto';

  const stDisabled =
    isStDisabledEnv(safeEnv) ||
    sloptimizeMode === 'disabled' ||
    String(safeEnv.CREW_SLOPTIMIZE_ENABLED || '').trim() === '0';

  const graphDisabled =
    graphNavigationMode === 'disabled' ||
    String(safeEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '0';

  const probe = probeWorktreeTooling(cwd, safeEnv);

  const sloptimizeActive =
    !stDisabled && (probe.hasSt || String(safeEnv.CREW_SLOPTIMIZE_ENABLED || '').trim() === '1');

  const graphActive =
    !graphDisabled &&
    (graphNavigationMode === 'enabled'
      ? probe.hasSt || probe.hasPropellerGraph || String(safeEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '1'
      : probe.isGraphReady || String(safeEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '1');

  const sloptimizePromptPath = sloptimizeActive
    ? validatePromptPath(safeEnv.CREW_SLOPTIMIZE_PROMPT, 'sloptimize.md') ||
      validatePromptPath(persisted && persisted.sloptimizePromptPath, 'sloptimize.md') ||
      validatePromptPath(registry && registry.sloptimizePromptPath, 'sloptimize.md') ||
      null
    : null;

  const graphNavigationPromptPath = graphActive
    ? validatePromptPath(safeEnv.CREW_GRAPH_NAVIGATION_PROMPT, 'graph-navigation.md') ||
      validatePromptPath(persisted && persisted.graphNavigationPromptPath, 'graph-navigation.md') ||
      validatePromptPath(registry && registry.graphNavigationPromptPath, 'graph-navigation.md') ||
      null
    : null;

  return {
    sloptimizeMode,
    graphNavigationMode,
    stDisabled,
    graphDisabled,
    sloptimizeActive,
    graphActive,
    sloptimizePromptPath,
    graphNavigationPromptPath,
    probe,
  };
}

function formatStandaloneToolingContext(cwd = process.cwd(), env = process.env) {
  const state = resolveRuntimeToolingState(cwd, env);
  const lines = [];

  if (state.stDisabled) {
    lines.push(
      '- SlopTimize (st): disabled (ST_DISABLED=1 / mode=disabled); run ordinary shell commands directly with zero st prefixing.'
    );
  } else if (state.sloptimizeActive) {
    lines.push(
      `- SlopTimize (st): active (mode=${state.sloptimizeMode}); prefix shell commands with st for token savings (st proxy <cmd> only on unusable output) and lazy-load $CREW_SLOPTIMIZE_PROMPT (or prompts/sloptimize.md) only when needed.`
    );
  } else if (state.sloptimizeMode === 'enabled') {
    lines.push(
      '- SlopTimize (st): unavailable (st binary not found on PATH); run ordinary shell commands directly with zero st prefixing.'
    );
  }

  if (state.graphDisabled) {
    lines.push('- Graph Navigation: disabled; use ordinary search/reads and skip graph tools.');
  } else if (state.graphActive) {
    const caps = [];
    if (state.probe.hasSt) caps.push('st');
    if (state.probe.hasPropellerGraph && (state.probe.hasWorktreeGraph || state.graphNavigationMode === 'enabled')) {
      caps.push('propeller-graph');
    }
    lines.push(
      `- Graph Navigation: active (mode=${state.graphNavigationMode}${caps.length ? `, ${caps.join('+')}` : ''}); lazy-load $CREW_GRAPH_NAVIGATION_PROMPT (or prompts/graph-navigation.md) only for cross-file symbol/caller/flow tasks.`
    );
  } else if (state.graphNavigationMode === 'enabled') {
    lines.push('- Graph Navigation: unavailable (graph binaries not found on PATH); use ordinary search/reads.');
  }

  return lines.length > 0 ? 'Standalone Tooling Policy:\n' + lines.join('\n') : '';
}

module.exports = {
  VALID_TOOLING_MODES,
  SLOPTIMIZE_PROMPT_REL,
  GRAPH_NAVIGATION_PROMPT_REL,
  normalizeToolingMode,
  isStDisabledEnv,
  toolingConfigPath,
  validatePromptPath,
  readPersistedToolingConfig,
  readCrewRegistryTooling,
  resolveToolingIntegrationOptions,
  persistStandaloneToolingConfig,
  findExecutableOnPath,
  findPropellerGraphExecutable,
  probeWorktreeTooling,
  resolveRuntimeToolingState,
  formatStandaloneToolingContext,
};
