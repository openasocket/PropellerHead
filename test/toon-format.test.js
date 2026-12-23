'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const {
  MAX_TOON_OUTPUT_BYTES,
  DEFAULT_FEED_TOON_MAX_BYTES,
  MAX_TOON_DEPTH,
  VALID_OUTPUT_FORMATS,
  VALID_TOON_DELIMITERS,
  ToonFormatError,
  isUniformPrimitiveObjectArray,
  encodeToon,
  capToonPayload,
  estimateToonSavings,
  parseOutputFormatFlag,
} = require('../engine/toon-format');
const {
  MAX_OUTPUT_BYTES,
  resolveOutputFormat,
  compactToonPayload,
  emitCompactOutput,
} = require('../engine/compact');
const { auditArchitecture } = require('../engine/arch-audit');
const { queryGraph } = require('../engine/graph-query');
const { scanVariants } = require('../engine/variant-scan');
const { verifySlices } = require('../engine/slice-verify');

const ARCH_AUDIT_CLI = path.join(ROOT, 'engine', 'arch-audit.js');
const GRAPH_QUERY_CLI = path.join(ROOT, 'engine', 'graph-query.js');
const VARIANT_SCAN_CLI = path.join(ROOT, 'engine', 'variant-scan.js');
const SLICE_VERIFY_CLI = path.join(ROOT, 'engine', 'slice-verify.js');

function makeTmpDir(t, prefix = 'ph-toon-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeFiles(rootDir, filesMap) {
  for (const [relPath, content] of Object.entries(filesMap)) {
    const absPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
}

function makeIsoEnv(t, pathValue = '') {
  const fakeHome = makeTmpDir(t, 'ph-toon-home-');
  const fakeCrew = makeTmpDir(t, 'ph-toon-crew-');
  return {
    PATH: pathValue,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    CREW_CONFIG_DIR: fakeCrew,
  };
}

function runCliProc(scriptPath, args, cwd = ROOT, env = process.env) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    shell: false,
    encoding: 'utf8',
  });
}

function countToonDataRows(toonStr, key) {
  const lines = String(toonStr || '').split('\n');
  const prefix = `${key}[`;
  let headerIdx = -1;
  let declaredCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith(prefix)) {
      headerIdx = i;
      const closeBracket = trimmed.indexOf(']', prefix.length);
      declaredCount = Number.parseInt(trimmed.slice(prefix.length, closeBracket), 10);
      break;
    }
  }
  if (headerIdx === -1) return { declaredCount: 0, actualRows: 0 };
  const headerIndent = lines[headerIdx].length - lines[headerIdx].trimStart().length;
  let actualRows = 0;
  for (let j = headerIdx + 1; j < lines.length; j += 1) {
    const line = lines[j];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= headerIndent) break;
    actualRows += 1;
  }
  return { declaredCount, actualRows };
}

