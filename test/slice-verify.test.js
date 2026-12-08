'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SLICE_VERIFY_CLI = path.join(ROOT, 'engine', 'slice-verify.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  MAX_FLASHMOB_SLICES,
  parseBudgetMinutes,
  buildFlashmobPlan,
  verifySlices,
} = require('../engine/slice-verify');

function makeTmpDir(t, prefix = 'ph-slice-verify-') {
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

function runGit(cwd, args) {
  const res = spawnSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=PropellerHead Test',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ],
    {
      cwd,
      shell: false,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }
  );
  assert.strictEqual(
    res.status,
    0,
    `git ${args.join(' ')} failed (status=${res.status}): ${res.stderr || res.stdout}`
  );
  return res;
}

function runSliceVerifyCli(args, cwd = ROOT) {
  return spawnSync(process.execPath, [SLICE_VERIFY_CLI, ...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
  });
}

function makeValidSlice(id, overrides = {}) {
  return {
    sliceId: id,
    goal: `Implement clean bounded slice ${id}`,
    filesInScope: [`src/${id.toLowerCase()}.js`],
    filesOutOfScope: ['src/unrelated.js'],
    doneWhenCommand: `node --test test/${id.toLowerCase()}.test.js`,
    budget: '$1.00 / 15m',
    reviewer: 'edgelord',
    dependsOn: [],
    ...overrides,
  };
}

test('6-field brief completeness, disjointness, DAG checks, INV-LLM-07 & reviewer warnings', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    'src/s1.js': 'module.exports = 1;\n',
    'src/s2.js': 'module.exports = 2;\n',
  });

  // 1. Valid 2-slice DAG passes all gates
  const passRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('S1', { owner: 'neckbeard', builderModelFamily: 'claude', reviewerModelFamily: 'gemini' }),
      makeValidSlice('S2', {
        dependsOn: ['S1'],
        owner: 'neckbeard',
        builderModelFamily: 'claude',
        reviewerModelFamily: 'gemini',
      }),
    ],
  });
  assert.strictEqual(passRes.rawReport.summary.passed, true);
  assert.strictEqual(passRes.rawReport.gates.atomic.passed, true);
  assert.strictEqual(passRes.rawReport.gates.cutline.passed, true);
  assert.strictEqual(passRes.rawReport.gates.isolation.passed, true);
  assert.strictEqual(passRes.rawReport.gates.bounded.passed, true);

  // 2. Missing each of the 6 fields produces specific briefViolations
  const incomplete = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      {
        sliceId: 'BAD-FIELDS',
        goal: '',
        filesInScope: [],
        filesOutOfScope: [],
        doneWhenCommand: 'TBD',
        budget: '',
        reviewer: '',
      },
    ],
  });
  assert.strictEqual(incomplete.rawReport.gates.atomic.passed, false);
  const codes = new Set(incomplete.rawReport.gates.atomic.briefViolations.map((v) => v.code));
  for (const expected of [
    'missing-goal',
    'missing-filesInScope',
    'missing-filesOutOfScope',
    'invalid-doneWhenCommand',
    'missing-budget',
    'missing-reviewer',
  ]) {
    assert.ok(codes.has(expected), `expected brief violation code ${expected}`);
  }

  // 3. Path traversal, case-insensitive/prefix overlap, and parallel file collisions
  const pathIssues = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('P1', {
        filesInScope: ['src/Feature/', '../escape.js'],
        filesOutOfScope: ['src/feature/Sub.js'],
      }),
      makeValidSlice('P2', {
        filesInScope: ['SRC/feature/api.js'],
        filesOutOfScope: ['docs/readme.md'],
      }),
    ],
  });
  assert.strictEqual(pathIssues.rawReport.gates.atomic.passed, false);
  assert.ok(
    pathIssues.rawReport.gates.atomic.briefViolations.some((v) => v.code === 'invalid-filesInScope-path')
  );
  assert.ok(pathIssues.rawReport.gates.atomic.scopeOverlaps.length >= 1);
  assert.ok(pathIssues.rawReport.gates.atomic.fileCollisions.length >= 1);

  // 4. DAG cycle & missing dependency
  const dagBad = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('C1', { dependsOn: ['C2', 'GHOST'] }),
      makeValidSlice('C2', { dependsOn: ['C1'] }),
    ],
  });
  assert.strictEqual(dagBad.rawReport.topology.hasCycle, true);
  assert.ok(dagBad.rawReport.topology.missingDeps.some((m) => m.missingDep === 'GHOST'));
  assert.strictEqual(dagBad.rawReport.gates.atomic.passed, false);

  // 5. INV-LLM-07 bounded checks (>20m budget, >20m stuck, >=3 review rounds) + reviewer warnings
  const boundedBad = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('B1', {
        budget: '25m',
        stuckMinutes: 25,
        failedReviewRounds: 3,
        owner: 'neckbeard',
        reviewer: 'neckbeard',
        builderModelFamily: 'claude',
        reviewerModelFamily: 'claude',
      }),
    ],
  });
  assert.strictEqual(boundedBad.rawReport.gates.bounded.passed, false);
  const bCodes = new Set(boundedBad.rawReport.gates.bounded.violations.map((v) => v.code));
  assert.ok(bCodes.has('inv-llm-07-time-budget'));
  assert.ok(bCodes.has('inv-llm-07-stuck-timeout'));
  assert.ok(bCodes.has('inv-llm-07-review-rounds'));

  const warnKinds = new Set(boundedBad.rawReport.warnings.map((w) => w.kind));
  assert.ok(warnKinds.has('self-reviewer'));
  assert.ok(warnKinds.has('same-model-family-reviewer'));
});

