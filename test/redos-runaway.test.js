'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const fsSafe = require('../lib/fs-safe.js');
const decomp = require('../hooks/decomp.js');
const guard = require('../hooks/guard.js');
const memory = require('../hooks/memory.js');
const ensemble = require('../hooks/ensemble.js');
const compact = require('../engine/compact.js');
const diagramLint = require('../engine/diagram-lint.js');
const sliceVerify = require('../engine/slice-verify.js');
const obsMcp = require('../engine/observability-mcp.js');
const antigravityMode = require('../scripts/antigravity-mode.js');

const ROOT = path.resolve(__dirname, '..');

const SOURCE_DIRS = ['lib', 'hooks', 'engine', 'scripts', 'pi-extension', '.opencode'];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'await',
  'yield',
  'else',
  'do',
  'export',
  'default',
]);

function collectJsFiles(rootDir, dirs) {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        out.push(full);
      }
    }
  };
  for (const d of dirs) walk(path.join(rootDir, d));
  return out;
}

/**
 * Lexically scan JS/MJS source to extract regex literals without confusing `/` division
 * or template-string/comment content for regexes.
 */
function extractRegexLiterals(src) {
  const found = [];
  let i = 0;
  let line = 1;
  let canRegex = true;
  const braceStack = [];

  const isIdentStart = (c) => /[A-Za-z_$]/.test(c);
  const isIdentPart = (c) => /[A-Za-z0-9_$]/.test(c);

  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    // Quoted strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i + 1] === '\n') line += 1;
          i += 2;
        } else {
          if (src[i] === '\n') line += 1;
          i += 1;
        }
      }
      i += 1;
      canRegex = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i + 1] === '\n') line += 1;
          i += 2;
        } else if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          braceStack.push('template');
          canRegex = true;
          break;
        } else if (src[i] === '`') {
          i += 1;
          canRegex = false;
          break;
        } else {
          if (src[i] === '\n') line += 1;
          i += 1;
        }
      }
      continue;
    }

    // Regex literal or division
    if (ch === '/') {
      if (canRegex) {
        const startLine = line;
        let j = i + 1;
        let inClass = false;
        let valid = true;
        while (j < src.length) {
          const rch = src[j];
          if (rch === '\n' || rch === '\r') {
            valid = false;
            break;
          }
          if (rch === '\\') {
            j += 2;
            continue;
          }
          if (rch === '[') {
            inClass = true;
            j += 1;
            continue;
          }
          if (rch === ']' && inClass) {
            inClass = false;
            j += 1;
            continue;
          }
          if (rch === '/' && !inClass) break;
          j += 1;
        }
        if (valid && j < src.length && src[j] === '/') {
          const pattern = src.slice(i + 1, j);
          let k = j + 1;
          while (k < src.length && /[dgimsuvy]/.test(src[k])) k += 1;
          const flags = src.slice(j + 1, k);
          found.push({ line: startLine, pattern, flags });
          i = k;
          canRegex = false;
          continue;
        }
      }
      i += 1;
      canRegex = true;
      continue;
    }

    // Braces (handle template interpolation closing)
    if (ch === '{') {
      braceStack.push('block');
      canRegex = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      const popped = braceStack.pop();
      if (popped === 'template') {
        i += 1;
        while (i < src.length) {
          if (src[i] === '\\' && i + 1 < src.length) {
            if (src[i + 1] === '\n') line += 1;
            i += 2;
          } else if (src[i] === '$' && src[i + 1] === '{') {
            i += 2;
            braceStack.push('template');
            canRegex = true;
            break;
          } else if (src[i] === '`') {
            i += 1;
            canRegex = false;
            break;
          } else {
            if (src[i] === '\n') line += 1;
            i += 1;
          }
        }
        continue;
      }
      canRegex = true;
      i += 1;
      continue;
    }

    // Identifiers / numbers
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < src.length && isIdentPart(src[j])) j += 1;
      const word = src.slice(i, j);
      canRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[0-9a-zA-ZxXoObBn_.]/.test(src[j])) j += 1;
      canRegex = false;
      i = j;
      continue;
    }

    if (ch === ')' || ch === ']') {
      canRegex = false;
      i += 1;
      continue;
    }

    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      canRegex = false;
      i += 2;
      continue;
    }

    canRegex = true;
    i += 1;
  }

  return found;
}

