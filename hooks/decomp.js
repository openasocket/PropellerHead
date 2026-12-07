'use strict';
// Single-Owner Decomposition & Post-Mortem Store (.propellerhead.json), DAG disjointness & cycle validator,
// Reverse Post-Mortem causal-chain sanitizer, Pre-Mortem & Invariant store, Upstream/Downstream Blast-Radius analyzer
// from .neckbeard.json architecture.flows, RainMaker cutline validator, multi-view RT-GATE-01 de-obfuscator,
// and VIBES (.ai-audit/) TRACE reader.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const { normalizePersona, personaLabel, readGuardStats } = require('./lib');
const { CREW_PIPELINE_ORDER, CREW_STORE_FILES, getRegisteredPersonas } = require('./ensemble');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('../lib/fs-safe');

const CONTEXT_BUDGET = Number(process.env.PROPELLERHEAD_CONTEXT_CHARS || 1200);
const MAX_JSONL_LINE_BYTES = 4096;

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
const CREW_POLICY_FILE = '.crew.json';

const SAFE_PATH = /^[\w.@+\/-]+$/;
const SAFE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const COMPARTMENTS = Object.freeze(['commercial', 'cmmc', 'finsec', 'hipaa']);
const REGULATED_COMPARTMENTS = new Set(['cmmc', 'finsec', 'hipaa']);