test('.rainmaker.json cutline rejection via auto-discovery and --rainmaker --strict CLI', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    '.rainmaker.json': JSON.stringify({
      activeOutcome: 'Ship phase 1 deterministic engine',
      cutline: ['No OAuth', 'Do not build admin dashboard', 'Skip SMS'],
    }),
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        makeValidSlice('S-OAUTH', {
          goal: 'Add OAuth login provider',
          filesInScope: ['src/oauth.js'],
        }),
        makeValidSlice('S-ADMIN', {
          goal: 'Create admin dashboard charts',
          filesInScope: ['src/admin.js'],
        }),
        makeValidSlice('S-SMS', {
          goal: 'Send SMS alerts',
          filesInScope: ['src/sms.js'],
        }),
      ],
    }),
    'clean-slices.json': JSON.stringify({
      dagSlices: [makeValidSlice('S-CLEAN', { filesInScope: ['src/engine.js'] })],
    }),
    'alt-rainmaker.json': JSON.stringify({
      activeOutcome: 'Focused engine',
      cutline: ['No GraphQL'],
    }),
  });

  const autoRes = verifySlices({ rootDir: tmp, gitCoupling: false });
  assert.strictEqual(autoRes.rawReport.rainmaker.configured, true);
  assert.strictEqual(autoRes.rawReport.gates.cutline.passed, false);
  assert.strictEqual(autoRes.rawReport.summary.passed, false);
  assert.strictEqual(autoRes.rawReport.gates.cutline.violations.length, 3);

  const failCli = runSliceVerifyCli(['--root', tmp, '--strict', '--no-git-coupling', '--json']);
  assert.strictEqual(failCli.status, 1);
  assert.strictEqual(JSON.parse(failCli.stdout).gates.cutline.passed, false);

  const okCli = runSliceVerifyCli([
    '--root',
    tmp,
    '--slices',
    'clean-slices.json',
    '--rainmaker',
    'alt-rainmaker.json',
    '--strict',
    '--no-git-coupling',
    '--json',
  ]);
  assert.strictEqual(okCli.status, 0, okCli.stderr);
  assert.strictEqual(JSON.parse(okCli.stdout).summary.passed, true);
});

