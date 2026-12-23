'use strict';

// Structural sibling-variant discovery (ast-grep `sg` via shell-free runSafeCli
// with deterministic pure-Node fallback) and static `--symptom-traps` scanner for
// downstream symptom masks and PRE-03 worktree/concurrency hazards, capped <= 8 KiB.

const fs = require('fs');
const path = require('path');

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
const {
  MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  neutralizeControlTags,
  censorValue,
  encodeToon,
  readJsonSafe,
  writeOverflowArtifact,
  compactPayload,
  compactToonPayload,
  parseOutputFormatFlag,
  resolveOutputFormat,
  runSafeCli,
} = require('./compact');
const {
  ALLOWED_FAILURE_CLASSES,
  stripInvisibleChars,
  sanitizeText,
  sanitizeRelPath,
  findSensitiveMatch,
  computeBlastRadius,
} = require('../hooks/decomp');
const { findExecutableOnPath } = require('../hooks/tooling');

const SCHEMA_VERSION = 'propellerhead.variant-scan.v1';
const TOOL_ID = 'propellerhead-variant-scan';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 1500;
const MAX_PATTERN_CHARS = 512;
const MAX_MATCHES_PER_FILE = 40;
const CLI_BATCH_SIZE = 100;
const CLI_TIMEOUT_MS = 10000;

const DEV_PORTS = Object.freeze(['1420', '3000', '5173']);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.local',
  '.maestro',
  '.ai-audit',
  '.propellerhead-graph',
  'rustygraphify-out',
  '.sloptimize',
  '.crew',
  'target',
  'vendor',
  '.next',
  '.turbo',
  '__pycache__',
]);

const CODE_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.rs',
  '.rb',
  '.sh',
  '.bash',
  '.zsh',
  '.java',
  '.kt',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
]);

