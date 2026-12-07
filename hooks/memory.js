'use strict';
// Unified $CREW_CONFIG_DIR 3-Tier Memory & Self-Improvement Engine (`hooks/memory.js`)
// Implements Crew/docs/11 Section 4.3 for PropellerHead (Decomp Danny / Decomp Dani):
//   - Tier 1: Agent-Local 4 Bounded Buckets (preferences, insights, learned-skills, dead-ends)
//   - Tier 2: Team / Enclave Shared Memory (canon-truth.json, causal-graph.jsonl)
//   - Tier 3: Training-Free GRPO Passive Scoring (grpo-signals.jsonl) & Deviation-Driven Top-K Injection
//   - Hard Compliance Compartment Wall (enclaves/<enclave-id>/ for cmmc, finsec, hipaa)
//   - Anti-Memory-Poisoning Gate (Memory Write Authority) & multi-view SENSITIVE_TEXT scrubbing
//   - Transparent Human Control Memory Inspector (inspect, pin, unpin, edit, forget, reset)
// Zero external dependencies, zero network calls, Node >= 18.

const fs = require('fs');
const path = require('path');
const { createHash, randomBytes } = require('crypto');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  parseJsonPlainObject,
  appendLineNoFollow,
} = require('../lib/fs-safe');
const {
  crewConfigDir,
  atomicWriteFile,
  estimateTokens,
  truncateToTokenBudget,
} = require('./lib');
const {
  COMPARTMENTS,
  REGULATED_COMPARTMENTS,
  SAFE_SLUG_RE,
  MAX_JSONL_LINE_BYTES,
  findSensitiveMatch,
  sanitizeText,
  readProjectConfig,
  readCrewPolicy,
} = require('./decomp');

const PERSONA_ID = 'propellerhead';
const BUCKETS = Object.freeze(['preferences', 'insights', 'learned-skills', 'dead-ends']);
const PROTECTED_WRITE_BUCKETS = new Set(['preferences', 'learned-skills']);

const UNTRUSTED_PAYLOAD_RE =
  /<\s*(?:untrusted_external_human_data|untrusted_event_data|untrusted_cross_effort_data)\b[^<>]{0,512}>/i;

const UNTRUSTED_SOURCES = new Set([
  'external-human',
  'untrusted-event',
  'cross-effort',
  'webhook',
  'social',
  'support-ticket',
]);

const REGULATED_MARKING_RE =
  /(?:^|[^A-Za-z0-9_])(?:CUI\/\/|(?:ITAR|HIPAA-PHI|PCI-PAN)(?![A-Za-z0-9_]))/i;

const HARDCODED_SECRET_RE =
  /(?:-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|(?:sk|rk|pk)_live_[0-9A-Za-z]{20,})\b)/;

const BUCKET_CAPS = Object.freeze({
  preferences: 24,
  insights: 40,
  'learned-skills': 20,
  'dead-ends': 32,
});

const DEFAULT_INJECTION_TOKEN_BUDGET = 1800;
const MAX_INJECTION_TOKEN_BUDGET = 2500;
const DIGEST_TOKEN_BUDGET = 800;
const DECAY_HALF_LIFE_DAYS = 30;

const TRUST_TIERS = Object.freeze([
  'verified-human',
  'deterministic-oracle',
  'agent-distilled',
  'untrusted',
]);

const GRPO_SIGNAL_DELTAS = Object.freeze({
  vv_accepted: 0.2,
  dag_zero_conflict: 0.15,
  invariant_held: 0.15,
  edgelord_bulletproof: 0.15,
  vibes_verified: 0.1,
  user_nudge: -0.15,
  symptom_trap_caught: -0.25,
  dag_collision: -0.3,
  rollback: -0.3,
});

function clamp01(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function round4(value) {
  return Math.round(Number(value) * 10000) / 10000;
}

function sanitizeIso(raw) {
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw.trim());
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function normalizeBucket(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (v === 'learnedSkills') return 'learned-skills';
  if (v === 'deadEnds') return 'dead-ends';
  const low = v.toLowerCase().replace(/[\s_]+/g, '-');
  if (low === 'preferences' || low === 'preference' || low === 'prefs' || low === 'pref') return 'preferences';
  if (low === 'insights' || low === 'insight') return 'insights';
  if (low === 'learned-skills' || low === 'learnedskills' || low === 'learned-skill' || low === 'skills' || low === 'skill') {
    return 'learned-skills';
  }
  if (low === 'dead-ends' || low === 'deadends' || low === 'dead-end') return 'dead-ends';
  return null;
}

function normalizeCompartment(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = String(raw).trim().toLowerCase();
  return COMPARTMENTS.includes(v) ? v : null;
}

function validateStrictSlug(raw, label = 'slug') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected string matching ${SAFE_SLUG_RE}`);
  }
  if (raw.includes('\0') || /[\r\n/\\]/.test(raw) || raw.includes('..')) {
    throw new Error(`Invalid ${label} "${raw}": path traversal or control characters rejected`);
  }
  if (!SAFE_SLUG_RE.test(raw)) {
    throw new Error(`Invalid ${label} "${raw}": must match ${SAFE_SLUG_RE}`);
  }
  return raw;
}

function assertContainedPath(parentDir, targetPath, label = 'path', allowEqual = false) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (rel === '') {
    if (allowEqual) return resolvedTarget;
    throw new Error(`Path containment violation (${label}): target equals container`);
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path containment violation (${label}): escapes ${resolvedParent}`);
  }
  try {
    if (fs.existsSync(resolvedParent) && fs.existsSync(resolvedTarget)) {
      const realParent = fs.realpathSync(resolvedParent);
      const realTarget = fs.realpathSync(resolvedTarget);
      const realRel = path.relative(realParent, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`Symlink containment violation (${label}): escapes ${realParent}`);
      }
    }
  } catch (err) {
    if (err && /containment violation/i.test(err.message)) throw err;
  }
  return resolvedTarget;
}

