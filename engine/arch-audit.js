'use strict';

// Local architecture, coupling, temporal git co-change, layer-boundary, and DAG slice audit engine.
// Consumes .crew/graph.json via crew-graph (with read-only fallback for .propellerhead-graph/graph.json
// and rustygraphify-out/graph.json), optional shell-free CLI analyzers, bounded git history, and a
// pure-Node static require()/import fallback in compact <= 8 KiB JSON.

const fs = require('fs');
const path = require('path');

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
  DEFAULT_MAX_WALK_DEPTH,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_SCAN_TIMEOUT_MS,
  dirInodeKey,
  isLockfilePath,
  isMinifiedFilename,
  isBinaryBuffer,
  isMinifiedText,
  createDeadline,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBytesBounded,
  readRegularFileBounded,
} = require('../lib/fs-safe');
const { validateDagSlices } = require('../hooks/decomp');
const { findExecutableOnPath } = require('../hooks/tooling');
const {
  PERSONA_GRAPH_OWNER,
  FLASHMOB_OWNER,
  CREW_GRAPH_STORE_REL,
  CREW_GRAPH_STORE_POSIX,
  FLASHMOB_REFRESH_COMMAND,
  resolveEffectiveGraphOwnership,
  resolveExistingGraphStore,
  resolveCrewGraphBin,
} = require('../lib/graph-owner');

const SCHEMA_VERSION = 'propellerhead.arch-audit.v1';
const DEFAULT_GRAPH_REL = CREW_GRAPH_STORE_REL;
const DEFAULT_LAYERS_REL = '.neckbeard.json';
const DEFAULT_SLICES_REL = '.propellerhead.json';

const DEFAULT_GIT_WINDOW = 200;
const MAX_GIT_WINDOW = 1000;
const DEFAULT_TOP = 15;
const MAX_TOP = 200;
const DEFAULT_MAX_GRAPH_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CONFIG_BYTES = DEFAULT_MAX_READ_BYTES;
const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024;
const DEFAULT_MAX_STATIC_FILES = 1500;
const DEFAULT_MIN_COCHANGES = 2;
const DEFAULT_MIN_JACCARD = 0.25;
const DEFAULT_MAX_FILES_PER_COMMIT = 50;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.local',
  '.maestro',
  '.ai-audit',
  '.crew',
  '.propellerhead-graph',
  'rustygraphify-out',
  '.sloptimize',
  'target',
  'vendor',
  '.next',
  '.turbo',
  '__pycache__',
]);

const SOURCE_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
]);

const RESOLVE_EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.json'];

const DEPENDENCY_RELATIONS = new Set([
  'imports',
  'import',
  'requires',
  'require',
  'depends_on',
  'dependson',
  'self_loop',
  'uses',
]);

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function round3(num) {
  return Math.round(num * 1000) / 1000;
}

function normalizeRelPath(rawPath, rootDir) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim();
  if (!cleaned || /[\r\n\0]/.test(cleaned)) return null;

  if (cleaned.startsWith('v2:')) {
    cleaned = cleaned.slice(3);
  }
  const symIdx = cleaned.indexOf('::');
  if (symIdx !== -1) {
    cleaned = cleaned.slice(0, symIdx);
  }
  if (!cleaned) return null;

  if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    const resolvedRoot = path.resolve(rootDir || process.cwd());
    const resolvedTarget = path.resolve(cleaned);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    cleaned = rel;
  }

  cleaned = cleaned.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!cleaned || cleaned === '.' || cleaned.startsWith('/') || cleaned === '..' || cleaned.startsWith('../')) {
    return null;
  }
  if (cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  return cleaned;
}

