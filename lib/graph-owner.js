'use strict';

// Zero-dependency Graph Ownership & `crew-graph` Coordinator (`lib/graph-owner.js`).
//
// Implements Option A alignment between solo Crew personas (`propellerhead`) and CrewFlashMob:
//   - Solo mode: PropellerHead installs `crew-graph` from `openasocket/crew-graph` and builds
//     `.crew/graph.json` with `--owner propellerhead --respect-owner`.
//   - CrewFlashMob ownership takeover: when `$CREW_CONFIG_DIR/graph-owner.json` (or `.crew/graph.json`)
//     records `owner === "crew-flashmob"`, PropellerHead yields writes, skips overwriting `.crew/graph.json`,
//     reads `.crew/graph.json` (with read-only legacy fallback `.propellerhead-graph/graph.json` ->
//     `rustygraphify-out/graph.json`), and delegates refreshes to `crew-flashmob graph refresh`.
//
// Security invariants:
//   - Fail-closed symlink rejection via `lib/fs-safe.js` (`assertNoAncestorSymlinks`, `assertNotSymlinkIfExists`,
//     `readRegularFileBounded`).
//   - POSIX `X_OK` & safe Windows `PATHEXT` executable checks; symlinked binaries ignored/rejected.
//   - Zero non-crypto randomness, zero subshell invocation, zero hardcoded local home paths.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  parseJsonPlainObject,
} = require('./fs-safe');

const PERSONA_GRAPH_OWNER = 'propellerhead';
const FLASHMOB_OWNER = 'crew-flashmob';
const CREW_GRAPH_BINARY = 'crew-graph';
const CREW_GRAPH_REPO = 'openasocket/crew-graph';
const CREW_GRAPH_REPO_URL = `https://github.com/${CREW_GRAPH_REPO}`;
const CREW_GRAPH_GIT_URL = `${CREW_GRAPH_REPO_URL}.git`;
const CREW_GRAPH_STORE_REL = path.join('.crew', 'graph.json');
const CREW_GRAPH_STORE_POSIX = '.crew/graph.json';
const LEGACY_PROPELLER_STORE_REL = path.join('.propellerhead-graph', 'graph.json');
const LEGACY_RUSTY_STORE_REL = path.join('rustygraphify-out', 'graph.json');

const GRAPH_STORE_CANDIDATES = Object.freeze([
  Object.freeze({ rel: '.crew/graph.json', source: 'crew-graph', canonical: true }),
  Object.freeze({ rel: '.propellerhead-graph/graph.json', source: 'propeller-graph', canonical: false }),
  Object.freeze({ rel: 'rustygraphify-out/graph.json', source: 'legacy-graph', canonical: false }),
]);

const FLASHMOB_REFRESH_COMMAND = 'crew-flashmob graph refresh';
const FLASHMOB_BUILD_COMMAND = 'crew-flashmob graph build';
const FLASHMOB_UPGRADE_COMMAND = 'crew-flashmob graph upgrade';
const MIN_CREW_GRAPH_VERSION = '0.4.0';
const DEFAULT_VERSION_TIMEOUT_MS = 3000;
const SEMVER_TOKEN_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;
const OWNER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const MAX_OWNER_FILE_BYTES = 16 * 1024;
const MAX_GRAPH_META_BYTES = 8 * 1024 * 1024;
const SAFE_WIN_EXE_EXTS = new Set(['.exe', '.cmd', '.bat']);

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key];
  }
  const upper = String(key).toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function getExplicitHomeDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const raw = getEnvCaseInsensitive(safeEnv, 'HOME') || getEnvCaseInsensitive(safeEnv, 'USERPROFILE');
  if (typeof raw === 'string' && raw.trim() && !CONTROL_CHAR_RE.test(raw)) {
    return path.resolve(raw.trim());
  }
  return null;
}