// Patterns that must always be censored from .propellerhead.json, .rainmaker-inbox.jsonl, and memory stores:
// URLs, IPv4/IPv6 addresses, emails, internal hostnames, local absolute paths (/Users/..., /home/..., C:\...), and high-confidence tokens.
const SENSITIVE_TEXT = /(?:https?:\/\/\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b|(?<![A-Za-z0-9_.+-])[\w.+-]+@[\w-]+\.[\w.-]+\b|(?<![A-Za-z0-9_-])[\w-]+\.(?:internal|corp|local|lan|intranet|home\.arpa|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b|(?<![A-Za-z0-9_.-])(?:\/(?:Users|home|private|var\/folders|Volumes|root)\/[^\s"'<>]*|~\/[^\s"'<>]+)|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>]+|-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|(?:sk|rk|pk)_live_[0-9A-Za-z]{20,})\b)/gi;

// Multi-view de-obfuscation constants (bounded CPU & memory, zero ReDoS).
const MAX_DECODE_DEPTH = 3;
const MAX_BASE64_CANDIDATES = 128;
const MAX_BASE64_DECODED_BYTES = 4096;

const INVISIBLE_CHAR_RE =
  /[\u0000\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

const BASE64_SPAN_RE = /[A-Za-z0-9+/_-]{12,}={0,2}/g;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function stripInvisibleChars(input) {
  return String(input || '').replace(INVISIBLE_CHAR_RE, '');
}

function normalizeUnicode(input) {
  return stripInvisibleChars(input)
    .normalize('NFKC')
    .replace(/[\u2215\u2044\u29F8\uFF0F]/g, '/')
    .replace(/[\u29F5\u29F9\uFE68\uFF3C]/g, '\\')
    .replace(/[\u2024\u3002\uFF0E\uFF61]/g, '.')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-');
}

function parseHexRange(str, start, len) {
  if (start + len > str.length) return -1;
  let val = 0;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(start + i);
    let nib = -1;
    if (code >= 48 && code <= 57) nib = code - 48;
    else if (code >= 97 && code <= 102) nib = code - 87;
    else if (code >= 65 && code <= 70) nib = code - 55;
    else return -1;
    val = (val << 4) | nib;
  }
  return val;
}

function collapseDoubleEscapedHexPrefixes(input) {
  const s = String(input || '');
  if (!s.includes('\\\\')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\\' && i + 2 < s.length && s[i + 1] === '\\') {
      const third = s[i + 2];
      if (
        ((third === 'u' || third === 'U') && parseHexRange(s, i + 3, 4) >= 0) ||
        ((third === 'x' || third === 'X') && parseHexRange(s, i + 3, 2) >= 0)
      ) {
        out += '\\';
        i += 2;
        continue;
      }
    }
    out += s[i];
    i += 1;
  }
  return out;
}

function decodeEscapesOnce(input, decodeControlAndSlashes) {
  const s = String(input || '');
  if (!s.includes('\\')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if ((next === 'u' || next === 'U') && i + 6 <= s.length) {
        const hi = parseHexRange(s, i + 2, 4);
        if (hi >= 0) {
          if (
            hi >= 0xd800 &&
            hi <= 0xdbff &&
            i + 12 <= s.length &&
            s[i + 6] === '\\' &&
            (s[i + 7] === 'u' || s[i + 7] === 'U')
          ) {
            const lo = parseHexRange(s, i + 8, 4);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              const cp = 0x10000 + (((hi - 0xd800) << 10) | (lo - 0xdc00));
              out += String.fromCodePoint(cp);
              i += 12;
              continue;
            }
          }
          out += String.fromCharCode(hi);
          i += 6;
          continue;
        }
      }
      if ((next === 'x' || next === 'X') && i + 4 <= s.length) {
        const byteVal = parseHexRange(s, i + 2, 2);
        if (byteVal >= 0) {
          out += String.fromCharCode(byteVal);
          i += 4;
          continue;
        }
      }
      if (next === '/') {
        out += '/';
        i += 2;
        continue;
      }
      if (decodeControlAndSlashes) {
        if (next === '\\') {
          out += '\\';
          i += 2;
          continue;
        }
        if (next === '"') {
          out += '"';
          i += 2;
          continue;
        }
        if (next === 'n') {
          out += '\n';
          i += 2;
          continue;
        }
        if (next === 'r') {
          out += '\r';
          i += 2;
          continue;
        }
        if (next === 't') {
          out += '\t';
          i += 2;
          continue;
        }
      }
    }
    out += s[i];
    i += 1;
  }
  return out;
}

function decodeJsonEscapes(input) {
  let current = stripInvisibleChars(input);
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const next = stripInvisibleChars(decodeEscapesOnce(current, true));
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodePathUnicodeEscapes(input) {
  let current = stripInvisibleChars(input);
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const pre = collapseDoubleEscapedHexPrefixes(current);
    const next = stripInvisibleChars(decodeEscapesOnce(pre, false));
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodeUrlPercentOnce(input) {
  const s = String(input || '');
  if (!s.includes('%')) return { text: s, changed: false };
  const rawBytes = Buffer.from(s, 'utf8');
  const out = [];
  let changed = false;
  let i = 0;
  while (i < rawBytes.length) {
    if (rawBytes[i] === 0x25 && i + 2 < rawBytes.length) {
      const hexStr = String.fromCharCode(rawBytes[i + 1], rawBytes[i + 2]);
      const val = parseHexRange(hexStr, 0, 2);
      if (val >= 0) {
        out.push(val);
        changed = true;
        i += 3;
        continue;
      }
    }
    out.push(rawBytes[i]);
    i += 1;
  }
  if (!changed) return { text: s, changed: false };
  return { text: Buffer.from(out).toString('utf8'), changed: true };
}

function decodeUrlPercent(input) {
  let current = String(input || '');
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const { text, changed } = decodeUrlPercentOnce(current);
    if (!changed || text === current) break;
    current = text;
  }
  return current;
}

function decodeBase64Bytes(token) {
  const trimmed = String(token || '').trim();
  if (trimmed.length < 12) return null;

  const hasStd = trimmed.includes('+') || trimmed.includes('/');
  const hasUrl = trimmed.includes('-') || trimmed.includes('_');
  if (hasStd && hasUrl) return null;

  const unpadded = trimmed.replace(/(?<!=)=+$/, '');
  const padCount = trimmed.length - unpadded.length;
  if (padCount > 2 || unpadded.includes('=')) return null;
  if (padCount > 0 && trimmed.length % 4 !== 0) return null;
  if (unpadded.length % 4 === 1) return null;

  const estimated = Math.floor((unpadded.length * 3) / 4);
  if (estimated === 0 || estimated > MAX_BASE64_DECODED_BYTES) return null;

  const stdUnpadded = hasUrl ? unpadded.replace(/-/g, '+').replace(/_/g, '/') : unpadded;
  if (!/^[A-Za-z0-9+/]+$/.test(stdUnpadded)) return null;

  const mod = stdUnpadded.length % 4;
  const padded = mod === 0 ? stdUnpadded : stdUnpadded + '='.repeat(4 - mod);
  const buf = Buffer.from(padded, 'base64');
  if (buf.length === 0 || buf.length > MAX_BASE64_DECODED_BYTES) return null;
  return buf;
}

function decodeBase64Text(token) {
  const raw = decodeBase64Bytes(token);
  if (!raw) return null;
  let text;
  try {
    text = UTF8_FATAL_DECODER.decode(raw);
  } catch {
    return null;
  }
  let total = 0;
  let printable = 0;
  let cleaned = '';
  for (const ch of text) {
    total += 1;
    const cp = ch.codePointAt(0);
    if (ch === '\t' || ch === '\n' || ch === '\r' || (cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f))) {
      printable += 1;
      cleaned += ch;
    } else if (cp === 0) {
      cleaned += ch;
    } else {
      cleaned += ' ';
    }
  }
  if (total < 7 || printable * 100 < total * 85) return null;
  return cleaned;
}

function collectBase64Subtokens(span) {
  const out = [span];
  if (!/[_\-/+]/.test(span)) return out;
  for (const delim of ['_', '-', '/']) {
    const pos = span.indexOf(delim);
    if (pos >= 0) {
      const suffix = span.slice(pos + 1);
      if (suffix.length >= 12 && !out.includes(suffix)) out.push(suffix);
    }
    for (const part of span.split(delim)) {
      if (part.length >= 12 && !out.includes(part)) out.push(part);
    }
  }
  return out;
}

function isPureBase64Line(line) {
  const t = String(line || '').trim();
  if (t.length < 8) return false;
  const unpadded = t.replace(/(?<!=)=+$/, '');
  const pad = t.length - unpadded.length;
  if (pad > 2 || !unpadded) return false;
  return /^[A-Za-z0-9+/_-]+$/.test(unpadded);
}

function extractMultilineBase64Blocks(input) {
  const s = String(input || '');
  if (!s.includes('\n')) return [];
  const blocks = [];
  let current = '';
  let runLines = 0;
  const maxChars = MAX_BASE64_DECODED_BYTES * 2;
  for (const line of s.split('\n')) {
    const trimmed = line.trim();
    if (isPureBase64Line(trimmed) && current.length + trimmed.length <= maxChars) {
      current += trimmed;
      runLines += 1;
    } else {
      if (runLines >= 2 && current.length >= 12) blocks.push(current);
      current = '';
      runLines = 0;
    }
  }
  if (runLines >= 2 && current.length >= 12) blocks.push(current);
  return blocks;
}

function extractBase64DecodedViews(input) {
  const s = String(input || '');
  const decodedViews = [];
  const seenTokens = new Set();
  const seenDecoded = new Set();

  const tryCandidate = (cand) => {
    const decoded = decodeBase64Text(cand);
    if (!decoded) return;
    const norm = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(decoded)));
    if (!norm || seenDecoded.has(norm)) return;
    seenDecoded.add(norm);
    decodedViews.push(norm);

    // One nested Base64 layer (e.g., double-encoded PAT or local path)
    if (decodedViews.length < MAX_BASE64_CANDIDATES) {
      BASE64_SPAN_RE.lastIndex = 0;
      let nm;
      while ((nm = BASE64_SPAN_RE.exec(norm)) !== null) {
        let added = false;
        for (const sub of collectBase64Subtokens(nm[0])) {
          const nested = decodeBase64Text(sub);
          if (!nested) continue;
          const nestedNorm = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(nested)));
          if (nestedNorm && !seenDecoded.has(nestedNorm)) {
            seenDecoded.add(nestedNorm);
            decodedViews.push(nestedNorm);
            added = true;
            break;
          }
        }
        if (added || decodedViews.length >= MAX_BASE64_CANDIDATES) break;
      }
      BASE64_SPAN_RE.lastIndex = 0;
    }
  };

  BASE64_SPAN_RE.lastIndex = 0;
  let m;
  while ((m = BASE64_SPAN_RE.exec(s)) !== null) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    for (const cand of collectBase64Subtokens(m[0])) {
      if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
      if (seenTokens.has(cand)) continue;
      seenTokens.add(cand);
      tryCandidate(cand);
    }
  }
  BASE64_SPAN_RE.lastIndex = 0;

  for (const block of extractMultilineBase64Blocks(s)) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    if (seenTokens.has(block)) continue;
    seenTokens.add(block);
    tryCandidate(block);
  }

  return decodedViews;
}

