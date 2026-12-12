'use strict';
/**
 * Zero-dependency, zero-token daily (24-hour) solo auto-update checker &
 * CLI-harness updater for PropellerHead.
 *
 * - Defers automatically to CrewFlashMob (`status: "deferred_to_flashmob"`) when
 *   `$CREW_CONFIG_DIR/registry/personas/flashmob.json` is present and CrewFlashMob
 *   persona auto-updates are active in `$CREW_CONFIG_DIR/auto-update.json`.
 * - Persists state atomically (0o600, symlink fail-closed via lstatSync) in
 *   `$CREW_CONFIG_DIR/auto-update/propellerhead.json` with an exclusive lockfile
 *   (`propellerhead.lock`, 5-minute stale guard).
 * - Default cadence: `DEFAULT_INTERVAL_HOURS = 24` (configurable 1..168h; disableable
 *   via `CREW_AUTO_UPDATE=0`, `PROPELLERHEAD_AUTO_UPDATE=0`, or config).
 * - Applies updates automatically ONLY inside supported CLI harnesses — never
 *   inside Crew Desktop (`CREW_APP=1`), test contexts, or under `CREW_ENCLAVE=1` /
 *   `CREW_NO_NETWORK=1`.
 * - Never overwrites a dirty local git worktree (reports `update_available`).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  resolveCrewConfigDir,
  detectHarness,
  SUPPORTED_ENSEMBLE_HARNESSES,
} = require('../hooks/ensemble');

const ROOT = path.resolve(__dirname, '..');
const CLI_SELF_PATH = __filename;

const PERSONA_ID = 'propellerhead';
const AUTO_UPDATE_SCHEMA_VERSION = 1;
const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 168;
const MAX_STATE_FILE_BYTES = 16 * 1024;
const MAX_GITHUB_RESPONSE_BYTES = 256 * 1024;
const MAX_AUTO_UPDATE_CLI_BYTES = 8192;
const DEFAULT_HTTP_TIMEOUT_MS = 5000;
const DEFAULT_GIT_TIMEOUT_MS = 20000;
const DEFAULT_INSTALL_TIMEOUT_MS = 45000;
const LOCK_STALE_MS = 5 * 60 * 1000;

const REPO_SLUG = 'openasocket/PropellerHead';
const REPO_GIT_URL = `https://github.com/${REPO_SLUG}.git`;
const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;

const CLI_HARNESS_IDS = Object.freeze(
  new Set([
    'claude',
    'codex',
    'antigravity',
    'grok',
    'gemini',
    'copilot',
    'pi',
    'opencode',
    'cursor',
  ])
);

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  grok: 'grok',
  'grok-cli': 'grok',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  pi: 'pi',
  omp: 'pi',
  'oh-my-pi': 'pi',
  opencode: 'opencode',
  kilo: 'opencode',
  kilocode: 'opencode',
  crew: 'crew',
  'crew-app': 'crew',
});

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'protocol.file.allow=never',
]);

const DANGEROUS_CHILD_ENV_KEYS = Object.freeze(
  new Set([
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
  ])
);

const VALID_SEMVER_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;

function sanitizeShortText(raw, maxLen = 160) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = VALID_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] ? `-${match[4]}` : '';
  return `${major}.${minor}.${patch}${pre}`;
}

function parseSemverParts(raw) {
  const norm = normalizeSemver(raw);
  if (!norm) return null;
  const match = VALID_SEMVER_RE.exec(norm);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/**
 * Compare two semver strings (`a` vs `b`).
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid.
 */
function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function parseIntervalHours(raw, fallback = DEFAULT_INTERVAL_HOURS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_INTERVAL_HOURS || n > MAX_INTERVAL_HOURS) {
    throw new Error(
      `Invalid auto-update interval "${raw}": expected integer hours between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`
    );
  }
  return n;
}

function parseEnvBool(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return null;
}

function isTestContext(env = process.env) {
  const safe = env && typeof env === 'object' ? env : process.env;
  if (safe.NODE_TEST_CONTEXT && String(safe.NODE_TEST_CONTEXT).trim() !== '') return true;
  if (safe.JEST_WORKER_ID && String(safe.JEST_WORKER_ID).trim() !== '') return true;
  if (safe.VITEST && String(safe.VITEST).trim() !== '') return true;
  if (safe.MOCHA_COLORS && String(safe.MOCHA_COLORS).trim() !== '') return true;
  if (String(safe.NODE_ENV || '').trim().toLowerCase() === 'test') return true;
  return false;
}

function isEnclaveOrNoNetwork(env = process.env) {
  const safe = env && typeof env === 'object' ? env : process.env;
  return (
    parseEnvBool(safe.CREW_ENCLAVE) === true ||
    parseEnvBool(safe.CREW_NO_NETWORK) === true
  );
}