function resolveCrewConfigBase(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const rawCrewDir = getEnvCaseInsensitive(safeEnv, 'CREW_CONFIG_DIR');
  if (typeof rawCrewDir === 'string' && rawCrewDir.trim()) {
    if (CONTROL_CHAR_RE.test(rawCrewDir)) {
      throw new Error('Invalid CREW_CONFIG_DIR path');
    }
    return path.resolve(rawCrewDir.trim());
  }
  const rawXdg = getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME');
  if (typeof rawXdg === 'string' && rawXdg.trim()) {
    if (CONTROL_CHAR_RE.test(rawXdg)) {
      throw new Error('Invalid XDG_CONFIG_HOME path');
    }
    return path.join(path.resolve(rawXdg.trim()), 'crew');
  }
  const explicitHome = getExplicitHomeDir(safeEnv);
  const home = explicitHome || os.homedir();
  return path.join(path.resolve(home), '.config', 'crew');
}

function resolveStopDirForConfig(configDir, env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const home = getExplicitHomeDir(safeEnv) || path.resolve(os.homedir());
  const resolvedCfg = path.resolve(configDir);
  if (resolvedCfg === home || resolvedCfg.startsWith(`${home}${path.sep}`)) {
    return home;
  }
  return path.dirname(resolvedCfg);
}

function isValidOwnerId(raw) {
  return typeof raw === 'string' && OWNER_ID_RE.test(raw.trim());
}

function isEnclaveBlocked(env = process.env, explicitEnclave = false) {
  if (explicitEnclave === true) return true;
  if (!env || typeof env !== 'object') return false;
  const enc = String(getEnvCaseInsensitive(env, 'CREW_ENCLAVE') || '').trim().toLowerCase();
  const noNet = String(getEnvCaseInsensitive(env, 'CREW_NO_NETWORK') || '').trim().toLowerCase();
  return enc === '1' || enc === 'true' || enc === 'yes' || noNet === '1' || noNet === 'true' || noNet === 'yes';
}

