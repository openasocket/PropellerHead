#!/usr/bin/env node
'use strict';

// PropellerHead Cross-Platform Local Tooling Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for PropellerHead's 7 local graph, Rust, and diagram tools.
// Never invoked automatically by hooks or engines.
// Security invariants:
//   - shell-free execution everywhere (strict argv arrays, zero remote pipe-to-shell installers)
//   - scrubbed child environment via engine/compact (NODE_OPTIONS, LD_PRELOAD, DYLD_*, BASH_ENV, etc.)
//   - POSIX X_OK executable check + safe Windows PATHEXT allowlist (excluding .ps1)
//   - Windows .cmd/.bat -> sibling .ps1 safe pwsh/powershell invocation
//   - zero randomness calls and zero hardcoded local home paths

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { SCRUBBED_ENV_KEYS, scrubChildEnv } = require('../engine/compact');
const { assertNoAncestorSymlinks } = require('../lib/fs-safe');
const { getHomeDir } = require('../hooks/ensemble');

const SCHEMA_VERSION = 'propellerhead.install-tools.v1';
const MAX_JSON_BYTES = 8192;
const VALID_CATEGORIES = Object.freeze(new Set(['graph', 'rust', 'diagram', 'all']));
const ALLOWED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const ALLOWED_WIN_PATHEXT_SET = new Set(ALLOWED_WIN_PATHEXT);
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._+-]+$/;
const POSIX_SYSTEM_SG_PATHS = new Set(['/usr/bin/sg', '/bin/sg', '/sbin/sg', '/usr/sbin/sg']);
const EXTRA_PM_SCRUB_KEYS = Object.freeze([
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_REGISTRY',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'HOMEBREW_CURL_PATH',
  'HOMEBREW_GIT_PATH',
  'DYLD_FRAMEWORK_PATH',
  'LD_AUDIT',
]);

const TOOL_CATALOG = Object.freeze({
  'dependency-cruiser': Object.freeze({
    id: 'dependency-cruiser',
    category: 'graph',
    binaries: Object.freeze(['depcruise', 'dependency-cruiser']),
    description: 'JavaScript/TypeScript dependency graph & layer-boundary validator',
  }),
  madge: Object.freeze({
    id: 'madge',
    category: 'graph',
    binaries: Object.freeze(['madge']),
    description: 'Circular dependency & module graph analyzer for JS/TS',
  }),
  rustygraphify: Object.freeze({
    id: 'rustygraphify',
    category: 'graph',
    binaries: Object.freeze(['rustygraphify']),
    description: 'Fast local code-graph indexer producing rustygraphify-out/graph.json',
  }),
  'ast-grep': Object.freeze({
    id: 'ast-grep',
    category: 'graph',
    binaries: Object.freeze(['ast-grep', 'sg']),
    description: 'Structural AST code search for sibling-variant discovery',
  }),
  'cargo-modules': Object.freeze({
    id: 'cargo-modules',
    category: 'rust',
    binaries: Object.freeze(['cargo-modules']),
    description: 'Rust crate module tree & dependency graph visualizer',
  }),
  'cargo-bloat': Object.freeze({
    id: 'cargo-bloat',
    category: 'rust',
    binaries: Object.freeze(['cargo-bloat']),
    description: 'Rust binary size & crate weight analyzer',
  }),
  d2: Object.freeze({
    id: 'd2',
    category: 'diagram',
    binaries: Object.freeze(['d2']),
    description: 'Declarative architecture diagram formatter & compiler',
  }),
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  brew: Object.freeze(['brew']),
  npm: Object.freeze(['npm']),
  cargo: Object.freeze(['cargo']),
  apt: Object.freeze(['apt-get']),
  winget: Object.freeze(['winget']),
  scoop: Object.freeze(['scoop']),
  sudo: Object.freeze(['sudo']),
});

const TOOL_INSTALL_RECIPES = Object.freeze({
  'dependency-cruiser': Object.freeze({
    homepage: 'https://github.com/sverweij/dependency-cruiser',
    darwin: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
  }),
  madge: Object.freeze({
    homepage: 'https://github.com/pahen/madge',
    darwin: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
  }),
  rustygraphify: Object.freeze({
    homepage: 'https://github.com/openasocket/rustygraphify',
    darwin: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'rustygraphify']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'rustygraphify']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'rustygraphify']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'rustygraphify']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'rustygraphify']) }),
    ]),
  }),
  'ast-grep': Object.freeze({
    homepage: 'https://ast-grep.github.io/guide/quick-start.html',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'ast-grep']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'ast-grep.ast-grep',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
    ]),
  }),
  'cargo-modules': Object.freeze({
    homepage: 'https://github.com/regexident/cargo-modules',
    darwin: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-modules']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-modules']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
    ]),
  }),
  'cargo-bloat': Object.freeze({
    homepage: 'https://github.com/RazrFalcon/cargo-bloat',
    darwin: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-bloat']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-bloat']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
    ]),
  }),
  d2: Object.freeze({
    homepage: 'https://d2lang.com/tour/install/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'd2']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'd2']) }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'd2']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'Terrastruct.D2',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'd2']) }),
    ]),
  }),
});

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

