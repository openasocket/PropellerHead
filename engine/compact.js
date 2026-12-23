'use strict';

// Deterministic <= 8 KiB JSON compaction, atomic overflow artifact persistence,
// scrubbed-env shell-free CLI runner, and Chrome/CDP launch policy guard.

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  readRegularFileBounded,
  writeAtomicNoFollow,
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  parseJsonPlainObject,
} = require('../lib/fs-safe');
const {
  sanitizeText,
  findSensitiveMatch,
  stripInvisibleChars,
} = require('../hooks/decomp');
const { findExecutableOnPath } = require('../hooks/tooling');
const {
  MAX_TOON_OUTPUT_BYTES,
  ToonFormatError,
  encodeToon,
  capToonPayload,
  estimateToonSavings,
  parseOutputFormatFlag,
} = require('./toon-format');

const MAX_OUTPUT_BYTES = 8192;
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const SCRUBBED_ENV_KEYS = Object.freeze([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]);
const SCRUBBED_ENV_UPPER = new Set(SCRUBBED_ENV_KEYS.map((k) => k.toUpperCase()));

const REQUIRED_CHROME_FLAGS = Object.freeze([
  '--use-mock-keychain',
  '--password-store=basic',
]);

const CHROME_BINARY_NAMES = new Set([
  'chrome',
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'google-chrome-beta',
  'google-chrome-unstable',
  'google chrome',
  'google chrome canary',
  'headless-shell',
  'chrome-headless-shell',
  'msedge',
  'microsoft-edge',
  'microsoft edge',
  'brave',
  'brave-browser',
  'brave browser',
]);

const DEFAULT_PRESERVE_KEYS = new Set(['fullReportPath']);
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIRE_TAG_RE = /\[(CREW|HEADHONCHO|RAINMAKER|PROPELLERHEAD|NECKBEARD|HIPSTER|EDGELORD|INFRASMITH|STORYTELLER|CLOUTCHASER|USERCHAMP|REDLINE|MEASUREUP|DEALMAKER|HYPEBEAST|GATEKEEPER|BEANCOUNTER|TINFOILHAT|GASLIGHTER|NITPICKER|SHIPWRECKER)-([A-Z0-9_-][^\r\n\[\]]{0,512})\]/gi;
const UNTRUSTED_FENCE_TAG_RE = /<\s*\/?\s*(?:untrusted_external_human_data|untrusted_event_data|untrusted_cross_effort_data)\b[^<>]{0,512}>/gi;
const ENCLAVE_EXTRA_STRIP_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'DYLD_FRAMEWORK_PATH',
]);
const CHROME_BASENAME_RE =
  /^(?:google[- ]chrome|chromium|chrome|headless[-_]shell|chrome[-_]headless[-_]shell|chromium[-_]headless[-_]shell|msedge|microsoft[- ]edge|brave|brave[- ]browser)(?:[-_](?:stable|beta|dev|canary|nightly|unstable|browser))?$/;
const META_KEYS = new Set([
  'ok',
  'error',
  'status',
  'schema',
  'version',
  'summary',
  'truncated',
  'omitted',
  'fullReportPath',
]);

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

function neutralizeControlTags(text) {
  let out = String(text ?? '');
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out
      .replace(UNTRUSTED_FENCE_TAG_RE, '')
      .replace(WIRE_TAG_RE, (_m, prefix, rest) => `[${String(prefix).toUpperCase()}:${String(rest)}]`);
    if (next === out) break;
    out = next;
  }
  return out;
}

function censorSensitiveText(text, options = {}) {
  const raw = String(text ?? '');
  if (findSensitiveMatch(raw)) {
    return neutralizeControlTags(sanitizeText(raw, Math.max(raw.length, options.maxLen || 4096)));
  }
  return neutralizeControlTags(stripInvisibleChars(raw));
}