function buildInspectionViews(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const views = [];
  const seen = new Set();
  const pushView = (view, value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    views.push({ view, text: value });
  };

  pushView('raw', raw);

  const normalized = normalizeUnicode(raw);
  pushView('normalized', normalized);

  const pathUnescaped = normalizeUnicode(decodePathUnicodeEscapes(raw));
  pushView('json_unescaped', pathUnescaped);

  const jsonUnescaped = normalizeUnicode(decodeJsonEscapes(raw));
  pushView('json_unescaped', jsonUnescaped);

  if (jsonUnescaped.includes('%') || raw.includes('%')) {
    const urlDecoded = normalizeUnicode(decodeUrlPercent(jsonUnescaped));
    pushView('url_decoded', urlDecoded);
  }

  for (const b64View of extractBase64DecodedViews(raw)) {
    pushView('base64_decoded', b64View);
  }
  if (jsonUnescaped !== raw) {
    for (const b64View of extractBase64DecodedViews(jsonUnescaped)) {
      pushView('base64_decoded', b64View);
    }
  }

  return views;
}

function findSensitiveMatch(text) {
  const views = buildInspectionViews(text);
  for (const v of views) {
    SENSITIVE_TEXT.lastIndex = 0;
    const m = SENSITIVE_TEXT.exec(v.text);
    SENSITIVE_TEXT.lastIndex = 0;
    if (m) {
      return { match: m[0], view: v.view };
    }
  }
  return null;
}

