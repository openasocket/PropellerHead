'use strict';

// Automated 6-field brief, RainMaker cutline, parallel worktree-isolation,
// semantic/temporal coupling, INV-LLM-07 boundedness, and FlashMob plan verifier.

const path = require('path');

const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
} = require('../lib/fs-safe');
const {
  MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  readJsonSafe,
  writeOverflowArtifact,
  compactPayload,
  compactToonPayload,
  parseOutputFormatFlag,
  resolveOutputFormat,
  runSafeCli,
} = require('./compact');
const {
  validateDagSlices,
  sanitizeRelPath,
  sanitizeText,
  stripInvisibleChars,
} = require('../hooks/decomp');
const { detectHarness } = require('../hooks/ensemble');
const {
  DEFAULT_GRAPH_REL,
  DEFAULT_GIT_WINDOW,
  MAX_GIT_WINDOW,
  DEFAULT_TOP,
  MAX_TOP,
  DEFAULT_MAX_GRAPH_BYTES,
  normalizeRelPath,
  resolveCrewGraphBin,
  loadCodeGraph,
  scanStaticNodeDependencies,
  buildGraphModel,
  computeModuleMetrics,
  analyzeSliceBoundaries,
  analyzeGitCoupling,
  auditArchitecture,
} = require('./arch-audit');
const {
  PERSONA_GRAPH_OWNER,
  resolveEffectiveGraphOwnership,
  resolveExistingGraphStore,
} = require('../lib/graph-owner');

const SCHEMA_VERSION = 'propellerhead.slice-verify.v1';
const DEFAULT_SLICES_REL = '.propellerhead.json';
const DEFAULT_RAINMAKER_REL = '.rainmaker.json';

const MAX_SLICE_MINUTES = 20;
const MAX_REVIEW_ROUNDS = 3;
const MAX_FLASHMOB_SLICES = 8;

const VALID_FLASHMOB_HOSTS = Object.freeze([
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'grok',
  'gemini',
  'copilot',
  'pi',
  'opencode',
  'crew',
]);
const VALID_FLASHMOB_HOST_SET = new Set(VALID_FLASHMOB_HOSTS);

const OWNER_TO_FLASHMOB_LANE = Object.freeze({
  rainmaker: 'value',
  propellerhead: 'decompose',
  neckbeard: 'implement',
  hipster: 'experience',
  edgelord: 'audit',
  infrasmith: 'infra',
  redline: 'policy',
  userchamp: 'support',
  storyteller: 'narrative',
  cloutchaser: 'growth',
  measureup: 'metrics',
  dealmaker: 'sales',
});

const VALID_FLASHMOB_LANES = new Set(Object.values(OWNER_TO_FLASHMOB_LANE));
const READ_ONLY_FLASHMOB_LANES = new Set(['value', 'audit', 'policy']);
const ISOLATION_ENV_VARS = Object.freeze(['CREW_PORT_BASE', 'CREW_DB_PATH', 'CREW_TMP_DIR']);

const VAGUE_COMMAND_SET = new Set([
  'tbd',
  'todo',
  'none',
  'n/a',
  'na',
  'manual',
  'manual check',
  'looks good',
  'lgtm',
  'pass',
  'ok',
]);

// Parallel doneWhenCommand static-lint rules
const SERVER_CMD_PATTERNS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|preview|serve)\b/i,
  /\b(?:vite|next\s+dev|nuxt\s+dev|astro\s+dev|webpack-dev-server|webpack\s+serve|parcel|storybook|tauri\s+dev|electron|nodemon|uvicorn|gunicorn|flask\s+run|http-server|live-server)\b/i,
  /\brails\s+s(?:erver)?\b/i,
  /\bmanage\.py\s+runserver\b/i,
  /\bserve\s+/i,
  /(?:localhost|127\.0\.0\.1|0\.0\.0\.0)?:(?:1420|3000|3001|4000|4173|5173|8000|8080|8787|9222)\b/,
  /--port(?:=|\s+)\d+/i,
  /\bPORT=\d+\b/,
];

const E2E_INTEGRATION_PATTERNS = [
  /\b(?:playwright|cypress|puppeteer|webdriver|wdio|selenium|testcafe|supertest|testcontainers)\b/i,
  /\bdocker[- ]compose\s+up\b/i,
  /\be2e\b/i,
  /\bintegration\b/i,
  /\btest:(?:e2e|int|integration)\b/i,
  /(?:test|tests|spec)\/(?:e2e|integration)\b/i,
];

const DB_MIGRATION_PATTERNS = [
  /\bprisma\s+(?:migrate|db\s+(?:push|seed|reset))\b/i,
  /\bdrizzle-kit\b/i,
  /\bknex\s+migrate\b/i,
  /\btypeorm\s+migration\b/i,
  /\bsequelize\s+db:migrate\b/i,
  /\balembic\s+(?:upgrade|downgrade)\b/i,
  /\bflyway\b/i,
  /\bliquibase\b/i,
  /\bsqlx\s+migrate\b/i,
  /\bdiesel\s+migration\b/i,
  /\bgoose\s+(?:up|down)\b/i,
  /\batlas\s+migrate\b/i,
  /\b(?:rails|rake)\s+db:migrate\b/i,
  /\bmanage\.py\s+migrate\b/i,
  /\bdb:(?:migrate|push|reset|seed)\b/i,
  /\bmigrate:(?:up|down)\b/i,
  /\bsqlite3\b/i,
  /\bpsql\b/i,
  /\bmysql\b/i,
  /\bmongosh\b/i,
  /\bredis-cli\b/i,
  /\.(?:sqlite|sqlite3|db)\b/i,
];

const NETWORK_DB_PATTERN = /\b(?:psql|mysql|mongosh|redis-cli|docker[- ]compose\s+up)\b/i;
const HARDCODED_TMP_PATTERN = /(?:^|[\s=:'"])(?:\/tmp\/|\/var\/tmp\/|TMPDIR=\/tmp\b)/;

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function resolveUserPath(inputPath, rootDir) {
  if (typeof inputPath !== 'string' || !inputPath.trim() || /[\r\n\0]/.test(inputPath)) {
    throw new Error(`Invalid file path: ${String(inputPath)}`);
  }
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  if (path.isAbsolute(inputPath)) {
    return path.resolve(inputPath);
  }
  const resolved = path.resolve(resolvedRoot, inputPath);
  const rel = path.relative(resolvedRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing relative path escaping root: ${inputPath}`);
  }
  return resolved;
}

function computeStopDir(targetPath, rootDir) {
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return resolvedRoot;
  }
  return null;
}

function loadSlicesInput(options, resolvedRoot) {
  if (options.slices !== undefined) {
    if (!Array.isArray(options.slices)) {
      throw new Error('Invalid slices option: expected array');
    }
    return {
      configured: options.slices.length > 0,
      slices: options.slices,
      source: 'inline',
      rawIsArray: true,
    };
  }

  const extractSlicesFromObject = (parsedObj) => {
    if (parsedObj.dagSlices !== undefined) {
      if (!Array.isArray(parsedObj.dagSlices)) {
        throw new Error('Invalid slices file: dagSlices must be an array');
      }
      return parsedObj.dagSlices;
    }
    if (parsedObj.slices !== undefined) {
      if (!Array.isArray(parsedObj.slices)) {
        throw new Error('Invalid slices file: slices must be an array');
      }
      return parsedObj.slices;
    }
    return [];
  };

  if (options.slicesPath) {
    const resolved = resolveUserPath(options.slicesPath, resolvedRoot);
    const stopDir = computeStopDir(resolved, resolvedRoot);
    const raw = readRegularFileBounded(resolved, DEFAULT_MAX_READ_BYTES, 'slices file', stopDir);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid slices file: ${err && err.message ? err.message : String(err)}`);
    }
    if (Array.isArray(parsed)) {
      return {
        configured: parsed.length > 0,
        slices: parsed,
        source: normalizeRelPath(resolved, resolvedRoot) || path.basename(resolved),
        rawIsArray: true,
      };
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Invalid slices file: expected JSON object or slice array');
    }
    const slices = extractSlicesFromObject(parsed);
    return {
      configured: slices.length > 0,
      slices,
      source: normalizeRelPath(resolved, resolvedRoot) || path.basename(resolved),
      rawIsArray: false,
    };
  }

  const defaultPath = path.join(resolvedRoot, DEFAULT_SLICES_REL);
  assertNoAncestorSymlinks(defaultPath, 'slices config', resolvedRoot);
  const st = assertNotSymlinkIfExists(defaultPath, 'slices config');
  if (!st) {
    return {
      configured: false,
      slices: [],
      source: null,
      rawIsArray: false,
    };
  }
  const parsed = readJsonSafe(defaultPath, {
    maxBytes: DEFAULT_MAX_READ_BYTES,
    label: 'slices config',
    stopDir: resolvedRoot,
  });
  const slices = extractSlicesFromObject(parsed);
  return {
    configured: slices.length > 0,
    slices,
    source: DEFAULT_SLICES_REL,
    rawIsArray: false,
  };
}