test('parallel worktree isolation detects missing CREW_PORT_BASE/CREW_DB_PATH/CREW_TMP_DIR & duplicate literals', (t) => {
  const tmp = makeTmpDir(t);

  // 1. Parallel slices missing required isolation env vars
  const missingRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('DEV', { doneWhenCommand: 'npm run dev -- --port 5173' }),
      makeValidSlice('E2E', { doneWhenCommand: 'npx playwright test' }),
      makeValidSlice('MIG', { doneWhenCommand: 'npx prisma migrate deploy && psql -f db.sql' }),
      makeValidSlice('TMP', { doneWhenCommand: 'node script.js > /tmp/work.log' }),
    ],
  });
  assert.strictEqual(missingRes.rawReport.gates.isolation.passed, false);
  const bySlice = new Map(missingRes.rawReport.gates.isolation.violations.map((v) => [v.sliceId, v]));
  assert.deepStrictEqual(bySlice.get('DEV').missingVars, ['CREW_PORT_BASE']);
  assert.deepStrictEqual(bySlice.get('E2E').missingVars, ['CREW_DB_PATH', 'CREW_PORT_BASE', 'CREW_TMP_DIR']);
  assert.deepStrictEqual(bySlice.get('MIG').missingVars, ['CREW_DB_PATH', 'CREW_PORT_BASE']);
  assert.deepStrictEqual(bySlice.get('TMP').missingVars, ['CREW_TMP_DIR']);

  // 2. Parallel slices with parameterized/distinct isolation vars pass
  const isolatedRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('DEV', {
        doneWhenCommand: 'CREW_PORT_BASE=$SLOT_PORT npm run dev -- --port $CREW_PORT_BASE',
      }),
      makeValidSlice('E2E', {
        doneWhenCommand:
          'CREW_PORT_BASE=15100 CREW_DB_PATH=.local/e2e.db CREW_TMP_DIR=.local/tmp npx playwright test',
      }),
      makeValidSlice('MIG', {
        doneWhenCommand: 'CREW_DB_PATH=.local/mig.db npx prisma migrate deploy',
      }),
    ],
  });
  assert.strictEqual(isolatedRes.rawReport.gates.isolation.passed, true);

  // 3. Parallel slices sharing identical literal isolation value fail with duplicate-isolation-value
  const dupRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('D1', { doneWhenCommand: 'CREW_PORT_BASE=15000 npm run dev' }),
      makeValidSlice('D2', { doneWhenCommand: 'CREW_PORT_BASE=15000 npm run start' }),
    ],
  });
  assert.strictEqual(dupRes.rawReport.gates.isolation.passed, false);
  assert.ok(
    dupRes.rawReport.gates.isolation.violations.some(
      (v) => v.code === 'duplicate-isolation-value' && v.missingVars.includes('CREW_PORT_BASE')
    )
  );

  // 4. Sequential dependent slices are not parallel, so dev server without CREW_PORT_BASE is not flagged
  const seqRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('SEQ1', { doneWhenCommand: 'npm run dev' }),
      makeValidSlice('SEQ2', { dependsOn: ['SEQ1'], doneWhenCommand: 'npm test' }),
    ],
  });
  assert.strictEqual(seqRes.rawReport.gates.isolation.passed, true);
});

test('semantic import and temporal git co-change cross-slice coupling warnings', (t) => {
  const tmp = makeTmpDir(t, 'ph-slice-coupling-');
  runGit(tmp, ['init']);

  writeFiles(tmp, {
    'src/a.js': "module.exports = require('./b');\n",
    'src/b.js': 'module.exports = { b: 1 };\n',
    'src/c.js': 'module.exports = { c: 1 };\n',
    'src/d.js': 'module.exports = { d: 1 };\n',
    'src/e.js': 'module.exports = { e: 1 };\n',
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        makeValidSlice('S1', { filesInScope: ['src/a.js', 'src/c.js'] }),
        makeValidSlice('S2', { filesInScope: ['src/b.js', 'src/d.js'] }),
        makeValidSlice('S3', { filesInScope: ['src/e.js'], dependsOn: ['S1'] }),
      ],
    }),
  });
  runGit(tmp, ['add', '.']);
  runGit(tmp, ['commit', '-m', 'init files']);

  for (let i = 1; i <= 3; i += 1) {
    writeFiles(tmp, {
      'src/c.js': `module.exports = { c: ${i + 1} };\n`,
      'src/d.js': `module.exports = { d: ${i + 1} };\n`,
    });
    runGit(tmp, ['add', 'src/c.js', 'src/d.js']);
    runGit(tmp, ['commit', '-m', `co-change c and d ${i}`]);
  }

  // Also test reversed dependency order: S1 imports S3 while S3 dependsOn S1
  writeFiles(tmp, {
    'src/a.js': "module.exports = [require('./b'), require('./e')];\n",
  });
  runGit(tmp, ['add', 'src/a.js']);
  runGit(tmp, ['commit', '-m', 'add reversed import']);

  const res = verifySlices({
    rootDir: tmp,
    gitCoupling: true,
    window: 50,
  });

  assert.strictEqual(res.rawReport.gates.coupling.gitCoupling.available, true);
  assert.ok(
    res.rawReport.gates.coupling.semanticWarnings.some(
      (w) => w.kind === 'parallel-import-coupling' && w.sliceA === 'S1' && w.sliceB === 'S2'
    )
  );
  assert.ok(
    res.rawReport.gates.coupling.semanticWarnings.some(
      (w) => w.kind === 'reversed-dependency-order' && w.sliceA === 'S1' && w.sliceB === 'S3'
    )
  );
  assert.ok(
    res.rawReport.gates.coupling.temporalWarnings.some(
      (w) => w.kind === 'parallel-cochange-split' && w.sliceA === 'S1' && w.sliceB === 'S2'
    )
  );
});

