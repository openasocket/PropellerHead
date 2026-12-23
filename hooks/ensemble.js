'use strict';
// Dynamic Self-Describing Crew Ensemble Discovery (`hooks/ensemble.js`, Crew/docs/11 §4.1 & §4.5)
//
// 1. Built-in 13-Persona Fallback Map (headhoncho:10 .. dealmaker:130):
//    headhoncho -> rainmaker -> propellerhead -> neckbeard -> hipster -> edgelord ->
//    infrasmith -> storyteller -> cloutchaser -> userchamp -> redline -> measureup -> dealmaker
// 2. Dynamic Drop-In Registry Discovery (`$CREW_CONFIG_DIR/registry/personas/*.json`):
//    - Merges all valid drop-in persona descriptors with the 13-persona fallback map.
//    - Enforces ALL anti-hijack invariants on load:
//        * Reject symlinks (`lstatSync().isSymbolicLink()`) on registry dir & descriptor files
//        * Reject oversized files (> 32768 bytes)
//        * Reject secrets, URLs, IPs, emails, or absolute local paths inside descriptors
//        * Reject invalid JSON or non-object roots
//        * Reject invalid `id` (!/^[a-z][a-z0-9-]{1,47}$/) or reserved platform IDs (`crew`, `ai-audit`, `maestro`, `all`, `coordinator`)
//        * Reject any `storeFile !== "." + id + ".json"` or `storeFile === ".crew.json"` (forbids .crew.json / .ai-audit spoofing)
//        * Clamp any non-core/unsigned descriptor (`kind !== "universal"` or `id` outside official
//          13 core IDs) whose `pipelinePriority < 200` to `200`
//        * Never allow a core ID descriptor to lower its priority below its official core band
//    - Sorts deterministically by `(pipelinePriority ASC, id ASC)` and computes
//      `installedPeers`, `leaderId`, `isEnsembleLeader`, and dynamic peer order for ANY N personas.

const fs = require('fs');
const os = require('os');
const path = require('path');

const CORE_PERSONA_PRIORITIES = Object.freeze({
  headhoncho: 10,
  rainmaker: 20,
  propellerhead: 30,
  neckbeard: 40,
  hipster: 50,
  edgelord: 60,
  infrasmith: 70,
  storyteller: 80,
  cloutchaser: 90,
  userchamp: 100,
  redline: 110,
  measureup: 120,
  dealmaker: 130,
});

const CREW_PIPELINE_ORDER = [
  'headhoncho',
  'rainmaker',
  'propellerhead',
  'neckbeard',
  'hipster',
  'edgelord',
  'infrasmith',
  'storyteller',
  'cloutchaser',
  'userchamp',
  'redline',
  'measureup',
  'dealmaker',
];

const CREW_STORE_FILES = Object.freeze(
  CREW_PIPELINE_ORDER.reduce((acc, id) => {
    acc[id] = `.${id}.json`;
    return acc;
  }, {})
);

const PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const RESERVED_PERSONA_IDS = new Set(['crew', 'ai-audit', 'maestro', 'all', 'coordinator']);
const MAX_PERSONA_DESCRIPTOR_BYTES = 32768;
const MAX_REGISTRY_FILES = 256;
const MIN_NONCORE_PRIORITY = 200;

