'use strict';
const _act = require('./activation');
// PreToolUse guard for PropellerHead (Decomp Danny / Decomp Dani).
//   full:     blocks ALL writes/mutations under .ai-audit/** (fail-closed VIBES provenance),
//             blocks ALL writes/mutations to read-only .crew.json,
//             blocks ALL writes/mutations to ALL sibling persona stores (dynamically loaded from
//             $CREW_CONFIG_DIR/registry/personas/*.json merged with the 13-persona fallback),
//             blocks uncensored/invalid .propellerhead.json writes/edits (including cyclic DAGs,
//             parallel file collisions, symptom-only causal chains, JSON-unicode-escaped local paths,
//             and Base64-encoded secrets), blocks uncensored/oversized .rainmaker-inbox.jsonl writes,
//             enforces Anti-Memory-Poisoning & Hard Compliance Compartment Wall on $CREW_CONFIG_DIR,
//             and blocks hard-coded secrets (raw or Base64/escape-obfuscated).
//   paranoid: also blocks pipe-to-shell installs, disabled TLS checks,
//             world-writable permissions, skipped git hooks, and literal credentials.
//   lite/off: does nothing.

const path = require('path');
const { readInput, readLevel, crewConfigDir, recordGuardBlock, emitDeny,   stateDir,
  defaultLevel,
} = require('./lib');
const {
  CREW_POLICY_FILE,
  RAINMAKER_INBOX_FILE,
  MAX_JSONL_LINE_BYTES,
  stripInvisibleChars,
  normalizeUnicode,
  decodeJsonEscapes,
  decodeUrlPercent,
  buildInspectionViews,
  findSensitiveMatch,
  checkPropellerheadJson,
  checkCrewStoreJson,
} = require('./decomp');
const { CREW_PIPELINE_ORDER, getSiblingStoreFiles } = require('./ensemble');
const { UNTRUSTED_PAYLOAD_RE, REGULATED_MARKING_RE } = require('./memory');

const CREW_STORE_PATTERN = new RegExp(
  `(?:^|[\\\\/])(?:\\.(?:${CREW_PIPELINE_ORDER.join('|')})\\.json|\\.rainmaker-inbox\\.jsonl)$`
);

const FILE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'write_file',
  'edit_file',
]);

const EDIT_TOOLS = new Set([
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'edit_file',
]);

const SHELL_TOOLS = new Set(['bash', 'shell', 'run_command', 'terminal']);

const SECRETS = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)(?![A-Z0-9]*EXAMPLE)[A-Z0-9]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Stripe live key', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-[A-Za-z0-9_-]*T3BlbkFJ[A-Za-z0-9_-]+/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
];

const GENERIC_SECRET = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;
const PLACEHOLDER = /(example|changeme|change_me|dummy|placeholder|your[_-]|xxxx|\*\*\*\*|<[^>]+>|\$\{|process\.env|os\.environ|getenv|test|fake|redacted)/i;

const UNSAFE_CODE = [
  ['TLS verification turned off', /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|CURLOPT_SSL_VERIFYPEER\s*,\s*(?:false|0)/],
];

const UNSAFE_SHELL = [
  ['piping a download straight into a shell', /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/],
  ['TLS verification turned off', /\bcurl\b[^\n;&|]*\s(?:-k|--insecure)\b|NODE_TLS_REJECT_UNAUTHORIZED=0|GIT_SSL_NO_VERIFY=(?:1|true)|\bgit\s+config\b[^\n]*http\.sslVerify\s+false/],
  ['world-writable permissions', /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx|o\+w)\b/],
  ['skipping git hooks', /\bgit\s+(?:commit|push)\b[^\n;&|]*\s--no-verify\b/],
];

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function normalizeToolName(toolName) {
  return String(toolName || '').trim().toLowerCase();
}

function normalizeSegmentForBoundary(seg) {
  return String(seg || '')
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
}

function normalizePosix(rawPath, cwdPosix = '') {
  let s = stripInvisibleChars(String(rawPath || '')).trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  if (s.includes('\\u') || s.includes('\\U') || s.includes('\\x') || s.includes('\\X')) {
    s = decodeJsonEscapes(s);
  }
  if (s.includes('%')) {
    s = decodeUrlPercent(s);
  }
  s = normalizeUnicode(s).replace(/\\/g, '/');
  if (cwdPosix && !s.startsWith('/') && !/^[A-Za-z]:\//.test(s)) {
    return path.posix.normalize(path.posix.join(cwdPosix, s));
  }
  return path.posix.normalize(s);
}