function normalizePlatform(rawPlatform) {
  const p = String(rawPlatform || process.platform).trim().toLowerCase();
  if (p === 'macos' || p === 'mac' || p === 'osx' || p === 'darwin') return 'darwin';
  if (p === 'linux') return 'linux';
  if (p === 'windows' || p === 'win' || p === 'win32') return 'win32';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected darwin, linux, or win32.`);
}

function filterWindowsPathext(pathextEnv) {
  if (typeof pathextEnv !== 'string' || pathextEnv.trim().length === 0) {
    return [...ALLOWED_WIN_PATHEXT];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of pathextEnv.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (!ext || seen.has(ext)) continue;
    if (ALLOWED_WIN_PATHEXT_SET.has(ext)) {
      seen.add(ext);
      filtered.push(ext);
    }
  }
  return filtered.length > 0 ? filtered : [...ALLOWED_WIN_PATHEXT];
}

function findExecutable(binName, env = process.env, options = {}) {
  if (
    typeof binName !== 'string' ||
    binName.trim().length === 0 ||
    !SAFE_BIN_NAME_RE.test(binName) ||
    binName.includes('..')
  ) {
    throw new Error(`Invalid executable name: "${String(binName)}"`);
  }

  const platform = normalizePlatform(options.platform || process.platform);
  const isWin = platform === 'win32';
  const safeEnv = env || {};
  const home =
    getEnvCaseInsensitive(safeEnv, 'HOME') ||
    getEnvCaseInsensitive(safeEnv, 'USERPROFILE') ||
    getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = String(getEnvCaseInsensitive(safeEnv, 'PATH') || '')
    .split(pathSep)
    .filter((d) => {
      if (!d) return false;
      return isWin ? (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(d) || path.posix.isAbsolute(d)) : path.posix.isAbsolute(d);
    });

  const linuxbrewBin = path.posix.join('/', 'home', 'linuxbrew', '.linuxbrew', 'bin');
  const extraDirs = options.includeDefaultDirs === false
    ? []
    : (isWin
      ? [
        path.join(home, 'scoop', 'shims'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, '.local', 'bin'),
      ]
      : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        linuxbrewBin,
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.npm-global', 'bin'),
      ]);

  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? filterWindowsPathext(getEnvCaseInsensitive(safeEnv, 'PATHEXT')) : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext}` : binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const detected = {};
  for (const [mgr, bins] of Object.entries(PACKAGE_MANAGER_BINARIES)) {
    for (const bin of bins) {
      const found = findExecutable(bin, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
      });
      if (found) {
        detected[mgr] = found;
        break;
      }
    }
  }
  return detected;
}