test('--emit-flashmob schema parity, read-only lanes, wave cap, and blocked export on failure', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        makeValidSlice('SLICE_WRITE', {
          owner: 'neckbeard',
          filesInScope: ['src/write.js'],
          doneWhenCommand: 'node --check src/write.js',
        }),
        makeValidSlice('SLICE_AUDIT', {
          owner: 'edgelord',
          filesInScope: ['src/audit.js'],
          doneWhenCommand: 'node --test test/audit.test.js',
        }),
        makeValidSlice('SLICE_NEXT', {
          owner: 'propellerhead',
          dependsOn: ['SLICE_WRITE'],
          filesInScope: ['src/next.js'],
          doneWhenCommand: 'node --check src/next.js',
        }),
      ],
    }),
  });

  const cliRes = runSliceVerifyCli([
    '--root',
    tmp,
    '--emit-flashmob',
    '--host',
    'antigravity',
    '--name',
    'Phase 1 Verify!',
    '--no-git-coupling',
    '--json',
  ]);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  const out = JSON.parse(cliRes.stdout);
  assert.strictEqual(out.flashmobBlockedReason, null);
  assert.strictEqual(out.flashmobPlan.name, 'phase-1-verify');
  assert.strictEqual(out.flashmobPlan.host, 'antigravity');
  // Default wave 0 emits only depth-0 slices (2 slices); depth-1 SLICE_NEXT is deferred to wave 1
  assert.strictEqual(out.flashmobPlan.slices.length, 2);
  assert.ok(out.warnings.some((w) => w.kind === 'flashmob-deferred-waves'));

  const wave1Res = runSliceVerifyCli([
    '--root',
    tmp,
    '--emit-flashmob',
    '--wave',
    '1',
    '--host',
    'antigravity',
    '--no-git-coupling',
    '--json',
  ]);
  assert.strictEqual(wave1Res.status, 0, wave1Res.stderr);
  const wave1Out = JSON.parse(wave1Res.stdout);
  assert.strictEqual(wave1Out.flashmobPlan.slices.length, 1);
  assert.strictEqual(wave1Out.flashmobPlan.slices[0].id, 'slice-next');
  assert.strictEqual(wave1Out.flashmobPlan.slices[0].lane, 'decompose');

  const auditSlice = out.flashmobPlan.slices.find((s) => s.id === 'slice-audit');
  const writeSlice = out.flashmobPlan.slices.find((s) => s.id === 'slice-write');
  assert.strictEqual(auditSlice.lane, 'audit');
  assert.strictEqual(auditSlice.writes, false);
  assert.strictEqual(writeSlice.lane, 'implement');
  assert.strictEqual(writeSlice.writes, true);
  assert.deepStrictEqual(
    Object.keys(writeSlice).sort(),
    ['doneWhen', 'id', 'lane', 'owns', 'summary', 'writes']
  );

  // Sequential slices editing same file: wave 0 emits S1 only (zero concurrent writer collision), wave 1 emits S2
  const seqShared = verifySlices({
    rootDir: tmp,
    emitFlashmob: true,
    gitCoupling: false,
    slices: [
      makeValidSlice('S1', { filesInScope: ['src/shared.js'] }),
      makeValidSlice('S2', { dependsOn: ['S1'], filesInScope: ['src/shared.js'] }),
    ],
  });
  assert.strictEqual(seqShared.rawReport.summary.passed, true);
  assert.strictEqual(seqShared.rawReport.flashmobPlan.slices.length, 1);
  assert.strictEqual(seqShared.rawReport.flashmobPlan.slices[0].id, 's1');
  const seqWave1 = verifySlices({
    rootDir: tmp,
    emitFlashmob: true,
    wave: 1,
    gitCoupling: false,
    slices: [
      makeValidSlice('S1', { filesInScope: ['src/shared.js'] }),
      makeValidSlice('S2', { dependsOn: ['S1'], filesInScope: ['src/shared.js'] }),
    ],
  });
  assert.strictEqual(seqWave1.rawReport.flashmobPlan.slices.length, 1);
  assert.strictEqual(seqWave1.rawReport.flashmobPlan.slices[0].id, 's2');

  // Gate failure blocks FlashMob plan export
  const blocked = verifySlices({
    rootDir: tmp,
    emitFlashmob: true,
    gitCoupling: false,
    slices: [{ sliceId: 'BAD', goal: '', filesInScope: [], filesOutOfScope: [], doneWhenCommand: '', budget: '', reviewer: '' }],
  });
  assert.strictEqual(blocked.rawReport.flashmobPlan, null);
  assert.ok(typeof blocked.rawReport.flashmobBlockedReason === 'string' && blocked.rawReport.flashmobBlockedReason.length > 0);

  // Wave cap at MAX_FLASHMOB_SLICES (8)
  const manySlices = [];
  for (let i = 1; i <= 10; i += 1) {
    manySlices.push(makeValidSlice(`S${String(i).padStart(2, '0')}`));
  }
  const capped = verifySlices({
    rootDir: tmp,
    emitFlashmob: true,
    gitCoupling: false,
    slices: manySlices,
  });
  assert.strictEqual(capped.rawReport.flashmobPlan.slices.length, MAX_FLASHMOB_SLICES);
  assert.ok(capped.rawReport.warnings.some((w) => w.kind === 'flashmob-wave-cap'));

  // Invalid host rejected
  const badHost = runSliceVerifyCli(['--root', tmp, '--emit-flashmob', '--host', 'invalid-host', '--no-git-coupling']);
  assert.strictEqual(badHost.status, 1);
  assert.strictEqual(JSON.parse(badHost.stderr).ok, false);
});