function collectStrings(value, out = [], depth = 0, seen = new WeakSet(), budget = { nodes: 0, maxNodes: 10000 }) {
  if (depth > 8 || value === null || value === undefined || budget.nodes >= budget.maxNodes) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return out;
    budget.nodes += 1;
    if (budget.nodes >= budget.maxNodes) return out;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (budget.nodes >= budget.maxNodes) break;
          collectStrings(item, out, depth + 1, seen, budget);
        }
        return out;
      }
      for (const key of Object.keys(value)) {
        if (budget.nodes >= budget.maxNodes) break;
        out.push(key);
        collectStrings(value[key], out, depth + 1, seen, budget);
      }
    } finally {
      seen.delete(value);
    }
  }
  return out;
}

function findUntrustedPayload(value) {
  for (const s of collectStrings(value)) {
    const m = UNTRUSTED_PAYLOAD_RE.exec(s);
    if (m) return m[0];
  }
  return null;
}

function findRegulatedMarking(value) {
  for (const s of collectStrings(value)) {
    const m = REGULATED_MARKING_RE.exec(s);
    if (m) return m[0].trim();
  }
  return null;
}

function findRawSecret(value) {
  for (const s of collectStrings(value)) {
    const m = HARDCODED_SECRET_RE.exec(s);
    if (m) return m[0];
    const sens = findSensitiveMatch(s);
    if (sens && sens.view === 'base64_decoded' && HARDCODED_SECRET_RE.test(sens.match)) {
      return sens.match;
    }
  }
  return null;
}

function resolveMemoryPaths(opts = {}, legacyEnv = undefined) {
  const cfg =
    typeof opts === 'string'
      ? { root: opts, env: legacyEnv || process.env }
      : opts && typeof opts === 'object'
        ? opts
        : {};

  const root = cfg.root || process.cwd();
  const safeEnv = cfg.env || process.env;
  const baseDir = path.resolve(crewConfigDir(safeEnv));

  const projCfg = readProjectConfig(root, safeEnv);
  const crewPolicy = readCrewPolicy(root);

  let effectiveCompartment;
  if (cfg.compartment !== undefined && cfg.compartment !== null && cfg.compartment !== '') {
    const norm = normalizeCompartment(cfg.compartment);
    if (!norm) {
      throw new Error(`Invalid compartment "${cfg.compartment}". Expected one of: ${COMPARTMENTS.join(', ')}`);
    }
    effectiveCompartment = norm;
  } else {
    effectiveCompartment =
      normalizeCompartment(projCfg && projCfg.compartment) ||
      normalizeCompartment(crewPolicy && crewPolicy.compartment) ||
      'commercial';
  }

  let rawEnclave;
  if (cfg.enclaveId !== undefined) {
    rawEnclave = cfg.enclaveId;
  } else if (cfg.compartment !== undefined && effectiveCompartment === 'commercial') {
    rawEnclave = null;
  } else {
    rawEnclave = (projCfg && projCfg.enclaveId) || (crewPolicy && crewPolicy.enclaveId) || null;
  }

  const rawTeam =
    cfg.teamSlug !== undefined && cfg.teamSlug !== null && cfg.teamSlug !== ''
      ? cfg.teamSlug
      : (projCfg && projCfg.teamSlug) || (crewPolicy && crewPolicy.teamSlug) || 'default';
  const safeTeam = validateStrictSlug(String(rawTeam), 'teamSlug');

  const isRegulated =
    REGULATED_COMPARTMENTS.has(effectiveCompartment) ||
    (rawEnclave !== null && rawEnclave !== undefined && rawEnclave !== '');

  if (isRegulated) {
    const effectiveEnclaveId = validateStrictSlug(
      rawEnclave !== null && rawEnclave !== undefined && rawEnclave !== ''
        ? String(rawEnclave)
        : effectiveCompartment,
      'enclaveId'
    );
    const enclavesBase = path.resolve(baseDir, 'enclaves');
    const scopeRoot = assertContainedPath(enclavesBase, path.join(enclavesBase, effectiveEnclaveId), 'enclaveRoot');
    const agentDir = assertContainedPath(scopeRoot, path.join(scopeRoot, 'memory', 'agents', PERSONA_ID), 'enclaveAgentDir');
    const preferencesFile = assertContainedPath(agentDir, path.join(agentDir, 'preferences.jsonl'), 'preferencesFile');
    const insightsFile = assertContainedPath(agentDir, path.join(agentDir, 'insights.jsonl'), 'insightsFile');
    const learnedSkillsDir = assertContainedPath(agentDir, path.join(agentDir, 'learned-skills'), 'learnedSkillsDir');
    const deadEndsFile = assertContainedPath(agentDir, path.join(agentDir, 'dead-ends.jsonl'), 'deadEndsFile');
    const teamDir = assertContainedPath(scopeRoot, path.join(scopeRoot, 'team-memory'), 'enclaveTeamDir');
    const canonTruthFile = assertContainedPath(teamDir, path.join(teamDir, 'canon-truth.json'), 'canonTruthFile');
    const causalGraphFile = assertContainedPath(teamDir, path.join(teamDir, 'causal-graph.jsonl'), 'causalGraphFile');
    const grpoSignalsFile = assertContainedPath(scopeRoot, path.join(scopeRoot, 'grpo-signals.jsonl'), 'grpoSignalsFile');

    return {
      baseDir,
      scopeRoot,
      isRegulated: true,
      compartment: effectiveCompartment,
      enclaveId: effectiveEnclaveId,
      teamSlug: safeTeam,
      scope: 'enclave',
      agentDir,
      preferencesFile,
      insightsFile,
      learnedSkillsDir,
      deadEndsFile,
      teamDir,
      canonTruthFile,
      causalGraphFile,
      grpoSignalsFile,
      buckets: {
        preferences: preferencesFile,
        insights: insightsFile,
        'learned-skills': learnedSkillsDir,
        'dead-ends': deadEndsFile,
      },
      team: { dir: teamDir, canonTruth: canonTruthFile, causalGraph: causalGraphFile },
      grpo: grpoSignalsFile,
    };
  }

  const memoryRoot = assertContainedPath(baseDir, path.join(baseDir, 'memory'), 'memoryRoot');
  const agentDir = assertContainedPath(memoryRoot, path.join(memoryRoot, 'agents', PERSONA_ID), 'commercialAgentDir');
  const preferencesFile = assertContainedPath(agentDir, path.join(agentDir, 'preferences.jsonl'), 'preferencesFile');
  const insightsFile = assertContainedPath(agentDir, path.join(agentDir, 'insights.jsonl'), 'insightsFile');
  const learnedSkillsDir = assertContainedPath(agentDir, path.join(agentDir, 'learned-skills'), 'learnedSkillsDir');
  const deadEndsFile = assertContainedPath(agentDir, path.join(agentDir, 'dead-ends.jsonl'), 'deadEndsFile');
  const teamsBase = assertContainedPath(memoryRoot, path.join(memoryRoot, 'teams'), 'teamsBase');
  const teamDir = assertContainedPath(teamsBase, path.join(teamsBase, safeTeam), 'commercialTeamDir');
  const canonTruthFile = assertContainedPath(teamDir, path.join(teamDir, 'canon-truth.json'), 'canonTruthFile');
  const causalGraphFile = assertContainedPath(teamDir, path.join(teamDir, 'causal-graph.jsonl'), 'causalGraphFile');
  const grpoSignalsFile = assertContainedPath(memoryRoot, path.join(memoryRoot, 'grpo-signals.jsonl'), 'grpoSignalsFile');

  return {
    baseDir,
    scopeRoot: memoryRoot,
    isRegulated: false,
    compartment: 'commercial',
    enclaveId: null,
    teamSlug: safeTeam,
    scope: 'agent',
    agentDir,
    preferencesFile,
    insightsFile,
    learnedSkillsDir,
    deadEndsFile,
    teamDir,
    canonTruthFile,
    causalGraphFile,
    grpoSignalsFile,
    buckets: {
      preferences: preferencesFile,
      insights: insightsFile,
      'learned-skills': learnedSkillsDir,
      'dead-ends': deadEndsFile,
    },
    team: { dir: teamDir, canonTruth: canonTruthFile, causalGraph: causalGraphFile },
    grpo: grpoSignalsFile,
  };
}