function extractFilePath(toolInput) {
  const inp = toolInput && typeof toolInput === 'object' ? toolInput : {};
  return String(
    inp.file_path ||
      inp.filePath ||
      inp.notebook_path ||
      inp.notebookPath ||
      inp.path ||
      inp.target_file ||
      inp.Path ||
      ''
  );
}

function payload(tool, input) {
  const t = normalizeToolName(tool);
  const i = input || {};
  switch (t) {
    case 'write':
    case 'write_file':
      return i.content ?? i.Content ?? '';
    case 'edit':
    case 'edit_file':
      return i.new_string ?? i.newString ?? i.replacement ?? i.Replacement ?? '';
    case 'multiedit':
    case 'multi_edit':
      return (i.edits || []).map((e) => e && (e.new_string ?? e.newString ?? e.replacement ?? '')).join('\n');
    case 'notebookedit':
    case 'notebook_edit':
      return i.new_source ?? i.newSource ?? i.content ?? '';
    case 'bash':
    case 'shell':
    case 'run_command':
    case 'terminal':
      return i.command ?? i.cmd ?? i.CommandLine ?? '';
    default:
      return '';
  }
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function splitShellSegments(command) {
  const segments = [];
  let cur = '';
  let quote = null;
  let escape = false;
  const s = String(command || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|' && next !== '>') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

// Extracts normalized POSIX paths that a Bash command attempts to mutate
// (redirects, rm, mv, cp dest, sed -i, tee, truncate, dd of=, shred, unlink, inline node/python/ruby writes).
function extractShellMutatedPaths(command) {
  const targets = [];
  const raw = String(command || '');
  if (!raw.trim()) return targets;

  const redirRe = /(?:^|[^<])(?:\d+|&)?(?:>>?|>\||<>)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g;
  let m;
  while ((m = redirRe.exec(raw)) !== null) {
    const t = m[1];
    if (t && !t.startsWith('&')) {
      targets.push({ op: 'redirect', raw: t, norm: normalizePosix(t), line: lineOf(raw, m.index) });
    }
  }

  const segments = splitShellSegments(raw);
  let simCwd = '';
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tk = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tk)) {
        idx += 1;
        continue;
      }
      if (tk === 'sudo' || tk === 'env' || tk === 'command' || tk === 'nohup') {
        idx += 1;
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;

    const cmd = path.posix.basename(tokens[idx]).toLowerCase();
    const args = tokens.slice(idx + 1);

    if (cmd === 'cd' && args[0]) {
      simCwd = normalizePosix(args[0], simCwd);
      continue;
    }

    const pushArgPath = (op, p) => {
      if (!p || p === '-' || p === '--') return;
      targets.push({ op, raw: p, norm: normalizePosix(p, simCwd), line: 1 });
    };

    if (
      cmd === 'rm' ||
      cmd === 'unlink' ||
      cmd === 'shred' ||
      cmd === 'rmdir' ||
      cmd === 'touch' ||
      cmd === 'chmod' ||
      cmd === 'chown' ||
      cmd === 'chattr' ||
      cmd === 'sponge'
    ) {
      for (const a of args) {
        if (!a.startsWith('-')) pushArgPath(cmd, a);
      }
    } else if (cmd === 'truncate') {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-s' || a === '--size' || a === '-r' || a === '--reference') {
          i += 1;
          continue;
        }
        if (!a.startsWith('-')) pushArgPath('truncate', a);
      }
    } else if (cmd === 'mv') {
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-t' || a === '--target-directory') {
          if (args[i + 1]) pushArgPath('mv', args[i + 1]);
          i += 1;
          continue;
        }
        if (a.startsWith('--target-directory=')) {
          pushArgPath('mv', a.slice('--target-directory='.length));
          continue;
        }
        if (!a.startsWith('-')) pos.push(a);
      }
      for (const p of pos) pushArgPath('mv', p);
    } else if (cmd === 'cp' || cmd === 'install' || cmd === 'ln') {
      const pos = [];
      let targetDir = null;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-t' || a === '--target-directory') {
          targetDir = args[i + 1] || null;
          i += 1;
          continue;
        }
        if (a.startsWith('--target-directory=')) {
          targetDir = a.slice('--target-directory='.length);
          continue;
        }
        if (!a.startsWith('-')) pos.push(a);
      }
      if (targetDir) {
        pushArgPath(cmd, targetDir);
        for (const src of pos) {
          pushArgPath(cmd, path.posix.join(normalizePosix(targetDir, simCwd), path.posix.basename(normalizePosix(src))));
        }
      } else if (pos.length >= 2) {
        const dest = pos[pos.length - 1];
        pushArgPath(cmd, dest);
        for (let i = 0; i < pos.length - 1; i++) {
          pushArgPath(cmd, path.posix.join(normalizePosix(dest, simCwd), path.posix.basename(normalizePosix(pos[i]))));
        }
      } else if (pos.length === 1) {
        pushArgPath(cmd, pos[0]);
      }
    } else if (cmd === 'git') {
      const sub = (args[0] || '').toLowerCase();
      if (sub === 'rm' || sub === 'mv' || sub === 'clean' || sub === 'checkout' || sub === 'restore') {
        for (const a of args.slice(1)) {
          if (!a.startsWith('-')) pushArgPath(`git ${sub}`, a);
        }
      }
    } else if (cmd === 'tee') {
      for (const a of args) {
        if (!a.startsWith('-')) pushArgPath('tee', a);
      }
    } else if (cmd === 'dd') {
      for (const a of args) {
        if (a.startsWith('of=')) pushArgPath('dd', a.slice(3));
      }
    } else if (cmd === 'sed' || cmd === 'gsed') {
      const hasInPlace = args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='));
      if (hasInPlace) {
        for (const a of args) {
          if (!a.startsWith('-') && (a.includes('/') || a.includes('.ai-audit') || a.includes('.crew.json') || a.endsWith('.json') || a.endsWith('.jsonl') || a.endsWith('.yaml'))) {
            pushArgPath('sed -i', a);
          }
        }
      }
    } else if (cmd === 'perl' && args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
      for (const a of args) {
        if (!a.startsWith('-')) pushArgPath('perl -i', a);
      }
    } else if (cmd === 'find') {
      if (args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir')) {
        for (const a of args) {
          if (a.startsWith('-')) break;
          pushArgPath('find', a);
        }
      }
    } else if (cmd === 'sqlite3') {
      if (/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|VACUUM|REPLACE|ATTACH)\b/i.test(seg)) {
        for (const a of args) {
          if (!a.startsWith('-')) pushArgPath('sqlite3', a);
        }
      }
    } else if (cmd === 'node' || cmd === 'python' || cmd === 'python3' || cmd === 'ruby') {
      const mutatesFs =
        /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdirSync|renameSync|truncateSync|copyFileSync|createWriteStream|os\.remove|os\.unlink|shutil\.rmtree|Path\([^)]+\)\.write_|open\([^)]*['"][wax+])/i.test(
          seg
        );
      if (mutatesFs) {
        const quotedStrings = seg.match(/["']([^"'\n]+)["']/g) || [];
        for (const q of quotedStrings) {
          const inner = q.slice(1, -1);
          if (
            inner.includes('.ai-audit') ||
            inner.includes('.crew.json') ||
            inner.includes('memory/') ||
            inner.includes('enclaves/') ||
            inner.endsWith('.jsonl') ||
            inner.endsWith('.json')
          ) {
            pushArgPath(`${cmd}-fs`, inner);
          }
        }
      }
    }
  }

  return targets;
}

