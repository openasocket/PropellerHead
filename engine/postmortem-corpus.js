'use strict';

// Offline SHA-256-verified post-mortem failure corpus query engine with strict
// enclave isolation, O_NOFOLLOW containment, built-in 9-class compact fallback,
// and <= 8 KiB deterministic JSON output.

const crypto = require('crypto');
const path = require('path');

const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBytesBounded,
  readRegularFileBounded,
  parseJsonPlainObject,
} = require('../lib/fs-safe');
const { resolveCrewConfigDir } = require('../hooks/ensemble');
const {
  ALLOWED_FAILURE_CLASSES,
  stripInvisibleChars,
  sanitizeText,
  findSensitiveMatch,
} = require('../hooks/decomp');
const {
  MAX_OUTPUT_BYTES,
  neutralizeControlTags,
  compactPayload,
  writeOverflowArtifact,
} = require('./compact');

const SCHEMA_VERSION = 'propellerhead.postmortem-corpus.v1';
const TOOL_ID = 'propellerhead-postmortem-corpus';
const BUILTIN_DATASET_ID = 'builtin-propellerhead-v1';
const BUILTIN_DATASET_VERSION = '1.0.0';
const DEFAULT_DATASET_IDS = Object.freeze(['postmortems-danluu', 'k8s-cloud-outages']);
const FAILURE_CLASSES = Object.freeze(Array.from(ALLOWED_FAILURE_CLASSES));

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const MAX_QUERY_BYTES = 512;
const MAX_POINTER_BYTES = 256 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_FILES = 64;
const MAX_DATASET_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 100000;

const DATASET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const BUILTIN_FAILURE_PATTERNS = Object.freeze(
  [
    {
      id: 'pm-state-race-lease',
      failureClass: 'state-race',
      title: 'Lock/lease split-brain race',
      mechanism: 'Lease expires during GC stall while stale owner writes.',
      rootCause: 'Unfenced check-then-write without fencing token or CAS.',
      symptomTrap: 'Raising lease TTL or adding retry sleep.',
      invariant: 'Mutations verify monotonic fencing token or CAS version.',
      tags: ['lease', 'split-brain', 'fencing', 'cas', 'race'],
    },
    {
      id: 'pm-state-race-worktree',
      failureClass: 'state-race',
      title: 'Parallel worktree port/DB/tmp collision',
      mechanism: 'Concurrent worktrees share ports, SQLite DBs, or /tmp paths.',
      rootCause: 'Missing CREW_PORT_BASE, CREW_DB_PATH, CREW_TMP_DIR isolation.',
      symptomTrap: 'Ignoring EADDRINUSE/SQLITE_BUSY or serializing tests.',
      invariant: 'Worktrees allocate disjoint port, DB, and tmp paths.',
      tags: ['worktree', 'port', 'sqlite', 'tmp', 'collision'],
    },
    {
      id: 'pm-unvalidated-edge-routing',
      failureClass: 'unvalidated-edge',
      title: 'BGP/DNS route-policy ingress cascade',
      mechanism: 'Malformed route or zone push blackholes fleet traffic.',
      rootCause: 'Ingress publisher lacks schema allowlist and blast-radius gate.',
      symptomTrap: 'Flushing downstream caches without fixing ingress checks.',
      invariant: 'Control ingress enforces schema, floor, and blast-radius cap.',
      tags: ['bgp', 'dns', 'route', 'ingress', 'validation'],
    },
    {
      id: 'pm-partial-write-config',
      failureClass: 'partial-write',
      title: 'Partial rollout & non-atomic flush',
      mechanism: 'Crash mid-flush or partial rollout leaves corrupt JSON/config.',
      rootCause: 'In-place write without exclusive temp, fsync, and rename.',
      symptomTrap: 'Catching parse errors and falling back to empty defaults.',
      invariant: 'Writes stage to O_EXCL temp, fsync, validate, and rename.',
      tags: ['partial', 'atomic', 'fsync', 'rollout', 'corrupt'],
    },
    {
      id: 'pm-partial-write-migration',
      failureClass: 'partial-write',
      title: 'Split-phase migration cache/DB skew',
      mechanism: 'Crash between DB commit and cache update skews replicas.',
      rootCause: 'Dual-write across stores without outbox or reconciliation.',
      symptomTrap: 'Adding cache expiry timers instead of outbox sync.',
      invariant: 'Multi-store writes use transactional outbox or reconciliation.',
      tags: ['migration', 'cache', 'outbox', 'divergence', 'sync'],
    },
    {
      id: 'pm-retry-storm-herd',
      failureClass: 'retry-storm',
      title: 'Thundering-herd retry amplification',
      mechanism: 'Synchronized retries multiply QPS and collapse worker pools.',
      rootCause: 'Unbounded retries lacking jittered backoff and breaker.',
      symptomTrap: 'Raising pool timeouts while keeping unjittered retries.',
      invariant: 'Retries cap attempts with jittered backoff and circuit breaker.',
      tags: ['retry', 'storm', 'thundering-herd', 'backoff', 'jitter'],
    },
    {
      id: 'pm-retry-storm-dns-timeout',
      failureClass: 'retry-storm',
      title: 'DNS negative-cache & timeout cascade',
      mechanism: 'Short TTL or slow upstream drives cascading timeout fanout.',
      rootCause: 'Hop timeouts exceed caller deadline with uncached lookups.',
      symptomTrap: 'Bumping timeouts without deadline propagation or coalescing.',
      invariant: 'Propagate deadlines across hops and coalesce lookups.',
      tags: ['dns', 'timeout', 'fanout', 'cascade', 'ttl'],
    },
    {
      id: 'pm-auth-bypass-cert',
      failureClass: 'auth-bypass',
      title: 'TLS/cert expiry & fail-open auth fallback',
      mechanism: 'Expired cert or auth error hits permissive bypass branch.',
      rootCause: 'Auth verification catch block fails open or skips expiry.',
      symptomTrap: 'Adding verify=false flags instead of staged cert rotation.',
      invariant: 'Auth, TLS, and signatures fail closed on invalid creds.',
      tags: ['auth', 'tls', 'cert', 'expiry', 'fail-open', 'bypass'],
    },
    {
      id: 'pm-schema-drift-contract',
      failureClass: 'schema-drift',
      title: 'Producer/consumer schema & enum drift',
      mechanism: 'Renamed fields or new enums misparsed across rollouts.',
      rootCause: 'Implicit coupling without schemaVersion or expand-contract.',
      symptomTrap: 'Adding optional chaining while silent drops corrupt state.',
      invariant: 'Pin schemaVersion, validate enums, and migrate expand-contract.',
      tags: ['schema', 'drift', 'enum', 'version', 'contract'],
    },
    {
      id: 'pm-budget-truncation-tail',
      failureClass: 'budget-truncation',
      title: 'Silent truncation dropping tail invariants',
      mechanism: 'Fixed byte/token cap slices delimiters or guard footers.',
      rootCause: 'Post-serialization string slicing instead of compaction.',
      symptomTrap: 'Raising static limits while silent tail truncation persists.',
      invariant: 'Outputs use structured compaction with truncated/omitted flags.',
      tags: ['budget', 'truncation', 'buffer', 'limit', 'overflow'],
    },
    {
      id: 'pm-resource-leak-queue',
      failureClass: 'resource-leak',
      title: 'Queue backpressure & FD exhaustion',
      mechanism: 'Slow drain with unbounded queues or leaked FDs causes OOM.',
      rootCause: 'Missing queue depth caps, finally cleanup, and load shedding.',
      symptomTrap: 'Scheduling periodic restarts instead of bounding queues.',
      invariant: 'Bound queues with backpressure and close FDs in finally.',
      tags: ['queue', 'backpressure', 'leak', 'fd', 'exhaustion'],
    },
    {
      id: 'pm-symptom-mask-catch',
      failureClass: 'symptom-mask',
      title: 'Downstream catch-all masking divergence',
      mechanism: 'Empty catch {} or null default hides upstream breach.',
      rootCause: 'Swallowed exception at crash site masking root transition.',
      symptomTrap: 'Wrapping consumers in try/catch {} instead of root fix.',
      invariant: 'Boundaries fail closed with typed errors, never coerce bad state.',
      tags: ['symptom', 'catch', 'swallow', 'mask', 'fallback'],
    },
  ].map((entry) =>
    Object.freeze({
      ...entry,
      tags: Object.freeze([...entry.tags]),
    })
  )
);