function normalizeCutlineList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s && !out.includes(s)) out.push(s);
    } else if (item && typeof item === 'object') {
      const candidate = item.item ?? item.rule ?? item.text ?? item.name ?? '';
      const s = String(candidate || '').trim();
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

function loadRainmakerConfig(options, resolvedRoot) {
  if (options.cutline !== undefined) {
    if (!Array.isArray(options.cutline)) {
      throw new Error('Invalid cutline option: expected array');
    }
    const cutline = normalizeCutlineList(options.cutline);
    return {
      configured: cutline.length > 0,
      activeOutcome: typeof options.activeOutcome === 'string' ? options.activeOutcome.trim() : '',
      cutline,
      source: 'inline',
    };
  }

  const readCutlineField = (parsed) => {
    if (parsed.cutline !== undefined && parsed.cutline !== null && !Array.isArray(parsed.cutline)) {
      throw new Error('Invalid rainmaker config: cutline must be an array');
    }
    return normalizeCutlineList(parsed.cutline);
  };

  if (options.rainmakerPath) {
    const resolved = resolveUserPath(options.rainmakerPath, resolvedRoot);
    const stopDir = computeStopDir(resolved, resolvedRoot);
    const parsed = readJsonSafe(resolved, {
      maxBytes: DEFAULT_MAX_READ_BYTES,
      label: 'rainmaker config',
      stopDir,
    });
    const cutline = readCutlineField(parsed);
    return {
      configured: true,
      activeOutcome: typeof parsed.activeOutcome === 'string' ? parsed.activeOutcome.trim() : '',
      cutline,
      source: normalizeRelPath(resolved, resolvedRoot) || path.basename(resolved),
    };
  }

  const defaultPath = path.join(resolvedRoot, DEFAULT_RAINMAKER_REL);
  assertNoAncestorSymlinks(defaultPath, 'rainmaker config', resolvedRoot);
  const st = assertNotSymlinkIfExists(defaultPath, 'rainmaker config');
  if (!st) {
    return {
      configured: false,
      activeOutcome: '',
      cutline: [],
      source: null,
    };
  }
  const parsed = readJsonSafe(defaultPath, {
    maxBytes: DEFAULT_MAX_READ_BYTES,
    label: 'rainmaker config',
    stopDir: resolvedRoot,
  });
  const cutline = readCutlineField(parsed);
  return {
    configured: true,
    activeOutcome: typeof parsed.activeOutcome === 'string' ? parsed.activeOutcome.trim() : '',
    cutline,
    source: DEFAULT_RAINMAKER_REL,
  };
}

function getSliceId(slice) {
  if (!slice || typeof slice !== 'object') return '';
  return stripInvisibleChars(String(slice.sliceId || slice.id || '')).trim();
}

function extractRawInScopeFiles(slice) {
  if (!slice || typeof slice !== 'object') return [];
  const raw = [];
  if (Array.isArray(slice.filesInScope)) {
    for (const f of slice.filesInScope) raw.push(String(f ?? ''));
  }
  if (Array.isArray(slice.files)) {
    for (const f of slice.files) raw.push(String(f ?? ''));
  }
  const unique = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
  }
  return unique;
}

function normalizePathListForMatch(rawList, rootDir) {
  const out = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    const norm = normalizeRelPath(s, rootDir) || sanitizeRelPath(s) || s.replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '');
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

function pathsOverlapCaseInsensitive(pathA, pathB) {
  const a = String(pathA || '').replace(/(?<!\/)\/+$/, '').toLowerCase();
  const b = String(pathB || '').replace(/(?<!\/)\/+$/, '').toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function buildAncestorsAndParallelMap(slices, dag) {
  const byId = new Map();
  const ids = [];
  for (const s of slices) {
    const id = getSliceId(s);
    if (!id || byId.has(id)) continue;
    ids.push(id);
    byId.set(
      id,
      Array.isArray(s.dependsOn)
        ? s.dependsOn.map((d) => String(d).trim()).filter(Boolean)
        : []
    );
  }

  const ancestors = new Map();
  for (const startId of ids) {
    if (ancestors.has(startId)) continue;
    const visiting = new Set([startId]);
    const frames = [{ id: startId, deps: byId.get(startId) || [], di: 0, out: new Set() }];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame.di < frame.deps.length) {
        const dep = frame.deps[frame.di];
        frame.di += 1;
        if (!byId.has(dep)) continue;
        frame.out.add(dep);
        if (ancestors.has(dep)) {
          for (const a of ancestors.get(dep)) frame.out.add(a);
        } else if (!visiting.has(dep)) {
          visiting.add(dep);
          frames.push({ id: dep, deps: byId.get(dep) || [], di: 0, out: new Set() });
        }
      } else {
        frames.pop();
        visiting.delete(frame.id);
        ancestors.set(frame.id, frame.out);
        if (frames.length > 0) {
          const parent = frames[frames.length - 1];
          for (const a of frame.out) parent.out.add(a);
        }
      }
    }
  }

  const parallelMap = new Map();
  for (const id of ids) parallelMap.set(id, []);

  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const idA = ids[i];
      const idB = ids[j];
      const aAnc = ancestors.get(idA) || new Set();
      const bAnc = ancestors.get(idB) || new Set();
      const ordered = aAnc.has(idB) || bAnc.has(idA);
      const depthA = dag && dag.depths && Object.prototype.hasOwnProperty.call(dag.depths, idA) ? dag.depths[idA] : undefined;
      const depthB = dag && dag.depths && Object.prototype.hasOwnProperty.call(dag.depths, idB) ? dag.depths[idB] : undefined;
      const sameDepth = depthA !== undefined && depthA === depthB;
      if (!ordered || sameDepth) {
        parallelMap.get(idA).push(idB);
        parallelMap.get(idB).push(idA);
      }
    }
  }

  for (const peers of parallelMap.values()) {
    peers.sort(compareCodeUnits);
  }

  return { ancestors, parallelMap };
}

