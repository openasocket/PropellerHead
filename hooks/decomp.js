'use strict';
// Single-Owner Decomposition & Post-Mortem Store (.propellerhead.json), DAG disjointness & cycle validator,
// Reverse Post-Mortem causal-chain sanitizer, Pre-Mortem & Invariant store, Upstream/Downstream Blast-Radius analyzer
// from .neckbeard.json architecture.flows, RainMaker cutline validator, and VIBES (.ai-audit/) TRACE reader.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const { normalizePersona, personaLabel, readGuardStats } = require('./lib');
const { CREW_PIPELINE_ORDER, CREW_STORE_FILES } = require('./ensemble');

const CONTEXT_BUDGET = Number(process.env.PROPELLERHEAD_CONTEXT_CHARS || 1200);

// Closed enum of allowed failure classification tags for Reverse IR causal chains and Pre-Mortems.
const ALLOWED_FAILURE_CLASSES = new Set([
  'state-race',
  'unvalidated-edge',
  'partial-write',
  'retry-storm',
  'auth-bypass',
  'schema-drift',
  'budget-truncation',
  'resource-leak',
  'symptom-mask',
]);

const ALLOWED_OWNERS = new Set(CREW_PIPELINE_ORDER);

// Sibling 13-Persona Crew Universe repo-local stores (derived from CREW_PIPELINE_ORDER) and shared PM intake queue.
const CREW_PEER_FILES = Object.freeze(
  CREW_PIPELINE_ORDER.reduce((acc, id) => {
    if (id !== 'propellerhead') acc[id] = CREW_STORE_FILES[id];
    return acc;
  }, {})
);
const RAINMAKER_INBOX_FILE = '.rainmaker-inbox.jsonl';

const SAFE_PATH = /^[\w.@+\/-]+$/;

// Patterns that must always be censored from .propellerhead.json and .rainmaker-inbox.jsonl:
// URLs, IPv4/IPv6 addresses, emails, internal hostnames, local absolute paths (/Users/..., /home/..., C:\...), and high-confidence tokens.
const SENSITIVE_TEXT = /(?:https?:\/\/\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b|\b[\w.+-]+@[\w-]+\.[\w.-]+\b|\b[\w-]+\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b|\/(?:Users|home|private|var\/folders)\/\S+|[A-Za-z]:\\\S+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,})\b)/gi;

function sanitizeText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value
    .replace(SENSITIVE_TEXT, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeRelPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || SENSITIVE_TEXT.test(trimmed)) {
    SENSITIVE_TEXT.lastIndex = 0;
    return null;
  }
  SENSITIVE_TEXT.lastIndex = 0;
  const norm = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm.startsWith('/') || norm.startsWith('..') || !SAFE_PATH.test(norm)) return null;
  if (/(^|\/)\.env(?:\.|$)/i.test(norm)) return null;
  if (/^(?:Users|home|private|var|tmp|etc)(?:\/|$)/.test(norm)) return null;
  return norm;
}

function sanitizeBoundaryRef(rawBoundary) {
  if (typeof rawBoundary !== 'string') return '';
  const trimmed = rawBoundary.trim();
  if (!trimmed || SENSITIVE_TEXT.test(trimmed)) {
    SENSITIVE_TEXT.lastIndex = 0;
    return '';
  }
  SENSITIVE_TEXT.lastIndex = 0;
  const parts = trimmed.split('->');
  const left = sanitizeRelPath(parts[0]);
  if (!left) return '';
  if (parts.length < 2) return left;
  const right = String(parts[1] || '').trim().replace(/[^\w.,/@+-]/g, '');
  return right ? `${left}->${right}` : left;
}