function normalizeHarnessId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, key)) {
    return HARNESS_ALIASES[key];
  }
  return SUPPORTED_ENSEMBLE_HARNESSES.includes(key) || key === 'crew' ? key : null;
}

function isRunningInCliHarness(env = process.env, explicitHarness = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  // Crew Desktop sets CREW_APP — never auto-update as a CLI harness there.
  if (
    safeEnv.CREW_APP &&
    String(safeEnv.CREW_APP).trim() !== '' &&
    parseEnvBool(safeEnv.CREW_APP) !== false &&
    !explicitHarness
  ) {
    return { isCliHarness: false, harness: 'crew', source: 'env:CREW_APP' };
  }

  if (explicitHarness) {
    const normalized = normalizeHarnessId(String(explicitHarness));
    if (!normalized) {
      return { isCliHarness: false, harness: 'unknown', source: 'invalid' };
    }
    return {
      isCliHarness: CLI_HARNESS_IDS.has(normalized),
      harness: normalized,
      source: 'explicit',
    };
  }

  let detected = null;
  try {
    detected = detectHarness(safeEnv);
  } catch {
    detected = null;
  }
  const host = detected ? String(detected).toLowerCase() : 'unknown';
  return {
    isCliHarness: CLI_HARNESS_IDS.has(host),
    harness: host,
    source: detected ? 'env' : 'none',
  };
}

function scrubChildEnv(env = process.env) {
  const safe = env && typeof env === 'object' ? env : process.env;
  const cleaned = {};
  for (const [k, v] of Object.entries(safe)) {
    if (DANGEROUS_CHILD_ENV_KEYS.has(k.toUpperCase())) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

function readManifestVersionSafe(filePath, stopDir) {
  try {
    assertNoAncestorSymlinks(filePath, 'manifest', stopDir);
    const st = assertNotSymlinkIfExists(filePath, 'manifest');
    if (!st || !st.isFile() || st.size <= 0 || st.size > 65536) return null;
    const raw = readRegularFileBounded(filePath, 65536, 'manifest', stopDir);
    const parsed = parseJsonPlainObject(raw, 'manifest');
    return normalizeSemver(parsed && parsed.version);
  } catch {
    return null;
  }
}

function readInstalledVersion(rootDir = ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  return readManifestVersionSafe(path.join(resolvedRoot, 'package.json'), resolvedRoot) || '0.0.0';
}

function resolveAutoUpdatePaths(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const stateDir = path.join(cfgDir, 'auto-update');
  return {
    cfgDir,
    stateDir,
    statePath: path.join(stateDir, `${PERSONA_ID}.json`),
    lockPath: path.join(stateDir, `${PERSONA_ID}.lock`),
    flashmobRegistryPath: path.join(cfgDir, 'registry', 'personas', 'flashmob.json'),
    flashmobConfigPath: path.join(cfgDir, 'auto-update.json'),
  };
}

/**
 * Defer solo updates to CrewFlashMob when CrewFlashMob is installed and its
 * persona auto-update loop is active.
 */
function shouldDeferToFlashMob(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const { cfgDir, flashmobRegistryPath, flashmobConfigPath } = resolveAutoUpdatePaths(safeEnv);

  let regStat;
  try {
    assertNoAncestorSymlinks(flashmobRegistryPath, 'flashmob registry', cfgDir);
    regStat = assertNotSymlinkIfExists(flashmobRegistryPath, 'flashmob registry');
  } catch {
    return { defer: false, reason: 'flashmob_registry_invalid' };
  }
  if (!regStat || !regStat.isFile()) {
    return { defer: false, reason: 'flashmob_not_installed' };
  }

  if (parseEnvBool(safeEnv.CREW_AUTO_UPDATE_PERSONAS) === false) {
    return { defer: false, reason: 'flashmob_personas_disabled_env' };
  }

  let cfgStat;
  try {
    assertNoAncestorSymlinks(flashmobConfigPath, 'flashmob auto-update config', cfgDir);
    cfgStat = assertNotSymlinkIfExists(flashmobConfigPath, 'flashmob auto-update config');
  } catch {
    return { defer: false, reason: 'flashmob_config_symlink' };
  }

  if (!cfgStat) {
    // CrewFlashMob defaults to enabled: true, updatePersonas: true
    return { defer: true, reason: 'flashmob_active' };
  }
  if (!cfgStat.isFile() || cfgStat.size <= 0 || cfgStat.size > MAX_STATE_FILE_BYTES) {
    return { defer: true, reason: 'flashmob_default' };
  }

  try {
    const raw = readRegularFileBounded(
      flashmobConfigPath,
      MAX_STATE_FILE_BYTES,
      'flashmob auto-update config',
      cfgDir
    );
    const parsed = parseJsonPlainObject(raw, 'flashmob auto-update config');
    if (parsed.enabled === false) {
      return { defer: false, reason: 'flashmob_disabled' };
    }
    if (parsed.updatePersonas === false) {
      return { defer: false, reason: 'flashmob_personas_disabled' };
    }
    return { defer: true, reason: 'flashmob_active' };
  } catch {
    return { defer: true, reason: 'flashmob_default' };
  }
}

function defaultAutoUpdateState(rootDir = ROOT) {
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    persona: PERSONA_ID,
    enabled: true,
    intervalHours: DEFAULT_INTERVAL_HOURS,
    installedVersion: readInstalledVersion(rootDir),
    latestVersion: null,
    lastCheckedAt: null,
    lastCheckStatus: 'idle',
    lastUpdatedAt: null,
    lastUpdatedFrom: null,
    lastHarness: null,
    lastError: null,
    sourceRepo: REPO_SLUG,
  };
}

function readAutoUpdateState(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const defaults = defaultAutoUpdateState(rootDir);
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  let merged = { ...defaults };
  try {
    assertNoAncestorSymlinks(statePath, 'auto-update state', cfgDir);
    const st = assertNotSymlinkIfExists(statePath, 'auto-update state');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_STATE_FILE_BYTES) {
      const raw = readRegularFileBounded(statePath, MAX_STATE_FILE_BYTES, 'auto-update state', cfgDir);
      const parsed = parseJsonPlainObject(raw, 'auto-update state');
      const intervalHours = Number.isInteger(parsed.intervalHours) &&
        parsed.intervalHours >= MIN_INTERVAL_HOURS &&
        parsed.intervalHours <= MAX_INTERVAL_HOURS
        ? parsed.intervalHours
        : DEFAULT_INTERVAL_HOURS;
      merged = {
        ...defaults,
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
        intervalHours,
        installedVersion: defaults.installedVersion,
        latestVersion: normalizeSemver(parsed.latestVersion),
        lastCheckedAt: typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim()
          ? parsed.lastCheckedAt.trim()
          : null,
        lastCheckStatus: typeof parsed.lastCheckStatus === 'string' && parsed.lastCheckStatus.trim()
          ? sanitizeShortText(parsed.lastCheckStatus, 40)
          : 'idle',
        lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' && parsed.lastUpdatedAt.trim()
          ? parsed.lastUpdatedAt.trim()
          : null,
        lastUpdatedFrom: normalizeSemver(parsed.lastUpdatedFrom),
        lastHarness: typeof parsed.lastHarness === 'string' && parsed.lastHarness.trim()
          ? sanitizeShortText(parsed.lastHarness, 32)
          : null,
        lastError: sanitizeShortText(parsed.lastError, 160),
      };
    }
  } catch {
    // Fail open to safe defaults if state is absent or unreadable
  }

  if (
    parseEnvBool(env.CREW_AUTO_UPDATE) === false ||
    parseEnvBool(env.PROPELLERHEAD_AUTO_UPDATE) === false
  ) {
    merged.enabled = false;
  }

  return merged;
}