function detectExtendedPathConflicts(slices, dag, parallelMap, rootDir) {
  const fileCollisions = [...(Array.isArray(dag.fileCollisions) ? dag.fileCollisions : [])];
  const seenCollisions = new Set(
    fileCollisions.map((c) => {
      const pair = [c.sliceA, c.sliceB].sort(compareCodeUnits);
      return `${pair[0]}\0${pair[1]}\0${String(c.file || '').toLowerCase()}`;
    })
  );

  const scopeOverlaps = [...(Array.isArray(dag.scopeOverlaps) ? dag.scopeOverlaps : [])];
  const seenOverlaps = new Set(
    scopeOverlaps.map(
      (o) => `${o.sliceId}\0${String(o.file || '').toLowerCase()}\0${String(o.forbiddenPath || '').toLowerCase()}`
    )
  );

  const byId = new Map();
  for (const s of slices) {
    const id = getSliceId(s);
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      id,
      inScope: normalizePathListForMatch(extractRawInScopeFiles(s), rootDir),
      outScope: normalizePathListForMatch(s.filesOutOfScope, rootDir),
    });
  }

  for (const entry of byId.values()) {
    for (const f of entry.inScope) {
      for (const forbidden of entry.outScope) {
        if (pathsOverlapCaseInsensitive(f, forbidden)) {
          const key = `${entry.id}\0${f.toLowerCase()}\0${forbidden.toLowerCase()}`;
          if (!seenOverlaps.has(key)) {
            seenOverlaps.add(key);
            scopeOverlaps.push({
              sliceId: entry.id,
              file: f,
              forbiddenPath: forbidden,
            });
          }
        }
      }
    }
  }

  const ids = [...byId.keys()].sort(compareCodeUnits);
  for (let i = 0; i < ids.length; i += 1) {
    const a = byId.get(ids[i]);
    const peers = new Set(parallelMap.get(a.id) || []);
    for (let j = i + 1; j < ids.length; j += 1) {
      const b = byId.get(ids[j]);
      if (!peers.has(b.id)) continue;
      for (const fa of a.inScope) {
        for (const fb of b.inScope) {
          if (pathsOverlapCaseInsensitive(fa, fb)) {
            const pair = [a.id, b.id].sort(compareCodeUnits);
            const label = fa.length <= fb.length ? fa : fb;
            const key = `${pair[0]}\0${pair[1]}\0${label.toLowerCase()}`;
            if (!seenCollisions.has(key)) {
              seenCollisions.add(key);
              fileCollisions.push({
                sliceA: a.id,
                sliceB: b.id,
                file: fa === fb ? fa : `${fa} <-> ${fb}`,
                depthA: dag.depths[a.id],
                depthB: dag.depths[b.id],
              });
            }
          }
        }
      }
    }
  }

  fileCollisions.sort(
    (a, b) =>
      compareCodeUnits(a.sliceA, b.sliceA) ||
      compareCodeUnits(a.sliceB, b.sliceB) ||
      compareCodeUnits(a.file, b.file)
  );
  scopeOverlaps.sort(
    (a, b) =>
      compareCodeUnits(a.sliceId, b.sliceId) ||
      compareCodeUnits(a.file, b.file) ||
      compareCodeUnits(a.forbiddenPath, b.forbiddenPath)
  );

  return { fileCollisions, scopeOverlaps };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function evaluateCutlineCompliance(slices, cutline, dagCutlineViolations = []) {
  const violations = [];
  const seen = new Set();

  const pushViolation = (sliceId, cutlineItem) => {
    const key = `${sliceId}\0${cutlineItem}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ sliceId, cutlineItem });
  };

  for (const v of Array.isArray(dagCutlineViolations) ? dagCutlineViolations : []) {
    if (v && v.sliceId && v.cutlineItem) {
      pushViolation(String(v.sliceId), String(v.cutlineItem));
    }
  }

  if (Array.isArray(cutline) && cutline.length > 0) {
    for (const s of slices) {
      const sliceId = getSliceId(s) || '(unnamed)';
      const filesText = extractRawInScopeFiles(s).join(' ');
      const rawTargetText = [
        filesText,
        String(s.goal || ''),
        String(s.summary || ''),
        String(s.contract || ''),
        String(s.module || ''),
        String(s.doneWhenCommand || ''),
      ]
        .join(' ')
        .toLowerCase();
      const normalizedTargetText = rawTargetText.replace(/[-_./]+/g, ' ').replace(/\s+/g, ' ');

      for (const rawRule of cutline) {
        const cleanRule = String(rawRule || '').trim();
        if (!cleanRule) continue;
        const phrase = cleanRule
          .toLowerCase()
          .replace(
            /^(?:no|do\s+not\s+(?:build|add|include|implement|support)|don['’]?t\s+(?:build|add|include|implement|support)|skip|never\s+add|defer|exclude|out\s+of\s+scope:|cut:)\s+/i,
            ''
          )
          .trim();
        if (!phrase) continue;
        const normPhrase = phrase.replace(/[-_./]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (phrase.length > 5) {
          if (rawTargetText.includes(phrase) || (normPhrase && normalizedTargetText.includes(normPhrase))) {
            pushViolation(sliceId, cleanRule);
          }
        } else if (phrase.length >= 2) {
          const wordRe = new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'i');
          if (wordRe.test(rawTargetText) || wordRe.test(normalizedTargetText)) {
            pushViolation(sliceId, cleanRule);
          }
        }
      }
    }
  }

  violations.sort(
    (a, b) =>
      compareCodeUnits(a.sliceId, b.sliceId) ||
      compareCodeUnits(a.cutlineItem, b.cutlineItem)
  );

  return violations;
}

function parseBudgetMinutes(budget) {
  if (budget === null || budget === undefined) return null;
  if (typeof budget === 'number') {
    return Number.isFinite(budget) && budget > 0 ? budget : null;
  }

  let text = '';
  if (typeof budget === 'string') {
    text = stripInvisibleChars(budget).trim();
  } else if (isPlainObject(budget)) {
    let totalObjMinutes = 0;
    let foundObjDuration = false;
    const addField = (rawVal, mult) => {
      if (rawVal === undefined || rawVal === null) return;
      const num = Number(rawVal);
      if (Number.isFinite(num) && num > 0) {
        totalObjMinutes += num * mult;
        foundObjDuration = true;
      }
    };
    addField(budget.days, 1440);
    addField(budget.hours, 60);
    addField(budget.minutes ?? budget.timeoutMinutes ?? budget.wallMinutes, 1);
    addField(budget.seconds ?? budget.timeoutSecs ?? budget.stuckTimeoutSecs, 1 / 60);
    if (foundObjDuration) return totalObjMinutes;
    text = stripInvisibleChars(String(budget.wall ?? budget.time ?? budget.duration ?? '')).trim();
  }
  if (!text) return null;

  let totalMinutes = 0;
  let matchedAny = false;
  const re = /(?<!\d)(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const val = Number(match[1]);
    if (!Number.isFinite(val)) continue;
    const unit = match[2].toLowerCase();
    let minutes;
    if (unit.startsWith('d')) minutes = val * 1440;
    else if (unit.startsWith('h')) minutes = val * 60;
    else if (unit.startsWith('s')) minutes = val / 60;
    else minutes = val;
    totalMinutes += minutes;
    matchedAny = true;
  }
  return matchedAny ? totalMinutes : null;
}

function hasNonEmptyBudget(budget) {
  if (typeof budget === 'string') return stripInvisibleChars(budget).trim().length > 0;
  if (typeof budget === 'number') return Number.isFinite(budget) && budget > 0;
  if (isPlainObject(budget)) {
    for (const val of Object.values(budget)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) return true;
      if (typeof val === 'string' && stripInvisibleChars(val).trim().length > 0) return true;
    }
  }
  return false;
}

function validateSliceBriefs(slices) {
  const briefViolations = [];
  const boundedViolations = [];
  const briefWarnings = [];

  for (let idx = 0; idx < slices.length; idx += 1) {
    const s = slices[idx];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      briefViolations.push({
        sliceId: `index:${idx}`,
        code: 'invalid-slice-object',
        field: 'slice',
        detail: 'Slice entry must be a JSON object',
      });
      continue;
    }

    const sliceId = getSliceId(s) || `index:${idx}`;
    if (!getSliceId(s)) {
      briefViolations.push({
        sliceId,
        code: 'missing-sliceId',
        field: 'sliceId',
        detail: 'Slice is missing a non-empty sliceId (or id)',
      });
    }

    if (s.dependsOn !== undefined && s.dependsOn !== null) {
      if (
        !Array.isArray(s.dependsOn) ||
        s.dependsOn.some((d) => typeof d !== 'string' || !stripInvisibleChars(d).trim())
      ) {
        briefViolations.push({
          sliceId,
          code: 'invalid-dependsOn',
          field: 'dependsOn',
          detail: 'dependsOn must be an array of non-empty sliceId strings',
        });
      }
    }

    // 1. goal
    if (typeof s.goal !== 'string' || !stripInvisibleChars(s.goal).trim()) {
      briefViolations.push({
        sliceId,
        code: 'missing-goal',
        field: 'goal',
        detail: '6-field brief requires a non-empty goal',
      });
    }

    // 2. filesInScope (explicit array required by 6-field brief)
    if (!Array.isArray(s.filesInScope) || s.filesInScope.length === 0) {
      briefViolations.push({
        sliceId,
        code: 'missing-filesInScope',
        field: 'filesInScope',
        detail: '6-field brief requires a non-empty filesInScope array of repo-relative paths',
      });
    } else {
      for (const rawPath of s.filesInScope) {
        if (typeof rawPath !== 'string' || !sanitizeRelPath(rawPath)) {
          briefViolations.push({
            sliceId,
            code: 'invalid-filesInScope-path',
            field: 'filesInScope',
            detail: `Invalid or unsafe repo-relative path in filesInScope: ${String(rawPath ?? '')}`,
          });
        }
      }
    }

    if (s.files !== undefined && s.files !== null) {
      if (!Array.isArray(s.files)) {
        briefViolations.push({
          sliceId,
          code: 'invalid-files',
          field: 'files',
          detail: 'Legacy files field must be an array of repo-relative paths when provided',
        });
      } else {
        for (const rawPath of s.files) {
          if (typeof rawPath !== 'string' || !sanitizeRelPath(rawPath)) {
            briefViolations.push({
              sliceId,
              code: 'invalid-files-path',
              field: 'files',
              detail: `Invalid or unsafe repo-relative path in files: ${String(rawPath ?? '')}`,
            });
          }
        }
      }
    }

    // 3. filesOutOfScope (explicit non-empty array required by 6-field brief)
    if (!Array.isArray(s.filesOutOfScope) || s.filesOutOfScope.length === 0) {
      briefViolations.push({
        sliceId,
        code: 'missing-filesOutOfScope',
        field: 'filesOutOfScope',
        detail: '6-field brief requires an explicit non-empty filesOutOfScope array',
      });
    } else {
      for (const rawPath of s.filesOutOfScope) {
        if (typeof rawPath !== 'string' || !sanitizeRelPath(rawPath)) {
          briefViolations.push({
            sliceId,
            code: 'invalid-filesOutOfScope-path',
            field: 'filesOutOfScope',
            detail: `Invalid or unsafe repo-relative path in filesOutOfScope: ${String(rawPath ?? '')}`,
          });
        }
      }
    }

    // 4. doneWhenCommand
    const cmd = typeof s.doneWhenCommand === 'string' ? stripInvisibleChars(s.doneWhenCommand).trim() : '';
    if (!cmd) {
      briefViolations.push({
        sliceId,
        code: 'missing-doneWhenCommand',
        field: 'doneWhenCommand',
        detail: '6-field brief requires an executable doneWhenCommand that exits 0',
      });
    } else if (/[\r\n\0]/.test(cmd) || VAGUE_COMMAND_SET.has(cmd.toLowerCase())) {
      briefViolations.push({
        sliceId,
        code: 'invalid-doneWhenCommand',
        field: 'doneWhenCommand',
        detail: `doneWhenCommand must be a single-line executable verification command (got "${sanitizeText(cmd, 60)}")`,
      });
    }

    // 5. budget
    if (!hasNonEmptyBudget(s.budget)) {
      briefViolations.push({
        sliceId,
        code: 'missing-budget',
        field: 'budget',
        detail: '6-field brief requires an explicit budget cap (e.g., "$1.50 / 20m")',
      });
    } else {
      const budgetMinutes = parseBudgetMinutes(s.budget);
      if (budgetMinutes !== null && budgetMinutes > MAX_SLICE_MINUTES) {
        boundedViolations.push({
          sliceId,
          code: 'inv-llm-07-time-budget',
          minutes: Math.round(budgetMinutes * 100) / 100,
          limitMinutes: MAX_SLICE_MINUTES,
          detail: `Slice budget duration (${budgetMinutes}m) exceeds ${MAX_SLICE_MINUTES}m INV-LLM-07 cap; re-slice smaller`,
        });
      }
    }

    // 6. reviewer
    const reviewer = typeof s.reviewer === 'string' ? stripInvisibleChars(s.reviewer).trim() : '';
    if (!reviewer) {
      briefViolations.push({
        sliceId,
        code: 'missing-reviewer',
        field: 'reviewer',
        detail: '6-field brief requires an explicit target reviewer',
      });
    } else {
      const owner = typeof s.owner === 'string' ? s.owner.trim().toLowerCase() : '';
      if (owner && reviewer.toLowerCase() === owner) {
        briefWarnings.push({
          kind: 'self-reviewer',
          sliceId,
          detail: `Slice ${sliceId} sets reviewer equal to owner "${owner}"; prefer an independent cross-model-family verifier`,
        });
      }
      const bFam = typeof s.builderModelFamily === 'string' ? s.builderModelFamily.trim().toLowerCase() : '';
      const rFam = typeof s.reviewerModelFamily === 'string' ? s.reviewerModelFamily.trim().toLowerCase() : '';
      if (bFam && rFam && bFam === rFam) {
        briefWarnings.push({
          kind: 'same-model-family-reviewer',
          sliceId,
          detail: `Slice ${sliceId} builder and reviewer share model family "${bFam}"; prefer cross-model-family reviewer when >= 2 families available`,
        });
      }
    }

    // Additional INV-LLM-07 stuck / review-round circuit-breaker checks
    const stuckMin = Number(s.stuckMinutes);
    const stuckSec = Number(s.stuckSeconds ?? s.stuckTimeoutSecs);
    if (
      (Number.isFinite(stuckMin) && stuckMin > MAX_SLICE_MINUTES) ||
      (Number.isFinite(stuckSec) && stuckSec > MAX_SLICE_MINUTES * 60)
    ) {
      boundedViolations.push({
        sliceId,
        code: 'inv-llm-07-stuck-timeout',
        limitMinutes: MAX_SLICE_MINUTES,
        detail: `Slice ${sliceId} exceeds ${MAX_SLICE_MINUTES}m stuck cap (INV-LLM-07); stop and re-slice`,
      });
    }

    const failedRounds = Number(s.failedReviewRounds ?? s.reviewRounds);
    const maxRounds = Number(s.maxReviewRounds);
    if (
      (Number.isFinite(failedRounds) && failedRounds >= MAX_REVIEW_ROUNDS) ||
      (Number.isFinite(maxRounds) && maxRounds > MAX_REVIEW_ROUNDS)
    ) {
      boundedViolations.push({
        sliceId,
        code: 'inv-llm-07-review-rounds',
        limitRounds: MAX_REVIEW_ROUNDS,
        detail: `Slice ${sliceId} reached >= ${MAX_REVIEW_ROUNDS} review rounds (INV-LLM-07); stop and re-slice`,
      });
    }
  }

  return { briefViolations, boundedViolations, briefWarnings };
}

function hasNodeServerCommand(cmd) {
  for (const seg of String(cmd || '').split(/[;\n]/)) {
    const m = /\bnode\s+/i.exec(seg);
    if (m && /\bserver(?:\.[cm]?[jt]s)?\b/i.test(seg.slice(m.index + m[0].length))) {
      return true;
    }
  }
  return false;
}

function classifyIsolationRequirements(doneWhenCommand) {
  const cmd = String(doneWhenCommand || '');
  const categories = [];
  const requiredVars = new Set();

  if (SERVER_CMD_PATTERNS.some((re) => re.test(cmd)) || hasNodeServerCommand(cmd)) {
    categories.push('dev-server');
    requiredVars.add('CREW_PORT_BASE');
  }
  if (E2E_INTEGRATION_PATTERNS.some((re) => re.test(cmd))) {
    categories.push('integration-e2e');
    requiredVars.add('CREW_PORT_BASE');
    requiredVars.add('CREW_DB_PATH');
    requiredVars.add('CREW_TMP_DIR');
  }
  if (DB_MIGRATION_PATTERNS.some((re) => re.test(cmd))) {
    categories.push('db-migration');
    requiredVars.add('CREW_DB_PATH');
    if (NETWORK_DB_PATTERN.test(cmd)) {
      requiredVars.add('CREW_PORT_BASE');
    }
  }
  if (HARDCODED_TMP_PATTERN.test(cmd)) {
    categories.push('hardcoded-tmp');
    requiredVars.add('CREW_TMP_DIR');
  }

  return {
    categories,
    requiredVars: [...requiredVars].sort(compareCodeUnits),
  };
}

function extractLiteralIsolationAssignments(doneWhenCommand) {
  const cmd = String(doneWhenCommand || '');
  const assignments = new Map();
  for (const varName of ISOLATION_ENV_VARS) {
    const re = new RegExp(`\\b${varName}=([^\\s;&|]+)`, 'g');
    let match;
    while ((match = re.exec(cmd)) !== null) {
      const rawVal = match[1].replace(/^['"]|['"]$/g, '');
      // Dynamic variable expansions like $SLOT or ${WORKTREE_ID} are slot-parameterized
      if (rawVal && !rawVal.includes('$')) {
        assignments.set(varName, rawVal);
      }
    }
  }
  return assignments;
}

function stripTrailingShellComment(cmd) {
  for (let i = 0; i < cmd.length; i += 1) {
    if (cmd[i] === '#' && (i === 0 || /\s/.test(cmd[i - 1]))) {
      return cmd.slice(0, i);
    }
  }
  return cmd;
}

function lintParallelWorktreeIsolation(slices, dag, parallelMap) {
  const violations = [];
  const sliceEntries = [];

  for (const s of slices) {
    const sliceId = getSliceId(s);
    if (!sliceId) continue;
    const peers = parallelMap.get(sliceId) || [];
    if (peers.length === 0) continue;

    const cmd = typeof s.doneWhenCommand === 'string' ? s.doneWhenCommand.trim() : '';
    const cmdNoComments = stripTrailingShellComment(cmd);
    const { categories, requiredVars } = classifyIsolationRequirements(cmd);
    const missingVars = requiredVars.filter((v) => {
      const assignNonEmptyRe = new RegExp(`\\b${v}=[^\\s;&|]`);
      const refRe = new RegExp(`\\$\\{?${v}\\b`);
      return !assignNonEmptyRe.test(cmdNoComments) && !refRe.test(cmdNoComments);
    });

    if (missingVars.length > 0) {
      violations.push({
        sliceId,
        code: 'missing-worktree-isolation',
        depth: Object.prototype.hasOwnProperty.call(dag.depths, sliceId) ? dag.depths[sliceId] : 0,
        categories,
        missingVars,
        parallelPeers: peers,
        detail: `Parallel slice ${sliceId} (${categories.join(', ')}) doneWhenCommand omits ${missingVars.join(', ')}`,
      });
    }

    sliceEntries.push({
      sliceId,
      peers: new Set(peers),
      assignments: extractLiteralIsolationAssignments(cmd),
    });
  }

  // Flag parallel slices sharing identical literal isolation values or overlapping port blocks
  const seenDup = new Set();
  for (let i = 0; i < sliceEntries.length; i += 1) {
    for (let j = i + 1; j < sliceEntries.length; j += 1) {
      const a = sliceEntries[i];
      const b = sliceEntries[j];
      if (!a.peers.has(b.sliceId)) continue;
      for (const varName of ISOLATION_ENV_VARS) {
        const valA = a.assignments.get(varName);
        const valB = b.assignments.get(varName);
        if (!valA || !valB) continue;
        let collides = false;
        if (varName === 'CREW_PORT_BASE') {
          const portA = Number(valA);
          const portB = Number(valB);
          collides = valA === valB || (Number.isFinite(portA) && Number.isFinite(portB) && Math.abs(portA - portB) < 20);
        } else {
          const normA = path.posix.normalize(valA.replace(/\\/g, '/')).toLowerCase();
          const normB = path.posix.normalize(valB.replace(/\\/g, '/')).toLowerCase();
          collides = normA === normB;
        }
        if (collides) {
          const pair = [a.sliceId, b.sliceId].sort(compareCodeUnits);
          const key = `${pair[0]}\0${pair[1]}\0${varName}\0${valA}\0${valB}`;
          if (seenDup.has(key)) continue;
          seenDup.add(key);
          violations.push({
            sliceId: pair[0],
            peerSliceId: pair[1],
            code: 'duplicate-isolation-value',
            depth: Object.prototype.hasOwnProperty.call(dag.depths, pair[0]) ? dag.depths[pair[0]] : 0,
            categories: ['shared-isolation-literal'],
            missingVars: [varName],
            parallelPeers: [pair[1]],
            detail: `Parallel slices ${pair[0]} and ${pair[1]} reuse colliding literal ${varName} (${valA} vs ${valB})`,
          });
        }
      }
    }
  }

  violations.sort(
    (a, b) =>
      compareCodeUnits(a.sliceId, b.sliceId) ||
      compareCodeUnits(a.code, b.code)
  );

  return violations;
}

function runCouplingChecks(resolvedRoot, loadedSlices, options) {
  const enableGit = options.gitCoupling !== false;

  // Reuse auditArchitecture directly when CLI analyzers are enabled and slices come from a plain-object file on disk
  if (
    options.disableCliAnalyzers === false &&
    loadedSlices.source &&
    loadedSlices.source !== 'inline' &&
    !loadedSlices.rawIsArray
  ) {
    const audit = auditArchitecture({
      rootDir: resolvedRoot,
      slicesPath: options.slicesPath || null,
      graphPath: options.graphPath || null,
      gitCoupling: enableGit,
      window: options.window,
      top: options.top,
      enclave: Boolean(options.enclave),
      env: options.env,
      disableCliAnalyzers: false,
    });
    const couplings = audit.rawReport.sliceBoundaries.crossSliceCouplings || [];
    const semanticWarnings = couplings.filter(
      (c) => c.kind === 'parallel-import-coupling' || c.kind === 'reversed-dependency-order'
    );
    const temporalWarnings = couplings.filter((c) => c.kind === 'parallel-cochange-split');
    return {
      sources: audit.rawReport.sources,
      gitCoupling: {
        enabled: audit.rawReport.gitCoupling.enabled,
        available: audit.rawReport.gitCoupling.available,
        skipped: audit.rawReport.gitCoupling.skipped,
        reason: audit.rawReport.gitCoupling.reason || null,
        commitsAnalyzed: audit.rawReport.gitCoupling.commitsAnalyzed,
      },
      semanticWarnings,
      temporalWarnings,
      crossSliceCouplings: couplings,
    };
  }

  const mergedNodes = new Set();
  const mergedEdges = new Map();
  const sources = [];
  let graphLoadedFromCodeGraph = false;
  let codeGraphCrossFileEdges = 0;

  if (options.graphPath) {
    const resolvedGraph = resolveUserPath(options.graphPath, resolvedRoot);
    const g = loadCodeGraph(resolvedGraph, resolvedRoot, {
      maxGraphBytes: options.maxGraphBytes ?? DEFAULT_MAX_GRAPH_BYTES,
    });
    graphLoadedFromCodeGraph = true;
    codeGraphCrossFileEdges = g.crossFileEdgeCount;
    sources.push(g.source);
    for (const n of g.fileNodes) mergedNodes.add(n);
    for (const [k, w] of g.edgeWeights.entries()) mergedEdges.set(k, (mergedEdges.get(k) || 0) + w);
  } else {
    const env = options.env || process.env;
    const ownership = resolveEffectiveGraphOwnership(resolvedRoot, {
      env,
      crewConfigDir: options.crewConfigDir,
    });
    let existingStore = resolveExistingGraphStore(resolvedRoot);

    const shouldAttemptGraphBuild =
      (options.buildGraph === true || !existingStore.found) &&
      options.noBuildGraph !== true &&
      options.disableCliAnalyzers !== true &&
      !ownership.ownedByFlashmob;

    if (shouldAttemptGraphBuild) {
      const crewBin = resolveCrewGraphBin(env);
      if (crewBin) {
        const buildTimeoutMs =
          Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
            ? Math.min(60000, Math.max(100, Math.floor(Number(options.timeoutMs))))
            : 30000;
        runSafeCli(
          crewBin,
          ['build', '--root', resolvedRoot, '--owner', PERSONA_GRAPH_OWNER, '--respect-owner', '--json'],
          {
            cwd: resolvedRoot,
            env,
            enclave: Boolean(options.enclave),
            timeoutMs: buildTimeoutMs,
          }
        );
        existingStore = resolveExistingGraphStore(resolvedRoot);
      }
    }

    if (existingStore.found) {
      const g = loadCodeGraph(existingStore.path, resolvedRoot, {
        maxGraphBytes: options.maxGraphBytes ?? DEFAULT_MAX_GRAPH_BYTES,
        source: existingStore.source,
      });
      graphLoadedFromCodeGraph = true;
      codeGraphCrossFileEdges = g.crossFileEdgeCount;
      sources.push(g.source);
      for (const n of g.fileNodes) mergedNodes.add(n);
      for (const [k, w] of g.edgeWeights.entries()) mergedEdges.set(k, (mergedEdges.get(k) || 0) + w);
    }
  }

  if (options.forceStaticFallback === true || (!options.graphPath && (!graphLoadedFromCodeGraph || codeGraphCrossFileEdges === 0))) {
    const stGraph = scanStaticNodeDependencies(resolvedRoot, options);
    sources.push('static-node');
    for (const n of stGraph.fileNodes) mergedNodes.add(n);
    for (const [k, w] of stGraph.edgeWeights.entries()) mergedEdges.set(k, (mergedEdges.get(k) || 0) + w);
  }

  const graphModel = buildGraphModel(mergedNodes, mergedEdges);
  const metrics = computeModuleMetrics(graphModel);
  const edgeSet = new Set(graphModel.edges.map((e) => `${e.from}\0${e.to}`));
  const gitReport = enableGit
    ? analyzeGitCoupling(resolvedRoot, metrics.fanInByFile, edgeSet, options)
    : {
        enabled: false,
        available: false,
        skipped: true,
        reason: 'disabled',
        commitsAnalyzed: 0,
        coChangePairs: [],
      };

  const sliceBoundaries = analyzeSliceBoundaries(
    loadedSlices.slices,
    graphModel.edges,
    gitReport.coChangePairs,
    { rootDir: resolvedRoot }
  );
  const couplings = sliceBoundaries.crossSliceCouplings || [];
  const semanticWarnings = couplings.filter(
    (c) => c.kind === 'parallel-import-coupling' || c.kind === 'reversed-dependency-order'
  );
  const temporalWarnings = couplings.filter((c) => c.kind === 'parallel-cochange-split');

  return {
    sources,
    gitCoupling: {
      enabled: gitReport.enabled,
      available: gitReport.available,
      skipped: gitReport.skipped,
      reason: gitReport.reason || null,
      commitsAnalyzed: gitReport.commitsAnalyzed,
    },
    semanticWarnings,
    temporalWarnings,
    crossSliceCouplings: couplings,
  };
}

function toSafeSlug(raw, fallback) {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/(?<!-)-+$/, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64)
    .replace(/(?<!-)-+$/, '');
  if (/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug)) {
    return slug;
  }
  return fallback;
}

function resolveFlashmobHost(options) {
  if (options.host !== undefined && options.host !== null && String(options.host).trim() !== '') {
    const normalized = String(options.host).trim().toLowerCase();
    if (!VALID_FLASHMOB_HOST_SET.has(normalized)) {
      throw new Error(`Invalid FlashMob host "${options.host}" (expected one of ${VALID_FLASHMOB_HOSTS.join(', ')})`);
    }
    return normalized;
  }
  const detected = detectHarness(options.env || process.env);
  if (detected && VALID_FLASHMOB_HOST_SET.has(detected)) {
    return detected;
  }
  return 'crew';
}

function resolveFlashmobLane(slice) {
  if (slice.lane !== undefined && slice.lane !== null && String(slice.lane).trim() !== '') {
    const explicitLane = String(slice.lane).trim().toLowerCase();
    if (!VALID_FLASHMOB_LANES.has(explicitLane)) {
      throw new Error(`Invalid FlashMob lane "${slice.lane}"`);
    }
    return explicitLane;
  }
  const owner = typeof slice.owner === 'string' ? slice.owner.trim().toLowerCase() : '';
  if (owner === 'headhoncho' || owner === 'coordinator') {
    throw new Error(`Owner "${owner}" is coordinator-only and cannot be assigned as a FlashMob worker slice`);
  }
  if (owner && Object.prototype.hasOwnProperty.call(OWNER_TO_FLASHMOB_LANE, owner)) {
    return OWNER_TO_FLASHMOB_LANE[owner];
  }
  return 'implement';
}

function buildFlashmobPlan(slices, dag, options = {}) {
  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  const host = resolveFlashmobHost(options);
  const waveDepth = options.wave !== undefined ? options.wave : 0;
  if (!Number.isInteger(waveDepth) || waveDepth < 0) {
    throw new Error(`Invalid FlashMob wave depth (expected integer >= 0): ${options.wave}`);
  }

  const firstParent = slices.find((s) => s && typeof s.parentTaskId === 'string' && s.parentTaskId.trim());
  const baseName =
    options.name ||
    (firstParent ? `${firstParent.parentTaskId}-slices` : `${path.basename(resolvedRoot)}-slices`);
  const name = toSafeSlug(baseName, 'propellerhead-slices');

  const getDepth = (id) =>
    dag && dag.depths && Object.prototype.hasOwnProperty.call(dag.depths, id) ? dag.depths[id] : 0;

  const ordered = [...slices].sort((a, b) => {
    const idA = getSliceId(a);
    const idB = getSliceId(b);
    return (getDepth(idA) - getDepth(idB)) || compareCodeUnits(idA, idB);
  });

  const waveCandidates = ordered.filter((s) => getDepth(getSliceId(s)) === waveDepth);
  const deferredWaveCount = ordered.length - waveCandidates.length;
  const truncatedWave = waveCandidates.length > MAX_FLASHMOB_SLICES;
  const waveSlices = waveCandidates.slice(0, MAX_FLASHMOB_SLICES);
  const usedIds = new Set();

  const mapped = waveSlices.map((s, idx) => {
    const rawId = getSliceId(s) || `slice-${idx + 1}`;
    const baseSlug = toSafeSlug(rawId, `slice-${idx + 1}`);
    let id = baseSlug;
    let attempt = 2;
    while (usedIds.has(id)) {
      const suffix = `-${attempt}`;
      const head = baseSlug.slice(0, Math.max(1, 64 - suffix.length)).replace(/(?<!-)-+$/, '') || 's';
      id = `${head}${suffix}`;
      attempt += 1;
    }
    usedIds.add(id);

    const lane = resolveFlashmobLane(s);
    const rawFiles = extractRawInScopeFiles(s);
    const owns = [];
    for (const f of rawFiles) {
      const clean = sanitizeRelPath(f);
      if (clean && !owns.includes(clean)) owns.push(clean);
    }
    const writes = READ_ONLY_FLASHMOB_LANES.has(lane) ? false : (s.writes !== false);
    const summary = sanitizeText(String(s.goal || s.contract || id), 160);
    const doneWhen = sanitizeText(String(s.doneWhenCommand || ''), 200);

    return {
      id,
      lane,
      summary,
      owns,
      writes,
      doneWhen,
    };
  });

  // Assert case-insensitive + directory-prefix disjointness across concurrent writers in this wave
  const writers = mapped.filter((s) => s.writes);
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      for (const pathA of writers[i].owns) {
        for (const pathB of writers[j].owns) {
          if (pathsOverlapCaseInsensitive(pathA, pathB)) {
            throw new Error(
              `FlashMob wave ${waveDepth} writer conflict between ${writers[i].id} (${pathA}) and ${writers[j].id} (${pathB})`
            );
          }
        }
      }
    }
  }

  return {
    plan: {
      name,
      host,
      slices: mapped,
    },
    wave: waveDepth,
    deferredWaveCount,
    truncatedWave,
    totalWaveSlices: waveCandidates.length,
    totalInputSlices: ordered.length,
  };
}

function verifySlices(options = {}) {
  const outputFormat = resolveOutputFormat({
    format: options.format,
    toon: Boolean(options.toon),
    explicitJson: Boolean(options.explicitJson),
  });
  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Invalid root directory: ${resolvedRoot}`);
  }

  const rawTop = options.top !== undefined ? Number(options.top) : DEFAULT_TOP;
  if (!Number.isInteger(rawTop) || rawTop < 1 || rawTop > MAX_TOP) {
    throw new Error(`Invalid --top value (expected integer 1..${MAX_TOP}): ${options.top}`);
  }
  const top = rawTop;

  const loadedSlices = loadSlicesInput(options, resolvedRoot);
  const rainmaker = loadRainmakerConfig(options, resolvedRoot);

  const slices = loadedSlices.slices;
  const dag = validateDagSlices(slices, { cutline: rainmaker.cutline });
  const { parallelMap } = buildAncestorsAndParallelMap(slices, dag);
  const extendedPaths = detectExtendedPathConflicts(slices, dag, parallelMap, resolvedRoot);
  const cutlineViolations = evaluateCutlineCompliance(slices, rainmaker.cutline, dag.cutlineViolations);
  const briefs = validateSliceBriefs(slices);
  const isolationViolations = lintParallelWorktreeIsolation(slices, dag, parallelMap);
  const coupling = runCouplingChecks(resolvedRoot, loadedSlices, options);

  const atomicPassed =
    loadedSlices.configured &&
    !dag.hasCycle &&
    (dag.duplicateIds ? dag.duplicateIds.length === 0 : true) &&
    dag.missingDeps.length === 0 &&
    extendedPaths.fileCollisions.length === 0 &&
    extendedPaths.scopeOverlaps.length === 0 &&
    briefs.briefViolations.length === 0;

  const cutlinePassed = cutlineViolations.length === 0;
  const isolationPassed = isolationViolations.length === 0;
  const boundedPassed = briefs.boundedViolations.length === 0;

  const passed =
    loadedSlices.configured &&
    atomicPassed &&
    cutlinePassed &&
    isolationPassed &&
    boundedPassed;

  const warnings = [...briefs.briefWarnings];
  for (const sw of coupling.semanticWarnings) {
    warnings.push({
      kind: sw.kind,
      sliceA: sw.sliceA,
      sliceB: sw.sliceB,
      from: sw.from,
      to: sw.to,
      detail: sw.detail,
    });
  }
  for (const tw of coupling.temporalWarnings) {
    warnings.push({
      kind: tw.kind,
      sliceA: tw.sliceA,
      sliceB: tw.sliceB,
      from: tw.from,
      to: tw.to,
      jaccard: tw.jaccard,
      coChanges: tw.coChanges,
      detail: tw.detail,
    });
  }

  let flashmobPlan = null;
  let flashmobBlockedReason = null;
  if (options.emitFlashmob === true) {
    // Validate --host and --wave eagerly even if gates fail
    resolveFlashmobHost(options);
    const waveDepth = options.wave !== undefined ? options.wave : 0;
    if (!Number.isInteger(waveDepth) || waveDepth < 0) {
      throw new Error(`Invalid FlashMob wave depth (expected integer >= 0): ${options.wave}`);
    }
    if (passed) {
      const exported = buildFlashmobPlan(slices, dag, {
        ...options,
        rootDir: resolvedRoot,
      });
      flashmobPlan = exported.plan;
      if (exported.deferredWaveCount > 0) {
        warnings.push({
          kind: 'flashmob-deferred-waves',
          wave: exported.wave,
          deferredSlices: exported.deferredWaveCount,
          detail: `FlashMob wave ${exported.wave} emitted ${exported.plan.slices.length} slices; ${exported.deferredWaveCount} slices in other DAG depth layers deferred to subsequent waves`,
        });
      }
      if (exported.truncatedWave) {
        warnings.push({
          kind: 'flashmob-wave-cap',
          wave: exported.wave,
          detail: `FlashMob wave ${exported.wave} capped at ${MAX_FLASHMOB_SLICES} of ${exported.totalWaveSlices} wave slices; schedule overflow in subsequent waves`,
        });
      }
    } else {
      flashmobBlockedReason = loadedSlices.configured
        ? 'Refusing FlashMob plan export until atomic, cutline, isolation, and INV-LLM-07 gates pass'
        : 'No slices configured for FlashMob plan export';
    }
  }

  const summary = {
    configured: loadedSlices.configured,
    passed,
    sliceCount: slices.length,
    depthLayers: dag.layers.length,
    dagValid: !dag.hasCycle && (!dag.duplicateIds || dag.duplicateIds.length === 0) && dag.missingDeps.length === 0,
    fileCollisions: extendedPaths.fileCollisions.length,
    scopeOverlaps: extendedPaths.scopeOverlaps.length,
    briefViolations: briefs.briefViolations.length,
    cutlineViolations: cutlineViolations.length,
    isolationViolations: isolationViolations.length,
    boundedViolations: briefs.boundedViolations.length,
    semanticWarnings: coupling.semanticWarnings.length,
    temporalWarnings: coupling.temporalWarnings.length,
    warningCount: warnings.length,
  };

  const rawReport = {
    ok: true,
    schema: SCHEMA_VERSION,
    enclave: Boolean(options.enclave),
    slicesSource: loadedSlices.source,
    rainmaker: {
      configured: rainmaker.configured,
      source: rainmaker.source,
      activeOutcome: rainmaker.activeOutcome,
      cutline: rainmaker.cutline,
    },
    summary,
    topology: {
      depths: dag.depths,
      layers: dag.layers,
      hasCycle: dag.hasCycle,
      cycles: dag.cycles,
      duplicateIds: dag.duplicateIds || [],
      missingDeps: dag.missingDeps,
    },
    gates: {
      atomic: {
        passed: atomicPassed,
        fileCollisions: extendedPaths.fileCollisions,
        scopeOverlaps: extendedPaths.scopeOverlaps,
        briefViolations: briefs.briefViolations,
      },
      cutline: {
        passed: cutlinePassed,
        violations: cutlineViolations,
      },
      isolation: {
        passed: isolationPassed,
        violations: isolationViolations,
      },
      bounded: {
        passed: boundedPassed,
        maxMinutes: MAX_SLICE_MINUTES,
        maxReviewRounds: MAX_REVIEW_ROUNDS,
        violations: briefs.boundedViolations,
      },
      coupling: {
        sources: coupling.sources,
        gitCoupling: coupling.gitCoupling,
        semanticWarnings: coupling.semanticWarnings,
        temporalWarnings: coupling.temporalWarnings,
      },
    },
    warnings,
    ...(options.emitFlashmob === true ? { flashmobPlan, flashmobBlockedReason } : {}),
  };

  let overflowResult = null;
  if (options.outPath) {
    overflowResult = writeOverflowArtifact(options.outPath, rawReport, resolvedRoot, {
      prefix: 'slice-verify',
    });
  }

  const allDepthKeys = Object.keys(dag.depths).sort(compareCodeUnits);
  const compactDepths = {};
  const depthsTruncated = allDepthKeys.length > top;
  for (const k of depthsTruncated ? allDepthKeys.slice(0, top) : allDepthKeys) {
    Object.defineProperty(compactDepths, k, {
      value: dag.depths[k],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const buildCompactCandidate = (planObj, blockedReason) => ({
    ok: true,
    schema: SCHEMA_VERSION,
    enclave: Boolean(options.enclave),
    slicesSource: loadedSlices.source,
    summary,
    topology: {
      depths: compactDepths,
      ...(depthsTruncated ? { depthsTruncated: true, depthCount: allDepthKeys.length } : {}),
      layers: dag.layers.slice(0, top),
      hasCycle: dag.hasCycle,
      cycles: dag.cycles.slice(0, top),
      duplicateIds: (dag.duplicateIds || []).slice(0, top),
      missingDeps: dag.missingDeps.slice(0, top),
    },
    gates: {
      atomic: {
        passed: atomicPassed,
        fileCollisions: extendedPaths.fileCollisions.slice(0, top),
        scopeOverlaps: extendedPaths.scopeOverlaps.slice(0, top),
        briefViolations: briefs.briefViolations.slice(0, top),
      },
      cutline: {
        passed: cutlinePassed,
        activeOutcome: rainmaker.activeOutcome,
        cutlineCount: rainmaker.cutline.length,
        violations: cutlineViolations.slice(0, top),
      },
      isolation: {
        passed: isolationPassed,
        violations: isolationViolations.slice(0, top),
      },
      bounded: {
        passed: boundedPassed,
        maxMinutes: MAX_SLICE_MINUTES,
        maxReviewRounds: MAX_REVIEW_ROUNDS,
        violations: briefs.boundedViolations.slice(0, top),
      },
      coupling: {
        sources: coupling.sources,
        gitCoupling: coupling.gitCoupling,
        semanticWarnings: coupling.semanticWarnings.slice(0, top),
        temporalWarnings: coupling.temporalWarnings.slice(0, top),
      },
    },
    warnings: warnings.slice(0, top),
    ...(options.emitFlashmob === true ? { flashmobPlan: planObj, flashmobBlockedReason: blockedReason } : {}),
    ...(overflowResult ? { fullReportPath: overflowResult.relativePath } : {}),
  });

  const maxCompactBytes = options.maxBytes !== undefined ? options.maxBytes : MAX_OUTPUT_BYTES;
  if (outputFormat === 'toon') {
    let finalCandidate = buildCompactCandidate(flashmobPlan, flashmobBlockedReason);
    let toonRes = compactToonPayload(finalCandidate, {
      maxBytes: maxCompactBytes,
      rootDir: resolvedRoot,
      fullReportPath: overflowResult ? overflowResult.relativePath : null,
      atomicKeys: ['flashmobPlan'],
      trailingNewline: true,
    });

    if (
      options.emitFlashmob === true &&
      flashmobPlan !== null &&
      toonRes.truncated &&
      (!toonRes.toon.includes('flashmobPlan:') ||
        !toonRes.toon.includes(`slices[${flashmobPlan.slices.length}]`))
    ) {
      finalCandidate = buildCompactCandidate(
        null,
        'FlashMob plan omitted from 8 KiB compact view; read fullReportPath'
      );
      toonRes = compactToonPayload(finalCandidate, {
        maxBytes: maxCompactBytes,
        rootDir: resolvedRoot,
        fullReportPath: overflowResult ? overflowResult.relativePath : null,
        trailingNewline: true,
      });
    }

    return {
      rawReport,
      format: 'toon',
      compact: finalCandidate,
      toon: toonRes.toon,
      output: toonRes.toon,
      bytes: toonRes.bytes,
      truncated: toonRes.truncated,
      fullReportPath: overflowResult ? overflowResult.relativePath : toonRes.fullReportPath,
    };
  }

  let compacted = compactPayload(buildCompactCandidate(flashmobPlan, flashmobBlockedReason), {
    maxBytes: maxCompactBytes,
    rootDir: resolvedRoot,
    fullReportPath: overflowResult ? overflowResult.relativePath : null,
    atomicKeys: ['flashmobPlan'],
    trailingNewline: true,
  });

  if (options.emitFlashmob === true && flashmobPlan !== null && !compacted.data.flashmobPlan) {
    compacted = compactPayload(
      buildCompactCandidate(
        null,
        'FlashMob plan omitted from 8 KiB compact view; read fullReportPath'
      ),
      {
        maxBytes: maxCompactBytes,
        rootDir: resolvedRoot,
        fullReportPath: overflowResult ? overflowResult.relativePath : null,
        trailingNewline: true,
      }
    );
  }

  return {
    rawReport,
    format: 'json',
    compact: compacted.data,
    json: compacted.json,
    output: compacted.json,
    bytes: compacted.bytes,
    truncated: compacted.truncated,
    fullReportPath: overflowResult ? overflowResult.relativePath : compacted.fullReportPath,
  };
}

function parsePositiveIntFlag(raw, flagName) {
  if (raw === undefined || raw === null || !/^\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${flagName} value: ${raw}`);
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Invalid ${flagName} value: ${raw}`);
  }
  return n;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    rootDir: process.cwd(),
    slicesPath: null,
    rainmakerPath: null,
    graphPath: null,
    emitFlashmob: false,
    enclave: false,
    outPath: null,
    format: 'json',
    explicitJson: false,
    toon: false,
    json: true,
    gitCoupling: true,
    window: DEFAULT_GIT_WINDOW,
    top: DEFAULT_TOP,
    host: undefined,
    name: undefined,
    wave: 0,
    strict: false,
    help: false,
  };
  let rawFormat = undefined;

  const takeValue = (args, i, inlineVal, flag) => {
    if (inlineVal !== null) return { val: inlineVal, nextIndex: i };
    if (i + 1 >= args.length || String(args[i + 1]).startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: args[i + 1], nextIndex: i + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '--help' || flag === '-h') {
      opts.help = true;
      continue;
    }
    if (flag === '--emit-flashmob') {
      opts.emitFlashmob = true;
      continue;
    }
    if (flag === '--enclave') {
      opts.enclave = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) {
        throw new Error(`Unexpected value for ${flag}`);
      }
      opts.explicitJson = true;
      continue;
    }
    if (flag === '--toon') {
      if (inlineVal !== null) {
        throw new Error(`Unexpected value for ${flag}`);
      }
      opts.toon = true;
      continue;
    }
    if (flag === '--format') {
      const res = takeValue(argv, i, inlineVal, flag);
      rawFormat = parseOutputFormatFlag(res.val);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--no-git-coupling') {
      opts.gitCoupling = false;
      continue;
    }
    if (flag === '--strict') {
      opts.strict = true;
      continue;
    }
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--slices') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.slicesPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--rainmaker') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rainmakerPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--graph') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.graphPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--out') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.outPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--host') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.host = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--name') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.name = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--wave') {
      const res = takeValue(argv, i, inlineVal, flag);
      const rawWave = String(res.val).trim();
      if (!/^\d+$/.test(rawWave)) {
        throw new Error(`Invalid --wave value (expected non-negative integer): ${res.val}`);
      }
      opts.wave = Number.parseInt(rawWave, 10);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--window') {
      const res = takeValue(argv, i, inlineVal, flag);
      const val = parsePositiveIntFlag(res.val, '--window');
      if (val > MAX_GIT_WINDOW) {
        throw new Error(`--window exceeds maximum ${MAX_GIT_WINDOW}: ${val}`);
      }
      opts.window = val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--top') {
      const res = takeValue(argv, i, inlineVal, flag);
      const val = parsePositiveIntFlag(res.val, '--top');
      if (val > MAX_TOP) {
        throw new Error(`--top exceeds maximum ${MAX_TOP}: ${val}`);
      }
      opts.top = val;
      i = res.nextIndex;
      continue;
    }
    throw new Error(`Unknown CLI flag: ${raw}`);
  }

  opts.format = resolveOutputFormat({
    format: rawFormat,
    toon: opts.toon,
    explicitJson: opts.explicitJson,
  });
  opts.json = opts.format === 'json';

  return opts;
}