const BUILTIN_INDEX_SHA256 = sha256Hex(Buffer.from(JSON.stringify(BUILTIN_FAILURE_PATTERNS), 'utf8'));

const CLASS_KEYWORDS = Object.freeze([
  ['state-race', ['race', 'lock', 'lease', 'split-brain', 'concurrent', 'cas', 'fencing', 'worktree', 'toctou', 'deadlock']],
  ['unvalidated-edge', ['ingress', 'unvalidated', 'bgp', 'route', 'injection', 'traversal', 'malformed', 'parser', 'sanitize']],
  ['partial-write', ['partial', 'atomic', 'torn', 'fsync', 'flush', 'corrupt', 'half', 'rollout', 'migration', 'incomplete']],
  ['retry-storm', ['retry', 'storm', 'thundering', 'herd', 'backoff', 'jitter', 'amplif', 'timeout', 'circuit', 'cascade']],
  ['auth-bypass', ['auth', 'bypass', 'tls', 'cert', 'expir', 'token', 'permission', 'privilege', 'fail-open', 'idor']],
  ['schema-drift', ['schema', 'drift', 'enum', 'contract', 'version', 'compat', 'field', 'mismatch', 'format']],
  ['budget-truncation', ['truncat', 'budget', 'overflow', 'cap', 'limit', 'slice', 'maxbytes', 'buffer']],
  ['resource-leak', ['leak', 'exhaust', 'fd', 'descriptor', 'oom', 'memory', 'queue', 'backpressure', 'zombie', 'pool']],
  ['symptom-mask', ['symptom', 'catch', 'swallow', 'mask', 'silent', 'ignore', 'fallback', 'coalesc']],
]);

function makeCorpusError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function wrapFsSafetyError(err, fallbackCode = 'DATASET_SYMLINK_REJECTED') {
  if (err && typeof err.code === 'string' && err.code.startsWith('DATASET_')) {
    return err;
  }
  const msg = String((err && err.message) || err || 'Filesystem safety failure');
  if (/symlink|ELOOP/i.test(msg)) {
    return makeCorpusError('DATASET_SYMLINK_REJECTED', msg);
  }
  if (/oversized|exceeds/i.test(msg)) {
    return makeCorpusError('DATASET_TOO_LARGE', msg);
  }
  if (/non-regular|non-file|non-directory/i.test(msg)) {
    return makeCorpusError('DATASET_INVALID_FILE', msg);
  }
  if (/invalid json/i.test(msg)) {
    return makeCorpusError('DATASET_INVALID_MANIFEST', msg);
  }
  if (/traversal|escaping/i.test(msg)) {
    return makeCorpusError('DATASET_PATH_TRAVERSAL', msg);
  }
  return makeCorpusError(fallbackCode, msg);
}

function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifySha256ConstantTime(expectedHex, actualHex) {
  const exp = String(expectedHex || '').trim().toLowerCase();
  const act = String(actualHex || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(exp) || !SHA256_HEX_RE.test(act)) {
    return false;
  }
  const expBuf = Buffer.from(exp, 'hex');
  const actBuf = Buffer.from(act, 'hex');
  if (expBuf.length !== 32 || actBuf.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(expBuf, actBuf);
}

function validateDatasetId(id) {
  if (typeof id !== 'string') {
    throw makeCorpusError('DATASET_INVALID_ID', 'Dataset ID must be a string');
  }
  const trimmed = id.trim();
  if (!trimmed || trimmed !== id || /[\r\n\0]/.test(trimmed) || !DATASET_ID_RE.test(trimmed)) {
    throw makeCorpusError('DATASET_INVALID_ID', `Invalid dataset identifier: ${String(id).slice(0, 64)}`);
  }
  return trimmed;
}

function assertSafeVersionSegment(version) {
  if (typeof version !== 'string') {
    throw makeCorpusError('DATASET_INVALID_VERSION', 'Dataset version must be a string');
  }
  const trimmed = version.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /[\r\n\0]/.test(trimmed) ||
    !VERSION_SEGMENT_RE.test(trimmed)
  ) {
    throw makeCorpusError('DATASET_INVALID_VERSION', `Invalid dataset version: ${String(version).slice(0, 64)}`);
  }
  return trimmed;
}