// Validates Forward DAG Slices:
// 1. Checks for missing dependencies and cyclic dependencies (`dependsOn` cycle detection).
// 2. Computes topological depth and transitive dependency reachability for every slice.
// 3. Checks that parallel slices (slices at the same topological depth, or slices with no dependency path between them)
//    have 100% disjoint `files` arrays so parallel Claude Agent Team teammates or worker subagents never collide.
// 4. Optionally checks against RainMaker's cutline items.
function validateDagSlices(slices, options = {}) {
  if (!Array.isArray(slices)) {
    return {
      valid: false,
      hasCycle: false,
      cycles: [],
      missingDeps: [],
      fileCollisions: [],
      cutlineViolations: [],
      depths: {},
      layers: [],
    };
  }

  const byId = new Map();
  const duplicateIds = [];
  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.sliceId || s.id || '').trim();
    if (!id) continue;
    if (byId.has(id)) duplicateIds.push(id);
    byId.set(id, {
      sliceId: id,
      files: Array.isArray(s.files) ? s.files.map((f) => sanitizeRelPath(String(f)) || String(f).trim()).filter(Boolean) : [],
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn.map((d) => String(d).trim()).filter(Boolean) : [],
      contract: String(s.contract || ''),
      module: String(s.module || ''),
    });
  }

  const missingDeps = [];
  for (const [id, node] of byId.entries()) {
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        missingDeps.push({ sliceId: id, missingDep: dep });
      }
    }
  }

  // Cycle detection via DFS coloring (0 = unvisited, 1 = visiting, 2 = visited)
  const state = new Map();
  const cycles = [];
  const stack = [];

  function dfs(id) {
    state.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    for (const dep of (node ? node.dependsOn : [])) {
      if (!byId.has(dep)) continue;
      const st = state.get(dep) || 0;
      if (st === 1) {
        const idx = stack.indexOf(dep);
        cycles.push([...stack.slice(idx), dep]);
      } else if (st === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    state.set(id, 2);
  }

  for (const id of byId.keys()) {
    if ((state.get(id) || 0) === 0) dfs(id);
  }

  const hasCycle = cycles.length > 0;
  const depths = {};
  const ancestors = new Map();

  function computeDepthAndAncestors(id, seen = new Set()) {
    if (depths[id] !== undefined) return depths[id];
    if (seen.has(id)) return 0;
    seen.add(id);
    const node = byId.get(id);
    const anc = new Set();
    let maxParentDepth = -1;
    for (const dep of (node ? node.dependsOn : [])) {
      if (!byId.has(dep)) continue;
      anc.add(dep);
      const d = computeDepthAndAncestors(dep, new Set(seen));
      if (d > maxParentDepth) maxParentDepth = d;
      const depAnc = ancestors.get(dep);
      if (depAnc) {
        for (const a of depAnc) anc.add(a);
      }
    }
    ancestors.set(id, anc);
    depths[id] = maxParentDepth + 1;
    return depths[id];
  }

  for (const id of byId.keys()) {
    computeDepthAndAncestors(id);
  }

  const layersMap = new Map();
  for (const [id, d] of Object.entries(depths)) {
    if (!layersMap.has(d)) layersMap.set(d, []);
    layersMap.get(d).push(id);
  }
  const layers = [...layersMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ids]) => ids);

  // Check disjoint file ownership across any two slices that can execute in parallel
  // (i.e. same topological depth or no transitive dependency edge between them).
  const fileCollisions = [];
  const entries = [...byId.values()];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      const aAnc = ancestors.get(a.sliceId) || new Set();
      const bAnc = ancestors.get(b.sliceId) || new Set();
      const ordered = aAnc.has(b.sliceId) || bAnc.has(a.sliceId);
      const sameDepth = depths[a.sliceId] === depths[b.sliceId];
      if (!ordered || sameDepth) {
        const bFiles = new Set(b.files);
        for (const f of a.files) {
          if (bFiles.has(f)) {
            fileCollisions.push({
              sliceA: a.sliceId,
              sliceB: b.sliceId,
              file: f,
              depthA: depths[a.sliceId],
              depthB: depths[b.sliceId],
            });
          }
        }
      }
    }
  }

  // Check optional RainMaker cutline compliance
  const cutlineViolations = [];
  const rawCutline = Array.isArray(options.cutline) ? options.cutline : [];
  if (rawCutline.length > 0) {
    for (const node of entries) {
      const targetText = `${node.files.join(' ')} ${node.contract} ${node.module}`.toLowerCase();
      for (const rule of rawCutline) {
        const cleanRule = String(rule || '').trim();
        if (!cleanRule) continue;
        // Strip leading "no " / "do not build " / "skip " to match the forbidden phrase or file
        const phrase = cleanRule.toLowerCase().replace(/^(?:no|do\s+not\s+(?:build|add|include)|skip|never\s+add)\s+/i, '').trim();
        if (phrase.length >= 4 && targetText.includes(phrase)) {
          cutlineViolations.push({ sliceId: node.sliceId, cutlineItem: cleanRule });
        }
      }
    }
  }

  return {
    valid: !hasCycle && duplicateIds.length === 0 && missingDeps.length === 0 && fileCollisions.length === 0 && cutlineViolations.length === 0,
    hasCycle,
    cycles,
    duplicateIds,
    missingDeps,
    fileCollisions,
    cutlineViolations,
    depths,
    layers,
  };
}

function sanitizeDagSlices(slices, maxSlices = 32) {
  if (!Array.isArray(slices)) return [];
  const out = [];
  const seenIds = new Set();
  for (const s of slices) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    const sliceId = sanitizeText(String(s.sliceId || s.id || ''), 32).replace(/\s+/g, '-');
    if (!sliceId || seenIds.has(sliceId)) continue;
    const files = [];
    if (Array.isArray(s.files)) {
      for (const f of s.files) {
        const cleanFile = sanitizeRelPath(String(f || ''));
        if (cleanFile && !files.includes(cleanFile) && files.length < 24) files.push(cleanFile);
      }
    }
    if (files.length === 0) continue;
    const rawOwner = String(s.owner || 'neckbeard').trim().toLowerCase();
    const owner = ALLOWED_OWNERS.has(rawOwner) ? rawOwner : 'neckbeard';
    const dependsOn = Array.isArray(s.dependsOn)
      ? s.dependsOn.map((d) => sanitizeText(String(d || ''), 32).replace(/\s+/g, '-')).filter((d) => d && d !== sliceId)
      : [];
    seenIds.add(sliceId);
    out.push({
      sliceId,
      parentTaskId: sanitizeText(String(s.parentTaskId || ''), 32),
      owner,
      module: sanitizeText(String(s.module || '(root)'), 48),
      files,
      dependsOn,
      contract: sanitizeText(String(s.contract || ''), 200),
    });
    if (out.length >= maxSlices) break;
  }
  return out;
}

