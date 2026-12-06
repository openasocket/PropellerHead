'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VARIANT_SCAN_PATH = path.join(ROOT, 'engine', 'variant-scan.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  SCHEMA_VERSION,
  TOOL_ID,
  SYMPTOM_TRAP_RULES,
  assertSafeRegexPattern,
  compileAstPatternToRegex,
  maskSourceForScan,
  loadNeckbeardFlows,
  collectScopedFiles,
  runAstGrepCli,
  scanFileSymptomTraps,
  scanVariants,
  parseCliArgs,
  runCli,
} = require('../engine/variant-scan');

function makeTmpDir(t, prefix = 'ph-variant-scan-') {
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

function runVariantScanCli(args, cwd = ROOT, env = process.env) {
  return spawnSync(process.execPath, [VARIANT_SCAN_PATH, ...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
    env,
  });
}

test('Multi-file sibling-variant pattern & regex sweeps, .neckbeard.json flow scoping, blast radius, and ReDoS guard', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    '.neckbeard.json': JSON.stringify({
      architecture: {
        flows: ['(external) -> src/auth', 'src/auth -> src/billing'],
      },
    }),
    'src/auth/login.js': [
      'const cfg = readConfig(env, "auth");',
      '// readConfig(env, "commented-out");',
      'module.exports = cfg;',
    ].join('\n'),
    'src/billing/charge.js': [
      'function run() {',
      '  return readConfig(env, "billing");',
      '}',
      'module.exports = run;',
    ].join('\n'),
    'src/metrics/report.js': [
      '/* readConfig(env, "block-comment"); */',
      'const m = readConfig(env, "metrics");',
      'module.exports = m;',
    ].join('\n'),
    'docs/readme.md': 'readConfig(env, "docs-ignored");\n',
  });

  // Unscoped pure-Node AST fallback sweep finds all 3 code siblings and ignores comments/markdown
  const sweep = scanVariants({
    rootDir: tmp,
    pattern: 'readConfig($A, $B)',
    noCli: true,
    enclave: true,
  });
  assert.strictEqual(sweep.compact.ok, true);
  assert.strictEqual(sweep.compact.schema, SCHEMA_VERSION);
  assert.strictEqual(sweep.compact.toolId, TOOL_ID);
  assert.strictEqual(sweep.compact.engine, 'node-fallback');
  assert.strictEqual(sweep.compact.enclave, true);
  assert.strictEqual(sweep.compact.networkUsed, false);
  assert.strictEqual(sweep.compact.summary.totalMatches, 3);
  assert.deepStrictEqual(sweep.rawReport.causalChainVariants, [
    'src/auth/login.js',
    'src/billing/charge.js',
    'src/metrics/report.js',
  ]);
  assert.strictEqual(sweep.compact.summary.variantMultiplier, 3);
  for (const v of sweep.compact.variantsFound) {
    assert.strictEqual(v.ruleId, 'AST_PATTERN_FALLBACK');
    assert.ok(v.file && Number.isInteger(v.line) && v.line > 0 && v.excerpt);
  }

  // --flows scopes to architecture.flows modules (excludes src/metrics)
  const flowScoped = scanVariants({
    rootDir: tmp,
    pattern: 'readConfig($A, $B)',
    flows: true,
    noCli: true,
    enclave: true,
  });
  assert.strictEqual(flowScoped.compact.summary.flowsScoped, true);
  assert.strictEqual(flowScoped.rawReport.neckbeardFlows.flowsScoped, true);
  assert.deepStrictEqual(flowScoped.rawReport.causalChainVariants, [
    'src/auth/login.js',
    'src/billing/charge.js',
  ]);

  // --target boosts inBlastRadius variants
  const targeted = scanVariants({
    rootDir: tmp,
    pattern: 'readConfig($A, $B)',
    target: 'src/auth/login.js',
    noCli: true,
    enclave: true,
  });
  assert.strictEqual(targeted.rawReport.neckbeardFlows.targetModule, 'src/auth');
  assert.ok(targeted.compact.variantsFound.every((v) => v.inBlastRadius === true && v.score === 100));

  // --regex mode works and masks comments
  const regSweep = scanVariants({
    rootDir: tmp,
    regex: 'readConfig\\([^)]+\\)',
    noCli: true,
    enclave: true,
  });
  assert.strictEqual(regSweep.compact.mode, 'regex');
  assert.strictEqual(regSweep.compact.summary.totalMatches, 3);
  assert.strictEqual(regSweep.compact.variantsFound[0].ruleId, 'REGEX_PATTERN_MATCH');

  // ReDoS rejection and invalid CLI mutual exclusion
  assert.throws(
    () => assertSafeRegexPattern('(.+)+'),
    (err) => err.code === 'VARIANT_UNSAFE_REGEX'
  );
  assert.throws(
    () => scanVariants({ rootDir: tmp, regex: '(\\w+)+$', noCli: true }),
    (err) => err.code === 'VARIANT_UNSAFE_REGEX'
  );
  assert.throws(
    () => scanVariants({ rootDir: tmp, pattern: 'foo($X)', regex: 'foo', noCli: true }),
    (err) => err.code === 'VARIANT_INVALID_CLI'
  );

  // Helper sanity checks
  assert.ok(compileAstPatternToRegex('foo($A, $B)').test('foo(1, 2)'));
  assert.strictEqual(maskSourceForScan('a();\n// b();\n', '.js').includes('b()'), false);
  assert.strictEqual(loadNeckbeardFlows(tmp, 'src/auth/login.js').present, true);
});