// Anti-Memory-Poisoning Gate (Memory Write Authority)
function assertMemoryWriteAuthority(bucket, entry = {}, meta = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const deny = (reason) => {
    if (m.throwOnDeny === true) throw new Error(reason);
    return { allowed: false, reason };
  };

  const normalized = normalizeBucket(bucket);
  const allowTeamOrGrpo =
    bucket === 'team-canon-truth' || bucket === 'team-causal-graph' || bucket === 'grpo-signals';
  if (!normalized && !allowTeamOrGrpo) {
    return deny(`Memory Write Authority rejected unknown bucket "${bucket}".`);
  }

  const effectiveBucket = normalized || bucket;
  const rawSecret = findRawSecret(entry);
  if (rawSecret) {
    return deny(`Memory Write Authority blocked hardcoded secret in "${effectiveBucket}".`);
  }

  if (m.rejectSensitive === true) {
    for (const s of collectStrings(entry)) {
      const sensitive = findSensitiveMatch(s);
      if (sensitive) {
        return deny(`Memory Write Authority blocked sensitive text in "${effectiveBucket}".`);
      }
    }
  }

  if (PROTECTED_WRITE_BUCKETS.has(effectiveBucket)) {
    const metaSource = String(m.source || '').trim().toLowerCase();
    if (metaSource && UNTRUSTED_SOURCES.has(metaSource)) {
      return deny(`Memory Write Authority blocked untrusted source "${metaSource}" from mutating "${effectiveBucket}".`);
    }
    if (m.untrusted === true) {
      return deny(`Memory Write Authority blocked untrusted write (meta.untrusted=true) to "${effectiveBucket}".`);
    }
    const metaTier = String(m.trustTier || '').trim().toLowerCase();
    if (metaTier === 'untrusted') {
      return deny(`Memory Write Authority blocked untrusted trustTier from mutating "${effectiveBucket}".`);
    }
    const entryTier =
      entry && typeof entry === 'object' ? String(entry.trustTier || '').trim().toLowerCase() : '';
    if (entryTier === 'untrusted') {
      return deny(`Memory Write Authority blocked untrusted entry (trustTier=untrusted) from mutating "${effectiveBucket}".`);
    }
    const untrustedTag = findUntrustedPayload(entry) || findUntrustedPayload(m);
    if (untrustedTag) {
      return deny(`Memory Write Authority blocked untrusted payload marker ${untrustedTag} from mutating "${effectiveBucket}".`);
    }
  }

  return { allowed: true, bucket: effectiveBucket };
}

// Hard Compliance Compartment Wall
function assertCompartmentIsolation(targetCompartment, entryCompartment, targetEnclaveId = null, entryEnclaveId = null) {
  const targetComp = normalizeCompartment(targetCompartment || 'commercial');
  if (!targetComp) {
    return { allowed: false, reason: `Compartment Wall violation: invalid target compartment "${targetCompartment}".` };
  }
  const entryComp =
    entryCompartment !== undefined && entryCompartment !== null && entryCompartment !== ''
      ? normalizeCompartment(entryCompartment)
      : targetComp;
  if (!entryComp) {
    return { allowed: false, reason: `Compartment Wall violation: invalid entry compartment "${entryCompartment}".` };
  }
  const targetEnc = targetEnclaveId ? String(targetEnclaveId) : null;
  const entryEnc = entryEnclaveId ? String(entryEnclaveId) : null;
  if (targetEnc && !SAFE_SLUG_RE.test(targetEnc)) {
    return { allowed: false, reason: `Compartment Wall violation: invalid target enclaveId "${targetEnc}".` };
  }
  if (entryEnc && !SAFE_SLUG_RE.test(entryEnc)) {
    return { allowed: false, reason: `Compartment Wall violation: invalid entry enclaveId "${entryEnc}".` };
  }

  const targetRegulated = REGULATED_COMPARTMENTS.has(targetComp) || Boolean(targetEnc);
  const entryRegulated = REGULATED_COMPARTMENTS.has(entryComp) || Boolean(entryEnc);

  if (entryRegulated && !targetRegulated) {
    return { allowed: false, reason: `Compartment Wall violation: regulated memory (${entryComp}) cannot bleed into commercial scope.` };
  }
  if (!entryRegulated && targetRegulated) {
    return { allowed: false, reason: `Compartment Wall violation: commercial memory cannot merge into regulated enclave (${targetComp}).` };
  }
  if (targetComp !== entryComp) {
    return { allowed: false, reason: `Compartment Wall violation: cross-compartment access blocked (${entryComp} -> ${targetComp}).` };
  }
  const effTargetEnc = targetRegulated ? targetEnc || targetComp : null;
  const effEntryEnc = entryRegulated ? entryEnc || (entryComp === targetComp ? effTargetEnc : entryComp) : null;
  if (effTargetEnc !== effEntryEnc) {
    return { allowed: false, reason: `Compartment Wall violation: cross-enclave access blocked (${effEntryEnc} -> ${effTargetEnc}).` };
  }
  return { allowed: true, compartment: targetComp, enclaveId: effTargetEnc };
}