const HASH_COMMENT_EXTENSIONS = new Set(['.py', '.sh', '.bash', '.zsh', '.rb']);
const JS_LIKE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);
const REGEX_PREFIX_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
]);
const LANG_RE = /^[A-Za-z0-9_][A-Za-z0-9_+#.-]{0,31}$/;
const MAX_AST_WILDCARDS = 6;

const SYMPTOM_TRAP_RULES = Object.freeze([
  Object.freeze({
    id: 'SYMPTOM_EMPTY_CATCH',
    classification: 'symptom-mask',
    severity: 'high',
    hazardId: 'PRE-02',
    message: 'Empty or swallowed catch/except block masks upstream invariant failures',
  }),
  Object.freeze({
    id: 'PRE03_HARDCODED_DEV_PORT',
    classification: 'state-race',
    severity: 'high',
    hazardId: 'PRE-03',
    message: 'Hardcoded dev port (:1420/:3000/:5173) without CREW_PORT_BASE worktree isolation',
  }),
  Object.freeze({
    id: 'PRE03_SHARED_TMP_PATH',
    classification: 'state-race',
    severity: 'high',
    hazardId: 'PRE-03',
    message: 'Shared /tmp path literal without CREW_TMP_DIR or CREW_DB_PATH isolation',
  }),
  Object.freeze({
    id: 'PRE03_MATH_RANDOM_TEMP',
    classification: 'state-race',
    severity: 'high',
    hazardId: 'PRE-03',
    message: 'Non-cryptographic Math random call in temp/artifact path generation',
  }),
]);

// Constructed dynamically so static policy audits for literal Math random calls never false-positive.
const MATH_RANDOM_CALL_RE = new RegExp('\\bMath' + '\\.random\\s*\\(', 'g');

const JS_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^()\r\n]{0,128}\)\s*)?\{\s*\}/g;
const JS_SWALLOWED_PROMISE_CATCH_RE =
  /\.catch\s*\(\s*(?:(?:\([^()\r\n]{0,128}\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|undefined|null|void\s+0)|function\s*(?:[A-Za-z_$][\w$]*)?\s*\([^()\r\n]{0,128}\)\s*\{\s*\})\s*\)/g;
const PY_EMPTY_EXCEPT_RE = /^[ \t]*except\b[^\r\n]*:[ \t]*(?:\r?\n[ \t]+pass\b|[ \t]+pass\b)/gm;

const HARDCODED_PORT_COLON_RE = /:(1420|3000|5173)\b/g;
const HARDCODED_PORT_ASSIGN_RE = /\b(?:port|PORT|listen)\s*(?:=|:|\()\s*['"]?(1420|3000|5173)\b['"]?/g;
const SHARED_TMP_PATH_RE = /(['"`])\/tmp\/[^'"`\r\n]*\1/g;
const SHARED_TMP_PATH_JOIN_RE = /\bpath\.(?:join|resolve)\s*\(\s*(['"`])\/tmp\1/g;
const SHARED_TMP_URI_RE = /(['"`])(?:sqlite:\/\/|file:)\/tmp\/[^'"`\r\n]*\1/gi;
const SHARED_OS_TMP_JOIN_RE = /\bos\.path\.join\s*\(\s*(['"`])\/tmp\1/g;
const TEMP_CONTEXT_RE = /\b(?:tmp|temp|file|path|dir|sqlite|db|lock|cache|artifact|write|open|mkdtemp|unlink)\b/i;

function makeVariantError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function wrapFsError(err, fallbackCode = 'VARIANT_SYMLINK_REJECTED') {
  if (err && typeof err.code === 'string' && err.code.startsWith('VARIANT_')) {
    return err;
  }
  const msg = String((err && err.message) || err || 'Filesystem safety failure');
  if (/symlink|ELOOP/i.test(msg)) {
    return makeVariantError('VARIANT_SYMLINK_REJECTED', msg);
  }
  if (/oversized|exceeds/i.test(msg)) {
    return makeVariantError('VARIANT_FILE_TOO_LARGE', msg);
  }
  if (/escaping|traversal|outside/i.test(msg)) {
    return makeVariantError('VARIANT_PATH_TRAVERSAL', msg);
  }
  return makeVariantError(fallbackCode, msg);
}

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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

function normalizeRepoRelPath(rawPath, rootDir) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;

  const resolvedRoot = path.resolve(rootDir || process.cwd());
  let relCandidate = trimmed;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const abs = path.resolve(trimmed);
    const rel = path.relative(resolvedRoot, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    relCandidate = rel;
  }

  const posix = relCandidate.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!posix || posix === '.' || posix.startsWith('/') || posix === '..' || posix.startsWith('../')) {
    return null;
  }
  if (posix.split('/').some((seg) => seg === '.' || seg === '..')) {
    return null;
  }
  return sanitizeRelPath(posix) || posix;
}

function sanitizeExcerpt(rawLine, maxLen = 160) {
  let cleaned = neutralizeControlTags(stripInvisibleChars(String(rawLine || '')))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (findSensitiveMatch(cleaned)) {
    cleaned = neutralizeControlTags(sanitizeText(cleaned, Math.max(cleaned.length, maxLen)));
  }
  if (cleaned.length > maxLen) {
    return `${cleaned.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
  }
  return cleaned;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineNumber(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function hasWindowMatch(lines, lineNo, radius, pattern) {
  const startIdx = Math.max(0, lineNo - 1 - radius);
  const endIdx = Math.min(lines.length - 1, lineNo - 1 + radius);
  for (let i = startIdx; i <= endIdx; i += 1) {
    if (pattern.test(lines[i])) return true;
  }
  return false;
}

/**
 * Single-pass linear-time comment & optional string masker preserving exact
 * character offsets and newline positions so match offsets map 1:1 to lines.
 */
function maskSourceForScan(source, ext = '.js', options = {}) {
  const src = String(source ?? '');
  const maskStrings = options.maskStrings === true;
  const extLower = String(ext || '').toLowerCase();
  const isHashLang = HASH_COMMENT_EXTENSIONS.has(extLower);
  const isJsLike = JS_LIKE_EXTENSIONS.has(extLower);
  const isPy = extLower === '.py';
  const chars = new Array(src.length);

  let state = 'code'; // 'code' | 'sq' | 'dq' | 'tsq' | 'tdq' | 'bt' | 'line' | 'block' | 'regex' | 'regex_class'
  let lastSigToken = 'expr_start'; // 'expr_start' | 'value'
  const templateStack = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (state === 'code') {
      if (/\s/.test(ch)) {
        chars[i] = ch;
        i += 1;
        continue;
      }
      if (isHashLang && ch === '#') {
        state = 'line';
        chars[i] = ' ';
        i += 1;
        continue;
      }
      if (!isHashLang && ch === '/' && next === '/') {
        state = 'line';
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        continue;
      }
      if (!isHashLang && ch === '/' && next === '*') {
        state = 'block';
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        continue;
      }
      if (isJsLike && ch === '/' && next !== '/' && next !== '*' && lastSigToken === 'expr_start') {
        state = 'regex';
        chars[i] = '/';
        i += 1;
        continue;
      }
      if (isPy && src.startsWith("'''", i)) {
        state = 'tsq';
        chars[i] = "'";
        chars[i + 1] = "'";
        chars[i + 2] = "'";
        i += 3;
        continue;
      }
      if (isPy && src.startsWith('"""', i)) {
        state = 'tdq';
        chars[i] = '"';
        chars[i + 1] = '"';
        chars[i + 2] = '"';
        i += 3;
        continue;
      }
      if (ch === "'") {
        state = 'sq';
        chars[i] = ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = 'dq';
        chars[i] = ch;
        i += 1;
        continue;
      }
      if (ch === '`' && !isHashLang) {
        state = 'bt';
        chars[i] = ch;
        i += 1;
        continue;
      }

      if (isJsLike && templateStack.length > 0) {
        if (ch === '{') {
          templateStack[templateStack.length - 1].braceDepth += 1;
        } else if (ch === '}') {
          const top = templateStack[templateStack.length - 1];
          top.braceDepth -= 1;
          if (top.braceDepth < 0) {
            templateStack.pop();
            state = 'bt';
            chars[i] = ch;
            i += 1;
            continue;
          }
        }
      }

      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) {
          end += 1;
        }
        for (let k = i; k < end; k += 1) {
          chars[k] = src[k];
        }
        const ident = src.slice(i, end);
        lastSigToken = REGEX_PREFIX_KEYWORDS.has(ident) ? 'expr_start' : 'value';
        i = end;
        continue;
      }

      if (/[0-9]/.test(ch)) {
        let end = i + 1;
        while (end < src.length && /[0-9A-Za-z_]/.test(src[end])) {
          end += 1;
        }
        for (let k = i; k < end; k += 1) {
          chars[k] = src[k];
        }
        lastSigToken = 'value';
        i = end;
        continue;
      }

      if (REGEX_PREFIX_PUNCT.has(ch) || ch === '}') {
        lastSigToken = 'expr_start';
      } else if (ch === ')' || ch === ']') {
        lastSigToken = 'value';
      }
      chars[i] = ch;
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        chars[i] = ch;
      } else {
        chars[i] = ' ';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        continue;
      }
      chars[i] = ch === '\n' || ch === '\r' ? ch : ' ';
      i += 1;
      continue;
    }

    if (state === 'regex' || state === 'regex_class') {
      if (ch === '\\' && i + 1 < src.length) {
        if (src[i + 1] === '\n' || src[i + 1] === '\r') {
          state = 'code';
          lastSigToken = 'expr_start';
          chars[i] = ' ';
          chars[i + 1] = src[i + 1];
        } else if (maskStrings) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
        } else {
          chars[i] = ch;
          chars[i + 1] = next;
        }
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        lastSigToken = 'expr_start';
        chars[i] = ch;
        i += 1;
        continue;
      }
      if (state === 'regex') {
        if (ch === '[') {
          state = 'regex_class';
          chars[i] = maskStrings ? ' ' : ch;
          i += 1;
          continue;
        }
        if (ch === '/') {
          state = 'code';
          lastSigToken = 'value';
          chars[i] = '/';
          i += 1;
          continue;
        }
      } else if (ch === ']') {
        state = 'regex';
        chars[i] = maskStrings ? ' ' : ch;
        i += 1;
        continue;
      }
      chars[i] = maskStrings ? ' ' : ch;
      i += 1;
      continue;
    }

    if (state === 'tsq' || state === 'tdq') {
      const delim = state === 'tsq' ? "'''" : '"""';
      if (src.startsWith(delim, i)) {
        state = 'code';
        lastSigToken = 'value';
        chars[i] = delim[0];
        chars[i + 1] = delim[1];
        chars[i + 2] = delim[2];
        i += 3;
        continue;
      }
      if (ch === '\\' && i + 1 < src.length) {
        if (maskStrings) {
          chars[i] = ' ';
          chars[i + 1] = src[i + 1] === '\n' || src[i + 1] === '\r' ? src[i + 1] : ' ';
        } else {
          chars[i] = ch;
          chars[i + 1] = next;
        }
        i += 2;
        continue;
      }
      chars[i] = maskStrings ? (ch === '\n' || ch === '\r' ? ch : ' ') : ch;
      i += 1;
      continue;
    }

    // Inside single-line string ('sq', 'dq') or template literal ('bt')
    if (ch === '\\' && i + 1 < src.length) {
      if (maskStrings) {
        chars[i] = ' ';
        chars[i + 1] = src[i + 1] === '\n' || src[i + 1] === '\r' ? src[i + 1] : ' ';
      } else {
        chars[i] = ch;
        chars[i + 1] = next;
      }
      i += 2;
      continue;
    }

    if ((state === 'sq' || state === 'dq') && (ch === '\n' || ch === '\r')) {
      state = 'code';
      lastSigToken = 'expr_start';
      chars[i] = ch;
      i += 1;
      continue;
    }

    if (state === 'bt' && isJsLike && ch === '$' && next === '{') {
      chars[i] = '$';
      chars[i + 1] = '{';
      templateStack.push({ braceDepth: 0 });
      state = 'code';
      lastSigToken = 'expr_start';
      i += 2;
      continue;
    }

    if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"') || (state === 'bt' && ch === '`')) {
      state = 'code';
      lastSigToken = 'value';
      chars[i] = ch;
      i += 1;
      continue;
    }

    if (maskStrings) {
      chars[i] = ch === '\n' || ch === '\r' ? ch : ' ';
    } else {
      chars[i] = ch;
    }
    i += 1;
  }

  return chars.join('');
}

function readQuantifierAt(expr, idx) {
  if (idx >= expr.length) return null;
  const ch = expr[idx];
  if (ch === '+' || ch === '*') {
    return { repeating: true, unbounded: true, nextIndex: idx + 1 };
  }
  if (ch === '?') {
    return { repeating: false, unbounded: false, nextIndex: idx + 1 };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(expr.slice(idx));
    if (m) {
      const min = Number(m[1]);
      const maxStr = m[2];
      const unbounded = maxStr === '';
      const max = maxStr === undefined ? min : (unbounded ? Infinity : Number(maxStr));
      return {
        repeating: max > 1,
        unbounded: unbounded || max >= 20,
        nextIndex: idx + m[0].length,
      };
    }
  }
  return null;
}

function assertSafeRegexPattern(rawExpr, flags = '') {
  if (typeof rawExpr !== 'string' || !rawExpr.trim()) {
    throw makeVariantError('VARIANT_INVALID_PATTERN', 'Search pattern/regex must be a non-empty string');
  }
  if (/[\r\n\0]/.test(rawExpr)) {
    throw makeVariantError('VARIANT_INVALID_PATTERN', 'Regex pattern must not contain NUL or newline control chars');
  }
  if (rawExpr.length > MAX_PATTERN_CHARS) {
    throw makeVariantError(
      'VARIANT_UNSAFE_REGEX',
      `Regex pattern exceeds maximum length (${MAX_PATTERN_CHARS} chars)`
    );
  }
  if (/\\[1-9]/.test(rawExpr) || /\(\?[=!<]/.test(rawExpr)) {
    throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing backreference or lookaround in regex pattern');
  }

  const parenStack = [];
  let inCharClass = false;
  let wildcardQuantifiers = 0;
  let lastWildKind = null;
  const markParenQuantifiers = (q) => {
    if (q && q.repeating && parenStack.length > 0) {
      for (const frame of parenStack) {
        frame.hasQuantifier = true;
      }
    }
  };

  for (let i = 0; i < rawExpr.length; i += 1) {
    const ch = rawExpr[i];
    if (ch === '\\') {
      const esc = i + 1 < rawExpr.length ? rawExpr[i + 1] : '';
      i += 1;
      if (!inCharClass && /[sSwWdD]/.test(esc)) {
        const q = readQuantifierAt(rawExpr, i + 1);
        markParenQuantifiers(q);
        if (q && q.unbounded) {
          wildcardQuantifiers += 1;
          const kind = esc.toLowerCase();
          if (lastWildKind === kind || lastWildKind === 'dot') {
            throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing adjacent overlapping unbounded quantifiers in regex');
          }
          lastWildKind = kind;
          i = q.nextIndex - 1;
          continue;
        }
      }
      lastWildKind = null;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        const q = readQuantifierAt(rawExpr, i + 1);
        markParenQuantifiers(q);
        if (q && q.unbounded) {
          wildcardQuantifiers += 1;
        }
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      lastWildKind = null;
      continue;
    }
    if (ch === '(') {
      parenStack.push({ hasQuantifier: false, hasAlt: false });
      lastWildKind = null;
      continue;
    }
    if (ch === '|' && parenStack.length > 0) {
      parenStack[parenStack.length - 1].hasAlt = true;
      lastWildKind = null;
      continue;
    }
    if (ch === ')' && parenStack.length > 0) {
      const frame = parenStack.pop();
      lastWildKind = null;
      const q = readQuantifierAt(rawExpr, i + 1);
      if (q) {
        if (q.repeating && (frame.hasQuantifier || frame.hasAlt)) {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing potentially catastrophic nested/alternating quantifier regex');
        }
        if (frame.hasQuantifier || q.repeating) {
          for (const parent of parenStack) {
            parent.hasQuantifier = true;
          }
        }
      } else if (frame.hasQuantifier) {
        for (const parent of parenStack) {
          parent.hasQuantifier = true;
        }
      }
      continue;
    }
    if (ch === '.') {
      const q = readQuantifierAt(rawExpr, i + 1);
      markParenQuantifiers(q);
      if (q && q.unbounded) {
        wildcardQuantifiers += 1;
        if (lastWildKind !== null) {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing adjacent overlapping unbounded quantifiers in regex');
        }
        lastWildKind = 'dot';
        i = q.nextIndex - 1;
        continue;
      }
      lastWildKind = null;
      continue;
    }
    if ((ch === '+' || ch === '*' || ch === '{') && parenStack.length > 0) {
      const q = readQuantifierAt(rawExpr, i);
      markParenQuantifiers(q);
    }
    lastWildKind = null;
  }

  if (wildcardQuantifiers > 3) {
    throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing excessive unbounded wildcard quantifiers in regex');
  }

  try {
    return new RegExp(rawExpr, flags);
  } catch (err) {
    throw makeVariantError('VARIANT_INVALID_PATTERN', `Invalid regex pattern: ${err.message}`);
  }
}

function escapeRegExpLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileAstPatternToRegex(pattern, options = {}) {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    throw makeVariantError('VARIANT_INVALID_PATTERN', 'AST pattern must be a non-empty string');
  }
  if (pattern.length > MAX_PATTERN_CHARS || pattern.includes('\0')) {
    throw makeVariantError(
      'VARIANT_INVALID_PATTERN',
      `AST pattern must be NUL-free and <= ${MAX_PATTERN_CHARS} chars`
    );
  }

  const parts = [];
  let i = 0;
  let lastTokenKind = 'none'; // 'none' | 'word' | 'punct' | 'wildcard'
  let wildcardCount = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (/\s/.test(ch)) {
      while (i < pattern.length && /\s/.test(pattern[i])) i += 1;
      if (i < pattern.length) {
        const nextCh = pattern[i];
        const nextIsWord = /[A-Za-z0-9_$]/.test(nextCh);
        if (lastTokenKind === 'word' && nextIsWord) {
          parts.push('\\s+');
        } else if (lastTokenKind !== 'none') {
          parts.push('\\s*');
        }
      }
      continue;
    }

    if (ch === '$') {
      if (pattern.startsWith('$$$', i)) {
        if (lastTokenKind === 'wildcard') {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing adjacent AST metavariables without a literal separator');
        }
        wildcardCount += 1;
        if (wildcardCount > MAX_AST_WILDCARDS) {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', `AST pattern exceeds maximum ${MAX_AST_WILDCARDS} metavariables`);
        }
        let end = i + 3;
        while (end < pattern.length && /[A-Za-z0-9_]/.test(pattern[end])) end += 1;
        parts.push('[\\s\\S]{0,240}?');
        lastTokenKind = 'wildcard';
        i = end;
        continue;
      }
      if (pattern.startsWith('$$', i)) {
        if (lastTokenKind === 'wildcard') {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing adjacent AST metavariables without a literal separator');
        }
        wildcardCount += 1;
        if (wildcardCount > MAX_AST_WILDCARDS) {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', `AST pattern exceeds maximum ${MAX_AST_WILDCARDS} metavariables`);
        }
        let end = i + 2;
        while (end < pattern.length && /[A-Za-z0-9_]/.test(pattern[end])) end += 1;
        parts.push('[^;\\r\\n]{1,160}?');
        lastTokenKind = 'wildcard';
        i = end;
        continue;
      }
      if (i + 1 < pattern.length && /[A-Za-z_]/.test(pattern[i + 1])) {
        if (lastTokenKind === 'wildcard') {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', 'Refusing adjacent AST metavariables without a literal separator');
        }
        wildcardCount += 1;
        if (wildcardCount > MAX_AST_WILDCARDS) {
          throw makeVariantError('VARIANT_UNSAFE_REGEX', `AST pattern exceeds maximum ${MAX_AST_WILDCARDS} metavariables`);
        }
        let end = i + 2;
        while (end < pattern.length && /[A-Za-z0-9_]/.test(pattern[end])) end += 1;
        parts.push('[^,;)\\r\\n]{1,120}?');
        lastTokenKind = 'wildcard';
        i = end;
        continue;
      }
    }

    if (/[(){}[\],.;:=]/.test(ch)) {
      // Allow optional whitespace around structural punctuation
      if (parts.length > 0 && parts[parts.length - 1] === '\\s+') {
        parts[parts.length - 1] = '\\s*';
      }
      if (ch === '}' && parts.length > 0 && parts[parts.length - 1] === '\\{') {
        parts.push('\\s*');
      }
      parts.push(escapeRegExpLiteral(ch));
      lastTokenKind = 'punct';
      i += 1;
      continue;
    }

    if (/[A-Za-z0-9_]/.test(ch)) {
      let end = i + 1;
      while (end < pattern.length && /[A-Za-z0-9_]/.test(pattern[end])) end += 1;
      const ident = pattern.slice(i, end);
      const prefix = lastTokenKind === 'none' || lastTokenKind === 'wildcard' ? '\\b' : '';
      const suffix = end === pattern.length || !/[A-Za-z0-9_]/.test(pattern[end]) ? '\\b' : '';
      parts.push(`${prefix}${escapeRegExpLiteral(ident)}${suffix}`);
      lastTokenKind = 'word';
      i = end;
      continue;
    }

    parts.push(escapeRegExpLiteral(ch));
    lastTokenKind = 'punct';
    i += 1;
  }

  // Collapse consecutive \s* tokens
  const collapsed = [];
  for (const p of parts) {
    if (p === '\\s*' && collapsed[collapsed.length - 1] === '\\s*') continue;
    collapsed.push(p);
  }
  if (collapsed.length === 0) {
    throw makeVariantError('VARIANT_INVALID_PATTERN', 'AST pattern produced empty matcher');
  }
  const flags = options.ignoreCase === true ? 'gi' : 'g';
  return new RegExp(collapsed.join(''), flags);
}

function loadNeckbeardFlows(rootDir, target = '') {
  const nbPath = path.join(rootDir, '.neckbeard.json');
  let nbStat;
  try {
    assertNoAncestorSymlinks(nbPath, '.neckbeard.json', rootDir);
    nbStat = assertNotSymlinkIfExists(nbPath, '.neckbeard.json');
  } catch (err) {
    throw wrapFsError(err, 'VARIANT_SYMLINK_REJECTED');
  }

  if (!nbStat) {
    return {
      present: false,
      flows: [],
      flowModules: [],
      blast: null,
    };
  }

  if (!nbStat.isFile()) {
    throw makeVariantError('VARIANT_INVALID_CONFIG', '.neckbeard.json exists but is not a regular file');
  }

  let nb;
  try {
    nb = readJsonSafe(nbPath, {
      maxBytes: DEFAULT_MAX_READ_BYTES,
      label: '.neckbeard.json',
      stopDir: rootDir,
    });
  } catch (err) {
    throw wrapFsError(err, 'VARIANT_INVALID_CONFIG');
  }

  const rawFlows = nb.architecture && Array.isArray(nb.architecture.flows) ? nb.architecture.flows : [];
  const flows = [];
  const moduleSet = new Set();

  for (const flow of rawFlows) {
    const s = String(flow || '').trim();
    if (!s) continue;
    flows.push(s);
    const parts = s.split('->').map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (part !== '(external)' && part !== '(internal)') {
        moduleSet.add(part);
      }
    }
  }

  const blast = computeBlastRadius(rootDir, target || '', nb);
  return {
    present: true,
    flows,
    flowModules: Array.from(moduleSet).sort(compareCodeUnits),
    blast,
  };
}

function fileMatchesFlowModule(relPosix, flowModules) {
  if (!flowModules || flowModules.size === 0) return true;
  const mod = moduleNameForRelPath(relPosix);
  if (flowModules.has(mod)) return true;
  for (const fm of flowModules) {
    if (fm === '(root)' && !relPosix.includes('/')) return true;
    if (fm !== '(root)' && (relPosix === fm || relPosix.startsWith(`${fm}/`))) return true;
  }
  return false;
}

function collectScopedFiles(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  let rootStat;
  try {
    assertNoAncestorSymlinks(resolvedRoot, 'root directory');
    rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  } catch (err) {
    throw wrapFsError(err, 'VARIANT_SYMLINK_REJECTED');
  }
  if (!rootStat || !rootStat.isDirectory()) {
    throw makeVariantError('VARIANT_INVALID_ROOT', `Invalid root directory: ${resolvedRoot}`);
  }

  const maxFiles = options.maxFiles !== undefined ? options.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_WALK_DEPTH;
  const deadline = options.deadline || createDeadline(options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  const explicitPaths = Array.isArray(options.paths) ? options.paths : [];
  const activeFlowModules = options.activeFlowModules instanceof Set ? options.activeFlowModules : null;
  const seenRel = new Set();
  const visitedDirs = new Set();
  const rootKey = dirInodeKey(rootStat);
  if (rootKey) visitedDirs.add(rootKey);
  const files = [];
  let symlinksSkipped = 0;
  let timedOut = false;

  const pushFile = (absPath) => {
    if (isLockfilePath(absPath) || isMinifiedFilename(absPath)) return;
    const rel = normalizeRepoRelPath(absPath, resolvedRoot);
    if (!rel || seenRel.has(rel)) return;
    if (activeFlowModules && activeFlowModules.size > 0 && !fileMatchesFlowModule(rel, activeFlowModules)) {
      return;
    }
    seenRel.add(rel);
    files.push({
      rel,
      abs: absPath,
      ext: path.extname(rel).toLowerCase(),
      module: moduleNameForRelPath(rel),
    });
  };

  const walkDir = (dirAbs, baseDepth = 0) => {
    const stack = [{ dir: dirAbs, depth: baseDepth }];
    while (stack.length > 0 && files.length < maxFiles) {
      if (deadline.isExpired()) {
        timedOut = true;
        break;
      }
      const { dir: curDir, depth } = stack.pop();
      if (depth > maxDepth) continue;
      let entries;
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => compareCodeUnits(a.name, b.name));
      for (const entry of entries) {
        if (deadline.isExpired()) {
          timedOut = true;
          break;
        }
        const childAbs = path.join(curDir, entry.name);
        if (entry.isSymbolicLink()) {
          symlinksSkipped += 1;
          continue;
        }
        let st;
        try {
          st = fs.lstatSync(childAbs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          symlinksSkipped += 1;
          continue;
        }
        if (st.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name) || depth + 1 > maxDepth) continue;
          const key = dirInodeKey(st);
          if (key && visitedDirs.has(key)) continue;
          if (key) visitedDirs.add(key);
          stack.push({ dir: childAbs, depth: depth + 1 });
          continue;
        }
        if (!st.isFile()) continue;
        if (isLockfilePath(entry.name) || isMinifiedFilename(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) continue;
        pushFile(childAbs);
        if (files.length >= maxFiles) break;
      }
    }
  };

  if (explicitPaths.length > 0) {
    for (const rawTarget of explicitPaths) {
      if (deadline.isExpired()) {
        timedOut = true;
        break;
      }
      if (typeof rawTarget !== 'string' || !rawTarget.trim() || /[\r\n\0]/.test(rawTarget)) {
        throw makeVariantError('VARIANT_INVALID_PATH', `Invalid target path: ${String(rawTarget)}`);
      }
      const absTarget = path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : path.resolve(resolvedRoot, rawTarget);
      const relCheck = path.relative(resolvedRoot, absTarget);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw makeVariantError('VARIANT_PATH_TRAVERSAL', `Refusing path outside root: ${rawTarget}`);
      }
      let targetStat;
      try {
        assertNoAncestorSymlinks(absTarget, rawTarget, resolvedRoot);
        targetStat = assertNotSymlinkIfExists(absTarget, rawTarget);
      } catch (err) {
        throw wrapFsError(err, 'VARIANT_SYMLINK_REJECTED');
      }
      if (!targetStat) {
        throw makeVariantError('VARIANT_PATH_MISSING', `Target path does not exist: ${rawTarget}`);
      }
      if (targetStat.isDirectory()) {
        const tKey = dirInodeKey(targetStat);
        if (tKey) visitedDirs.add(tKey);
        walkDir(absTarget, 0);
      } else if (targetStat.isFile()) {
        pushFile(absTarget);
      } else {
        throw makeVariantError('VARIANT_INVALID_PATH', `Refusing non-regular file target: ${rawTarget}`);
      }
    }
  } else {
    walkDir(resolvedRoot, 0);
  }

  files.sort((a, b) => compareCodeUnits(a.rel, b.rel));
  return { files, symlinksSkipped, timedOut };
}

function parseAstGrepJsonOutput(stdoutText) {
  const raw = String(stdoutText || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Expected JSON array from ast-grep');
    }
    return parsed;
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}

function runAstGrepCli(pattern, files, options = {}) {
  if (options.noCli === true) {
    return { used: false, status: 'disabled', bin: null, matches: [] };
  }
  if (options.ignoreCase === true) {
    return { used: false, status: 'skipped-ignore-case', bin: null, matches: [] };
  }

  const env = options.env || process.env;
  const candidateBins = [
    findExecutableOnPath('ast-grep', env),
    findExecutableOnPath('sg', env),
  ].filter((bin, idx, arr) => Boolean(bin) && arr.indexOf(bin) === idx);
  if (candidateBins.length === 0) {
    return { used: false, status: 'not-installed', bin: null, matches: [] };
  }

  let langOpt = '';
  if (options.lang !== undefined && options.lang !== null && String(options.lang).trim() !== '') {
    langOpt = String(options.lang).trim();
    if (!LANG_RE.test(langOpt)) {
      throw makeVariantError('VARIANT_INVALID_CLI', `Invalid --lang value: ${langOpt}`);
    }
  }

  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  const allowedByRel = new Map();
  for (const f of files) {
    allowedByRel.set(f.rel, f);
  }

  if (files.length === 0) {
    return { used: true, status: 'ok', bin: path.basename(candidateBins[0]), matches: [] };
  }

  let lastFailure = null;
  for (const binPath of candidateBins) {
    const collected = [];
    let binFailed = false;

    for (let offset = 0; offset < files.length; offset += CLI_BATCH_SIZE) {
      const batch = files.slice(offset, offset + CLI_BATCH_SIZE);
      const args = [`--pattern=${pattern}`, '--json'];
      if (langOpt) {
        args.push(`--lang=${langOpt}`);
      }
      args.push('--', ...batch.map((f) => f.rel));

      const res = runSafeCli(binPath, args, {
        cwd: resolvedRoot,
        env,
        enclave: options.enclave === true,
        networkTool: false,
        timeoutMs: options.timeoutMs || CLI_TIMEOUT_MS,
        resolvePath: false,
      });

      if (!res.ok) {
        lastFailure = {
          used: false,
          status: 'fallback',
          bin: path.basename(binPath),
          cliError: sanitizeExcerpt(res.error || res.stderr || `exit ${res.status}`, 120),
          matches: [],
        };
        binFailed = true;
        break;
      }

      let items;
      try {
        items = parseAstGrepJsonOutput(res.stdout);
      } catch (err) {
        lastFailure = {
          used: false,
          status: 'fallback',
          bin: path.basename(binPath),
          cliError: sanitizeExcerpt(err.message, 120),
          matches: [],
        };
        binFailed = true;
        break;
      }

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const rawFile = item.file || item.path || '';
        const rel = normalizeRepoRelPath(String(rawFile), resolvedRoot);
        if (!rel || !allowedByRel.has(rel)) continue;
        const zeroLine =
          item.range &&
          item.range.start &&
          Number.isInteger(item.range.start.line) &&
          item.range.start.line >= 0
            ? item.range.start.line + 1
            : null;
        const lineNo =
          zeroLine !== null
            ? zeroLine
            : Number.isInteger(item.line) && item.line > 0
              ? item.line
              : 1;
        const rawText = item.lines || item.text || item.excerpt || '';
        const firstLine = String(rawText).split(/\r?\n/)[0] || '';
        collected.push({
          file: rel,
          line: lineNo,
          excerpt: sanitizeExcerpt(firstLine),
          ruleId: 'AST_PATTERN_MATCH',
          engine: 'ast-grep',
          score: 100,
        });
      }
    }

    if (!binFailed) {
      return {
        used: true,
        status: 'ok',
        bin: path.basename(binPath),
        matches: collected,
      };
    }
  }

  return lastFailure || { used: false, status: 'fallback', bin: null, matches: [] };
}