// 1. Fail-closed VIBES protection on ALL paths under .ai-audit/** (closes aiM + aiU)
function isVibesProtectedPath(normPath) {
  if (!normPath) return false;
  const segments = String(normPath).replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.some((seg) => normalizeSegmentForBoundary(seg) === '.ai-audit');
}

function findVibesTamper(tool, input) {
  const t = normalizeToolName(tool);
  const i = input || {};
  if (SHELL_TOOLS.has(t)) {
    const rawCmd = String(payload(tool, i) || '');
    const targets = extractShellMutatedPaths(rawCmd);
    for (const target of targets) {
      if (isVibesProtectedPath(target.norm)) {
        return { where: target.norm, line: target.line || 1 };
      }
    }
    return null;
  }
  if (FILE_TOOLS.has(t)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (isVibesProtectedPath(norm)) return { where: rawPath, line: 1 };
  }
  return null;
}

// 2. Read-only .crew.json protection
function isCrewPolicyPath(normPath) {
  if (!normPath) return false;
  const segments = String(normPath).replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.some((seg) => normalizeSegmentForBoundary(seg) === CREW_POLICY_FILE);
}

function findCrewPolicyTamper(tool, input) {
  const t = normalizeToolName(tool);
  const i = input || {};
  if (FILE_TOOLS.has(t)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (isCrewPolicyPath(norm)) return { where: rawPath, line: 1 };
    return null;
  }
  if (SHELL_TOOLS.has(t)) {
    const targets = extractShellMutatedPaths(payload(tool, i));
    for (const target of targets) {
      if (isCrewPolicyPath(target.norm)) return { where: target.norm, line: target.line || 1 };
    }
  }
  return null;
}

