'use strict';

// Deterministic local Mermaid and D2 architecture diagram syntax validator,
// Markdown fenced-block extractor, optional shell-free d2 CLI checker, and
// <= 8 KiB compact JSON reporter.

const path = require('path');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('../lib/fs-safe');
const {
  MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  neutralizeControlTags,
  writeOverflowArtifact,
  compactPayload,
  runSafeCli,
} = require('./compact');

const SCHEMA_VERSION = 'propellerhead.diagram-lint.v1';
const VALID_FORMATS = Object.freeze(['auto', 'mermaid', 'd2', 'markdown']);
const VALID_FORMAT_SET = new Set(VALID_FORMATS);

const SUPPORTED_MERMAID_HEADERS = Object.freeze([
  'flowchart',
  'graph',
  'sequenceDiagram',
  'stateDiagram',
  'stateDiagram-v2',
  'classDiagram',
  'erDiagram',
]);
const SUPPORTED_MERMAID_HEADER_SET = new Set(SUPPORTED_MERMAID_HEADERS);
const VALID_FLOWCHART_DIRECTIONS = new Set(['TB', 'TD', 'BT', 'RL', 'LR']);

const SEQUENCE_OPEN_KEYWORDS = new Set([
  'loop',
  'alt',
  'opt',
  'par',
  'critical',
  'break',
  'rect',
  'box',
]);
const SEQUENCE_BRANCH_KEYWORDS = new Set(['else', 'and', 'option']);

const MERMAID_SKIP_STATEMENT_PREFIXES = [
  'classDef ',
  'class ',
  'style ',
  'linkStyle ',
  'click ',
  'direction ',
  'accTitle:',
  'accDescr:',
];

// Multi-char Mermaid node delimiters ordered longest-first.
const MERMAID_NODE_SHAPES = Object.freeze([
  { open: '(((', close: ')))' },
  { open: '((', close: '))' },
  { open: '([', close: '])' },
  { open: '[(', close: ')]' },
  { open: '[[', close: ']]' },
  { open: '{{', close: '}}' },
  { open: '[/', close: '/]' },
  { open: '[\\', close: '\\]' },
  { open: '[/', close: '\\]' },
  { open: '[\\', close: '/]' },
  { open: '[', close: ']' },
  { open: '(', close: ')' },
  { open: '{', close: '}' },
  { open: '>', close: ']' },
]);

const UNSAFE_HTML_RULES = Object.freeze([
  { pattern: /<script\b/i, label: '<script>' },
  { pattern: /<\/script\b/i, label: '</script>' },
  { pattern: /<iframe\b/i, label: '<iframe>' },
  { pattern: /<\/iframe\b/i, label: '</iframe>' },
  { pattern: /<object\b/i, label: '<object>' },
  { pattern: /<embed\b/i, label: '<embed>' },
  { pattern: /<style\b/i, label: '<style>' },
  { pattern: /<link\b/i, label: '<link>' },
  { pattern: /<meta\b/i, label: '<meta>' },
  { pattern: /<form\b/i, label: '<form>' },
  { pattern: /<svg\b/i, label: '<svg>' },
  { pattern: /<foreignobject\b/i, label: '<foreignObject>' },
  { pattern: /<math\b/i, label: '<math>' },
  { pattern: /<base\b/i, label: '<base>' },
  { pattern: /<[a-z][^<>\r\n]*\bon[a-z]{2,40}\s*=/i, label: 'inline event handler (on*=)' },
  {
    pattern: /\bj[\t\r\n\x00-\x1f]*a[\t\r\n\x00-\x1f]*v[\t\r\n\x00-\x1f]*a[\s\x00-\x20]*s[\t\r\n\x00-\x1f]*c[\t\r\n\x00-\x1f]*r[\t\r\n\x00-\x1f]*i[\t\r\n\x00-\x1f]*p[\t\r\n\x00-\x1f]*t\s*:/i,
    label: 'javascript: URI',
  },
  {
    pattern: /\bv[\t\r\n\x00-\x1f]*b[\t\r\n\x00-\x1f]*s[\t\r\n\x00-\x1f]*c[\t\r\n\x00-\x1f]*r[\t\r\n\x00-\x1f]*i[\t\r\n\x00-\x1f]*p[\t\r\n\x00-\x1f]*t\s*:/i,
    label: 'vbscript: URI',
  },
  {
    pattern: /\bdata\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript)\b/i,
    label: 'data: URI',
  },
]);

const MERMAID_UNSAFE_SECURITY_LEVEL_RE = /securityLevel["']?\s*[:=]\s*["']?(?:loose|antiscript)\b/i;

const VALID_D2_OPERATORS = new Set(['->', '<-', '<->', '--']);
const MAX_CLI_TIMEOUT_MS = 10000;

function assertValidUserPath(inputPath, label = 'path') {
  if (typeof inputPath !== 'string' || !inputPath.trim() || /[\r\n\0]/.test(inputPath)) {
    throw new Error(`Invalid ${label}: ${String(inputPath)}`);
  }
}

function resolveUserPath(targetPath, rootDir) {
  assertValidUserPath(targetPath, 'target path');
  return path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);
}

function isWithinRoot(resolvedTarget, resolvedRoot) {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function normalizeRelPath(resolvedTarget, resolvedRoot) {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel) return '.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return resolvedTarget.replace(/\\/g, '/');
}

function normalizeLines(source) {
  const raw = String(source ?? '').replace(/^\uFEFF/, '');
  return raw.replace(/\r\n?/g, '\n').split('\n');
}

function makeIssue(severity, code, message, line, extra = {}) {
  return {
    severity,
    code,
    message: neutralizeControlTags(message),
    line: Number.isInteger(line) && line > 0 ? line : 1,
    ...extra,
  };
}

function parseFenceOpen(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const ch = fence[0];
  const info = match[2];
  // CommonMark: backtick info strings cannot contain backticks.
  if (ch === '`' && info.includes('`')) return null;
  const token = info.trim().split(/\s+/)[0] || '';
  return {
    ch,
    length: fence.length,
    lang: token.toLowerCase(),
  };
}

function isFenceClose(line, fenceCh, minLen) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  return match[1][0] === fenceCh && match[1].length >= minLen;
}

