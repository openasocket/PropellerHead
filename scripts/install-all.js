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

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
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
  '.crew',
  '.github',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'assets',
];

function readCurrentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function getHomeDir(env = process.env) {
  return (env && (env.HOME || env.USERPROFILE)) || os.homedir();
}

function loadAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  const st = fs.lstatSync(manifestPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('crew-persona.json must be a regular file (symlinks forbidden)');
  }
  if (st.size > MAX_PERSONA_DESCRIPTOR_BYTES) {
    throw new Error(`crew-persona.json exceeds ${MAX_PERSONA_DESCRIPTOR_BYTES} byte limit`);
  }
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed.schemaVersion !== 1) {
    throw new Error(`crew-persona.json schemaVersion must be 1 (got ${parsed.schemaVersion})`);
  }
  const check = validatePersonaDescriptor(parsed, raw);
  if (!check.ok) {
    throw new Error(`Invalid crew-persona.json: ${check.reason}`);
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
  fs.mkdirSync(personasDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlinked persona descriptor: ${targetPath}`);
  }
  if (fs.existsSync(presencePath) && fs.lstatSync(presencePath).isSymbolicLink()) {
    throw new Error(`Refusing to append to symlinked presence log: ${presencePath}`);
  }

  // Atomic tmp + rename write of ONLY our own persona descriptor
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSONA_DESCRIPTOR_BYTES) {
    throw new Error(`Serialized descriptor exceeds ${MAX_PERSONA_DESCRIPTOR_BYTES} bytes`);
  }
  const tmpPath = path.join(personasDir, `.${manifest.id}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);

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
  fs.appendFileSync(presencePath, presenceLine + '\n', { encoding: 'utf8', mode: 0o600 });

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

function findBinaryOnPath(binaryName, env = process.env) {
  const isWin = process.platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = (env.PATH || '').split(pathSep).filter(Boolean);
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
    ? (env.PATHEXT ? env.PATHEXT.split(';').filter(Boolean) : ['.exe', '.cmd', '.bat', '.ps1'])
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 25000) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  const res = spawnSync(binPath, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: isWinCmd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function copyTreeFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    fs.cpSync(srcPath, destPath, { recursive: true, force: true });
  }
}