const ACTIVE_PERSONA_RE = /^[a-z][a-z0-9-]{0,31}$/;

function getActiveCrewPersona(env = process.env) {
  const raw = String((env && (env.CREW_PERSONA_ID || env.CREW_ACTIVE_PERSONA)) || '').trim().toLowerCase();
  return ACTIVE_PERSONA_RE.test(raw) ? raw : '';
}

// 3. Dynamic sibling persona store protection (loads $CREW_CONFIG_DIR/registry/personas/*.json + 13-persona fallback)
function getDynamicSiblingStoreSet(env = process.env) {
  const storeOwner = getActiveCrewPersona(env) || 'propellerhead';
  const files = getSiblingStoreFiles(storeOwner, env);
  return new Set(files.map((f) => String(f).toLowerCase()));
}

function findSiblingStoreTamper(tool, input, env = process.env) {
  const t = normalizeToolName(tool);
  const i = input || {};
  const siblingSet = getDynamicSiblingStoreSet(env);

  if (FILE_TOOLS.has(t)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    const base = normalizeSegmentForBoundary(path.posix.basename(norm));
    if (siblingSet.has(base)) {
      return { storeFile: base, where: rawPath };
    }
    return null;
  }
  if (SHELL_TOOLS.has(t)) {
    const targets = extractShellMutatedPaths(payload(tool, i));
    for (const target of targets) {
      const base = normalizeSegmentForBoundary(path.posix.basename(target.norm));
      if (siblingSet.has(base)) {
        return { storeFile: base, where: target.norm, op: target.op };
      }
    }
  }
  return null;
}

// 4. Unified $CREW_CONFIG_DIR Memory Anti-Poisoning & Hard Compliance Compartment Wall
function classifyMemoryTarget(normPath, env = process.env) {
  if (!normPath) return null;
  const p = normPath.replace(/\/+$/, '');
  const resolvedCrew = normalizePosix(path.resolve(crewConfigDir(env || process.env)));
  const isInsideCrewMemory = p.startsWith(`${resolvedCrew}/memory/`) || p === `${resolvedCrew}/memory`;
  const isInsideCrewEnclave = p.startsWith(`${resolvedCrew}/enclaves/`) || p === `${resolvedCrew}/enclaves`;

  const matchesEnclavePattern = /(?:^|\/)enclaves\/[^/]+\//.test(p);
  const matchesCommercialPattern =
    !matchesEnclavePattern &&
    !isInsideCrewEnclave &&
    (/(?:^|\/)memory\/agents\/[^/]+(?:\/|$)/.test(p) ||
      /(?:^|\/)memory\/teams\/[^/]+(?:\/|$)/.test(p) ||
      /(?:^|\/)memory\/grpo-signals\.jsonl$/.test(p) ||
      isInsideCrewMemory);

  if (!matchesEnclavePattern && !isInsideCrewEnclave && !matchesCommercialPattern) {
    return null;
  }

  const isRegulatedPath = matchesEnclavePattern || isInsideCrewEnclave;
  const isPreferences = /(?:^|\/)preferences\.jsonl$/.test(p);
  const isLearnedSkills = /(?:^|\/)learned-skills(?:\/|$)/.test(p);
  const isJsonl = p.endsWith('.jsonl');

  return {
    kind: isRegulatedPath ? 'enclave-memory' : 'commercial-memory',
    isRegulatedPath,
    isJsonl,
    isProtectedBucket: isPreferences || isLearnedSkills,
    isGrpo: path.posix.basename(p) === 'grpo-signals.jsonl',
    path: p,
  };
}