test('TOON contract parity: primitives, 4 array forms, O(N) quoting, sanitization, cycles, and depth', () => {
  assert.strictEqual(MAX_TOON_OUTPUT_BYTES, 8192);
  assert.strictEqual(DEFAULT_FEED_TOON_MAX_BYTES, 4096);
  assert.strictEqual(MAX_TOON_DEPTH, 16);
  assert.deepStrictEqual(VALID_OUTPUT_FORMATS, ['json', 'toon']);
  assert.deepStrictEqual(VALID_TOON_DELIMITERS, [',', '\t', '|']);

  // Primitive domain normalization
  assert.strictEqual(encodeToon(null), 'null');
  assert.strictEqual(encodeToon(undefined), 'null');
  assert.strictEqual(encodeToon(true), 'true');
  assert.strictEqual(encodeToon(false), 'false');
  assert.strictEqual(encodeToon(-0), '0');
  assert.strictEqual(encodeToon(NaN), 'null');
  assert.strictEqual(encodeToon(Infinity), 'null');
  assert.strictEqual(encodeToon(-Infinity), 'null');
  assert.strictEqual(encodeToon(42n), '42');
  assert.strictEqual(encodeToon(9007199254740993n), '"9007199254740993"');
  assert.strictEqual(encodeToon(new Date('2026-12-23T00:00:00.000Z')), '"2026-12-23T00:00:00.000Z"');
  assert.strictEqual(encodeToon({}), '');

  // O(N) numeric-like quoting vs unquoted identifiers/paths
  const quotingSample = encodeToon({
    empty: '',
    ws: ' pad ',
    boolWord: 'true',
    nullWord: 'null',
    nanWord: 'NaN',
    infWord: '-Infinity',
    zero: '0',
    num: '42',
    hex: '0x1f',
    oct: '0o755',
    bin: '0b1010',
    dec: '-3.14',
    dotDec: '.5',
    sci: '1e-6',
    dateStr: '2026-12-23',
    dashStart: '-flag',
    hashStart: '#tag',
    commaVal: 'a,b',
    colonVal: 'a:b',
    escVal: 'line1\n"line2"\t\\end',
    ident: 'F-01',
    relPath: 'src/auth.js',
    semver: 'v1.2.0',
  });
  const expectedLines = [
    'empty: ""',
    'ws: " pad "',
    'boolWord: "true"',
    'nullWord: "null"',
    'nanWord: "NaN"',
    'infWord: "-Infinity"',
    'zero: "0"',
    'num: "42"',
    'hex: "0x1f"',
    'oct: "0o755"',
    'bin: "0b1010"',
    'dec: "-3.14"',
    'dotDec: ".5"',
    'sci: "1e-6"',
    'dateStr: "2026-12-23"',
    'dashStart: "-flag"',
    'hashStart: "#tag"',
    'commaVal: "a,b"',
    'colonVal: "a:b"',
    'escVal: "line1\\n\\"line2\\"\\t\\\\end"',
    'ident: F-01',
    'relPath: src/auth.js',
    'semver: v1.2.0',
  ];
  assert.strictEqual(quotingSample, expectedLines.join('\n'));

  // 4 Array forms + differing JS insertion order + non-comma delimiters + minTabularRows
  assert.strictEqual(encodeToon([]), '[0]:');
  assert.strictEqual(encodeToon({ tags: ['a', 'b', 'c'] }), 'tags[3]: a,b,c');
  const uniformRows = [
    { id: 'F-01', file: 'src/a.js', line: 10 },
    { line: 20, file: 'src/b.js', id: 'F-02' },
  ];
  assert.deepStrictEqual(isUniformPrimitiveObjectArray(uniformRows), {
    uniform: true,
    columns: ['id', 'file', 'line'],
  });
  assert.strictEqual(
    encodeToon({ items: uniformRows }),
    'items[2]{id,file,line}:\n  F-01,src/a.js,10\n  F-02,src/b.js,20'
  );
  assert.strictEqual(
    encodeToon({ items: uniformRows }, { delimiter: '\t' }),
    'items[2\t]{id\tfile\tline}:\n  F-01\tsrc/a.js\t10\n  F-02\tsrc/b.js\t20'
  );
  assert.strictEqual(
    encodeToon({ items: uniformRows }, { delimiter: '|' }),
    'items[2|]{id|file|line}:\n  F-01|src/a.js|10\n  F-02|src/b.js|20'
  );
  assert.throws(
    () => encodeToon({ items: uniformRows }, { delimiter: ';' }),
    (err) => err instanceof ToonFormatError && err.code === 'INVALID_DELIMITER'
  );

  // Single-row fallback vs minTabularRows: 1
  const singleRow = [{ id: 'F-01', file: 'src/a.js' }];
  assert.strictEqual(isUniformPrimitiveObjectArray(singleRow).uniform, false);
  assert.strictEqual(isUniformPrimitiveObjectArray(singleRow, { minTabularRows: 1 }).uniform, true);
  assert.strictEqual(
    encodeToon({ items: singleRow }),
    'items[1]:\n  - id: F-01\n    file: src/a.js'
  );
  assert.strictEqual(
    encodeToon({ items: singleRow }, { minTabularRows: 1 }),
    'items[1]{id,file}:\n  F-01,src/a.js'
  );

  // Non-uniform, empty-object, mixed, and nested list fallbacks
  const mixedOut = encodeToon({
    events: [
      { id: 'E-01', tags: ['x', 'y'] },
      {},
      'plain',
    ],
  });
  assert.strictEqual(
    mixedOut,
    'events[3]:\n  - id: E-01\n    tags[2]: x,y\n  -\n  - plain'
  );

  // Sanitization: control bytes, lone surrogates, two-pass HTML comment neutralization on keys + values, proto keys
  const evilKey = `k_${'<!' + '--'}open${'--' + '>'}_\x00\x07`;
  const advInput = Object.defineProperty(
    {
      [evilKey]: `v_${'<!' + '---' + '>'}_${'<!' + '----' + '>'}_${'---' + '>'}_${'--' + '><!' + '--'}_\uD800_\x00\x1f`,
      fnSkip: () => 1,
      undefSkip: undefined,
    },
    '__proto__',
    { value: { polluted: true }, enumerable: true }
  );
  const sanitizedToon = encodeToon(advInput);
  assert.strictEqual(sanitizedToon.includes('<!' + '--'), false);
  assert.strictEqual(sanitizedToon.includes('--' + '>'), false);
  assert.strictEqual(sanitizedToon.includes('<!- -'), true);
  assert.strictEqual(sanitizedToon.includes('- ->'), true);
  assert.strictEqual(sanitizedToon.includes('\x00'), false);
  assert.strictEqual(sanitizedToon.includes('\uFFFD'), true);
  assert.strictEqual(sanitizedToon.includes('__proto__'), false);
  assert.strictEqual(sanitizedToon.includes('fnSkip'), false);
  assert.strictEqual(sanitizedToon.includes('undefSkip'), false);

  // Active-ancestor cycle rejection vs shared DAG object success
  const shared = { ok: true, score: 1 };
  assert.strictEqual(encodeToon({ a: shared, b: shared }), 'a:\n  ok: true\n  score: 1\nb:\n  ok: true\n  score: 1');
  const cyc = { name: 'self' };
  cyc.self = cyc;
  assert.throws(
    () => encodeToon(cyc),
    (err) => err instanceof ToonFormatError && err.code === 'CIRCULAR_REFERENCE'
  );

  // MAX_TOON_DEPTH = 16 enforcement
  let deep16 = { leaf: 'ok' };
  for (let i = 0; i < 15; i += 1) deep16 = { n: deep16 };
  assert.ok(encodeToon(deep16).includes('leaf: ok'));
  const deep17 = { n: deep16 };
  assert.throws(
    () => encodeToon(deep17),
    (err) => err instanceof ToonFormatError && err.code === 'MAX_DEPTH_EXCEEDED'
  );
});