function isAstGrepSgBinary(candidatePath, env, options = {}) {
  if (POSIX_SYSTEM_SG_PATHS.has(candidatePath)) {
    return false;
  }
  const platform = normalizePlatform(options.platform || process.platform);
  if (platform !== process.platform) {
    return true;
  }
  const spawnFn = options.spawnFn || spawnSync;
  const scrubbed = scrubChildEnv(env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const res = spawnFn(candidatePath, ['--version'], {
    env: scrubbed,
    encoding: 'utf8',
    timeout: 2000,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!res || res.error || res.status !== 0) return false;
  const output = `${res.stdout || ''}\n${res.stderr || ''}`;
  return /\bast-grep\b/i.test(output);
}

function detectToolBinary(toolId, env = process.env, options = {}) {
  const spec = TOOL_CATALOG[toolId];
  if (!spec) return null;
  const platform = normalizePlatform(options.platform || process.platform);
  for (const bin of spec.binaries) {
    const found = findExecutable(bin, env, options);
    if (!found) continue;
    if (toolId === 'ast-grep' && bin === 'sg' && platform !== 'win32') {
      if (!isAstGrepSgBinary(found, env, options)) continue;
    }
    return found;
  }
  return null;
}

function selectTargetTools({ tools = [], categories = [] } = {}) {
  const allIds = Object.keys(TOOL_CATALOG);

  const wantedCats = new Set();
  for (const rawCat of categories) {
    const cat = String(rawCat || '').trim().toLowerCase();
    if (!VALID_CATEGORIES.has(cat)) {
      throw new Error(`Unknown category "${rawCat}". Valid categories: graph, rust, diagram, all`);
    }
    wantedCats.add(cat);
  }

  if (tools.length > 0) {
    const normalizedTools = tools.map((id) => String(id || '').trim().toLowerCase());
    const unknown = normalizedTools.filter((id) => !Object.prototype.hasOwnProperty.call(TOOL_CATALOG, id));
    if (unknown.length > 0) {
      throw new Error(`Unknown tool ID(s): ${unknown.join(', ')}. Valid IDs: ${allIds.join(', ')}`);
    }
    const unique = [...new Set(normalizedTools)];
    if (wantedCats.size > 0 && !wantedCats.has('all')) {
      return unique.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
    }
    return unique;
  }

  if (wantedCats.size === 0 || wantedCats.has('all')) {
    return allIds;
  }
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  managers = {},
  noSudo = false,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = Object.prototype.hasOwnProperty.call(TOOL_INSTALL_RECIPES, toolId)
    ? TOOL_INSTALL_RECIPES[toolId]
    : null;
  if (!recipe) return null;
  const strategies = recipe[plat] || [];

  for (const strat of strategies) {
    const mgrBin = managers[strat.manager];
    if (!mgrBin) continue;

    if (strat.needsRoot && plat === 'linux' && !isRoot) {
      if (noSudo || !managers.sudo) continue;
      return {
        manager: strat.manager,
        binary: managers.sudo,
        args: [mgrBin, ...strat.args],
        display: `sudo ${path.basename(mgrBin)} ${strat.args.join(' ')}`,
        note: strat.note || null,
        homepage: recipe.homepage,
      };
    }

    return {
      manager: strat.manager,
      binary: mgrBin,
      args: [...strat.args],
      display: `${path.basename(mgrBin)} ${strat.args.join(' ')}`,
      note: strat.note || null,
      homepage: recipe.homepage,
    };
  }

  return {
    manager: null,
    binary: null,
    args: [],
    display: null,
    note: `No supported package manager found on PATH for ${toolId} on ${plat}. Install manually: ${recipe.homepage}`,
    homepage: recipe.homepage,
    suggestedManagers: [...new Set(strategies.map((s) => s.manager))],
  };
}

function resolveWindowsSafeInvocation(binary, args, env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  if (platform !== 'win32' || typeof binary !== 'string') {
    return { binary, args };
  }
  const cleaned = binary.replace(/[.\s]+$/, '');
  const lower = cleaned.toLowerCase();
  if (lower.endsWith('.ps1')) {
    throw new Error('Refusing direct .ps1 execution without safe pwsh launcher');
  }
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) {
    return { binary, args };
  }

  // Prefer sibling .ps1 executed directly by pwsh/powershell (avoid cmd.exe shim parsing)
  const siblingPs1 = `${cleaned.slice(0, -4)}.ps1`;
  let siblingStat = null;
  try {
    siblingStat = fs.lstatSync(siblingPs1);
  } catch {
    siblingStat = null;
  }
  if (!siblingStat) {
    throw new Error(
      `Refusing direct Windows .cmd/.bat shim execution without a verified sibling .ps1 script: ${binary}`
    );
  }
  assertNoAncestorSymlinks(siblingPs1, 'sibling .ps1 script');
  if (siblingStat.isSymbolicLink() || !siblingStat.isFile()) {
    throw new Error(`Refusing unsafe sibling .ps1 script: ${siblingPs1}`);
  }
  const pwsh =
    findExecutable('pwsh', env, { platform, includeDefaultDirs: options.includeDefaultDirs }) ||
    findExecutable('powershell', env, { platform, includeDefaultDirs: options.includeDefaultDirs });
  if (!pwsh) {
    throw new Error('Refusing Windows .ps1 execution: neither pwsh nor powershell found on PATH');
  }
  return {
    binary: pwsh,
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, ...args],
  };
}