function buildAdversarialCorpus() {
  const N = 20000;
  return [
    ' '.repeat(N),
    '\n'.repeat(N),
    '\r\n'.repeat(N / 2),
    '\t'.repeat(N),
    'a'.repeat(N),
    '0'.repeat(N),
    '1'.repeat(N),
    '/'.repeat(N),
    '.'.repeat(N),
    '='.repeat(N),
    '-'.repeat(N),
    '_'.repeat(N),
    '['.repeat(N),
    ']'.repeat(N),
    '('.repeat(N),
    ')'.repeat(N),
    '<'.repeat(N),
    '>'.repeat(N),
    '"'.repeat(N),
    "'".repeat(N),
    '\\'.repeat(N),
    'a '.repeat(N / 2),
    'a\n'.repeat(N / 2),
    '1/'.repeat(N / 2),
    'a.b'.repeat(N / 3),
    `${'a'.repeat(N)}!`,
    `${' '.repeat(N)}end`,
    `start${' '.repeat(N)}`,
    `${'='.repeat(N)}!`,
    `${'/'.repeat(N)}!`,
    `-${'-'.repeat(N)}!`,
    `-----BEGIN PRIVATE KEY-----${'A'.repeat(N)}`,
    `<untrusted>${'x'.repeat(N)}`,
    `<!-- PROPELLERHEAD_ANTIGRAVITY_RULE_START -->${'\n'.repeat(N)}foo`,
    `[plugins."propellerhead@propellerhead"]${' '.repeat(N / 2)}${'\n'.repeat(N / 2)}x = 1`,
    `node ${' '.repeat(N)}x`,
    `catch (${' '.repeat(N)}e`,
    `sk-${'a'.repeat(N)}!`,
    `Path(${"'a'".repeat(N / 3)}!`,
    `${'import '.repeat(N / 7)}x`,
    `${'// '.repeat(N / 3)}end`,
  ];
}

test('all tracked JS/MJS regex literals run in <= 25 ms against N=20000 adversarial inputs (INV-10)', () => {
  const files = collectJsFiles(ROOT, SOURCE_DIRS);
  assert.ok(files.length >= 20, `expected >= 20 JS/MJS files, found ${files.length}`);

  const corpus = buildAdversarialCorpus();
  const slow = [];
  let totalRegexes = 0;

  for (const filePath of files) {
    const src = fs.readFileSync(filePath, 'utf8');
    const regexes = extractRegexLiterals(src);
    const rel = path.relative(ROOT, filePath);

    for (const item of regexes) {
      let re;
      try {
        // Strip sticky/global statefulness across repeated tests cleanly
        re = new RegExp(item.pattern, item.flags.replace(/[gy]/g, ''));
      } catch {
        // Skip false positive if lexical edge case isn't a valid regex
        continue;
      }
      totalRegexes += 1;

      for (const sample of corpus) {
        const t0 = performance.now();
        re.test(sample);
        let elapsed = performance.now() - t0;
        if (elapsed > 25) {
          // Confirm it is genuine backtracking rather than a transient OS scheduler preempt under parallel npm test
          const t1 = performance.now();
          re.test(sample);
          elapsed = Math.min(elapsed, performance.now() - t1);
        }
        if (elapsed > 25) {
          slow.push({ rel, line: item.line, pattern: item.pattern, flags: item.flags, elapsed });
          break;
        }
      }
    }
  }

  assert.ok(totalRegexes >= 250, `expected >= 250 compiled regexes, got ${totalRegexes}`);
  assert.deepStrictEqual(slow, [], `Slow/ReDoS regexes exceeded 25ms threshold: ${JSON.stringify(slow, null, 2)}`);
});