/**
 * Extract fenced `mermaid` (`mmd`) and `d2` code blocks from Markdown text.
 * Tracks nested outer fences (e.g. ````markdown examples) so inner example
 * fences are not misclassified as top-level diagram blocks.
 */
function extractMarkdownBlocks(markdownSource) {
  const lines = normalizeLines(markdownSource);
  const blocks = [];
  const errors = [];

  let fenceStack = null; // { ch, length, targetKind, startLine, contentStartLine, buf }
  let outerFence = null; // { ch, length } for non-diagram fences (may wrap nested fences)
  let blockIndex = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    if (fenceStack) {
      if (isFenceClose(line, fenceStack.ch, fenceStack.length)) {
        blockIndex += 1;
        blocks.push({
          index: blockIndex,
          kind: fenceStack.targetKind,
          startLine: fenceStack.startLine,
          contentStartLine: fenceStack.contentStartLine,
          endLine: lineNo,
          content: fenceStack.buf.join('\n'),
        });
        fenceStack = null;
      } else {
        fenceStack.buf.push(line);
      }
      continue;
    }

    if (outerFence) {
      if (isFenceClose(line, outerFence.ch, outerFence.length)) {
        outerFence = null;
      }
      continue;
    }

    const open = parseFenceOpen(line);
    if (!open) continue;

    if (open.lang === 'mermaid' || open.lang === 'mmd' || open.lang === 'd2') {
      fenceStack = {
        ch: open.ch,
        length: open.length,
        targetKind: open.lang === 'd2' ? 'd2' : 'mermaid',
        startLine: lineNo,
        contentStartLine: lineNo + 1,
        buf: [],
      };
    } else {
      outerFence = {
        ch: open.ch,
        length: open.length,
      };
    }
  }

  if (fenceStack) {
    errors.push(
      makeIssue(
        'error',
        'UNCLOSED_FENCE',
        `Unclosed ${fenceStack.targetKind} fenced code block opened at line ${fenceStack.startLine}`,
        fenceStack.startLine
      )
    );
  }

  return { blocks, errors };
}

function detectFormat(filePath, content = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.mmd' || ext === '.mermaid') return 'mermaid';
  if (ext === '.d2') return 'd2';
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx' || ext === '.mkd' || ext === '.txt') {
    return 'markdown';
  }
  const extracted = extractMarkdownBlocks(content);
  if (extracted.blocks.length > 0 || extracted.errors.length > 0) {
    return 'markdown';
  }
  const lines = normalizeLines(content);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('%%')) continue;
    const firstWord = trimmed.split(/[\s;]/)[0];
    if (SUPPORTED_MERMAID_HEADER_SET.has(firstWord)) return 'mermaid';
    break;
  }
  return 'markdown';
}

function findClosingFrontmatterLine(lines, startIdx) {
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      return i;
    }
  }
  return -1;
}

function decodeBasicHtmlEntities(text) {
  const cleaned = String(text ?? '').replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
    ''
  );
  return cleaned
    .replace(/&#(\d+);?/g, (_m, dec) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

const ALLOWED_CLICK_URI_SCHEMES = new Set(['http', 'https', 'mailto']);

function checkMermaidClickDirective(line, lineNo, errors) {
  const match = /^\s*click\s+[A-Za-z0-9_.-]+\s+(.+)$/i.exec(String(line ?? ''));
  if (!match) return;
  if (errors.some((e) => e.code === 'MERMAID_UNSAFE_HTML' && e.line === lineNo)) {
    return;
  }

  let tail = match[1].trim();
  if (/^call\b/i.test(tail)) {
    errors.push(
      makeIssue(
        'error',
        'MERMAID_UNSAFE_HTML',
        `Unsafe Mermaid click callback rejected at line ${lineNo}`,
        lineNo
      )
    );
    return;
  }

  tail = tail.replace(/^href\s+/i, '').trim();
  if (!tail) return;

  let target = '';
  if (tail[0] === '"' || tail[0] === "'") {
    const q = tail[0];
    let end = 1;
    while (end < tail.length) {
      if (tail[end] === '\\' && q === '"' && end + 1 < tail.length) {
        end += 2;
        continue;
      }
      if (tail[end] === q) break;
      end += 1;
    }
    target = tail.slice(1, end);
  } else {
    const tokMatch = /^(\S+)/.exec(tail);
    target = tokMatch ? tokMatch[1] : '';
  }

  const decoded = decodeBasicHtmlEntities(target);
  let pct = decoded;
  try {
    pct = decodeURIComponent(decoded);
  } catch {
    pct = decoded;
  }

  for (const candidate of [decoded, pct]) {
    const compact = String(candidate || '').replace(/[\s\x00-\x20]+/g, '');
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (!ALLOWED_CLICK_URI_SCHEMES.has(scheme)) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_UNSAFE_HTML',
            `Unsafe Mermaid click URI scheme '${scheme}:' rejected at line ${lineNo}`,
            lineNo
          )
        );
        return;
      }
    }
  }
}

function checkUnsafeHtml(line, lineNo, errors, code = 'MERMAID_UNSAFE_HTML') {
  const raw = String(line ?? '');
  const decoded = decodeBasicHtmlEntities(raw);
  for (const rule of UNSAFE_HTML_RULES) {
    if (rule.pattern.test(raw) || rule.pattern.test(decoded)) {
      errors.push(
        makeIssue(
          'error',
          code,
          `Unsafe raw HTML rejected (${rule.label}) at line ${lineNo}`,
          lineNo
        )
      );
      return;
    }
  }
}

function findOutsideQuotesDoubleQuoteError(line, lineNo, errors) {
  let inQuote = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inQuote && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
    }
  }
  if (inQuote) {
    errors.push(
      makeIssue('error', 'MERMAID_UNCLOSED_QUOTE', `Unclosed double quote at line ${lineNo}`, lineNo)
    );
  }
}

function findLastUnquotedCloseBracket(line) {
  let inQuote = false;
  let last = -1;
  for (let k = 0; k < line.length; k += 1) {
    const c = line[k];
    if (c === '\\' && inQuote && k + 1 < line.length) {
      k += 1;
      continue;
    }
    if (c === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && c === ']') {
      last = k;
    }
  }
  return last;
}