function assertSafeRelativeDatasetPath(relPath, label = 'dataset path') {
  if (typeof relPath !== 'string' || !relPath.trim() || /[\r\n\0]/.test(relPath)) {
    throw makeCorpusError('DATASET_PATH_TRAVERSAL', `Invalid ${label}`);
  }
  const trimmed = relPath.trim();
  if (
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.includes('://')
  ) {
    throw makeCorpusError('DATASET_PATH_TRAVERSAL', `Refusing absolute or URL ${label}`);
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw makeCorpusError('DATASET_PATH_TRAVERSAL', `Refusing path traversal in ${label}`);
  }
  return parts.join('/');
}

function resolveContainedPath(baseDir, relPosix, label = 'dataset path') {
  const safeRel = assertSafeRelativeDatasetPath(relPosix, label);
  const resolvedBase = path.resolve(baseDir);
  const absPath = path.resolve(resolvedBase, safeRel);
  const rel = path.relative(resolvedBase, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeCorpusError('DATASET_PATH_TRAVERSAL', `Refusing path escaping ${label}`);
  }
  try {
    assertNoAncestorSymlinks(absPath, label, resolvedBase);
    assertNotSymlinkIfExists(absPath, label);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }
  return { absPath, relPath: safeRel };
}

function assertJsonDepth(value, maxDepth = MAX_JSON_DEPTH, maxNodes = MAX_JSON_NODES) {
  const stack = [{ node: value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (depth > maxDepth) {
      throw makeCorpusError('DATASET_INVALID_BUNDLE', `JSON nesting depth exceeds maximum (${maxDepth})`);
    }
    if (node && typeof node === 'object') {
      nodes += 1;
      if (nodes > maxNodes) {
        throw makeCorpusError('DATASET_INVALID_BUNDLE', `JSON node count exceeds maximum (${maxNodes})`);
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (node[i] && typeof node[i] === 'object') {
            stack.push({ node: node[i], depth: depth + 1 });
          }
        }
      } else {
        for (const key of Object.keys(node)) {
          if (DANGEROUS_KEYS.has(key)) continue;
          if (node[key] && typeof node[key] === 'object') {
            stack.push({ node: node[key], depth: depth + 1 });
          }
        }
      }
    }
  }
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function resolveDatasetsRoot(env = process.env) {
  const configDir = resolveCrewConfigDir(env);
  const datasetsRoot = path.join(configDir, 'datasets');
  try {
    assertNoAncestorSymlinks(configDir, 'CREW_CONFIG_DIR');
    const cfgStat = assertNotSymlinkIfExists(configDir, 'CREW_CONFIG_DIR');
    if (cfgStat && !cfgStat.isDirectory()) {
      throw makeCorpusError('DATASET_INVALID_ROOT', 'CREW_CONFIG_DIR exists but is not a directory');
    }
    assertNoAncestorSymlinks(datasetsRoot, 'datasets directory');
    const dsStat = assertNotSymlinkIfExists(datasetsRoot, 'datasets directory');
    if (dsStat && !dsStat.isDirectory()) {
      throw makeCorpusError('DATASET_INVALID_ROOT', 'Datasets root exists but is not a directory');
    }
    return { configDir, datasetsRoot, exists: Boolean(dsStat) };
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }
}

function readVerifiedDatasetFile(
  datasetDir,
  relPosix,
  expectedSha256,
  expectedBytes = null,
  maxBytes = MAX_BUNDLE_BYTES,
  label = 'dataset file'
) {
  const cleanExpectedSha = String(expectedSha256 || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(cleanExpectedSha)) {
    throw makeCorpusError('DATASET_INVALID_CHECKSUM', `Missing or invalid SHA-256 checksum for ${label}`);
  }

  const contained = resolveContainedPath(datasetDir, relPosix, label);
  let st;
  try {
    st = assertNotSymlinkIfExists(contained.absPath, label);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }
  if (!st) {
    throw makeCorpusError('DATASET_FILE_MISSING', `Declared ${label} does not exist: ${contained.relPath}`);
  }
  if (!st.isFile()) {
    throw makeCorpusError('DATASET_INVALID_FILE', `Refusing non-regular ${label}: ${contained.relPath}`);
  }

  let buffer;
  try {
    buffer = readRegularFileBytesBounded(contained.absPath, maxBytes, label, datasetDir);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_READ_ERROR');
  }

  const actualSha256 = sha256Hex(buffer);
  if (!verifySha256ConstantTime(cleanExpectedSha, actualSha256)) {
    throw makeCorpusError(
      'DATASET_SHA256_MISMATCH',
      `SHA-256 verification failed for ${label} (${contained.relPath}): expected ${cleanExpectedSha}, got ${actualSha256}`
    );
  }

  if (expectedBytes !== null && expectedBytes !== undefined) {
    if (!Number.isInteger(expectedBytes) || expectedBytes < 0 || buffer.length !== expectedBytes) {
      throw makeCorpusError(
        'DATASET_SIZE_MISMATCH',
        `Byte size mismatch for ${label} (${contained.relPath}): expected ${expectedBytes}, got ${buffer.length}`
      );
    }
  }

  return {
    absPath: contained.absPath,
    relPath: contained.relPath,
    bytes: buffer.length,
    sha256: actualSha256,
    buffer,
  };
}

function sanitizeFieldText(raw, maxLen = 200) {
  if (raw === null || raw === undefined) return '';
  let text = neutralizeControlTags(stripInvisibleChars(String(raw)))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!text) return '';
  if (findSensitiveMatch(text)) {
    text = sanitizeText(text, Math.max(text.length, maxLen));
  }
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
  }
  return text;
}