function validateMemoryContent(target, text, isFullWrite) {
  const raw = String(text || '');
  const views = buildInspectionViews(raw);

  for (const v of views) {
    if (target.isProtectedBucket) {
      const untrustedMatch = UNTRUSTED_PAYLOAD_RE.exec(v.text);
      if (untrustedMatch) {
        return `Anti-Memory-Poisoning Gate blocked untrusted marker ${untrustedMatch[0]} targeting "${target.path}".`;
      }
      if (/"trustTier"\s*:\s*"untrusted"/i.test(v.text) || /^trustTier\s*:\s*["']?untrusted["']?\s*$/im.test(v.text)) {
        return `Anti-Memory-Poisoning Gate blocked trustTier "untrusted" targeting "${target.path}".`;
      }
    }

    if (!target.isRegulatedPath) {
      const markingMatch = REGULATED_MARKING_RE.exec(v.text);
      if (markingMatch) {
        return `Compartment Wall blocked regulated marking "${markingMatch[0].trim()}" in commercial memory path "${target.path}".`;
      }
      if (/"classification"\s*:\s*"(?:cmmc|finsec|hipaa)"/i.test(v.text)) {
        return `Compartment Wall blocked regulated classification inside commercial path "${target.path}".`;
      }
      if (target.isGrpo && /"enclaveId"\s*:\s*"[a-z0-9-]+"/i.test(v.text)) {
        return `Compartment Wall blocked enclave GRPO signal leaking into commercial "${target.path}".`;
      }
    }
  }

  if (target.isJsonl) {
    if (raw.includes('\r')) {
      return `Memory JSONL "${target.path}" must use LF-only line endings (CR/CRLF forbidden).`;
    }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const byteLen = Buffer.byteLength(line, 'utf8');
      if (byteLen >= MAX_JSONL_LINE_BYTES) {
        return `Memory JSONL line ${i + 1} in "${target.path}" exceeds strict < ${MAX_JSONL_LINE_BYTES} UTF-8 byte limit (${byteLen} bytes).`;
      }
      if (findSensitiveMatch(line)) {
        return `Memory JSONL "${target.path}" contains uncensored sensitive value, secret, or local path.`;
      }
      if (isFullWrite || line.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return `Line ${i + 1} of memory JSONL "${target.path}" must be a JSON object.`;
          }
        } catch {
          return `Invalid JSON on line ${i + 1} of memory JSONL "${target.path}".`;
        }
      }
    }
  } else if (findSensitiveMatch(raw)) {
    return `Memory file "${target.path}" contains uncensored sensitive value, secret, or local path.`;
  }

  return null;
}

function findMemoryPoisoning(tool, input, env = process.env) {
  const t = normalizeToolName(tool);
  const i = input || {};
  if (FILE_TOOLS.has(t)) {
    const norm = normalizePosix(extractFilePath(i));
    const target = classifyMemoryTarget(norm, env);
    if (!target) return null;
    return validateMemoryContent(target, payload(tool, i), !EDIT_TOOLS.has(t));
  }
  if (SHELL_TOOLS.has(t)) {
    const cmd = String(payload(tool, i) || '');
    for (const target of extractShellMutatedPaths(cmd)) {
      const memTarget = classifyMemoryTarget(target.norm, env);
      if (!memTarget) continue;
      const reason = validateMemoryContent(memTarget, cmd, false);
      if (reason) return reason;
    }
  }
  return null;
}