function moduleNameForRelPath(relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (parts[0] === '.github' && parts[1] === 'workflows') return '.github/workflows';
  if (
    (parts[0] === 'packages' ||
      parts[0] === 'crates' ||
      parts[0] === 'apps' ||
      parts[0] === 'hooks' ||
      parts[0] === 'src' ||
      parts[0] === 'functions') &&
    parts.length >= 3
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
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

function addEdge(edgeWeights, from, to, weight = 1) {
  if (!from || !to) return;
  const key = `${from}\0${to}`;
  edgeWeights.set(key, (edgeWeights.get(key) || 0) + (Number.isFinite(weight) && weight > 0 ? weight : 1));
}

function extractNodeFileInfo(node, rootDir) {
  if (!node || typeof node !== 'object') return { file: null, isSymbol: false };
  const rawId = typeof node.id === 'string' ? node.id : '';
  const isSymbol = rawId.includes('::');

  if (rawId.startsWith('v2:')) {
    const fromId = normalizeRelPath(rawId, rootDir);
    if (fromId) return { file: fromId, isSymbol };
  }

  for (const field of ['source_file', 'file', 'path', 'module']) {
    if (typeof node[field] === 'string' && node[field].trim()) {
      const normalized = normalizeRelPath(node[field], rootDir);
      if (normalized) return { file: normalized, isSymbol };
    }
  }

  if (rawId) {
    const fromId = normalizeRelPath(rawId, rootDir);
    if (fromId) return { file: fromId, isSymbol };
  }

  return { file: null, isSymbol };
}

function summarizeCommunities(communitiesRaw, cohesionRaw, nodeToFile) {
  const communityMembers = new Map();
  if (communitiesRaw && typeof communitiesRaw === 'object' && !Array.isArray(communitiesRaw)) {
    for (const [key, val] of Object.entries(communitiesRaw)) {
      if (Array.isArray(val)) {
        const commId = String(key);
        if (!communityMembers.has(commId)) communityMembers.set(commId, new Set());
        for (const memberId of val) {
          const info = nodeToFile.get(String(memberId));
          communityMembers.get(commId).add(info ? info.file : String(memberId));
        }
      } else if (val !== null && val !== undefined) {
        const commId = String(val);
        if (!communityMembers.has(commId)) communityMembers.set(commId, new Set());
        const info = nodeToFile.get(key);
        communityMembers.get(commId).add(info ? info.file : key);
      }
    }
  }

  const cohesionEntries = [];
  if (cohesionRaw && typeof cohesionRaw === 'object' && !Array.isArray(cohesionRaw)) {
    for (const [commId, score] of Object.entries(cohesionRaw)) {
      const num = Number(score);
      if (Number.isFinite(num)) {
        cohesionEntries.push({
          community: String(commId),
          score: round3(num),
          memberCount: communityMembers.has(String(commId)) ? communityMembers.get(String(commId)).size : 0,
        });
      }
    }
  }
  cohesionEntries.sort((a, b) => (a.score - b.score) || compareCodeUnits(a.community, b.community));

  const averageCohesion = cohesionEntries.length > 0
    ? round3(cohesionEntries.reduce((acc, item) => acc + item.score, 0) / cohesionEntries.length)
    : null;

  return {
    communityCount: Math.max(communityMembers.size, cohesionEntries.length),
    averageCohesion,
    lowCohesionCommunities: cohesionEntries.filter((c) => c.score < 0.3),
  };
}

function loadCodeGraph(graphPath, rootDir, options = {}) {
  const maxBytes = options.maxGraphBytes !== undefined ? options.maxGraphBytes : DEFAULT_MAX_GRAPH_BYTES;
  const stopDir = computeStopDir(graphPath, rootDir);
  const parsed = readJsonSafe(graphPath, {
    maxBytes,
    label: 'graph.json',
    stopDir,
  });

  if (parsed.nodes !== undefined && !Array.isArray(parsed.nodes)) {
    throw new Error('Invalid graph.json: nodes must be an array');
  }
  if (parsed.edges !== undefined && !Array.isArray(parsed.edges)) {
    throw new Error('Invalid graph.json: edges must be an array');
  }
  if (parsed.links !== undefined && !Array.isArray(parsed.links)) {
    throw new Error('Invalid graph.json: links must be an array');
  }
  const nodesList = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const edgesList = Array.isArray(parsed.edges)
    ? parsed.edges
    : (Array.isArray(parsed.links) ? parsed.links : []);

  const fileNodes = new Set();
  const nodeToFile = new Map();
  for (const node of nodesList) {
    const info = extractNodeFileInfo(node, rootDir);
    if (!info.file) continue;
    fileNodes.add(info.file);
    if (typeof node.id === 'string' && node.id) {
      nodeToFile.set(node.id, info);
    }
  }

  const edgeWeights = new Map();
  let crossFileEdgeCount = 0;
  for (const edge of edgesList) {
    if (!edge || typeof edge !== 'object') continue;
    const rel = String(edge.relation || edge.type || '').trim().toLowerCase();
    if (rel === 'contains') continue;

    const srcRaw = String(edge.source || edge.from || '');
    const tgtRaw = String(edge.target || edge.to || '');
    if (!srcRaw || !tgtRaw) continue;

    const srcInfo = nodeToFile.get(srcRaw) || {
      file: normalizeRelPath(srcRaw, rootDir),
      isSymbol: srcRaw.includes('::'),
    };
    const tgtInfo = nodeToFile.get(tgtRaw) || {
      file: normalizeRelPath(tgtRaw, rootDir),
      isSymbol: tgtRaw.includes('::'),
    };

    if (!srcInfo.file || !tgtInfo.file) continue;
    fileNodes.add(srcInfo.file);
    fileNodes.add(tgtInfo.file);

    if (srcInfo.file === tgtInfo.file) {
      const explicitFileSelfLoop =
        (!srcInfo.isSymbol && !tgtInfo.isSymbol) || DEPENDENCY_RELATIONS.has(rel);
      if (!explicitFileSelfLoop) continue;
    } else {
      crossFileEdgeCount += 1;
    }

    addEdge(edgeWeights, srcInfo.file, tgtInfo.file, Number(edge.weight || 1));
  }

  const communitySummary = summarizeCommunities(parsed.communities, parsed.cohesion_scores, nodeToFile);
  const schema = typeof parsed.schema === 'string' ? parsed.schema : null;
  const owner = typeof parsed.owner === 'string' ? parsed.owner : null;
  const source =
    options.source ||
    (schema === 'propellerhead.code-graph.v1' ? 'propeller-graph' : 'crew-graph');

  return {
    source,
    schema,
    owner,
    fileNodes,
    edgeWeights,
    crossFileEdgeCount,
    rawNodeCount: nodesList.length,
    rawEdgeCount: edgesList.length,
    communitySummary,
  };
}

function stripJsComments(code) {
  const src = String(code || '');
  let out = '';
  let i = 0;
  let state = 'code'; // 'code' | 'sq' | 'dq' | 'bt' | 'line' | 'block'
  while (i < src.length) {
    const ch = src[i];
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === "'") state = 'sq';
      else if (ch === '"') state = 'dq';
      else if (ch === '`') state = 'bt';
      out += ch;
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        out += ch;
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' || ch === '\r' ? ch : ' ';
      i += 1;
      continue;
    }

    // String / template literals
    if (ch === '\\' && i + 1 < src.length) {
      out += ch + next;
      i += 2;
      continue;
    }
    if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"') || (state === 'bt' && ch === '`')) {
      state = 'code';
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectSourceFiles(rootDir, maxFiles = DEFAULT_MAX_STATIC_FILES, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_WALK_DEPTH;
  const deadline = options.deadline || createDeadline(options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  const files = [];
  const visitedDirs = new Set();
  try {
    const rootKey = dirInodeKey(fs.lstatSync(resolvedRoot));
    if (rootKey) visitedDirs.add(rootKey);
  } catch { /* ignore */ }
  const stack = [{ dir: resolvedRoot, depth: 0 }];

  while (stack.length > 0 && files.length < maxFiles) {
    if (deadline.isExpired()) break;
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      if (deadline.isExpired()) break;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || depth + 1 > maxDepth) continue;
        const key = dirInodeKey(st);
        if (key && visitedDirs.has(key)) continue;
        if (key) visitedDirs.add(key);
        stack.push({ dir: abs, depth: depth + 1 });
        continue;
      }
      if (!st.isFile()) continue;
      if (isLockfilePath(entry.name) || isMinifiedFilename(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(ext) && ext !== '.json') continue;
      const rel = normalizeRelPath(abs, resolvedRoot);
      if (!rel) continue;
      files.push({ rel, abs, isSource: SOURCE_EXTENSIONS.has(ext) });
      if (files.length >= maxFiles) break;
    }
  }

  return files;
}

function resolveImportTarget(fromRel, specifier, allFilesSet) {
  if (typeof specifier !== 'string') return null;
  const spec = specifier.trim();
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.') return null;

  const baseDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(baseDir === '.' ? spec : `${baseDir}/${spec}`);
  if (!joined || joined === '..' || joined.startsWith('../')) return null;

  if (allFilesSet.has(joined)) return joined;
  for (const ext of RESOLVE_EXTENSIONS) {
    const withExt = `${joined}${ext}`;
    if (allFilesSet.has(withExt)) return withExt;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const withIndex = `${joined}/index${ext}`;
    if (allFilesSet.has(withIndex)) return withIndex;
  }
  return null;
}

function extractStaticImportExportSpecifiers(stripped) {
  const specs = [];
  const len = stripped.length;
  const readQuotedSpecifier = (pos) => {
    const q = stripped[pos];
    if (q !== '\'' && q !== '"') return null;
    let end = pos + 1;
    while (end < len && stripped[end] !== '\r' && stripped[end] !== '\n') {
      if (stripped[end] === q) {
        return { value: stripped.slice(pos + 1, end), nextPos: end + 1 };
      }
      end += 1;
    }
    return null;
  };

  let i = 0;
  while (i < len) {
    const prevOk = i === 0 || stripped[i - 1] === ';' || /\s/.test(stripped[i - 1]);
    if (prevOk) {
      let kwLen = 0;
      let isImport = false;
      if (stripped.startsWith('import', i) && i + 6 < len && /\s/.test(stripped[i + 6])) {
        kwLen = 6;
        isImport = true;
      } else if (stripped.startsWith('export', i) && i + 6 < len && /\s/.test(stripped[i + 6])) {
        kwLen = 6;
      }
      if (kwLen > 0) {
        let j = i + kwLen;
        while (j < len && /\s/.test(stripped[j])) j += 1;
        if (isImport && j < len && (stripped[j] === '\'' || stripped[j] === '"')) {
          const lit = readQuotedSpecifier(j);
          if (lit && lit.value) {
            specs.push(lit.value);
            i = lit.nextPos;
            continue;
          }
        }
        const scanEnd = Math.min(len, j + 512);
        let k = j;
        let matched = false;
        while (k < scanEnd) {
          const ch = stripped[k];
          if (ch === ';' || ch === '\'' || ch === '"' || ch === '(' || ch === ')') break;
          if (
            (k === j || /[\s}]/.test(stripped[k - 1])) &&
            stripped.startsWith('from', k) &&
            k + 4 < len &&
            /\s/.test(stripped[k + 4])
          ) {
            let p = k + 4;
            while (p < len && /\s/.test(stripped[p])) p += 1;
            const lit = readQuotedSpecifier(p);
            if (lit && lit.value) {
              specs.push(lit.value);
              i = lit.nextPos;
              matched = true;
              break;
            }
          }
          k += 1;
        }
        if (matched) continue;
      }
    }
    i += 1;
  }
  return specs;
}

function extractModuleSpecifiers(sourceCode) {
  const stripped = stripJsComments(sourceCode);
  const specs = [];
  const callPatterns = [
    /(?:^|[^.\w$])require\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g,
    /(?:^|[^.\w$])import\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g,
  ];
  for (const re of callPatterns) {
    let match;
    while ((match = re.exec(stripped)) !== null) {
      if (match[1]) specs.push(match[1]);
    }
  }
  for (const spec of extractStaticImportExportSpecifiers(stripped)) {
    specs.push(spec);
  }
  return specs;
}