function getHelpPayload() {
  return {
    ok: true,
    schema: SCHEMA_VERSION,
    usage: 'node engine/slice-verify.js [--root <dir>] [--slices <path>] [--emit-flashmob] [--enclave] [--out <path>] [--format <json|toon>|--toon|--json] [--strict]',
    defaults: {
      slices: DEFAULT_SLICES_REL,
      rainmaker: DEFAULT_RAINMAKER_REL,
      graph: DEFAULT_GRAPH_REL,
      maxSliceMinutes: MAX_SLICE_MINUTES,
      maxReviewRounds: MAX_REVIEW_ROUNDS,
      maxFlashmobSlices: MAX_FLASHMOB_SLICES,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    },
  };
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      if (opts.format === 'toon') {
        const help = compactToonPayload(getHelpPayload(), { trailingNewline: true });
        io.stdout.write(`${help.toon}\n`);
      } else {
        const help = compactPayload(getHelpPayload(), { trailingNewline: true });
        io.stdout.write(`${help.json}\n`);
      }
      return 0;
    }
    const result = verifySlices(opts);
    io.stdout.write(`${result.format === 'toon' ? result.toon : result.json}\n`);
    if (opts.strict && !(result.rawReport && result.rawReport.summary && result.rawReport.summary.passed)) {
      return 1;
    }
    return 0;
  } catch (err) {
    const errPayload = compactPayload(
      {
        ok: false,
        schema: SCHEMA_VERSION,
        error: err && err.message ? err.message : String(err),
      },
      { trailingNewline: true }
    );
    io.stderr.write(`${errPayload.json}\n`);
    return 1;
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_SLICES_REL,
  DEFAULT_RAINMAKER_REL,
  DEFAULT_GRAPH_REL,
  MAX_SLICE_MINUTES,
  MAX_REVIEW_ROUNDS,
  MAX_FLASHMOB_SLICES,
  VALID_FLASHMOB_HOSTS,
  OWNER_TO_FLASHMOB_LANE,
  VALID_FLASHMOB_LANES,
  READ_ONLY_FLASHMOB_LANES,
  ISOLATION_ENV_VARS,
  loadSlicesInput,
  loadRainmakerConfig,
  parseBudgetMinutes,
  validateSliceBriefs,
  evaluateCutlineCompliance,
  classifyIsolationRequirements,
  lintParallelWorktreeIsolation,
  buildFlashmobPlan,
  verifySlices,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