test('<= 8192 UTF-8 byte output cap, --out overflow, --enclave, and symlink refusal', (t) => {
  const tmp = makeTmpDir(t, 'ph-sv-cap-');
  const slices = [];
  for (let i = 1; i <= 160; i += 1) {
    const id = `SLICE-${String(i).padStart(3, '0')}-COMPACTION-CHECK-TARGET`;
    const prevId = i > 1 ? `SLICE-${String(i - 1).padStart(3, '0')}-COMPACTION-CHECK-TARGET` : null;
    slices.push(
      makeValidSlice(id, {
        goal: `Deliver verbose deterministic implementation slice ${id} with extensive context metadata`,
        filesInScope: [`src/feature-${i}/implementation-unit-${i}.js`],
        filesOutOfScope: [`src/other-${i}/protected-unit-${i}.js`],
        doneWhenCommand: `node --test test/feature-${i}.test.js`,
        dependsOn: prevId ? [prevId] : [],
      })
    );
  }
  writeFiles(tmp, {
    '.propellerhead.json': JSON.stringify({ dagSlices: slices }),
  });

  const cliRes = runSliceVerifyCli([
    '--root',
    tmp,
    '--top',
    '200',
    '--emit-flashmob',
    '--enclave',
    '--no-git-coupling',
    '--out',
    '.local/full-verify.json',
    '--json',
  ]);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  const bytes = Buffer.byteLength(cliRes.stdout, 'utf8');
  assert.ok(bytes <= MAX_OUTPUT_BYTES, `stdout ${bytes} exceeded ${MAX_OUTPUT_BYTES}`);

  const compact = JSON.parse(cliRes.stdout);
  assert.strictEqual(compact.ok, true);
  assert.strictEqual(compact.enclave, true);
  assert.strictEqual(compact.truncated, true);
  assert.ok(compact.omitted > 0);
  assert.strictEqual(compact.fullReportPath, '.local/full-verify.json');

  const fullPath = path.join(tmp, '.local', 'full-verify.json');
  assert.ok(fs.lstatSync(fullPath).isFile());
  const full = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  assert.strictEqual(full.summary.sliceCount, 160);

  // Symlinked .propellerhead.json, .rainmaker.json, and --out target are refused
  const outside = makeTmpDir(t, 'ph-sv-out-');
  writeFiles(outside, {
    'slices.json': JSON.stringify({ dagSlices: [makeValidSlice('S1')] }),
    'rain.json': JSON.stringify({ cutline: ['No OAuth'] }),
    'target.json': '{"untouched":true}\n',
  });

  const tmpSymSlices = makeTmpDir(t, 'ph-sv-sym1-');
  fs.symlinkSync(path.join(outside, 'slices.json'), path.join(tmpSymSlices, '.propellerhead.json'));
  const resSymSlices = runSliceVerifyCli(['--root', tmpSymSlices, '--no-git-coupling', '--json']);
  assert.strictEqual(resSymSlices.status, 1);
  assert.strictEqual(JSON.parse(resSymSlices.stderr).ok, false);

  const tmpSymRain = makeTmpDir(t, 'ph-sv-sym2-');
  writeFiles(tmpSymRain, { '.propellerhead.json': JSON.stringify({ dagSlices: [makeValidSlice('S1')] }) });
  fs.symlinkSync(path.join(outside, 'rain.json'), path.join(tmpSymRain, '.rainmaker.json'));
  const resSymRain = runSliceVerifyCli(['--root', tmpSymRain, '--no-git-coupling', '--json']);
  assert.strictEqual(resSymRain.status, 1);
  assert.strictEqual(JSON.parse(resSymRain.stderr).ok, false);

  const tmpSymOut = makeTmpDir(t, 'ph-sv-sym3-');
  writeFiles(tmpSymOut, { '.propellerhead.json': JSON.stringify({ dagSlices: [makeValidSlice('S1')] }) });
  fs.mkdirSync(path.join(tmpSymOut, '.local'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'target.json'), path.join(tmpSymOut, '.local', 'out.json'));
  const resSymOut = runSliceVerifyCli([
    '--root',
    tmpSymOut,
    '--no-git-coupling',
    '--out',
    '.local/out.json',
    '--json',
  ]);
  assert.strictEqual(resSymOut.status, 1);
  assert.strictEqual(
    fs.readFileSync(path.join(outside, 'target.json'), 'utf8'),
    '{"untouched":true}\n'
  );
});