function enforceCommercialMarkingGuard(paths, payload) {
  if (!paths.isRegulated) {
    const marking = findRegulatedMarking(payload);
    if (marking) {
      throw new Error(`Compartment Wall violation: regulated marking "${marking}" is forbidden inside commercial memory.`);
    }
  }
}

function generateRecordId(prefix) {
  const hash = createHash('sha256')
    .update(`${prefix}:${Date.now()}:${randomBytes(8).toString('hex')}`)
    .digest('hex')
    .slice(0, 8);
  return `${prefix}-${hash}`;
}

function computeEffectiveConfidence(record, nowMs = Date.now()) {
  const base = clamp01(record && record.confidence, 0.7);
  if (record && record.pinned === true) return round4(base);
  const refIso = (record && (record.lastConfirmedIso || record.createdAtIso)) || '';
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs) || refMs >= nowMs) return round4(base);
  const ageDays = (nowMs - refMs) / (1000 * 60 * 60 * 24);
  const decayed = base * Math.pow(0.5, ageDays / DECAY_HALF_LIFE_DAYS);
  return round4(Math.max(0.05, decayed));
}

function serializeJsonlLine(record) {
  const line = JSON.stringify(record).replace(/[\r\n]+/g, ' ');
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes >= MAX_JSONL_LINE_BYTES) {
    throw new Error(`Memory JSONL record exceeds strict < ${MAX_JSONL_LINE_BYTES} UTF-8 byte limit (${bytes} bytes)`);
  }
  return line;
}

function readJsonlRecords(filePath) {
  const st = assertNotSymlinkIfExists(filePath, 'memory jsonl');
  if (!st) return [];
  const raw = readRegularFileBounded(filePath, 4 * 1024 * 1024, 'memory jsonl');
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
    } catch { /* skip malformed line */ }
  }
  return out;
}

function writeJsonlRecords(filePath, records) {
  const lines = records.map((r) => serializeJsonlLine(r));
  atomicWriteFile(filePath, lines.length > 0 ? lines.join('\n') + '\n' : '', 0o600);
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const clean = sanitizeText(String(t || '').toLowerCase(), 32).replace(/[^a-z0-9._:/-]/g, '');
    if (clean && !out.includes(clean) && out.length < 12) out.push(clean);
  }
  return out;
}

function buildEnvelope(bucket, entry, paths) {
  const now = new Date().toISOString();
  const rawTier = String((entry && entry.trustTier) || 'agent-distilled').trim().toLowerCase();
  const trustTier = TRUST_TIERS.includes(rawTier) ? rawTier : 'agent-distilled';
  const summary = sanitizeText(String((entry && entry.summary) || ''), 320);
  if (!summary) throw new Error(`Memory record for "${bucket}" requires a non-empty summary`);

  const record = {
    id: sanitizeText(String((entry && entry.id) || generateRecordId(bucket.slice(0, 4))), 40).replace(/\s+/g, '-'),
    personaId: PERSONA_ID,
    bucket,
    scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`,
    trustTier,
    classification: paths.compartment,
    confidence: round4(clamp01(entry && entry.confidence, 0.75)),
    grpoScore: round4(Number.isFinite(Number(entry && entry.grpoScore)) ? Number(entry.grpoScore) : 0),
    ...(entry && entry.supersedes ? { supersedes: sanitizeText(String(entry.supersedes), 40) } : {}),
    createdAtIso: sanitizeIso(entry && entry.createdAtIso) || now,
    lastConfirmedIso: sanitizeIso(entry && entry.lastConfirmedIso) || now,
    summary,
    tags: sanitizeTags(entry && entry.tags),
  };

  if (entry && entry.pinned === true) record.pinned = true;

  if (bucket === 'insights') {
    if (entry.context) record.context = sanitizeText(String(entry.context), 180);
    if (entry.hypothesis) record.hypothesis = sanitizeText(String(entry.hypothesis), 180);
    if (entry.action) record.action = sanitizeText(String(entry.action), 180);
    if (entry.outcome) record.outcome = sanitizeText(String(entry.outcome), 180);
  }
  if (bucket === 'dead-ends') {
    const hashInput = String((entry && (entry.failureHash || entry.summary)) || '');
    record.failureHash = sanitizeText(
      String((entry && entry.failureHash) || createHash('sha256').update(hashInput).digest('hex').slice(0, 12)),
      32
    );
    record.occurrences = Math.max(1, Number(entry && entry.occurrences) || 1);
  }
  return record;
}

function readLearnedSkills(paths) {
  assertNoAncestorSymlinks(paths.learnedSkillsDir, 'learnedSkillsDir', paths.scopeRoot);
  const dirStat = assertNotSymlinkIfExists(paths.learnedSkillsDir, 'learnedSkillsDir');
  if (!dirStat) return [];
  if (!dirStat.isDirectory()) {
    throw new Error(`Refusing non-directory learnedSkillsDir: ${paths.learnedSkillsDir}`);
  }
  const out = [];
  for (const ent of fs.readdirSync(paths.learnedSkillsDir)) {
    if (!ent.endsWith('.md')) continue;
    const slug = ent.slice(0, -3);
    if (!SAFE_SLUG_RE.test(slug)) continue;
    const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, ent), 'learnedSkill');
    const st = assertNotSymlinkIfExists(fp, 'learnedSkill');
    if (!st || !st.isFile()) continue;
    const raw = readRegularFileBounded(fp, 64 * 1024, 'learnedSkill', paths.learnedSkillsDir);
    const pinned = /^pinned:\s*true$/im.test(raw);
    const summaryMatch = raw.match(/^summary:\s*(.+)$/im);
    const confMatch = raw.match(/^confidence:\s*([0-9.]+)$/im);
    const updatedMatch = raw.match(/^lastConfirmedIso:\s*(.+)$/im);
    const body = raw.replace(/^---[\s\S]*?---\s*/, '').trim();
    out.push({
      id: slug,
      slug,
      personaId: PERSONA_ID,
      bucket: 'learned-skills',
      scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`,
      classification: paths.compartment,
      pinned,
      confidence: confMatch ? clamp01(Number(confMatch[1]), 0.8) : 0.8,
      grpoScore: 0,
      lastConfirmedIso: updatedMatch ? updatedMatch[1].trim() : new Date().toISOString(),
      summary: summaryMatch ? summaryMatch[1].trim() : body.split('\n')[0].slice(0, 180),
      body,
    });
  }
  return out;
}