function isAsymmetricNodeOpener(line, gtIdx, bracketStack, lastUnquotedCloseBracket) {
  if (bracketStack.length > 0 || gtIdx <= 0) return false;
  const prev = line[gtIdx - 1];
  // Arrows end in '-', '=', '.', '<', '>' before '>'
  if (!/[A-Za-z0-9_]/.test(prev)) return false;
  // Walk backward to verify node identifier start
  let j = gtIdx - 1;
  while (j >= 0 && /[A-Za-z0-9_-]/.test(line[j])) j -= 1;
  const idPart = line.slice(j + 1, gtIdx);
  if (!idPart || /[-=]$/.test(idPart)) return false;
  return gtIdx < lastUnquotedCloseBracket;
}

function maskErCardinalityBraces(line) {
  // Mask ER crow's-foot cardinality markers like ||--o{, }|--|{, }o..||
  // so their relationship braces are not treated as structural {} blocks.
  return line.replace(/[|}o][|o](?:--|\.\.)[|o][|{o]/g, (m) => ' '.repeat(m.length));
}

function stripSequencePayloadAfterColon(line) {
  let inQuote = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inQuote && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && ch === ':') {
      return line.slice(0, i);
    }
  }
  return line;
}

function checkMermaidLineBrackets(line, lineNo, headerKind, multiLineBraceStack, errors) {
  const isFlow = headerKind === 'flowchart' || headerKind === 'graph';
  const scanLine =
    headerKind === 'erDiagram'
      ? maskErCardinalityBraces(line)
      : headerKind === 'sequenceDiagram'
        ? stripSequencePayloadAfterColon(line)
        : line;
  const isMultiBraceKind =
    headerKind === 'stateDiagram' ||
    headerKind === 'stateDiagram-v2' ||
    headerKind === 'classDiagram' ||
    headerKind === 'erDiagram';

  const lineStack = [];
  let asymOpen = false;
  let inQuote = false;
  const lastUnquotedCloseBracket =
    isFlow && scanLine.includes('>') ? findLastUnquotedCloseBracket(scanLine) : -1;

  for (let i = 0; i < scanLine.length; i += 1) {
    const ch = scanLine[i];
    if (ch === '\\' && inQuote && i + 1 < scanLine.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;

    if (isFlow && !asymOpen && ch === '>' && isAsymmetricNodeOpener(scanLine, i, lineStack, lastUnquotedCloseBracket)) {
      asymOpen = true;
      continue;
    }

    if (ch === '[' || ch === '(') {
      lineStack.push(ch);
      continue;
    }

    if (ch === ']' || ch === ')') {
      if (ch === ']' && asymOpen && lineStack.length === 0) {
        asymOpen = false;
        continue;
      }
      const expected = ch === ']' ? '[' : '(';
      if (lineStack.length === 0 || lineStack[lineStack.length - 1] !== expected) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_UNBALANCED_BRACKET',
            `Unmatched '${ch}' at line ${lineNo}`,
            lineNo
          )
        );
        return;
      }
      lineStack.pop();
      continue;
    }

    if (ch === '{') {
      if (isMultiBraceKind) {
        multiLineBraceStack.push({ line: lineNo });
      } else {
        lineStack.push('{');
      }
      continue;
    }

    if (ch === '}') {
      if (isMultiBraceKind) {
        if (multiLineBraceStack.length === 0) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNBALANCED_BRACKET',
              `Unmatched '}' at line ${lineNo}`,
              lineNo
            )
          );
          return;
        }
        multiLineBraceStack.pop();
      } else {
        if (lineStack.length === 0 || lineStack[lineStack.length - 1] !== '{') {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNBALANCED_BRACKET',
              `Unmatched '}' at line ${lineNo}`,
              lineNo
            )
          );
          return;
        }
        lineStack.pop();
      }
    }
  }

  if (lineStack.length > 0) {
    const unclosed = lineStack[lineStack.length - 1];
    errors.push(
      makeIssue(
        'error',
        'MERMAID_UNBALANCED_BRACKET',
        `Unclosed '${unclosed}' at line ${lineNo}`,
        lineNo
      )
    );
  }
}

function isWrappedInDoubleQuotes(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return false;
  }
  let inQuote = true;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && inQuote && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (i === trimmed.length - 1) return true;
      return false;
    }
  }
  return false;
}

function findMatchingShapeClose(line, contentStart, shape) {
  const { open, close } = shape;
  const openFirst = open[0];
  const closeFirst = close[0];
  let depth = 1;
  let inQuote = false;

  for (let i = contentStart; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inQuote && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;

    if (line.startsWith(close, i)) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
      i += close.length - 1;
      continue;
    }

    if (open.length === 1 && close.length === 1 && openFirst !== '>' && ch === openFirst) {
      depth += 1;
      continue;
    }

    if (open.length > 1 && line.startsWith(open, i)) {
      depth += 1;
      i += open.length - 1;
      continue;
    }
  }
  return -1;
}

function containsUnquotedBracketsOrParens(label) {
  let inQuote = false;
  for (let i = 0; i < label.length; i += 1) {
    const ch = label[i];
    if (ch === '\\' && inQuote && i + 1 < label.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      return ch;
    }
  }
  return null;
}