function buildInstallPlan(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolBinary(id, env, { platform, includeDefaultDirs: options.includeDefaultDirs });
    const plan = resolveInstallCommand(id, { platform, managers, noSudo, isRoot });
    return {
      id,
      category: spec.category,
      binaries: [...spec.binaries],
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      action: installedPath
        ? 'already-installed'
        : (plan && plan.binary ? 'install' : 'manual-required'),
      manager: plan ? plan.manager : null,
      binary: plan ? plan.binary : null,
      args: plan ? plan.args : [],
      command: plan ? plan.display : null,
      note: plan ? plan.note : null,
      homepage: plan ? plan.homepage : null,
      suggestedManagers: (plan && plan.suggestedManagers) || [],
    };
  });

  return {
    schema: SCHEMA_VERSION,
    platform,
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed).length,
    toInstall: items.filter((i) => i.action === 'install').length,
    manualRequired: items.filter((i) => i.action === 'manual-required').length,
    items,
  };
}

function executeInstallPlan(plan, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const env = scrubChildEnv(options.env || process.env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const spawnFn = options.spawnFn || spawnSync;
  const failFast = Boolean(options.failFast);
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 300000);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const results = [];
  for (const item of plan.items) {
    if (item.action === 'already-installed') {
      const rec = { ...item, status: 'skipped-installed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }

    const inv = resolveWindowsSafeInvocation(item.binary, item.args, env, {
      platform: plan.platform,
      includeDefaultDirs: options.includeDefaultDirs,
    });
    const res = spawnFn(inv.binary, inv.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const ok = Boolean(res) && !res.error && res.status === 0;
    const rec = {
      ...item,
      status: ok ? 'installed' : 'failed',
      ok,
      exitCode: res && typeof res.status === 'number' ? res.status : -1,
      error: res && res.error
        ? res.error.message
        : (!ok ? String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 400) : null),
    };
    results.push(rec);
    if (onProgress) onProgress(rec);
    if (!ok && failFast) break;
  }

  const installedCount = results.filter((r) => r.status === 'installed').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;
  return {
    schema: SCHEMA_VERSION,
    platform: plan.platform,
    dryRun,
    managers: plan.managers,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      installed: installedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      failed: failedCount,
      manualRequired: manualCount,
    },
    results,
  };
}

function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (next === undefined || String(next).startsWith('-')) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

function parseCsvFlagValues(raw, flagName) {
  const parts = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return parts;
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    checkOnly: false,
    json: false,
    noSudo: false,
    failFast: false,
    help: false,
    platform: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--no-sudo') {
      opts.noSudo = true;
    } else if (a === '--fail-fast') {
      opts.failFast = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--platform') {
      opts.platform = readFlagValue(argv, i, '--platform');
      i += 1;
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length).trim();
      if (!val) throw new Error('Missing value for --platform');
      opts.platform = val;
    } else if (a === '--category' || a === '--categories') {
      opts.categories.push(...parseCsvFlagValues(readFlagValue(argv, i, a), a));
      i += 1;
    } else if (a.startsWith('--category=') || a.startsWith('--categories=')) {
      const flag = a.slice(0, a.indexOf('='));
      const val = a.slice(a.indexOf('=') + 1);
      opts.categories.push(...parseCsvFlagValues(val, flag));
    } else if (a === '--tool' || a === '--tools') {
      opts.tools.push(...parseCsvFlagValues(readFlagValue(argv, i, a), a));
      i += 1;
    } else if (a.startsWith('--tool=') || a.startsWith('--tools=')) {
      const flag = a.slice(0, a.indexOf('='));
      const val = a.slice(a.indexOf('=') + 1);
      opts.tools.push(...parseCsvFlagValues(val, flag));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function getUsageText() {
  return [
    'PropellerHead Cross-Platform Local Tooling Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    '  --dry-run                       Preview exact install plan without installing anything',
    '  --check, --list                 Show installed vs. missing status for all 7 tools',
    '  --category <list>               Filter by category: graph,rust,diagram,all',
    '  --tools <id[,id...]>            Install specific tool IDs only (comma-separated)',
    '  --platform <darwin|linux|win32> Override OS target for --dry-run inspection',
    '  --no-sudo                       Skip Linux root package managers (use user-space managers only)',
    '  --fail-fast                     Stop on first install failure (default: continue remaining tools)',
    '  --json                          Output machine-readable JSON summary',
    '  -h, --help                      Show this help text',
    '',
    'Supported tools (7):',
    `  ${Object.keys(TOOL_CATALOG).join(', ')}`,
    '',
    'Note: PropellerHead NEVER silently installs tools during runs; this script is strictly opt-in.',
  ].join('\n');
}

function formatReportJson(report) {
  const bodyBudget = MAX_JSON_BYTES - 1; // reserve 1 byte for trailing '\n'
  const pretty = JSON.stringify(report, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= bodyBudget) {
    return pretty;
  }
  const compact = JSON.stringify(report);
  if (Buffer.byteLength(compact, 'utf8') <= bodyBudget) {
    return compact;
  }
  const trimmed = {
    schema: report.schema,
    platform: report.platform,
    dryRun: report.dryRun,
    managers: report.managers,
    summary: report.summary,
    results: (report.results || []).map((r) => ({
      id: r.id,
      category: r.category,
      action: r.action,
      status: r.status,
      ok: r.ok,
      manager: r.manager,
      command: r.command,
    })),
  };
  let out = JSON.stringify(trimmed);
  let omitted = 0;
  while (Buffer.byteLength(out, 'utf8') > bodyBudget && trimmed.results.length > 0) {
    trimmed.results.pop();
    omitted += 1;
    trimmed.truncated = true;
    trimmed.omitted = omitted;
    out = JSON.stringify(trimmed);
  }
  return out;
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const stdout = (io && io.stdout) || process.stdout;
  const stderr = (io && io.stderr) || process.stderr;

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    return 1;
  }

  if (opts.help) {
    stdout.write(`${getUsageText()}\n`);
    return 0;
  }

  let plan;
  try {
    const requestedPlatform = opts.platform ? normalizePlatform(opts.platform) : normalizePlatform(process.platform);
    const hostPlatform = normalizePlatform(process.platform);
    if (opts.platform && requestedPlatform !== hostPlatform && !opts.dryRun) {
      throw new Error(
        `Cross-platform override --platform=${requestedPlatform} is only allowed with --dry-run, --check, or --list`
      );
    }
    plan = buildInstallPlan({
      platform: requestedPlatform,
      categories: opts.categories,
      tools: opts.tools,
      noSudo: opts.noSudo,
    });
  } catch (err) {
    if (opts.json) {
      stderr.write(`${JSON.stringify({ ok: false, schema: SCHEMA_VERSION, error: err.message })}\n`);
    } else {
      stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    }
    return 1;
  }

  if (!opts.json) {
    stdout.write(
      `PropellerHead Tooling Installer (${plan.platform}) — detected package managers: ${plan.managers.join(', ') || 'none'}\n`
    );
  }

  let report;
  try {
    report = executeInstallPlan(plan, {
      dryRun: opts.dryRun,
      failFast: opts.failFast,
      inheritStdio: !opts.json && !opts.dryRun,
      onProgress: (rec) => {
        if (opts.json) return;
        if (rec.status === 'skipped-installed') {
          stdout.write(`  [ok]      ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) already installed at ${rec.installedPath}\n`);
        } else if (rec.status === 'would-install') {
          stdout.write(`  [plan]    ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) -> ${rec.command}\n`);
        } else if (rec.status === 'installed') {
          stdout.write(`  [added]   ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) installed via ${rec.manager}\n`);
        } else if (rec.status === 'manual-required') {
          stdout.write(`  [manual]  ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.note}\n`);
        } else {
          stdout.write(`  [failed]  ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.command} -> ${rec.error || `exit ${rec.exitCode}`}\n`);
        }
      },
    });
  } catch (err) {
    if (opts.json) {
      stderr.write(`${JSON.stringify({ ok: false, schema: SCHEMA_VERSION, error: err.message })}\n`);
    } else {
      stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    }
    return 1;
  }

  if (opts.json) {
    stdout.write(`${formatReportJson(report)}\n`);
  } else {
    const s = report.summary;
    stdout.write('\n');
    stdout.write(
      `Summary: total=${s.total} installed=${s.alreadyInstalled + s.installed} `
      + (opts.dryRun ? `wouldInstall=${s.wouldInstall} ` : `newlyInstalled=${s.installed} failed=${s.failed} `)
      + `manualRequired=${s.manualRequired}\n`
    );
    if (!opts.dryRun && s.installed > 0) {
      const hint = plan.platform === 'win32'
        ? 'Ensure %USERPROFILE%\\.cargo\\bin, %USERPROFILE%\\AppData\\Roaming\\npm, and %USERPROFILE%\\scoop\\shims are on PATH.'
        : 'Ensure ~/.local/bin and ~/.cargo/bin are on PATH, then run `npm run check:tools` to verify.';
      stdout.write(`Tip: ${hint}\n`);
    }
  }

  if (!opts.dryRun && report.summary.failed > 0) {
    return 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  SCHEMA_VERSION,
  MAX_JSON_BYTES,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  ALLOWED_WIN_PATHEXT,
  SCRUBBED_ENV_KEYS,
  EXTRA_PM_SCRUB_KEYS,
  filterWindowsPathext,
  scrubChildEnv,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  normalizePlatform,
  selectTargetTools,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  formatReportJson,
  parseCliArgs,
  runCli,
};