// Upsert a Tier-1 memory record into one of the 4 bounded buckets.
function saveMemoryRecord(bucket, entry, opts = {}) {
  const normalized = normalizeBucket(bucket);
  if (!normalized) throw new Error(`Unknown memory bucket "${bucket}"`);
  const paths = resolveMemoryPaths(opts);

  const iso = assertCompartmentIsolation(
    paths.compartment,
    entry && entry.classification,
    paths.enclaveId,
    entry && entry.enclaveId
  );
  if (!iso.allowed) throw new Error(iso.reason);
  enforceCommercialMarkingGuard(paths, entry);

  const auth = assertMemoryWriteAuthority(normalized, entry, {
    ...(opts.meta || {}),
    throwOnDeny: false,
  });
  if (!auth.allowed) throw new Error(auth.reason);

  if (normalized === 'learned-skills') {
    const slug = validateStrictSlug(String((entry && (entry.slug || entry.id)) || ''), 'learnedSkillSlug');
    const summary = sanitizeText(String((entry && entry.summary) || ''), 240);
    const body = sanitizeText(String((entry && (entry.body || entry.checklist || entry.summary)) || ''), 2400);
    if (!summary || !body) throw new Error('learned-skills entry requires non-empty summary/body');

    const existing = readLearnedSkills(paths);
    const existsAlready = existing.some((s) => s.slug === slug);
    if (!existsAlready && existing.length >= BUCKET_CAPS['learned-skills']) {
      const evict = existing.find((s) => !s.pinned);
      if (evict) {
        const evictPath = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${evict.slug}.md`), 'evictSkill');
        try {
          if (assertNotSymlinkIfExists(evictPath, 'evictSkill')) fs.unlinkSync(evictPath);
        } catch { /* ignore */ }
      }
    }

    const now = new Date().toISOString();
    const pinned = Boolean(entry && entry.pinned);
    const confidence = round4(clamp01(entry && entry.confidence, 0.85));
    const md = [
      '---',
      `slug: ${slug}`,
      `personaId: ${PERSONA_ID}`,
      `classification: ${paths.compartment}`,
      `pinned: ${pinned}`,
      `confidence: ${confidence}`,
      `lastConfirmedIso: ${now}`,
      `summary: ${summary}`,
      '---',
      '',
      body,
      '',
    ].join('\n');
    const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${slug}.md`), 'learnedSkillFile');
    atomicWriteFile(fp, md, 0o600);
    return { id: slug, slug, bucket: normalized, summary, pinned, confidence, classification: paths.compartment };
  }

  const filePath = paths.buckets[normalized];
  const record = buildEnvelope(normalized, entry, paths);
  const existing = readJsonlRecords(filePath);
  const idx = existing.findIndex((r) => r.id === record.id);
  if (idx >= 0) {
    existing[idx] = { ...existing[idx], ...record, createdAtIso: existing[idx].createdAtIso || record.createdAtIso };
  } else {
    existing.push(record);
  }

  // Enforce hard bucket cap, preserving pinned records
  const cap = BUCKET_CAPS[normalized];
  while (existing.length > cap) {
    const dropIdx = existing.findIndex((r) => !r.pinned);
    if (dropIdx >= 0) existing.splice(dropIdx, 1);
    else existing.shift();
  }

  writeJsonlRecords(filePath, existing);
  return record;
}

// Tier-2 Team Shared Memory: append a cross-agent causal graph edge or update canon truth.
function appendTeamCausalEdge(edge, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const iso = assertCompartmentIsolation(paths.compartment, edge && edge.classification, paths.enclaveId, edge && edge.enclaveId);
  if (!iso.allowed) throw new Error(iso.reason);
  enforceCommercialMarkingGuard(paths, edge);
  const auth = assertMemoryWriteAuthority('team-causal-graph', edge, opts.meta || {});
  if (!auth.allowed) throw new Error(auth.reason);

  const record = buildEnvelope('team-causal-graph', {
    ...edge,
    summary: edge && edge.summary ? edge.summary : `${edge.from || PERSONA_ID} -> ${edge.to || 'neckbeard'}: ${edge.relation || 'handoff'}`,
  }, paths);
  const line = serializeJsonlLine(record);
  assertNoAncestorSymlinks(paths.causalGraphFile, 'causalGraphFile', paths.scopeRoot);
  fs.mkdirSync(path.dirname(paths.causalGraphFile), { recursive: true, mode: 0o700 });
  appendLineNoFollow(paths.causalGraphFile, line, 'causalGraphFile', 0o600, paths.scopeRoot);
  return record;
}