function parseSemverParts(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const m = SEMVER_TOKEN_RE.exec(trimmed);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  const prerelease = m[4] || '';
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`,
  };
}

/**
 * Extract a normalized semver string from `crew-graph --version` stdout/stderr
 * (e.g. `crew-graph 0.4.0` -> `0.4.0`). Linear O(N) token scan (zero ReDoS).
 */
function parseCrewGraphVersion(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const bounded = raw.slice(0, 512);
  for (const tok of bounded.split(/[\s,();]+/)) {
    if (!tok) continue;
    const parsed = parseSemverParts(tok);
    if (parsed) return parsed.normalized;
  }
  return null;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(String(a || ''));
  const pb = parseSemverParts(String(b || ''));
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

/**
 * Offline `<10 ms` binary version probe (`crew-graph --version`, `shell: false`, scrubbed env).
 */
function getCrewGraphVersion(binPath, options = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) return null;
  const env = options.env || process.env;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 10000)
    : DEFAULT_VERSION_TIMEOUT_MS;
  try {
    const { scrubChildEnv } = require('../engine/compact');
    const res = spawnFn(binPath, ['--version'], {
      encoding: 'utf8',
      shell: false,
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    });
    if (!res || res.error || res.status !== 0) return null;
    return parseCrewGraphVersion(`${String(res.stdout || '')}\n${String(res.stderr || '')}`);
  } catch {
    return null;
  }
}

function resolveGraphOwnerPath(env = process.env, crewConfigDir = null) {
  const configDir = crewConfigDir ? path.resolve(crewConfigDir) : resolveCrewConfigBase(env);
  return {
    configDir,
    ownerPath: path.join(configDir, 'graph-owner.json'),
  };
}

/**
 * Read `$CREW_CONFIG_DIR/graph-owner.json` fail-closed.
 * Throws on symlink tampering; returns `{ exists: false, ownedByFlashmob: false }` when absent.
 */
function readGlobalGraphOwner(options = {}) {
  const env = options.env || process.env;
  const { configDir, ownerPath } = resolveGraphOwnerPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDirForConfig(configDir, env);

  assertNoAncestorSymlinks(ownerPath, 'graph-owner.json', stopDir);
  const st = assertNotSymlinkIfExists(ownerPath, 'graph-owner.json');
  if (!st || !st.isFile()) {
    return {
      exists: false,
      owner: null,
      ownedByFlashmob: false,
      schemaVersion: null,
      updatedAt: null,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
    };
  }

  const raw = readRegularFileBounded(ownerPath, MAX_OWNER_FILE_BYTES, 'graph-owner.json', stopDir);
  let parsed = null;
  try {
    parsed = parseJsonPlainObject(raw, 'graph-owner.json');
  } catch {
    return {
      exists: true,
      owner: null,
      ownedByFlashmob: false,
      schemaVersion: null,
      updatedAt: null,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
    };
  }

  const owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  const schemaVersion = Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : null;
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;

  return {
    exists: true,
    owner,
    ownedByFlashmob: owner === FLASHMOB_OWNER,
    schemaVersion,
    updatedAt,
    ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
  };
}

/**
 * Read the `"owner"` field of `<rootDir>/.crew/graph.json` fail-closed on symlinks.
 */
function readRepoGraphOwner(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || CONTROL_CHAR_RE.test(rootDir)) {
    throw new Error(`Invalid root directory: ${String(rootDir)}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const graphPath = path.join(resolvedRoot, CREW_GRAPH_STORE_REL);
  assertNoAncestorSymlinks(graphPath, 'graph.json', resolvedRoot);
  const st = assertNotSymlinkIfExists(graphPath, 'graph.json');
  if (!st || !st.isFile()) {
    return {
      exists: false,
      owner: null,
      ownedByFlashmob: false,
      schema: null,
      path: CREW_GRAPH_STORE_POSIX,
    };
  }

  const raw = readRegularFileBounded(graphPath, MAX_GRAPH_META_BYTES, 'graph.json', resolvedRoot);
  let parsed = null;
  try {
    parsed = parseJsonPlainObject(raw, 'graph.json');
  } catch {
    return {
      exists: true,
      owner: null,
      ownedByFlashmob: false,
      schema: null,
      path: CREW_GRAPH_STORE_POSIX,
    };
  }

  const owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  const schema = typeof parsed.schema === 'string' ? parsed.schema : null;

  return {
    exists: true,
    owner,
    ownedByFlashmob: owner === FLASHMOB_OWNER,
    schema,
    path: CREW_GRAPH_STORE_POSIX,
  };
}

/**
 * Combine `$CREW_CONFIG_DIR/graph-owner.json` and `<rootDir>/.crew/graph.json` ownership.
 */
function resolveEffectiveGraphOwnership(rootDir = null, options = {}) {
  const globalOwner = readGlobalGraphOwner(options);
  const repoOwner = rootDir ? readRepoGraphOwner(rootDir) : null;
  const ownedByFlashmob = Boolean(
    globalOwner.ownedByFlashmob || (repoOwner && repoOwner.ownedByFlashmob)
  );
  let owner = null;
  let source = null;
  if (globalOwner.ownedByFlashmob) {
    owner = FLASHMOB_OWNER;
    source = 'global-config';
  } else if (repoOwner && repoOwner.ownedByFlashmob) {
    owner = FLASHMOB_OWNER;
    source = 'repo-graph';
  } else if (repoOwner && repoOwner.owner) {
    owner = repoOwner.owner;
    source = 'repo-graph';
  } else if (globalOwner.owner) {
    owner = globalOwner.owner;
    source = 'global-config';
  }

  return {
    ownedByFlashmob,
    owner,
    source,
    globalOwner,
    repoOwner,
    refreshCommand: FLASHMOB_REFRESH_COMMAND,
    buildCommand: FLASHMOB_BUILD_COMMAND,
  };
}