test('capToonPayload 3-stage ladder, non-mutation, estimateToonSavings, and format parsers', () => {
  assert.throws(
    () => capToonPayload({ ok: true }, 63),
    (err) => err instanceof ToonFormatError && err.code === 'INVALID_MAX_BYTES'
  );

  // Stage A: binary-search array trimming updates [N] header accurately and never mutates input
  const rows = [];
  for (let i = 0; i < 80; i += 1) {
    rows.push({ id: `R-${String(i).padStart(3, '0')}`, file: `src/module_${i}/index.js`, score: 100 - i });
  }
  const origSnapshot = JSON.stringify(rows);
  const bigPayload = { ok: true, schema: 'test.v1', items: rows };
  const cappedA = capToonPayload(bigPayload, 1024);
  assert.strictEqual(JSON.stringify(rows), origSnapshot, 'capToonPayload must not mutate caller input');
  assert.ok(Buffer.byteLength(cappedA, 'utf8') <= 1024);
  const { declaredCount, actualRows } = countToonDataRows(cappedA, 'items');
  assert.ok(declaredCount > 0 && declaredCount < 80, `expected trimmed row count, got ${declaredCount}`);
  assert.strictEqual(actualRows, declaredCount, 'header [N] count must match actual emitted rows');
  assert.ok(cappedA.includes('truncated: true'));
  assert.ok(cappedA.includes(`omittedRows: ${80 - declaredCount}`));

  // Root array wrapping + root multi-byte UTF-8 string clamping
  const rootArrCapped = capToonPayload(rows, 512);
  assert.ok(Buffer.byteLength(rootArrCapped, 'utf8') <= 512);
  assert.ok(rootArrCapped.includes('items['));
  assert.ok(rootArrCapped.includes('truncated: true'));

  const multiByteRoot = '🚀'.repeat(100);
  const rootStrCapped = capToonPayload(multiByteRoot, 96);
  assert.ok(Buffer.byteLength(rootStrCapped, 'utf8') <= 96);
  assert.strictEqual(Buffer.from(rootStrCapped, 'utf8').toString('utf8'), rootStrCapped);

  // Stage B: oversized string scalar clamping with UTF-8 multi-byte safety
  const stageBPayload = {
    ok: true,
    schema: 'test.v1',
    items: [],
    note: '日本語テスト🚀'.repeat(80),
  };
  const cappedB = capToonPayload(stageBPayload, 256);
  assert.ok(Buffer.byteLength(cappedB, 'utf8') <= 256);
  assert.ok(cappedB.includes('...'));
  assert.strictEqual(Buffer.from(cappedB, 'utf8').toString('utf8'), cappedB);

  // Stage C: minimal fallback envelope preserving core identity keys + fullReportPath
  const stageCPayload = {
    ok: true,
    schema: 'test.v1',
    fullReportPath: '.local/r.json',
    extraA: 'x'.repeat(300),
    extraB: 'y'.repeat(300),
    extraC: 'z'.repeat(300),
    extraD: 'w'.repeat(300),
    extraE: 'v'.repeat(300),
    extraF: 'u'.repeat(300),
    extraG: 't'.repeat(300),
    extraH: 's'.repeat(300),
  };
  const cappedC = capToonPayload(stageCPayload, 128);
  assert.ok(Buffer.byteLength(cappedC, 'utf8') <= 128);
  assert.ok(cappedC.includes('truncated: true'));
  assert.ok(cappedC.includes('schema: test.v1'));
  assert.ok(cappedC.includes('fullReportPath: .local/r.json'));

  // estimateToonSavings: compact JSON vs TOON on 0..100 scale + BigInt safety
  const savings = estimateToonSavings({ ok: true, count: 5n, items: rows });
  assert.ok(savings.jsonBytes > savings.toonBytes);
  assert.strictEqual(savings.savedBytes, savings.jsonBytes - savings.toonBytes);
  assert.ok(savings.savedPct >= 30 && savings.savedPct <= 100);
  assert.strictEqual(savings.estJsonTokens, Math.ceil(savings.jsonBytes / 4));
  assert.strictEqual(savings.estToonTokens, Math.ceil(savings.toonBytes / 4));

  // parseOutputFormatFlag & resolveOutputFormat fail-closed checks
  assert.strictEqual(parseOutputFormatFlag(undefined), 'json');
  assert.strictEqual(parseOutputFormatFlag(null), 'json');
  assert.strictEqual(parseOutputFormatFlag('TOON'), 'toon');
  assert.strictEqual(parseOutputFormatFlag(' json '), 'json');
  for (const bad of ['', '   ', 'yaml', 'csv', 'bogus', 123]) {
    assert.throws(
      () => parseOutputFormatFlag(bad),
      (err) => err instanceof ToonFormatError && err.code === 'INVALID_OUTPUT_FORMAT'
    );
  }
  assert.strictEqual(resolveOutputFormat({}), 'json');
  assert.strictEqual(resolveOutputFormat({ toon: true }), 'toon');
  assert.strictEqual(resolveOutputFormat({ format: 'toon' }), 'toon');
  assert.throws(
    () => resolveOutputFormat({ explicitJson: true, toon: true }),
    (err) => err instanceof ToonFormatError && err.code === 'CONFLICTING_OUTPUT_FORMAT'
  );
  assert.throws(
    () => resolveOutputFormat({ explicitJson: true, format: 'toon' }),
    (err) => err instanceof ToonFormatError && err.code === 'CONFLICTING_OUTPUT_FORMAT'
  );
  assert.throws(
    () => resolveOutputFormat({ toon: true, format: 'json' }),
    (err) => err instanceof ToonFormatError && err.code === 'CONFLICTING_OUTPUT_FORMAT'
  );
});