function scanStaticNodeDependencies(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const maxFiles = options.maxStaticFiles || DEFAULT_MAX_STATIC_FILES;
  const maxSourceBytes = options.maxSourceBytes || DEFAULT_MAX_SOURCE_BYTES;
  const maxTotalBytes = options.maxTotalBytes !== undefined ? options.maxTotalBytes : DEFAULT_MAX_TOTAL_BYTES;
  const deadline = createDeadline(options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  const discovered = collectSourceFiles(resolvedRoot, maxFiles, {
    maxDepth: options.maxDepth,
    deadline,
  });

  const allFilesSet = new Set(discovered.map((f) => f.rel));
  const fileNodes = new Set(discovered.filter((f) => f.isSource).map((f) => f.rel));
  const edgeWeights = new Map();
  let filesScanned = 0;
  let totalBytes = 0;

  for (const item of discovered) {
    if (!item.isSource) continue;
    if (deadline.isExpired() || totalBytes >= maxTotalBytes) break;
    let buf;
    try {
      buf = readRegularFileBytesBounded(item.abs, maxSourceBytes, `source ${item.rel}`, resolvedRoot);
    } catch {
      continue;
    }
    totalBytes += buf.length;
    if (isBinaryBuffer(buf)) continue;
    const content = buf.toString('utf8');
    if (isMinifiedText(content)) continue;
    filesScanned += 1;
    const specs = extractModuleSpecifiers(content);
    for (const spec of specs) {
      const target = resolveImportTarget(item.rel, spec, allFilesSet);
      if (target) {
        fileNodes.add(target);
        addEdge(edgeWeights, item.rel, target, 1);
      }
    }
  }

  return {
    source: 'static-node',
    fileNodes,
    edgeWeights,
    filesScanned,
  };
}

function parseDepcruiseOutput(stdout, rootDir) {
  const edgeWeights = new Map();
  const fileNodes = new Set();
  if (!stdout || !stdout.trim()) return { ok: false, fileNodes, edgeWeights };
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, fileNodes, edgeWeights };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.modules)) {
    return { ok: false, fileNodes, edgeWeights };
  }
  for (const mod of parsed.modules) {
    const from = normalizeRelPath(mod && mod.source, rootDir);
    if (!from) continue;
    fileNodes.add(from);
    const deps = Array.isArray(mod.dependencies) ? mod.dependencies : [];
    for (const dep of deps) {
      const to = normalizeRelPath(dep && (dep.resolved || dep.module), rootDir);
      if (!to) continue;
      fileNodes.add(to);
      addEdge(edgeWeights, from, to, 1);
    }
  }
  return { ok: true, fileNodes, edgeWeights };
}

function parseMadgeOutput(stdout, rootDir) {
  const edgeWeights = new Map();
  const fileNodes = new Set();
  if (!stdout || !stdout.trim()) return { ok: false, fileNodes, edgeWeights };
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, fileNodes, edgeWeights };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, fileNodes, edgeWeights };
  }
  for (const [rawFrom, rawDeps] of Object.entries(parsed)) {
    const from = normalizeRelPath(rawFrom, rootDir);
    if (!from) continue;
    fileNodes.add(from);
    if (!Array.isArray(rawDeps)) continue;
    for (const rawTo of rawDeps) {
      const to = normalizeRelPath(rawTo, rootDir);
      if (!to) continue;
      fileNodes.add(to);
      addEdge(edgeWeights, from, to, 1);
    }
  }
  return { ok: true, fileNodes, edgeWeights };
}

function runOptionalCliAnalyzers(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const env = options.env || process.env;
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Math.min(60000, Math.max(100, Math.floor(Number(options.timeoutMs))))
      : 10000;
  const used = [];
  const skipped = [];
  const fileNodes = new Set();
  const edgeWeights = new Map();

  const pathExistsNonSymlink = (targetPath) => {
    try {
      return Boolean(assertNotSymlinkIfExists(targetPath, 'project probe'));
    } catch {
      return false;
    }
  };
  const hasCargo = pathExistsNonSymlink(path.join(resolvedRoot, 'Cargo.toml'));
  const hasJsSource = ['package.json', 'engine', 'hooks', 'lib', 'src'].some((p) =>
    pathExistsNonSymlink(path.join(resolvedRoot, p))
  );

  const probes = [];
  if (hasJsSource) {
    probes.push({
      id: 'depcruise',
      bins: ['depcruise', 'dependency-cruiser'],
      args: ['--output-type', 'json', '--no-config', '.'],
      parse: (out) => parseDepcruiseOutput(out, resolvedRoot),
    });
    probes.push({
      id: 'madge',
      bins: ['madge'],
      args: ['--json', '.'],
      parse: (out) => parseMadgeOutput(out, resolvedRoot),
    });
    probes.push({
      id: 'ast-grep',
      bins: ['sg', 'ast-grep'],
      args: ['--version'],
      parse: () => ({ ok: true, fileNodes: new Set(), edgeWeights: new Map() }),
    });
  }
  if (hasCargo) {
    probes.push({
      id: 'cargo-modules',
      bins: ['cargo-modules'],
      args: options.enclave ? ['dependencies', '--offline'] : ['dependencies'],
      parse: () => ({ ok: true, fileNodes: new Set(), edgeWeights: new Map() }),
    });
    if (options.includeCargoBloat === true) {
      probes.push({
        id: 'cargo-bloat',
        bins: ['cargo-bloat'],
        args: options.enclave ? ['--offline', '--message-format=json'] : ['--message-format=json'],
        parse: () => ({ ok: true, fileNodes: new Set(), edgeWeights: new Map() }),
      });
    }
  }

  for (const probe of probes) {
    const resolvedBin = probe.bins.find((b) => Boolean(findExecutableOnPath(b, env)));
    if (!resolvedBin) {
      skipped.push({ tool: probe.id, reason: 'not-installed' });
      continue;
    }
    const res = runSafeCli(resolvedBin, probe.args, {
      cwd: resolvedRoot,
      env,
      enclave: Boolean(options.enclave),
      timeoutMs,
    });
    if (!res.ok) {
      skipped.push({ tool: probe.id, reason: res.timedOut ? 'timeout' : `exit-${res.status ?? 'err'}` });
      continue;
    }
    const parsed = probe.parse(res.stdout);
    if (parsed && parsed.ok === false) {
      skipped.push({ tool: probe.id, reason: 'malformed-json' });
      continue;
    }
    used.push(probe.id);
    for (const f of parsed.fileNodes) fileNodes.add(f);
    for (const [k, w] of parsed.edgeWeights.entries()) {
      edgeWeights.set(k, (edgeWeights.get(k) || 0) + w);
    }
  }

  return { used, skipped, fileNodes, edgeWeights };
}

function buildGraphModel(nodesSet, edgeWeights) {
  const nodes = [...nodesSet].sort(compareCodeUnits);
  const nodeIndexSet = new Set(nodes);
  const outgoing = new Map();
  const incoming = new Map();
  for (const n of nodes) {
    outgoing.set(n, new Set());
    incoming.set(n, new Set());
  }

  const edges = [];
  const selfLoops = new Set();
  for (const [key, weight] of edgeWeights.entries()) {
    const sep = key.indexOf('\0');
    if (sep === -1) continue;
    const from = key.slice(0, sep);
    const to = key.slice(sep + 1);
    if (!nodeIndexSet.has(from)) {
      nodeIndexSet.add(from);
      nodes.push(from);
      outgoing.set(from, new Set());
      incoming.set(from, new Set());
    }
    if (!nodeIndexSet.has(to)) {
      nodeIndexSet.add(to);
      nodes.push(to);
      outgoing.set(to, new Set());
      incoming.set(to, new Set());
    }
    if (from === to) {
      selfLoops.add(from);
    } else {
      outgoing.get(from).add(to);
      incoming.get(to).add(from);
    }
    edges.push({ from, to, weight });
  }

  nodes.sort(compareCodeUnits);
  edges.sort((a, b) => compareCodeUnits(a.from, b.from) || compareCodeUnits(a.to, b.to));

  return { nodes, edges, outgoing, incoming, selfLoops };
}