function writeAutoUpdateState(nextState, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const { cfgDir, stateDir, statePath } = resolveAutoUpdatePaths(env);

  assertNoAncestorSymlinks(statePath, 'auto-update state', cfgDir);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(statePath, 'auto-update state', cfgDir);
  assertNotSymlinkIfExists(statePath, 'auto-update state');

  const defaults = defaultAutoUpdateState(rootDir);
  const payload = {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    persona: PERSONA_ID,
    enabled: typeof nextState.enabled === 'boolean' ? nextState.enabled : defaults.enabled,
    intervalHours: parseIntervalHours(nextState.intervalHours, defaults.intervalHours),
    installedVersion: normalizeSemver(nextState.installedVersion) || defaults.installedVersion,
    latestVersion: normalizeSemver(nextState.latestVersion),
    lastCheckedAt: typeof nextState.lastCheckedAt === 'string' && nextState.lastCheckedAt.trim()
      ? nextState.lastCheckedAt.trim()
      : null,
    lastCheckStatus: sanitizeShortText(nextState.lastCheckStatus, 40) || 'idle',
    lastUpdatedAt: typeof nextState.lastUpdatedAt === 'string' && nextState.lastUpdatedAt.trim()
      ? nextState.lastUpdatedAt.trim()
      : null,
    lastUpdatedFrom: normalizeSemver(nextState.lastUpdatedFrom),
    lastHarness: sanitizeShortText(nextState.lastHarness, 32),
    lastError: sanitizeShortText(nextState.lastError, 160),
    sourceRepo: REPO_SLUG,
  };

  writeAtomicNoFollow(
    statePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'auto-update state',
    0o600,
    cfgDir
  );
  return payload;
}

function updateAutoUpdateConfig(patch = {}, options = {}) {
  const current = readAutoUpdateState(options);
  const next = { ...current };
  if (patch.toggle === true) {
    next.enabled = !current.enabled;
  } else if (typeof patch.enabled === 'boolean') {
    next.enabled = patch.enabled;
  }
  if (patch.intervalHours !== undefined) {
    next.intervalHours = parseIntervalHours(patch.intervalHours, current.intervalHours);
  }
  return writeAutoUpdateState(next, options);
}