function checkMermaidFlowchartNodeLabels(line, lineNo, errors) {
  const trimmed = line.trim();
  for (const prefix of MERMAID_SKIP_STATEMENT_PREFIXES) {
    if (trimmed.startsWith(prefix)) return;
  }

  const lastCloseByShape = new Map();
  for (const shape of MERMAID_NODE_SHAPES) {
    if (!lastCloseByShape.has(shape.close)) {
      lastCloseByShape.set(shape.close, line.lastIndexOf(shape.close));
    }
  }

  let i = 0;
  let inQuote = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && inQuote && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      i += 1;
      continue;
    }
    if (inQuote) {
      i += 1;
      continue;
    }

    // Skip flowchart edge labels `|...|` so expressions inside edge text are not parsed as node shapes
    if (ch === '|') {
      let edgeEnd = i + 1;
      let edgeQuote = false;
      while (edgeEnd < line.length) {
        const ec = line[edgeEnd];
        if (ec === '\\' && edgeQuote && edgeEnd + 1 < line.length) {
          edgeEnd += 2;
          continue;
        }
        if (ec === '"') {
          edgeQuote = !edgeQuote;
          edgeEnd += 1;
          continue;
        }
        if (!edgeQuote && ec === '|') break;
        edgeEnd += 1;
      }
      if (edgeEnd < line.length && line[edgeEnd] === '|') {
        i = edgeEnd + 1;
        continue;
      }
    }

    // Look for a node ID start boundary
    if (/[A-Za-z0-9_]/.test(ch)) {
      const prev = i > 0 ? line[i - 1] : '';
      const isBoundary =
        i === 0 || /[\s;|&>x o.-]/.test(prev) || prev === '}';
      if (!isBoundary) {
        i += 1;
        continue;
      }

      let idEnd = i + 1;
      while (idEnd < line.length && /[A-Za-z0-9_-]/.test(line[idEnd])) {
        idEnd += 1;
      }

      // Skip arrow tails like 'A--' before '>'
      let effectiveIdEnd = idEnd;
      if (line[idEnd] === '>' && idEnd > i && (line[idEnd - 1] === '-' || line[idEnd - 1] === '=')) {
        i = idEnd + 1;
        continue;
      }

      // Support `subgraph id [Label]` (optional spaces after id on subgraph line)
      let shapeStart = effectiveIdEnd;
      if (trimmed.startsWith('subgraph ') && line[shapeStart] === ' ') {
        let probe = shapeStart;
        while (probe < line.length && line[probe] === ' ') probe += 1;
        if (line[probe] === '[') shapeStart = probe;
      }

      let matchedShape = null;
      let closeIdx = -1;
      for (const shape of MERMAID_NODE_SHAPES) {
        if (!line.startsWith(shape.open, shapeStart)) continue;
        const maxClose = lastCloseByShape.get(shape.close);
        if (maxClose === undefined || shapeStart + shape.open.length > maxClose) continue;
        const candidateClose = findMatchingShapeClose(
          line,
          shapeStart + shape.open.length,
          shape
        );
        if (candidateClose !== -1) {
          matchedShape = shape;
          closeIdx = candidateClose;
          break;
        }
      }

      if (!matchedShape || closeIdx === -1) {
        i = idEnd;
        continue;
      }

      const contentStart = shapeStart + matchedShape.open.length;
      const innerLabel = line.slice(contentStart, closeIdx);
      if (innerLabel.trim() !== '' && !isWrappedInDoubleQuotes(innerLabel)) {
        const offending = containsUnquotedBracketsOrParens(innerLabel);
        if (offending !== null) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNQUOTED_SPECIAL_CHARS',
              `Unquoted '${offending}' inside Mermaid node label at line ${lineNo}; wrap label in double quotes`,
              lineNo
            )
          );
        }
      }

      i = closeIdx + matchedShape.close.length;
      continue;
    }

    i += 1;
  }
}

/**
 * Deterministically validate a Mermaid diagram string.
 */