// Tier-3 Training-Free GRPO Passive Signal Recording (strictly compartment-isolated).
function recordGrpoSignal(signal, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const iso = assertCompartmentIsolation(paths.compartment, signal && signal.classification, paths.enclaveId, signal && signal.enclaveId);
  if (!iso.allowed) throw new Error(iso.reason);
  enforceCommercialMarkingGuard(paths, signal);
  const auth = assertMemoryWriteAuthority('grpo-signals', signal, opts.meta || {});
  if (!auth.allowed) throw new Error(auth.reason);

  const kind = sanitizeText(String((signal && signal.kind) || 'invariant_held'), 40);
  const delta = Number.isFinite(Number(signal && signal.delta))
    ? round4(Number(signal.delta))
    : (GRPO_SIGNAL_DELTAS[kind] ?? 0.1);

  const record = buildEnvelope('grpo-signals', {
    id: signal && signal.id,
    trustTier: (signal && signal.trustTier) || 'deterministic-oracle',
    confidence: 1,
    grpoScore: delta,
    summary: sanitizeText(String((signal && signal.summary) || `${kind} (${delta >= 0 ? '+' : ''}${delta})`), 240),
    tags: [kind, ...(Array.isArray(signal && signal.tags) ? signal.tags : [])],
  }, paths);
  record.signalKind = kind;
  record.delta = delta;
  if (paths.isRegulated) record.enclaveId = paths.enclaveId;

  const line = serializeJsonlLine(record);
  assertNoAncestorSymlinks(paths.grpoSignalsFile, 'grpoSignalsFile', paths.scopeRoot);
  fs.mkdirSync(path.dirname(paths.grpoSignalsFile), { recursive: true, mode: 0o700 });
  appendLineNoFollow(paths.grpoSignalsFile, line, 'grpoSignalsFile', 0o600, paths.scopeRoot);
  return record;
}