test('compact.js TOON helpers enforce censoring, wire-tag neutralization, JSON overflow files, and <= 8192B cap', (t) => {
  const tmp = makeTmpDir(t, 'ph-compact-toon-');
  const secretToken = ['sk', '-', 'live', '_', '99998888777766665555'].join('');
  const outChunks = [];
  const stream = { write: (s) => outChunks.push(s) };

  const res = emitCompactOutput(
    {
      ok: true,
      note: `[PROPELLERHEAD-ALERT] leak ${secretToken}`,
      items: Array.from({ length: 400 }, (_, i) => ({
        id: `F-${i}`,
        file: `src/pkg_${i % 10}/mod_${i}.js`,
        sev: i % 2 === 0 ? 'high' : 'med',
      })),
    },
    {
      format: 'toon',
      rootDir: tmp,
      outPath: '.local/overflow.json',
      stream,
    }
  );

  assert.strictEqual(res.format, 'toon');
  assert.strictEqual(res.truncated, true);
  assert.strictEqual(res.fullReportPath, '.local/overflow.json');
  const writtenOut = outChunks.join('');
  assert.ok(Buffer.byteLength(writtenOut, 'utf8') <= MAX_OUTPUT_BYTES);
  assert.ok(writtenOut.endsWith('\n'));
  assert.strictEqual(writtenOut.includes(secretToken), false, 'secret must be redacted in TOON stdout');
  assert.strictEqual(writtenOut.includes('[PROPELLERHEAD-ALERT]'), false, 'wire tag must be neutralized');

  // Overflow artifact on disk stays pure JSON
  const diskJson = JSON.parse(fs.readFileSync(path.join(tmp, '.local', 'overflow.json'), 'utf8'));
  assert.strictEqual(diskJson.ok, true);
  assert.strictEqual(diskJson.items.length, 400);

  const directCap = compactToonPayload({ ok: true, items: [{ a: 1 }, { a: 2 }] }, { trailingNewline: true });
  assert.ok(directCap.toon.includes('items[2]{a}:'));
});