function validateMermaid(source, options = {}) {
  const lineOffset = Number.isInteger(options.lineOffset) ? options.lineOffset : 0;
  const lines = normalizeLines(source);
  const errors = [];
  const warnings = [];

  for (let i = 0; i < lines.length; i += 1) {
    checkUnsafeHtml(lines[i], i + 1 + lineOffset, errors, 'MERMAID_UNSAFE_HTML');
  }

  let startIdx = 0;
  while (startIdx < lines.length && lines[startIdx].trim() === '') {
    startIdx += 1;
  }
  if (startIdx < lines.length && lines[startIdx].trim() === '---') {
    const closeFm = findClosingFrontmatterLine(lines, startIdx);
    if (closeFm !== -1) {
      startIdx = closeFm + 1;
    }
  }

  let headerKind = null;
  let direction = null;
  let inDirective = false;
  const blockStack = [];
  const multiLineBraceStack = [];

  const validateBodyLine = (rawBodyLine, absLineNo) => {
    const trimmedBody = rawBodyLine.trim();
    if (!trimmedBody) return;

    findOutsideQuotesDoubleQuoteError(rawBodyLine, absLineNo, errors);
    checkMermaidLineBrackets(rawBodyLine, absLineNo, headerKind, multiLineBraceStack, errors);
    checkMermaidClickDirective(rawBodyLine, absLineNo, errors);

    if (headerKind === 'flowchart' || headerKind === 'graph') {
      if (/^subgraph(?:\s|$)/.test(trimmedBody)) {
        blockStack.push({ kind: 'subgraph', line: absLineNo });
      } else if (/^end(?:\s*;)?$/.test(trimmedBody)) {
        if (blockStack.length === 0) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNMATCHED_END',
              `Unmatched 'end' with no open subgraph at line ${absLineNo}`,
              absLineNo
            )
          );
        } else {
          blockStack.pop();
        }
      }
      checkMermaidFlowchartNodeLabels(rawBodyLine, absLineNo, errors);
    } else if (headerKind === 'sequenceDiagram') {
      const firstWord = trimmedBody.split(/[\s;]/)[0];
      if (SEQUENCE_OPEN_KEYWORDS.has(firstWord)) {
        blockStack.push({ kind: firstWord, line: absLineNo });
      } else if (SEQUENCE_BRANCH_KEYWORDS.has(firstWord)) {
        if (blockStack.length === 0) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNMATCHED_END',
              `Sequence branch keyword '${firstWord}' outside block at line ${absLineNo}`,
              absLineNo
            )
          );
        }
      } else if (/^end(?:\s*;)?$/.test(trimmedBody)) {
        if (blockStack.length === 0) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_UNMATCHED_END',
              `Unmatched 'end' with no open sequence block at line ${absLineNo}`,
              absLineNo
            )
          );
        } else {
          blockStack.pop();
        }
      }
    }
  };

  for (let i = startIdx; i < lines.length; i += 1) {
    const absLineNo = i + 1 + lineOffset;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (inDirective) {
      if (MERMAID_UNSAFE_SECURITY_LEVEL_RE.test(rawLine)) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_UNSAFE_HTML',
            `Unsafe Mermaid directive securityLevel rejected at line ${absLineNo}`,
            absLineNo
          )
        );
      }
      if (trimmed.includes('}%%')) {
        inDirective = false;
      }
      continue;
    }

    if (!trimmed) continue;

    if (trimmed.startsWith('%%{')) {
      if (MERMAID_UNSAFE_SECURITY_LEVEL_RE.test(rawLine)) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_UNSAFE_HTML',
            `Unsafe Mermaid directive securityLevel rejected at line ${absLineNo}`,
            absLineNo
          )
        );
      }
      if (!trimmed.includes('}%%')) {
        inDirective = true;
      }
      continue;
    }

    if (trimmed.startsWith('%%')) {
      continue;
    }

    if (!headerKind) {
      const semiIdx = trimmed.indexOf(';');
      const headerPart = (semiIdx === -1 ? trimmed : trimmed.slice(0, semiIdx)).trim();
      const trailingPart = semiIdx === -1 ? '' : trimmed.slice(semiIdx + 1).trim();
      const tokens = headerPart.split(/\s+/).filter(Boolean);
      const firstToken = tokens[0] || '';

      if (!SUPPORTED_MERMAID_HEADER_SET.has(firstToken)) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_UNKNOWN_HEADER',
            `Unrecognized Mermaid diagram header '${firstToken}' at line ${absLineNo}`,
            absLineNo
          )
        );
        return {
          valid: false,
          kind: 'mermaid',
          diagramType: null,
          direction: null,
          errors,
          warnings,
        };
      }

      headerKind = firstToken;
      if (headerKind === 'flowchart' || headerKind === 'graph') {
        if (tokens.length >= 2) {
          const dirToken = tokens[1];
          if (!VALID_FLOWCHART_DIRECTIONS.has(dirToken)) {
            errors.push(
              makeIssue(
                'error',
                'MERMAID_INVALID_DIRECTION',
                `Invalid Mermaid ${headerKind} direction '${dirToken}' at line ${absLineNo} (expected TB, TD, BT, RL, or LR)`,
                absLineNo
              )
            );
          } else {
            direction = dirToken;
          }
        }
        if (tokens.length > 2) {
          errors.push(
            makeIssue(
              'error',
              'MERMAID_INVALID_HEADER',
              `Unexpected extra tokens on Mermaid header line ${absLineNo}`,
              absLineNo
            )
          );
        }
      } else if (tokens.length > 1) {
        errors.push(
          makeIssue(
            'error',
            'MERMAID_INVALID_HEADER',
            `Unexpected extra tokens after '${headerKind}' at line ${absLineNo}`,
            absLineNo
          )
        );
      }

      if (trailingPart) {
        validateBodyLine(trailingPart, absLineNo);
      }
      continue;
    }

    validateBodyLine(rawLine, absLineNo);
  }

  if (inDirective) {
    errors.push(
      makeIssue(
        'error',
        'MERMAID_UNCLOSED_DIRECTIVE',
        'Unclosed Mermaid %%{ ... }%% directive at EOF',
        lines.length + lineOffset
      )
    );
  }

  if (!headerKind) {
    errors.push(
      makeIssue(
        'error',
        'MERMAID_EMPTY',
        'Empty Mermaid diagram (missing recognized diagram header)',
        1 + lineOffset
      )
    );
  }

  while (blockStack.length > 0) {
    const unclosed = blockStack.pop();
    errors.push(
      makeIssue(
        'error',
        'MERMAID_UNCLOSED_BLOCK',
        `Unclosed '${unclosed.kind}' block opened at line ${unclosed.line} (missing 'end')`,
        unclosed.line
      )
    );
  }

  while (multiLineBraceStack.length > 0) {
    const unclosed = multiLineBraceStack.pop();
    errors.push(
      makeIssue(
        'error',
        'MERMAID_UNBALANCED_BRACKET',
        `Unclosed '{' block opened at line ${unclosed.line}`,
        unclosed.line
      )
    );
  }

  return {
    valid: errors.length === 0,
    kind: 'mermaid',
    diagramType: headerKind,
    direction,
    errors,
    warnings,
  };
}