function findSecret(text, level) {
  const raw = String(text || '');
  // 1. Direct scan on raw text (preserves exact line numbers)
  for (const [kind, re] of SECRETS) {
    const m = re.exec(raw);
    if (m) return { kind, line: lineOf(raw, m.index) };
  }
  // 2. Multi-view scan (unicode-unescaped, URL-decoded, Base64-decoded) for high-confidence secrets
  const views = buildInspectionViews(raw);
  for (const v of views) {
    if (v.view === 'raw') continue;
    for (const [kind, re] of SECRETS) {
      const m = re.exec(v.text);
      if (m) return { kind: `${kind} [${v.view}]`, line: 1 };
    }
  }
  if (level === 'paranoid') {
    const m = GENERIC_SECRET.exec(raw);
    if (m && !PLACEHOLDER.test(m[1])) return { kind: 'credential assigned a literal value', line: lineOf(raw, m.index) };
  }
  return null;
}

function findUnsafe(text, list) {
  for (const [kind, re] of list) {
    const m = re.exec(text);
    if (m) return { kind, line: lineOf(text, m.index) };
  }
  return null;
}

function isPropellerheadStorePath(normPath) {
  if (!normPath) return false;
  return normalizeSegmentForBoundary(path.posix.basename(normPath)) === '.propellerhead.json';
}

function isRainmakerInboxPath(normPath) {
  if (!normPath) return false;
  return normalizeSegmentForBoundary(path.posix.basename(normPath)) === RAINMAKER_INBOX_FILE;
}