function inferFailureClass(rawClass, searchableText) {
  if (typeof rawClass === 'string') {
    const norm = rawClass.trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (ALLOWED_FAILURE_CLASSES.has(norm)) {
      return norm;
    }
  }
  const lower = String(searchableText || '').toLowerCase();
  let bestClass = null;
  let bestScore = 0;
  for (const [cls, keywords] of CLASS_KEYWORDS) {
    let score = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestClass = cls;
    }
  }
  return bestClass || 'schema-drift';
}

function normalizeCorpusRecord(raw, idx, datasetId) {
  if (!isPlainObject(raw)) {
    return null;
  }
  const title = sanitizeFieldText(
    raw.title || raw.name || raw.summary || raw.symptom || raw.incident || raw.heading || '',
    140
  );
  const mechanism = sanitizeFieldText(
    raw.mechanism || raw.description || raw.details || raw.trigger || raw.impact || '',
    200
  );
  const rootCause = sanitizeFieldText(
    raw.rootCause || raw.rootMechanism || raw.cause || raw.divergence || '',
    200
  );
  const symptomTrap = sanitizeFieldText(
    raw.symptomTrap || raw.symptomTrapRejected || raw.antiPattern || '',
    180
  );
  const invariant = sanitizeFieldText(
    raw.invariant || raw.mitigation || raw.fix || raw.remediation || '',
    180
  );

  const combined = `${title} ${mechanism} ${rootCause} ${symptomTrap} ${invariant}`.trim();
  if (!combined) return null;

  const rawId = raw.id || raw.incidentId || raw.advisoryId || raw.cve || `${datasetId}-${idx + 1}`;
  const id = sanitizeFieldText(String(rawId).replace(/[^A-Za-z0-9._:-]+/g, '-'), 64) || `${datasetId}-${idx + 1}`;

  const rawTags = Array.isArray(raw.tags)
    ? raw.tags
    : (Array.isArray(raw.keywords) ? raw.keywords : []);
  const tags = [];
  const seenTags = new Set();
  for (const t of rawTags) {
    const clean = sanitizeFieldText(String(t || '').toLowerCase(), 32);
    if (clean && !seenTags.has(clean)) {
      seenTags.add(clean);
      tags.push(clean);
      if (tags.length >= 8) break;
    }
  }

  const failureClass = inferFailureClass(
    raw.failureClass || raw.classification || raw.class || raw.category,
    `${combined} ${tags.join(' ')}`
  );

  return {
    id,
    failureClass,
    title: title || id,
    mechanism: mechanism || title || rootCause,
    ...(rootCause ? { rootCause } : {}),
    ...(symptomTrap ? { symptomTrap } : {}),
    ...(invariant ? { invariant } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

function parseVerifiedBundle(bufferOrText, relPath = 'bundle.json', options = {}) {
  const datasetId = options.datasetId || 'verified';
  const rawText = Buffer.isBuffer(bufferOrText)
    ? bufferOrText.toString('utf8')
    : String(bufferOrText ?? '');
  const ext = path.extname(String(relPath || '')).toLowerCase();

  const records = [];
  if (ext === '.jsonl' || ext === '.ndjson') {
    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw makeCorpusError(
          'DATASET_INVALID_BUNDLE',
          `Invalid JSONL line ${i + 1} in ${relPath}: ${err.message}`
        );
      }
      assertJsonDepth(parsed, MAX_JSON_DEPTH);
      const norm = normalizeCorpusRecord(parsed, i, datasetId);
      if (norm) records.push(norm);
    }
    return records;
  }

  if (ext === '.md' || ext === '.markdown') {
    const lines = rawText.split(/\r?\n/);
    let heading = '';
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^#{1,4}\s+/.test(line)) {
        heading = line.replace(/^#{1,4}\s+/, '').trim();
        continue;
      }
      if (/^[-*]\s+/.test(line)) {
        const body = line.replace(/^[-*]\s+/, '').trim();
        const norm = normalizeCorpusRecord(
          {
            id: `${datasetId}-md-${i + 1}`,
            title: heading ? `${heading}: ${body.slice(0, 72)}` : body.slice(0, 96),
            mechanism: body,
          },
          i,
          datasetId
        );
        if (norm) records.push(norm);
      }
    }
    return records;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw makeCorpusError('DATASET_INVALID_BUNDLE', `Invalid JSON in ${relPath}: ${err.message}`);
  }
  assertJsonDepth(parsed, MAX_JSON_DEPTH);

  let rawItems = null;
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (isPlainObject(parsed)) {
    const arrayKey = ['records', 'entries', 'items', 'incidents', 'postmortems', 'patterns'].find((k) =>
      Array.isArray(parsed[k])
    );
    if (!arrayKey) {
      throw makeCorpusError(
        'DATASET_INVALID_BUNDLE',
        `Dataset bundle ${relPath} must contain a records/entries/items array`
      );
    }
    rawItems = parsed[arrayKey];
  } else {
    throw makeCorpusError('DATASET_INVALID_BUNDLE', `Dataset bundle ${relPath} root must be array or object`);
  }

  for (let i = 0; i < rawItems.length; i += 1) {
    const norm = normalizeCorpusRecord(rawItems[i], i, datasetId);
    if (norm) records.push(norm);
  }
  return records;
}