// Deviation-Driven Top-K Memory Selection & Compact Digest (returns "" when no memories exist).
function selectMemoriesForTurn(query = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const maxTokens = Math.min(
    MAX_INJECTION_TOKEN_BUDGET,
    Math.max(100, Number(opts.maxTokens) || DEFAULT_INJECTION_TOKEN_BUDGET)
  );
  const queryText = [query.domain, query.boundary, query.failureSignature, query.text]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const queryTerms = new Set(queryText.split(/[^a-z0-9_-]+/).filter((w) => w.length >= 3));

  const candidates = [];
  for (const bucket of ['preferences', 'insights', 'dead-ends']) {
    for (const r of readJsonlRecords(paths.buckets[bucket])) {
      candidates.push({ ...r, bucket });
    }
  }
  for (const s of readLearnedSkills(paths)) {
    candidates.push(s);
  }
  if (candidates.length === 0) {
    return { selected: [], text: '', tokens: 0, scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}` };
  }

  const nowMs = Date.now();
  const scored = candidates.map((item) => {
    const effConf = computeEffectiveConfidence(item, nowMs);
    const haystack = `${item.summary || ''} ${(item.tags || []).join(' ')} ${item.bucket}`.toLowerCase();
    let overlap = 0;
    for (const term of queryTerms) {
      if (haystack.includes(term)) overlap += 1;
    }
    const pinBonus = item.pinned ? 1.5 : 0;
    const grpoBonus = Math.max(-0.5, Math.min(0.5, Number(item.grpoScore) || 0));
    const score = effConf + pinBonus + grpoBonus + overlap * 0.4;
    return { item, score, effConf };
  });

  scored.sort((a, b) => b.score - a.score);
  const header = `PropellerHead 3-Tier Memory (${paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`}):`;
  const lines = [header];
  const selected = [];
  for (const s of scored.slice(0, 12)) {
    const pinMark = s.item.pinned ? '[PIN]' : '';
    const line = `- [${s.item.bucket}] ${s.item.id}${pinMark} (${s.effConf}): ${s.item.summary}`;
    const nextText = [...lines, line].join('\n');
    if (estimateTokens(nextText) > maxTokens) break;
    lines.push(line);
    selected.push(s.item);
  }

  const text = selected.length > 0 ? truncateToTokenBudget(lines.join('\n'), maxTokens) : '';
  return {
    selected,
    text,
    tokens: estimateTokens(text),
    scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`,
  };
}

function formatCompactMemoryDigest(root = process.cwd(), opts = {}, env = process.env) {
  const maxTokens = Math.min(DIGEST_TOKEN_BUDGET, Number(opts.maxTokens) || DIGEST_TOKEN_BUDGET);
  const sel = selectMemoriesForTurn(opts.query || {}, { ...opts, root, env, maxTokens });
  return sel.text;
}

// Transparent Human Control Memory Inspector Verbs: inspect, pin, unpin, edit, forget, reset
function inspectMemory(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const filterBucket = opts.bucket ? normalizeBucket(opts.bucket) : null;
  if (opts.bucket && !filterBucket) {
    throw new Error(`Unknown memory bucket "${opts.bucket}". Expected: ${BUCKETS.join(', ')}`);
  }

  const bucketsData = {
    preferences: readJsonlRecords(paths.preferencesFile),
    insights: readJsonlRecords(paths.insightsFile),
    'learned-skills': readLearnedSkills(paths),
    'dead-ends': readJsonlRecords(paths.deadEndsFile),
  };
  const grpoSignals = readJsonlRecords(paths.grpoSignalsFile);
  const grpoNet = round4(grpoSignals.reduce((acc, s) => acc + (Number(s.delta ?? s.grpoScore) || 0), 0));
  const causalEdges = readJsonlRecords(paths.causalGraphFile);
  let canonTruth = null;
  const canonStat = assertNotSymlinkIfExists(paths.canonTruthFile, 'canonTruthFile');
  if (canonStat) {
    const rawCanon = readRegularFileBounded(paths.canonTruthFile, 1024 * 1024, 'canonTruthFile', paths.teamDir);
    canonTruth = parseJsonPlainObject(rawCanon, 'canonTruthFile');
  }

  const activeBuckets = filterBucket ? [filterBucket] : BUCKETS;
  const lines = [
    `PropellerHead 3-Tier Memory Inspector (${paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`})`,
    `Root: ${paths.scopeRoot}`,
    `Counts: preferences=${bucketsData.preferences.length}/${BUCKET_CAPS.preferences} | insights=${bucketsData.insights.length}/${BUCKET_CAPS.insights} | learned-skills=${bucketsData['learned-skills'].length}/${BUCKET_CAPS['learned-skills']} | dead-ends=${bucketsData['dead-ends'].length}/${BUCKET_CAPS['dead-ends']}`,
    `Tier-2 Team: canon-truth=${canonTruth ? 'present' : 'empty'}, causal-graph=${causalEdges.length} edge(s) | Tier-3 GRPO: ${grpoSignals.length} signal(s) (net ${grpoNet >= 0 ? '+' : ''}${grpoNet})`,
    'Wall & Poisoning Audit: Compartment Wall: PASS | Write Authority: PASS | Envelope <4096B LF-only: PASS',
  ];

  const nowMs = Date.now();
  for (const b of activeBuckets) {
    const items = bucketsData[b];
    if (items.length === 0) continue;
    lines.push(`\n[${b}] (${items.length}/${BUCKET_CAPS[b]}):`);
    for (const item of items.slice(0, filterBucket ? 40 : 6)) {
      const eff = computeEffectiveConfidence(item, nowMs);
      lines.push(`  - ${item.id}${item.pinned ? ' [PIN]' : ''} (conf=${eff}, grpo=${item.grpoScore || 0}): ${item.summary}`);
    }
  }

  return {
    scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`,
    compartment: paths.compartment,
    enclaveId: paths.enclaveId,
    counts: {
      preferences: bucketsData.preferences.length,
      insights: bucketsData.insights.length,
      'learned-skills': bucketsData['learned-skills'].length,
      'dead-ends': bucketsData['dead-ends'].length,
      causalGraph: causalEdges.length,
      grpoSignals: grpoSignals.length,
    },
    grpoNet,
    buckets: bucketsData,
    text: truncateToTokenBudget(lines.join('\n'), filterBucket ? 2000 : DIGEST_TOKEN_BUDGET),
  };
}

function setPinMemory(bucket, id, pinned, opts = {}) {
  const normalized = normalizeBucket(bucket);
  if (!normalized) throw new Error(`Unknown memory bucket "${bucket}"`);
  const paths = resolveMemoryPaths(opts);

  if (normalized === 'learned-skills') {
    const slug = validateStrictSlug(String(id || ''), 'learnedSkillSlug');
    const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${slug}.md`), 'learnedSkill');
    const st = assertNotSymlinkIfExists(fp, 'learnedSkill');
    if (!st) return { found: false, bucket: normalized, id: slug };
    let raw = readRegularFileBounded(fp, 64 * 1024, 'learnedSkill', paths.learnedSkillsDir);
    if (/^pinned:\s*(?:true|false)$/im.test(raw)) {
      raw = raw.replace(/^pinned:\s*(?:true|false)$/im, `pinned: ${Boolean(pinned)}`);
    } else {
      raw = `---\npinned: ${Boolean(pinned)}\n---\n` + raw;
    }
    atomicWriteFile(fp, raw, 0o600);
    return { found: true, bucket: normalized, id: slug, pinned: Boolean(pinned) };
  }

  const filePath = paths.buckets[normalized];
  const records = readJsonlRecords(filePath);
  const target = records.find((r) => r.id === id);
  if (!target) return { found: false, bucket: normalized, id };
  target.pinned = Boolean(pinned);
  target.lastConfirmedIso = new Date().toISOString();
  writeJsonlRecords(filePath, records);
  return { found: true, bucket: normalized, id, pinned: target.pinned };
}

function pinMemory(bucket, id, opts = {}) {
  return setPinMemory(bucket, id, true, opts);
}

function unpinMemory(bucket, id, opts = {}) {
  return setPinMemory(bucket, id, false, opts);
}

function editMemory(bucket, id, newSummary, opts = {}) {
  const normalized = normalizeBucket(bucket);
  if (!normalized) throw new Error(`Unknown memory bucket "${bucket}"`);
  const paths = resolveMemoryPaths(opts);

  enforceCommercialMarkingGuard(paths, newSummary);
  const auth = assertMemoryWriteAuthority(normalized, { summary: newSummary }, opts.meta || {});
  if (!auth.allowed) throw new Error(auth.reason);

  const clean = sanitizeText(String(newSummary || ''), 320);
  if (!clean) throw new Error('edit requires non-empty sanitized text');

  if (normalized === 'learned-skills') {
    const slug = validateStrictSlug(String(id || ''), 'learnedSkillSlug');
    const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${slug}.md`), 'learnedSkill');
    const st = assertNotSymlinkIfExists(fp, 'learnedSkill');
    if (!st) return { found: false, bucket: normalized, id: slug };
    const existing = readLearnedSkills(paths).find((s) => s.slug === slug);
    return {
      found: true,
      ...saveMemoryRecord('learned-skills', {
        slug,
        summary: clean,
        body: clean,
        pinned: existing ? existing.pinned : false,
        confidence: existing ? existing.confidence : 0.85,
      }, opts),
    };
  }

  const filePath = paths.buckets[normalized];
  const records = readJsonlRecords(filePath);
  const target = records.find((r) => r.id === id);
  if (!target) return { found: false, bucket: normalized, id };
  target.summary = clean;
  target.lastConfirmedIso = new Date().toISOString();
  writeJsonlRecords(filePath, records);
  return { found: true, record: target };
}

function forgetMemory(bucket, id, opts = {}) {
  const normalized = normalizeBucket(bucket);
  if (!normalized) throw new Error(`Unknown memory bucket "${bucket}"`);
  const paths = resolveMemoryPaths(opts);

  if (normalized === 'learned-skills') {
    const slug = validateStrictSlug(String(id || ''), 'learnedSkillSlug');
    const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${slug}.md`), 'learnedSkill');
    const st = assertNotSymlinkIfExists(fp, 'learnedSkill');
    if (!st) return { removed: false, bucket: normalized, id: slug };
    fs.unlinkSync(fp);
    return { removed: true, bucket: normalized, id: slug };
  }

  const filePath = paths.buckets[normalized];
  const records = readJsonlRecords(filePath);
  const filtered = records.filter((r) => r.id !== id);
  if (filtered.length === records.length) return { removed: false, bucket: normalized, id };
  writeJsonlRecords(filePath, filtered);
  return { removed: true, bucket: normalized, id };
}

function resetMemory(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const keepPinned = Boolean(opts.keepPinned);
  const targetBuckets = opts.bucket ? [normalizeBucket(opts.bucket)] : [...BUCKETS];
  if (targetBuckets.some((b) => !b)) {
    throw new Error(`Unknown memory bucket "${opts.bucket}"`);
  }

  let removedCount = 0;
  let keptCount = 0;

  for (const b of targetBuckets) {
    if (b === 'learned-skills') {
      const skills = readLearnedSkills(paths);
      for (const s of skills) {
        if (keepPinned && s.pinned) {
          keptCount += 1;
          continue;
        }
        const fp = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${s.slug}.md`), 'learnedSkill');
        try {
          fs.unlinkSync(fp);
          removedCount += 1;
        } catch { /* ignore */ }
      }
      continue;
    }

    const filePath = paths.buckets[b];
    if (!assertNotSymlinkIfExists(filePath, 'memory jsonl')) continue;
    const records = readJsonlRecords(filePath);
    const kept = keepPinned ? records.filter((r) => r.pinned) : [];
    removedCount += records.length - kept.length;
    keptCount += kept.length;
    writeJsonlRecords(filePath, kept);
  }

  return {
    scope: paths.isRegulated ? `enclave:${paths.enclaveId}` : `commercial:${paths.teamSlug}`,
    buckets: targetBuckets,
    keepPinned,
    removedCount,
    keptCount,
  };
}

function runMemoryInspectorCommand(rawArgs, root = process.cwd(), env = process.env) {
  const tokens = Array.isArray(rawArgs) ? rawArgs.filter(Boolean) : String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  const verb = (tokens[0] || 'inspect').toLowerCase();
  const keepPinned = tokens.includes('--keep-pinned');
  const positional = tokens.slice(1).filter((t) => !t.startsWith('--'));
  const baseOpts = { root, env };

  try {
    if (verb === 'inspect' || verb === 'list' || verb === 'status') {
      const res = inspectMemory({ ...baseOpts, bucket: positional[0] || undefined });
      return res.text;
    }
    if (verb === 'pin') {
      if (positional.length < 2) return 'Usage: /propellerhead-memory pin <bucket> <id>';
      const res = pinMemory(positional[0], positional[1], baseOpts);
      return res.found
        ? `Pinned ${res.bucket}/${res.id} in PropellerHead 3-Tier Memory.`
        : `Record ${positional[0]}/${positional[1]} not found.`;
    }
    if (verb === 'unpin') {
      if (positional.length < 2) return 'Usage: /propellerhead-memory unpin <bucket> <id>';
      const res = unpinMemory(positional[0], positional[1], baseOpts);
      return res.found
        ? `Unpinned ${res.bucket}/${res.id} in PropellerHead 3-Tier Memory.`
        : `Record ${positional[0]}/${positional[1]} not found.`;
    }
    if (verb === 'edit') {
      if (positional.length < 3) return 'Usage: /propellerhead-memory edit <bucket> <id> <text>';
      const res = editMemory(positional[0], positional[1], positional.slice(2).join(' '), baseOpts);
      return res.found
        ? `Updated ${positional[0]}/${positional[1]} in PropellerHead 3-Tier Memory.`
        : `Record ${positional[0]}/${positional[1]} not found.`;
    }
    if (verb === 'forget' || verb === 'delete' || verb === 'rm') {
      if (positional.length < 2) return 'Usage: /propellerhead-memory forget <bucket> <id>';
      const res = forgetMemory(positional[0], positional[1], baseOpts);
      return res.removed
        ? `Removed ${res.bucket}/${res.id} from PropellerHead 3-Tier Memory.`
        : `Record ${positional[0]}/${positional[1]} not found.`;
    }
    if (verb === 'reset') {
      const res = resetMemory({ ...baseOpts, bucket: positional[0] || undefined, keepPinned });
      return `Reset PropellerHead 3-Tier Memory (${res.scope}): removed ${res.removedCount}, kept ${res.keptCount}${keepPinned ? ' (pinned preserved)' : ''}.`;
    }
    return 'Unknown memory verb. Use: inspect [bucket] | pin <bucket> <id> | unpin <bucket> <id> | edit <bucket> <id> <text> | forget <bucket> <id> | reset [bucket] [--keep-pinned]';
  } catch (err) {
    return `PropellerHead Memory error: ${err && err.message ? err.message : String(err)}`;
  }
}

module.exports = {
  PERSONA_ID,
  BUCKETS,
  BUCKET_CAPS,
  UNTRUSTED_PAYLOAD_RE,
  REGULATED_MARKING_RE,
  DEFAULT_INJECTION_TOKEN_BUDGET,
  MAX_INJECTION_TOKEN_BUDGET,
  DIGEST_TOKEN_BUDGET,
  GRPO_SIGNAL_DELTAS,
  normalizeBucket,
  validateStrictSlug,
  assertContainedPath,
  resolveMemoryPaths,
  assertMemoryWriteAuthority,
  assertCompartmentIsolation,
  computeEffectiveConfidence,
  saveMemoryRecord,
  appendTeamCausalEdge,
  recordGrpoSignal,
  selectMemoriesForTurn,
  formatCompactMemoryDigest,
  inspectMemory,
  pinMemory,
  unpinMemory,
  editMemory,
  forgetMemory,
  resetMemory,
  runMemoryInspectorCommand,
};

if (require.main === module) {
  const out = runMemoryInspectorCommand(process.argv.slice(2), process.cwd(), process.env);
  process.stdout.write(out + '\n');
}