function getLatestCommitSha() {
  const gitBin = findBinaryOnPath('git');
  if (!gitBin) return '';
  const res = runCliSafe(gitBin, ['rev-parse', 'HEAD'], process.env, 5000);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId) {
  const text = String(tomlContent || '');
  if (!/^[a-z0-9-]+$/.test(String(pluginId || ''))) {
    throw new Error(`Invalid Grok plugin ID "${pluginId}"`);
  }
  if (!text.includes('[plugins]')) {
    return (text ? text.trimEnd() + '\n\n' : '') + `[plugins]\nenabled = ["${pluginId}"]\n`;
  }

  const lines = text.split('\n');
  const out = [];
  let inPlugins = false;
  const collected = new Set();
  let insertedEnabledLine = false;

  let scanInPlugins = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      scanInPlugins = trimmed === '[plugins]';
      continue;
    }
    if (scanInPlugins && /^enabled\s*=\s*\[/.test(trimmed)) {
      const matches = trimmed.match(/"([^"]+)"|'([^']+)'/g) || [];
      for (const m of matches) {
        const clean = m.slice(1, -1).trim();
        if (clean && /^[a-z0-9-]+$/.test(clean)) collected.add(clean);
      }
    }
  }
  collected.add(pluginId);
  const formattedArray = `enabled = [${[...collected].map((p) => `"${p}"`).join(', ')}]`;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (inPlugins && !insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      inPlugins = trimmed === '[plugins]';
      out.push(line);
      continue;
    }
    if (inPlugins && /^enabled\s*=\s*\[/.test(trimmed)) {
      if (!insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      continue;
    }
    out.push(line);
  }
  if (inPlugins && !insertedEnabledLine) {
    out.push(formattedArray);
  }
  return out.join('\n');
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const claudeRoot = opts.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const pluginsRoot = path.join(claudeRoot, 'plugins');
  const hasDir = fs.existsSync(claudeRoot);
  if (!binPath && !hasDir) return { harness: 'Claude Code', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Claude Code', detected: true, binary: binPath || claudeRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', 'propellerhead'], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', 'propellerhead@propellerhead'], opts.env);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', 'propellerhead@propellerhead'], opts.env);
    }
    actions.push('CLI updated');
  }

  if (fs.existsSync(pluginsRoot)) {
    const mpDir = path.join(pluginsRoot, 'marketplaces', 'propellerhead');
    copyTreeFiltered(ROOT, mpDir);

    const cacheParent = path.join(pluginsRoot, 'cache', 'propellerhead', 'propellerhead');
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);
    if (fs.existsSync(cacheParent)) {
      for (const sub of fs.readdirSync(cacheParent)) {
        const subPath = path.join(cacheParent, sub);
        if (sub !== version && fs.statSync(subPath).isDirectory()) {
          copyTreeFiltered(ROOT, subPath);
        }
      }
    }

    const nowIso = new Date().toISOString();
    const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
    try {
      const known = fs.existsSync(knownMpFile) ? JSON.parse(fs.readFileSync(knownMpFile, 'utf8')) : {};
      known.propellerhead = {
        source: { source: 'github', repo: REPO_SLUG },
        installLocation: mpDir,
        lastUpdated: nowIso,
      };
      fs.writeFileSync(knownMpFile, JSON.stringify(known, null, 2) + '\n');
    } catch {}

    const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
    if (fs.existsSync(installedFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
        data.plugins = data.plugins || {};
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
        fs.writeFileSync(installedFile, JSON.stringify(data, null, 2) + '\n');
      } catch {}
    }

    const settingsFile = path.join(claudeRoot, 'settings.json');
    if (fs.existsSync(settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        s.enabledPlugins = s.enabledPlugins || {};
        s.enabledPlugins['propellerhead@propellerhead'] = true;
        s.extraKnownMarketplaces = s.extraKnownMarketplaces || {};
        s.extraKnownMarketplaces.propellerhead = {
          source: { source: 'github', repo: REPO_SLUG },
        };
        fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n');
      } catch {}
    }
    actions.push(`cache synced -> v${version}`);
  }

  return { harness: 'Claude Code', detected: true, binary: binPath || claudeRoot, action: actions.join(' · ') };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = opts.env.CODEX_HOME || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) return { harness: 'OpenAI Codex', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'OpenAI Codex', detected: true, binary: binPath || codexRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'add', 'propellerhead@propellerhead'], opts.env);
  }

  const cacheParent = path.join(codexRoot, 'plugins', 'cache', 'propellerhead', 'propellerhead');
  if (fs.existsSync(codexRoot)) {
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);
    if (fs.existsSync(cacheParent)) {
      for (const sub of fs.readdirSync(cacheParent)) {
        const subPath = path.join(cacheParent, sub);
        if (sub !== version && fs.statSync(subPath).isDirectory()) {
          copyTreeFiltered(ROOT, subPath);
        }
      }
    }

    const codexConfig = path.join(codexRoot, 'config.toml');
    try {
      let toml = fs.existsSync(codexConfig) ? fs.readFileSync(codexConfig, 'utf8') : '';
      let changed = false;
      if (!toml.includes('[marketplaces.propellerhead]')) {
        toml = (toml ? toml.trimEnd() + '\n\n' : '') + `[marketplaces.propellerhead]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`;
        changed = true;
      }
      if (!toml.includes('[plugins."propellerhead@propellerhead"]')) {
        toml = (toml ? toml.trimEnd() + '\n\n' : '') + '[plugins."propellerhead@propellerhead"]\nenabled = true\n';
        changed = true;
      } else if (/(\[plugins\."propellerhead@propellerhead"\]\s*\n\s*enabled\s*=\s*)false/.test(toml)) {
        toml = toml.replace(/(\[plugins\."propellerhead@propellerhead"\]\s*\n\s*enabled\s*=\s*)false/g, '$1true');
        changed = true;
      }
      if (changed) fs.writeFileSync(codexConfig, toml, 'utf8');
    } catch {}

    actions.push(`cache synced -> v${version}`);
  }

  return { harness: 'OpenAI Codex', detected: true, binary: binPath || codexRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) return { harness: 'Grok CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Grok CLI', detected: true, binary: binPath || grokRoot, action: `would update to v${version}` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
  }

  const installedDir = path.join(grokRoot, 'installed-plugins');
  if (fs.existsSync(installedDir)) {
    const entries = fs.readdirSync(installedDir).filter((e) => e.startsWith('propellerhead'));
    const targetFolder = entries[0] || 'propellerhead-local';
    const targetPath = path.join(installedDir, targetFolder);
    copyTreeFiltered(ROOT, targetPath);

    const regFile = path.join(installedDir, 'registry.json');
    try {
      const nowIso = new Date().toISOString();
      const reg = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : { version: 1, repos: {} };
      reg.repos = reg.repos || {};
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
      fs.writeFileSync(regFile, JSON.stringify(reg, null, 2) + '\n');
    } catch {}
    actions.push(`synced ${targetFolder} -> v${version}`);
  }

  const cfgFile = path.join(grokRoot, 'config.toml');
  if (fs.existsSync(cfgFile) || fs.existsSync(grokRoot)) {
    try {
      const raw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
      const updated = mergeGrokEnabledPluginsToml(raw, 'propellerhead');
      if (updated !== raw) {
        fs.writeFileSync(cfgFile, updated, 'utf8');
        actions.push('enabled in config.toml');
      }
    } catch {}
  }

  return { harness: 'Grok CLI', detected: true, binary: binPath || grokRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginDir = path.join(home, '.gemini', 'config', 'plugins', 'propellerhead');
  const hasDir = fs.existsSync(path.join(home, '.gemini', 'config', 'plugins'));
  const antigravityMode = resolveAntigravityMode({ antigravityMode: opts && opts.antigravityMode }, opts && opts.env);
  if (!binPath && !hasDir) return { harness: 'Antigravity CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return {
      harness: 'Antigravity CLI',
      detected: true,
      binary: binPath || agyPluginDir,
      action: `would update to v${version} (mode=${antigravityMode})`,
    };
  }

  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
  }
  let pluginDirLstat = null;
  try {
    pluginDirLstat = fs.lstatSync(agyPluginDir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (hasDir || pluginDirLstat) {
    for (const checkPath of [
      agyPluginDir,
      path.join(agyPluginDir, 'agents'),
      path.join(agyPluginDir, 'agents.disabled'),
    ]) {
      try {
        if (fs.lstatSync(checkPath).isSymbolicLink()) {
          throw new Error(`Refusing symlinked Antigravity plugin path: ${checkPath}`);
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
    copyTreeFiltered(ROOT, agyPluginDir);
    applyAntigravityPluginMode(agyPluginDir, antigravityMode);
    syncAntigravityGlobalRule(home, antigravityMode);
    return {
      harness: 'Antigravity CLI',
      detected: true,
      binary: binPath || agyPluginDir,
      action: `synced ~/.gemini/config/plugins/propellerhead -> v${version} (mode=${antigravityMode})`,
    };
  }
  return {
    harness: 'Antigravity CLI',
    detected: true,
    binary: binPath || agyPluginDir,
    action: `CLI ran (plugin dir not present; mode=${antigravityMode})`,
  };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) return { harness: 'Gemini CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Gemini CLI', detected: true, binary: binPath || geminiExtRoot, action: `would update to v${version}` };
  }

  const extDir = path.join(geminiExtRoot, 'propellerhead');
  if (fs.existsSync(path.join(home, '.gemini'))) {
    copyTreeFiltered(ROOT, extDir);
  }
  return { harness: 'Gemini CLI', detected: true, binary: binPath || extDir, action: `synced ~/.gemini/extensions/propellerhead -> v${version}` };
}

function syncCopilotCli(binPath, version, opts) {
  if (!binPath) return { harness: 'GitHub Copilot CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'GitHub Copilot CLI', detected: true, binary: binPath, action: `would update to v${version}` };
  }
  runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
  const up = runCliSafe(binPath, ['plugin', 'update', 'propellerhead@propellerhead'], opts.env);
  if (!up.ok) runCliSafe(binPath, ['plugin', 'install', 'propellerhead@propellerhead'], opts.env);
  return { harness: 'GitHub Copilot CLI', detected: true, binary: binPath, action: `CLI updated -> v${version}` };
}

function syncPiAndOpenCode(bins, home, version, opts) {
  const results = [];
  const piBin = bins.pi || bins.omp;
  const piDir = path.join(home, '.pi', 'agent', 'extensions');
  if (piBin || fs.existsSync(piDir)) {
    if (opts.dryRun) {
      results.push({ harness: 'Pi / Oh My Pi', detected: true, binary: piBin || piDir, action: `would sync pi-extension -> v${version}` });
    } else {
      if (piBin) runCliSafe(piBin, ['install', ROOT], opts.env);
      results.push({ harness: 'Pi / Oh My Pi', detected: true, binary: piBin || piDir, action: `synced pi-extension -> v${version}` });
    }
  } else {
    results.push({ harness: 'Pi / Oh My Pi', detected: false, action: 'skipped (not installed)' });
  }

  const ocBin = bins.opencode || bins.kilo;
  const ocDir = path.join(home, '.config', 'opencode', 'plugins');
  if (ocBin || fs.existsSync(path.join(home, '.config', 'opencode'))) {
    if (opts.dryRun) {
      results.push({ harness: 'OpenCode / Kilo', detected: true, binary: ocBin || ocDir, action: `would sync propellerhead.mjs -> v${version}` });
    } else {
      fs.mkdirSync(ocDir, { recursive: true });
      fs.copyFileSync(path.join(ROOT, '.opencode', 'plugins', 'propellerhead.mjs'), path.join(ocDir, 'propellerhead.mjs'));
      results.push({ harness: 'OpenCode / Kilo', detected: true, binary: ocBin || ocDir, action: `synced propellerhead.mjs -> v${version}` });
    }
  } else {
    results.push({ harness: 'OpenCode / Kilo', detected: false, action: 'skipped (not installed)' });
  }

  return results;
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const autoPull = options.autoPull !== false && !dryRun;
  const home = getHomeDir(env);

  const gitBin = findBinaryOnPath('git', env);
  if (autoPull && gitBin && fs.existsSync(path.join(ROOT, '.git'))) {
    const statusRes = runCliSafe(gitBin, ['status', '--porcelain'], env, 5000);
    if (statusRes.ok && statusRes.stdout === '') {
      runCliSafe(gitBin, ['pull', '--ff-only', 'origin', 'main', '--tags'], env, 15000);
    }
  }

  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha();

  const bins = {
    claude: findBinaryOnPath('claude', env),
    codex: findBinaryOnPath('codex', env),
    copilot: findBinaryOnPath('copilot', env),
    grok: findBinaryOnPath('grok', env),
    agy: findBinaryOnPath('agy', env),
    gemini: findBinaryOnPath('gemini', env),
    pi: findBinaryOnPath('pi', env),
    omp: findBinaryOnPath('omp', env),
    opencode: findBinaryOnPath('opencode', env),
    kilo: findBinaryOnPath('kilo', env),
  };

  const antigravityMode = resolveAntigravityMode(options, env);
  const opts = { env, dryRun, antigravityMode };
  const results = [
    syncClaudeCode(bins.claude, home, version, commitSha, opts),
    syncCodex(bins.codex, home, version, opts),
    syncGrok(bins.grok, home, version, commitSha, opts),
    syncAntigravity(bins.agy, home, version, opts),
    syncGeminiCli(bins.gemini, home, version, opts),
    syncCopilotCli(bins.copilot, version, opts),
    ...syncPiAndOpenCode(bins, home, version, opts),
    syncCursorHarness({ rootDir: ROOT, pluginId: 'propellerhead', version, env, home, dryRun, syncItems: SYNC_ITEMS }),
  ];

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
    const icon = r.detected ? '✓' : '○';
    const name = r.harness.padEnd(20, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(86));
  const updatedCount = report.results.filter((r) => r.detected).length;
  lines.push(`  Harnesses updated : ${updatedCount} / ${report.results.length} compatible agent harnesses detected`);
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
    noPull: false,
    json: false,
    help: false,
    antigravityMode: undefined,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-pull') opts.noPull = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--antigravity-skills') opts.antigravityMode = 'skills';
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
    '  --antigravity-mode=<skills|agents>    Antigravity delegation mode: skills (1x, default) or agents (4x custom)',
    '  --antigravity-skills                  Use 1x skills mode on Antigravity (default)',
    '  --antigravity-agents                  Restore native 4x custom plugin agents on Antigravity',
    '  --sloptimize[=auto|enabled|disabled]  Configure SlopTimize (st) token-savings mode (default: CREW_SLOPTIMIZE_MODE or auto)',
    '  --no-sloptimize                       Disable SlopTimize (st) token savings',
    '  --graph-nav[=auto|enabled|disabled]   Configure RustyGraphify graph-navigation mode (default: CREW_GRAPH_NAVIGATION_MODE or auto)',
    '  --no-graph-nav                        Disable RustyGraphify graph navigation',
    '  --dry-run                             Print planned actions without writing files',
    '  --no-pull                             Skip git pull before syncing harnesses',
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

  const report = syncAllHarnesses({
    dryRun: parsed.dryRun,
    autoPull: !parsed.noPull,
    antigravityMode: parsed.antigravityMode,
    sloptimizeMode: parsed.sloptimizeMode,
    graphNavigationMode: parsed.graphNavigationMode,
  });
  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatSyncReport(report) + '\n');
  }
}

module.exports = {
  syncCursorHarness,
  mergeCursorHooksJson,
  SYNC_ITEMS,
  resolveCrewConfigDir,
  loadAndValidatePersonaManifest,
  registerCrewPresence,
  findBinaryOnPath,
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
};