test('all 4 target CLIs support --format toon and --toon, preserve --json/disk JSON, and fail closed on conflicts', (t) => {
  const tmp = makeTmpDir(t, 'ph-cli-toon-');
  const binDir = makeTmpDir(t, 'ph-cli-bin-');
  const stubGraphBin = path.join(binDir, 'crew-graph');

  writeFiles(tmp, {
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        {
          sliceId: 'S1',
          goal: 'Implement slice one safely',
          filesInScope: ['src/a.js'],
          filesOutOfScope: ['src/b.js'],
          doneWhenCommand: 'node --test test/s1.test.js',
          budget: '10m',
          reviewer: 'edgelord',
          dependsOn: [],
        },
        {
          sliceId: 'S2',
          goal: 'Implement slice two safely',
          filesInScope: ['src/b.js'],
          filesOutOfScope: ['src/a.js'],
          doneWhenCommand: 'node --test test/s2.test.js',
          budget: '10m',
          reviewer: 'edgelord',
          dependsOn: ['S1'],
        },
      ],
    }),
    'src/a.js': 'const b = require("./b");\ntry { b(); } catch (e) {}\nmodule.exports = b;\n',
    'src/b.js': 'module.exports = function () { return 42; };\n',
  });

  if (process.platform !== 'win32') {
    const depRows = Array.from({ length: 120 }, (_, i) => ({
      file: `src/layer_${i % 6}/mod_${i}.js`,
      relation: 'imports',
      weight: (i % 4) + 1,
      line: i + 10,
    }));
    fs.writeFileSync(
      stubGraphBin,
      [
        `#!${process.execPath}`,
        '"use strict";',
        'const cmd = process.argv[2];',
        `const deps = ${JSON.stringify(depRows)};`,
        'if (cmd === "deps") {',
        '  process.stdout.write(JSON.stringify({ ok: true, command: "deps", target: process.argv[3], found: true, dependencies: deps }));',
        '} else {',
        '  process.stdout.write(JSON.stringify({ ok: true, command: cmd, nodes: 120, edges: 240 }));',
        '}',
      ].join('\n'),
      { mode: 0o755 }
    );
    fs.chmodSync(stubGraphBin, 0o755);
  }

  const isoEnv = makeIsoEnv(t, process.platform !== 'win32' ? binDir : '');

  // 1. Default & --json remain JSON; --format toon & --toon emit TOON <= 8192B; --out stays JSON
  const cliCases = [
    { name: 'arch-audit', script: ARCH_AUDIT_CLI, baseArgs: ['--root', tmp, '--no-build-graph'], outFile: '.local/aa.json' },
    { name: 'graph-query', script: GRAPH_QUERY_CLI, baseArgs: ['stats', '--root', tmp], outFile: '.local/gq.json' },
    { name: 'variant-scan', script: VARIANT_SCAN_CLI, baseArgs: ['--symptom-traps', '--root', tmp, '--no-cli'], outFile: '.local/vs.json' },
    { name: 'slice-verify', script: SLICE_VERIFY_CLI, baseArgs: ['--root', tmp, '--no-git-coupling'], outFile: '.local/sv.json' },
  ];

  for (const c of cliCases) {
    const defRes = runCliProc(c.script, c.baseArgs, tmp, isoEnv);
    assert.strictEqual(defRes.status, 0, `${c.name} default failed: ${defRes.stderr}`);
    assert.strictEqual(JSON.parse(defRes.stdout).ok, true);

    const jsonRes = runCliProc(c.script, [...c.baseArgs, '--format=json'], tmp, isoEnv);
    assert.strictEqual(jsonRes.status, 0, `${c.name} --format=json failed: ${jsonRes.stderr}`);
    assert.strictEqual(JSON.parse(jsonRes.stdout).ok, true);

    const toonRes = runCliProc(c.script, [...c.baseArgs, '--format', 'toon', '--out', c.outFile], tmp, isoEnv);
    assert.strictEqual(toonRes.status, 0, `${c.name} --format toon failed: ${toonRes.stderr}`);
    assert.ok(Buffer.byteLength(toonRes.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
    assert.ok(toonRes.stdout.includes('ok: true'));
    assert.throws(() => JSON.parse(toonRes.stdout), 'TOON stdout must not be JSON');

    const shortRes = runCliProc(c.script, [...c.baseArgs, '--toon'], tmp, isoEnv);
    assert.strictEqual(shortRes.status, 0, `${c.name} --toon failed: ${shortRes.stderr}`);
    assert.ok(Buffer.byteLength(shortRes.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
    assert.ok(shortRes.stdout.includes('ok: true'));

    const helpToon = runCliProc(c.script, ['--help', '--toon'], tmp, isoEnv);
    assert.strictEqual(helpToon.status, 0, `${c.name} --help --toon failed: ${helpToon.stderr}`);
    assert.ok(helpToon.stdout.includes('--format <json|toon>'));

    // On-disk --out remains pure JSON
    const diskOut = JSON.parse(fs.readFileSync(path.join(tmp, c.outFile), 'utf8'));
    assert.strictEqual(diskOut.ok, true);

    // Fail-closed invalid & conflicting format flags (including alongside --help)
    const badInvocations = [
      ['--format', 'bogus'],
      ['--format='],
      ['--json', '--format', 'toon'],
      ['--json', '--toon'],
      ['--toon', '--format', 'json'],
      ['--toon=1'],
      ['--help', '--json', '--toon'],
    ];
    for (const badFlags of badInvocations) {
      const badRes = runCliProc(c.script, [...c.baseArgs, ...badFlags], tmp, isoEnv);
      assert.strictEqual(
        badRes.status,
        1,
        `${c.name} must exit 1 on invalid/conflicting flags ${badFlags.join(' ')}`
      );
      assert.strictEqual(JSON.parse(badRes.stderr).ok, false);
    }
  }

  // Fallback mode for graph-query with --format toon when crew-graph is absent
  const emptyPathEnv = makeIsoEnv(t, '');
  const gqFallback = queryGraph({ command: 'stats', rootDir: tmp, format: 'toon', env: emptyPathEnv });
  assert.strictEqual(gqFallback.format, 'toon');
  assert.strictEqual(gqFallback.fallback, true);
  assert.ok(gqFallback.toon.includes('fallback: true'));
});

test('empirical $0 savings >= 30% on tabular PropellerHead fixtures and strictly higher row density under 8192B', (t) => {
  const tmp = makeTmpDir(t, 'ph-toon-savings-');
  const binDir = makeTmpDir(t, 'ph-toon-bin-');

  // Create a 60-module realistic fixture repo with imports and empty-catch symptom traps
  const filesMap = {};
  for (let i = 0; i < 60; i += 1) {
    const nextIdx = (i + 1) % 60;
    const prevIdx = (i + 2) % 60;
    filesMap[`src/pkg_${i % 6}/module_${String(i).padStart(2, '0')}.js`] = [
      `const depA = require('../pkg_${nextIdx % 6}/module_${String(nextIdx).padStart(2, '0')}');`,
      `const depB = require('../pkg_${prevIdx % 6}/module_${String(prevIdx).padStart(2, '0')}');`,
      `function run_${i}() { try { return depA + depB; } catch (err) {} }`,
      `module.exports = run_${i};`,
      '',
    ].join('\n');
  }
  writeFiles(tmp, filesMap);

  const isoEnv = makeIsoEnv(t, '');

  // 1. arch-audit uniform tabular hotspots/moduleInstability savings >= 30% & higher row density under 8192B
  const aaJson = auditArchitecture({ rootDir: tmp, top: 60, disableCliAnalyzers: true, env: isoEnv });
  const aaToon = auditArchitecture({ rootDir: tmp, top: 60, disableCliAnalyzers: true, format: 'toon', env: isoEnv });
  assert.ok(Buffer.byteLength(`${aaToon.toon}\n`, 'utf8') <= MAX_OUTPUT_BYTES);

  const aaTabularSavings = estimateToonSavings({
    hotspots: aaJson.rawReport.hotspots,
    moduleInstability: aaJson.rawReport.moduleInstability,
  });
  assert.ok(
    aaTabularSavings.savedPct >= 30,
    `Expected arch-audit tabular savedPct >= 30%, got ${aaTabularSavings.savedPct}%`
  );
  const aaJsonRows = aaJson.compact.hotspots.length;
  const aaToonRows = countToonDataRows(aaToon.toon, 'hotspots').actualRows;
  assert.ok(
    aaToonRows > aaJsonRows,
    `Expected TOON arch-audit hotspots (${aaToonRows}) > JSON (${aaJsonRows}) under 8192B`
  );

  // Also verify real PropellerHead repo arch-audit tabular savings >= 30%
  const selfAudit = auditArchitecture({ rootDir: ROOT, top: 30, disableCliAnalyzers: true, env: isoEnv });
  const selfSavings = estimateToonSavings({
    hotspots: selfAudit.rawReport.hotspots,
    moduleInstability: selfAudit.rawReport.moduleInstability,
  });
  assert.ok(
    selfSavings.savedPct >= 30,
    `Expected PropellerHead self arch-audit tabular savedPct >= 30%, got ${selfSavings.savedPct}%`
  );

  // 2. variant-scan 60-finding sweep: >= 30% tabular savings & strictly more rows under 8192B
  const vsJson = scanVariants({ rootDir: tmp, symptomTraps: true, limit: 100, noCli: true, env: isoEnv });
  const vsToon = scanVariants({ rootDir: tmp, symptomTraps: true, limit: 100, noCli: true, format: 'toon', env: isoEnv });
  assert.ok(Buffer.byteLength(`${vsToon.toon}\n`, 'utf8') <= MAX_OUTPUT_BYTES);

  const vsSavings = estimateToonSavings({ variantsFound: vsJson.rawReport.variantsFound });
  assert.ok(
    vsSavings.savedPct >= 30,
    `Expected variant-scan tabular savedPct >= 30%, got ${vsSavings.savedPct}%`
  );
  const vsJsonRows = vsJson.compact.variantsFound.length;
  const vsToonRows = countToonDataRows(vsToon.toon, 'variantsFound').actualRows;
  assert.ok(
    vsToonRows > vsJsonRows,
    `Expected TOON variant-scan rows (${vsToonRows}) > JSON (${vsJsonRows}) under 8192B`
  );
  assert.strictEqual(vsToon.compact.summary.returned, vsToonRows);

  // 3. slice-verify multi-slice fileCollisions/scopeOverlaps tabular savings >= 30%
  const manySlices = Array.from({ length: 24 }, (_, i) => ({
    sliceId: `SL-${String(i).padStart(2, '0')}`,
    goal: `Goal for slice ${i}`,
    filesInScope: [`src/shared/module_${String(i % 2).padStart(2, '0')}.js`],
    filesOutOfScope: [`src/shared/module_${String(i % 2).padStart(2, '0')}.js`],
    doneWhenCommand: `node --test test/s${i}.test.js`,
    budget: '10m',
    reviewer: 'edgelord',
    dependsOn: [],
  }));
  const svJson = verifySlices({ rootDir: tmp, slices: manySlices, gitCoupling: false, top: 50, disableCliAnalyzers: true, env: isoEnv });
  const svToon = verifySlices({ rootDir: tmp, slices: manySlices, gitCoupling: false, top: 50, disableCliAnalyzers: true, format: 'toon', env: isoEnv });
  assert.ok(Buffer.byteLength(`${svToon.toon}\n`, 'utf8') <= MAX_OUTPUT_BYTES);
  const svSavings = estimateToonSavings({
    fileCollisions: svJson.rawReport.gates.atomic.fileCollisions,
    scopeOverlaps: svJson.rawReport.gates.atomic.scopeOverlaps,
  });
  assert.ok(
    svSavings.savedPct >= 30,
    `Expected slice-verify tabular savedPct >= 30%, got ${svSavings.savedPct}%`
  );

  // 4. graph-query 120-row dependency table (via stub crew-graph on POSIX): >= 30% savings & more rows under 8192B
  if (process.platform !== 'win32') {
    const depRows = Array.from({ length: 120 }, (_, i) => ({
      file: `src/layer_${i % 6}/module_${String(i).padStart(3, '0')}.js`,
      relation: 'imports',
      weight: (i % 5) + 1,
      line: i + 1,
    }));
    const stubBin = path.join(binDir, 'crew-graph');
    fs.writeFileSync(
      stubBin,
      [
        `#!${process.execPath}`,
        '"use strict";',
        `const deps = ${JSON.stringify(depRows)};`,
        'process.stdout.write(JSON.stringify({ ok: true, command: "deps", target: "src/entry.js", found: true, dependencies: deps }));',
      ].join('\n'),
      { mode: 0o755 }
    );
    fs.chmodSync(stubBin, 0o755);
    const stubEnv = makeIsoEnv(t, binDir);

    const gqJson = queryGraph({ command: 'deps', target: 'src/entry.js', rootDir: tmp, format: 'json', env: stubEnv });
    const gqToon = queryGraph({ command: 'deps', target: 'src/entry.js', rootDir: tmp, format: 'toon', env: stubEnv });
    assert.ok(Buffer.byteLength(`${gqToon.toon}\n`, 'utf8') <= MAX_OUTPUT_BYTES);

    const gqSavings = estimateToonSavings({ dependencies: depRows });
    assert.ok(
      gqSavings.savedPct >= 30,
      `Expected graph-query tabular savedPct >= 30%, got ${gqSavings.savedPct}%`
    );
    const gqJsonRows = gqJson.compact.dependencies.length;
    const gqToonRows = countToonDataRows(gqToon.toon, 'dependencies').actualRows;
    assert.ok(
      gqToonRows > gqJsonRows,
      `Expected TOON graph-query rows (${gqToonRows}) > JSON (${gqJsonRows}) under 8192B`
    );
  }
});