function sanitizeText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  let s = stripInvisibleChars(value);
  // Decode unicode path escapes before scrubbing so obfuscated paths don't slip through sanitizers
  if (/\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/.test(s)) {
    const decoded = decodePathUnicodeEscapes(s);
    if (findSensitiveMatch(decoded)) s = decoded;
  }
  s = s.replace(SENSITIVE_TEXT, '[redacted]');
  // Scrub any Base64 token whose decoded payload contains sensitive text or secrets
  s = s.replace(BASE64_SPAN_RE, (tok) => {
    const dec = decodeBase64Text(tok);
    if (dec) {
      SENSITIVE_TEXT.lastIndex = 0;
      const hit = SENSITIVE_TEXT.test(normalizeUnicode(dec));
      SENSITIVE_TEXT.lastIndex = 0;
      if (hit) return '[redacted]';
    }
    return tok;
  });
  return s
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeRelPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || findSensitiveMatch(trimmed)) {
    return null;
  }
  const norm = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm.startsWith('/') || norm.startsWith('..') || !SAFE_PATH.test(norm)) return null;
  if (/(^|\/)\.env(?:\.|$)/i.test(norm)) return null;
  if (/^(?:Users|home|private|var|tmp|etc)(?:\/|$)/.test(norm)) return null;
  return norm;
}

function sanitizeBoundaryRef(rawBoundary) {
  if (typeof rawBoundary !== 'string') return '';
  const trimmed = rawBoundary.trim();
  if (!trimmed || findSensitiveMatch(trimmed)) {
    return '';
  }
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
//    have 100% disjoint `files` / `filesInScope` arrays so parallel Claude Agent Team teammates or worker subagents never collide.
// 4. Checks that a slice's `filesInScope` / `files` never overlaps its own `filesOutOfScope` forbidden paths.
// 5. Optionally checks against RainMaker's cutline items.
const ALLOWED_ISOLATION_ENV_VARS = new Set(['CREW_PORT_BASE', 'CREW_DB_PATH', 'CREW_TMP_DIR']);

function pathsOverlap(filePath, forbiddenPath) {
  const f = String(filePath || '').replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '').toLowerCase();
  const p = String(forbiddenPath || '').replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '').toLowerCase();
  if (!f || !p) return false;
  return f === p || f.startsWith(`${p}/`) || p.startsWith(`${f}/`);
}