function check(tool, input, level, env = process.env) {
  if (level !== 'full' && level !== 'paranoid') return null;

  const t = normalizeToolName(tool);
  const i = input || {};

  // 1. Fail-closed VIBES .ai-audit/** protection (ALL files & subdirectories)
  const vibes = findVibesTamper(tool, i);
  if (vibes) {
    return `propellerhead blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact under .ai-audit/ (${vibes.where}, line ${vibes.line}). ` +
      'ALL paths under .ai-audit/** are strictly read-only audit records owned by VIBES hooks and CLIs; direct edits break SHA-256 integrity hashes and invalidate DSSE attestations.';
  }

  // 2. Read-only .crew.json protection
  const crewPolicy = findCrewPolicyTamper(tool, i);
  if (crewPolicy) {
    return `propellerhead blocked this ${tool}: .crew.json is a strictly read-only Crew policy file (${crewPolicy.where}). Only the human owner may edit .crew.json.`;
  }

  // 3. Dynamic sibling persona store protection (Single-Owner Store Rule across ALL N registered peers + 13-persona fallback)
  const sibling = findSiblingStoreTamper(tool, i, env);
  if (sibling) {
    return `propellerhead blocked this ${tool} to sibling crew store (${sibling.storeFile}): violates Single-Owner Store Rule — PropellerHead is the sole writer of .propellerhead.json and must never mutate ${sibling.storeFile}. Deposit cross-persona proposals in .rainmaker-inbox.jsonl instead.`;
  }

  // 4. Unified $CREW_CONFIG_DIR 3-Tier Memory Anti-Poisoning & Compartment Wall
  const memErr = findMemoryPoisoning(tool, i, env);
  if (memErr) {
    return `propellerhead blocked this ${tool}: ${memErr}`;
  }

  const text = String(payload(tool, i) || '');
  const rawFilePath = extractFilePath(i);
  const normFilePath = rawFilePath ? normalizePosix(rawFilePath) : '';
  const where = SHELL_TOOLS.has(t) ? 'this command' : (rawFilePath || 'this file');

  // 5. Own store (.propellerhead.json) validation across Write, Edit, MultiEdit, NotebookEdit, and mutating Bash
  if (FILE_TOOLS.has(t) && isPropellerheadStorePath(normFilePath)) {
    if (!EDIT_TOOLS.has(t)) {
      const badCfg = checkPropellerheadJson(text);
      if (badCfg) {
        return `propellerhead blocked this ${tool} to .propellerhead.json: ${badCfg}. Keep .propellerhead.json strictly censored, acyclic, conflict-free across parallel DAG slices, and root-proven.`;
      }
    } else {
      const sens = findSensitiveMatch(text);
      if (sens) {
        const viewNote = sens.view !== 'raw' ? ` [${sens.view}]` : '';
        return `propellerhead blocked this ${tool} to .propellerhead.json: sensitive value, secret, or absolute path/URL${viewNote}. Keep .propellerhead.json strictly censored.`;
      }
      // If the edit fragment is a complete JSON object, also validate structural DAG/causalChain invariants
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const badCfg = checkPropellerheadJson(text);
          if (badCfg) {
            return `propellerhead blocked this ${tool} to .propellerhead.json: ${badCfg}.`;
          }
        }
      } catch { /* partial JSON edit fragment */ }
    }
  } else if (SHELL_TOOLS.has(t)) {
    const mutated = extractShellMutatedPaths(text);
    for (const target of mutated) {
      if (isPropellerheadStorePath(target.norm)) {
        const sens = findSensitiveMatch(text);
        if (sens) {
          const viewNote = sens.view !== 'raw' ? ` [${sens.view}]` : '';
          return `propellerhead blocked this ${tool} targeting .propellerhead.json: sensitive value, secret, or absolute path/URL${viewNote}.`;
        }
      }
      if (isRainmakerInboxPath(target.norm)) {
        const sens = findSensitiveMatch(text);
        if (sens) {
          return `propellerhead blocked this ${tool} targeting .rainmaker-inbox.jsonl: contains sensitive value, secret, URL, or absolute local path.`;
        }
      }
    }
  }

  // 6. Shared lock-free PM inbox (.rainmaker-inbox.jsonl) censorship & <4096B LF-only validation
  if (FILE_TOOLS.has(t) && isRainmakerInboxPath(normFilePath)) {
    const badInbox = !EDIT_TOOLS.has(t)
      ? checkCrewStoreJson(text, RAINMAKER_INBOX_FILE)
      : (findSensitiveMatch(text)
        ? 'contains a secret, URL, internal hostname, IP address, email, or absolute local path'
        : text.includes('\r')
          ? 'JSONL file must use LF-only line endings'
          : null);
    if (badInbox) {
      return `propellerhead blocked this ${tool} to crew store (${RAINMAKER_INBOX_FILE}): ${badInbox}. Crew stores must never contain secrets, URLs, internal hostnames, IPs, or absolute local paths.`;
    }
  }

  if (!text) return null;

  // 7. High-confidence secrets across all writes & commands (raw + multi-view decoded)
  const secret = findSecret(text, level);
  if (secret) {
    return `propellerhead blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never go in code, commands, logs, or fixtures. Read it from the environment or the project\'s secret store, ' +
      'and use an obviously fake value in tests. If the user really wants this, ask them to switch to /propellerhead lite.';
  }

  // 8. Paranoid unsafe shell/code rules
  if (level === 'paranoid') {
    const unsafe = findUnsafe(text, SHELL_TOOLS.has(t) ? UNSAFE_SHELL : UNSAFE_CODE);
    if (unsafe) {
      return `propellerhead (paranoid) blocked this ${tool}: ${unsafe.kind} (${where}, line ${unsafe.line}). ` +
        'Find a safe way or ask the user to allow it and switch to /propellerhead full for that step.';
    }
  }
  return null;
}

module.exports = {
  check,
  findSecret,
  findVibesTamper,
  findCrewPolicyTamper,
  findSiblingStoreTamper,
  findMemoryPoisoning,
  getDynamicSiblingStoreSet,
  payload,
  CREW_STORE_PATTERN,
};

if (require.main === module) {
  (async () => {
    if (process.env.PROPELLERHEAD_GUARD === '0') return;
    const input = await readInput();
    const _sid = input.session_id || input.sessionId || '';
    const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
    const _actRes = _act.resolveActivation('propellerhead', _sid, process.env, {
      personaStateDir: _sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!_actRes.active) return;
    const reason = check(input.tool_name, input.tool_input, _actRes.level, process.env);
    if (reason) {
      const kind = reason.includes('VIBES')
        ? 'vibes-tamper'
        : reason.includes('sibling crew store') || reason.includes('.crew.json')
          ? 'single-owner-store'
          : reason.includes('Anti-Memory-Poisoning') || reason.includes('Compartment Wall')
            ? 'memory-guard'
            : reason.includes('.propellerhead.json') || reason.includes('crew store')
              ? 'config-censor'
              : reason.includes('(paranoid)')
                ? 'unsafe-op'
                : 'secret';
      recordGuardBlock(input.session_id, kind, input.cwd || process.cwd());
      emitDeny(reason);
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