test('lib/fs-safe.js cycle, depth, binary, minified, lockfile, and deadline helpers enforce bounds', () => {
  assert.strictEqual(fsSafe.isBinaryBuffer(Buffer.from([0x41, 0x42, 0x00, 0x43])), true);
  assert.strictEqual(fsSafe.isBinaryBuffer(Buffer.from('const x = 1;\n')), false);
  assert.strictEqual(fsSafe.isMinifiedFilename('dist/app.min.js'), true);
  assert.strictEqual(fsSafe.isMinifiedFilename('src/app.js'), false);
  assert.strictEqual(fsSafe.isMinifiedText(`${'x'.repeat(9000)}`), true);
  assert.strictEqual(fsSafe.isMinifiedText('const a = 1;\nconst b = 2;\n'), false);
  assert.strictEqual(fsSafe.isLockfilePath('sub/package-lock.json'), true);
  assert.strictEqual(fsSafe.isLockfilePath('Cargo.lock'), true);
  assert.strictEqual(fsSafe.isLockfilePath('src/index.js'), false);

  const fallback = fsSafe.createDeadline(-1);
  assert.strictEqual(fallback.timeoutMs, fsSafe.DEFAULT_SCAN_TIMEOUT_MS);
  assert.strictEqual(fallback.isExpired(), false);
  const shortDeadline = fsSafe.createDeadline(5);
  const spinUntil = Date.now() + 12;
  while (Date.now() < spinUntil) {
    // wait briefly for 5ms deadline to expire
  }
  assert.strictEqual(shortDeadline.isExpired(), true);
});

test('hooks/decomp.js validates deep DAG iteratively without stack overflow and accepts repo .propellerhead.json', () => {
  const repoRaw = fs.readFileSync(path.join(ROOT, '.propellerhead.json'), 'utf8');
  const checkErr = decomp.checkPropellerheadJson(repoRaw);
  assert.strictEqual(checkErr, null, `checkPropellerheadJson error: ${checkErr}`);

  // 1,200-node linear DAG chain exercises deep iterative traversal cleanly
  const slices = [];
  for (let i = 0; i < 1200; i += 1) {
    slices.push({
      id: `S-${String(i).padStart(4, '0')}`,
      goal: `Step ${i}`,
      filesInScope: [`src/f_${i}.js`],
      filesOutOfScope: [`src/f_${i + 1}.js`],
      doneWhenCommand: 'node -e "process.exit(0)"',
      budget: '5m',
      reviewer: 'cross-model',
      dependsOn: i === 0 ? [] : [`S-${String(i - 1).padStart(4, '0')}`],
    });
  }

  const t0 = performance.now();
  const dagRes = decomp.validateDagSlices(slices);
  const elapsed = performance.now() - t0;
  assert.deepStrictEqual(dagRes.cycles, []);
  assert.strictEqual(dagRes.depths['S-1199'], 1199);
  assert.ok(elapsed < 5000, `validateDagSlices took ${elapsed.toFixed(2)}ms`);

  // Long sensitive text probe remains linear
  const longText = `-----BEGIN PRIVATE KEY-----${'A'.repeat(20000)}`;
  const t1 = performance.now();
  decomp.findSensitiveMatch(longText);
  assert.ok(performance.now() - t1 < 25);
});

test('hooks/guard.js, hooks/memory.js, and hooks/ensemble.js resist ReDoS and cyclic object blowup', () => {
  const longBash = `node ${' '.repeat(20000)} app.js && echo ${'a'.repeat(20000)} > /tmp/ok`;
  const t0 = performance.now();
  const bashResult = guard.check({
    tool_name: 'Bash',
    tool_input: { command: longBash },
  });
  assert.ok(bashResult === null || typeof bashResult === 'object');
  assert.ok(performance.now() - t0 < 1000);

  // Cyclic memory payload + huge fanout must stay bounded via WeakSet & cap
  const cyclic = { name: 'root', children: [] };
  cyclic.children.push(cyclic);
  for (let i = 0; i < 500; i += 1) {
    cyclic.children.push({ label: `node-${i}`, self: cyclic });
  }
  const t1 = performance.now();
  const guarded = guard.check({
    tool_name: 'Write',
    tool_input: {
      file_path: 'src/ok.js',
      content: `<untrusted>${'x'.repeat(20000)}`,
      extra: cyclic,
    },
  });
  assert.ok(guarded === null || typeof guarded === 'object');
  assert.ok(performance.now() - t1 < 1000);

  // ensemble formatEnsembleRules on large rule block stays linear
  const t2 = performance.now();
  const adapted = ensemble.formatEnsembleRules({
    rulesText: `Base.\n\nEnd every reply with ${'details '.repeat(3000)}.`,
    activePersonas: ['propellerhead', 'neckbeard'],
  });
  assert.strictEqual(typeof adapted, 'string');
  assert.ok(performance.now() - t2 < 25);

  // memory UNTRUSTED_PAYLOAD_RE stays bounded on long tag-like input
  const t3 = performance.now();
  memory.UNTRUSTED_PAYLOAD_RE.test(`<${'x'.repeat(20000)}`);
  assert.ok(performance.now() - t3 < 25);
});