test('remediation regressions: 64-char slug termination, wide-wave FlashMob atomicity, INV-LLM-07 budgets & fail-closed validation', (t) => {
  const tmp = makeTmpDir(t, 'ph-sv-remed-');

  // 1. Two colliding 65-char sliceIds sharing a 64-char prefix must terminate with distinct <=64-char slugs
  const prefix64 = 'a'.repeat(64);
  const slugRes = buildFlashmobPlan(
    [
      makeValidSlice(`${prefix64}1`, { filesInScope: ['src/one.js'] }),
      makeValidSlice(`${prefix64}2`, { filesInScope: ['src/two.js'] }),
    ],
    { depths: { [`${prefix64}1`]: 0, [`${prefix64}2`]: 0 } },
    { rootDir: tmp, host: 'antigravity' }
  );
  assert.strictEqual(slugRes.plan.slices.length, 2);
  assert.notStrictEqual(slugRes.plan.slices[0].id, slugRes.plan.slices[1].id);
  assert.ok(slugRes.plan.slices.every((s) => s.id.length <= 64));

  // 2. Prototype-key sliceId ("toString") does not break DAG depth computation
  const protoSliceRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('toString', { filesInScope: ['src/ts.js'] }),
      makeValidSlice('S2', { dependsOn: ['toString'], filesInScope: ['src/s2.js'] }),
    ],
  });
  assert.strictEqual(protoSliceRes.rawReport.summary.passed, true);
  assert.strictEqual(protoSliceRes.rawReport.topology.depths.toString, 0);
  assert.strictEqual(protoSliceRes.rawReport.topology.depths.S2, 1);

  // 3. Wide parallel wave preserves intact 8-slice flashmobPlan inside <= 8192B compact output
  const wideWave = [];
  for (let i = 1; i <= 150; i += 1) {
    wideWave.push(
      makeValidSlice(`WIDE-${String(i).padStart(3, '0')}`, {
        filesInScope: [`src/wide/w-${i}.js`],
        doneWhenCommand: `node --check src/wide/w-${i}.js`,
      })
    );
  }
  const wideRes = verifySlices({
    rootDir: tmp,
    top: 200,
    emitFlashmob: true,
    gitCoupling: false,
    slices: wideWave,
  });
  assert.ok(wideRes.bytes <= MAX_OUTPUT_BYTES);
  assert.strictEqual(wideRes.compact.flashmobPlan.slices.length, MAX_FLASHMOB_SLICES);

  // 4. Legacy slice.files cannot smuggle .env.production past validateSliceBriefs
  const envLeakRes = verifySlices({
    rootDir: tmp,
    emitFlashmob: true,
    gitCoupling: false,
    slices: [
      makeValidSlice('ENV1', {
        filesInScope: ['src/a.js'],
        files: ['.env.production'],
      }),
    ],
  });
  assert.strictEqual(envLeakRes.rawReport.summary.passed, false);
  assert.ok(envLeakRes.rawReport.gates.atomic.briefViolations.some((v) => v.code === 'invalid-files-path'));
  assert.strictEqual(envLeakRes.rawReport.flashmobPlan, null);

  // 5. INV-LLM-07 sums compound durations and enforces numeric/object/day budgets
  assert.strictEqual(parseBudgetMinutes('20m 30s'), 20.5);
  assert.strictEqual(parseBudgetMinutes('1d'), 1440);
  assert.strictEqual(parseBudgetMinutes(60), 60);
  assert.strictEqual(parseBudgetMinutes({ hours: 2 }), 120);

  const overBudget = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      makeValidSlice('B1', { budget: '20m 30s', filesInScope: ['src/b1.js'] }),
      makeValidSlice('B2', { budget: 60, filesInScope: ['src/b2.js'] }),
      makeValidSlice('B3', { budget: { hours: 2 }, filesInScope: ['src/b3.js'] }),
      makeValidSlice('B4', { budget: '1d', filesInScope: ['src/b4.js'] }),
    ],
  });
  assert.strictEqual(overBudget.rawReport.gates.bounded.passed, false);
  assert.strictEqual(overBudget.rawReport.gates.bounded.violations.length, 4);

  // 6. Malformed inputs fail closed (invisible chars, non-array dependsOn, non-string paths, empty budget obj, non-array cutline, bogus host)
  const malformedRes = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    slices: [
      {
        sliceId: 'MAL',
        goal: '\u200B',
        filesInScope: [123, true],
        filesOutOfScope: ['src/out.js'],
        doneWhenCommand: '\u200B',
        budget: { foo: '' },
        reviewer: '\u200B',
        dependsOn: 'NONEXISTENT_DEP',
      },
    ],
  });
  assert.strictEqual(malformedRes.rawReport.summary.passed, false);
  const malCodes = new Set(malformedRes.rawReport.gates.atomic.briefViolations.map((v) => v.code));
  assert.ok(malCodes.has('invalid-dependsOn'));
  assert.ok(malCodes.has('missing-goal'));
  assert.ok(malCodes.has('invalid-filesInScope-path'));
  assert.ok(malCodes.has('missing-doneWhenCommand'));
  assert.ok(malCodes.has('missing-budget'));
  assert.ok(malCodes.has('missing-reviewer'));

  writeFiles(tmp, {
    '.propellerhead.json': JSON.stringify({
      dagSlices: [{ sliceId: 'BAD', goal: '', filesInScope: [], filesOutOfScope: [], doneWhenCommand: '', budget: '', reviewer: '' }],
    }),
    '.rainmaker.json': JSON.stringify({ activeOutcome: 'Ship', cutline: 'No OAuth' }),
  });
  assert.throws(
    () => verifySlices({ rootDir: tmp, gitCoupling: false }),
    /cutline must be an array/i
  );

  // --emit-flashmob --host bogus-host exits 1 even when gates fail
  writeFiles(tmp, {
    '.rainmaker.json': JSON.stringify({ activeOutcome: 'Ship', cutline: [] }),
  });
  const badHostFail = runSliceVerifyCli([
    '--root',
    tmp,
    '--emit-flashmob',
    '--host',
    'bogus-host',
    '--no-git-coupling',
  ]);
  assert.strictEqual(badHostFail.status, 1);
  assert.strictEqual(JSON.parse(badHostFail.stderr).ok, false);
});