function canStartSingleQuote(line, idx) {
  if (idx === 0) return true;
  const prev = line[idx - 1];
  return /[\s:.;,({[\[]/.test(prev);
}

function findUnquotedColonOutsideBrackets(segment) {
  let quoteChar = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '\\' && quoteChar === '"' && i + 1 < segment.length) {
      i += 1;
      continue;
    }
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === '"') {
      quoteChar = '"';
      continue;
    }
    if (ch === "'" && canStartSingleQuote(segment, i)) {
      quoteChar = "'";
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function isEmptyQuotedValue(trimmed) {
  if (trimmed === '""' || trimmed === "''") return true;
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    const inner = trimmed.slice(1, -1);
    return inner.trim() === '';
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    const inner = trimmed.slice(1, -1);
    return inner.trim() === '';
  }
  return false;
}

function inspectD2Connections(preColonText, lineNo, errors) {
  const tokens = [];
  let quoteChar = null;
  let i = 0;

  while (i < preColonText.length) {
    const ch = preColonText[i];
    if (ch === '\\' && quoteChar === '"' && i + 1 < preColonText.length) {
      i += 2;
      continue;
    }
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoteChar = '"';
      i += 1;
      continue;
    }
    if (ch === "'" && canStartSingleQuote(preColonText, i)) {
      quoteChar = "'";
      i += 1;
      continue;
    }

    if (ch === '-' || ch === '=' || ch === '<' || ch === '>') {
      let end = i + 1;
      while (
        end < preColonText.length &&
        (preColonText[end] === '-' ||
          preColonText[end] === '=' ||
          preColonText[end] === '<' ||
          preColonText[end] === '>')
      ) {
        end += 1;
      }
      const run = preColonText.slice(i, end);

      if (run.length === 1) {
        // Ignore hyphen inside identifiers (api-gateway, stroke-dash) or negative numbers.
        if (run === '-') {
          i = end;
          continue;
        }
        // Standalone '<', '>', '=' outside quotes before ':' is invalid syntax
        errors.push(
          makeIssue(
            'error',
            'D2_INVALID_OPERATOR',
            `Invalid D2 operator '${run}' at line ${lineNo} (expected ->, <-, <->, or --)`,
            lineNo
          )
        );
        return;
      }

      if (!VALID_D2_OPERATORS.has(run)) {
        errors.push(
          makeIssue(
            'error',
            'D2_INVALID_OPERATOR',
            `Invalid D2 connection operator '${run}' at line ${lineNo} (expected ->, <-, <->, or --)`,
            lineNo
          )
        );
        return;
      }

      tokens.push({ op: run, start: i, end });
      i = end;
      continue;
    }

    i += 1;
  }

  if (tokens.length === 0) return;

  let prevStart = 0;
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const lhs = preColonText.slice(prevStart, tok.start).trim();
    if (!lhs) {
      errors.push(
        makeIssue(
          'error',
          'D2_MISSING_ENDPOINT',
          `Missing left-hand endpoint for D2 operator '${tok.op}' at line ${lineNo}`,
          lineNo
        )
      );
      return;
    }
    prevStart = tok.end;
  }

  const lastTok = tokens[tokens.length - 1];
  const rhs = preColonText.slice(lastTok.end).trim();
  if (!rhs) {
    errors.push(
      makeIssue(
        'error',
        'D2_MISSING_ENDPOINT',
        `Missing right-hand endpoint for D2 operator '${lastTok.op}' at line ${lineNo}`,
        lineNo
      )
    );
  }
}

function validateD2Segment(segmentText, lineNo, hadOpenBraceAfter, errors) {
  const trimmed = segmentText.trim();
  if (!trimmed) return;

  const colonIdx = findUnquotedColonOutsideBrackets(segmentText);
  const preColon = colonIdx === -1 ? segmentText : segmentText.slice(0, colonIdx);

  inspectD2Connections(preColon, lineNo, errors);

  if (colonIdx !== -1) {
    const postColon = segmentText.slice(colonIdx + 1).trim();
    if (!postColon) {
      if (!hadOpenBraceAfter) {
        errors.push(
          makeIssue(
            'error',
            'D2_EMPTY_LABEL',
            `Empty label after ':' at line ${lineNo}`,
            lineNo
          )
        );
      }
    } else if (isEmptyQuotedValue(postColon)) {
      errors.push(
        makeIssue(
          'error',
          'D2_EMPTY_LABEL',
          `Empty quoted label after ':' at line ${lineNo}`,
          lineNo
        )
      );
    }
  }
}

/**
 * Deterministically validate a D2 diagram string, optionally invoking `d2 fmt --check -`.
 */
function validateD2(source, options = {}) {
  const lineOffset = Number.isInteger(options.lineOffset) ? options.lineOffset : 0;
  const rawSource = String(source ?? '').replace(/^\uFEFF/, '');
  const lines = normalizeLines(rawSource);
  const errors = [];
  const warnings = [];

  const braceStack = [];
  const bracketStack = [];
  let blockString = null; // { pipeCount, startLine, hasContent }
  let sawCode = false;

  for (let i = 0; i < lines.length; i += 1) {
    const absLineNo = i + 1 + lineOffset;
    const line = lines[i];

    checkUnsafeHtml(line, absLineNo, errors, 'D2_UNSAFE_HTML');

    let quoteChar = null;
    let segStart = 0;
    let j = 0;

    while (j < line.length) {
      if (blockString) {
        if (line[j] === '|') {
          let pipeEnd = j;
          while (pipeEnd < line.length && line[pipeEnd] === '|') pipeEnd += 1;
          if (pipeEnd - j === blockString.pipeCount) {
            if (!blockString.hasContent) {
              errors.push(
                makeIssue(
                  'error',
                  'D2_EMPTY_LABEL',
                  `Empty block-string label opened at line ${blockString.startLine}`,
                  blockString.startLine
                )
              );
            }
            blockString = null;
            j = pipeEnd;
            segStart = j;
            continue;
          }
          blockString.hasContent = true;
          j = pipeEnd;
          continue;
        }
        if (!/\s/.test(line[j])) {
          blockString.hasContent = true;
        }
        j += 1;
        continue;
      }

      const ch = line[j];

      if (ch === '\\' && quoteChar === '"' && j + 1 < line.length) {
        j += 2;
        continue;
      }

      if (quoteChar) {
        if (ch === quoteChar) {
          quoteChar = null;
        }
        j += 1;
        continue;
      }

      if (ch === '#') {
        break;
      }

      if (ch === '"') {
        sawCode = true;
        quoteChar = '"';
        j += 1;
        continue;
      }

      if (ch === "'" && canStartSingleQuote(line, j)) {
        sawCode = true;
        quoteChar = "'";
        j += 1;
        continue;
      }

      // Check block string opening `|...` (commonly after ':')
      if (ch === '|') {
        if (segStart < j) {
          validateD2Segment(line.slice(segStart, j), absLineNo, true, errors);
        }
        let pipeEnd = j;
        while (pipeEnd < line.length && line[pipeEnd] === '|') pipeEnd += 1;
        const pipeCount = pipeEnd - j;
        sawCode = true;
        // Skip optional language tag immediately following opening pipes (e.g. |md)
        let afterTag = pipeEnd;
        if (afterTag < line.length && /[A-Za-z0-9_-]/.test(line[afterTag])) {
          while (afterTag < line.length && /[A-Za-z0-9_-]/.test(line[afterTag])) {
            afterTag += 1;
          }
        }
        blockString = {
          pipeCount,
          startLine: absLineNo,
          hasContent: false,
        };
        j = afterTag;
        continue;
      }

      if (!/\s/.test(ch)) {
        sawCode = true;
      }

      if (ch === '[' || ch === '(') {
        bracketStack.push({ ch, line: absLineNo });
        j += 1;
        continue;
      }

      if (ch === ']' || ch === ')') {
        const expected = ch === ']' ? '[' : '(';
        if (bracketStack.length === 0 || bracketStack[bracketStack.length - 1].ch !== expected) {
          errors.push(
            makeIssue(
              'error',
              'D2_UNBALANCED_BRACKET',
              `Unmatched '${ch}' at line ${absLineNo}`,
              absLineNo
            )
          );
          break;
        }
        bracketStack.pop();
        j += 1;
        continue;
      }

      if (ch === '{') {
        const seg = line.slice(segStart, j);
        validateD2Segment(seg, absLineNo, true, errors);
        braceStack.push({ line: absLineNo });
        segStart = j + 1;
        j += 1;
        continue;
      }

      if (ch === '}') {
        const seg = line.slice(segStart, j);
        validateD2Segment(seg, absLineNo, false, errors);
        if (braceStack.length === 0) {
          errors.push(
            makeIssue(
              'error',
              'D2_UNMATCHED_BRACE',
              `Unmatched '}' at line ${absLineNo}`,
              absLineNo
            )
          );
        } else {
          braceStack.pop();
        }
        segStart = j + 1;
        j += 1;
        continue;
      }

      if (ch === ';') {
        const seg = line.slice(segStart, j);
        validateD2Segment(seg, absLineNo, false, errors);
        segStart = j + 1;
        j += 1;
        continue;
      }

      j += 1;
    }

    if (quoteChar) {
      errors.push(
        makeIssue(
          'error',
          'D2_UNCLOSED_QUOTE',
          `Unclosed ${quoteChar === '"' ? 'double' : 'single'} quote at line ${absLineNo}`,
          absLineNo
        )
      );
    }

    if (!blockString && segStart < j) {
      const tailSeg = line.slice(segStart, j);
      validateD2Segment(tailSeg, absLineNo, false, errors);
    }
  }

  while (bracketStack.length > 0) {
    const unclosed = bracketStack.pop();
    errors.push(
      makeIssue(
        'error',
        'D2_UNBALANCED_BRACKET',
        `Unclosed '${unclosed.ch}' at line ${unclosed.line}`,
        unclosed.line
      )
    );
  }

  if (blockString) {
    errors.push(
      makeIssue(
        'error',
        'D2_UNCLOSED_BLOCK_STRING',
        `Unclosed D2 block string opened at line ${blockString.startLine}`,
        blockString.startLine
      )
    );
  }

  while (braceStack.length > 0) {
    const unclosed = braceStack.pop();
    errors.push(
      makeIssue(
        'error',
        'D2_UNCLOSED_BRACE',
        `Unclosed '{' opened at line ${unclosed.line}`,
        unclosed.line
      )
    );
  }

  if (!sawCode) {
    errors.push(
      makeIssue('error', 'D2_EMPTY', 'Empty D2 diagram', 1 + lineOffset)
    );
  }

  let cliCheck = {
    tool: 'd2',
    ran: false,
    skippedReason: options.noCli === true ? 'no-cli' : null,
  };

  if (options.noCli !== true) {
    const cliRes = runSafeCli('d2', ['fmt', '--check', '-'], {
      input: rawSource,
      timeoutMs: MAX_CLI_TIMEOUT_MS,
      enclave: options.enclave === true,
      networkTool: false,
      env: options.env,
    });
    if (cliRes.notFound) {
      cliCheck = { tool: 'd2', ran: false, skippedReason: 'not-found' };
    } else {
      cliCheck = {
        tool: 'd2',
        ran: true,
        ok: cliRes.ok,
        status: cliRes.status,
      };
      if (!cliRes.ok) {
        const msg = (cliRes.stderr || cliRes.error || 'd2 fmt --check failed').trim();
        if (/\berr:|syntax|parse|unexpected|unterminated|missing/i.test(msg)) {
          errors.push(
            makeIssue('error', 'D2_CLI_ERROR', `d2 fmt --check: ${msg}`, 1 + lineOffset)
          );
        } else {
          warnings.push(
            makeIssue('warning', 'D2_CLI_FORMAT', `d2 fmt --check: ${msg}`, 1 + lineOffset)
          );
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    kind: 'd2',
    errors,
    warnings,
    cliCheck,
  };
}

function lintDiagramFile(targetPath, options = {}) {
  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Invalid root directory: ${resolvedRoot}`);
  }

  const resolvedPath = resolveUserPath(targetPath, resolvedRoot);
  const stopDir = isWithinRoot(resolvedPath, resolvedRoot) ? resolvedRoot : null;
  const maxFileBytes =
    options.maxFileBytes !== undefined ? options.maxFileBytes : DEFAULT_MAX_READ_BYTES;

  const content = readRegularFileBounded(resolvedPath, maxFileBytes, 'diagram input', stopDir);
  const formatOpt = options.format || 'auto';
  if (!VALID_FORMAT_SET.has(formatOpt)) {
    throw new Error(`Invalid format '${formatOpt}' (expected auto, mermaid, d2, or markdown)`);
  }
  const effectiveFormat = formatOpt === 'auto' ? detectFormat(resolvedPath, content) : formatOpt;

  const relPath = normalizeRelPath(resolvedPath, resolvedRoot);
  const allErrors = [];
  const allWarnings = [];
  const blockSummaries = [];
  let blocksChecked = 0;

  if (effectiveFormat === 'markdown') {
    const extracted = extractMarkdownBlocks(content);
    for (const err of extracted.errors) {
      allErrors.push({ file: relPath, blockIndex: null, ...err });
    }
    for (const block of extracted.blocks) {
      blocksChecked += 1;
      const lineOffset = block.contentStartLine - 1;
      const res =
        block.kind === 'd2'
          ? validateD2(block.content, {
              lineOffset,
              noCli: options.noCli === true,
              enclave: options.enclave === true,
              env: options.env,
            })
          : validateMermaid(block.content, { lineOffset });

      for (const err of res.errors) {
        allErrors.push({ file: relPath, blockIndex: block.index, kind: block.kind, ...err });
      }
      for (const warn of res.warnings) {
        allWarnings.push({ file: relPath, blockIndex: block.index, kind: block.kind, ...warn });
      }
      blockSummaries.push({
        index: block.index,
        kind: block.kind,
        startLine: block.startLine,
        endLine: block.endLine,
        valid: res.valid,
        errorCount: res.errors.length,
        warningCount: res.warnings.length,
        ...(res.diagramType ? { diagramType: res.diagramType } : {}),
        ...(res.cliCheck ? { cliCheck: res.cliCheck } : {}),
      });
    }
  } else if (effectiveFormat === 'mermaid') {
    blocksChecked = 1;
    const res = validateMermaid(content, { lineOffset: 0 });
    for (const err of res.errors) {
      allErrors.push({ file: relPath, blockIndex: 1, kind: 'mermaid', ...err });
    }
    for (const warn of res.warnings) {
      allWarnings.push({ file: relPath, blockIndex: 1, kind: 'mermaid', ...warn });
    }
    blockSummaries.push({
      index: 1,
      kind: 'mermaid',
      startLine: 1,
      endLine: normalizeLines(content).length,
      valid: res.valid,
      errorCount: res.errors.length,
      warningCount: res.warnings.length,
      ...(res.diagramType ? { diagramType: res.diagramType } : {}),
    });
  } else {
    blocksChecked = 1;
    const res = validateD2(content, {
      lineOffset: 0,
      noCli: options.noCli === true,
      enclave: options.enclave === true,
      env: options.env,
    });
    for (const err of res.errors) {
      allErrors.push({ file: relPath, blockIndex: 1, kind: 'd2', ...err });
    }
    for (const warn of res.warnings) {
      allWarnings.push({ file: relPath, blockIndex: 1, kind: 'd2', ...warn });
    }
    blockSummaries.push({
      index: 1,
      kind: 'd2',
      startLine: 1,
      endLine: normalizeLines(content).length,
      valid: res.valid,
      errorCount: res.errors.length,
      warningCount: res.warnings.length,
      cliCheck: res.cliCheck,
    });
  }

  return {
    file: relPath,
    format: effectiveFormat,
    valid: allErrors.length === 0,
    blocksChecked,
    errorCount: allErrors.length,
    warningCount: allWarnings.length,
    blocks: blockSummaries,
    errors: allErrors,
    warnings: allWarnings,
  };
}

function lintDiagrams(options = {}) {
  const paths = Array.isArray(options.paths) ? options.paths : [];
  if (paths.length === 0) {
    throw new Error('At least one diagram or Markdown file path is required');
  }

  const resolvedRoot = path.resolve(options.rootDir || process.cwd());
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Invalid root directory: ${resolvedRoot}`);
  }

  const files = [];
  const allErrors = [];
  const allWarnings = [];
  let totalBlocks = 0;

  for (const p of paths) {
    const fileReport = lintDiagramFile(p, {
      ...options,
      rootDir: resolvedRoot,
    });
    files.push(fileReport);
    totalBlocks += fileReport.blocksChecked;
    for (const err of fileReport.errors) allErrors.push(err);
    for (const warn of fileReport.warnings) allWarnings.push(warn);
  }

  const valid = allErrors.length === 0;
  const summary = {
    valid,
    filesChecked: files.length,
    blocksChecked: totalBlocks,
    errorCount: allErrors.length,
    warningCount: allWarnings.length,
    noCli: options.noCli === true,
    enclave: options.enclave === true,
  };

  const rawReport = {
    ok: true,
    schema: SCHEMA_VERSION,
    summary,
    files,
    errors: allErrors,
    warnings: allWarnings,
  };

  let overflowResult = null;
  if (options.outPath) {
    overflowResult = writeOverflowArtifact(options.outPath, rawReport, resolvedRoot, {
      prefix: 'diagram-lint',
      allowOutsideRoot: options.allowOutsideRoot === true,
    });
  }

  const compactCandidate = {
    ok: true,
    schema: SCHEMA_VERSION,
    summary,
    files: files.map((f) => ({
      file: f.file,
      format: f.format,
      valid: f.valid,
      blocksChecked: f.blocksChecked,
      errorCount: f.errorCount,
      warningCount: f.warningCount,
    })),
    errors: allErrors,
    warnings: allWarnings,
    ...(overflowResult ? { fullReportPath: overflowResult.relativePath } : {}),
  };

  const maxBytes = options.maxBytes !== undefined ? options.maxBytes : MAX_OUTPUT_BYTES;
  const compacted = compactPayload(compactCandidate, {
    maxBytes,
    rootDir: resolvedRoot,
    fullReportPath: overflowResult ? overflowResult.relativePath : null,
    trailingNewline: true,
  });

  return {
    rawReport,
    compact: compacted.data,
    json: compacted.json,
    bytes: Buffer.byteLength(`${compacted.json}\n`, 'utf8'),
    truncated: compacted.truncated,
    omitted: compacted.omitted,
    fullReportPath: compacted.fullReportPath,
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    paths: [],
    format: 'auto',
    noCli: false,
    outPath: null,
    rootDir: process.cwd(),
    enclave: false,
    json: true,
    help: false,
  };

  const takeValue = (args, i, inlineVal, flag) => {
    if (inlineVal !== null) return { val: inlineVal, nextIndex: i };
    if (i + 1 >= args.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: args[i + 1], nextIndex: i + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        opts.paths.push(String(argv[j]));
      }
      break;
    }

    if (!raw.startsWith('-') || raw === '-') {
      opts.paths.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '--help' || flag === '-h') {
      if (inlineVal !== null) throw new Error(`Boolean flag ${flag} does not accept a value`);
      opts.help = true;
      continue;
    }
    if (flag === '--no-cli') {
      if (inlineVal !== null) throw new Error(`Boolean flag ${flag} does not accept a value`);
      opts.noCli = true;
      continue;
    }
    if (flag === '--enclave') {
      if (inlineVal !== null) throw new Error(`Boolean flag ${flag} does not accept a value`);
      opts.enclave = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) throw new Error(`Boolean flag ${flag} does not accept a value`);
      opts.json = true;
      continue;
    }
    if (flag === '--format') {
      const res = takeValue(argv, i, inlineVal, flag);
      const val = String(res.val).trim().toLowerCase();
      if (!VALID_FORMAT_SET.has(val)) {
        throw new Error(`Invalid --format '${res.val}' (expected auto, mermaid, d2, or markdown)`);
      }
      opts.format = val;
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
    throw new Error(`Unknown CLI flag: ${raw}`);
  }

  return opts;
}

function getHelpPayload() {
  return {
    ok: true,
    schema: SCHEMA_VERSION,
    usage:
      'node engine/diagram-lint.js <paths...> [--format <auto|mermaid|d2|markdown>] [--no-cli] [--out <path>] [--root <dir>] [--enclave] [--json]',
    defaults: {
      format: 'auto',
      noCli: false,
      enclave: false,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      supportedMermaidHeaders: SUPPORTED_MERMAID_HEADERS,
      validD2Operators: Array.from(VALID_D2_OPERATORS),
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
    const result = lintDiagrams(opts);
    io.stdout.write(`${result.json}\n`);
    return result.rawReport.summary.valid ? 0 : 1;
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
  VALID_FORMATS,
  SUPPORTED_MERMAID_HEADERS,
  VALID_FLOWCHART_DIRECTIONS,
  VALID_D2_OPERATORS,
  detectFormat,
  extractMarkdownBlocks,
  validateMermaid,
  validateD2,
  lintDiagramFile,
  lintDiagrams,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