function validateDagSlices(slices, options = {}) {
  if (!Array.isArray(slices)) {
    return {
      valid: false,
      hasCycle: false,
      cycles: [],
      missingDeps: [],
      fileCollisions: [],
      scopeOverlaps: [],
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
    const rawFiles = [
      ...(Array.isArray(s.filesInScope) ? s.filesInScope : []),
      ...(Array.isArray(s.files) ? s.files : []),
    ];
    const files = [];
    for (const f of rawFiles) {
      const clean = sanitizeRelPath(String(f)) || String(f).trim();
      if (clean && !files.includes(clean)) files.push(clean);
    }
    const filesOutOfScope = [];
    if (Array.isArray(s.filesOutOfScope)) {
      for (const f of s.filesOutOfScope) {
        const clean = sanitizeRelPath(String(f)) || String(f).trim();
        if (clean && !filesOutOfScope.includes(clean)) filesOutOfScope.push(clean);
      }
    }
    byId.set(id, {
      sliceId: id,
      files,
      filesOutOfScope,
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn.map((d) => String(d).trim()).filter(Boolean) : [],
      goal: String(s.goal || ''),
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

  // Cycle detection via iterative DFS coloring (0 = unvisited, 1 = visiting, 2 = visited)
  const state = new Map();
  const cycles = [];
  const stack = [];

  for (const startId of byId.keys()) {
    if ((state.get(startId) || 0) !== 0) continue;
    const startNode = byId.get(startId);
    state.set(startId, 1);
    stack.push(startId);
    const frames = [{ id: startId, deps: startNode ? startNode.dependsOn : [], di: 0 }];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame.di < frame.deps.length) {
        const dep = frame.deps[frame.di];
        frame.di += 1;
        if (!byId.has(dep)) continue;
        const st = state.get(dep) || 0;
        if (st === 1) {
          const idx = stack.indexOf(dep);
          cycles.push([...stack.slice(idx), dep]);
        } else if (st === 0) {
          state.set(dep, 1);
          stack.push(dep);
          const depNode = byId.get(dep);
          frames.push({ id: dep, deps: depNode ? depNode.dependsOn : [], di: 0 });
        }
      } else {
        frames.pop();
        stack.pop();
        state.set(frame.id, 2);
      }
    }
  }

  const hasCycle = cycles.length > 0;
  const depthsMap = new Map();
  const ancestors = new Map();

  for (const startId of byId.keys()) {
    if (depthsMap.has(startId)) continue;
    const visiting = new Set([startId]);
    const startNode = byId.get(startId);
    const frames = [{
      id: startId,
      deps: startNode ? startNode.dependsOn : [],
      di: 0,
      anc: new Set(),
      maxParentDepth: -1,
    }];

    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame.di < frame.deps.length) {
        const dep = frame.deps[frame.di];
        frame.di += 1;
        if (!byId.has(dep)) continue;
        frame.anc.add(dep);
        if (depthsMap.has(dep)) {
          const d = depthsMap.get(dep);
          if (d > frame.maxParentDepth) frame.maxParentDepth = d;
          const depAnc = ancestors.get(dep);
          if (depAnc) {
            for (const a of depAnc) frame.anc.add(a);
          }
        } else if (visiting.has(dep)) {
          if (0 > frame.maxParentDepth) frame.maxParentDepth = 0;
        } else {
          visiting.add(dep);
          const depNode = byId.get(dep);
          frames.push({
            id: dep,
            deps: depNode ? depNode.dependsOn : [],
            di: 0,
            anc: new Set(),
            maxParentDepth: -1,
          });
        }
      } else {
        frames.pop();
        visiting.delete(frame.id);
        ancestors.set(frame.id, frame.anc);
        const depth = frame.maxParentDepth + 1;
        depthsMap.set(frame.id, depth);
        if (frames.length > 0) {
          const parent = frames[frames.length - 1];
          if (depth > parent.maxParentDepth) parent.maxParentDepth = depth;
          for (const a of frame.anc) parent.anc.add(a);
        }
      }
    }
  }

  const depths = {};
  for (const [id, d] of depthsMap.entries()) {
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    Object.defineProperty(depths, id, {
      value: d,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const layersMap = new Map();
  for (const [id, d] of depthsMap.entries()) {
    if (!layersMap.has(d)) layersMap.set(d, []);
    layersMap.get(d).push(id);
  }
  const layers = [...layersMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ids]) => ids);

  // Check disjoint file ownership across any two slices that can execute in parallel
  const fileCollisions = [];
  const entries = [...byId.values()];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      const aAnc = ancestors.get(a.sliceId) || new Set();
      const bAnc = ancestors.get(b.sliceId) || new Set();
      const ordered = aAnc.has(b.sliceId) || bAnc.has(a.sliceId);
      const sameDepth = depthsMap.get(a.sliceId) === depthsMap.get(b.sliceId);
      if (!ordered || sameDepth) {
        const seenPairs = new Set();
        for (const f of a.files) {
          for (const bf of b.files) {
            if (pathsOverlap(f, bf)) {
              const pairKey = `${f}\0${bf}`;
              if (seenPairs.has(pairKey)) continue;
              seenPairs.add(pairKey);
              fileCollisions.push({
                sliceA: a.sliceId,
                sliceB: b.sliceId,
                file: f.toLowerCase() === bf.toLowerCase() ? f : `${f} <-> ${bf}`,
                depthA: depthsMap.get(a.sliceId),
                depthB: depthsMap.get(b.sliceId),
              });
            }
          }
        }
      }
    }
  }

  // Check that no slice lists a path in both filesInScope/files and filesOutOfScope
  const scopeOverlaps = [];
  for (const node of entries) {
    for (const f of node.files) {
      for (const forbidden of node.filesOutOfScope) {
        if (pathsOverlap(f, forbidden)) {
          scopeOverlaps.push({ sliceId: node.sliceId, file: f, forbiddenPath: forbidden });
        }
      }
    }
  }

  // Check optional RainMaker cutline compliance
  const cutlineViolations = [];
  const rawCutline = Array.isArray(options.cutline) ? options.cutline : [];
  if (rawCutline.length > 0) {
    for (const node of entries) {
      const targetText = `${node.files.join(' ')} ${node.goal} ${node.contract} ${node.module}`.toLowerCase();
      for (const rule of rawCutline) {
        const cleanRule = String(rule || '').trim();
        if (!cleanRule) continue;
        const phrase = cleanRule.toLowerCase().replace(/^(?:no|do\s+not\s+(?:build|add|include)|skip|never\s+add)\s+/i, '').trim();
        if (phrase.length >= 4 && targetText.includes(phrase)) {
          cutlineViolations.push({ sliceId: node.sliceId, cutlineItem: cleanRule });
        }
      }
    }
  }

  return {
    valid: !hasCycle && duplicateIds.length === 0 && missingDeps.length === 0 && fileCollisions.length === 0 && scopeOverlaps.length === 0 && cutlineViolations.length === 0,
    hasCycle,
    cycles,
    duplicateIds,
    missingDeps,
    fileCollisions,
    scopeOverlaps,
    cutlineViolations,
    depths,
    layers,
  };
}