test('.crew/graph.json ingestion via loadCodeGraph, legacy fallback, and symlink refusal in slice-verify', (t) => {
  const tmp = makeTmpDir(t, 'ph-sv-graph-');
  writeFiles(tmp, {
    '.crew/graph.json': JSON.stringify({
      schema: 'crew.code-graph.v1',
      owner: 'propellerhead',
      nodes: [
        { id: 'src/alpha.js', file: 'src/alpha.js' },
        { id: 'src/beta.js', file: 'src/beta.js' },
      ],
      edges: [
        { from: 'src/alpha.js', to: 'src/beta.js', relation: 'imports', weight: 1 },
      ],
    }),
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        makeValidSlice('S-ALPHA', { filesInScope: ['src/alpha.js'] }),
        makeValidSlice('S-BETA', { filesInScope: ['src/beta.js'] }),
      ],
    }),
  });

  const res = verifySlices({
    rootDir: tmp,
    gitCoupling: false,
    disableCliAnalyzers: true,
    crewConfigDir: tmp,
  });
  assert.strictEqual(res.rawReport.summary.passed, true);
  assert.deepStrictEqual(res.rawReport.gates.coupling.sources, ['crew-graph']);
  assert.ok(
    res.rawReport.gates.coupling.semanticWarnings.some(
      (w) => w.kind === 'parallel-import-coupling' && w.sliceA === 'S-ALPHA' && w.sliceB === 'S-BETA'
    ),
    'expected parallel-import-coupling warning loaded from .crew/graph.json'
  );

  // Legacy .propellerhead-graph/graph.json read-only fallback still works
  const tmpLegacy = makeTmpDir(t, 'ph-sv-legacy-');
  writeFiles(tmpLegacy, {
    '.propellerhead-graph/graph.json': JSON.stringify({
      schema: 'propellerhead.code-graph.v1',
      nodes: [
        { id: 'src/alpha.js', file: 'src/alpha.js' },
        { id: 'src/beta.js', file: 'src/beta.js' },
      ],
      edges: [
        { from: 'src/alpha.js', to: 'src/beta.js', relation: 'imports', weight: 1 },
      ],
    }),
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        makeValidSlice('S-ALPHA', { filesInScope: ['src/alpha.js'] }),
        makeValidSlice('S-BETA', { filesInScope: ['src/beta.js'] }),
      ],
    }),
  });
  const legacyRes = verifySlices({
    rootDir: tmpLegacy,
    gitCoupling: false,
    disableCliAnalyzers: true,
    crewConfigDir: tmpLegacy,
  });
  assert.deepStrictEqual(legacyRes.rawReport.gates.coupling.sources, ['propeller-graph']);

  // Symlinked .crew directory must fail closed
  const outside = makeTmpDir(t, 'ph-sv-graph-outside-');
  writeFiles(outside, {
    'graph.json': JSON.stringify({ nodes: [], edges: [] }),
  });
  const tmpSym = makeTmpDir(t, 'ph-sv-graph-sym-');
  writeFiles(tmpSym, {
    '.propellerhead.json': JSON.stringify({
      dagSlices: [makeValidSlice('S1', { filesInScope: ['src/a.js'] })],
    }),
  });
  fs.symlinkSync(outside, path.join(tmpSym, '.crew'));

  assert.throws(
    () => verifySlices({ rootDir: tmpSym, gitCoupling: false, disableCliAnalyzers: true }),
    /symlink/i
  );
  const symCli = runSliceVerifyCli(['--root', tmpSym, '--no-git-coupling', '--json']);
  assert.strictEqual(symCli.status, 1);
  assert.strictEqual(JSON.parse(symCli.stderr).ok, false);
});