function extractDeclaredEntries(manifestObj) {
  const entries = [];
  if (Array.isArray(manifestObj.files)) {
    for (const item of manifestObj.files) {
      if (!isPlainObject(item)) {
        throw makeCorpusError('DATASET_INVALID_MANIFEST', 'files array entries must be objects');
      }
      const p = item.path || item.relPath || item.file || item.bundleFile;
      entries.push({
        relPath: assertSafeRelativeDatasetPath(p, 'manifest file entry'),
        sha256: String(item.sha256 || '').trim().toLowerCase(),
        bytes: item.bytes !== undefined ? item.bytes : null,
      });
    }
  } else if (isPlainObject(manifestObj.files)) {
    for (const [key, val] of Object.entries(manifestObj.files)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (typeof val === 'string') {
        entries.push({
          relPath: assertSafeRelativeDatasetPath(key, 'manifest file entry'),
          sha256: val.trim().toLowerCase(),
          bytes: null,
        });
      } else if (isPlainObject(val)) {
        const p = val.path || val.relPath || val.file || val.bundleFile || key;
        entries.push({
          relPath: assertSafeRelativeDatasetPath(p, 'manifest file entry'),
          sha256: String(val.sha256 || '').trim().toLowerCase(),
          bytes: val.bytes !== undefined ? val.bytes : null,
        });
      } else {
        throw makeCorpusError('DATASET_INVALID_MANIFEST', 'files map values must be sha256 strings or objects');
      }
    }
  } else if (manifestObj.bundleFile || manifestObj.path || manifestObj.relPath || manifestObj.file) {
    const p = manifestObj.bundleFile || manifestObj.path || manifestObj.relPath || manifestObj.file;
    entries.push({
      relPath: assertSafeRelativeDatasetPath(p, 'manifest bundleFile entry'),
      sha256: String(manifestObj.sha256 || '').trim().toLowerCase(),
      bytes: manifestObj.bytes !== undefined ? manifestObj.bytes : null,
    });
  }
  return entries;
}

function resolveVersionedCandidate(datasetDir, version, relPosix, datasetId) {
  const cleanRel = assertSafeRelativeDatasetPath(relPosix, `${datasetId} file`);
  if (!version || cleanRel.startsWith(`${version}/`)) {
    return cleanRel;
  }
  const versionedRel = `${version}/${cleanRel}`;
  const versionedCont = resolveContainedPath(datasetDir, versionedRel, `${datasetId}/${versionedRel}`);
  const directCont = resolveContainedPath(datasetDir, cleanRel, `${datasetId}/${cleanRel}`);

  let verStat;
  let dirStat;
  try {
    verStat = assertNotSymlinkIfExists(versionedCont.absPath, `${datasetId}/${versionedRel}`);
    dirStat = assertNotSymlinkIfExists(directCont.absPath, `${datasetId}/${cleanRel}`);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }

  if (verStat) return versionedRel;
  if (dirStat) return cleanRel;
  return versionedRel;
}

function loadVerifiedDataset(datasetId, options = {}) {
  const safeId = validateDatasetId(datasetId);
  const env = options.env || process.env;
  const { datasetsRoot, exists: rootExists } = resolveDatasetsRoot(env);
  if (!rootExists) {
    return { status: 'missing', id: safeId, records: [], files: [] };
  }

  const datasetDir = path.join(datasetsRoot, safeId);
  let dirStat;
  try {
    dirStat = assertNotSymlinkIfExists(datasetDir, `dataset directory ${safeId}`);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }
  if (!dirStat) {
    return { status: 'missing', id: safeId, records: [], files: [] };
  }
  if (!dirStat.isDirectory()) {
    throw makeCorpusError('DATASET_INVALID_DIR', `Dataset path for ${safeId} is not a directory`);
  }
  resolveContainedPath(datasetsRoot, safeId, `dataset directory ${safeId}`);

  const pointerPath = path.join(datasetDir, 'current.json');
  let pointerStat;
  try {
    pointerStat = assertNotSymlinkIfExists(pointerPath, `${safeId}/current.json`);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
  }
  if (!pointerStat) {
    return { status: 'missing', id: safeId, records: [], files: [] };
  }
  if (!pointerStat.isFile()) {
    throw makeCorpusError('DATASET_INVALID_FILE', `${safeId}/current.json must be a regular file`);
  }

  let pointerRaw;
  let pointer;
  try {
    pointerRaw = readRegularFileBounded(pointerPath, MAX_POINTER_BYTES, `${safeId}/current.json`, datasetDir);
    pointer = parseJsonPlainObject(pointerRaw, `${safeId}/current.json`);
    assertJsonDepth(pointer, MAX_JSON_DEPTH);
  } catch (err) {
    throw wrapFsSafetyError(err, 'DATASET_INVALID_MANIFEST');
  }

  const declaredId = pointer.id || pointer.dataset || pointer.datasetId;
  if (declaredId !== undefined && String(declaredId).trim() !== safeId) {
    throw makeCorpusError(
      'DATASET_INVALID_MANIFEST',
      `${safeId}/current.json declares mismatched dataset "${sanitizeFieldText(declaredId, 64)}"`
    );
  }

  const version = pointer.version !== undefined && pointer.version !== null && String(pointer.version).trim() !== ''
    ? assertSafeVersionSegment(String(pointer.version).trim())
    : '';

  if (version) {
    const versionCont = resolveContainedPath(datasetDir, version, `${safeId}/${version}`);
    let verDirStat;
    try {
      verDirStat = assertNotSymlinkIfExists(versionCont.absPath, `${safeId}/${version}`);
    } catch (err) {
      throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
    }
    if (verDirStat && !verDirStat.isDirectory()) {
      throw makeCorpusError('DATASET_INVALID_DIR', `${safeId}/${version} must be a directory`);
    }
  }

  let declaredEntries = [];
  const manifestRef = pointer.manifestFile || pointer.manifest;
  if (manifestRef) {
    const manifestRel = resolveVersionedCandidate(datasetDir, version, manifestRef, safeId);
    const manifestSha = pointer.manifestSha256 || pointer.sha256;
    const verifiedManifest = readVerifiedDatasetFile(
      datasetDir,
      manifestRel,
      manifestSha,
      pointer.manifestBytes !== undefined ? pointer.manifestBytes : null,
      MAX_POINTER_BYTES,
      `${safeId}/${manifestRel}`
    );
    let manifestObj;
    try {
      manifestObj = parseJsonPlainObject(verifiedManifest.buffer.toString('utf8'), `${safeId}/${manifestRel}`);
      assertJsonDepth(manifestObj, MAX_JSON_DEPTH);
    } catch (err) {
      throw wrapFsSafetyError(err, 'DATASET_INVALID_MANIFEST');
    }
    declaredEntries = extractDeclaredEntries(manifestObj);
  } else {
    declaredEntries = extractDeclaredEntries(pointer);
  }

  if (declaredEntries.length === 0) {
    throw makeCorpusError(
      'DATASET_INVALID_MANIFEST',
      `${safeId}/current.json must declare at least one SHA-256-verified dataset file`
    );
  }
  if (declaredEntries.length > MAX_MANIFEST_FILES) {
    throw makeCorpusError(
      'DATASET_TOO_LARGE',
      `${safeId} manifest declares ${declaredEntries.length} files (max ${MAX_MANIFEST_FILES})`
    );
  }

  const verifiedFiles = [];
  const records = [];
  const seenTargets = new Set();
  let totalBytes = 0;

  for (const entry of declaredEntries) {
    const targetRel = resolveVersionedCandidate(datasetDir, version, entry.relPath, safeId);
    if (seenTargets.has(targetRel)) {
      throw makeCorpusError(
        'DATASET_INVALID_MANIFEST',
        `${safeId} manifest declares duplicate dataset file: ${targetRel}`
      );
    }
    seenTargets.add(targetRel);
    const verified = readVerifiedDatasetFile(
      datasetDir,
      targetRel,
      entry.sha256,
      entry.bytes,
      MAX_BUNDLE_BYTES,
      `${safeId}/${targetRel}`
    );
    if (totalBytes + verified.bytes > MAX_DATASET_TOTAL_BYTES) {
      throw makeCorpusError(
        'DATASET_TOO_LARGE',
        `${safeId} cumulative dataset size exceeds ${MAX_DATASET_TOTAL_BYTES} bytes`
      );
    }
    totalBytes += verified.bytes;
    verifiedFiles.push({
      relPath: verified.relPath,
      bytes: verified.bytes,
      sha256: verified.sha256,
    });
    const parsedRecords = parseVerifiedBundle(verified.buffer, verified.relPath, { datasetId: safeId });
    for (const rec of parsedRecords) {
      records.push(rec);
    }
  }

  const datasetSha256 = verifiedFiles.length === 1
    ? verifiedFiles[0].sha256
    : sha256Hex(
        verifiedFiles
          .slice()
          .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
          .map((f) => `${f.relPath}:${f.sha256}`)
          .join('\n')
      );

  const syncedAt = sanitizeFieldText(pointer.syncedAtUtc || pointer.syncedAt || pointer.updatedAt || '', 64) || null;

  return {
    status: 'verified',
    id: safeId,
    version: version || 'unversioned',
    sha256: datasetSha256,
    bytes: totalBytes,
    syncedAt,
    files: verifiedFiles,
    records,
  };
}