function sanitizeDagSlices(slices, maxSlices = 32, env = process.env) {
  if (!Array.isArray(slices)) return [];
  const dynamicOwners = new Set(ALLOWED_OWNERS);
  try {
    for (const p of getRegisteredPersonas(env)) dynamicOwners.add(p.id);
  } catch { /* fallback to built-in 13 */ }

  const out = [];
  const seenIds = new Set();
  for (const s of slices) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    const sliceId = sanitizeText(String(s.sliceId || s.id || ''), 32).replace(/\s+/g, '-');
    if (!sliceId || seenIds.has(sliceId)) continue;
    const files = [];
    const rawFiles = [
      ...(Array.isArray(s.filesInScope) ? s.filesInScope : []),
      ...(Array.isArray(s.files) ? s.files : []),
    ];
    for (const f of rawFiles) {
      const cleanFile = sanitizeRelPath(String(f || ''));
      if (cleanFile && !files.includes(cleanFile) && files.length < 24) files.push(cleanFile);
    }
    if (files.length === 0) continue;
    const filesOutOfScope = [];
    if (Array.isArray(s.filesOutOfScope)) {
      for (const f of s.filesOutOfScope) {
        const cleanOut = sanitizeRelPath(String(f || ''));
        if (cleanOut && !filesOutOfScope.includes(cleanOut) && filesOutOfScope.length < 24) {
          filesOutOfScope.push(cleanOut);
        }
      }
    }
    const rawOwner = String(s.owner || 'neckbeard').trim().toLowerCase();
    const owner = dynamicOwners.has(rawOwner) ? rawOwner : 'neckbeard';
    const dependsOn = Array.isArray(s.dependsOn)
      ? s.dependsOn.map((d) => sanitizeText(String(d || ''), 32).replace(/\s+/g, '-')).filter((d) => d && d !== sliceId)
      : [];
    const goal = sanitizeText(String(s.goal || ''), 200);
    const doneWhenCommand = sanitizeText(String(s.doneWhenCommand || ''), 200);
    const budget = sanitizeText(String(s.budget || ''), 64);
    const reviewer = sanitizeText(String(s.reviewer || ''), 64);
    let worktreeIsolation;
    if (s.worktreeIsolation === true) {
      worktreeIsolation = true;
    } else if (Array.isArray(s.worktreeIsolation)) {
      const cleanVars = s.worktreeIsolation
        .map((v) => String(v || '').trim())
        .filter((v, idx, arr) => ALLOWED_ISOLATION_ENV_VARS.has(v) && arr.indexOf(v) === idx);
      if (cleanVars.length > 0) worktreeIsolation = cleanVars;
    }
    seenIds.add(sliceId);
    out.push({
      sliceId,
      parentTaskId: sanitizeText(String(s.parentTaskId || ''), 32),
      owner,
      module: sanitizeText(String(s.module || '(root)'), 48),
      files,
      ...(Array.isArray(s.filesInScope) ? { filesInScope: [...files] } : {}),
      ...(filesOutOfScope.length > 0 ? { filesOutOfScope } : {}),
      ...(goal ? { goal } : {}),
      ...(doneWhenCommand ? { doneWhenCommand } : {}),
      ...(budget ? { budget } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(worktreeIsolation !== undefined ? { worktreeIsolation } : {}),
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
    if (!rootMechanism || !symptomTrapRejected) continue;

    const rawClass = String(c.classification || '').trim().toLowerCase();
    const classification = ALLOWED_FAILURE_CLASSES.has(rawClass) ? rawClass : 'symptom-mask';
    const id = sanitizeText(String(c.id || `IR-${String(out.length + 1).padStart(2, '0')}`), 24);
    const variantsFound = [];
    if (Array.isArray(c.variantsFound)) {
      for (const vf of c.variantsFound) {
        const rawVf = vf && typeof vf === 'object' ? vf.file : vf;
        const cleanFile = sanitizeRelPath(String(rawVf || ''));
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
    const testFiles = Array.isArray(inv.testFiles)
      ? [...new Set(inv.testFiles.map((f) => sanitizeRelPath(String(f || ''))).filter(Boolean))].slice(0, 8)
      : [];
    out.push({
      id: sanitizeText(String(inv.id || `INV-${String(out.length + 1).padStart(2, '0')}`), 24),
      module: sanitizeText(String(inv.module || '(root)'), 48),
      rule,
      ...(testFile ? { testFile } : {}),
      ...(testFiles.length > 0 ? { testFiles } : {}),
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
  const rawComp = String(cfg.compartment || '').trim().toLowerCase();
  const compartment = COMPARTMENTS.includes(rawComp) ? rawComp : undefined;
  const rawEnclave = typeof cfg.enclaveId === 'string' && SAFE_SLUG_RE.test(cfg.enclaveId.trim())
    ? cfg.enclaveId.trim()
    : undefined;
  const rawTeam = typeof cfg.teamSlug === 'string' && SAFE_SLUG_RE.test(cfg.teamSlug.trim())
    ? cfg.teamSlug.trim()
    : undefined;

  return {
    shared: cfg.shared !== false,
    persona,
    ...(compartment ? { compartment } : {}),
    ...(rawEnclave ? { enclaveId: rawEnclave } : {}),
    ...(rawTeam ? { teamSlug: rawTeam } : {}),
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
  const sens = findSensitiveMatch(raw);
  if (sens) {
    const viewNote = sens.view !== 'raw' ? ` [${sens.view}]` : '';
    return `sensitive value, secret, or absolute path/URL${viewNote} in .propellerhead.json. Store only repo-relative file paths, closed classification tags, and sanitized contracts/invariants`;
  }
  // Also inspect parsed string values directly (catches any valid JSON escape sequence parsed by JSON.parse)
  const serializedParsed = JSON.stringify(parsed);
  if (serializedParsed !== raw) {
    const parsedSens = findSensitiveMatch(serializedParsed);
    if (parsedSens) {
      const viewNote = parsedSens.view !== 'raw' ? ` [${parsedSens.view}]` : '';
      return `sensitive value, secret, or absolute path/URL${viewNote} in .propellerhead.json. Store only repo-relative file paths, closed classification tags, and sanitized contracts/invariants`;
    }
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
    if (dagCheck.scopeOverlaps && dagCheck.scopeOverlaps.length > 0) {
      const o = dagCheck.scopeOverlaps[0];
      return `filesInScope/filesOutOfScope overlap in .propellerhead.json dagSlices: ${o.sliceId} includes forbidden path "${o.file}" (matches "${o.forbiddenPath}")`;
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

// Validates any Crew store JSON or JSONL (.rainmaker-inbox.jsonl) against secrets, URLs, hostnames,
// IPs, emails, absolute local paths (raw, unicode-escaped, URL-encoded, Base64), and JSONL <4096B LF-only rules.
function checkCrewStoreJson(rawText, fileName = '') {
  const s = String(rawText || '').trim();
  if (!s) return 'empty crew store file';
  if (/(?:^|[\\/])\.propellerhead\.json$/.test(String(fileName))) {
    return checkPropellerheadJson(s);
  }
  const sens = findSensitiveMatch(s);
  if (sens) {
    const viewNote = sens.view !== 'raw' ? ` [${sens.view}]` : '';
    return `contains a secret, URL, internal hostname, IP address, email, or absolute local path${viewNote}`;
  }
  if (String(fileName).endsWith('.jsonl')) {
    if (String(rawText || '').includes('\r')) {
      return 'JSONL file must use LF-only line endings (CR/CRLF forbidden)';
    }
    const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const lineBytes = Buffer.byteLength(lines[i], 'utf8');
      if (lineBytes >= MAX_JSONL_LINE_BYTES) {
        return `JSONL line ${i + 1} exceeds strict < ${MAX_JSONL_LINE_BYTES} UTF-8 byte limit (${lineBytes} bytes)`;
      }
      let row;
      try { row = JSON.parse(lines[i]); } catch { return `invalid JSONL on line ${i + 1}`; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return `line ${i + 1} must be a JSON object`;
      if (findSensitiveMatch(JSON.stringify(row))) {
        return `line ${i + 1} contains a secret, URL, internal hostname, IP address, email, or absolute local path`;
      }
    }
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(s); } catch { return 'invalid JSON'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'root must be a JSON object';
  if (findSensitiveMatch(JSON.stringify(parsed))) {
    return 'contains a secret, URL, internal hostname, IP address, email, or absolute local path';
  }
  return null;
}

function readCrewPolicy(root = process.cwd()) {
  const fp = path.join(root, CREW_POLICY_FILE);
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch { /* ignore */ }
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
    compartment: patch.compartment !== undefined ? patch.compartment : existing.compartment,
    enclaveId: patch.enclaveId !== undefined ? patch.enclaveId : existing.enclaveId,
    teamSlug: patch.teamSlug !== undefined ? patch.teamSlug : existing.teamSlug,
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
function computeBlastRadius(root = process.cwd(), targetModuleOrFile = '', preloadedNb = null) {
  let nb = null;
  if (preloadedNb && typeof preloadedNb === 'object' && !Array.isArray(preloadedNb)) {
    nb = preloadedNb;
  } else {
    try {
      const resolvedRoot = path.resolve(root || process.cwd());
      const nbPath = path.join(resolvedRoot, '.neckbeard.json');
      assertNoAncestorSymlinks(resolvedRoot, 'root directory');
      const nbStat = assertNotSymlinkIfExists(nbPath, '.neckbeard.json');
      if (nbStat && nbStat.isFile()) {
        nb = JSON.parse(readRegularFileBounded(nbPath, 2 * 1024 * 1024, '.neckbeard.json', resolvedRoot));
      }
    } catch { /* ignore */ }
  }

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

// Reads sibling Crew Universe stores (built-in 12 + any dynamically registered personas) plus .rainmaker-inbox.jsonl.
function readCrewPeerStores(root = process.cwd(), env = process.env) {
  const peers = {};
  const peerFiles = { ...CREW_PEER_FILES };
  try {
    for (const p of getRegisteredPersonas(env)) {
      if (p.id !== 'propellerhead' && p.storeFile) {
        peerFiles[p.id] = p.storeFile;
      }
    }
  } catch { /* fallback */ }

  for (const [key, relFile] of Object.entries(peerFiles)) {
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

function formatCrewContext(root = process.cwd(), env = process.env) {
  const { peers, inboxPending } = readCrewPeerStores(root, env);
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
  // Surface any dynamically registered 14th..Nth peers (e.g., DomainCraft packs)
  const coreKeys = new Set(CREW_PIPELINE_ORDER);
  for (const [key, data] of Object.entries(peers)) {
    if (coreKeys.has(key)) continue;
    const status = sanitizeText(String((data && (data.status || data.activeOutcome)) || 'armed'), 24);
    parts.push(`${key}: ${status}`);
  }
  if (parts.length === 0) return '';
  return `Crew Peers [active] ${parts.join(' | ')}`;
}

// Appends a strictly censored (<4096B, LF-only) finding/variant-cluster/hazard from PropellerHead to .rainmaker-inbox.jsonl.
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
  const line = JSON.stringify(record).replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(line, 'utf8') >= MAX_JSONL_LINE_BYTES) {
    throw new Error(`Inbox record exceeds strict < ${MAX_JSONL_LINE_BYTES} UTF-8 byte limit`);
  }
  const fp = path.join(root, RAINMAKER_INBOX_FILE);
  fs.appendFileSync(fp, line + '\n', 'utf8');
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
      const status = check.valid
        ? `conflict-free (${check.layers.length} depth layer(s))`
        : `CONFLICT (${check.fileCollisions.length} file collision(s)${check.scopeOverlaps && check.scopeOverlaps.length ? `, ${check.scopeOverlaps.length} scope overlap(s)` : ''})`;
      lines.push(`Forward DAG [${cfg.dagSlices.length} slice(s) · ${status}]: ${cfg.dagSlices.slice(0, 4).map((s) => `${s.sliceId}(${s.files.join(',')})`).join(' -> ')}`);
    }
    if (cfg.causalChains.length > 0 || cfg.invariants.length > 0 || cfg.premortems.length > 0) {
      const banned = cfg.causalChains.slice(0, 2).map((c) => `${c.id}: ${c.symptomTrapRejected}`).join(' | ');
      lines.push(`Post-Mortem & Invariants [${cfg.invariants.length} invariant(s) · ${cfg.causalChains.length} post-mortem chain(s) · ${cfg.premortems.length} pre-mortem(s)]${banned ? ` · Banned traps: ${banned}` : ''}`);
    }
  } else {
    lines.push('PropellerHead Store: uninitialized (/propellerhead slice|invariant|decomp|postmortem)');
  }

  const blast = computeBlastRadius(root);
  if (blast.flows.length > 0 || blast.upstreamEntryPoints.length > 0) {
    const flowStr = blast.flows.slice(0, 5).join(',');
    const entryStr = blast.upstreamEntryPoints.slice(0, 3).join(',');
    lines.push(`Topology Seam Map${blast.load ? ` [load: ${blast.load}]` : ''}${entryStr ? ` ingress:${entryStr}` : ''}${flowStr ? ` | flows:${flowStr}` : ''}`);
  }

  if (options.includeCrew !== false) {
    const crewLine = formatCrewContext(root, env);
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
  CREW_POLICY_FILE,
  MAX_JSONL_LINE_BYTES,
  SAFE_SLUG_RE,
  COMPARTMENTS,
  REGULATED_COMPARTMENTS,
  SENSITIVE_TEXT,
  stripInvisibleChars,
  normalizeUnicode,
  decodeJsonEscapes,
  decodePathUnicodeEscapes,
  decodeUrlPercent,
  decodeBase64Text,
  extractBase64DecodedViews,
  buildInspectionViews,
  findSensitiveMatch,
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
  readCrewPolicy,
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