/**
 * Resolve the first existing non-symlink graph store in read-only fallback order:
 *   1. `.crew/graph.json`
 *   2. `.propellerhead-graph/graph.json`
 *   3. `rustygraphify-out/graph.json`
 * Throws fail-closed if any candidate directory or file is a symlink.
 */
function resolveExistingGraphStore(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || CONTROL_CHAR_RE.test(rootDir)) {
    throw new Error(`Invalid root directory: ${String(rootDir)}`);
  }
  const resolvedRoot = path.resolve(rootDir);

  for (const cand of GRAPH_STORE_CANDIDATES) {
    const absPath = path.join(resolvedRoot, ...cand.rel.split('/'));
    assertNoAncestorSymlinks(absPath, 'graph.json', resolvedRoot);
    const st = assertNotSymlinkIfExists(absPath, 'graph.json');
    if (st && st.isFile()) {
      return {
        found: true,
        path: absPath,
        rel: cand.rel,
        source: cand.source,
        canonical: cand.canonical,
      };
    }
  }

  return {
    found: false,
    path: path.join(resolvedRoot, CREW_GRAPH_STORE_REL),
    rel: CREW_GRAPH_STORE_POSIX,
    source: null,
    canonical: true,
  };
}

/**
 * Resolve the user-space install bin directory for solo `crew-graph` installation:
 * `$CREW_CONFIG_DIR/bin` -> `$XDG_CONFIG_HOME/crew/bin` -> `$HOME/.config/crew/bin`.
 */
function resolveCrewGraphInstallDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const rawCrewDir = getEnvCaseInsensitive(safeEnv, 'CREW_CONFIG_DIR');
  const rawXdg = getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME');
  let installDir = '';

  if (typeof rawCrewDir === 'string' && rawCrewDir.trim() !== '') {
    if (CONTROL_CHAR_RE.test(rawCrewDir)) {
      throw new Error('Unable to resolve valid CREW_CONFIG_DIR for crew-graph installation');
    }
    installDir = path.resolve(rawCrewDir.trim(), 'bin');
  } else if (typeof rawXdg === 'string' && rawXdg.trim() !== '') {
    if (CONTROL_CHAR_RE.test(rawXdg)) {
      throw new Error('Unable to resolve valid XDG_CONFIG_HOME for crew-graph installation');
    }
    installDir = path.resolve(rawXdg.trim(), 'crew', 'bin');
  } else {
    const home = getExplicitHomeDir(safeEnv) || os.homedir();
    if (!home || CONTROL_CHAR_RE.test(home)) {
      throw new Error('Unable to resolve valid XDG_CONFIG_HOME or HOME for crew-graph installation');
    }
    installDir = path.resolve(home, '.config', 'crew', 'bin');
  }

  const stopDir = resolveStopDirForConfig(path.dirname(installDir), safeEnv);
  assertNoAncestorSymlinks(installDir, 'crew-graph install dir', stopDir);
  const existing = assertNotSymlinkIfExists(installDir, 'crew-graph install dir');
  if (existing && !existing.isDirectory()) {
    throw new Error(`Refusing non-directory crew-graph install path: ${installDir}`);
  }
  return installDir;
}