function cloneAndNormalize(
  value,
  options = {},
  seen = new WeakSet(),
  depth = 0,
  budget = { nodes: 0, maxNodes: options.maxNodes ?? 50000 }
) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return Number.isFinite(value) || t === 'boolean' ? value : null;
  if (t === 'bigint') return value.toString();
  if (t === 'string') {
    if (options.censor === false) return value;
    return censorSensitiveText(value, options);
  }
  if (t !== 'object') return undefined;

  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value)) return `<Buffer:${value.length}>`;

  if (seen.has(value)) return '[Circular]';
  const maxDepth = options.maxDepth !== undefined ? options.maxDepth : 64;
  if (depth > maxDepth) return '[max-depth-exceeded]';
  if (budget.nodes >= budget.maxNodes) return '[node-limit-exceeded]';
  budget.nodes += 1;
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = cloneAndNormalize(value[i], options, seen, depth + 1, budget);
        out.push(item === undefined ? null : item);
      }
      return out;
    }

    if (value instanceof Set) {
      const out = [];
      for (const item of value) {
        const norm = cloneAndNormalize(item, options, seen, depth + 1, budget);
        out.push(norm === undefined ? null : norm);
      }
      return out;
    }

    if (value instanceof Map) {
      const entries = [];
      for (const [k, v] of value.entries()) {
        const rawKey = String(k);
        const keyStr = options.censor === false ? rawKey : censorSensitiveText(rawKey, options);
        if (DANGEROUS_OBJECT_KEYS.has(keyStr)) continue;
        const norm = cloneAndNormalize(v, options, seen, depth + 1, budget);
        if (norm !== undefined) entries.push([keyStr, norm]);
      }
      entries.sort((a, b) => compareCodeUnits(a[0], b[0]));
      const out = {};
      for (const [k, v] of entries) {
        Object.defineProperty(out, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }

    const mappedEntries = [];
    for (const rawKey of Object.keys(value)) {
      if (DANGEROUS_OBJECT_KEYS.has(rawKey)) continue;
      const safeKey = options.censor === false ? rawKey : censorSensitiveText(rawKey, options);
      if (DANGEROUS_OBJECT_KEYS.has(safeKey)) continue;
      const norm = cloneAndNormalize(value[rawKey], options, seen, depth + 1, budget);
      if (norm !== undefined) {
        mappedEntries.push([safeKey, norm]);
      }
    }
    mappedEntries.sort((a, b) => compareCodeUnits(a[0], b[0]));
    const out = {};
    for (const [k, v] of mappedEntries) {
      Object.defineProperty(out, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function censorValue(value, options = {}) {
  return cloneAndNormalize(value, { ...options, censor: options.censor !== false });
}

function stableSortKeys(value) {
  return cloneAndNormalize(value, { censor: false });
}

function readJsonSafe(filePath, options = {}) {
  const maxBytes = options.maxBytes !== undefined ? options.maxBytes : DEFAULT_MAX_READ_BYTES;
  const label = options.label || 'JSON file';
  const stopDir = options.stopDir || null;
  const raw = readRegularFileBounded(filePath, maxBytes, label, stopDir);
  return parseJsonPlainObject(raw, label);
}

function formatUtcStamp(date = new Date()) {
  const iso = date.toISOString();
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function writeOverflowArtifact(outPath, rawPayload, rootDir = process.cwd(), options = {}) {
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  assertNotSymlinkIfExists(resolvedRoot, 'root directory');

  let resolvedOut;
  if (!outPath || outPath === 'auto') {
    const rawPrefix = String(options.prefix || 'report').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const prefix = rawPrefix || 'report';
    const token = crypto.randomBytes(6).toString('hex');
    const fileName = `${prefix}-${formatUtcStamp()}-${token}.json`;
    resolvedOut = path.resolve(resolvedRoot, '.local', fileName);
  } else {
    if (typeof outPath !== 'string' || !outPath.trim() || /[\r\n\0]/.test(outPath)) {
      throw new Error('Invalid overflow artifact output path');
    }
    if (path.isAbsolute(outPath)) {
      resolvedOut = path.resolve(outPath);
    } else {
      resolvedOut = path.resolve(resolvedRoot, outPath);
      const relCheck = path.relative(resolvedRoot, resolvedOut);
      if (
        options.allowOutsideRoot !== true &&
        (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck))
      ) {
        throw new Error(`Refusing relative overflow path escaping root: ${outPath}`);
      }
    }
  }

  const rel = path.relative(resolvedRoot, resolvedOut);
  const isInsideRoot = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!isInsideRoot && options.allowOutsideRoot !== true) {
    throw new Error(`Refusing overflow path escaping root: ${outPath}`);
  }
  const stopDir = isInsideRoot ? resolvedRoot : null;

  assertNoAncestorSymlinks(resolvedOut, 'overflow artifact', stopDir);
  const existing = assertNotSymlinkIfExists(resolvedOut, 'overflow artifact');
  if (existing && existing.isDirectory()) {
    throw new Error(`Refusing directory as overflow artifact: ${resolvedOut}`);
  }

  const shouldCensor = options.censor !== false;
  let serialized;
  if (Buffer.isBuffer(rawPayload)) {
    serialized = rawPayload;
  } else if (typeof rawPayload === 'string') {
    serialized = shouldCensor ? censorSensitiveText(rawPayload, options) : rawPayload;
  } else {
    const normalized = shouldCensor ? censorValue(rawPayload, options) : stableSortKeys(rawPayload);
    serialized = JSON.stringify(normalized === undefined ? null : normalized, null, 2) + '\n';
  }

  const mode = options.mode !== undefined ? options.mode : 0o600;
  writeAtomicNoFollow(resolvedOut, serialized, 'overflow artifact', mode, stopDir);

  return {
    path: resolvedOut,
    relativePath: isInsideRoot ? rel.replace(/\\/g, '/') : resolvedOut,
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

function capArraysToTop(node, limit, stats, depth = 0) {
  if (depth > 64) return;
  if (Array.isArray(node)) {
    if (node.length > limit) {
      stats.omitted += node.length - limit;
      stats.truncated = true;
      node.length = limit;
    }
    for (let i = 0; i < node.length; i += 1) {
      capArraysToTop(node[i], limit, stats, depth + 1);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      capArraysToTop(node[key], limit, stats, depth + 1);
    }
  }
}

function collectNonEmptyArrays(node, currentPath, out, depth = 0) {
  if (depth > 64) return;
  if (Array.isArray(node)) {
    if (node.length > 0) {
      out.push({
        arr: node,
        path: currentPath || '$',
        bytes: Buffer.byteLength(JSON.stringify(node), 'utf8'),
      });
    }
    for (let i = 0; i < node.length; i += 1) {
      collectNonEmptyArrays(node[i], `${currentPath}[${i}]`, out, depth + 1);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      collectNonEmptyArrays(node[key], currentPath ? `${currentPath}.${key}` : key, out, depth + 1);
    }
  }
}

function truncateCodePoints(str, maxChars) {
  const chars = Array.from(str);
  if (chars.length <= maxChars) return { text: str, changed: false };
  return { text: chars.slice(0, maxChars).join('') + '...', changed: true };
}

function getMaxLongStringLength(node, preserveKeys, currentKey = null, depth = 0) {
  if (depth > 64) return 0;
  if (typeof node === 'string') {
    if (currentKey && preserveKeys.has(currentKey)) return 0;
    const len = Array.from(node).length;
    return len > 48 ? len : 0;
  }
  let maxLen = 0;
  if (Array.isArray(node)) {
    for (const item of node) {
      const childLen = getMaxLongStringLength(item, preserveKeys, null, depth + 1);
      if (childLen > maxLen) maxLen = childLen;
    }
  } else if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      const childLen = getMaxLongStringLength(node[key], preserveKeys, key, depth + 1);
      if (childLen > maxLen) maxLen = childLen;
    }
  }
  return maxLen;
}

function clampLongStrings(node, limit, preserveKeys, stats, currentKey = null, depth = 0) {
  if (depth > 64) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (typeof node[i] === 'string') {
        const res = truncateCodePoints(node[i], limit);
        if (res.changed) {
          node[i] = res.text;
          stats.truncated = true;
        }
      } else {
        clampLongStrings(node[i], limit, preserveKeys, stats, null, depth + 1);
      }
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      if (preserveKeys.has(key)) continue;
      if (typeof node[key] === 'string') {
        const res = truncateCodePoints(node[key], limit);
        if (res.changed) {
          node[key] = res.text;
          stats.truncated = true;
        }
      } else {
        clampLongStrings(node[key], limit, preserveKeys, stats, key, depth + 1);
      }
    }
  }
}

function buildFinalPayload(candidate, state, isPretty) {
  let out;
  if (state.truncated) {
    if (Array.isArray(candidate)) {
      out = {
        items: candidate,
        truncated: true,
        omitted: state.omitted,
        fullReportPath: state.fullReportPath,
      };
    } else if (isPlainObject(candidate)) {
      out = {
        ...candidate,
        truncated: true,
        omitted: state.omitted,
        fullReportPath: state.fullReportPath,
      };
    } else {
      out = {
        value: candidate,
        truncated: true,
        omitted: state.omitted,
        fullReportPath: state.fullReportPath,
      };
    }
  } else {
    out = candidate === undefined ? null : candidate;
  }
  const sorted = stableSortKeys(out);
  return JSON.stringify(sorted === undefined ? null : sorted, null, isPretty ? 2 : 0);
}

function pruneKeysBinarySearch(working, candidates, budget, state) {
  if (candidates.length === 0) return buildFinalPayload(working, state, false);
  const saved = candidates.map((item) => [item.key, working[item.key]]);
  const applyDropCount = (dropCount) => {
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const key = candidates[idx].key;
      if (idx < dropCount) {
        delete working[key];
      } else {
        Object.defineProperty(working, key, {
          value: saved[idx][1],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    const trialState = { ...state, omitted: state.omitted + dropCount, truncated: true };
    return buildFinalPayload(working, trialState, false);
  };

  let bestDrop = candidates.length;
  let bestJson = applyDropCount(candidates.length);
  if (Buffer.byteLength(bestJson, 'utf8') <= budget) {
    let lo = 1;
    let hi = candidates.length;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const trial = applyDropCount(mid);
      if (Buffer.byteLength(trial, 'utf8') <= budget) {
        bestDrop = mid;
        bestJson = trial;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
  }
  applyDropCount(bestDrop);
  state.omitted += bestDrop;
  state.truncated = true;
  return buildFinalPayload(working, state, false);
}

function isPathUnderAtomicKey(entryPath, atomicKeys) {
  if (!atomicKeys || atomicKeys.size === 0 || !entryPath) return false;
  for (const key of atomicKeys) {
    if (entryPath === key || entryPath.startsWith(`${key}.`) || entryPath.startsWith(`${key}[`)) {
      return true;
    }
  }
  return false;
}

function compactPayload(payload, options = {}) {
  let maxBytes = MAX_OUTPUT_BYTES;
  if (options.maxBytes !== undefined) {
    if (
      typeof options.maxBytes !== 'number' ||
      !Number.isFinite(options.maxBytes) ||
      !Number.isInteger(options.maxBytes) ||
      options.maxBytes < 64
    ) {
      throw new Error(`Invalid maxBytes option: ${options.maxBytes}`);
    }
    maxBytes = options.maxBytes;
  }

  const budget = options.trailingNewline === true ? maxBytes - 1 : maxBytes;
  const preserveKeys = options.preserveKeys instanceof Set ? options.preserveKeys : DEFAULT_PRESERVE_KEYS;
  const atomicKeys = options.atomicKeys instanceof Set
    ? options.atomicKeys
    : (Array.isArray(options.atomicKeys) ? new Set(options.atomicKeys.map(String)) : new Set());
  const protectedStringKeys = new Set([...preserveKeys, ...atomicKeys]);
  const rootDir = options.rootDir || process.cwd();

  let working = cloneAndNormalize(payload, {
    censor: options.censor !== false,
  });

  const state = {
    omitted: 0,
    truncated: false,
    fullReportPath: options.fullReportPath !== undefined ? options.fullReportPath : null,
    overflowWritten: false,
  };

  const ensureOverflowWritten = () => {
    if (!options.outPath || state.overflowWritten) return;
    const written = writeOverflowArtifact(options.outPath, payload, rootDir, options);
    state.fullReportPath = written.relativePath;
    state.overflowWritten = true;
  };

  if (options.alwaysWriteOverflow === true && options.outPath) {
    ensureOverflowWritten();
  }

  // Stage A: apply explicit top / topK array cap (skipping atomicKeys subtrees)
  const rawTop = options.top !== undefined ? options.top : options.topK;
  if (rawTop !== undefined && rawTop !== null) {
    if (
      typeof rawTop !== 'number' ||
      !Number.isFinite(rawTop) ||
      !Number.isInteger(rawTop) ||
      rawTop < 0
    ) {
      throw new Error(`Invalid top/topK option: ${rawTop}`);
    }
    if (isPlainObject(working) && atomicKeys.size > 0) {
      for (const k of Object.keys(working)) {
        if (!atomicKeys.has(k)) capArraysToTop(working[k], rawTop, state);
      }
    } else {
      capArraysToTop(working, rawTop, state);
    }
    if (state.truncated) ensureOverflowWritten();
  }

  let isPretty = options.pretty === true;
  let json = buildFinalPayload(working, state, isPretty);

  // Stage B: drop pretty indentation if over budget
  if (isPretty && Buffer.byteLength(json, 'utf8') > budget) {
    isPretty = false;
    json = buildFinalPayload(working, state, false);
  }

  // Stage C: progressively shrink largest non-atomic arrays until within budget
  while (Buffer.byteLength(json, 'utf8') > budget) {
    const arrays = [];
    collectNonEmptyArrays(working, '', arrays);
    const nonAtomic = atomicKeys.size > 0
      ? arrays.filter((a) => !isPathUnderAtomicKey(a.path, atomicKeys))
      : arrays;
    if (nonAtomic.length === 0) break;
    nonAtomic.sort((a, b) => (b.bytes - a.bytes) || compareCodeUnits(a.path, b.path));
    const target = nonAtomic[0].arr;
    const nextLen = target.length > 2 ? Math.floor(target.length / 2) : target.length - 1;
    state.omitted += target.length - nextLen;
    target.length = nextLen;
    state.truncated = true;
    ensureOverflowWritten();
    json = buildFinalPayload(working, state, false);
  }

  // Stage D: progressively clamp long string fields if still over budget (protecting atomicKeys)
  if (Buffer.byteLength(json, 'utf8') > budget) {
    let maxLen = getMaxLongStringLength(working, protectedStringKeys);
    while (Buffer.byteLength(json, 'utf8') > budget && maxLen > 32) {
      maxLen = Math.max(32, Math.floor(maxLen / 2));
      if (typeof working === 'string') {
        const res = truncateCodePoints(working, maxLen);
        if (res.changed) {
          working = res.text;
          state.truncated = true;
        }
      } else {
        clampLongStrings(working, maxLen, protectedStringKeys, state);
      }
      if (state.truncated) ensureOverflowWritten();
      json = buildFinalPayload(working, state, false);
      const nextMax = getMaxLongStringLength(working, protectedStringKeys);
      if (nextMax <= 35) break;
    }
  }

  // Stage E: prune top-level keys (largest non-meta, non-atomic first; then atomic wholesale; then meta)
  if (Buffer.byteLength(json, 'utf8') > budget && isPlainObject(working)) {
    ensureOverflowWritten();
    const nonMetaNonAtomic = Object.keys(working)
      .filter((k) => !META_KEYS.has(k) && !atomicKeys.has(k))
      .map((k) => ({
        key: k,
        bytes: Buffer.byteLength(JSON.stringify(working[k]), 'utf8'),
      }))
      .sort((a, b) => (b.bytes - a.bytes) || compareCodeUnits(a.key, b.key));

    json = pruneKeysBinarySearch(working, nonMetaNonAtomic, budget, state);

    if (Buffer.byteLength(json, 'utf8') > budget && atomicKeys.size > 0) {
      const atomicCandidates = Object.keys(working)
        .filter((k) => atomicKeys.has(k))
        .map((k) => ({
          key: k,
          bytes: Buffer.byteLength(JSON.stringify(working[k]), 'utf8'),
        }))
        .sort((a, b) => (b.bytes - a.bytes) || compareCodeUnits(a.key, b.key));
      json = pruneKeysBinarySearch(working, atomicCandidates, budget, state);
    }

    if (Buffer.byteLength(json, 'utf8') > budget) {
      const removableMeta = Object.keys(working)
        .filter((k) => k !== 'truncated' && k !== 'omitted' && k !== 'fullReportPath')
        .map((k) => ({
          key: k,
          bytes: Buffer.byteLength(JSON.stringify(working[k]), 'utf8'),
        }))
        .sort((a, b) => (b.bytes - a.bytes) || compareCodeUnits(a.key, b.key));
      json = pruneKeysBinarySearch(working, removableMeta, budget, state);
    }
  }

  if (Buffer.byteLength(json, 'utf8') > budget) {
    state.truncated = true;
    ensureOverflowWritten();
    const minimal = {
      fullReportPath: state.fullReportPath,
      omitted: state.omitted,
      truncated: true,
    };
    json = JSON.stringify(minimal);
    if (Buffer.byteLength(json, 'utf8') > budget) {
      json = JSON.stringify({ omitted: state.omitted, truncated: true });
    }
  }

  return {
    json,
    data: JSON.parse(json),
    bytes: Buffer.byteLength(json, 'utf8'),
    truncated: state.truncated,
    omitted: state.omitted,
    fullReportPath: state.fullReportPath,
  };
}

function formatCompactJson(payload, options = {}) {
  const res = compactPayload(payload, options);
  return options.trailingNewline === true ? `${res.json}\n` : res.json;
}

function emitCompactJson(payload, options = {}) {
  const res = compactPayload(payload, { ...options, trailingNewline: true });
  const output = `${res.json}\n`;
  const stream = options.stream || process.stdout;
  stream.write(output);
  return {
    ...res,
    bytes: Buffer.byteLength(output, 'utf8'),
  };
}

function resolveOutputFormat({ format, toon = false, explicitJson = false, defaultFormat = 'json' } = {}) {
  const baseFormat = parseOutputFormatFlag(undefined, defaultFormat);
  const hasExplicitFormat = format !== undefined && format !== null;
  const parsedFormat = hasExplicitFormat ? parseOutputFormatFlag(format, baseFormat) : null;
  if (explicitJson && toon) {
    throw new ToonFormatError('CONFLICTING_OUTPUT_FORMAT', 'Cannot combine --json with --toon');
  }
  if (explicitJson && parsedFormat === 'toon') {
    throw new ToonFormatError('CONFLICTING_OUTPUT_FORMAT', 'Cannot combine --json with --format toon');
  }
  if (toon && parsedFormat === 'json') {
    throw new ToonFormatError('CONFLICTING_OUTPUT_FORMAT', 'Cannot combine --toon with --format json');
  }
  if (parsedFormat !== null) return parsedFormat;
  if (toon) return 'toon';
  if (explicitJson) return 'json';
  return baseFormat;
}

function compactToonPayload(payload, options = {}) {
  let maxBytes = MAX_OUTPUT_BYTES;
  if (options.maxBytes !== undefined) {
    if (
      typeof options.maxBytes !== 'number' ||
      !Number.isFinite(options.maxBytes) ||
      !Number.isInteger(options.maxBytes) ||
      options.maxBytes < 64
    ) {
      throw new Error(`Invalid maxBytes option: ${options.maxBytes}`);
    }
    maxBytes = options.maxBytes;
  }

  const budget = options.trailingNewline === true ? maxBytes - 1 : maxBytes;
  const atomicKeys = options.atomicKeys instanceof Set
    ? options.atomicKeys
    : (Array.isArray(options.atomicKeys) ? new Set(options.atomicKeys.map(String)) : new Set());
  const rootDir = options.rootDir || process.cwd();

  const working = cloneAndNormalize(payload, {
    censor: options.censor !== false,
  });

  const state = {
    omitted: 0,
    truncated: false,
    fullReportPath: options.fullReportPath !== undefined ? options.fullReportPath : null,
    overflowWritten: false,
  };

  const ensureOverflowWritten = () => {
    if (!options.outPath || state.overflowWritten) return;
    const written = writeOverflowArtifact(options.outPath, payload, rootDir, options);
    state.fullReportPath = written.relativePath;
    state.overflowWritten = true;
  };

  if (options.alwaysWriteOverflow === true && options.outPath) {
    ensureOverflowWritten();
  }

  const rawTop = options.top !== undefined ? options.top : options.topK;
  if (rawTop !== undefined && rawTop !== null) {
    if (
      typeof rawTop !== 'number' ||
      !Number.isFinite(rawTop) ||
      !Number.isInteger(rawTop) ||
      rawTop < 0
    ) {
      throw new Error(`Invalid top/topK option: ${rawTop}`);
    }
    if (isPlainObject(working) && atomicKeys.size > 0) {
      for (const k of Object.keys(working)) {
        if (!atomicKeys.has(k)) capArraysToTop(working[k], rawTop, state);
      }
    } else {
      capArraysToTop(working, rawTop, state);
    }
    if (state.truncated) {
      ensureOverflowWritten();
      if (isPlainObject(working)) {
        working.truncated = true;
        working.omittedRows = state.omitted;
      }
    }
  }

  if (isPlainObject(working) && state.fullReportPath && !Object.hasOwn(working, 'fullReportPath')) {
    working.fullReportPath = state.fullReportPath;
  }

  const toonOptions = options.toonOptions;
  let toon = encodeToon(working, toonOptions);
  let truncated = state.truncated;
  if (Buffer.byteLength(toon, 'utf8') > budget) {
    if (options.outPath && !state.overflowWritten) {
      ensureOverflowWritten();
      if (isPlainObject(working) && state.fullReportPath) {
        working.fullReportPath = state.fullReportPath;
      }
    }
    toon = capToonPayload(working, budget, toonOptions);
    truncated = true;
  }

  return {
    toon,
    bytes: Buffer.byteLength(toon, 'utf8'),
    truncated,
    fullReportPath: state.fullReportPath,
  };
}

function emitCompactOutput(payload, options = {}) {
  const format = resolveOutputFormat({
    format: options.format,
    toon: Boolean(options.toon),
    explicitJson: Boolean(options.explicitJson),
    defaultFormat: options.defaultFormat || 'json',
  });
  if (format === 'json') {
    const res = emitCompactJson(payload, options);
    return { format: 'json', ...res };
  }
  const res = compactToonPayload(payload, { ...options, trailingNewline: true });
  const output = `${res.toon}\n`;
  const stream = options.stream || process.stdout;
  stream.write(output);
  return {
    format: 'toon',
    ...res,
    bytes: Buffer.byteLength(output, 'utf8'),
  };
}

function scrubChildEnv(env = process.env, extraEnv = null, options = {}) {
  const stripSet = new Set(SCRUBBED_ENV_UPPER);
  if (Array.isArray(options.extraStrip)) {
    for (const k of options.extraStrip) {
      if (typeof k === 'string' && k.trim()) {
        stripSet.add(k.trim().toUpperCase());
      }
    }
  }

  const out = {};
  const mergeSource = (src) => {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined || v === null) continue;
      if (stripSet.has(k.toUpperCase())) continue;
      const strVal = String(v);
      if (strVal.includes('\0')) continue;
      out[k] = strVal;
    }
  };

  mergeSource(env);
  mergeSource(extraEnv);
  return out;
}

function isChromeBinary(bin) {
  const raw = String(bin || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized).replace(/\.(?:exe|cmd|bat)$/i, '');
  if (CHROME_BINARY_NAMES.has(base) || CHROME_BASENAME_RE.test(base)) return true;
  if (
    normalized.includes('.app/contents/macos/') &&
    (base.includes('google chrome') ||
      base.includes('chromium') ||
      base.includes('microsoft edge') ||
      base.includes('brave browser'))
  ) {
    return true;
  }
  return false;
}

function hasCdpLaunchFlag(args) {
  if (!Array.isArray(args)) return false;
  for (const arg of args) {
    const s = String(arg || '');
    if (
      s === '--remote-debugging-port' ||
      s === '--remote-debugging-pipe' ||
      s.startsWith('--remote-debugging-port=') ||
      s.startsWith('--remote-debugging-pipe=')
    ) {
      return true;
    }
  }
  return false;
}

function assertSafeChromeLaunch(bin, args = []) {
  if (!isChromeBinary(bin) && !hasCdpLaunchFlag(args)) {
    return;
  }
  const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (!argList.includes('--use-mock-keychain')) {
    throw new Error(
      'Refusing Chrome/CDP launch without required keychain policy flags: --use-mock-keychain'
    );
  }
  let sawBasicStore = false;
  for (let i = 0; i < argList.length; i += 1) {
    const arg = argList[i];
    if (arg === '--password-store') {
      const nextVal = i + 1 < argList.length ? argList[i + 1] : '';
      if (nextVal !== 'basic') {
        throw new Error(
          `Refusing Chrome/CDP launch with non-basic --password-store="${nextVal}" (must be basic)`
        );
      }
      sawBasicStore = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('--password-store=')) {
      const val = arg.slice('--password-store='.length);
      if (val !== 'basic') {
        throw new Error(
          `Refusing Chrome/CDP launch with non-basic --password-store=${val} (must be basic)`
        );
      }
      sawBasicStore = true;
    }
  }
  if (!sawBasicStore) {
    throw new Error(
      'Refusing Chrome/CDP launch without required keychain policy flags: --password-store=basic'
    );
  }
}

function runSafeCli(bin, args = [], options = {}) {
  if (typeof bin !== 'string' || !bin.trim() || /[\r\n\0]/.test(bin)) {
    throw new Error('Invalid CLI binary name or path');
  }
  if (!Array.isArray(args)) {
    throw new Error('CLI args must be an array');
  }
  const cleanArgs = args.map((a) => {
    if (typeof a !== 'string' || a.includes('\0')) {
      throw new Error('CLI args must be NUL-free strings');
    }
    return a;
  });

  assertSafeChromeLaunch(bin, cleanArgs);

  if (options.enclave === true && options.networkTool === true) {
    throw new Error('Refusing network CLI invocation in --enclave offline mode');
  }

  const scrubOptions = options.enclave === true
    ? {
        ...options,
        extraStrip: [
          ...(Array.isArray(options.extraStrip) ? options.extraStrip : []),
          ...ENCLAVE_EXTRA_STRIP_ENV_KEYS,
        ],
      }
    : options;
  const scrubbedEnv = scrubChildEnv(options.env || process.env, options.extraEnv, scrubOptions);
  const hasSep = bin.includes('/') || bin.includes('\\');
  let resolvedBin = bin;

  if (!hasSep && options.resolvePath !== false) {
    const found = findExecutableOnPath(bin, scrubbedEnv);
    if (!found) {
      return {
        ok: false,
        bin,
        args: cleanArgs,
        status: null,
        signal: null,
        timedOut: false,
        notFound: true,
        stdout: '',
        stderr: '',
        error: `Executable not found on PATH: ${bin}`,
      };
    }
    resolvedBin = found;
  } else if (process.platform === 'win32' && /\.ps1$/i.test(resolvedBin)) {
    throw new Error('Refusing .ps1 direct execution without safe pwsh launcher');
  }

  try {
    const realBin = fs.realpathSync(resolvedBin);
    assertSafeChromeLaunch(realBin, cleanArgs);
  } catch (err) {
    if (err && /Chrome\/CDP launch/i.test(err.message)) {
      throw err;
    }
  }

  const rawTimeout = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(100, Number(rawTimeout) || DEFAULT_TIMEOUT_MS));

  const rawMaxBuffer = options.maxBuffer !== undefined ? options.maxBuffer : DEFAULT_MAX_BUFFER_BYTES;
  const maxBuffer = Math.min(32 * 1024 * 1024, Math.max(1024, Number(rawMaxBuffer) || DEFAULT_MAX_BUFFER_BYTES));

  const res = spawnSync(resolvedBin, cleanArgs, {
    cwd: options.cwd || process.cwd(),
    env: scrubbedEnv,
    encoding: 'utf8',
    input: options.input,
    timeout,
    maxBuffer,
    shell: false,
    windowsHide: true,
  });

  return {
    ok: !res.error && res.status === 0,
    bin: resolvedBin,
    args: cleanArgs,
    status: typeof res.status === 'number' ? res.status : null,
    signal: res.signal || null,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    notFound: Boolean(res.error && res.error.code === 'ENOENT'),
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    error: res.error ? res.error.message : null,
  };
}

module.exports = {
  MAX_OUTPUT_BYTES,
  MAX_TOON_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  SCRUBBED_ENV_KEYS,
  REQUIRED_CHROME_FLAGS,
  ToonFormatError,
  encodeToon,
  capToonPayload,
  estimateToonSavings,
  parseOutputFormatFlag,
  resolveOutputFormat,
  neutralizeControlTags,
  censorSensitiveText,
  censorValue,
  stableSortKeys,
  readJsonSafe,
  writeOverflowArtifact,
  compactPayload,
  compactToonPayload,
  formatCompactJson,
  emitCompactJson,
  emitCompactOutput,
  scrubChildEnv,
  isChromeBinary,
  assertSafeChromeLaunch,
  runSafeCli,
};