// Sanitizes Reverse IR causal chains:
// - Restricts failure classification tags to ALLOWED_FAILURE_CLASSES.
// - Requires every causal chain to specify non-empty `rootMechanism` and `symptomTrapRejected`.
function sanitizeCausalChains(chains, maxChains = 24) {
  if (!Array.isArray(chains)) return [];
  const out = [];
  for (const c of chains) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
    const rootMechanism = sanitizeText(String(c.rootMechanism || ''), 220);
    const symptomTrapRejected = sanitizeText(String(c.symptomTrapRejected || ''), 220);
    // Reject symptom-only entries that fail to name both the root mechanism and the rejected symptom trap
    if (!rootMechanism || !symptomTrapRejected) continue;

    const rawClass = String(c.classification || '').trim().toLowerCase();
    const classification = ALLOWED_FAILURE_CLASSES.has(rawClass) ? rawClass : 'symptom-mask';
    const id = sanitizeText(String(c.id || `IR-${String(out.length + 1).padStart(2, '0')}`), 24);
    const variantsFound = [];
    if (Array.isArray(c.variantsFound)) {
      for (const vf of c.variantsFound) {
        const cleanFile = sanitizeRelPath(String(vf || ''));
        if (cleanFile && !variantsFound.includes(cleanFile) && variantsFound.length < 24) {
          variantsFound.push(cleanFile);
        }
      }
    }
    const item = {
      id,
      classification,
      symptom: sanitizeText(String(c.symptom || ''), 180),
      trigger: sanitizeText(String(c.trigger || ''), 180),
      rootMechanism,
      symptomTrapRejected,
      variantsFound,
      invariantId: sanitizeText(String(c.invariantId || ''), 24),
    };
    out.push(item);
    if (out.length >= maxChains) break;
  }
  return out;
}