function tokenizeQuery(rawQuery) {
  const clean = stripInvisibleChars(String(rawQuery || '')).trim().toLowerCase();
  if (!clean) return { phrase: '', tokens: [] };
  const parts = clean.split(/[^a-z0-9-]+/).filter(Boolean);
  const tokenSet = new Set();
  for (const part of parts) {
    tokenSet.add(part);
    if (part.includes('-')) {
      for (const sub of part.split('-').filter(Boolean)) {
        tokenSet.add(sub);
      }
    }
  }
  return {
    phrase: clean.replace(/\s+/g, ' '),
    tokens: Array.from(tokenSet),
  };
}

function scoreRecord(record, queryInfo) {
  if (!queryInfo.phrase && queryInfo.tokens.length === 0) {
    return 1;
  }

  const cls = String(record.failureClass || '').toLowerCase();
  const title = String(record.title || '').toLowerCase();
  const mechanism = String(record.mechanism || '').toLowerCase();
  const rootCause = String(record.rootCause || '').toLowerCase();
  const symptomTrap = String(record.symptomTrap || '').toLowerCase();
  const invariant = String(record.invariant || '').toLowerCase();
  const tags = Array.isArray(record.tags) ? record.tags.join(' ').toLowerCase() : '';
  const allText = `${record.id} ${cls} ${title} ${mechanism} ${rootCause} ${symptomTrap} ${invariant} ${tags}`.toLowerCase();

  let score = 0;
  const normalizedPhrase = queryInfo.phrase.replace(/\s+/g, '-');
  if (cls === queryInfo.phrase || cls === normalizedPhrase) {
    score += 25;
  }
  if (title.includes(queryInfo.phrase)) {
    score += 18;
  } else if (allText.includes(queryInfo.phrase)) {
    score += 10;
  }

  let tokenHits = 0;
  for (const tok of queryInfo.tokens) {
    let matchedTok = false;
    if (cls.includes(tok)) {
      score += 8;
      matchedTok = true;
    }
    if (tags.includes(tok)) {
      score += 7;
      matchedTok = true;
    }
    if (title.includes(tok)) {
      score += 6;
      matchedTok = true;
    }
    if (mechanism.includes(tok) || rootCause.includes(tok)) {
      score += 4;
      matchedTok = true;
    }
    if (invariant.includes(tok) || symptomTrap.includes(tok)) {
      score += 3;
      matchedTok = true;
    }
    if (matchedTok) tokenHits += 1;
  }

  if (queryInfo.tokens.length > 1 && tokenHits === queryInfo.tokens.length) {
    score += 10;
  }
  return score;
}