// Reject secrets, URLs, IPs, emails, or absolute local paths inside registry descriptors.
const DESCRIPTOR_FORBIDDEN_RE =
  /(?:https?:\/\/\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![A-Za-z0-9_.+-])[\w.+-]+@[\w-]+\.[\w.-]+\b|(?<![A-Za-z0-9_.-])(?:\/(?:Users|home|private|var\/folders|Volumes|etc|root)\/[^\s"'<>]*|~\/[^\s"'<>]+)|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>]+|-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|(?:sk|rk|pk)_live_[0-9A-Za-z]{20,})\b)/i;

const SUPPORTED_ENSEMBLE_HARNESSES = [
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
  'cursor',
];

const HARNESS_ALIASES = Object.freeze({
  'claude': 'claude',
  'claude-code': 'claude',
  'claudecode': 'claude',
  'codex': 'codex',
  'openai-codex': 'codex',
  'grok': 'grok',
  'grok-cli': 'grok',
  'antigravity': 'antigravity',
  'agy': 'antigravity',
  'antigravity-cli': 'antigravity',
  'cursor': 'cursor',
  'cursor-agent': 'cursor',
  'copilot': 'copilot',
  'github-copilot': 'copilot',
  'gemini': 'gemini',
  'gemini-cli': 'gemini',
  'pi': 'pi',
  'omp': 'pi',
  'oh-my-pi': 'pi',
  'opencode': 'opencode',
  'kilo': 'opencode',
  'kilocode': 'opencode',
  'crew': 'crew',
  'crew-app': 'crew',
});

function nonEmptyEnv(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function normalizeHarnessId(raw) {
  if (!nonEmptyEnv(raw)) return null;
  const key = String(raw).trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, key)) {
    return HARNESS_ALIASES[key];
  }
  return SUPPORTED_ENSEMBLE_HARNESSES.includes(key) || key === 'crew' ? key : null;
}

/**
 * Layer 2 (<1 ms) runtime harness detection. Zero filesystem reads, zero child processes.
 * Precedence:
 *   1. CREW_HARNESS explicit override
 *   2. Active harness runtime environment variables
 *   3. null (standalone / unknown)
 */
function detectHarness(env = process.env) {
  const safe = env || {};
  const override = normalizeHarnessId(safe.CREW_HARNESS);
  if (override) return override;

  if (nonEmptyEnv(safe.CLAUDE_PLUGIN_ROOT) || nonEmptyEnv(safe.CLAUDECODE) || nonEmptyEnv(safe.CLAUDE_CODE_ENTRYPOINT)) {
    return 'claude';
  }
  if (nonEmptyEnv(safe.CODEX_THREAD_ID) || nonEmptyEnv(safe.CODEX_SANDBOX) || nonEmptyEnv(safe.CODEX_CI)) {
    return 'codex';
  }
  if (nonEmptyEnv(safe.GROK_SESSION_ID) || nonEmptyEnv(safe.GROK_WORKSPACE_ROOT) || nonEmptyEnv(safe.GROK_HOOK_EVENT)) {
    return 'grok';
  }
  if (nonEmptyEnv(safe.ANTIGRAVITY_CLI) || nonEmptyEnv(safe.ANTIGRAVITY_AGENT) || nonEmptyEnv(safe.AGY_SESSION_ID)) {
    return 'antigravity';
  }
  if (nonEmptyEnv(safe.CURSOR_PLUGIN_ROOT) || nonEmptyEnv(safe.CURSOR_TRACE_ID)) {
    return 'cursor';
  }
  if (nonEmptyEnv(safe.COPILOT_CLI) || nonEmptyEnv(safe.GITHUB_COPILOT_CLI)) {
    return 'copilot';
  }
  if (nonEmptyEnv(safe.GEMINI_CLI) || nonEmptyEnv(safe.GEMINI_EXTENSION_ROOT)) {
    return 'gemini';
  }
  if (nonEmptyEnv(safe.PI_CODING_AGENT_DIR) || nonEmptyEnv(safe.OMP_SESSION_ID)) {
    return 'pi';
  }
  if (nonEmptyEnv(safe.OPENCODE_SESSION_ID) || nonEmptyEnv(safe.KILO_SESSION_ID)) {
    return 'opencode';
  }
  if (nonEmptyEnv(safe.CREW_APP) || nonEmptyEnv(safe.CREW_RUN_ID)) {
    return 'crew';
  }
  return null;
}

function getHomeDir(env = process.env) {
  return (env && (env.HOME || env.USERPROFILE)) || os.homedir();
}

function resolveCrewConfigDir(env = process.env) {
  const safeEnv = env || process.env;
  if (safeEnv.CREW_CONFIG_DIR && String(safeEnv.CREW_CONFIG_DIR).trim()) {
    return path.resolve(String(safeEnv.CREW_CONFIG_DIR).trim());
  }
  return path.join(getHomeDir(safeEnv), '.config', 'crew');
}

function safeExists(targetPath) {
  try {
    return Boolean(targetPath) && fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function isSafeNonSymlinkDir(targetPath) {
  try {
    if (!targetPath) return false;
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isSafeNonSymlinkFile(targetPath) {
  try {
    if (!targetPath) return false;
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function readClaudeEnabledPluginsSafe(claudeRoot) {
  try {
    if (!isSafeNonSymlinkDir(claudeRoot)) return null;
    const settingsPath = path.join(claudeRoot, 'settings.json');
    if (!isSafeNonSymlinkFile(settingsPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (parsed && parsed.enabledPlugins && typeof parsed.enabledPlugins === 'object' && !Array.isArray(parsed.enabledPlugins)) {
      return parsed.enabledPlugins;
    }
    return null;
  } catch {
    return null;
  }
}

function safeReadDirLower(dirPath) {
  if (!safeExists(dirPath)) return null;
  try {
    return fs.readdirSync(dirPath).map((entry) => String(entry).toLowerCase());
  } catch {
    return null;
  }
}

function comparePersonas(a, b) {
  if (a.pipelinePriority !== b.pipelinePriority) {
    return a.pipelinePriority - b.pipelinePriority;
  }
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function decodeSimpleEscapes(raw) {
  return String(raw || '')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/');
}

function hasForbiddenDescriptorText(raw) {
  const s = String(raw || '');
  if (DESCRIPTOR_FORBIDDEN_RE.test(s)) return true;
  if (s.includes('\\')) {
    const unescaped = decodeSimpleEscapes(s);
    if (unescaped !== s && DESCRIPTOR_FORBIDDEN_RE.test(unescaped)) return true;
  }
  return false;
}

// Validate & normalize a single drop-in persona descriptor enforcing all §4.5 anti-hijack invariants.
// Returns `{ ok: true, descriptor }` or `{ ok: false, reason }`.
function validatePersonaDescriptor(parsed, rawText = '') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'descriptor root must be a JSON object' };
  }
  if (rawText && Buffer.byteLength(rawText, 'utf8') > MAX_PERSONA_DESCRIPTOR_BYTES) {
    return { ok: false, reason: `descriptor exceeds ${MAX_PERSONA_DESCRIPTOR_BYTES} bytes` };
  }
  const inspectText = rawText || JSON.stringify(parsed);
  if (hasForbiddenDescriptorText(inspectText)) {
    return { ok: false, reason: 'descriptor contains forbidden secret, URL, IP, email, or local path' };
  }

  const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
  if (!PERSONA_ID_RE.test(id)) {
    return { ok: false, reason: `invalid persona id "${id}"` };
  }
  if (RESERVED_PERSONA_IDS.has(id)) {
    return { ok: false, reason: `reserved persona id "${id}" is forbidden` };
  }

  const expectedStoreFile = `.${id}.json`;
  if (
    typeof parsed.storeFile !== 'string' ||
    parsed.storeFile !== expectedStoreFile ||
    parsed.storeFile === '.crew.json'
  ) {
    return {
      ok: false,
      reason: `storeFile "${String(parsed.storeFile || '')}" must strictly equal "${expectedStoreFile}" and must not be ".crew.json"`,
    };
  }

  const kind = typeof parsed.kind === 'string' ? parsed.kind.trim().toLowerCase() : 'domaincraft';
  const isOfficialCore =
    Object.prototype.hasOwnProperty.call(CORE_PERSONA_PRIORITIES, id) && kind === 'universal';

  const rawPriority = Number(parsed.pipelinePriority);
  let pipelinePriority;
  let priorityClamped = false;

  if (isOfficialCore) {
    const coreFloor = CORE_PERSONA_PRIORITIES[id];
    pipelinePriority = Number.isFinite(rawPriority)
      ? Math.max(coreFloor, Math.floor(rawPriority))
      : coreFloor;
    if (Number.isFinite(rawPriority) && Math.floor(rawPriority) < coreFloor) {
      priorityClamped = true;
    }
  } else {
    const candidate = Number.isFinite(rawPriority) ? Math.floor(rawPriority) : MIN_NONCORE_PRIORITY;
    if (candidate < MIN_NONCORE_PRIORITY) {
      pipelinePriority = MIN_NONCORE_PRIORITY;
      priorityClamped = true;
    } else {
      pipelinePriority = candidate;
    }
  }

  return {
    ok: true,
    descriptor: {
      schemaVersion: Number(parsed.schemaVersion) || 1,
      id,
      handle: typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : id,
      version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.1.0',
      kind: kind || 'domaincraft',
      squad: typeof parsed.squad === 'string' && parsed.squad.trim() ? parsed.squad.trim() : 'domaincraft',
      pipelinePriority,
      priorityClamped,
      storeFile: expectedStoreFile,
      wireEnvelope: typeof parsed.wireEnvelope === 'string' ? parsed.wireEnvelope.trim() : '',
      memoryNamespace:
        typeof parsed.memoryNamespace === 'string' && parsed.memoryNamespace.trim()
          ? parsed.memoryNamespace.trim()
          : `memory/agents/${id}`,
      enclaveAware: parsed.enclaveAware !== false,
      fromRegistry: true,
    },
  };
}

// Reads and validates all drop-in persona descriptors in `$CREW_CONFIG_DIR/registry/personas/*.json`.
// Enforces symlink rejection, 32 KiB cap, strict id/storeFile validation, and non-core priority clamping.
function loadRegistryPersonas(env = process.env) {
  const safeEnv = env || process.env;
  const crewDir = resolveCrewConfigDir(safeEnv);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const loaded = new Map();

  try {
    if (!fs.existsSync(personasDir)) return loaded;
    if (fs.lstatSync(registryDir).isSymbolicLink()) return loaded;
    const dirStat = fs.lstatSync(personasDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return loaded;

    const entries = fs.readdirSync(personasDir).sort().slice(0, MAX_REGISTRY_FILES);
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const fullPath = path.join(personasDir, entry);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.size > MAX_PERSONA_DESCRIPTOR_BYTES) continue;

      let raw;
      try {
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      if (Buffer.byteLength(raw, 'utf8') > MAX_PERSONA_DESCRIPTOR_BYTES) continue;

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }

      const check = validatePersonaDescriptor(parsed, raw);
      if (!check.ok) continue;

      const desc = check.descriptor;
      // Prevent a bogus file from overwriting an already-valid entry with a lower priority
      const existing = loaded.get(desc.id);
      if (!existing || entry === `${desc.id}.json`) {
        loaded.set(desc.id, desc);
      }
    }
  } catch {
    /* fail closed: return whatever valid descriptors loaded */
  }

  return loaded;
}

// Merges valid `$CREW_CONFIG_DIR/registry/personas/*.json` descriptors with the built-in 13-persona
// fallback map and returns a deterministically sorted array by `(pipelinePriority ASC, id ASC)`.
function getRegisteredPersonas(env = process.env) {
  const byId = new Map();

  for (const id of CREW_PIPELINE_ORDER) {
    byId.set(id, {
      schemaVersion: 1,
      id,
      handle: id,
      version: '0.1.0',
      kind: 'universal',
      squad: 'universal',
      pipelinePriority: CORE_PERSONA_PRIORITIES[id],
      priorityClamped: false,
      storeFile: `.${id}.json`,
      wireEnvelope: '',
      memoryNamespace: `memory/agents/${id}`,
      enclaveAware: true,
      fromRegistry: false,
    });
  }

  const registryMap = loadRegistryPersonas(env);
  for (const [id, desc] of registryMap.entries()) {
    byId.set(id, desc);
  }

  return Array.from(byId.values()).sort(comparePersonas);
}

// Dynamically collects every OTHER registered persona's `storeFile` (registry merged with 13-persona fallback).
function getSiblingStoreFiles(selfId = 'propellerhead', env = process.env) {
  const normalizedSelf = String(selfId || 'propellerhead').toLowerCase().trim();
  const personas = getRegisteredPersonas(env);
  const out = [];
  for (const p of personas) {
    if (p.id !== normalizedSelf && p.storeFile) {
      out.push(p.storeFile);
    }
  }
  return out;
}

function detectCrewEnsemble(selfId = 'propellerhead', cwd = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  const normalizedSelf = String(selfId || '').toLowerCase().trim();

  const catalog = getRegisteredPersonas(safeEnv);
  const catalogById = new Map(catalog.map((p) => [p.id, p]));
  const peerOrder = catalog.map((p) => p.id);

  if (
    safeEnv.CREW_SOLO_PERSONA &&
    String(safeEnv.CREW_SOLO_PERSONA).toLowerCase().trim() === normalizedSelf
  ) {
    const selfDesc = catalogById.get(normalizedSelf);
    return {
      selfId: normalizedSelf,
      installedPeers: normalizedSelf ? [normalizedSelf] : [],
      peerOrder,
      peers: selfDesc ? [selfDesc] : [],
      isEnsemble: false,
      isEnsembleLeader: true,
      leaderId: normalizedSelf,
    };
  }

  const home = getHomeDir(safeEnv);
  const xdgConfig = safeEnv.XDG_CONFIG_HOME || path.join(home, '.config');
  const defaultClaudeRoot = path.resolve(path.join(home, '.claude'));
  const rawClaudeDir = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' ? safeEnv.CLAUDE_CONFIG_DIR.trim() : '';
  const claudeRoot = rawClaudeDir ? path.resolve(rawClaudeDir) : defaultClaudeRoot;
  const claudeRoots = claudeRoot !== defaultClaudeRoot ? [claudeRoot, defaultClaudeRoot] : [claudeRoot];
  const codexRoot = safeEnv.CODEX_HOME || path.join(home, '.codex');
  const copilotRoot = safeEnv.COPILOT_HOME || path.join(home, '.copilot');
  const grokInstalledDir = path.join(home, '.grok', 'installed-plugins');
  const agyPluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  const geminiExtDir = path.join(home, '.gemini', 'extensions');
  const piExtDirs = [
    path.join(home, '.pi', 'agent', 'extensions'),
    path.join(home, '.omp', 'agent', 'extensions'),
    path.join(home, '.omp', 'extensions'),
  ];
  const openCodeDirs = Array.from(
    new Set([
      path.join(xdgConfig, 'opencode', 'plugins'),
      path.join(home, '.config', 'opencode', 'plugins'),
    ])
  );

  const detected = new Set();
  if (normalizedSelf && catalogById.has(normalizedSelf)) {
    detected.add(normalizedSelf);
  }

  const cursorBase =
    safeEnv && safeEnv.CURSOR_CONFIG_DIR
      ? path.resolve(String(safeEnv.CURSOR_CONFIG_DIR))
      : path.join(home, '.cursor');

  // Layer 2 (<1 ms) harness scoping: when running inside a known harness, scan ONLY that
  // harness's config/plugin dir (+ current workspace stores) instead of stat'ing all harnesses.
  // If CREW_HARNESS is not explicitly forced and the ambient harness root doesn't exist in this
  // HOME (e.g., running cross-harness tests from inside an Antigravity/Claude shell), fall back.
  const activeHarness = detectHarness(safeEnv);
  const explicitOverride = Boolean(safeEnv && safeEnv.CREW_HARNESS && String(safeEnv.CREW_HARNESS).trim());
  const harnessRootExists = (h) => {
    switch (h) {
      case 'claude': return claudeRoots.some((r) => isSafeNonSymlinkDir(r));
      case 'codex': return safeExists(codexRoot);
      case 'copilot': return safeExists(copilotRoot);
      case 'grok': return safeExists(path.join(home, '.grok'));
      case 'antigravity': return safeExists(agyPluginsDir);
      case 'gemini': return safeExists(geminiExtDir);
      case 'pi': return safeExists(path.join(home, '.pi')) || piExtDirs.some((d) => safeExists(d));
      case 'opencode': return openCodeDirs.some((d) => safeExists(d));
      case 'cursor': return safeExists(cursorBase);
      default: return false;
    }
  };
  const scopedHarness =
    activeHarness &&
    SUPPORTED_ENSEMBLE_HARNESSES.includes(activeHarness) &&
    (explicitOverride || harnessRootExists(activeHarness))
      ? activeHarness
      : null;
  const shouldScan = (h) => !scopedHarness || scopedHarness === h;

  let claudeEnabled = null;
  if (shouldScan('claude')) {
    const activeEnabled = readClaudeEnabledPluginsSafe(claudeRoot);
    if (claudeRoot !== defaultClaudeRoot) {
      const fallbackEnabled = readClaudeEnabledPluginsSafe(defaultClaudeRoot);
      if (fallbackEnabled || activeEnabled) {
        claudeEnabled = { ...(fallbackEnabled || {}), ...(activeEnabled || {}) };
      }
    } else {
      claudeEnabled = activeEnabled;
    }
  }

  const grokEntries = shouldScan('grok') ? safeReadDirLower(grokInstalledDir) : null;
  const copilotInstalledEntries = shouldScan('copilot') ? safeReadDirLower(path.join(copilotRoot, 'installed-plugins')) : null;
  const copilotPluginsEntries = shouldScan('copilot') ? safeReadDirLower(path.join(copilotRoot, 'plugins')) : null;

  for (const persona of catalog) {
    const id = persona.id;
    const claudeExplicitlyDisabled = Boolean(
      claudeEnabled && claudeEnabled[`${id}@${id}`] === false
    );

    // 0. Dynamic drop-in presence registry ($CREW_CONFIG_DIR/registry/personas/<id>.json)
    if (persona.fromRegistry && !claudeExplicitlyDisabled) {
      detected.add(id);
      continue;
    }

    // 1. Claude Code (.claude, with read-only fallback from CLAUDE_CONFIG_DIR to ~/.claude)
    if (shouldScan('claude') && claudeEnabled && claudeEnabled[`${id}@${id}`] === true) {
      detected.add(id);
      continue;
    }
    if (shouldScan('claude') && !claudeExplicitlyDisabled) {
      let foundInClaude = false;
      for (const cRoot of claudeRoots) {
        if (!isSafeNonSymlinkDir(cRoot)) continue;
        const pluginsDir = path.join(cRoot, 'plugins');
        if (!isSafeNonSymlinkDir(pluginsDir)) continue;
        const mpEntry = path.join(pluginsDir, 'marketplaces', id);
        const cacheEntry = path.join(pluginsDir, 'cache', id);
        if (isSafeNonSymlinkDir(mpEntry) || isSafeNonSymlinkDir(cacheEntry)) {
          foundInClaude = true;
          break;
        }
      }
      if (foundInClaude) {
        detected.add(id);
        continue;
      }
    }

    // 2. OpenAI Codex (.codex)
    if (
      shouldScan('codex') &&
      (safeExists(path.join(codexRoot, 'plugins', 'cache', id)) ||
        safeExists(path.join(codexRoot, 'plugins', id)))
    ) {
      detected.add(id);
      continue;
    }

    // 3. GitHub Copilot CLI (.copilot)
    if (
      shouldScan('copilot') &&
      (safeExists(path.join(copilotRoot, 'plugins', id)) ||
        safeExists(path.join(copilotRoot, 'installed-plugins', id)) ||
        safeExists(path.join(copilotRoot, 'plugins', 'cache', id)) ||
        safeExists(path.join(copilotRoot, 'marketplace-cache', id)) ||
        (copilotInstalledEntries &&
          copilotInstalledEntries.some((e) => e === id || e.startsWith(`${id}@`))) ||
        (copilotPluginsEntries &&
          copilotPluginsEntries.some((e) => e === id || e.startsWith(`${id}@`))))
    ) {
      detected.add(id);
      continue;
    }

    // 4. Grok CLI (.grok/installed-plugins)
    if (shouldScan('grok') && grokEntries && grokEntries.some((e) => e === id || e.startsWith(`${id}-`))) {
      detected.add(id);
      continue;
    }

    // 5. Antigravity CLI (.gemini/config/plugins)
    if (shouldScan('antigravity') && safeExists(path.join(agyPluginsDir, id))) {
      detected.add(id);
      continue;
    }

    // 6. Gemini CLI (.gemini/extensions)
    if (shouldScan('gemini') && safeExists(path.join(geminiExtDir, id))) {
      detected.add(id);
      continue;
    }

    // 7. Pi / Oh My Pi (.pi/agent/extensions & .omp)
    let foundPi = false;
    if (shouldScan('pi')) {
      for (const dir of piExtDirs) {
        if (
          safeExists(path.join(dir, id)) ||
          safeExists(path.join(dir, `${id}.js`)) ||
          safeExists(path.join(dir, `${id}.mjs`))
        ) {
          foundPi = true;
          break;
        }
      }
    }
    if (foundPi) {
      detected.add(id);
      continue;
    }

    // 8. OpenCode / Kilo Code ($XDG_CONFIG_HOME/opencode/plugins & ~/.config/opencode/plugins)
    let foundOpenCode = false;
    if (shouldScan('opencode')) {
      for (const dir of openCodeDirs) {
        if (
          safeExists(path.join(dir, `${id}.mjs`)) ||
          safeExists(path.join(dir, `${id}.js`)) ||
          safeExists(path.join(dir, id))
        ) {
          foundOpenCode = true;
          break;
        }
      }
    }
    if (foundOpenCode) {
      detected.add(id);
      continue;
    }

    // Cursor IDE / CLI (.cursor/plugins/<id> & .cursor/skills/<id>)
    if (
      shouldScan('cursor') &&
      (fs.existsSync(path.join(cursorBase, 'plugins', id)) ||
        fs.existsSync(path.join(cursorBase, 'skills', id)))
    ) {
      detected.add(id);
      continue;
    }

    // 9. Repo-local single-owner store (.{id}.json)
    if (cwd && safeExists(path.join(cwd, persona.storeFile))) {
      detected.add(id);
    }
  }

  const installedDescriptors = catalog.filter((p) => detected.has(p.id));
  const installedPeers = installedDescriptors.map((p) => p.id);
  const leaderId = installedPeers[0] || normalizedSelf;
  const isEnsemble = installedPeers.length >= 2;
  const isEnsembleLeader = leaderId === normalizedSelf;

  return {
    selfId: normalizedSelf,
    installedPeers,
    peerOrder,
    peers: installedDescriptors,
    isEnsemble,
    isEnsembleLeader,
    leaderId,
  };
}

function adaptEndReplyClause(text) {
  const marker = 'end every reply with ';
  const lower = text.toLowerCase();
  const idx = lower.indexOf(marker);
  if (idx === -1) return text;
  const start = idx + marker.length;
  let end = start;
  while (end < text.length && text[end] !== '.' && text[end] !== '\n') {
    end += 1;
  }
  if (end === start || end >= text.length || text[end] !== '.') {
    return text;
  }
  const clause = text.slice(start, end);
  return (
    text.slice(0, idx) +
    `When acting as the lead specialist for this domain (or when invoked directly via its slash command / subagent), end your reply with ${clause}.` +
    text.slice(end + 1)
  );
}

function formatEnsembleRules(rawRulesText, ensembleInfo) {
  const text = String(rawRulesText || '');
  if (!ensembleInfo || !ensembleInfo.isEnsemble) {
    return text;
  }

  const adapted = adaptEndReplyClause(text);

  if (ensembleInfo.isEnsembleLeader) {
    const installed = Array.isArray(ensembleInfo.installedPeers) ? ensembleInfo.installedPeers : [];
    const peers = installed.join(' -> ');
    const gates = [];
    if (installed.includes('hipster')) {
      gates.push(
        '- Live-Glass UI Gate (Hipster): Whenever UI/web/HTML/CSS/frontend files are created or modified, you MUST run live browser verification (via chrome-devtools MCP or `hipster-verifier` subagent / `node hooks/glass.js`) auditing desktop 1440x900 + mobile 390x844 across every tab/view, recursive alpha-composited WCAG AA contrast (`out = fg * alpha + bg * (1 - alpha)`), and zero unintended visible overlays/modals BEFORE finishing (cap <= 3 remediation loops).'
      );
    }
    if (installed.includes('edgelord')) {
      gates.push(
        '- Red-Team & DLP Gate (EdgeLord): Whenever source files are created or modified, you MUST invoke `edgelord-redteam` (or run static source DLP scanning across comments/fixtures for Luhn PANs, real-format SSNs, raw API keys, and non-empty `.innerHTML =` sinks, plus boundary/IDOR/injection attacks) BEFORE finishing (cap <= 3 remediation loops).'
      );
    }
    const gateBlock = gates.length > 0 ? `\nMandatory Pre-Completion Specialist Gates (do NOT leave peer plugins passive):\n${gates.join('\n')}\n` : '';
    const header =
      `[Crew Universe Ensemble Active: ${peers}]\n` +
      'Multiple Crew Universe personas are active in unison on this harness. Route each task to its owning domain specialist and apply each active persona\'s 3 Gates without stacking competing footers (Governance: HeadHoncho; Build: RainMaker, PropellerHead, NeckBeard, Hipster, EdgeLord; Ship & Run: InfraSmith, UserChamp, RedLine; Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker). Emit only the 3-line footer of the persona owning the primary task domain.\n' +
      gateBlock + '\n';
    return header + adapted;
  }

  return adapted;
}


// --- Lazy / Intelligent Persona Loading & Subagent Scoping ---
const UTILITY_SUBAGENT_TYPES = new Set([
  "explore",
  "plan",
  "claude-code-guide",
  "statusline-setup",
  "research",
  "image-generator",
  "compaction",
  "summarizer",
]);

const PERSONA_INTENT_PATTERNS = Object.freeze({
  rainmaker: /\b(rainmaker|value\s*val|valentino|valentina|scope|cutline|mvp|prioriti[sz]|backlog|roi|market|competitor|pricing|moneti[sz]|triage|north\s*star|worth\s+building|should\s+we\s+build)\b/i,
  propellerhead: /\b(propellerhead|decomp|danny|dani|post[\s-]?mortem|pre[\s-]?mortem|root[\s-]?cause|5[\s-]?whys|fault[\s-]?tree|bug|crash|outage|failing\s+test|stack\s*trace|architect|decompos|slice|dag|invariant|migration|plan)\b/i,
  neckbeard: /\b(neckbeard|larry|lari|implement|refactor|endpoint|api|database|sql|sqlite|postgres|auth|jwt|session|token|security|boundary|scale|perf|latency|cache|concurrency|race|fix|build|code|function|module|rust|typescript|python|backend|server|cli)\b/i,
  hipster: /\b(hipster|sammy|samuel|samantha|ui|ux|dx|css|html|layout|design|page|landing|website|frontend|react|component|drawer|modal|theme|brand|color|contrast|a11y|accessibility|mobile|viewport|responsive|pptx|deck|slide|docx|pdf|polish|slop|live[\s-]?glass)\b/i,
  edgelord: /\b(edgelord|ruckus|ronnie|ronica|red[\s-]?team|fuzz|chaos|pentest|exploit|idor|ssrf|xss|sqli|injection|traversal|symlink|bypass|hostile|adversarial|stress[\s-]?test|load[\s-]?test|toctou|double[\s-]?submit|audit|vulnerab|breach)\b/i,
});

const PERSONA_ROSTER_LINES = Object.freeze({
  headhoncho: "- HeadHoncho (/headhoncho): Executive governance, vision & escalation policy",
  rainmaker: "- RainMaker (/rainmaker): Product scope, ValueScore backlog, ROI & 80% cutline",
  propellerhead: "- PropellerHead (/propellerhead): Feature DAG slicing, pre-mortem & post-mortem root-cause",
  neckbeard: "- NeckBeard (/neckbeard): Minimal boundary-safe code, load/scale & security invariants",
  hipster: "- Hipster (/hipster): 5s UX/DX hierarchy, brand systems, anti-slop & live-glass verification",
  edgelord: "- EdgeLord (/edgelord): Adversarial red-team, hostile fuzzing, concurrency chaos & DLP",
  infrasmith: "- InfraSmith (/infrasmith): CI/CD, IaC, containers, rollback & production operations",
  storyteller: "- StoryTeller (/storyteller): Product narrative, launch copy & release notes",
  cloutchaser: "- CloutChaser (/cloutchaser): Distribution, SEO & growth loops",
  userchamp: "- UserChamp (/userchamp): Customer empathy, support triage & onboarding",
  redline: "- RedLine (/redline): Legal, privacy, licensing & compliance review",
  measureup: "- MeasureUp (/measureup): Analytics, telemetry funnels & experiment rigor",
  dealmaker: "- DealMaker (/dealmaker): Pricing, packaging & enterprise commercial readiness",
});

function isEagerMode(env = process.env) {
  const safe = env || process.env;
  const v = String(safe.CREW_EAGER_LOAD || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function shouldDeferSessionStart(ensembleInfo, env = process.env) {
  return Boolean(ensembleInfo && ensembleInfo.isEnsemble && !isEagerMode(env));
}

function formatEnsembleRosterIndex(ensembleInfo) {
  if (!ensembleInfo || !ensembleInfo.isEnsemble || !ensembleInfo.isEnsembleLeader) return "";
  const installed = Array.isArray(ensembleInfo.installedPeers) ? ensembleInfo.installedPeers : [];
  const peers = installed.join(" -> ");
  const lines = installed.map((id) => PERSONA_ROSTER_LINES[id] || `- ${id} (/${id}): Domain specialist`);
  const gates = [];
  if (installed.includes("hipster")) {
    gates.push("- Live-Glass UI Gate (Hipster): Verify created/modified UI/web/HTML/CSS files via live browser DOM/contrast/mobile checks before finishing (cap <= 3 loops).");
  }
  if (installed.includes("edgelord")) {
    gates.push("- Red-Team & DLP Gate (EdgeLord): Audit created/modified source files for secrets/PII, innerHTML sinks, and trust-boundary attacks before finishing (cap <= 3 loops).");
  }
  const gateBlock = gates.length > 0 ? `\nMandatory Pre-Completion Specialist Gates:\n${gates.join("\n")}\n` : "";
  return (
    `[Crew Universe Ensemble Active: ${peers}]\n` +
    "Lazy persona loading active (only relevant personas hydrate on demand; set CREW_EAGER_LOAD=1 to load all upfront). Deterministic PreToolUse safety guards remain active at 0 token cost. Governance: HeadHoncho; Build: RainMaker, PropellerHead, NeckBeard, Hipster, EdgeLord; Ship & Run: InfraSmith, UserChamp, RedLine; Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker. Emit only the 3-line footer of the persona owning the primary task domain.\n" +
    `Installed Specialists:\n${lines.join("\n")}\n` +
    gateBlock
  ).trim();
}

function matchesPersonaIntent(personaId, prompt) {
  const id = String(personaId || "").trim().toLowerCase();
  const text = String(prompt || "").trim();
  if (!id || !text) return false;
  const re = PERSONA_INTENT_PATTERNS[id];
  if (re && re.test(text)) return true;
  return new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
}

function safeSessionKey(sessionId) {
  const raw = String(sessionId || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return raw || "default";
}

function hydrationMarkerPath(stateDirPath, personaId, sessionId) {
  return path.join(stateDirPath, `${safeSessionKey(sessionId)}.${String(personaId || "crew").toLowerCase()}.hydrated`);
}

function isPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return false;
  try {
    return fs.existsSync(hydrationMarkerPath(stateDirPath, personaId, sessionId));
  } catch {
    return false;
  }
}

function markPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return;
  try {
    fs.mkdirSync(stateDirPath, { recursive: true });
    fs.writeFileSync(hydrationMarkerPath(stateDirPath, personaId, sessionId), "1");
  } catch { /* best-effort */ }
}

function clearPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return;
  try {
    const p = hydrationMarkerPath(stateDirPath, personaId, sessionId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch { /* best-effort */ }
}

function extractSubagentType(input) {
  if (!input || typeof input !== "object") return "";
  const raw = input.agent_type || input.subagent_type || input.agent_name || input.agent || "";
  return String(raw).trim().toLowerCase();
}

function decideSubagentInjection(personaId, input, ensembleInfo, env = process.env) {
  const selfId = String(personaId || "").trim().toLowerCase();
  const agentType = extractSubagentType(input);
  if (agentType) {
    if (UTILITY_SUBAGENT_TYPES.has(agentType)) return "skip";
    const baseName = agentType.includes(":") ? agentType.split(":").pop() : agentType;
    if (
      baseName === selfId ||
      baseName.startsWith(`${selfId}-`) ||
      agentType.startsWith(`${selfId}:`)
    ) {
      return "full";
    }
    const knownPeers = new Set([
      ...Object.keys(PERSONA_ROSTER_LINES),
      ...((ensembleInfo && Array.isArray(ensembleInfo.installedPeers)) ? ensembleInfo.installedPeers : []),
    ]);
    for (const peer of knownPeers) {
      if (peer !== selfId && (baseName === peer || baseName.startsWith(`${peer}-`) || agentType.startsWith(`${peer}:`))) {
        return "skip";
      }
    }
    if (!ensembleInfo || !ensembleInfo.isEnsemble || isEagerMode(env)) return "full";
    return ensembleInfo.isEnsembleLeader ? "roster" : "skip";
  }
  if (!ensembleInfo || !ensembleInfo.isEnsemble || isEagerMode(env)) return "full";
  return ensembleInfo.isEnsembleLeader ? "roster" : "skip";
}

module.exports = {
  CORE_PERSONA_PRIORITIES,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  PERSONA_ID_RE,
  RESERVED_PERSONA_IDS,
  MAX_PERSONA_DESCRIPTOR_BYTES,
  MIN_NONCORE_PRIORITY,
  SUPPORTED_ENSEMBLE_HARNESSES,
  detectHarness,
  getHomeDir,
  resolveCrewConfigDir,
  validatePersonaDescriptor,
  loadRegistryPersonas,
  getRegisteredPersonas,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
  isEagerMode,
  shouldDeferSessionStart,
  formatEnsembleRosterIndex,
  matchesPersonaIntent,
  isPersonaHydrated,
  markPersonaHydrated,
  clearPersonaHydrated,
  extractSubagentType,
  decideSubagentInjection,
};