function isUpdateCheckDue(state, nowMs = Date.now()) {
  const s = state && typeof state === 'object' ? state : defaultAutoUpdateState();
  const intervalHours =
    Number.isInteger(s.intervalHours) &&
    s.intervalHours >= MIN_INTERVAL_HOURS &&
    s.intervalHours <= MAX_INTERVAL_HOURS
      ? s.intervalHours
      : DEFAULT_INTERVAL_HOURS;
  const intervalMs = intervalHours * 60 * 60 * 1000;

  if (!s.enabled) {
    return { due: false, reason: 'disabled', intervalMs, nextCheckAt: null };
  }
  if (!s.lastCheckedAt) {
    return { due: true, reason: 'never_checked', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const lastMs = Date.parse(s.lastCheckedAt);
  if (!Number.isFinite(lastMs)) {
    return { due: true, reason: 'invalid_timestamp', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const nextMs = lastMs + intervalMs;
  if (nowMs >= nextMs) {
    return { due: true, reason: 'interval_elapsed', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
  }
  return { due: false, reason: 'not_due', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
}

function tryAcquireUpdateLock(lockPath, stateDir, cfgDir, nowMs = Date.now()) {
  try {
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const existing = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (existing) {
      if (!existing.isFile()) return null;
      const ageMs = nowMs - existing.mtimeMs;
      if (ageMs < LOCK_STALE_MS) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
    const flags =
      fs.constants && fs.constants.O_CREAT && fs.constants.O_EXCL
        ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)
        : 'wx';
    const fd = fs.openSync(lockPath, flags, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date(nowMs).toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore cleanup races
      }
    };
  } catch {
    return null;
  }
}

function fetchJsonHttps(
  urlString,
  { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, userAgent = PERSONA_ID } = {},
  redirectsLeft = 3
) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(new Error(`Invalid URL: ${err.message}`));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Refusing non-HTTPS update check URL'));
      return;
    }

    const req = https.get(
      parsedUrl,
      {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (
          (status === 301 || status === 302 || status === 307 || status === 308) &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsedUrl).toString();
          } catch (err) {
            reject(new Error(`Invalid redirect URL: ${err.message}`));
            return;
          }
          fetchJsonHttps(nextUrl, { timeoutMs, userAgent }, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} from release check`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_GITHUB_RESPONSE_BYTES) {
            req.destroy(new Error('Release metadata exceeded 256 KiB cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks, total).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Invalid release JSON: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Release check timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function runGitSync(args, { cwd, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function runInstallAllScript(installScriptPath, { cwd, env, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS } = {}) {
  const res = spawnSync(process.execPath, [installScriptPath, '--no-pull'], {
    cwd,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function fetchLatestVersionViaGitTags({ env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, runGit = runGitSync } = {}) {
  const res = runGit(['ls-remote', '--tags', '--refs', REPO_GIT_URL, 'v*'], {
    env,
    timeoutMs,
  });
  if (!res || !res.ok || typeof res.stdout !== 'string') {
    return null;
  }
  let best = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('refs/tags/');
    if (idx < 0) continue;
    const tag = line.slice(idx + 'refs/tags/'.length).trim();
    const ver = normalizeSemver(tag);
    if (!ver) continue;
    if (ver.includes('-')) continue;
    if (!best || compareSemver(ver, best) > 0) {
      best = ver;
    }
  }
  return best;
}

async function fetchLatestReleaseVersion(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const installedVersion = opts.installedVersion || readInstalledVersion(opts.rootDir || ROOT);
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_HTTP_TIMEOUT_MS;
  const fetchHttps = typeof opts.fetchJsonHttps === 'function' ? opts.fetchJsonHttps : fetchJsonHttps;

  try {
    const body = await fetchHttps(GITHUB_LATEST_RELEASE_URL, {
      timeoutMs,
      userAgent: `${PERSONA_ID}/${installedVersion}`,
    });
    const ver = normalizeSemver(body && (body.tag_name || body.name));
    if (ver) {
      return { ok: true, version: ver, source: 'github-releases' };
    }
  } catch (httpErr) {
    const gitVer = fetchLatestVersionViaGitTags({
      env: opts.env || process.env,
      timeoutMs: Math.max(timeoutMs, 10000),
      runGit: typeof opts.runGit === 'function' ? opts.runGit : runGitSync,
    });
    if (gitVer) {
      return { ok: true, version: gitVer, source: 'git-tags' };
    }
    return {
      ok: false,
      version: null,
      error: sanitizeShortText(httpErr && httpErr.message ? httpErr.message : String(httpErr), 140),
    };
  }
  return { ok: false, version: null, error: 'Latest release did not contain a valid semver tag' };
}

function applyPropellerHeadUpdate({
  latestVersion,
  rootDir = ROOT,
  env = process.env,
  runGit = runGitSync,
  runInstall = runInstallAllScript,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const hasGitDir = fs.existsSync(path.join(resolvedRoot, '.git'));

  // Strategy 1: Local git checkout — refuse any dirty worktree or non-origin/main state
  if (hasGitDir) {
    const statusRes = runGit(['status', '--porcelain'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    if (!statusRes.ok || statusRes.stdout.trim() !== '') {
      return {
        ok: false,
        skippedDirtyWorktree: true,
        error: 'Local git checkout has uncommitted changes; skipping automatic update',
      };
    }
    const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotesRes = runGit(['remote'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotes = remotesRes.ok ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];

    if (!branchRes.ok || branchRes.stdout.trim() !== 'main' || !remotes.includes('origin')) {
      return {
        ok: false,
        skippedDirtyWorktree: true,
        error: 'Local git checkout is not on clean origin/main; skipping automatic update',
      };
    }

    const pullRes = runGit(['pull', '--ff-only', 'origin', 'main', '--tags'], {
      cwd: resolvedRoot,
      env,
      timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
    });
    if (!pullRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(pullRes.stderr || 'git pull --ff-only failed', 140),
      };
    }

    const installScript = path.join(resolvedRoot, 'scripts', 'install-all.js');
    try {
      assertNoAncestorSymlinks(installScript, 'install-all.js', resolvedRoot);
      const st = assertNotSymlinkIfExists(installScript, 'install-all.js');
      if (!st || !st.isFile()) {
        return { ok: false, error: 'scripts/install-all.js missing after git pull' };
      }
    } catch (err) {
      return { ok: false, error: sanitizeShortText(err.message, 140) };
    }

    const syncRes = runInstall(installScript, { cwd: resolvedRoot, env });
    if (!syncRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
      };
    }
    return {
      ok: true,
      method: 'git-ff-install',
      installedVersion: readInstalledVersion(resolvedRoot),
    };
  }

  // Strategy 2: Standalone/installed copy — shallow-clone v<latest> into private temp dir
  const safeVer = normalizeSemver(latestVersion);
  if (!safeVer) {
    return { ok: false, error: 'Invalid target version for standalone update' };
  }

  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `propellerhead-auto-update-${crypto.randomBytes(4).toString('hex')}-`)
  );
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmpDir, 0o700);
    } catch {
      // ignore chmod errors on unsupported filesystems
    }
  }

  try {
    const cloneDir = path.join(tmpDir, 'repo');
    const cloneRes = runGit(
      ['clone', '--depth', '1', '--branch', `v${safeVer}`, REPO_GIT_URL, cloneDir],
      { cwd: tmpDir, env, timeoutMs: DEFAULT_GIT_TIMEOUT_MS }
    );
    if (!cloneRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(cloneRes.stderr || `git clone v${safeVer} failed`, 140),
      };
    }

    const pkgVersion = readManifestVersionSafe(path.join(cloneDir, 'package.json'), cloneDir);
    const personaVersion = readManifestVersionSafe(path.join(cloneDir, 'crew-persona.json'), cloneDir);
    if (pkgVersion !== safeVer || personaVersion !== safeVer) {
      return {
        ok: false,
        error: `Cloned tag v${safeVer} manifest mismatch (package=${pkgVersion || 'invalid'}, persona=${personaVersion || 'invalid'})`,
      };
    }

    const installScript = path.join(cloneDir, 'scripts', 'install-all.js');
    try {
      assertNoAncestorSymlinks(installScript, 'install-all.js', cloneDir);
      const st = assertNotSymlinkIfExists(installScript, 'install-all.js');
      if (!st || !st.isFile()) {
        return { ok: false, error: 'scripts/install-all.js missing in cloned release' };
      }
    } catch (err) {
      return { ok: false, error: sanitizeShortText(err.message, 140) };
    }

    const syncRes = runInstall(installScript, { cwd: cloneDir, env });
    if (!syncRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
      };
    }

    return {
      ok: true,
      method: 'release-clone-install',
      installedVersion: pkgVersion,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Check for PropellerHead updates (default every 24h) and apply automatically
 * in solo mode when running in a CLI harness, deferring cleanly when CrewFlashMob
 * owns persona updates.
 */
async function checkAndMaybeAutoUpdate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const force = Boolean(opts.force);
  const checkOnly = Boolean(opts.checkOnly);
  const fetchLatest = typeof opts.fetchLatest === 'function' ? opts.fetchLatest : fetchLatestReleaseVersion;
  const applyUpdate = typeof opts.applyUpdate === 'function' ? opts.applyUpdate : applyPropellerHeadUpdate;

  const state = readAutoUpdateState({ env, rootDir });
  const installedVersion = readInstalledVersion(rootDir);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);

  if (!force && !state.enabled) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_disabled',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  if (isEnclaveOrNoNetwork(env)) {
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        lastCheckStatus: 'skipped_enclave',
        lastHarness: harnessInfo.harness,
        lastError: null,
      },
      { env, rootDir }
    );
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_enclave',
      installedVersion,
      latestVersion: nextState.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state: nextState,
    };
  }

  if (!opts.ignoreFlashmob) {
    const deferInfo = shouldDeferToFlashMob(env);
    if (deferInfo.defer) {
      return {
        ok: true,
        checked: false,
        updated: false,
        deferred: true,
        status: 'deferred_to_flashmob',
        reason: deferInfo.reason,
        installedVersion,
        latestVersion: state.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state,
      };
    }
  }

  const dueInfo = isUpdateCheckDue(state, nowMs);
  if (!force && !dueInfo.due) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: state.lastCheckStatus || 'not_due',
      reason: dueInfo.reason,
      nextCheckAt: dueInfo.nextCheckAt,
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  const { cfgDir, stateDir, lockPath } = resolveAutoUpdatePaths(env);
  const releaseLock = tryAcquireUpdateLock(lockPath, stateDir, cfgDir, nowMs);
  if (!releaseLock) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'locked',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  try {
    const latestRes = await fetchLatest({ installedVersion, env, rootDir, timeoutMs: opts.timeoutMs });
    if (!latestRes || !latestRes.ok || !normalizeSemver(latestRes.version)) {
      const errMsg = sanitizeShortText(
        (latestRes && latestRes.error) || 'Failed to resolve latest release version',
        160
      );
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'error',
          lastHarness: harnessInfo.harness,
          lastError: errMsg,
        },
        { env, rootDir }
      );
      return {
        ok: false,
        checked: true,
        updated: false,
        status: 'error',
        error: errMsg,
        installedVersion,
        latestVersion: nextState.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    const latestVersion = normalizeSemver(latestRes.version);
    const cmp = compareSemver(latestVersion, installedVersion);

    if (cmp === null || cmp <= 0) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'up_to_date',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        status: 'up_to_date',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (checkOnly) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'update_available',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'update_available',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (!harnessInfo.isCliHarness && !opts.allowNonCli) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'skipped_non_cli',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'skipped_non_cli',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: false,
        state: nextState,
      };
    }

    const applyRes = await applyUpdate({
      installedVersion,
      latestVersion,
      rootDir,
      env,
      harness: harnessInfo.harness,
      ...(typeof opts.runGit === 'function' ? { runGit: opts.runGit } : {}),
      ...(typeof opts.runInstall === 'function' ? { runInstall: opts.runInstall } : {}),
    });

    if (applyRes && applyRes.ok) {
      const updatedVersion = normalizeSemver(applyRes.installedVersion) || latestVersion;
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion: updatedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'updated',
          lastUpdatedAt: nowIso,
          lastUpdatedFrom: installedVersion,
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: true,
        status: 'updated',
        method: applyRes.method || 'auto',
        previousVersion: installedVersion,
        installedVersion: updatedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: true,
        state: nextState,
      };
    }

    const applyErr = sanitizeShortText(
      (applyRes && applyRes.error) || 'Failed to apply PropellerHead update',
      160
    );
    const nextStatus = applyRes && applyRes.skippedDirtyWorktree ? 'update_available' : 'error';
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        latestVersion,
        lastCheckedAt: nowIso,
        lastCheckStatus: nextStatus,
        lastHarness: harnessInfo.harness,
        lastError: applyErr,
      },
      { env, rootDir }
    );
    return {
      ok: nextStatus === 'update_available',
      checked: true,
      updated: false,
      updateAvailable: true,
      status: nextStatus,
      error: applyErr,
      installedVersion,
      latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: true,
      state: nextState,
    };
  } finally {
    releaseLock();
  }
}

/**
 * Fast (< 1 ms) non-blocking trigger called by lightweight lifecycle hooks.
 * Spawns a detached, unref'd background check ONLY when:
 *   1. Not in test context (unless explicitly allowed)
 *   2. Auto-update is not disabled by env kill-switch or config
 *   3. Not in enclave / no-network mode
 *   4. Running inside a CLI harness (never Crew Desktop)
 *   5. Not deferred to CrewFlashMob
 *   6. At least `intervalHours` (default 24h) elapsed since `lastCheckedAt`
 *   7. No active update lock exists
 */
function maybeSpawnBackgroundUpdateCheck(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;

  if (
    isTestContext(env) &&
    !opts.allowInTest &&
    parseEnvBool(env.CREW_AUTO_UPDATE_ALLOW_IN_TEST) !== true
  ) {
    return { spawned: false, reason: 'test_context' };
  }

  if (
    parseEnvBool(env.CREW_AUTO_UPDATE) === false ||
    parseEnvBool(env.PROPELLERHEAD_AUTO_UPDATE) === false
  ) {
    return { spawned: false, reason: 'disabled' };
  }

  if (isEnclaveOrNoNetwork(env)) {
    return { spawned: false, reason: 'enclave' };
  }

  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  if (!harnessInfo.isCliHarness) {
    return { spawned: false, reason: 'non_cli_harness', harness: harnessInfo.harness };
  }

  if (!opts.ignoreFlashmob) {
    const deferInfo = shouldDeferToFlashMob(env);
    if (deferInfo.defer) {
      return { spawned: false, reason: 'deferred_to_flashmob', deferReason: deferInfo.reason };
    }
  }

  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  if (!due.due) {
    return { spawned: false, reason: due.reason, nextCheckAt: due.nextCheckAt };
  }

  const { cfgDir, lockPath } = resolveAutoUpdatePaths(env);
  try {
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const lockSt = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (lockSt && (!lockSt.isFile() || nowMs - lockSt.mtimeMs < LOCK_STALE_MS)) {
      return { spawned: false, reason: 'locked' };
    }
  } catch {
    return { spawned: false, reason: 'lock_error' };
  }

  const cliPath = opts.cliPath || CLI_SELF_PATH;
  const child = spawnFn(
    process.execPath,
    [cliPath, 'check', '--background', '--harness', harnessInfo.harness],
    {
      detached: true,
      stdio: 'ignore',
      env,
      shell: false,
      windowsHide: true,
    }
  );
  if (child && typeof child.unref === 'function') {
    child.unref();
  }
  return { spawned: true, reason: due.reason, harness: harnessInfo.harness };
}

function getAutoUpdateStatusSummary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const state = readAutoUpdateState({ env, rootDir });
  const due = isUpdateCheckDue(state, nowMs);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  const deferInfo = shouldDeferToFlashMob(env);
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    persona: PERSONA_ID,
    enabled: state.enabled,
    intervalHours: state.intervalHours,
    installedVersion: state.installedVersion,
    latestVersion: state.latestVersion,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: due.nextCheckAt,
    checkDue: due.due,
    status: deferInfo.defer ? 'deferred_to_flashmob' : state.lastCheckStatus,
    deferredToFlashmob: deferInfo.defer,
    deferReason: deferInfo.reason,
    lastUpdatedAt: state.lastUpdatedAt,
    lastUpdatedFrom: state.lastUpdatedFrom,
    lastError: state.lastError,
    harness: harnessInfo.harness,
    isCliHarness: harnessInfo.isCliHarness,
    enclaveBlocked: isEnclaveOrNoNetwork(env),
  };
}

function formatAutoUpdateHelp() {
  return [
    'Usage: node lib/auto-update.js <command> [options]',
    '',
    'Commands:',
    '  status [--harness <id>] [--json]',
    '      Show 24-hour solo auto-update config, CrewFlashMob deferral, and check window',
    '  config [--enable|--disable|--toggle] [--interval-hours <1..168>] [--json]',
    '      Configure solo auto-update toggle and interval in $CREW_CONFIG_DIR/auto-update/propellerhead.json',
    '  check [--harness <id>] [--force] [--check-only] [--background] [--json]',
    '      Check GitHub releases (every 24h) and update solo CLI installs when newer',
    '',
    'Options:',
    '  -h, --help    Show this help message',
  ].join('\n');
}

function formatBoundedJson(obj) {
  let json = `${JSON.stringify(obj)}\n`;
  if (Buffer.byteLength(json, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES) {
    return json;
  }
  const compact = {
    ok: Boolean(obj && obj.ok !== false),
    status: obj && obj.status ? obj.status : 'unknown',
    installedVersion: obj && obj.installedVersion ? obj.installedVersion : null,
    latestVersion: obj && obj.latestVersion ? obj.latestVersion : null,
    error: obj && obj.error ? sanitizeShortText(obj.error, 120) : null,
    truncated: true,
  };
  json = `${JSON.stringify(compact)}\n`;
  return json;
}

async function runCli(argv = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const args = Array.isArray(argv) ? argv : [];

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { ok: true, exitCode: 0, stdout: `${formatAutoUpdateHelp()}\n`, stderr: '' };
  }

  const sub = args[0];
  const rest = args.slice(1);
  let json = false;
  let harness = null;
  let force = false;
  let checkOnly = false;
  let background = false;
  let enableFlag = false;
  let disableFlag = false;
  let toggleFlag = false;
  let intervalHours = undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--json') json = true;
    else if (a === '--force') force = true;
    else if (a === '--check-only') checkOnly = true;
    else if (a === '--background') background = true;
    else if (a === '--enable') enableFlag = true;
    else if (a === '--disable') disableFlag = true;
    else if (a === '--toggle') toggleFlag = true;
    else if (a === '--harness') {
      const next = rest[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --harness');
      }
      harness = next;
      i += 1;
    } else if (a.startsWith('--harness=')) {
      harness = a.slice('--harness='.length);
    } else if (a === '--interval-hours') {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Missing value for --interval-hours');
      }
      intervalHours = parseIntervalHours(next);
      i += 1;
    } else if (a.startsWith('--interval-hours=')) {
      intervalHours = parseIntervalHours(a.slice('--interval-hours='.length));
    } else {
      throw new Error(`Unknown auto-update option: ${sanitizeShortText(a, 48)}`);
    }
  }

  if (sub === 'status') {
    const summary = getAutoUpdateStatusSummary({ env, rootDir, harness });
    if (json) {
      return { ok: true, exitCode: 0, stdout: formatBoundedJson(summary), stderr: '' };
    }
    const lines = [
      `PropellerHead Solo Auto-Update: ${summary.enabled ? 'ENABLED' : 'DISABLED'} (every ${summary.intervalHours}h)`,
      `  Installed Version : v${summary.installedVersion}`,
      `  Latest Version    : ${summary.latestVersion ? `v${summary.latestVersion}` : 'unknown'}`,
      `  Status            : ${summary.status}${summary.deferredToFlashmob ? ` (${summary.deferReason})` : ''}`,
      `  CLI Harness       : ${summary.harness} (${summary.isCliHarness ? 'eligible for auto-update' : 'non-CLI; check-only'})`,
      `  Last Checked      : ${summary.lastCheckedAt || 'never'}`,
      `  Next Check        : ${summary.nextCheckAt || 'disabled'}`,
    ];
    return { ok: true, exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  }

  if (sub === 'config') {
    const modeCount = Number(enableFlag) + Number(disableFlag) + Number(toggleFlag);
    if (modeCount > 1) {
      throw new Error('Specify at most one of --enable, --disable, or --toggle');
    }
    const patch = {};
    if (enableFlag) patch.enabled = true;
    if (disableFlag) patch.enabled = false;
    if (toggleFlag) patch.toggle = true;
    if (intervalHours !== undefined) patch.intervalHours = intervalHours;

    const saved = updateAutoUpdateConfig(patch, { env, rootDir });
    if (json) {
      return { ok: true, exitCode: 0, stdout: formatBoundedJson(saved), stderr: '' };
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: `PropellerHead solo auto-update -> ${saved.enabled ? 'ENABLED' : 'DISABLED'} (interval: ${saved.intervalHours}h)\n`,
      stderr: '',
    };
  }

  if (sub === 'check') {
    const res = await checkAndMaybeAutoUpdate({
      env,
      rootDir,
      harness,
      force,
      checkOnly,
      ...(typeof opts.fetchLatest === 'function' ? { fetchLatest: opts.fetchLatest } : {}),
      ...(typeof opts.applyUpdate === 'function' ? { applyUpdate: opts.applyUpdate } : {}),
    });
    if (background) {
      return { ok: res.ok, exitCode: 0, stdout: '', stderr: '' };
    }
    if (json) {
      return { ok: res.ok, exitCode: res.ok ? 0 : 1, stdout: formatBoundedJson(res), stderr: '' };
    }
    const msg = res.deferred
      ? `PropellerHead auto-update deferred to CrewFlashMob (${res.reason})`
      : res.updated
        ? `PropellerHead updated v${res.previousVersion} -> v${res.installedVersion}`
        : `PropellerHead auto-update status: ${res.status}${res.error ? ` (${res.error})` : ''}`;
    return { ok: res.ok, exitCode: res.ok ? 0 : 1, stdout: `${msg}\n`, stderr: '' };
  }

  throw new Error(`Unknown auto-update command: ${sanitizeShortText(sub, 48)}`);
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((res) => {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  PERSONA_ID,
  AUTO_UPDATE_SCHEMA_VERSION,
  DEFAULT_INTERVAL_HOURS,
  MIN_INTERVAL_HOURS,
  MAX_INTERVAL_HOURS,
  MAX_STATE_FILE_BYTES,
  MAX_GITHUB_RESPONSE_BYTES,
  MAX_AUTO_UPDATE_CLI_BYTES,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_INSTALL_TIMEOUT_MS,
  LOCK_STALE_MS,
  CLI_HARNESS_IDS,
  HARDENED_GIT_FLAGS,
  REPO_SLUG,
  REPO_GIT_URL,
  GITHUB_LATEST_RELEASE_URL,
  readInstalledVersion,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  parseEnvBool,
  isTestContext,
  isEnclaveOrNoNetwork,
  isRunningInCliHarness,
  scrubChildEnv,
  resolveAutoUpdatePaths,
  shouldDeferToFlashMob,
  defaultAutoUpdateState,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  tryAcquireUpdateLock,
  fetchJsonHttps,
  fetchLatestVersionViaGitTags,
  fetchLatestReleaseVersion,
  applyPropellerHeadUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  getAutoUpdateStatusSummary,
  formatAutoUpdateHelp,
  runCli,
};