function scanFilePatternOrRegex(fileEntry, sourceText, matcher, options = {}) {
  const masked = maskSourceForScan(sourceText, fileEntry.ext, { maskStrings: false });
  const lineStarts = buildLineStarts(sourceText);
  const rawLines = sourceText.split(/\r?\n/);
  const matches = [];
  const seenLine = new Set();

  matcher.lastIndex = 0;
  let m;
  while ((m = matcher.exec(masked)) !== null) {
    if (m[0].length === 0) {
      matcher.lastIndex += 1;
      continue;
    }
    const lineNo = offsetToLineNumber(lineStarts, m.index);
    if (!seenLine.has(lineNo)) {
      seenLine.add(lineNo);
      const rawLine = rawLines[lineNo - 1] !== undefined ? rawLines[lineNo - 1] : m[0];
      matches.push({
        file: fileEntry.rel,
        line: lineNo,
        excerpt: sanitizeExcerpt(rawLine),
        ruleId: options.ruleId || 'VARIANT_PATTERN_MATCH',
        engine: 'node-fallback',
        score: options.baseScore || 80,
      });
      if (matches.length >= MAX_MATCHES_PER_FILE) break;
    }
  }
  matcher.lastIndex = 0;
  return matches;
}

function collectRegexLineMatches(maskedText, rawLines, lineStarts, regex, handler) {
  regex.lastIndex = 0;
  let m;
  let count = 0;
  while ((m = regex.exec(maskedText)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    const lineNo = offsetToLineNumber(lineStarts, m.index);
    const rawLine = rawLines[lineNo - 1] !== undefined ? rawLines[lineNo - 1] : m[0];
    handler(lineNo, rawLine, m);
    count += 1;
    if (count >= MAX_MATCHES_PER_FILE * 4) break;
  }
  regex.lastIndex = 0;
}

function scanFileSymptomTraps(fileEntry, sourceText) {
  const ext = fileEntry.ext;
  const rawLines = sourceText.split(/\r?\n/);
  const lineStarts = buildLineStarts(sourceText);

  const commentMasked = maskSourceForScan(sourceText, ext, { maskStrings: false });
  const commentLines = commentMasked.split(/\r?\n/);
  const fullMasked = maskSourceForScan(sourceText, ext, { maskStrings: true });

  const findings = [];
  const seenKey = new Set();

  const pushFinding = (ruleMeta, lineNo, rawLine, score, detail, severityOverride = null) => {
    const key = `${ruleMeta.id}\0${lineNo}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    findings.push({
      file: fileEntry.rel,
      line: lineNo,
      excerpt: sanitizeExcerpt(rawLine),
      ruleId: ruleMeta.id,
      classification: ALLOWED_FAILURE_CLASSES.has(ruleMeta.classification)
        ? ruleMeta.classification
        : 'symptom-mask',
      severity: severityOverride || ruleMeta.severity,
      hazardId: ruleMeta.hazardId,
      message: ruleMeta.message,
      ...(detail ? { detail } : {}),
      engine: 'node-static',
      score,
    });
  };

  // Rule 1: Empty / swallowed catch or except blocks
  const emptyCatchMeta = SYMPTOM_TRAP_RULES[0];
  if (ext === '.py') {
    collectRegexLineMatches(fullMasked, rawLines, lineStarts, PY_EMPTY_EXCEPT_RE, (lineNo, rawLine) => {
      pushFinding(emptyCatchMeta, lineNo, rawLine, 95, 'python except/pass');
    });
  } else {
    collectRegexLineMatches(fullMasked, rawLines, lineStarts, JS_EMPTY_CATCH_RE, (lineNo, rawLine) => {
      pushFinding(emptyCatchMeta, lineNo, rawLine, 95, 'empty catch {}');
    });
    collectRegexLineMatches(
      fullMasked,
      rawLines,
      lineStarts,
      JS_SWALLOWED_PROMISE_CATCH_RE,
      (lineNo, rawLine) => {
        pushFinding(emptyCatchMeta, lineNo, rawLine, 92, 'swallowed promise .catch()');
      }
    );
  }

  // Rule 2: Hardcoded dev ports (:1420, :3000, :5173) without CREW_PORT_BASE
  const devPortMeta = SYMPTOM_TRAP_RULES[1];
  const recordPortMatch = (lineNo, rawLine, m) => {
    if (hasWindowMatch(commentLines, lineNo, 2, /\bCREW_PORT_BASE\b/)) return;
    pushFinding(devPortMeta, lineNo, rawLine, 90, `port ${m[1]}`);
  };
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, HARDCODED_PORT_COLON_RE, recordPortMatch);
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, HARDCODED_PORT_ASSIGN_RE, recordPortMatch);

  // Rule 3: Shared /tmp DB or artifact paths without CREW_TMP_DIR / CREW_DB_PATH
  const sharedTmpMeta = SYMPTOM_TRAP_RULES[2];
  const recordTmpMatch = (lineNo, rawLine) => {
    if (hasWindowMatch(commentLines, lineNo, 2, /\b(?:CREW_TMP_DIR|CREW_DB_PATH)\b/)) return;
    pushFinding(sharedTmpMeta, lineNo, rawLine, 90, 'unisolated /tmp path');
  };
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, SHARED_TMP_PATH_RE, recordTmpMatch);
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, SHARED_TMP_PATH_JOIN_RE, recordTmpMatch);
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, SHARED_TMP_URI_RE, recordTmpMatch);
  collectRegexLineMatches(commentMasked, rawLines, lineStarts, SHARED_OS_TMP_JOIN_RE, recordTmpMatch);

  // Rule 4: Non-cryptographic Math random calls (elevated when near temp/file/DB context)
  const mathRandMeta = SYMPTOM_TRAP_RULES[3];
  collectRegexLineMatches(fullMasked, rawLines, lineStarts, MATH_RANDOM_CALL_RE, (lineNo, rawLine) => {
    const hasTempCtx = hasWindowMatch(commentLines, lineNo, 2, TEMP_CONTEXT_RE);
    pushFinding(
      mathRandMeta,
      lineNo,
      rawLine,
      hasTempCtx ? 88 : 70,
      hasTempCtx ? 'temp/artifact context' : 'non-crypto prng',
      hasTempCtx ? 'high' : 'medium'
    );
  });

  return findings;
}

function enrichAndRankFindings(rawFindings, filesByRel, blast) {
  const blastSet = new Set();
  if (blast) {
    if (blast.targetModule && blast.targetModule !== '(all)') blastSet.add(blast.targetModule);
    for (const m of blast.upstreamModules || []) blastSet.add(m);
    for (const m of blast.downstreamBlastRadius || []) blastSet.add(m);
  }

  const deduped = new Map();
  for (const item of rawFindings) {
    const fileInfo = filesByRel.get(item.file);
    const mod = fileInfo ? fileInfo.module : moduleNameForRelPath(item.file);
    const inBlastRadius = blastSet.has(mod);
    const score = (Number(item.score) || 50) + (inBlastRadius ? 15 : 0);
    const key = `${item.file}\0${item.line}\0${item.ruleId}`;
    if (deduped.has(key)) continue;
    deduped.set(key, {
      file: item.file,
      line: item.line,
      excerpt: item.excerpt,
      module: mod,
      score,
      engine: item.engine,
      ruleId: item.ruleId,
      ...(inBlastRadius ? { inBlastRadius: true } : {}),
      ...(item.classification ? { classification: item.classification } : {}),
      ...(item.severity ? { severity: item.severity } : {}),
      ...(item.hazardId ? { hazardId: item.hazardId } : {}),
      ...(item.message ? { message: item.message } : {}),
      ...(item.detail ? { detail: item.detail } : {}),
    });
  }

  const ranked = Array.from(deduped.values());
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const fCmp = compareCodeUnits(a.file, b.file);
    if (fCmp !== 0) return fCmp;
    if (a.line !== b.line) return a.line - b.line;
    return compareCodeUnits(a.ruleId, b.ruleId);
  });
  return ranked;
}

function deriveCausalChainVariants(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    const clean = sanitizeRelPath(f.file) || f.file;
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function scanVariants(options = {}) {
  const outputFormat = resolveOutputFormat({
    format: options.format,
    toon: Boolean(options.toon),
    explicitJson: Boolean(options.explicitJson),
  });
  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  let rootStat;
  try {
    assertNoAncestorSymlinks(resolvedRoot, 'root directory');
    rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  } catch (err) {
    throw wrapFsError(err, 'VARIANT_SYMLINK_REJECTED');
  }
  if (!rootStat || !rootStat.isDirectory()) {
    throw makeVariantError('VARIANT_INVALID_ROOT', `Invalid root directory: ${resolvedRoot}`);
  }

  const enclave = options.enclave === true;
  const noCli = options.noCli === true;
  const flowsOnly = options.flows === true;
  const target = typeof options.target === 'string' ? options.target.trim() : '';
  const pattern = typeof options.pattern === 'string' ? options.pattern.trim() : '';
  const regexExpr = typeof options.regex === 'string' ? options.regex.trim() : '';
  const explicitSymptomTraps = options.symptomTraps === true;

  if (pattern && regexExpr) {
    throw makeVariantError('VARIANT_INVALID_CLI', 'Specify either --pattern or --regex, not both');
  }

  const symptomTraps = explicitSymptomTraps || (!pattern && !regexExpr);
  const mode =
    (pattern || regexExpr) && explicitSymptomTraps
      ? 'hybrid'
      : pattern
        ? 'pattern'
        : regexExpr
          ? 'regex'
          : 'symptom-traps';

  const limitRaw = options.limit !== undefined ? options.limit : DEFAULT_LIMIT;
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_LIMIT) {
    throw makeVariantError('VARIANT_INVALID_LIMIT', `Invalid --limit '${limitRaw}' (expected 1..${MAX_LIMIT})`);
  }
  const limit = limitRaw;

  const maxBytes = options.maxBytes !== undefined ? options.maxBytes : MAX_OUTPUT_BYTES;
  const maxFileBytes = options.maxFileBytes !== undefined ? options.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes !== undefined ? options.maxTotalBytes : DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles !== undefined ? options.maxFiles : DEFAULT_MAX_FILES;
  const deadline = createDeadline(options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);

  let compiledRegex = null;
  if (regexExpr) {
    compiledRegex = assertSafeRegexPattern(regexExpr, options.ignoreCase === true ? 'gi' : 'g');
  }
  let compiledAstFallback = null;
  if (pattern) {
    compiledAstFallback = compileAstPatternToRegex(pattern, { ignoreCase: options.ignoreCase === true });
  }

  if (options.lang !== undefined && options.lang !== null && String(options.lang).trim() !== '') {
    const trimmedLang = String(options.lang).trim();
    if (!LANG_RE.test(trimmedLang)) {
      throw makeVariantError('VARIANT_INVALID_CLI', `Invalid --lang value: ${trimmedLang}`);
    }
  }

  const flowInfo = loadNeckbeardFlows(resolvedRoot, target);
  let activeFlowModules = null;
  let flowsScoped = false;
  if (flowsOnly || target) {
    const scopeSet = new Set();
    if (flowsOnly) {
      for (const m of flowInfo.flowModules) scopeSet.add(m);
    } else if (target && flowInfo.blast) {
      if (flowInfo.blast.targetModule && flowInfo.blast.targetModule !== '(all)') {
        scopeSet.add(flowInfo.blast.targetModule);
      }
      for (const m of flowInfo.blast.upstreamModules || []) scopeSet.add(m);
      for (const m of flowInfo.blast.downstreamBlastRadius || []) scopeSet.add(m);
    }
    if (scopeSet.size > 0) {
      activeFlowModules = scopeSet;
      flowsScoped = true;
    }
  }

  const { files, symlinksSkipped, timedOut: walkTimedOut } = collectScopedFiles(resolvedRoot, {
    paths: options.paths,
    maxFiles,
    maxDepth: options.maxDepth,
    deadline,
    activeFlowModules,
  });

  const filesByRel = new Map();
  for (const f of files) {
    filesByRel.set(f.rel, f);
  }

  const rawFindings = [];
  let astGrepMeta = { used: false, status: pattern ? 'not-run' : 'unused', bin: null };
  let engine = symptomTraps && !pattern && !regexExpr ? 'node-static' : 'node-fallback';

  if (pattern && !walkTimedOut && !deadline.isExpired()) {
    astGrepMeta = runAstGrepCli(pattern, files, {
      rootDir: resolvedRoot,
      noCli,
      enclave,
      lang: options.lang,
      ignoreCase: options.ignoreCase === true,
      env: options.env,
      timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : deadline.remainingMs(),
    });
    if (astGrepMeta.used) {
      engine = symptomTraps ? 'ast-grep+node-static' : 'ast-grep';
      for (const m of astGrepMeta.matches) {
        rawFindings.push(m);
      }
    }
  }

  const needFileReads = symptomTraps || Boolean(regexExpr) || (Boolean(pattern) && !astGrepMeta.used);
  let filesRead = 0;
  let filesSkippedOversized = 0;
  let filesSkippedBinary = 0;
  let filesSkippedMinified = 0;
  let totalBytesRead = 0;
  let timedOut = Boolean(walkTimedOut);

  if (needFileReads) {
    for (const fileEntry of files) {
      if (deadline.isExpired()) {
        timedOut = true;
        break;
      }
      if (totalBytesRead >= maxTotalBytes) {
        break;
      }
      let rawBuf;
      try {
        rawBuf = readRegularFileBytesBounded(fileEntry.abs, maxFileBytes, 'source file', resolvedRoot);
      } catch (err) {
        const wrapped = wrapFsError(err, 'VARIANT_READ_ERROR');
        if (wrapped.code === 'VARIANT_FILE_TOO_LARGE') {
          filesSkippedOversized += 1;
          continue;
        }
        throw wrapped;
      }
      totalBytesRead += rawBuf.length;
      if (isBinaryBuffer(rawBuf)) {
        filesSkippedBinary += 1;
        continue;
      }
      const sourceText = rawBuf.toString('utf8');
      if (isMinifiedText(sourceText)) {
        filesSkippedMinified += 1;
        continue;
      }
      filesRead += 1;

      if (pattern && !astGrepMeta.used && compiledAstFallback) {
        const patMatches = scanFilePatternOrRegex(fileEntry, sourceText, compiledAstFallback, {
          ruleId: 'AST_PATTERN_FALLBACK',
          baseScore: 85,
        });
        for (const m of patMatches) rawFindings.push(m);
      }

      if (regexExpr && compiledRegex) {
        const regMatches = scanFilePatternOrRegex(fileEntry, sourceText, compiledRegex, {
          ruleId: 'REGEX_PATTERN_MATCH',
          baseScore: 80,
        });
        for (const m of regMatches) rawFindings.push(m);
      }

      if (symptomTraps) {
        const trapMatches = scanFileSymptomTraps(fileEntry, sourceText);
        for (const m of trapMatches) rawFindings.push(m);
      }
    }
  } else {
    filesRead = files.length;
  }

  const ranked = enrichAndRankFindings(rawFindings, filesByRel, flowInfo.blast);
  const totalMatches = ranked.length;
  const topFindings = ranked.slice(0, limit);
  const allCausalVariants = deriveCausalChainVariants(ranked);

  const summary = {
    mode,
    engine,
    filesScanned: files.length,
    filesRead,
    ...(filesSkippedOversized > 0 ? { filesSkippedOversized } : {}),
    ...(filesSkippedBinary > 0 ? { filesSkippedBinary } : {}),
    ...(filesSkippedMinified > 0 ? { filesSkippedMinified } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    symlinksSkipped,
    flowsScoped,
    totalMatches,
    returned: topFindings.length,
    variantMultiplier: allCausalVariants.length,
    enclave,
    noCli,
  };

  const rawReport = {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    enclave,
    networkUsed: false,
    mode,
    engine,
    ...(pattern ? { pattern } : {}),
    ...(regexExpr ? { regex: regexExpr } : {}),
    astGrep: {
      used: astGrepMeta.used,
      status: astGrepMeta.status,
      ...(astGrepMeta.bin ? { bin: astGrepMeta.bin } : {}),
      ...(astGrepMeta.cliError ? { cliError: astGrepMeta.cliError } : {}),
    },
    neckbeardFlows: {
      present: flowInfo.present,
      flowCount: flowInfo.flows.length,
      flowsScoped,
      ...(flowInfo.blast && flowInfo.blast.targetModule !== '(all)'
        ? {
            targetModule: flowInfo.blast.targetModule,
            downstreamBlastRadius: flowInfo.blast.downstreamBlastRadius,
          }
        : {}),
    },
    summary,
    causalChainVariants: allCausalVariants,
    variantsFound: ranked,
  };

  let overflowResult = null;
  if (options.outPath) {
    overflowResult = writeOverflowArtifact(options.outPath, rawReport, resolvedRoot, {
      prefix: 'variant-scan',
      allowOutsideRoot: options.allowOutsideRoot === true,
    });
  }

  const fullReportPath = overflowResult ? overflowResult.relativePath : null;
  const candidateVariants = topFindings.map((item) => ({ ...item }));
  const compactOpts = {
    maxBytes,
    rootDir: resolvedRoot,
    fullReportPath,
    trailingNewline: true,
    preserveKeys: new Set(['fullReportPath', 'schema', 'toolId', 'mode', 'engine']),
  };

  const makeCandidate = (variants) => {
    const causalVariants = deriveCausalChainVariants(variants);
    const omittedCount = Math.max(0, totalMatches - variants.length);
    const isTruncated = omittedCount > 0;
    return {
      ok: true,
      schema: SCHEMA_VERSION,
      toolId: TOOL_ID,
      enclave,
      networkUsed: false,
      mode,
      engine,
      ...(pattern ? { pattern } : {}),
      ...(regexExpr ? { regex: regexExpr } : {}),
      summary: {
        ...summary,
        returned: variants.length,
      },
      causalChainVariants: causalVariants,
      variantsFound: variants,
      ...(isTruncated ? { truncated: true, omitted: omittedCount } : {}),
      ...(fullReportPath ? { fullReportPath } : {}),
    };
  };

  if (outputFormat === 'toon') {
    const fitsToonMaxBytes = (count) => {
      const slice = count === candidateVariants.length ? candidateVariants : candidateVariants.slice(0, count);
      const censored = censorValue(makeCandidate(slice));
      return Buffer.byteLength(`${encodeToon(censored)}\n`, 'utf8') <= maxBytes;
    };
    if (candidateVariants.length > 0 && !fitsToonMaxBytes(candidateVariants.length)) {
      let lo = 0;
      let hi = candidateVariants.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (fitsToonMaxBytes(mid)) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      candidateVariants.length = best;
    }

    const finalCandidate = makeCandidate(candidateVariants);
    const toonRes = compactToonPayload(finalCandidate, {
      maxBytes,
      rootDir: resolvedRoot,
      fullReportPath,
      trailingNewline: true,
    });
    const isTruncated = Boolean(finalCandidate.truncated || toonRes.truncated);
    const reportedOmitted = isTruncated
      ? Math.max(0, totalMatches - candidateVariants.length)
      : 0;

    return {
      rawReport,
      format: 'toon',
      compact: finalCandidate,
      toon: toonRes.toon,
      output: toonRes.toon,
      bytes: Buffer.byteLength(`${toonRes.toon}\n`, 'utf8'),
      truncated: isTruncated,
      omitted: reportedOmitted,
      fullReportPath: toonRes.fullReportPath,
    };
  }

  const fitsMaxBytes = (count) => {
    const slice = count === candidateVariants.length ? candidateVariants : candidateVariants.slice(0, count);
    return Buffer.byteLength(`${JSON.stringify(makeCandidate(slice))}\n`, 'utf8') <= maxBytes;
  };
  if (candidateVariants.length > 0 && !fitsMaxBytes(candidateVariants.length)) {
    let lo = 0;
    let hi = candidateVariants.length - 1;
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
    candidateVariants.length = best;
  }

  let compacted = compactPayload(makeCandidate(candidateVariants), compactOpts);
  if (Array.isArray(compacted.data.variantsFound) && compacted.data.variantsFound.length < candidateVariants.length) {
    candidateVariants.length = compacted.data.variantsFound.length;
    compacted = compactPayload(makeCandidate(candidateVariants), compactOpts);
  }

  const finalJson = compacted.json;
  const reportedOmitted = typeof compacted.data.omitted === 'number'
    ? compacted.data.omitted
    : Math.max(0, totalMatches - candidateVariants.length);

  return {
    rawReport,
    format: 'json',
    compact: compacted.data,
    json: finalJson,
    output: finalJson,
    bytes: Buffer.byteLength(`${finalJson}\n`, 'utf8'),
    truncated: Boolean(compacted.data.truncated),
    omitted: compacted.data.truncated ? reportedOmitted : 0,
    fullReportPath: compacted.fullReportPath,
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    paths: [],
    pattern: '',
    regex: '',
    symptomTraps: false,
    rootDir: process.cwd(),
    flows: false,
    target: '',
    lang: '',
    limit: DEFAULT_LIMIT,
    ignoreCase: false,
    noCli: false,
    enclave: false,
    failOnFindings: false,
    outPath: null,
    format: 'json',
    explicitJson: false,
    toon: false,
    json: true,
    help: false,
  };
  let rawFormat = undefined;

  const takeValue = (args, idx, inlineVal, flag) => {
    if (inlineVal !== null) return { val: inlineVal, nextIndex: idx };
    if (idx + 1 >= args.length) {
      throw makeVariantError('VARIANT_INVALID_CLI', `Missing value for ${flag}`);
    }
    return { val: args[idx + 1], nextIndex: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        opts.paths.push(String(argv[j]));
      }
      break;
    }

    if (!raw.startsWith('-')) {
      opts.paths.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '-h' || flag === '--help') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.help = true;
      continue;
    }
    if (flag === '--symptom-traps') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.symptomTraps = true;
      continue;
    }
    if (flag === '--flows') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.flows = true;
      continue;
    }
    if (flag === '--ignore-case' || flag === '-i') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.ignoreCase = true;
      continue;
    }
    if (flag === '--no-cli') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.noCli = true;
      continue;
    }
    if (flag === '--enclave') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.enclave = true;
      continue;
    }
    if (flag === '--fail-on-findings') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.failOnFindings = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.explicitJson = true;
      continue;
    }
    if (flag === '--toon') {
      if (inlineVal !== null) throw makeVariantError('VARIANT_INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.toon = true;
      continue;
    }
    if (flag === '--format') {
      const res = takeValue(argv, i, inlineVal, flag);
      rawFormat = parseOutputFormatFlag(res.val);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--pattern') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.pattern = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--regex') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.regex = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--target') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.target = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--lang') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.lang = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--limit') {
      const res = takeValue(argv, i, inlineVal, flag);
      const parsed = Number(res.val);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        throw makeVariantError(
          'VARIANT_INVALID_LIMIT',
          `Invalid --limit '${res.val}' (expected 1..${MAX_LIMIT})`
        );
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
    if (flag === '--timeout-ms') {
      const res = takeValue(argv, i, inlineVal, flag);
      const parsed = Number(res.val);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 120000) {
        throw makeVariantError('VARIANT_INVALID_CLI', `Invalid --timeout-ms '${res.val}' (expected 1..120000)`);
      }
      opts.timeoutMs = parsed;
      i = res.nextIndex;
      continue;
    }

    throw makeVariantError('VARIANT_INVALID_CLI', `Unknown CLI flag: ${raw}`);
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
    toolId: TOOL_ID,
    usage:
      'node engine/variant-scan.js [paths...] [--pattern <ast-pattern> | --regex <expr>] [--symptom-traps] [--root <dir>] [--flows] [--target <modOrFile>] [--lang <lang>] [--limit <k>] [--ignore-case] [--no-cli] [--enclave] [--fail-on-findings] [--out <path>] [--format <json|toon>|--toon|--json]',
    defaults: {
      limit: DEFAULT_LIMIT,
      maxLimit: MAX_LIMIT,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      devPorts: DEV_PORTS,
      symptomTrapRules: SYMPTOM_TRAP_RULES.map((r) => r.id),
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
    const result = scanVariants(opts);
    io.stdout.write(`${result.format === 'toon' ? result.toon : result.json}\n`);
    if (opts.failOnFindings && result.rawReport.summary.totalMatches > 0) {
      return 1;
    }
    return 0;
  } catch (err) {
    const errPayload = compactPayload(
      {
        ok: false,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        code: (err && err.code) || 'VARIANT_SCAN_ERROR',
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
  DEFAULT_LIMIT,
  MAX_LIMIT,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  MAX_PATTERN_CHARS,
  DEV_PORTS,
  IGNORED_DIRS,
  CODE_EXTENSIONS,
  SYMPTOM_TRAP_RULES,
  moduleNameForRelPath,
  assertSafeRegexPattern,
  compileAstPatternToRegex,
  maskSourceForScan,
  loadNeckbeardFlows,
  collectScopedFiles,
  runAstGrepCli,
  scanFilePatternOrRegex,
  scanFileSymptomTraps,
  scanVariants,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