function findCircularDependencies(graphModel) {
  const { nodes, outgoing, selfLoops } = graphModel;
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  function strongConnect(startNode) {
    const callStack = [
      {
        v: startNode,
        neighbors: [...(outgoing.get(startNode) || [])].sort(compareCodeUnits),
        ni: 0,
      },
    ];
    indices.set(startNode, index);
    lowlink.set(startNode, index);
    index += 1;
    stack.push(startNode);
    onStack.add(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame.v;

      if (frame.ni < frame.neighbors.length) {
        const w = frame.neighbors[frame.ni];
        frame.ni += 1;

        if (!indices.has(w)) {
          indices.set(w, index);
          lowlink.set(w, index);
          index += 1;
          stack.push(w);
          onStack.add(w);
          callStack.push({
            v: w,
            neighbors: [...(outgoing.get(w) || [])].sort(compareCodeUnits),
            ni: 0,
          });
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
        continue;
      }

      callStack.pop();
      if (callStack.length > 0) {
        const parent = callStack[callStack.length - 1].v;
        lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
      }

      if (lowlink.get(v) === indices.get(v)) {
        const component = [];
        while (stack.length > 0) {
          const w = stack.pop();
          onStack.delete(w);
          component.push(w);
          if (w === v) break;
        }
        if (component.length > 1) {
          component.sort(compareCodeUnits);
          cycles.push({
            kind: 'scc',
            size: component.length,
            nodes: component,
          });
        }
      }
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }

  for (const selfNode of [...selfLoops].sort(compareCodeUnits)) {
    cycles.push({
      kind: 'self-loop',
      size: 1,
      nodes: [selfNode],
    });
  }

  cycles.sort(
    (a, b) =>
      (b.size - a.size) ||
      compareCodeUnits(a.kind, b.kind) ||
      compareCodeUnits(a.nodes[0] || '', b.nodes[0] || '')
  );
  return cycles;
}

function computeModuleMetrics(graphModel) {
  const { nodes, outgoing, incoming, edges } = graphModel;
  const fanInByFile = new Map();
  const fileMetrics = [];

  for (const file of nodes) {
    const ca = incoming.get(file) ? incoming.get(file).size : 0;
    const ce = outgoing.get(file) ? outgoing.get(file).size : 0;
    const degree = ca + ce;
    const instability = degree > 0 ? round3(ce / degree) : 0;
    fanInByFile.set(file, ca);
    fileMetrics.push({
      file,
      module: moduleNameForRelPath(file),
      fanIn: ca,
      fanOut: ce,
      degree,
      instability,
    });
  }

  const hotspots = [...fileMetrics]
    .filter((m) => m.degree > 0)
    .sort(
      (a, b) =>
        (b.degree - a.degree) ||
        (b.fanIn - a.fanIn) ||
        (b.fanOut - a.fanOut) ||
        compareCodeUnits(a.file, b.file)
    );

  // Module-level aggregation (cross-module coupling)
  const modFiles = new Map();
  const modIn = new Map();
  const modOut = new Map();
  for (const f of nodes) {
    const mod = moduleNameForRelPath(f);
    if (!modFiles.has(mod)) modFiles.set(mod, new Set());
    modFiles.get(mod).add(f);
    if (!modIn.has(mod)) modIn.set(mod, new Set());
    if (!modOut.has(mod)) modOut.set(mod, new Set());
  }
  for (const edge of edges) {
    const fromMod = moduleNameForRelPath(edge.from);
    const toMod = moduleNameForRelPath(edge.to);
    if (fromMod !== toMod) {
      modOut.get(fromMod).add(toMod);
      modIn.get(toMod).add(fromMod);
    }
  }

  const moduleInstability = [];
  for (const [mod, files] of modFiles.entries()) {
    const ca = modIn.get(mod).size;
    const ce = modOut.get(mod).size;
    const total = ca + ce;
    moduleInstability.push({
      module: mod,
      files: files.size,
      fanIn: ca,
      fanOut: ce,
      instability: total > 0 ? round3(ce / total) : 0,
    });
  }
  moduleInstability.sort(
    (a, b) =>
      (b.instability - a.instability) ||
      (b.fanIn + b.fanOut - (a.fanIn + a.fanOut)) ||
      compareCodeUnits(a.module, b.module)
  );

  return { fileMetrics, hotspots, moduleInstability, fanInByFile };
}

function matchSegmentGlob(seg, pat) {
  if (pat === '*') return true;
  if (!pat.includes('*')) return seg === pat;
  const parts = pat.split('*');
  let idx = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '') continue;
    if (i === 0) {
      if (!seg.startsWith(part)) return false;
      idx = part.length;
    } else if (i === parts.length - 1) {
      if (!seg.endsWith(part) || seg.length - part.length < idx) return false;
      idx = seg.length;
    } else {
      const found = seg.indexOf(part, idx);
      if (found === -1) return false;
      idx = found + part.length;
    }
  }
  return true;
}