function queryCorpus(options = {}) {
  if (options.url || options.remote || options.syncUrl) {
    throw makeCorpusError(
      'ENCLAVE_NETWORK_BLOCKED',
      'postmortem-corpus is strictly offline; remote network sync/fetch is forbidden'
    );
  }

  const enclave = options.enclave !== undefined ? Boolean(options.enclave) : false;
  const rawQuery = options.query === undefined || options.query === null ? '' : String(options.query).trim();
  if (Buffer.byteLength(rawQuery, 'utf8') > MAX_QUERY_BYTES) {
    throw makeCorpusError('DATASET_INVALID_QUERY', `Query exceeds maximum ${MAX_QUERY_BYTES} UTF-8 bytes`);
  }

  let failureClass = null;
  const rawClass = options.failureClass !== undefined ? options.failureClass : options.class;
  if (rawClass !== undefined && rawClass !== null && String(rawClass).trim() !== '') {
    const normClass = String(rawClass).trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (!ALLOWED_FAILURE_CLASSES.has(normClass)) {
      throw makeCorpusError(
        'INVALID_FAILURE_CLASS',
        `Unsupported failure class "${normClass}" (allowed: ${FAILURE_CLASSES.join(', ')})`
      );
    }
    failureClass = normClass;
  }

  let limit = DEFAULT_LIMIT;
  if (options.limit !== undefined && options.limit !== null) {
    const parsedLimit = Number(options.limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIMIT) {
      throw makeCorpusError('DATASET_INVALID_LIMIT', `Limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    limit = parsedLimit;
  }

  let maxBytes = MAX_OUTPUT_BYTES;
  if (options.maxBytes !== undefined) {
    const parsedMax = Number(options.maxBytes);
    if (!Number.isInteger(parsedMax) || parsedMax < 256 || parsedMax > MAX_OUTPUT_BYTES) {
      throw makeCorpusError(
        'DATASET_INVALID_BUDGET',
        `maxBytes must be an integer between 256 and ${MAX_OUTPUT_BYTES}`
      );
    }
    maxBytes = parsedMax;
  }

  const env = options.env || process.env;
  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  if (options.outPath || options.rootDir !== undefined) {
    try {
      assertNoAncestorSymlinks(resolvedRoot, 'root directory');
      const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
      if (!rootStat || !rootStat.isDirectory()) {
        throw makeCorpusError('DATASET_INVALID_ROOT', `Invalid root directory: ${resolvedRoot}`);
      }
    } catch (err) {
      throw wrapFsSafetyError(err, 'DATASET_SYMLINK_REJECTED');
    }
  }

  let requestedDataset = null;
  let forceBuiltin = false;
  if (options.dataset !== undefined && options.dataset !== null && String(options.dataset).trim() !== '') {
    const rawDs = String(options.dataset).trim();
    if (rawDs === 'builtin' || rawDs === BUILTIN_DATASET_ID) {
      forceBuiltin = true;
      requestedDataset = rawDs;
    } else {
      requestedDataset = validateDatasetId(rawDs);
    }
  }

  const datasetsChecked = [];
  const verifiedDatasets = [];
  let corpusRecords = [];

  if (!forceBuiltin) {
    const candidates = requestedDataset ? [requestedDataset] : DEFAULT_DATASET_IDS;
    for (const id of candidates) {
      const loaded = loadVerifiedDataset(id, { env });
      if (loaded.status === 'verified') {
        verifiedDatasets.push(loaded);
        datasetsChecked.push({
          id: loaded.id,
          status: 'verified',
          version: loaded.version,
          sha256: loaded.sha256,
          recordCount: loaded.records.length,
        });
        for (const rec of loaded.records) {
          corpusRecords.push({
            ...rec,
            datasetId: loaded.id,
          });
        }
      } else {
        datasetsChecked.push({
          id,
          status: 'missing',
          recordCount: 0,
        });
      }
    }
  }

  let source;
  let datasetId;
  let version;
  let sha256;
  let fallbackReason = null;

  if (verifiedDatasets.length > 0) {
    source = 'verified-dataset';
    datasetId = verifiedDatasets.length === 1
      ? verifiedDatasets[0].id
      : verifiedDatasets.map((d) => d.id).join(',');
    version = verifiedDatasets.length === 1
      ? verifiedDatasets[0].version
      : verifiedDatasets.map((d) => `${d.id}@${d.version}`).join(',');
    sha256 = verifiedDatasets.length === 1
      ? verifiedDatasets[0].sha256
      : sha256Hex(verifiedDatasets.map((d) => `${d.id}:${d.sha256}`).join('\n'));
  } else {
    if (options.noFallback === true) {
      throw makeCorpusError(
        'DATASET_NOT_INSTALLED',
        `No verified local dataset installed for ${requestedDataset || DEFAULT_DATASET_IDS.join(', ')}`
      );
    }
    source = 'builtin-fallback';
    datasetId = BUILTIN_DATASET_ID;
    version = BUILTIN_DATASET_VERSION;
    sha256 = BUILTIN_INDEX_SHA256;
    fallbackReason = forceBuiltin
      ? 'explicit builtin corpus requested'
      : 'no verified local datasets installed under $CREW_CONFIG_DIR/datasets/';
    corpusRecords = BUILTIN_FAILURE_PATTERNS.map((rec) => ({
      ...rec,
      tags: [...rec.tags],
      datasetId: BUILTIN_DATASET_ID,
    }));
  }

  const queryInfo = tokenizeQuery(rawQuery);
  const filtered = corpusRecords.filter((rec) => !failureClass || rec.failureClass === failureClass);

  let ranked;
  if (rawQuery) {
    ranked = filtered
      .map((rec) => ({ rec, score: scoreRecord(rec, queryInfo) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.rec.id < b.rec.id ? -1 : a.rec.id > b.rec.id ? 1 : 0;
      })
      .map((item) => ({ ...item.rec, score: item.score }));
  } else {
    ranked = filtered.map((rec) => ({ ...rec, score: 1 }));
  }

  const totalMatches = ranked.length;
  const topRecords = ranked.slice(0, limit);
  const queryMode = rawQuery && failureClass ? 'hybrid' : (failureClass ? 'class' : 'search');
  const safeQuery = sanitizeFieldText(rawQuery, MAX_QUERY_BYTES);

  const rawReport = {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    enclave,
    networkUsed: false,
    source,
    datasetId,
    version,
    sha256,
    query: safeQuery,
    queryMode,
    failureClass,
    limit,
    totalMatches,
    returned: topRecords.length,
    truncated: totalMatches > topRecords.length,
    datasetsChecked,
    ...(fallbackReason ? { fallbackReason } : {}),
    records: topRecords,
  };

  let overflowResult = null;
  if (options.outPath) {
    overflowResult = writeOverflowArtifact(options.outPath, rawReport, resolvedRoot, {
      prefix: 'postmortem-corpus',
      allowOutsideRoot: options.allowOutsideRoot === true,
    });
  }

  const candidateRecords = topRecords.map((r) => ({ ...r }));
  const fullReportPath = overflowResult ? overflowResult.relativePath : null;
  const compactOpts = {
    maxBytes,
    rootDir: resolvedRoot,
    fullReportPath,
    trailingNewline: true,
    preserveKeys: new Set(['fullReportPath', 'sha256', 'schema', 'toolId', 'datasetId']),
  };

  const makeCandidate = (recs) => {
    const omittedCount = Math.max(0, totalMatches - recs.length);
    const isTruncated = omittedCount > 0;
    return {
      ok: true,
      schema: SCHEMA_VERSION,
      toolId: TOOL_ID,
      enclave,
      networkUsed: false,
      source,
      datasetId,
      version,
      sha256,
      query: safeQuery,
      queryMode,
      failureClass,
      limit,
      totalMatches,
      returned: recs.length,
      truncated: isTruncated,
      ...(isTruncated ? { omitted: omittedCount } : {}),
      datasetsChecked,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(fullReportPath ? { fullReportPath } : {}),
      records: recs,
    };
  };

  const fitsMaxBytes = (count) => {
    const slice = count === candidateRecords.length ? candidateRecords : candidateRecords.slice(0, count);
    return Buffer.byteLength(`${JSON.stringify(makeCandidate(slice))}\n`, 'utf8') <= maxBytes;
  };
  if (candidateRecords.length > 0 && !fitsMaxBytes(candidateRecords.length)) {
    let lo = 0;
    let hi = candidateRecords.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fitsMaxBytes(mid)) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    candidateRecords.length = best;
  }

  let compacted = compactPayload(makeCandidate(candidateRecords), compactOpts);
  if (Array.isArray(compacted.data.records) && compacted.data.records.length < candidateRecords.length) {
    candidateRecords.length = compacted.data.records.length;
    compacted = compactPayload(makeCandidate(candidateRecords), compactOpts);
  }

  const finalJson = compacted.json;
  const reportedOmitted = typeof compacted.data.omitted === 'number'
    ? compacted.data.omitted
    : Math.max(0, totalMatches - candidateRecords.length);

  return {
    rawReport,
    compact: compacted.data,
    json: finalJson,
    bytes: Buffer.byteLength(`${finalJson}\n`, 'utf8'),
    truncated: Boolean(compacted.data.truncated),
    omitted: compacted.data.truncated ? reportedOmitted : 0,
    fullReportPath: compacted.fullReportPath,
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    query: '',
    failureClass: null,
    dataset: null,
    limit: DEFAULT_LIMIT,
    enclave: false,
    outPath: null,
    rootDir: process.cwd(),
    noFallback: false,
    json: true,
    help: false,
  };

  let queryExplicit = false;
  let positionalSeen = false;

  const takeValue = (args, idx, inlineVal, flag) => {
    if (inlineVal !== null) return { val: inlineVal, nextIndex: idx };
    if (idx + 1 >= args.length) {
      throw makeCorpusError('DATASET_INVALID_CLI', `Missing value for ${flag}`);
    }
    return { val: args[idx + 1], nextIndex: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--') {
      const rest = argv.slice(i + 1).map(String);
      if (rest.length > 0) {
        if (queryExplicit || positionalSeen || rest.length > 1) {
          throw makeCorpusError('DATASET_INVALID_CLI', `Unexpected positional argument: ${rest[0]}`);
        }
        opts.query = rest[0];
        positionalSeen = true;
      }
      break;
    }
    if (!raw.startsWith('-')) {
      if (queryExplicit || positionalSeen) {
        throw makeCorpusError('DATASET_INVALID_CLI', `Unexpected positional argument: ${raw}`);
      }
      opts.query = raw;
      positionalSeen = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '-h' || flag === '--help') {
      if (inlineVal !== null) throw makeCorpusError('DATASET_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.help = true;
      continue;
    }
    if (flag === '--enclave') {
      if (inlineVal !== null) throw makeCorpusError('DATASET_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.enclave = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) throw makeCorpusError('DATASET_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.json = true;
      continue;
    }
    if (flag === '--no-fallback') {
      if (inlineVal !== null) throw makeCorpusError('DATASET_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.noFallback = true;
      continue;
    }
    if (flag === '--query' || flag === '-q') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.query = res.val;
      queryExplicit = true;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--class') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.failureClass = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--dataset') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.dataset = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--limit') {
      const res = takeValue(argv, i, inlineVal, flag);
      const parsed = Number(res.val);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        throw makeCorpusError('DATASET_INVALID_LIMIT', `Invalid --limit '${res.val}' (expected 1..${MAX_LIMIT})`);
      }
      opts.limit = parsed;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--out') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.outPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }

    throw makeCorpusError('DATASET_INVALID_CLI', `Unknown CLI flag: ${raw}`);
  }

  return opts;
}

function getHelpPayload() {
  return {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    usage:
      'node engine/postmortem-corpus.js [--query <text>] [--class <failure-class>] [--dataset <id>] [--limit <k>] [--enclave] [--out <path>] [--root <dir>] [--no-fallback] [--json]',
    defaults: {
      limit: DEFAULT_LIMIT,
      maxLimit: MAX_LIMIT,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      candidateDatasets: DEFAULT_DATASET_IDS,
      failureClasses: FAILURE_CLASSES,
      builtinDatasetId: BUILTIN_DATASET_ID,
    },
  };
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      const help = compactPayload(getHelpPayload(), { trailingNewline: true });
      io.stdout.write(`${help.json}\n`);
      return 0;
    }
    const result = queryCorpus(opts);
    io.stdout.write(`${result.json}\n`);
    return 0;
  } catch (err) {
    const errPayload = compactPayload(
      {
        ok: false,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        code: (err && err.code) || 'CORPUS_ERROR',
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
  TOOL_ID,
  BUILTIN_DATASET_ID,
  BUILTIN_DATASET_VERSION,
  BUILTIN_INDEX_SHA256,
  BUILTIN_FAILURE_PATTERNS,
  DEFAULT_DATASET_IDS,
  FAILURE_CLASSES,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_QUERY_BYTES,
  validateDatasetId,
  assertSafeRelativeDatasetPath,
  sha256Hex,
  verifySha256ConstantTime,
  resolveDatasetsRoot,
  loadVerifiedDataset,
  parseVerifiedBundle,
  queryCorpus,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