function isRegularExecutableNoSymlink(candidatePath, stopDir = null) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || CONTROL_CHAR_RE.test(candidatePath)) {
    return false;
  }
  try {
    const resolved = path.resolve(candidatePath);
    assertNoAncestorSymlinks(resolved, 'crew-graph binary', stopDir);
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

function findExecutableOnPath(binaryName, env = process.env) {
  const safeEnv = env || process.env;
  const rawPath = String(getEnvCaseInsensitive(safeEnv, 'PATH') || '');
  if (!rawPath) return null;
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const dirs = rawPath
    .split(sep)
    .filter((d) => d && (isWin ? (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(d) || path.posix.isAbsolute(d)) : path.posix.isAbsolute(d)));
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

/**
 * Resolve `crew-graph` executable without leaking host user dirs into isolated test envs.
 */
function resolveCrewGraphBin(env = process.env, options = {}) {
  const safeEnv = env || process.env;
  const fromPath = findExecutableOnPath(CREW_GRAPH_BINARY, safeEnv);
  if (fromPath) return fromPath;

  const rawCrewDir = getEnvCaseInsensitive(safeEnv, 'CREW_CONFIG_DIR');
  const rawXdg = getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME');
  const explicitHome = getExplicitHomeDir(safeEnv);
  const hasAnyEnvDir =
    (typeof rawCrewDir === 'string' && rawCrewDir.trim() !== '') ||
    (typeof rawXdg === 'string' && rawXdg.trim() !== '') ||
    Boolean(explicitHome) ||
    Object.prototype.hasOwnProperty.call(safeEnv, 'PATH');

  const effectiveHome = explicitHome || (!hasAnyEnvDir ? os.homedir() : null);
  const binDirs = [];

  if (typeof rawCrewDir === 'string' && rawCrewDir.trim() !== '' && !CONTROL_CHAR_RE.test(rawCrewDir)) {
    binDirs.push(path.join(path.resolve(rawCrewDir.trim()), 'bin'));
  }
  if (typeof rawXdg === 'string' && rawXdg.trim() !== '' && !CONTROL_CHAR_RE.test(rawXdg)) {
    const xdgResolved = path.resolve(rawXdg.trim());
    binDirs.push(path.join(xdgResolved, 'crew', 'bin'));
    binDirs.push(path.join(xdgResolved, 'propellerhead', 'bin'));
  } else if (effectiveHome) {
    binDirs.push(path.join(effectiveHome, '.config', 'crew', 'bin'));
    binDirs.push(path.join(effectiveHome, '.config', 'propellerhead', 'bin'));
  }

  if (options.includeCargoBin !== false && effectiveHome) {
    binDirs.push(path.join(effectiveHome, '.cargo', 'bin'));
  }

  const binNames =
    process.platform === 'win32' ? ['crew-graph.exe', 'crew-graph'] : ['crew-graph'];

  for (const binDir of binDirs) {
    const stopDir = effectiveHome && binDir.startsWith(`${effectiveHome}${path.sep}`)
      ? effectiveHome
      : path.dirname(path.dirname(binDir));
    for (const binName of binNames) {
      const candidate = path.join(binDir, binName);
      if (isRegularExecutableNoSymlink(candidate, stopDir)) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

module.exports = {
  PERSONA_GRAPH_OWNER,
  FLASHMOB_OWNER,
  CREW_GRAPH_BINARY,
  CREW_GRAPH_REPO,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_GIT_URL,
  CREW_GRAPH_STORE_REL,
  CREW_GRAPH_STORE_POSIX,
  LEGACY_PROPELLER_STORE_REL,
  LEGACY_RUSTY_STORE_REL,
  GRAPH_STORE_CANDIDATES,
  FLASHMOB_REFRESH_COMMAND,
  FLASHMOB_BUILD_COMMAND,
  FLASHMOB_UPGRADE_COMMAND,
  MIN_CREW_GRAPH_VERSION,
  OWNER_ID_RE,
  MAX_OWNER_FILE_BYTES,
  MAX_GRAPH_META_BYTES,
  getEnvCaseInsensitive,
  isEnclaveBlocked,
  parseSemverParts,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  resolveGraphOwnerPath,
  readGlobalGraphOwner,
  readRepoGraphOwner,
  resolveEffectiveGraphOwnership,
  resolveExistingGraphStore,
  resolveCrewGraphInstallDir,
  isRegularExecutableNoSymlink,
  findExecutableOnPath,
  resolveCrewGraphBin,
};