function globMatchSegments(pathSegs, patSegs) {
  const m = patSegs.length;
  const n = pathSegs.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (let i = 0; i < m; i += 1) {
    const p = patSegs[i];
    const next = new Uint8Array(n + 1);
    if (p === '**') {
      let seenTrue = false;
      for (let j = 0; j <= n; j += 1) {
        if (dp[j]) seenTrue = true;
        if (seenTrue) next[j] = 1;
      }
    } else {
      for (let j = 0; j < n; j += 1) {
        if (dp[j] && matchSegmentGlob(pathSegs[j], p)) {
          next[j + 1] = 1;
        }
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

function matchesPattern(relPath, pattern) {
  const norm = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (relPath === norm) return true;
  if (norm.endsWith('/')) return relPath.startsWith(norm);
  if (norm.endsWith('/**')) return relPath.startsWith(norm.slice(0, -2));
  if (!norm.includes('/') && !norm.includes('*')) {
    return moduleNameForRelPath(relPath) === norm || relPath.startsWith(`${norm}/`);
  }
  if (norm.includes('*')) {
    const pathSegs = String(relPath || '').split('/').filter(Boolean);
    const patSegs = norm.split('/').filter(Boolean);
    return globMatchSegments(pathSegs, patSegs);
  }
  return relPath.startsWith(`${norm}/`);
}

function detectLayerViolations(edges, layerSpec) {
  if (!layerSpec || typeof layerSpec !== 'object') {
    return { configured: false, source: null, violations: [] };
  }

  const violations = [];
  const seen = new Set();
  const pushViolation = (item) => {
    const key = `${item.from}\0${item.to}\0${item.kind}\0${item.rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(item);
  };

  // Explicit --layers schema: { layers: [...], rules: [...], forbidden: ["a->b"] }
  const explicitLayers = Array.isArray(layerSpec.layers) ? layerSpec.layers : [];
  const explicitRules = Array.isArray(layerSpec.rules) ? layerSpec.rules : [];
  const explicitForbidden = Array.isArray(layerSpec.forbidden) ? layerSpec.forbidden : [];

  if (explicitLayers.length > 0 || explicitRules.length > 0 || explicitForbidden.length > 0) {
    const layerMap = new Map();
    const resolveLayer = (relPath) => {
      for (const layer of explicitLayers) {
        if (!layer || typeof layer !== 'object' || !layer.name) continue;
        const patterns = [
          ...(Array.isArray(layer.paths) ? layer.paths : []),
          ...(Array.isArray(layer.patterns) ? layer.patterns : []),
          ...(Array.isArray(layer.match) ? layer.match : []),
        ];
        if (patterns.some((p) => matchesPattern(relPath, p))) {
          return layer;
        }
      }
      return null;
    };

    for (const layer of explicitLayers) {
      if (layer && layer.name) layerMap.set(String(layer.name), layer);
    }

    const forbiddenPairs = new Set();
    for (const f of explicitForbidden) {
      const parts = String(f || '').split('->').map((s) => s.trim());
      if (parts.length === 2 && parts[0] && parts[1]) {
        forbiddenPairs.add(`${parts[0]}->${parts[1]}`);
      }
    }
    for (const r of explicitRules) {
      if (r && r.allow === false && r.from && r.to) {
        forbiddenPairs.add(`${String(r.from).trim()}->${String(r.to).trim()}`);
      }
    }

    for (const edge of edges) {
      if (edge.from === edge.to) continue;
      const fromLayerObj = resolveLayer(edge.from);
      const toLayerObj = resolveLayer(edge.to);
      const fromLayer = fromLayerObj ? String(fromLayerObj.name) : moduleNameForRelPath(edge.from);
      const toLayer = toLayerObj ? String(toLayerObj.name) : moduleNameForRelPath(edge.to);
      if (fromLayer === toLayer) continue;

      if (forbiddenPairs.has(`${fromLayer}->${toLayer}`)) {
        pushViolation({
          from: edge.from,
          to: edge.to,
          fromLayer,
          toLayer,
          kind: 'forbidden-rule',
          rule: `${fromLayer}->${toLayer}`,
        });
      }

      if (fromLayerObj && Array.isArray(fromLayerObj.deny) && fromLayerObj.deny.includes(toLayer)) {
        pushViolation({
          from: edge.from,
          to: edge.to,
          fromLayer,
          toLayer,
          kind: 'layer-deny',
          rule: `${fromLayer}.deny:${toLayer}`,
        });
      }

      if (fromLayerObj && Array.isArray(fromLayerObj.allow) && !fromLayerObj.allow.includes(toLayer)) {
        pushViolation({
          from: edge.from,
          to: edge.to,
          fromLayer,
          toLayer,
          kind: 'layer-allowlist',
          rule: `${fromLayer}.allow`,
        });
      }

      // Outer layers have lower rank numbers (e.g. ui=1 -> api=2 -> domain=3 -> db=4);
      // inner/deeper layers depending upward on outer layers is a rank-inversion.
      if (
        fromLayerObj &&
        toLayerObj &&
        Number.isFinite(fromLayerObj.rank) &&
        Number.isFinite(toLayerObj.rank) &&
        fromLayerObj.rank > toLayerObj.rank
      ) {
        pushViolation({
          from: edge.from,
          to: edge.to,
          fromLayer,
          toLayer,
          kind: 'rank-inversion',
          rule: `rank(${fromLayer}:${fromLayerObj.rank})>rank(${toLayer}:${toLayerObj.rank})`,
        });
      }
    }

    violations.sort(
      (a, b) =>
        compareCodeUnits(a.from, b.from) ||
        compareCodeUnits(a.to, b.to) ||
        compareCodeUnits(a.kind, b.kind)
    );
    return { configured: true, source: 'layers-spec', violations };
  }

  // .neckbeard.json schema: architecture.flows ("<from>-><to>") and boundaries.{external,internal}
  const flows =
    layerSpec.architecture && Array.isArray(layerSpec.architecture.flows)
      ? layerSpec.architecture.flows
      : [];
  const boundaries = layerSpec.boundaries && typeof layerSpec.boundaries === 'object'
    ? layerSpec.boundaries
    : null;

  if (flows.length === 0 && !boundaries) {
    return { configured: false, source: null, violations: [] };
  }

  const allowedFlows = new Set();
  const flowModules = new Set();
  for (const flow of flows) {
    const [from, to] = String(flow || '').split('->').map((s) => s.trim());
    if (!from || !to) continue;
    allowedFlows.add(`${from}->${to}`);
    flowModules.add(from);
    flowModules.add(to);
  }

  const externalFiles = new Set();
  const internalFiles = new Set();
  if (boundaries) {
    const ext = boundaries.external || {};
    for (const grp of ['ingress', 'egress', 'supply']) {
      for (const item of Array.isArray(ext[grp]) ? ext[grp] : []) {
        const file = String(item).split('->')[0].trim();
        if (file) externalFiles.add(file);
      }
    }
    const intl = boundaries.internal || {};
    for (const grp of ['auth', 'data', 'exec', 'ai']) {
      for (const item of Array.isArray(intl[grp]) ? intl[grp] : []) {
        const file = String(item).split('->')[0].trim();
        if (file) internalFiles.add(file);
      }
    }
  }

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const fromMod = moduleNameForRelPath(edge.from);
    const toMod = moduleNameForRelPath(edge.to);

    if (
      flows.length > 0 &&
      fromMod !== toMod &&
      flowModules.has(fromMod) &&
      flowModules.has(toMod) &&
      !allowedFlows.has(`${fromMod}->${toMod}`)
    ) {
      pushViolation({
        from: edge.from,
        to: edge.to,
        fromLayer: fromMod,
        toLayer: toMod,
        kind: 'undeclared-flow',
        rule: `${fromMod}->${toMod}`,
      });
    }

    if (internalFiles.has(edge.from) && externalFiles.has(edge.to)) {
      pushViolation({
        from: edge.from,
        to: edge.to,
        fromLayer: 'internal-sink',
        toLayer: 'external-boundary',
        kind: 'boundary-inversion',
        rule: 'internal->external',
      });
    }
  }

  violations.sort(
    (a, b) =>
      compareCodeUnits(a.from, b.from) ||
      compareCodeUnits(a.to, b.to) ||
      compareCodeUnits(a.kind, b.kind)
  );
  return { configured: true, source: 'neckbeard', violations };
}

function buildSliceAncestors(slices) {
  const byId = new Map();
  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.sliceId || s.id || '').trim();
    if (!id) continue;
    byId.set(id, Array.isArray(s.dependsOn) ? s.dependsOn.map((d) => String(d).trim()).filter(Boolean) : []);
  }
  const ancestors = new Map();
  for (const startId of byId.keys()) {
    if (ancestors.has(startId)) continue;
    const visiting = new Set([startId]);
    const frames = [{ id: startId, deps: byId.get(startId) || [], di: 0, res: new Set() }];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame.di < frame.deps.length) {
        const dep = frame.deps[frame.di];
        frame.di += 1;
        if (!byId.has(dep)) continue;
        frame.res.add(dep);
        if (ancestors.has(dep)) {
          for (const a of ancestors.get(dep)) frame.res.add(a);
        } else if (!visiting.has(dep)) {
          visiting.add(dep);
          frames.push({ id: dep, deps: byId.get(dep) || [], di: 0, res: new Set() });
        }
      } else {
        frames.pop();
        visiting.delete(frame.id);
        ancestors.set(frame.id, frame.res);
        if (frames.length > 0) {
          const parent = frames[frames.length - 1];
          for (const a of frame.res) parent.res.add(a);
        }
      }
    }
  }
  return ancestors;
}

function analyzeSliceBoundaries(slices, edges, coChangePairs = [], options = {}) {
  if (!Array.isArray(slices) || slices.length === 0) {
    return {
      configured: false,
      sliceCount: 0,
      dagValid: true,
      fileCollisions: [],
      scopeOverlaps: [],
      hasCycle: false,
      missingDeps: [],
      crossSliceCouplings: [],
    };
  }

  const dag = validateDagSlices(slices);
  const ancestors = buildSliceAncestors(slices);

  const sliceOwnedPaths = [];
  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.sliceId || s.id || '').trim();
    if (!id) continue;
    const rawFiles = [
      ...(Array.isArray(s.filesInScope) ? s.filesInScope : []),
      ...(Array.isArray(s.files) ? s.files : []),
    ];
    const owned = [];
    for (const raw of rawFiles) {
      const f = normalizeRelPath(String(raw || ''), options.rootDir || process.cwd()) || String(raw || '').trim();
      if (!f) continue;
      const lower = f.replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '').toLowerCase();
      if (lower && !owned.includes(lower)) owned.push(lower);
    }
    if (owned.length > 0) sliceOwnedPaths.push({ id, owned });
  }

  const ownerCache = new Map();
  const getOwnersForFile = (relFile) => {
    const key = String(relFile || '').replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '').toLowerCase();
    if (!key) return [];
    if (ownerCache.has(key)) return ownerCache.get(key);
    const owners = [];
    for (const entry of sliceOwnedPaths) {
      if (entry.owned.some((own) => key === own || key.startsWith(`${own}/`) || own.startsWith(`${key}/`))) {
        owners.push(entry.id);
      }
    }
    ownerCache.set(key, owners);
    return owners;
  };
  const getDepth = (id) => (Object.prototype.hasOwnProperty.call(dag.depths, id) ? dag.depths[id] : 0);

  const crossSliceCouplings = [];
  const seen = new Set();
  const pushCoupling = (entry) => {
    const key = `${entry.kind}\0${entry.sliceA}\0${entry.sliceB}\0${entry.from}\0${entry.to}`;
    if (seen.has(key)) return;
    seen.add(key);
    crossSliceCouplings.push(entry);
  };

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const ownersA = getOwnersForFile(edge.from);
    const ownersB = getOwnersForFile(edge.to);
    for (const sliceA of ownersA) {
      for (const sliceB of ownersB) {
        if (sliceA === sliceB) continue;
        const aAnc = ancestors.get(sliceA) || new Set();
        const bAnc = ancestors.get(sliceB) || new Set();
        const sameDepth = getDepth(sliceA) === getDepth(sliceB);
        const ordered = aAnc.has(sliceB) || bAnc.has(sliceA);

        if (bAnc.has(sliceA) && !aAnc.has(sliceB)) {
          pushCoupling({
            kind: 'reversed-dependency-order',
            sliceA,
            sliceB,
            from: edge.from,
            to: edge.to,
            detail: `${sliceA} imports ${sliceB}, but ${sliceB} dependsOn ${sliceA}`,
          });
        } else if (!ordered || sameDepth) {
          pushCoupling({
            kind: 'parallel-import-coupling',
            sliceA,
            sliceB,
            from: edge.from,
            to: edge.to,
            detail: `Parallel slices ${sliceA} and ${sliceB} share import ${edge.from} -> ${edge.to}`,
          });
        }
      }
    }
  }

  for (const pair of coChangePairs) {
    const ownersA = getOwnersForFile(pair.fileA);
    const ownersB = getOwnersForFile(pair.fileB);
    for (const sliceA of ownersA) {
      for (const sliceB of ownersB) {
        if (sliceA === sliceB) continue;
        const aAnc = ancestors.get(sliceA) || new Set();
        const bAnc = ancestors.get(sliceB) || new Set();
        const sameDepth = getDepth(sliceA) === getDepth(sliceB);
        const ordered = aAnc.has(sliceB) || bAnc.has(sliceA);
        if (!ordered || sameDepth) {
          pushCoupling({
            kind: 'parallel-cochange-split',
            sliceA,
            sliceB,
            from: pair.fileA,
            to: pair.fileB,
            jaccard: pair.jaccard,
            coChanges: pair.coChanges,
            detail: `Parallel slices ${sliceA} and ${sliceB} split co-changing files (${pair.coChanges}x, J=${pair.jaccard})`,
          });
        }
      }
    }
  }

  crossSliceCouplings.sort(
    (a, b) =>
      compareCodeUnits(a.kind, b.kind) ||
      compareCodeUnits(a.sliceA, b.sliceA) ||
      compareCodeUnits(a.sliceB, b.sliceB) ||
      compareCodeUnits(a.from, b.from) ||
      compareCodeUnits(a.to, b.to)
  );

  return {
    configured: true,
    sliceCount: slices.length,
    dagValid: dag.valid,
    hasCycle: dag.hasCycle,
    fileCollisions: dag.fileCollisions,
    scopeOverlaps: dag.scopeOverlaps,
    missingDeps: dag.missingDeps,
    crossSliceCouplings,
  };
}

function parseGitLogNameOnly(stdout, rootDir) {
  const commits = [];
  let current = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('---COMMIT---')) {
      if (current && current.length > 0) {
        commits.push(current);
      }
      current = [];
      continue;
    }
    if (!current) continue;
    const rel = normalizeRelPath(line, rootDir);
    if (rel && !current.includes(rel)) {
      current.push(rel);
    }
  }
  if (current && current.length > 0) {
    commits.push(current);
  }
  return commits;
}

function analyzeGitCoupling(rootDir, fanInByFile, edgeSet, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const rawWindow = options.window !== undefined ? Number(options.window) : DEFAULT_GIT_WINDOW;
  const window = Math.min(MAX_GIT_WINDOW, Math.max(1, Number.isInteger(rawWindow) ? rawWindow : DEFAULT_GIT_WINDOW));
  const minCoChanges = options.minCoChanges !== undefined ? Number(options.minCoChanges) : DEFAULT_MIN_COCHANGES;
  const minJaccard = options.minJaccard !== undefined ? Number(options.minJaccard) : DEFAULT_MIN_JACCARD;
  const maxFilesPerCommit = options.maxFilesPerCommit || DEFAULT_MAX_FILES_PER_COMMIT;

  const insideCheck = runSafeCli('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: resolvedRoot,
    env: options.env,
    timeoutMs: 5000,
  });

  if (insideCheck.notFound) {
    return {
      enabled: true,
      available: false,
      skipped: true,
      reason: 'git binary not found',
      window,
      commitsAnalyzed: 0,
      coChangePairs: [],
      hiddenCouplings: [],
      fragilityHotspots: [],
    };
  }
  if (!insideCheck.ok || insideCheck.stdout.trim() !== 'true') {
    return {
      enabled: true,
      available: false,
      skipped: true,
      reason: 'not a git repository',
      window,
      commitsAnalyzed: 0,
      coChangePairs: [],
      hiddenCouplings: [],
      fragilityHotspots: [],
    };
  }

  const logRes = runSafeCli(
    'git',
    [
      '-c',
      'core.quotepath=false',
      'log',
      '--relative',
      '--no-merges',
      '--name-only',
      '--pretty=format:---COMMIT---%H',
      '-n',
      String(window),
    ],
    {
      cwd: resolvedRoot,
      env: options.env,
      timeoutMs: 15000,
    }
  );

  if (!logRes.ok) {
    return {
      enabled: true,
      available: false,
      skipped: true,
      reason: logRes.stderr.trim() || logRes.error || 'git log unavailable',
      window,
      commitsAnalyzed: 0,
      coChangePairs: [],
      hiddenCouplings: [],
      fragilityHotspots: [],
    };
  }

  const commits = parseGitLogNameOnly(logRes.stdout, resolvedRoot);
  const churn = new Map();
  const pairCounts = new Map();
  let megaCommitsSkipped = 0;

  for (const files of commits) {
    for (const f of files) {
      churn.set(f, (churn.get(f) || 0) + 1);
    }
    if (files.length < 2) continue;
    if (files.length > maxFilesPerCommit) {
      megaCommitsSkipped += 1;
      continue;
    }
    const sorted = [...files].sort(compareCodeUnits);
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const key = `${sorted[i]}\0${sorted[j]}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
    }
  }

  const totalCommits = commits.length;
  const coChangePairs = [];
  for (const [key, count] of pairCounts.entries()) {
    if (count < minCoChanges) continue;
    const sep = key.indexOf('\0');
    const fileA = key.slice(0, sep);
    const fileB = key.slice(sep + 1);
    const churnA = churn.get(fileA) || 0;
    const churnB = churn.get(fileB) || 0;
    const union = churnA + churnB - count;
    const jaccard = union > 0 ? round3(count / union) : 0;
    if (jaccard < minJaccard) continue;
    const lift = churnA > 0 && churnB > 0 && totalCommits > 0
      ? round3((count * totalCommits) / (churnA * churnB))
      : 0;
    const hasImportEdge = edgeSet.has(`${fileA}\0${fileB}`) || edgeSet.has(`${fileB}\0${fileA}`);
    coChangePairs.push({
      fileA,
      fileB,
      coChanges: count,
      churnA,
      churnB,
      jaccard,
      lift,
      hasImportEdge,
    });
  }

  coChangePairs.sort(
    (a, b) =>
      (b.jaccard - a.jaccard) ||
      (b.coChanges - a.coChanges) ||
      compareCodeUnits(a.fileA, b.fileA) ||
      compareCodeUnits(a.fileB, b.fileB)
  );

  const hiddenCouplings = coChangePairs.filter((p) => !p.hasImportEdge);

  const fragilityHotspots = [];
  for (const [file, fileChurn] of churn.entries()) {
    const fanIn = fanInByFile.get(file) || 0;
    const fragility = fileChurn * fanIn;
    if (fragility > 0) {
      fragilityHotspots.push({
        file,
        churn: fileChurn,
        fanIn,
        fragility,
      });
    }
  }
  fragilityHotspots.sort(
    (a, b) =>
      (b.fragility - a.fragility) ||
      (b.churn - a.churn) ||
      (b.fanIn - a.fanIn) ||
      compareCodeUnits(a.file, b.file)
  );

  return {
    enabled: true,
    available: true,
    skipped: false,
    window,
    commitsAnalyzed: totalCommits,
    megaCommitsSkipped,
    coChangePairs,
    hiddenCouplings,
    fragilityHotspots,
  };
}

function readOptionalConfigJson(explicitPath, defaultRel, rootDir, label) {
  const resolvedRoot = path.resolve(rootDir);
  if (explicitPath) {
    const resolved = resolveUserPath(explicitPath, resolvedRoot);
    const stopDir = computeStopDir(resolved, resolvedRoot);
    const data = readJsonSafe(resolved, {
      maxBytes: DEFAULT_MAX_CONFIG_BYTES,
      label,
      stopDir,
    });
    return { loaded: true, data, relPath: normalizeRelPath(resolved, resolvedRoot) || path.basename(resolved) };
  }
  const defaultPath = path.join(resolvedRoot, defaultRel);
  assertNoAncestorSymlinks(defaultPath, label, resolvedRoot);
  const st = assertNotSymlinkIfExists(defaultPath, label);
  if (!st) return { loaded: false, data: null, relPath: null };
  const data = readJsonSafe(defaultPath, {
    maxBytes: DEFAULT_MAX_CONFIG_BYTES,
    label,
    stopDir: resolvedRoot,
  });
  return { loaded: true, data, relPath: defaultRel.replace(/\\/g, '/') };
}

function loadSlicesArrForAudit(slicesPath, resolvedRoot) {
  let rawData = null;
  if (slicesPath) {
    const resolved = resolveUserPath(slicesPath, resolvedRoot);
    const stopDir = computeStopDir(resolved, resolvedRoot);
    const raw = readRegularFileBounded(resolved, DEFAULT_MAX_CONFIG_BYTES, 'slices config', stopDir);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid slices config: ${err && err.message ? err.message : String(err)}`);
    }
    if (Array.isArray(parsed)) return parsed;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid slices config: expected JSON plain object or slice array');
    }
    rawData = parsed;
  } else {
    const cfg = readOptionalConfigJson(null, DEFAULT_SLICES_REL, resolvedRoot, 'slices config');
    if (!cfg.loaded) return [];
    rawData = cfg.data;
  }
  if (rawData.dagSlices !== undefined) {
    if (!Array.isArray(rawData.dagSlices)) {
      throw new Error('Invalid slices config: dagSlices must be an array');
    }
    return rawData.dagSlices;
  }
  if (rawData.slices !== undefined) {
    if (!Array.isArray(rawData.slices)) {
      throw new Error('Invalid slices config: slices must be an array');
    }
    return rawData.slices;
  }
  return [];
}

function auditArchitecture(options = {}) {
  const outputFormat = resolveOutputFormat({
    format: options.format,
    toon: Boolean(options.toon),
    explicitJson: Boolean(options.explicitJson),
  });
  const rawRoot = options.rootDir !== undefined && options.rootDir !== null ? options.rootDir : process.cwd();
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || /[\r\n\0]/.test(rawRoot)) {
    throw new Error(`Invalid root directory: ${String(rawRoot)}`);
  }
  const resolvedRoot = path.resolve(rawRoot);
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Invalid root directory: ${resolvedRoot}`);
  }

  const rawTop = options.top !== undefined ? Number(options.top) : DEFAULT_TOP;
  if (!Number.isInteger(rawTop) || rawTop < 1 || rawTop > MAX_TOP) {
    throw new Error(`Invalid --top value (expected integer 1..${MAX_TOP}): ${options.top}`);
  }
  const top = rawTop;

  const mergedNodes = new Set();
  const mergedEdges = new Map();
  const sourcesUsed = [];
  let communitySummary = { communityCount: 0, averageCohesion: null, lowCohesionCommunities: [] };
  let cliInfo = { used: [], skipped: [], fileNodes: new Set(), edgeWeights: new Map() };
  const preCliSkipped = [];

  const env = options.env || process.env;
  const ownership = resolveEffectiveGraphOwnership(resolvedRoot, {
    env,
    crewConfigDir: options.crewConfigDir,
  });

  let graphLoadedFromCodeGraph = false;
  let codeGraphCrossFileEdges = 0;
  let graphStorePath = CREW_GRAPH_STORE_POSIX;
  let loadedGraphOwner = null;

  if (options.graphPath) {
    const resolvedGraph = resolveUserPath(options.graphPath, resolvedRoot);
    graphStorePath = normalizeRelPath(resolvedGraph, resolvedRoot) || path.basename(resolvedGraph);
    const g = loadCodeGraph(resolvedGraph, resolvedRoot, options);
    graphLoadedFromCodeGraph = true;
    codeGraphCrossFileEdges = g.crossFileEdgeCount;
    loadedGraphOwner = g.owner || null;
    communitySummary = g.communitySummary;
    sourcesUsed.push(g.source);
    for (const n of g.fileNodes) mergedNodes.add(n);
    for (const [k, w] of g.edgeWeights.entries()) addEdge(mergedEdges, k.split('\0')[0], k.split('\0')[1], w);
  } else {
    let existingStore = resolveExistingGraphStore(resolvedRoot);

    const shouldAttemptGraphBuild =
      (options.buildGraph === true || !existingStore.found) &&
      options.noBuildGraph !== true &&
      options.disableCliAnalyzers !== true;

    if (shouldAttemptGraphBuild) {
      if (ownership.ownedByFlashmob) {
        preCliSkipped.push({
          tool: 'crew-graph',
          reason: 'owned-by-crew-flashmob',
          owner: FLASHMOB_OWNER,
          delegateCommand: FLASHMOB_REFRESH_COMMAND,
        });
      } else {
        const crewBin = resolveCrewGraphBin(env);
        if (crewBin) {
          const buildTimeoutMs =
            Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
              ? Math.min(60000, Math.max(100, Math.floor(Number(options.timeoutMs))))
              : 30000;
          const buildRes = runSafeCli(
            crewBin,
            ['build', '--root', resolvedRoot, '--owner', PERSONA_GRAPH_OWNER, '--respect-owner', '--json'],
            {
              cwd: resolvedRoot,
              env,
              enclave: Boolean(options.enclave),
              timeoutMs: buildTimeoutMs,
            }
          );
          if (!buildRes.ok) {
            preCliSkipped.push({
              tool: 'crew-graph',
              reason: buildRes.timedOut ? 'timeout' : `exit-${buildRes.status ?? 'err'}`,
            });
          }
          existingStore = resolveExistingGraphStore(resolvedRoot);
        }
      }
    }

    if (existingStore.found) {
      graphStorePath = existingStore.rel;
      const g = loadCodeGraph(existingStore.path, resolvedRoot, {
        ...options,
        source: existingStore.source,
      });
      graphLoadedFromCodeGraph = true;
      codeGraphCrossFileEdges = g.crossFileEdgeCount;
      loadedGraphOwner = g.owner || null;
      communitySummary = g.communitySummary;
      sourcesUsed.push(g.source);
      for (const n of g.fileNodes) mergedNodes.add(n);
      for (const [k, w] of g.edgeWeights.entries()) addEdge(mergedEdges, k.split('\0')[0], k.split('\0')[1], w);
    }
  }

  const shouldProbeCli =
    options.disableCliAnalyzers !== true &&
    (!options.graphPath || options.useCliAnalyzers === true);
  if (shouldProbeCli) {
    cliInfo = runOptionalCliAnalyzers(resolvedRoot, options);
    for (const t of cliInfo.used) sourcesUsed.push(t);
    for (const n of cliInfo.fileNodes) mergedNodes.add(n);
    for (const [k, w] of cliInfo.edgeWeights.entries()) addEdge(mergedEdges, k.split('\0')[0], k.split('\0')[1], w);
  }
  if (preCliSkipped.length > 0) {
    cliInfo = {
      ...cliInfo,
      skipped: [...preCliSkipped, ...cliInfo.skipped],
    };
  }

  const needStaticFallback =
    options.forceStaticFallback === true ||
    (!options.graphPath &&
      (!graphLoadedFromCodeGraph || (codeGraphCrossFileEdges === 0 && cliInfo.edgeWeights.size === 0)));

  let staticScannedCount = 0;
  if (needStaticFallback) {
    const stGraph = scanStaticNodeDependencies(resolvedRoot, options);
    staticScannedCount = stGraph.filesScanned;
    sourcesUsed.push('static-node');
    for (const n of stGraph.fileNodes) mergedNodes.add(n);
    for (const [k, w] of stGraph.edgeWeights.entries()) addEdge(mergedEdges, k.split('\0')[0], k.split('\0')[1], w);
  }

  const graphModel = buildGraphModel(mergedNodes, mergedEdges);
  const cycles = findCircularDependencies(graphModel);
  const metrics = computeModuleMetrics(graphModel);

  const layersCfg = readOptionalConfigJson(options.layersPath, DEFAULT_LAYERS_REL, resolvedRoot, 'layers config');
  const layerReport = detectLayerViolations(graphModel.edges, layersCfg.data);

  const slicesArr = loadSlicesArrForAudit(options.slicesPath, resolvedRoot);

  const edgeSet = new Set(graphModel.edges.map((e) => `${e.from}\0${e.to}`));
  const gitCoupling = options.gitCoupling === true
    ? analyzeGitCoupling(resolvedRoot, metrics.fanInByFile, edgeSet, options)
    : {
        enabled: false,
        available: false,
        skipped: true,
        reason: 'pass --git-coupling to enable',
        window: 0,
        commitsAnalyzed: 0,
        coChangePairs: [],
        hiddenCouplings: [],
        fragilityHotspots: [],
      };

  const sliceBoundaries = analyzeSliceBoundaries(
    slicesArr,
    graphModel.edges,
    gitCoupling.coChangePairs,
    { rootDir: resolvedRoot }
  );

  const effectiveOwner = ownership.owner || loadedGraphOwner || null;
  const effectiveOwnedByFlashmob =
    ownership.ownedByFlashmob || effectiveOwner === FLASHMOB_OWNER;

  const graphOwnership = {
    owner: effectiveOwner,
    ownedByFlashmob: effectiveOwnedByFlashmob,
    storePath: graphStorePath,
    ...(effectiveOwnedByFlashmob ? { refreshCommand: FLASHMOB_REFRESH_COMMAND } : {}),
  };

  const rawReport = {
    ok: true,
    schema: SCHEMA_VERSION,
    enclave: Boolean(options.enclave),
    sources: sourcesUsed,
    graphOwnership,
    cliAnalyzers: {
      used: cliInfo.used,
      skipped: cliInfo.skipped,
    },
    summary: {
      nodes: graphModel.nodes.length,
      edges: graphModel.edges.length,
      staticFilesScanned: staticScannedCount,
      cycles: cycles.length,
      hotspots: metrics.hotspots.length,
      layerViolations: layerReport.violations.length,
      sliceValid: sliceBoundaries.dagValid,
      crossSliceCouplings: sliceBoundaries.crossSliceCouplings.length,
      coChangePairs: gitCoupling.coChangePairs.length,
      hiddenCouplings: gitCoupling.hiddenCouplings.length,
      fragilityHotspots: gitCoupling.fragilityHotspots.length,
    },
    communities: communitySummary,
    cycles,
    hotspots: metrics.hotspots,
    moduleInstability: metrics.moduleInstability,
    layerViolations: {
      configured: layerReport.configured,
      source: layerReport.source,
      count: layerReport.violations.length,
      items: layerReport.violations,
    },
    sliceBoundaries,
    gitCoupling,
  };

  let overflowResult = null;
  if (options.outPath) {
    overflowResult = writeOverflowArtifact(options.outPath, rawReport, resolvedRoot, {
      prefix: 'arch-audit',
    });
  }

  const compactCandidate = {
    ok: true,
    schema: SCHEMA_VERSION,
    enclave: Boolean(options.enclave),
    sources: sourcesUsed,
    graphOwnership,
    summary: rawReport.summary,
    communities: {
      communityCount: communitySummary.communityCount,
      averageCohesion: communitySummary.averageCohesion,
      lowCohesionCommunities: communitySummary.lowCohesionCommunities.slice(0, top),
    },
    cycles: cycles.slice(0, top),
    hotspots: metrics.hotspots.slice(0, top),
    moduleInstability: metrics.moduleInstability.slice(0, top),
    layerViolations: {
      configured: layerReport.configured,
      source: layerReport.source,
      count: layerReport.violations.length,
      items: layerReport.violations.slice(0, top),
    },
    sliceBoundaries: {
      configured: sliceBoundaries.configured,
      sliceCount: sliceBoundaries.sliceCount,
      dagValid: sliceBoundaries.dagValid,
      hasCycle: sliceBoundaries.hasCycle,
      fileCollisions: sliceBoundaries.fileCollisions.slice(0, top),
      scopeOverlaps: sliceBoundaries.scopeOverlaps.slice(0, top),
      missingDeps: sliceBoundaries.missingDeps.slice(0, top),
      crossSliceCouplings: sliceBoundaries.crossSliceCouplings.slice(0, top),
    },
    gitCoupling: {
      enabled: gitCoupling.enabled,
      available: gitCoupling.available,
      skipped: gitCoupling.skipped,
      ...(gitCoupling.reason ? { reason: gitCoupling.reason } : {}),
      window: gitCoupling.window,
      commitsAnalyzed: gitCoupling.commitsAnalyzed,
      coChangePairs: gitCoupling.coChangePairs.slice(0, top),
      hiddenCouplings: gitCoupling.hiddenCouplings.slice(0, top),
      fragilityHotspots: gitCoupling.fragilityHotspots.slice(0, top),
    },
    ...(overflowResult ? { fullReportPath: overflowResult.relativePath } : {}),
  };

  const maxCompactBytes = options.maxBytes !== undefined ? options.maxBytes : MAX_OUTPUT_BYTES;
  if (outputFormat === 'toon') {
    const toonRes = compactToonPayload(compactCandidate, {
      maxBytes: maxCompactBytes,
      rootDir: resolvedRoot,
      fullReportPath: overflowResult ? overflowResult.relativePath : null,
      trailingNewline: true,
    });
    return {
      rawReport,
      format: 'toon',
      compact: compactCandidate,
      toon: toonRes.toon,
      output: toonRes.toon,
      bytes: toonRes.bytes,
      truncated: toonRes.truncated,
      fullReportPath: overflowResult ? overflowResult.relativePath : toonRes.fullReportPath,
    };
  }

  const compacted = compactPayload(compactCandidate, {
    maxBytes: maxCompactBytes,
    rootDir: resolvedRoot,
    fullReportPath: overflowResult ? overflowResult.relativePath : null,
    trailingNewline: true,
  });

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
    graphPath: null,
    layersPath: null,
    slicesPath: null,
    buildGraph: false,
    noBuildGraph: false,
    gitCoupling: false,
    window: DEFAULT_GIT_WINDOW,
    top: DEFAULT_TOP,
    outPath: null,
    enclave: false,
    format: 'json',
    explicitJson: false,
    toon: false,
    json: true,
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
    if (flag === '--build-graph') {
      if (inlineVal !== null) {
        throw new Error(`Unexpected value for ${flag}`);
      }
      opts.buildGraph = true;
      opts.noBuildGraph = false;
      continue;
    }
    if (flag === '--no-build-graph') {
      if (inlineVal !== null) {
        throw new Error(`Unexpected value for ${flag}`);
      }
      opts.noBuildGraph = true;
      opts.buildGraph = false;
      continue;
    }
    if (flag === '--git-coupling') {
      opts.gitCoupling = true;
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
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--graph') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.graphPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--layers') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.layersPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--slices') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.slicesPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--out') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.outPath = res.val;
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
    usage:
      'node engine/arch-audit.js [--root <dir>] [--graph <path>] [--build-graph|--no-build-graph] [--layers <path>] [--slices <path>] [--git-coupling] [--window <n>] [--top <n>] [--out <path>] [--enclave] [--format <json|toon>|--toon|--json]',
    defaults: {
      graph: DEFAULT_GRAPH_REL,
      layers: DEFAULT_LAYERS_REL,
      slices: DEFAULT_SLICES_REL,
      window: DEFAULT_GIT_WINDOW,
      top: DEFAULT_TOP,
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
    const result = auditArchitecture(opts);
    io.stdout.write(`${result.format === 'toon' ? result.toon : result.json}\n`);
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
  DEFAULT_GRAPH_REL,
  DEFAULT_GIT_WINDOW,
  MAX_GIT_WINDOW,
  DEFAULT_TOP,
  MAX_TOP,
  DEFAULT_MAX_GRAPH_BYTES,
  DEFAULT_MAX_SOURCE_BYTES,
  normalizeRelPath,
  moduleNameForRelPath,
  resolveUserPath,
  computeStopDir,
  stripJsComments,
  extractModuleSpecifiers,
  resolveCrewGraphBin,
  loadCodeGraph,
  scanStaticNodeDependencies,
  parseDepcruiseOutput,
  parseMadgeOutput,
  runOptionalCliAnalyzers,
  buildGraphModel,
  findCircularDependencies,
  computeModuleMetrics,
  detectLayerViolations,
  analyzeSliceBoundaries,
  parseGitLogNameOnly,
  analyzeGitCoupling,
  auditArchitecture,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