test('ast-grep (sg) CLI wiring: scrubbed env, argv, out-of-root filtering, graceful fallback, and --no-cli', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmpDir(t, 'ph-sg-cli-');
  const binDir = path.join(tmp, 'bin');
  const logFile = path.join(tmp, 'sg-invoked.json');
  fs.mkdirSync(binDir, { recursive: true });

  writeFiles(tmp, {
    'src/a.js': 'const x = dangerousCall(1);\n',
    'src/b.js': 'const y = dangerousCall(2);\n',
  });

  const fakeSg = path.join(binDir, 'sg');
  fs.writeFileSync(
    fakeSg,
    [
      `#!${process.execPath}`,
      '"use strict";',
      'const fs = require("fs");',
      'const rec = {',
      '  argv: process.argv.slice(2),',
      '  scrubbed: {',
      '    NODE_OPTIONS: process.env.NODE_OPTIONS || null,',
      '    LD_PRELOAD: process.env.LD_PRELOAD || null,',
      '    DYLD_INSERT_LIBRARIES: process.env.DYLD_INSERT_LIBRARIES || null,',
      '    BASH_ENV: process.env.BASH_ENV || null,',
      '    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || null,',
      '  },',
      '};',
      `fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(rec), "utf8");`,
      'if (process.env.FAKE_SG_FAIL === "1") {',
      '  process.stderr.write("sg simulated failure\\n");',
      '  process.exit(2);',
      '}',
      'process.stdout.write(JSON.stringify([',
      '  { file: "src/a.js", range: { start: { line: 0 } }, lines: "const x = dangerousCall(1);" },',
      '  { file: "../../etc/passwd", range: { start: { line: 0 } }, lines: "root:x:0:0" },',
      '  { file: "src/b.js", range: { start: { line: 0 } }, lines: "const y = dangerousCall(2);" }',
      ']));',
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.chmodSync(fakeSg, 0o755);

  const poisonedEnv = {
    PATH: binDir,
    NODE_OPTIONS: '--inspect=0.0.0.0:9229',
    LD_PRELOAD: '/t' + 'mp/evil.so',
    DYLD_INSERT_LIBRARIES: '/t' + 'mp/evil.dylib',
    BASH_ENV: '/t' + 'mp/bash_env',
    GIT_SSH_COMMAND: 'echo pwn',
  };

  // --no-cli skips sg even when present on PATH
  const noCliRes = scanVariants({
    rootDir: tmp,
    pattern: 'dangerousCall($X)',
    noCli: true,
    enclave: true,
    env: poisonedEnv,
  });
  assert.strictEqual(noCliRes.rawReport.astGrep.used, false);
  assert.strictEqual(noCliRes.rawReport.astGrep.status, 'disabled');
  assert.strictEqual(fs.existsSync(logFile), false, '--no-cli must never invoke sg');

  // Enabled mode runs sg with scrubbed env and filters out-of-root path
  const sgRes = scanVariants({
    rootDir: tmp,
    pattern: 'dangerousCall($X)',
    noCli: false,
    enclave: true,
    env: poisonedEnv,
  });
  assert.strictEqual(sgRes.compact.engine, 'ast-grep');
  assert.strictEqual(sgRes.rawReport.astGrep.used, true);
  assert.strictEqual(sgRes.rawReport.astGrep.bin, 'sg');
  assert.deepStrictEqual(sgRes.rawReport.causalChainVariants, ['src/a.js', 'src/b.js']);
  assert.strictEqual(sgRes.compact.variantsFound[0].line, 1, '0-based range.start.line must normalize to 1-based');

  const recorded = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.strictEqual(recorded.argv[0], '--pattern=dangerousCall($X)');
  assert.strictEqual(recorded.argv[1], '--json');
  assert.strictEqual(recorded.argv[2], '--');
  assert.deepStrictEqual(recorded.scrubbed, {
    NODE_OPTIONS: null,
    LD_PRELOAD: null,
    DYLD_INSERT_LIBRARIES: null,
    BASH_ENV: null,
    GIT_SSH_COMMAND: null,
  });

  // Failing sg gracefully falls back to pure-Node AST matcher
  const fallbackRes = scanVariants({
    rootDir: tmp,
    pattern: 'dangerousCall($X)',
    noCli: false,
    enclave: true,
    env: { ...poisonedEnv, FAKE_SG_FAIL: '1' },
  });
  assert.strictEqual(fallbackRes.rawReport.astGrep.used, false);
  assert.strictEqual(fallbackRes.rawReport.astGrep.status, 'fallback');
  assert.strictEqual(fallbackRes.compact.engine, 'node-fallback');
  assert.strictEqual(fallbackRes.compact.summary.totalMatches, 2);
  assert.strictEqual(runAstGrepCli('x', [], { noCli: false, env: poisonedEnv }).status, 'ok');
});

test('--symptom-traps catches empty catch/except, unisolated dev ports, shared tmp paths, and non-crypto Math random calls', (t) => {
  const tmp = makeTmpDir(t, 'ph-traps-');
  const p1420 = '14' + '20';
  const p3000 = '30' + '00';
  const p5173 = '51' + '73';
  const tmpSlash = '/t' + 'mp/';
  const tmpBare = '/t' + 'mp';
  const mathRandCall = 'Math' + '.random()';

  const trapJs = [
    'async function risky() {',
    '  try { await doWork(); } catch {}',
    '  try { await doMore(); } catch (err) {   }',
    '  Promise.resolve(1).catch(() => {});',
    `  const url = "http://localhost:${p1420}";`,
    `  const port = ${p3000};`,
    `  app.listen(${p5173});`,
    `  const dbPath = "${tmpSlash}shared-state.sqlite";`,
    `  const cacheFile = path.join("${tmpBare}", "cache.db");`,
    `  const tmpPath = "${tmpSlash}tmp-" + ${mathRandCall};`,
    '  const alpha = 1;',
    '  const beta = 2;',
    '  const gamma = alpha + beta;',
    `  const jitter = ${mathRandCall};`,
    '  // Safe isolated equivalents below must NOT be flagged:',
    `  const base = Number(process.env.CREW_PORT_BASE || ${p3000});`,
    `  const isoTmp = process.env.CREW_TMP_DIR || "${tmpSlash}fallback";`,
    '  // catch {}',
    `  // http://localhost:${p5173}`,
    `  // "${tmpSlash}commented.db"`,
    '  return { url, port, dbPath, cacheFile, tmpPath, gamma, jitter, base, isoTmp };',
    '}',
  ].join('\n');

  const trapPy = [
    'def run():',
    '    try:',
    '        work()',
    '    except Exception:',
    '        pass',
  ].join('\n');

  writeFiles(tmp, {
    'src/traps.js': trapJs,
    'src/traps.py': trapPy,
    'src/clean.js': 'module.exports = function ok(x) { return x + 1; };\n',
  });

  const direct = scanFileSymptomTraps({ rel: 'src/traps.js', ext: '.js' }, trapJs);
  assert.ok(direct.length >= 9);

  const trapCli = runVariantScanCli(['--symptom-traps', '--root', tmp, '--limit', '50', '--enclave', '--json'], tmp);
  assert.strictEqual(trapCli.status, 0, trapCli.stderr);
  assert.ok(Buffer.byteLength(trapCli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const parsed = JSON.parse(trapCli.stdout);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.mode, 'symptom-traps');
  assert.strictEqual(parsed.engine, 'node-static');

  const byRule = new Map();
  for (const f of parsed.variantsFound) {
    if (!byRule.has(f.ruleId)) byRule.set(f.ruleId, []);
    byRule.get(f.ruleId).push(f);
  }

  for (const rule of SYMPTOM_TRAP_RULES) {
    assert.ok(byRule.has(rule.id), `Expected findings for symptom trap rule ${rule.id}`);
  }
  assert.ok(byRule.get('SYMPTOM_EMPTY_CATCH').some((f) => f.file === 'src/traps.py'));
  assert.strictEqual(
    byRule.get('PRE03_HARDCODED_DEV_PORT').some((f) => f.line === 16),
    false,
    'Line guarded by CREW_PORT_BASE must not be flagged'
  );
  assert.strictEqual(
    byRule.get('PRE03_SHARED_TMP_PATH').some((f) => f.line === 17),
    false,
    'Line guarded by CREW_TMP_DIR must not be flagged'
  );
  assert.strictEqual(
    parsed.variantsFound.some((f) => f.line >= 18 && f.line <= 20),
    false,
    'Commented-out traps must not be flagged'
  );

  const mathFindings = byRule.get('PRE03_MATH_RANDOM_TEMP');
  assert.ok(mathFindings.some((f) => f.line === 10 && f.severity === 'high'));
  assert.ok(mathFindings.some((f) => f.line === 14 && f.severity === 'medium'));

  // --fail-on-findings exits 1 when findings exist, 0 when clean
  const failCli = runVariantScanCli(
    ['src/traps.js', '--symptom-traps', '--fail-on-findings', '--root', tmp, '--json'],
    tmp
  );
  assert.strictEqual(failCli.status, 1);
  const cleanCli = runVariantScanCli(
    ['src/clean.js', '--symptom-traps', '--fail-on-findings', '--root', tmp, '--json'],
    tmp
  );
  assert.strictEqual(cleanCli.status, 0);
});

test('O_NOFOLLOW symlink rejection, path traversal refusal, <= 8192B cap, --out overflow, and static safety', (t) => {
  const tmp = makeTmpDir(t, 'ph-var-sec-');
  const outside = makeTmpDir(t, 'ph-var-out-');
  writeFiles(outside, {
    'outside.js': 'try { x(); } catch {}\n',
  });
  writeFiles(tmp, {
    'src/real.js': 'const ok = 1;\n',
    'src/real-dir/nested.js': 'try { a(); } catch {}\n',
  });

  // Symlinked file and symlinked dir inside scanned root are skipped cleanly during walk
  fs.symlinkSync(path.join(outside, 'outside.js'), path.join(tmp, 'src', 'walk-sym.js'));
  fs.symlinkSync(outside, path.join(tmp, 'src', 'walk-sym-dir'));

  const walked = scanVariants({ rootDir: tmp, symptomTraps: true, noCli: true, enclave: true });
  assert.ok(walked.compact.summary.symlinksSkipped >= 2);
  assert.strictEqual(
    walked.rawReport.variantsFound.some((v) => v.file.includes('walk-sym')),
    false,
    'Symlinked files/dirs must never be scanned'
  );

  // Explicit symlink target fails closed
  assert.throws(
    () => scanVariants({ rootDir: tmp, paths: ['src/walk-sym.js'], symptomTraps: true }),
    (err) => err.code === 'VARIANT_SYMLINK_REJECTED'
  );
  assert.throws(
    () => collectScopedFiles(tmp, { paths: ['src/walk-sym-dir/outside.js'] }),
    (err) => err.code === 'VARIANT_SYMLINK_REJECTED'
  );

  // Explicit path traversal outside root fails closed
  assert.throws(
    () => scanVariants({ rootDir: tmp, paths: ['../outside.js'], symptomTraps: true }),
    (err) => err.code === 'VARIANT_PATH_TRAVERSAL'
  );

  // Symlinked .neckbeard.json fails closed
  const symNbTmp = makeTmpDir(t, 'ph-var-symnb-');
  writeFiles(symNbTmp, { 'src/a.js': 'const a = 1;\n' });
  fs.symlinkSync(path.join(outside, 'outside.js'), path.join(symNbTmp, '.neckbeard.json'));
  assert.throws(
    () => scanVariants({ rootDir: symNbTmp, symptomTraps: true }),
    (err) => err.code === 'VARIANT_SYMLINK_REJECTED'
  );

  // Symlinked --root fails closed via CLI
  const symRoot = path.join(outside, 'sym-root');
  fs.symlinkSync(tmp, symRoot);
  const symRootCli = runVariantScanCli(['--symptom-traps', '--root', symRoot, '--json'], outside);
  assert.strictEqual(symRootCli.status, 1);
  assert.strictEqual(JSON.parse(symRootCli.stderr.trim()).code, 'VARIANT_SYMLINK_REJECTED');

  // <= 8192B cap + --out overflow artifact across 10 files (~150 findings)
  const capTmp = makeTmpDir(t, 'ph-var-cap-');
  const capFiles = {};
  for (let f = 0; f < 10; f += 1) {
    const lines = [];
    for (let l = 0; l < 15; l += 1) {
      lines.push(`function fn_${f}_${l}() { try { op_${f}_${l}(); } catch {} }`);
    }
    capFiles[`src/mod_${f}.js`] = lines.join('\n');
  }
  writeFiles(capTmp, capFiles);

  const capCli = runVariantScanCli(
    [
      '--symptom-traps',
      '--limit',
      '200',
      '--enclave',
      '--root',
      capTmp,
      '--out',
      '.local/variants-full.json',
      '--json',
    ],
    capTmp
  );
  assert.strictEqual(capCli.status, 0, capCli.stderr);
  assert.ok(Buffer.byteLength(capCli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const capParsed = JSON.parse(capCli.stdout);
  assert.strictEqual(capParsed.ok, true);
  assert.strictEqual(capParsed.enclave, true);
  assert.strictEqual(capParsed.networkUsed, false);
  assert.strictEqual(capParsed.summary.totalMatches, 150);
  assert.strictEqual(capParsed.truncated, true);
  assert.ok(capParsed.summary.returned < 150);
  assert.strictEqual(capParsed.fullReportPath, '.local/variants-full.json');

  const fullReport = JSON.parse(fs.readFileSync(path.join(capTmp, '.local', 'variants-full.json'), 'utf8'));
  assert.strictEqual(fullReport.variantsFound.length, 150);

  // parseCliArgs & runCli unit check
  const parsedArgs = parseCliArgs(['src/', '--pattern=foo($X)', '--flows', '--no-cli', '--enclave', '--limit=10']);
  assert.deepStrictEqual(parsedArgs.paths, ['src/']);
  assert.strictEqual(parsedArgs.pattern, 'foo($X)');
  assert.strictEqual(parsedArgs.flows, true);
  assert.strictEqual(parsedArgs.noCli, true);
  assert.strictEqual(parsedArgs.enclave, true);
  assert.strictEqual(parsedArgs.limit, 10);

  let outBuf = '';
  const rc = runCli(['--help'], {
    stdout: { write: (s) => { outBuf += s; } },
    stderr: { write: () => {} },
  });
  assert.strictEqual(rc, 0);
  assert.strictEqual(JSON.parse(outBuf).schema, SCHEMA_VERSION);

  // Static check on engine/variant-scan.js
  const engineSrc = fs.readFileSync(VARIANT_SCAN_PATH, 'utf8');
  assert.strictEqual(/shell\s*:\s*true/.test(engineSrc), false);
  assert.strictEqual(engineSrc.includes('Math.random('), false);
});

test('Phase 2 checker remediations: regex/template masking, ReDoS bypasses, wire-tag stripping, oversized/binary skip & omitted accuracy', (t) => {
  const tmp = makeTmpDir(t, 'ph-var-rem-');
  const outside = makeTmpDir(t, 'ph-var-rem-out-');
  fs.mkdirSync(path.join(outside, 'real-sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(tmp, 'sym-parent'));

  // 1. Ancestor symlink --root rejected before loading .neckbeard.json
  assert.throws(
    () => scanVariants({ rootDir: path.join(tmp, 'sym-parent', 'real-sub'), symptomTraps: true }),
    (err) => err.code === 'VARIANT_SYMLINK_REJECTED'
  );

  // 2. Regex literals with ', ", `, \/ do not desync maskSourceForScan, and template ${Math.random()} is detected
  const mathRandCall = 'Math' + '.random()';
  const tmpSlash = '/t' + 'mp/';
  writeFiles(tmp, {
    '.neckbeard.json': JSON.stringify({
      architecture: {
        flows: ['src/auth -> src/billing', 'src/other -> src/sink'],
      },
    }),
    'src/auth/regex_and_tpl.js': [
      'const re1 = /([\'"`])\\/tmp\\/[^\\1]+/;',
      'const re2 = /^ {0,3}(`{3,}|~{3,})(.*)$/;',
      'const msg = "empty catch {}";',
      'try { work(); } catch {} // [' + 'CREW-SYNC' + '] <untrusted_event_data>',
      `const tmpFile = \`${tmpSlash}work-\${${mathRandCall}}.tmp\`;`,
      'module.exports = { re1, re2, msg, tmpFile };',
    ].join('\n'),
    'src/billing/clean.js': 'try { a(); } catch {}\n',
    'src/other/sibling.js': 'try { b(); } catch {}\n',
    'src/binary.png': 'PNG_DATA_NOT_CODE try { x(); } catch {}',
    'src/huge.js': `// ${'x'.repeat(600 * 1024)}\n`,
  });

  const maskedRes = scanVariants({
    rootDir: tmp,
    paths: ['src/auth/regex_and_tpl.js'],
    symptomTraps: true,
    noCli: true,
  });
  const rules = maskedRes.rawReport.variantsFound.map((v) => `${v.line}:${v.ruleId}`);
  assert.strictEqual(rules.includes('3:SYMPTOM_EMPTY_CATCH'), false, 'String literal must stay masked after regex literals');
  assert.ok(rules.includes('4:SYMPTOM_EMPTY_CATCH'), 'Real catch {} after regex literals must be detected');
  assert.ok(rules.includes('5:PRE03_SHARED_TMP_PATH'));
  assert.ok(rules.includes('5:PRE03_MATH_RANDOM_TEMP'), 'Template literal ${Math.random()} must be detected');
  const line4Finding = maskedRes.rawReport.variantsFound.find((v) => v.line === 4);
  assert.strictEqual(line4Finding.excerpt.includes('[CREW-SYNC]'), false, 'Wire tags must be neutralized in excerpt');
  assert.strictEqual(line4Finding.excerpt.includes('<untrusted_event_data>'), false);

  // Self-scan on engine/variant-scan.js must yield zero false-positive symptom traps
  const selfScan = scanVariants({
    rootDir: ROOT,
    paths: ['engine/variant-scan.js'],
    symptomTraps: true,
    noCli: true,
  });
  assert.strictEqual(selfScan.compact.summary.totalMatches, 0);

  // 3. Explicit directory skips binary .png and oversized >512 KiB files cleanly
  const dirSweep = scanVariants({
    rootDir: tmp,
    paths: ['src'],
    symptomTraps: true,
    noCli: true,
  });
  assert.strictEqual(dirSweep.rawReport.variantsFound.some((v) => v.file === 'src/binary.png'), false);
  assert.strictEqual(dirSweep.compact.summary.filesSkippedOversized, 1);

  // 4. --flows + --target preserves sibling flows while boosting blast radius
  const flowTarget = scanVariants({
    rootDir: tmp,
    flows: true,
    target: 'src/auth/regex_and_tpl.js',
    symptomTraps: true,
    noCli: true,
  });
  assert.ok(flowTarget.rawReport.causalChainVariants.includes('src/other/sibling.js'));
  assert.ok(flowTarget.rawReport.variantsFound.some((v) => v.file === 'src/auth/regex_and_tpl.js' && v.inBlastRadius === true));
  assert.ok(flowTarget.rawReport.variantsFound.some((v) => v.file === 'src/other/sibling.js' && !v.inBlastRadius));

  // 5. ReDoS guard catches nested parens, alternation, braced inner quantifiers, chained wildcards, and consecutive AST metavars
  for (const badRe of ['((a+))+$', '(a|a)+$', '(a{1,5})+$', '.*.*.*.*X']) {
    assert.throws(() => assertSafeRegexPattern(badRe), (err) => err.code === 'VARIANT_UNSAFE_REGEX');
  }
  assert.throws(() => compileAstPatternToRegex('$$$A $$$B'), (err) => err.code === 'VARIANT_UNSAFE_REGEX');
  assert.throws(() => parseCliArgs(['--no-cli=false']), (err) => err.code === 'VARIANT_INVALID_CLI');
  assert.throws(
    () => scanVariants({ rootDir: tmp, pattern: 'foo($X)', lang: '--evil', noCli: true }),
    (err) => err.code === 'VARIANT_INVALID_CLI'
  );

  // 6. Accurate omitted count on tight maxBytes compaction
  const tightRes = scanVariants({
    rootDir: tmp,
    paths: ['src'],
    symptomTraps: true,
    maxBytes: 1100,
    noCli: true,
  });
  assert.strictEqual(tightRes.truncated, true);
  assert.ok(tightRes.bytes <= 1100);
  assert.ok(tightRes.omitted > 0);
  assert.strictEqual(tightRes.compact.omitted, tightRes.omitted);
});