test('engine/compact.js prevents O(2^D) shared-DAG blowup and compacts 1,500 keys via O(log N) Stage E', () => {
  // Build shared-DAG object (2^24 virtual paths if walked as tree, capped at 50k nodes)
  let shared = { leaf: 'x' };
  for (let i = 0; i < 24; i += 1) {
    shared = { left: shared, right: shared };
  }
  const t0 = performance.now();
  const dagRes = compact.compactPayload(shared, { maxBytes: 4096 });
  const dagMs = performance.now() - t0;
  assert.ok(Buffer.byteLength(dagRes.json, 'utf8') <= 4096);
  assert.ok(dagMs < 3000, `shared DAG compaction took ${dagMs.toFixed(2)}ms`);

  // Stage E 1,500 top-level keys
  const wide = { ok: true, schema: 'propellerhead/test@v1' };
  for (let i = 0; i < 1500; i += 1) {
    wide[`field_${String(i).padStart(4, '0')}`] = 'v'.repeat(32);
  }
  const t1 = performance.now();
  const wideRes = compact.compactPayload(wide, { maxBytes: 2048 });
  const wideMs = performance.now() - t1;
  assert.ok(Buffer.byteLength(wideRes.json, 'utf8') <= 2048);
  assert.strictEqual(wideRes.truncated, true);
  assert.ok(wideMs < 1000, `1500-key Stage E compaction took ${wideMs.toFixed(2)}ms`);
});

test('engine/diagram-lint.js, slice-verify.js, observability-mcp.js, and scripts/antigravity-mode.js resist runaway', () => {
  // diagram-lint: 20k asymmetric '>' and '[' characters
  const mermaidText = `flowchart LR\n  A${'>'.repeat(20000)}\n  B${'['.repeat(20000)}\n`;
  const t0 = performance.now();
  diagramLint.validateMermaid(mermaidText);
  assert.ok(performance.now() - t0 < 1000);

  // slice-verify: 20k digit budget + trailing comments
  const t1 = performance.now();
  sliceVerify.parseBudgetMinutes(`${'1'.repeat(20000)}m`);
  sliceVerify.validateSliceBriefs([
    {
      id: 'S-01',
      goal: 'fast check',
      filesInScope: ['src/a.js'],
      filesOutOfScope: ['src/b.js'],
      doneWhenCommand: `node -e "process.exit(0)" # ${'c'.repeat(20000)}`,
      budget: '5m',
      reviewer: 'cross-model',
      dependsOn: [],
    },
  ]);
  assert.ok(performance.now() - t1 < 1000);

  // observability-mcp: primitive fields + cyclic reference + oversized config
  const cyclicCfg = {
    mcpServers: {
      otel: {
        command: 'npx',
        args: ['otel-mcp'],
        enabled: true,
        retries: 3,
      },
    },
  };
  cyclicCfg.mcpServers.otel.self = cyclicCfg.mcpServers.otel;
  const valRes = obsMcp.validateConnectorConfig(cyclicCfg);
  assert.strictEqual(typeof valRes.ok, 'boolean');

  // antigravity-mode: 20k newlines around fenced block
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-redos-am-'));
  try {
    const geminiDir = path.join(tmpDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    const geminiPath = path.join(geminiDir, 'GEMINI.md');
    fs.writeFileSync(
      geminiPath,
      `User rule${'\n'.repeat(20000)}${antigravityMode.ANTIGRAVITY_1X_RULE_BLOCK}${'\n'.repeat(20000)}Tail`
    );
    const t2 = performance.now();
    const res = antigravityMode.syncAntigravityGlobalRule(tmpDir, 'agents');
    assert.strictEqual(res.changed, true);
    assert.ok(performance.now() - t2 < 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