function sanitizePremortems(premortems, maxItems = 24) {
  if (!Array.isArray(premortems)) return [];
  const out = [];
  for (const p of premortems) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const hazard = sanitizeText(String(p.hazard || ''), 200);
    const mitigation = sanitizeText(String(p.mitigation || ''), 200);
    if (!hazard || !mitigation) continue;
    const rawClass = String(p.classification || '').trim().toLowerCase();
    const entry = {
      id: sanitizeText(String(p.id || `PRE-${String(out.length + 1).padStart(2, '0')}`), 24),
      boundary: sanitizeBoundaryRef(String(p.boundary || '')),
      hazard,
      mitigation,
    };
    if (ALLOWED_FAILURE_CLASSES.has(rawClass)) {
      entry.classification = rawClass;
    }
    out.push(entry);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeInvariants(invariants, maxItems = 32) {
  if (!Array.isArray(invariants)) return [];
  const out = [];
  for (const inv of invariants) {
    if (!inv || typeof inv !== 'object' || Array.isArray(inv)) continue;
    const rule = sanitizeText(String(inv.rule || ''), 220);
    if (!rule) continue;
    const testFile = sanitizeRelPath(String(inv.testFile || '')) || '';
    out.push({
      id: sanitizeText(String(inv.id || `INV-${String(out.length + 1).padStart(2, '0')}`), 24),
      module: sanitizeText(String(inv.module || '(root)'), 48),
      rule,
      ...(testFile ? { testFile } : {}),
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeProjectConfig(cfg = {}) {
  const persona = normalizePersona(cfg.persona) || 'danny';
  const dagSlices = sanitizeDagSlices(cfg.dagSlices);
  const premortems = sanitizePremortems(cfg.premortems);
  const causalChains = sanitizeCausalChains(cfg.causalChains);
  const invariants = sanitizeInvariants(cfg.invariants);

  return {
    shared: cfg.shared !== false,
    persona,
    activeInvariant: sanitizeText(String(cfg.activeInvariant || (invariants[0] && invariants[0].rule) || ''), 200),
    activeSlice: sanitizeText(String(cfg.activeSlice || (dagSlices[0] && `${dagSlices[0].sliceId}: ${dagSlices[0].contract}`) || ''), 200),
    dagSlices,
    premortems,
    causalChains,
    invariants,
  };
}

// Validates a raw JSON string written to .propellerhead.json by an agent tool call; returns a denial reason if unsafe or invalid.
function checkPropellerheadJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'invalid JSON in .propellerhead.json';
  }
  const raw = String(text || '');
  SENSITIVE_TEXT.lastIndex = 0;
  const m = SENSITIVE_TEXT.exec(raw);
  SENSITIVE_TEXT.lastIndex = 0;
  if (m) {
    return `sensitive value or absolute path/URL ("${m[0].slice(0, 24)}...") in .propellerhead.json. Store only repo-relative file paths, closed classification tags, and sanitized contracts/invariants`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '.propellerhead.json must be a JSON object';
  }
  if (Array.isArray(parsed.dagSlices) && parsed.dagSlices.length > 0) {
    const dagCheck = validateDagSlices(parsed.dagSlices);
    if (dagCheck.hasCycle) {
      return `cyclic dependency in .propellerhead.json dagSlices (${dagCheck.cycles[0].join(' -> ')})`;
    }
    if (dagCheck.fileCollisions.length > 0) {
      const c = dagCheck.fileCollisions[0];
      return `parallel file collision in .propellerhead.json dagSlices: ${c.sliceA} and ${c.sliceB} both touch "${c.file}"`;
    }
  }
  if (Array.isArray(parsed.causalChains)) {
    for (let i = 0; i < parsed.causalChains.length; i++) {
      const c = parsed.causalChains[i];
      if (!c || typeof c !== 'object') return `causalChains[${i}] must be an object`;
      if (!String(c.rootMechanism || '').trim() || !String(c.symptomTrapRejected || '').trim()) {
        return `causalChains[${i}] must specify both rootMechanism and symptomTrapRejected (symptom-only patches are banned)`;
      }
      if (c.classification && !ALLOWED_FAILURE_CLASSES.has(String(c.classification).trim().toLowerCase())) {
        return `causalChains[${i}] has invalid classification "${c.classification}" (must be one of ${[...ALLOWED_FAILURE_CLASSES].join(', ')})`;
      }
    }
  }
  return null;
}

// Validates any 13-Persona Crew Universe store JSON (.headhoncho.json, .rainmaker.json, .propellerhead.json, etc.)
// or JSONL (.rainmaker-inbox.jsonl) against secrets, URLs, hostnames, IPs, emails, and absolute local paths.
function checkCrewStoreJson(rawText, fileName = '') {
  const s = String(rawText || '').trim();
  if (!s) return 'empty crew store file';
  if (/(?:^|[\\/])\.propellerhead\.json$/.test(String(fileName))) {
    return checkPropellerheadJson(s);
  }
  SENSITIVE_TEXT.lastIndex = 0;
  if (SENSITIVE_TEXT.test(s)) {
    SENSITIVE_TEXT.lastIndex = 0;
    return 'contains a URL, internal hostname, IP address, email, or absolute local path';
  }
  SENSITIVE_TEXT.lastIndex = 0;
  if (String(fileName).endsWith('.jsonl')) {
    const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { return `invalid JSONL on line ${i + 1}`; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return `line ${i + 1} must be a JSON object`;
    }
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(s); } catch { return 'invalid JSON'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'root must be a JSON object';
  return null;
}

function localProjectFile(root = process.cwd(), env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const key = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16);
  const name = path.basename(path.resolve(root)).replace(/[^\w.-]/g, '_') || 'project';
  return path.join(base, 'propellerhead', 'projects', `${name}-${key}.json`);
}

function sharedProjectFile(root = process.cwd()) {
  return path.join(root, '.propellerhead.json');
}

function setGitExclude(root, excluded) {
  try {
    const excludeFile = path.join(root, '.git', 'info', 'exclude');
    if (!fs.existsSync(path.dirname(excludeFile))) return;
    let current = '';
    try { current = fs.readFileSync(excludeFile, 'utf8'); } catch { /* empty */ }
    const lines = current.split('\n').filter((l) => l.trim() !== '.propellerhead.json');
    if (excluded) lines.push('.propellerhead.json');
    fs.writeFileSync(excludeFile, lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n');
  } catch { /* best-effort */ }
}

function readProjectConfig(root = process.cwd(), env = process.env) {
  const localFile = localProjectFile(root, env);
  const sharedFile = sharedProjectFile(root);
  try {
    if (fs.existsSync(localFile)) {
      const localCfg = sanitizeProjectConfig(JSON.parse(fs.readFileSync(localFile, 'utf8')));
      if (localCfg.shared === false) return localCfg;
    }
  } catch { /* fall through */ }
  try {
    if (fs.existsSync(sharedFile)) {
      return sanitizeProjectConfig(JSON.parse(fs.readFileSync(sharedFile, 'utf8')));
    }
  } catch { /* fall through */ }
  return null;
}

function writeProjectConfig(root = process.cwd(), patch = {}, env = process.env) {
  const existing = readProjectConfig(root, env) || {
    shared: true,
    persona: 'danny',
    activeInvariant: '',
    activeSlice: '',
    dagSlices: [],
    premortems: [],
    causalChains: [],
    invariants: [],
  };

  const merged = sanitizeProjectConfig({
    shared: patch.shared !== undefined ? patch.shared : existing.shared,
    persona: patch.persona !== undefined ? patch.persona : existing.persona,
    activeInvariant: patch.activeInvariant !== undefined ? patch.activeInvariant : existing.activeInvariant,
    activeSlice: patch.activeSlice !== undefined ? patch.activeSlice : existing.activeSlice,
    dagSlices: patch.dagSlices !== undefined ? patch.dagSlices : existing.dagSlices,
    premortems: patch.premortems !== undefined ? patch.premortems : existing.premortems,
    causalChains: patch.causalChains !== undefined ? patch.causalChains : existing.causalChains,
    invariants: patch.invariants !== undefined ? patch.invariants : existing.invariants,
  });

  const localFile = localProjectFile(root, env);
  const sharedFile = sharedProjectFile(root);

  if (merged.shared === false) {
    fs.mkdirSync(path.dirname(localFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(localFile, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
    try { if (fs.existsSync(sharedFile)) fs.unlinkSync(sharedFile); } catch { /* ignore */ }
    try {
      execFileSync('git', ['rm', '--cached', '-f', '.propellerhead.json'], { cwd: root, stdio: 'ignore', timeout: 1500 });
    } catch { /* not tracked */ }
    setGitExclude(root, true);
  } else {
    setGitExclude(root, false);
    fs.writeFileSync(sharedFile, JSON.stringify(merged, null, 2) + '\n');
    try { if (fs.existsSync(localFile)) fs.unlinkSync(localFile); } catch { /* ignore */ }
  }
  return merged;
}

function moduleNameForRelPath(relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (parts[0] === '.github' && parts[1] === 'workflows') return '.github/workflows';
  if ((parts[0] === 'packages' || parts[0] === 'crates' || parts[0] === 'apps' || parts[0] === 'hooks' || parts[0] === 'src' || parts[0] === 'functions') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

// Reads .neckbeard.json boundaries and architecture.flows (<fromModule>-><toModule>) to compute
// Upstream Entry Points and Downstream Blast-Radius Modules for any file or module being decomposed or diagnosed.
function computeBlastRadius(root = process.cwd(), targetModuleOrFile = '') {
  const nbPath = path.join(root, '.neckbeard.json');
  let nb = null;
  try {
    if (fs.existsSync(nbPath)) nb = JSON.parse(fs.readFileSync(nbPath, 'utf8'));
  } catch { /* ignore */ }

  const rawTarget = String(targetModuleOrFile || '').trim();
  const targetMod = rawTarget.includes('/') && /\.[a-z0-9]+$/i.test(rawTarget)
    ? moduleNameForRelPath(rawTarget)
    : (rawTarget || '');

  const flows = (nb && nb.architecture && Array.isArray(nb.architecture.flows)) ? nb.architecture.flows : [];
  const boundaries = (nb && nb.boundaries) || {};
  const ext = boundaries.external || {};
  const int = boundaries.internal || {};

  const forwardAdj = new Map();
  const reverseAdj = new Map();
  for (const flow of flows) {
    const [from, to] = String(flow || '').split('->').map((s) => s.trim());
    if (!from || !to || from === to) continue;
    if (!forwardAdj.has(from)) forwardAdj.set(from, new Set());
    forwardAdj.get(from).add(to);
    if (!reverseAdj.has(to)) reverseAdj.set(to, new Set());
    reverseAdj.get(to).add(from);
  }

  // BFS upstream and downstream from targetMod (or across all flows if no specific target)
  const upstreamModules = [];
  const downstreamModules = [];

  if (targetMod) {
    const upQueue = [targetMod];
    const upSeen = new Set([targetMod]);
    while (upQueue.length > 0) {
      const cur = upQueue.shift();
      for (const prev of (reverseAdj.get(cur) || [])) {
        if (!upSeen.has(prev)) {
          upSeen.add(prev);
          upstreamModules.push(prev);
          upQueue.push(prev);
        }
      }
    }

    const downQueue = [targetMod];
    const downSeen = new Set([targetMod]);
    while (downQueue.length > 0) {
      const cur = downQueue.shift();
      for (const next of (forwardAdj.get(cur) || [])) {
        if (!downSeen.has(next)) {
          downSeen.add(next);
          downstreamModules.push(next);
          downQueue.push(next);
        }
      }
    }
  }

  const relevantUpgradeMods = new Set(targetMod ? [targetMod, ...upstreamModules] : []);
  const relevantDownMods = new Set(targetMod ? [targetMod, ...downstreamModules] : []);

  const upstreamEntryPoints = [];
  for (const group of ['ingress', 'egress', 'supply']) {
    for (const item of (ext[group] || [])) {
      const file = String(item).split('->')[0];
      const mod = moduleNameForRelPath(file);
      if (!targetMod || relevantUpgradeMods.has(mod) || file === rawTarget) {
        if (!upstreamEntryPoints.includes(item)) upstreamEntryPoints.push(item);
      }
    }
  }

  const downstreamSinks = [];
  for (const group of ['auth', 'data', 'exec', 'ai']) {
    for (const item of (int[group] || [])) {
      const file = String(item).split('->')[0];
      const mod = moduleNameForRelPath(file);
      if (!targetMod || relevantDownMods.has(mod) || file === rawTarget) {
        if (!downstreamSinks.includes(item)) downstreamSinks.push(item);
      }
    }
  }

  return {
    targetModule: targetMod || '(all)',
    load: (nb && nb.load) || '',
    flows,
    upstreamModules,
    downstreamBlastRadius: downstreamModules,
    upstreamEntryPoints,
    downstreamSinks,
  };
}

// Reads .rainmaker.json activeOutcome and cutline and verifies that forward DAG slices respect the cutline.
function checkCutlineCompliance(root = process.cwd(), slices = []) {
  const rmPath = path.join(root, '.rainmaker.json');
  let rm = null;
  try {
    if (fs.existsSync(rmPath)) rm = JSON.parse(fs.readFileSync(rmPath, 'utf8'));
  } catch { /* ignore */ }
  const cutline = (rm && Array.isArray(rm.cutline)) ? rm.cutline : [];
  const activeOutcome = (rm && rm.activeOutcome) ? String(rm.activeOutcome) : '';
  const result = validateDagSlices(slices, { cutline });
  return {
    activeOutcome,
    cutline,
    compliant: result.cutlineViolations.length === 0,
    violations: result.cutlineViolations,
  };
}

// Reads .ai-audit/incidents/<ID>/incident.json (TRACE v1.0) and .ai-audit/manifest.json when VIBES is present.
function readVibesIncidents(root = process.cwd()) {
  const auditDir = path.join(root, '.ai-audit');
  if (!fs.existsSync(auditDir)) return null;
  const incidents = [];
  const seen = new Set();

  const incidentsRoot = path.join(auditDir, 'incidents');
  if (fs.existsSync(incidentsRoot)) {
    try {
      for (const entry of fs.readdirSync(incidentsRoot, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const entryPath = path.join(incidentsRoot, entry.name);
        let data = null;
        if (entry.isDirectory()) {
          const f1 = path.join(entryPath, 'incident.json');
          const f2 = path.join(entryPath, 'bundle.json');
          if (fs.existsSync(f1)) data = JSON.parse(fs.readFileSync(f1, 'utf8'));
          else if (fs.existsSync(f2)) data = JSON.parse(fs.readFileSync(f2, 'utf8'));
        } else if (entry.name.endsWith('.json')) {
          data = JSON.parse(fs.readFileSync(entryPath, 'utf8'));
        }
        if (data && typeof data === 'object') {
          const id = sanitizeText(String(data.incident_id || entry.name.replace(/\.json$/, '')), 36);
          if (!seen.has(id)) {
            seen.add(id);
            const iocId = (data.trigger && data.trigger.ioc_id) ||
              (Array.isArray(data.indicators) && data.indicators[0]) ||
              data.classification ||
              'TRACE-IOC';
            incidents.push({
              id,
              classification: sanitizeText(String(data.classification || 'trace_incident'), 48),
              status: sanitizeText(String(data.status || 'open').toLowerCase(), 24),
              iocId: sanitizeText(String(iocId), 48),
              declaredBy: sanitizeText(String(data.declared_by || ''), 36),
              declaredAt: sanitizeText(String(data.declared_at || ''), 32),
              affectedSessions: Array.isArray(data.affected_sessions) ? data.affected_sessions.map((s) => sanitizeText(String(s), 24)) : [],
            });
          }
        }
      }
    } catch { /* best-effort */ }
  }

  let evolveDecisions = 0;
  const manifestPath = path.join(auditDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(m.decisions)) evolveDecisions += m.decisions.length;
      if (m.entries && typeof m.entries === 'object') {
        for (const e of Object.values(m.entries)) {
          if (e && e.type === 'decision') evolveDecisions += 1;
        }
      }
    } catch { /* ignore */ }
  }

  const resolvedCount = incidents.filter((i) => i.status === 'resolved' || i.status === 'mitigated' || i.status === 'closed').length;
  return {
    present: true,
    totalIncidents: incidents.length,
    resolvedIncidents: resolvedCount,
    openIncidents: incidents.length - resolvedCount,
    evolveDecisions,
    incidents,
  };
}

function formatVibesIncidentContext(root = process.cwd()) {
  const v = readVibesIncidents(root);
  if (!v) return '';
  const openList = v.incidents
    .filter((i) => i.status !== 'resolved' && i.status !== 'mitigated' && i.status !== 'closed')
    .slice(0, 2)
    .map((i) => `${i.id}(${i.iocId})`)
    .join(',');
  return `VIBES (.ai-audit/): active · TRACE incidents ${v.totalIncidents} (${v.resolvedIncidents} resolved${openList ? ` · open: ${openList}` : ''}) · EVOLVE decisions ${v.evolveDecisions}`;
}

// Reads sibling 13-Persona Crew Universe stores (.headhoncho.json, .rainmaker.json, .neckbeard.json, etc., plus .rainmaker-inbox.jsonl) when present.
function readCrewPeerStores(root = process.cwd()) {
  const peers = {};
  for (const [key, relFile] of Object.entries(CREW_PEER_FILES)) {
    const fp = path.join(root, relFile);
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) peers[key] = parsed;
    } catch { /* ignore malformed peer store */ }
  }
  const inboxPath = path.join(root, RAINMAKER_INBOX_FILE);
  let inboxPending = 0;
  if (fs.existsSync(inboxPath)) {
    try {
      const raw = fs.readFileSync(inboxPath, 'utf8');
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const item = JSON.parse(t);
          if (!item.status || item.status === 'pending' || item.status === 'proposed') inboxPending++;
        } catch {}
      }
    } catch {}
  }
  return { peers, inboxPending };
}

function formatCrewContext(root = process.cwd()) {
  const { peers, inboxPending } = readCrewPeerStores(root);
  const parts = [];
  if (peers.headhoncho) {
    const hh = peers.headhoncho;
    const mode = sanitizeText(String(hh.mode || hh.posture || 'chief-of-staff'), 24);
    const decisions = Array.isArray(hh.decisions) ? hh.decisions.length : (Number(hh.decisionCount) || 0);
    parts.push(`HeadHoncho(Mike): mode=${mode} (${decisions} decisions)`);
  }
  if (peers.rainmaker) {
    const rm = peers.rainmaker;
    const outcome = sanitizeText(String(rm.activeOutcome || rm.northStar || 'active'), 48);
    const cut = sanitizeText(String(Array.isArray(rm.cutline) ? rm.cutline.slice(0, 2).join(', ') : (rm.cutline || '')), 40);
    parts.push(`RainMaker(Val): ${outcome}${cut ? ` [cut: ${cut}]` : ''}${inboxPending > 0 ? ` (${inboxPending} inbox)` : ''}`);
  } else if (inboxPending > 0) {
    parts.push(`RainMaker Inbox: ${inboxPending} pending`);
  }
  if (peers.neckbeard) {
    const nb = peers.neckbeard;
    const load = sanitizeText(String(nb.load || 'armed'), 36);
    const flows = (nb.architecture && Array.isArray(nb.architecture.flows)) ? nb.architecture.flows.length : 0;
    parts.push(`NeckBeard(Larry): ${load}${flows ? ` (${flows} flows)` : ''}`);
  }
  if (peers.hipster) {
    const hp = peers.hipster;
    const ux = sanitizeText(String(hp.activeFlow || hp.glassStatus || 'armed'), 36);
    parts.push(`Hipster(Sammy): ${ux}`);
  }
  if (peers.edgelord) {
    const el = peers.edgelord;
    const rawOpen = el.openFaults ?? el.openBreaches ?? (Array.isArray(el.faults) ? el.faults.length : (Array.isArray(el.breaches) ? el.breaches.length : 0));
    const br = Number(rawOpen) || 0;
    parts.push(`EdgeLord(Ronnie): ${br} open breach(es)`);
  }
  if (peers.infrasmith) {
    const is = peers.infrasmith;
    const status = is.rollbackReady === false
      ? 'rollback=NO'
      : (is.rollbackReady === true ? 'rollback=OK' : sanitizeText(String(is.status || is.deployStatus || 'armed'), 24));
    parts.push(`InfraSmith(Zack): ${status}`);
  }
  if (peers.storyteller) {
    const st = peers.storyteller;
    const status = sanitizeText(String(st.status || st.activeCampaign || st.positioning || 'armed'), 28);
    parts.push(`StoryTeller(Nate): ${status}`);
  }
  if (peers.cloutchaser) {
    const cc = peers.cloutchaser;
    const status = cc.safeToPublish === false
      ? 'publish=HOLD'
      : sanitizeText(String(cc.status || cc.activeCampaign || (cc.safeToPublish === true ? 'publish=OK' : 'armed')), 28);
    parts.push(`CloutChaser(Vic): ${status}`);
  }
  if (peers.userchamp) {
    const uc = peers.userchamp;
    const status = uc.reproVerified === true
      ? 'repro=YES'
      : sanitizeText(String(uc.status || uc.activeQueue || 'armed'), 28);
    parts.push(`UserChamp(Ray): ${status}`);
  }
  if (peers.redline) {
    const rl = peers.redline;
    const status = sanitizeText(String(rl.policyStatus || rl.status || 'armed'), 24);
    parts.push(`RedLine(Jules): policy=${status}`);
  }
  if (peers.measureup) {
    const mu = peers.measureup;
    const status = sanitizeText(String(mu.marginStatus || mu.status || 'armed'), 24);
    parts.push(`MeasureUp(Dave): margin=${status}`);
  }
  if (peers.dealmaker) {
    const dm = peers.dealmaker;
    const status = sanitizeText(String(dm.pipelineStatus || dm.status || dm.activeCampaign || 'armed'), 28);
    parts.push(`DealMaker(Quinn): ${status}`);
  }
  if (parts.length === 0) return '';
  return `Crew Peers [active] ${parts.join(' | ')}`;
}

// Appends a strictly censored finding/variant-cluster/hazard from PropellerHead to .rainmaker-inbox.jsonl.
function appendCrewInboxProposal(root = process.cwd(), proposal = {}) {
  const cleanSummary = sanitizeText(String(proposal.summary || proposal.title || ''), 160);
  if (!cleanSummary) return null;
  const personaKey = normalizePersona(proposal.persona) || 'danny';
  const allowedKinds = ['variant-cluster', 'premortem-hazard', 'root-cause', 'cutline-drift', 'dag-conflict'];
  const record = {
    id: sanitizeText(String(proposal.id || `ph-${Date.now().toString(36)}`), 32),
    timestampIso: new Date().toISOString(),
    from: 'propellerhead',
    persona: personaKey === 'dani' ? 'Decomp Dani' : 'Decomp Danny',
    kind: allowedKinds.includes(proposal.kind) ? proposal.kind : 'variant-cluster',
    boundary: sanitizeBoundaryRef(String(proposal.boundary || '')),
    ePatch: sanitizeText(String(proposal.ePatch || ''), 48),
    summary: cleanSummary,
    status: 'pending',
  };
  const fp = path.join(root, RAINMAKER_INBOX_FILE);
  fs.appendFileSync(fp, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

// Formats concise PropellerHead state + DAG status + active invariants + blast-radius flows + Crew peers for SessionStart / SubagentStart.
function formatProjectContext(root = process.cwd(), env = process.env, options = {}) {
  const cfg = readProjectConfig(root, env);
  const lines = [];
  if (cfg) {
    const mode = cfg.shared === false ? 'local' : '.propellerhead.json, shared';
    lines.push(`PropellerHead Store (${mode}) · Persona: ${personaLabel(cfg.persona)}`);
    if (cfg.activeInvariant) {
      lines.push(`Active Invariant: ${cfg.activeInvariant}`);
    }
    if (cfg.activeSlice) {
      lines.push(`Active Slice: ${cfg.activeSlice}`);
    }
    if (cfg.dagSlices.length > 0) {
      const check = validateDagSlices(cfg.dagSlices);
      const status = check.valid ? `conflict-free (${check.layers.length} depth layer(s))` : `CONFLICT (${check.fileCollisions.length} file collision(s))`;
      lines.push(`Forward DAG [${cfg.dagSlices.length} slice(s) · ${status}]: ${cfg.dagSlices.slice(0, 4).map((s) => `${s.sliceId}(${s.files.join(',')})`).join(' -> ')}`);
    }
    if (cfg.causalChains.length > 0 || cfg.invariants.length > 0 || cfg.premortems.length > 0) {
      const banned = cfg.causalChains.slice(0, 2).map((c) => `${c.id}: ${c.symptomTrapRejected}`).join(' | ');
      lines.push(`Post-Mortem & Invariants [${cfg.invariants.length} invariant(s) · ${cfg.causalChains.length} post-mortem chain(s) · ${cfg.premortems.length} pre-mortem(s)]${banned ? ` · Banned traps: ${banned}` : ''}`);
    }
  } else {
    lines.push('PropellerHead Store: uninitialized (use /propellerhead slice, /propellerhead invariant, /propellerhead-decomp, or /propellerhead-postmortem to persist to .propellerhead.json)');
  }

  const blast = computeBlastRadius(root);
  if (blast.flows.length > 0 || blast.upstreamEntryPoints.length > 0) {
    const flowStr = blast.flows.slice(0, 5).join(',');
    const entryStr = blast.upstreamEntryPoints.slice(0, 3).join(',');
    lines.push(`Topology Seam Map${blast.load ? ` [load: ${blast.load}]` : ''}${entryStr ? ` ingress:${entryStr}` : ''}${flowStr ? ` | flows:${flowStr}` : ''}`);
  }

  if (options.includeCrew !== false) {
    const crewLine = formatCrewContext(root);
    if (crewLine) lines.push(crewLine);
  }

  return lines.join('\n').slice(0, CONTEXT_BUDGET);
}

// Computes and formats the local PropellerHead Decomposition & Post-Mortem Gain report (/propellerhead-gain).
function formatGainReport(root = process.cwd(), env = process.env) {
  const cfg = readProjectConfig(root, env) || sanitizeProjectConfig({});
  const dagValidation = validateDagSlices(cfg.dagSlices);
  const cutCheck = checkCutlineCompliance(root, cfg.dagSlices);
  const vibes = readVibesIncidents(root);
  const guard = readGuardStats(env);
  const blast = computeBlastRadius(root);

  const totalVariants = cfg.causalChains.reduce((acc, c) => acc + (Array.isArray(c.variantsFound) ? c.variantsFound.length : 0), 0);
  const variantMultiplier = cfg.causalChains.length > 0
    ? (totalVariants / cfg.causalChains.length).toFixed(2)
    : '0.00';

  const lines = [
    `PropellerHead Decomposition & Post-Mortem Analysis Gain (${personaLabel(cfg.persona)})`,
    '─'.repeat(78),
    `  Store & Persona        : ${cfg.shared === false ? 'local (~/.config/propellerhead/projects/)' : '.propellerhead.json (shared in Git)'} · ${cfg.persona}`,
    `  Active Invariant       : ${cfg.activeInvariant || '(none locked yet)'}`,
    `  Active Slice           : ${cfg.activeSlice || '(none active)'}`,
    `  Forward DAG Slices     : ${cfg.dagSlices.length} slice(s) across ${dagValidation.layers.length} depth layer(s) · ${dagValidation.valid ? '100% conflict-free' : `${dagValidation.fileCollisions.length} collision(s)`}`,
    `  RainMaker Cutline      : ${cutCheck.cutline.length ? `${cutCheck.cutline.length} rule(s) (${cutCheck.compliant ? '100% compliant' : `${cutCheck.violations.length} violation(s)`})` : 'no cutline active'}`,
    `  Pre-Mortem Hazards     : ${cfg.premortems.length} modeled & mitigated${blast.load ? ` at load (${blast.load})` : ''}`,
    `  Post-Mortem Chains     : ${cfg.causalChains.length} root cause(s) proven · ${cfg.causalChains.length} downstream symptom trap(s) blocked`,
    `  Variant Multiplier     : ${totalVariants} sibling variant(s) immunized (${variantMultiplier}x per post-mortem)`,
    `  Permanent Invariants   : ${cfg.invariants.length} structural invariant(s) locked`,
    `  PreToolUse Guard       : ${guard.total || 0} block(s) recorded`,
    `  VIBES (.ai-audit)      : ${vibes ? `active · ${vibes.totalIncidents} TRACE incident(s) (${vibes.resolvedIncidents} resolved) · ${vibes.evolveDecisions} EVOLVE decision(s)` : 'not detected in workspace'}`,
    '─'.repeat(78),
  ];
  return lines.join('\n');
}

module.exports = {
  ALLOWED_FAILURE_CLASSES,
  ALLOWED_OWNERS,
  CREW_PEER_FILES,
  RAINMAKER_INBOX_FILE,
  SENSITIVE_TEXT,
  sanitizeText,
  sanitizeRelPath,
  sanitizeBoundaryRef,
  validateDagSlices,
  sanitizeDagSlices,
  sanitizeCausalChains,
  sanitizePremortems,
  sanitizeInvariants,
  sanitizeProjectConfig,
  checkPropellerheadJson,
  checkCrewStoreJson,
  localProjectFile,
  sharedProjectFile,
  readProjectConfig,
  writeProjectConfig,
  computeBlastRadius,
  checkCutlineCompliance,
  readVibesIncidents,
  formatVibesIncidentContext,
  readCrewPeerStores,
  formatCrewContext,
  appendCrewInboxProposal,
  formatProjectContext,
  formatGainReport,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const targetDir = args.find((a) => !a.startsWith('-')) || process.cwd();
  if (args.includes('--gain') || args.includes('--summary')) {
    process.stdout.write(formatGainReport(targetDir) + '\n');
  } else {
    process.stdout.write(formatProjectContext(targetDir) + '\n');
  }
}
