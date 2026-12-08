'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ARCH_AUDIT_CLI = path.join(ROOT, 'engine', 'arch-audit.js');

const {
  MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  SCRUBBED_ENV_KEYS,
  REQUIRED_CHROME_FLAGS,
  writeOverflowArtifact,
  compactPayload,
  formatCompactJson,
  scrubChildEnv,
  assertSafeChromeLaunch,
  runSafeCli,
} = require('../engine/compact');
const {
  DEFAULT_GRAPH_REL,
  loadCodeGraph,
  buildGraphModel,
  findCircularDependencies,
  computeModuleMetrics,
  detectLayerViolations,
  analyzeSliceBoundaries,
  parseDepcruiseOutput,
  parseMadgeOutput,
  runOptionalCliAnalyzers,
  auditArchitecture,
} = require('../engine/arch-audit');

function makeTmpDir(t, prefix = 'ph-arch-audit-') {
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

function runArchAuditCli(args, cwd = ROOT) {
  return spawnSync(process.execPath, [ARCH_AUDIT_CLI, ...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
  });
}

test('Tarjan SCC cycles, self-loops, and pure-Node static fallback with comment stripping', (t) => {
  const nodes = new Set(['src/a.js', 'src/b.js', 'src/c.js', 'src/x.js', 'src/y.js', 'src/self.js', 'src/entry.js', 'src/leaf.js']);
  const edges = new Map([
    ['src/entry.js\0src/a.js', 1],
    ['src/a.js\0src/b.js', 1],
    ['src/b.js\0src/c.js', 1],
    ['src/c.js\0src/a.js', 1],
    ['src/x.js\0src/y.js', 1],
    ['src/y.js\0src/x.js', 1],
    ['src/self.js\0src/self.js', 1],
    ['src/a.js\0src/leaf.js', 1],
  ]);

  const model = buildGraphModel(nodes, edges);
  const cycles = findCircularDependencies(model);

  assert.strictEqual(cycles.length, 3);
  const scc3 = cycles.find((c) => c.kind === 'scc' && c.size === 3);
  const scc2 = cycles.find((c) => c.kind === 'scc' && c.size === 2);
  const selfLoop = cycles.find((c) => c.kind === 'self-loop' && c.size === 1);

  assert.deepStrictEqual(scc3 && scc3.nodes, ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.deepStrictEqual(scc2 && scc2.nodes, ['src/x.js', 'src/y.js']);
  assert.deepStrictEqual(selfLoop && selfLoop.nodes, ['src/self.js']);

  // End-to-end static-node fallback without graph.json
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    'src/entry.js': [
      "const a = require('./a');",
      "// require('./fake-commented');",
      "/* import './fake-block-comment'; */",
      'module.exports = a;',
    ].join('\n'),
    'src/a.js': "import b from './b.js';\nexport { leaf } from './leaf';\nexport default b;\n",
    'src/b.js': "const a = require('./a');\nmodule.exports = a;\n",
    'src/self.js': "const self = require('./self');\nmodule.exports = self;\n",
    'src/leaf.js': 'export const leaf = 1;\n',
    'src/fake-commented.js': 'module.exports = 0;\n',
  });

  const audit = auditArchitecture({
    rootDir: tmp,
    disableCliAnalyzers: true,
  });

  assert.ok(audit.rawReport.sources.includes('static-node'));
  assert.strictEqual(audit.rawReport.summary.cycles, 2);
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.kind === 'scc' && c.nodes.includes('src/a.js') && c.nodes.includes('src/b.js')
    )
  );
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.kind === 'self-loop' && c.nodes.length === 1 && c.nodes[0] === 'src/self.js'
    )
  );
  const fakeMetric = computeModuleMetrics(
    buildGraphModel(
      new Set(audit.rawReport.hotspots.map((h) => h.file)),
      new Map()
    )
  );
  assert.ok(fakeMetric);
  assert.strictEqual(
    audit.rawReport.hotspots.some((h) => h.file === 'src/fake-commented.js'),
    false,
    'commented-out require must not create a dependency edge'
  );
});

test('crew-graph graph.json ingestion (loadCodeGraph), legacy fallback, fan-in/fan-out hotspots, Martin instability I = Ce/(Ca+Ce), and communities', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    '.crew/graph.json': JSON.stringify({
      schema: 'crew.code-graph.v1',
      owner: 'propellerhead',
      nodes: [
        { id: 'v2:app/entry.js::main', source_file: 'app/entry.js' },
        { id: 'v2:svc/mid.js::run', source_file: 'svc/mid.js' },
        { id: 'v2:svc/other.js::op', source_file: 'svc/other.js' },
        { id: 'v2:lib/core.js::core', source_file: 'lib/core.js' },
      ],
      edges: [
        { source: 'v2:app/entry.js::main', target: 'v2:svc/mid.js::run', relation: 'imports' },
        { source: 'v2:app/entry.js::main', target: 'v2:svc/other.js::op', relation: 'imports' },
        { source: 'v2:app/entry.js::main', target: 'v2:lib/core.js::core', relation: 'imports' },
        { source: 'v2:svc/mid.js::run', target: 'v2:lib/core.js::core', relation: 'requires' },
        { source: 'v2:svc/other.js::op', target: 'v2:lib/core.js::core', relation: 'imports' },
        // Structural contains edge should be ignored for coupling
        { source: 'v2:lib/core.js::core', target: 'v2:app/entry.js::main', relation: 'contains' },
      ],
      communities: {
        'v2:app/entry.js::main': 'comm-app',
        'v2:svc/mid.js::run': 'comm-svc',
        'v2:lib/core.js::core': 'comm-core',
      },
      cohesion_scores: {
        'comm-app': 0.85,
        'comm-svc': 0.22,
        'comm-core': 0.91,
      },
    }),
  });

  const loaded = loadCodeGraph(path.join(tmp, DEFAULT_GRAPH_REL), tmp);
  assert.strictEqual(loaded.source, 'crew-graph');
  assert.strictEqual(loaded.crossFileEdgeCount, 5);
  const legacyLoaderExport = ['load', 'Rusty', 'Graphify', 'Graph'].join('');
  assert.strictEqual(require('../engine/arch-audit')[legacyLoaderExport], undefined);

  const audit = auditArchitecture({
    rootDir: tmp,
    disableCliAnalyzers: true,
    crewConfigDir: tmp,
  });

  assert.deepStrictEqual(audit.rawReport.sources, ['crew-graph']);
  const byFile = new Map(audit.rawReport.hotspots.map((h) => [h.file, h]));

  assert.deepStrictEqual(byFile.get('lib/core.js'), {
    file: 'lib/core.js',
    module: 'lib',
    fanIn: 3,
    fanOut: 0,
    degree: 3,
    instability: 0,
  });
  assert.deepStrictEqual(byFile.get('app/entry.js'), {
    file: 'app/entry.js',
    module: 'app',
    fanIn: 0,
    fanOut: 3,
    degree: 3,
    instability: 1,
  });
  assert.deepStrictEqual(byFile.get('svc/mid.js'), {
    file: 'svc/mid.js',
    module: 'svc',
    fanIn: 1,
    fanOut: 1,
    degree: 2,
    instability: 0.5,
  });

  const modInst = new Map(audit.rawReport.moduleInstability.map((m) => [m.module, m]));
  assert.strictEqual(modInst.get('lib').instability, 0);
  assert.strictEqual(modInst.get('app').instability, 1);
  assert.strictEqual(modInst.get('svc').instability, 0.5);

  assert.strictEqual(audit.rawReport.communities.communityCount, 3);
  assert.strictEqual(audit.rawReport.communities.averageCohesion, 0.66);
  assert.strictEqual(audit.rawReport.communities.lowCohesionCommunities.length, 1);
  assert.strictEqual(audit.rawReport.communities.lowCohesionCommunities[0].community, 'comm-svc');
});

test('layer violations against .neckbeard.json flows/boundaries and explicit --layers spec', (t) => {
  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    'api/handler.js': [
      "const svc = require('../domain/service');",
      "const badDb = require('../db/store');",
      'module.exports = { svc, badDb };',
    ].join('\n'),
    'domain/service.js': "const store = require('../db/store');\nmodule.exports = store;\n",
    'db/store.js': [
      "const leak = require('../api/handler');",
      'module.exports = leak;',
    ].join('\n'),
    'ui/view.js': "const store = require('../db/store');\nmodule.exports = store;\n",
    '.neckbeard.json': JSON.stringify({
      architecture: {
        flows: ['api->domain', 'domain->db'],
      },
      boundaries: {
        external: { ingress: ['api/handler.js'] },
        internal: { data: ['db/store.js'] },
      },
    }),
    'layers-spec.json': JSON.stringify({
      layers: [
        { name: 'ui', rank: 1, paths: ['ui/**'], allow: ['api'] },
        { name: 'api', rank: 2, paths: ['api/**'], deny: ['db'] },
        { name: 'domain', rank: 3, paths: ['domain/**'] },
        { name: 'db', rank: 4, paths: ['db/**'] },
      ],
      forbidden: ['ui->db'],
      rules: [{ from: 'db', to: 'api', allow: false }],
    }),
  });

  // 1. .neckbeard.json flows & boundaries
  const nbAudit = auditArchitecture({
    rootDir: tmp,
    disableCliAnalyzers: true,
  });
  assert.strictEqual(nbAudit.rawReport.layerViolations.configured, true);
  assert.strictEqual(nbAudit.rawReport.layerViolations.source, 'neckbeard');
  const nbItems = nbAudit.rawReport.layerViolations.items;
  assert.ok(
    nbItems.some((v) => v.kind === 'undeclared-flow' && v.from === 'api/handler.js' && v.to === 'db/store.js')
  );
  assert.ok(
    nbItems.some((v) => v.kind === 'boundary-inversion' && v.from === 'db/store.js' && v.to === 'api/handler.js')
  );
  assert.strictEqual(
    nbItems.some((v) => v.from === 'api/handler.js' && v.to === 'domain/service.js'),
    false,
    'declared flow api->domain must not violate'
  );

  // 2. Explicit --layers spec (including rank-inversion polarity verification)
  const specAudit = auditArchitecture({
    rootDir: tmp,
    layersPath: 'layers-spec.json',
    disableCliAnalyzers: true,
  });
  assert.strictEqual(specAudit.rawReport.layerViolations.configured, true);
  assert.strictEqual(specAudit.rawReport.layerViolations.source, 'layers-spec');
  const specItems = specAudit.rawReport.layerViolations.items;
  const specKinds = new Set(specItems.map((v) => v.kind));
  assert.ok(specKinds.has('forbidden-rule'));
  assert.ok(specKinds.has('layer-deny'));
  assert.ok(specKinds.has('layer-allowlist'));
  assert.ok(specKinds.has('rank-inversion'));
  assert.ok(
    specItems.some(
      (v) => v.kind === 'rank-inversion' && v.from === 'db/store.js' && v.to === 'api/handler.js'
    ),
    'upward db -> api dependency must trigger rank-inversion'
  );
  assert.strictEqual(
    specItems.some(
      (v) =>
        v.kind === 'rank-inversion' &&
        ((v.from === 'api/handler.js' && v.to === 'domain/service.js') ||
          (v.from === 'domain/service.js' && v.to === 'db/store.js'))
    ),
    false,
    'valid outer->inner downward dependencies must NOT trigger rank-inversion'
  );
});

test('slice boundary disjointness, reversed-dependency-order, and parallel-import-coupling checks', () => {
  const slices = [
    { sliceId: 'S1', filesInScope: ['src/a.js'], dependsOn: [] },
    { sliceId: 'S2', filesInScope: ['src/b.js'], dependsOn: [] },
    { sliceId: 'S3', filesInScope: ['src/c.js'], dependsOn: ['S1'] },
    { sliceId: 'S4', filesInScope: ['src/d.js'], dependsOn: ['S1'] },
  ];
  const edges = [
    { from: 'src/a.js', to: 'src/b.js', weight: 1 }, // parallel import S1 -> S2
    { from: 'src/a.js', to: 'src/c.js', weight: 1 }, // reversed: S3 dependsOn S1, but S1 imports S3
    { from: 'src/d.js', to: 'src/a.js', weight: 1 }, // valid: S4 dependsOn S1
  ];

  const report = analyzeSliceBoundaries(slices, edges);
  assert.strictEqual(report.configured, true);
  assert.strictEqual(report.dagValid, true);
  assert.ok(
    report.crossSliceCouplings.some(
      (c) => c.kind === 'parallel-import-coupling' && c.sliceA === 'S1' && c.sliceB === 'S2'
    )
  );
  assert.ok(
    report.crossSliceCouplings.some(
      (c) => c.kind === 'reversed-dependency-order' && c.sliceA === 'S1' && c.sliceB === 'S3'
    )
  );
  assert.strictEqual(
    report.crossSliceCouplings.some((c) => c.sliceA === 'S4' && c.sliceB === 'S1'),
    false
  );

  // Overlapping files between parallel slices
  const collisionReport = analyzeSliceBoundaries(
    [
      { sliceId: 'P1', filesInScope: ['src/shared.js'], dependsOn: [] },
      { sliceId: 'P2', filesInScope: ['src/shared.js'], dependsOn: [] },
    ],
    []
  );
  assert.strictEqual(collisionReport.dagValid, false);
  assert.strictEqual(collisionReport.fileCollisions.length, 1);
});

test('--git-coupling co-change, churn*fanIn fragility & parallel slice split in isolated temp git repo', (t) => {
  const tmp = makeTmpDir(t, 'ph-arch-git-');
  runGit(tmp, ['init']);

  writeFiles(tmp, {
    'src/core.js': 'module.exports = { v: 1 };\n',
    'src/a.js': "module.exports = require('./core');\n",
    'src/b.js': "module.exports = require('./core');\n",
    'src/c.js': "module.exports = require('./core');\n",
    'src/config.js': 'module.exports = { step: 1 };\n',
    'src/schema.js': 'module.exports = { step: 1 };\n',
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        { sliceId: 'S1', filesInScope: ['src/config.js'], dependsOn: [] },
        { sliceId: 'S2', filesInScope: ['src/schema.js'], dependsOn: [] },
      ],
    }),
  });

  runGit(tmp, ['add', 'src/core.js', 'src/a.js', 'src/b.js', 'src/c.js', '.propellerhead.json']);
  runGit(tmp, ['commit', '-m', 'init core and consumers']);

  for (let step = 1; step <= 3; step += 1) {
    writeFiles(tmp, {
      'src/config.js': `module.exports = { step: ${step} };\n`,
      'src/schema.js': `module.exports = { step: ${step} };\n`,
    });
    runGit(tmp, ['add', 'src/config.js', 'src/schema.js']);
    runGit(tmp, ['commit', '-m', `co-change step ${step}`]);
  }

  // Touch core.js a second time so its churn is 2 while fanIn is 3 -> fragility = 6
  writeFiles(tmp, {
    'src/core.js': 'module.exports = { v: 2 };\n',
    'src/c.js': "module.exports = [require('./core'), 2];\n",
  });
  runGit(tmp, ['add', 'src/core.js', 'src/c.js']);
  runGit(tmp, ['commit', '-m', 'update core and c']);

  const audit = auditArchitecture({
    rootDir: tmp,
    gitCoupling: true,
    window: 50,
    disableCliAnalyzers: true,
  });

  const gc = audit.rawReport.gitCoupling;
  assert.strictEqual(gc.enabled, true);
  assert.strictEqual(gc.available, true);
  assert.strictEqual(gc.skipped, false);
  assert.strictEqual(gc.commitsAnalyzed, 5);

  const pair = gc.hiddenCouplings.find(
    (p) =>
      (p.fileA === 'src/config.js' && p.fileB === 'src/schema.js') ||
      (p.fileA === 'src/schema.js' && p.fileB === 'src/config.js')
  );
  assert.ok(pair, 'expected non-import co-change pair src/config.js <-> src/schema.js');
  assert.strictEqual(pair.coChanges, 3);
  assert.strictEqual(pair.jaccard, 1);
  assert.ok(pair.lift > 1);
  assert.strictEqual(pair.hasImportEdge, false);

  const coreFragility = gc.fragilityHotspots.find((h) => h.file === 'src/core.js');
  assert.ok(coreFragility, 'expected src/core.js in fragilityHotspots');
  assert.strictEqual(coreFragility.churn, 2);
  assert.strictEqual(coreFragility.fanIn, 3);
  assert.strictEqual(coreFragility.fragility, 6);

  assert.ok(
    audit.rawReport.sliceBoundaries.crossSliceCouplings.some(
      (c) => c.kind === 'parallel-cochange-split' && c.sliceA === 'S1' && c.sliceB === 'S2'
    )
  );

  const cliRes = runArchAuditCli(['--root', tmp, '--git-coupling', '--window', '50', '--json']);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const parsed = JSON.parse(cliRes.stdout);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.gitCoupling.available, true);
});

test('graceful skip of --git-coupling on non-git directory', (t) => {
  // Use a temp dir explicitly outside any git repo (os.tmpdir() is outside git)
  const tmp = makeTmpDir(t, 'ph-nongit-');
  writeFiles(tmp, {
    'src/index.js': "const helper = require('./helper');\nmodule.exports = helper;\n",
    'src/helper.js': 'module.exports = 42;\n',
  });

  const audit = auditArchitecture({
    rootDir: tmp,
    gitCoupling: true,
    disableCliAnalyzers: true,
  });
  assert.strictEqual(audit.rawReport.ok, true);
  assert.strictEqual(audit.rawReport.gitCoupling.enabled, true);
  assert.strictEqual(audit.rawReport.gitCoupling.available, false);
  assert.strictEqual(audit.rawReport.gitCoupling.skipped, true);
  assert.strictEqual(audit.rawReport.gitCoupling.reason, 'not a git repository');

  const cliRes = runArchAuditCli(['--root', tmp, '--git-coupling', '--json']);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const parsed = JSON.parse(cliRes.stdout);
  assert.strictEqual(parsed.gitCoupling.skipped, true);
  assert.strictEqual(parsed.gitCoupling.available, false);
});

test('<= 8192 UTF-8 byte cap, secret censoring, and atomic --out overflow artifact persistence', (t) => {
  const tmp = makeTmpDir(t, 'ph-overflow-');
  const nodes = [];
  const edges = [];
  for (let i = 0; i < 240; i += 1) {
    nodes.push({
      id: `src/module-${String(i).padStart(3, '0')}/very-descriptive-service-component-file.js`,
    });
  }
  for (let i = 0; i < 239; i += 1) {
    edges.push({
      source: nodes[i].id,
      target: nodes[i + 1].id,
      relation: 'imports',
    });
  }
  writeFiles(tmp, {
    '.crew/graph.json': JSON.stringify({ nodes, edges }),
  });

  const cliRes = runArchAuditCli([
    '--root',
    tmp,
    '--top',
    '200',
    '--out',
    '.local/full-arch.json',
    '--json',
  ]);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  const byteLen = Buffer.byteLength(cliRes.stdout, 'utf8');
  assert.ok(byteLen <= MAX_OUTPUT_BYTES, `stdout ${byteLen} exceeded ${MAX_OUTPUT_BYTES}`);

  const compact = JSON.parse(cliRes.stdout);
  assert.strictEqual(compact.ok, true);
  assert.strictEqual(compact.truncated, true);
  assert.ok(compact.omitted > 0);
  assert.strictEqual(compact.fullReportPath, '.local/full-arch.json');

  const overflowAbs = path.join(tmp, '.local', 'full-arch.json');
  const st = fs.lstatSync(overflowAbs);
  assert.ok(st.isFile() && !st.isSymbolicLink());
  const full = JSON.parse(fs.readFileSync(overflowAbs, 'utf8'));
  assert.strictEqual(full.summary.nodes, 240);
  assert.strictEqual(full.hotspots.length, 240);

  // Auto overflow naming uses crypto.randomBytes (no Math.random) and atomic write
  const autoOverflow = writeOverflowArtifact('auto', { hello: 'world' }, tmp, { prefix: 'unit' });
  assert.ok(autoOverflow.relativePath.startsWith('.local/unit-'));
  assert.ok(fs.lstatSync(autoOverflow.path).isFile());

  // Secret censoring in compact output
  const fakeToken = ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('_');
  const censored = formatCompactJson({ note: `token=${fakeToken}` });
  assert.strictEqual(censored.includes(fakeToken), false);
});

test('O_NOFOLLOW symlink rejection, path traversal refusal, and oversized file rejection', (t) => {
  const tmp = makeTmpDir(t, 'ph-sec-');
  const outside = makeTmpDir(t, 'ph-outside-');
  writeFiles(outside, {
    'secret.json': JSON.stringify({ nodes: [{ id: 'src/a.js' }], edges: [] }),
    'out-target.json': '{"untouched":true}\n',
  });
  fs.mkdirSync(path.join(tmp, '.crew'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'secret.json'), path.join(tmp, '.crew', 'graph.json'));

  // 1. Symlinked graph.json rejected
  assert.throws(
    () => auditArchitecture({ rootDir: tmp, disableCliAnalyzers: true }),
    /symlink/i
  );
  const symCli = runArchAuditCli(['--root', tmp, '--json']);
  assert.strictEqual(symCli.status, 1);
  assert.strictEqual(JSON.parse(symCli.stderr).ok, false);

  // 2. Symlink ancestor directory rejected
  const tmpAnc = makeTmpDir(t, 'ph-anc-');
  fs.symlinkSync(outside, path.join(tmpAnc, '.crew'));
  // Ensure secret file is named graph.json inside symlinked dir
  writeFiles(outside, { 'graph.json': JSON.stringify({ nodes: [], edges: [] }) });
  assert.throws(
    () => auditArchitecture({ rootDir: tmpAnc, disableCliAnalyzers: true }),
    /symlink/i
  );

  // 3. Symlink --out target refused without modifying target
  const tmpOut = makeTmpDir(t, 'ph-out-sym-');
  writeFiles(tmpOut, { 'src/a.js': 'module.exports = 1;\n' });
  fs.mkdirSync(path.join(tmpOut, '.local'), { recursive: true });
  fs.symlinkSync(
    path.join(outside, 'out-target.json'),
    path.join(tmpOut, '.local', 'evil.json')
  );
  assert.throws(
    () =>
      auditArchitecture({
        rootDir: tmpOut,
        outPath: '.local/evil.json',
        disableCliAnalyzers: true,
      }),
    /symlink/i
  );
  assert.strictEqual(
    fs.readFileSync(path.join(outside, 'out-target.json'), 'utf8'),
    '{"untouched":true}\n'
  );

  // 4. Relative path escaping root rejected
  assert.throws(
    () => auditArchitecture({ rootDir: tmpOut, graphPath: '../escape.json', disableCliAnalyzers: true }),
    /escaping root/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: tmpOut, outPath: '../escape.json', disableCliAnalyzers: true }),
    /escaping root/i
  );

  // 5. Oversized graph.json & oversized --layers rejected, plus zero-edge graph static fallback
  const tmpBig = makeTmpDir(t, 'ph-big-');
  writeFiles(tmpBig, {
    '.crew/graph.json': JSON.stringify({ nodes: [{ id: 'src/a.js' }], edges: [] }),
    'src/a.js': "const b = require('./b');\nmodule.exports = b;\n",
    'src/b.js': 'module.exports = 1;\n',
  });
  const zeroEdgeAudit = auditArchitecture({ rootDir: tmpBig, disableCliAnalyzers: true });
  assert.ok(zeroEdgeAudit.rawReport.sources.includes('static-node'));
  assert.throws(
    () => auditArchitecture({ rootDir: tmpBig, maxGraphBytes: 16, disableCliAnalyzers: true }),
    /oversized|too large|exceeds/i
  );
  const bigLayersPath = path.join(tmpBig, 'huge-layers.json');
  fs.writeFileSync(bigLayersPath, 'x'.repeat(DEFAULT_MAX_READ_BYTES + 128), 'utf8');
  assert.throws(
    () => auditArchitecture({ rootDir: tmpBig, layersPath: 'huge-layers.json', disableCliAnalyzers: true }),
    /oversized|too large|exceeds/i
  );
});

test('--enclave mode and runSafeCli networkTool guard', (t) => {
  const tmp = makeTmpDir(t, 'ph-enclave-');
  writeFiles(tmp, {
    'src/a.js': 'module.exports = 1;\n',
  });

  const audit = auditArchitecture({ rootDir: tmp, enclave: true, disableCliAnalyzers: true });
  assert.strictEqual(audit.compact.enclave, true);

  const cliRes = runArchAuditCli(['--root', tmp, '--enclave', '--json']);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  assert.strictEqual(JSON.parse(cliRes.stdout).enclave, true);

  assert.throws(
    () => runSafeCli(process.execPath, ['-e', 'process.exit(0)'], { enclave: true, networkTool: true }),
    /Refusing network CLI invocation in --enclave offline mode/
  );
});

test('scrubChildEnv strips all 10 dangerous keys (case-insensitive) and runSafeCli isolates child env', () => {
  const poisonedEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    SAFE_KEEP: 'preserved-value',
    node_options: '--bogus-lowercase',
  };
  for (const key of SCRUBBED_ENV_KEYS) {
    poisonedEnv[key] = key === 'NODE_OPTIONS' ? '--invalid-flag-must-be-scrubbed' : `/tmp/evil-${key}`;
  }

  const scrubbed = scrubChildEnv(poisonedEnv);
  assert.strictEqual(scrubbed.SAFE_KEEP, 'preserved-value');
  assert.strictEqual('node_options' in scrubbed, false);
  for (const key of SCRUBBED_ENV_KEYS) {
    assert.strictEqual(key in scrubbed, false, `expected ${key} to be scrubbed`);
  }

  const probeScript = [
    'const keys = JSON.parse(process.argv[1]);',
    'const leaked = keys.filter((k) => Object.keys(process.env).some((e) => e.toUpperCase() === k));',
    'process.stdout.write(JSON.stringify({ leaked, safe: process.env.SAFE_KEEP }));',
  ].join('');

  const res = runSafeCli(process.execPath, ['-e', probeScript, JSON.stringify(SCRUBBED_ENV_KEYS)], {
    env: poisonedEnv,
  });
  assert.strictEqual(res.ok, true, res.stderr || res.error);
  const childReport = JSON.parse(res.stdout);
  assert.deepStrictEqual(childReport.leaked, []);
  assert.strictEqual(childReport.safe, 'preserved-value');
});

test('Chrome/CDP launch guard enforces --use-mock-keychain and --password-store=basic', () => {
  assert.deepStrictEqual(REQUIRED_CHROME_FLAGS, ['--use-mock-keychain', '--password-store=basic']);

  // Reject Chrome binaries missing required flags
  for (const bin of [
    'chrome',
    'chromium',
    'google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'msedge',
    'brave',
  ]) {
    assert.throws(
      () => assertSafeChromeLaunch(bin, ['--headless']),
      /required keychain policy flags/i
    );
    assert.throws(
      () => assertSafeChromeLaunch(bin, ['--use-mock-keychain']),
      /--password-store=basic/
    );
    assert.throws(
      () => assertSafeChromeLaunch(bin, ['--password-store=basic']),
      /--use-mock-keychain/
    );
    assert.doesNotThrow(() =>
      assertSafeChromeLaunch(bin, ['--headless', '--use-mock-keychain', '--password-store=basic'])
    );
  }

  // Reject non-Chrome binary invoked with CDP flags lacking required keychain policy flags
  assert.throws(
    () => runSafeCli(process.execPath, ['-e', 'process.exit(0)', '--', '--remote-debugging-port=9222']),
    /required keychain policy flags/i
  );
  assert.throws(
    () => runSafeCli(process.execPath, ['-e', 'process.exit(0)', '--', '--remote-debugging-pipe', '--use-mock-keychain']),
    /--password-store=basic/
  );

  // Allow when both required flags are provided
  const okRes = runSafeCli(process.execPath, [
    '-e',
    'process.stdout.write("cdp-ok")',
    '--',
    '--remote-debugging-port=9222',
    '--use-mock-keychain',
    '--password-store=basic',
  ]);
  assert.strictEqual(okRes.ok, true, okRes.stderr || okRes.error);
  assert.strictEqual(okRes.stdout, 'cdp-ok');
});

test('engine modules contain zero Math.random() or shell: true patterns', () => {
  for (const rel of [
    'engine/compact.js',
    'engine/arch-audit.js',
    'engine/slice-verify.js',
    'engine/graph-query.js',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.strictEqual(/\bMath\.random\s*\(/.test(src), false, `${rel} must not use Math.random()`);
    assert.strictEqual(/shell\s*:\s*true/.test(src), false, `${rel} must not enable shell: true`);
  }
});

test('hardening regressions: proto pollution, key/overflow redaction, absolute outPath, Chrome variants/symlinks, linear glob & DAG prefixes', (t) => {
  const tmp = makeTmpDir(t, 'ph-remediate-');

  // 1. Prototype-pollution key ("__proto__") and untrusted fullReportPath / key secret censoring
  const fakeToken = ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('_');
  const pollutedInput = JSON.parse(
    `{"__proto__":{"polluted":true},"items":${JSON.stringify(Array.from({ length: 120 }, (_, i) => `item-${i}`))},"${fakeToken}":"val","fullReportPath":"${fakeToken}"}`
  );
  const compactedProto = compactPayload(pollutedInput, { maxBytes: 1024 });
  assert.strictEqual(compactedProto.data.polluted, undefined);
  assert.strictEqual(Object.prototype.polluted, undefined);
  assert.strictEqual(compactedProto.json.includes(fakeToken), false);
  assert.ok(compactedProto.omitted > 0);
  assert.ok(Array.isArray(compactedProto.data.items));

  // 2. writeOverflowArtifact censors secrets by default and blocks absolute paths outside root unless opted in
  const overflowWithSecret = writeOverflowArtifact('.local/redacted.json', { secret: fakeToken }, tmp);
  const overflowDisk = fs.readFileSync(overflowWithSecret.path, 'utf8');
  assert.strictEqual(overflowDisk.includes(fakeToken), false);

  const outsideDir = makeTmpDir(t, 'ph-abs-out-');
  const outsideAbs = path.join(outsideDir, 'escape.json');
  assert.throws(
    () => writeOverflowArtifact(outsideAbs, { ok: true }, tmp),
    /escaping root/i
  );
  const allowedAbs = writeOverflowArtifact(outsideAbs, { ok: true }, tmp, { allowOutsideRoot: true });
  assert.strictEqual(allowedAbs.path, outsideAbs);

  // 3. Chrome/CDP policy guard catches variants, conflicting --password-store, and symlink aliases
  for (const bin of ['headless_shell', 'microsoft-edge-stable', 'brave-browser-stable', 'google-chrome-canary']) {
    assert.throws(() => assertSafeChromeLaunch(bin, ['--headless']), /required keychain policy flags/i);
  }
  assert.throws(
    () =>
      assertSafeChromeLaunch('chrome', [
        '--use-mock-keychain',
        '--password-store=basic',
        '--password-store=gnome',
      ]),
    /non-basic --password-store/i
  );
  if (process.platform !== 'win32') {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const realChrome = path.join(binDir, 'google-chrome');
    const aliasBin = path.join(binDir, 'my-browser-alias');
    fs.writeFileSync(realChrome, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(realChrome, aliasBin);
    assert.throws(
      () => runSafeCli(aliasBin, ['--headless']),
      /required keychain policy flags/i
    );
  }

  // 4. Linear-time glob matcher prevents ReDoS and distinguishes dir/* vs dir/**
  const start = Date.now();
  const globRes = detectLayerViolations(
    [
      { from: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaac', to: 'ui/sub/deep.js', weight: 1 },
      { from: 'ui/shallow.js', to: 'db/store.js', weight: 1 },
    ],
    {
      layers: [
        { name: 'evil', paths: ['a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b'] },
        { name: 'uiDirect', paths: ['ui/*'] },
        { name: 'uiDeep', paths: ['ui/**'] },
        { name: 'db', paths: ['db/**'] },
      ],
      forbidden: ['uiDirect->db', 'uiDeep->db'],
    }
  );
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 200, `glob matching took ${elapsedMs}ms (ReDoS risk)`);
  assert.ok(
    globRes.violations.some((v) => v.from === 'ui/shallow.js' && v.fromLayer === 'uiDirect'),
    'ui/* should match direct child ui/shallow.js'
  );
  assert.strictEqual(
    globRes.violations.some((v) => v.from === 'ui/sub/deep.js' && v.fromLayer === 'uiDirect'),
    false,
    'ui/* must NOT match nested ui/sub/deep.js'
  );

  // 5. Case-insensitive & directory-prefix DAG collisions and directory-owned cross-slice coupling
  const dagReport = analyzeSliceBoundaries(
    [
      { sliceId: 'P1', filesInScope: ['src/Feature/'], filesOutOfScope: ['src/feature/Sub.js'], dependsOn: [] },
      { sliceId: 'P2', filesInScope: ['SRC/feature/api.js'], filesOutOfScope: ['src/other.js'], dependsOn: [] },
    ],
    [{ from: 'src/Feature/index.js', to: 'SRC/feature/api.js', weight: 1 }]
  );
  assert.strictEqual(dagReport.dagValid, false);
  assert.ok(dagReport.fileCollisions.length >= 1, 'case-insensitive directory-prefix collision must be detected');
  assert.ok(dagReport.scopeOverlaps.length >= 1, 'case-insensitive directory-prefix scope overlap must be detected');
  assert.ok(
    dagReport.crossSliceCouplings.some((c) => c.kind === 'parallel-import-coupling'),
    'directory-owned slices must emit cross-slice coupling'
  );
});

test('runOptionalCliAnalyzers: unit parsers, missing binaries, timeouts, malformed JSON, valid outputs & enclave mode', (t) => {
  const tmpRoot = makeTmpDir(t, 'ph-cli-analyzers-');

  // 1. Direct parser unit checks (valid, empty, malformed JSON, wrong root type, path traversal filtering)
  const dcValid = parseDepcruiseOutput(
    JSON.stringify({
      modules: [
        {
          source: 'src/a.js',
          dependencies: [{ resolved: 'src/b.js' }, { resolved: '../../etc/passwd' }],
        },
        { source: '../outside.js', dependencies: [{ resolved: 'src/a.js' }] },
      ],
    }),
    tmpRoot
  );
  assert.strictEqual(dcValid.ok, true);
  assert.deepStrictEqual([...dcValid.fileNodes].sort(), ['src/a.js', 'src/b.js']);
  assert.strictEqual(dcValid.edgeWeights.get('src/a.js\0src/b.js'), 1);
  assert.strictEqual(dcValid.edgeWeights.size, 1);

  for (const badDc of ['', '   ', '{broken', '[]', 'null', JSON.stringify({ other: 1 })]) {
    const r = parseDepcruiseOutput(badDc, tmpRoot);
    assert.strictEqual(r.ok, false, `Expected parseDepcruiseOutput ok=false for ${JSON.stringify(badDc)}`);
    assert.strictEqual(r.fileNodes.size, 0);
    assert.strictEqual(r.edgeWeights.size, 0);
  }

  const mdValid = parseMadgeOutput(
    JSON.stringify({
      'src/x.js': ['src/y.js', '../../outside.js'],
      '../escape.js': ['src/x.js'],
    }),
    tmpRoot
  );
  assert.strictEqual(mdValid.ok, true);
  assert.deepStrictEqual([...mdValid.fileNodes].sort(), ['src/x.js', 'src/y.js']);
  assert.strictEqual(mdValid.edgeWeights.get('src/x.js\0src/y.js'), 1);
  assert.strictEqual(mdValid.edgeWeights.size, 1);

  for (const badMd of ['', '   ', '{broken', '[]', 'null', '"str"']) {
    const r = parseMadgeOutput(badMd, tmpRoot);
    assert.strictEqual(r.ok, false, `Expected parseMadgeOutput ok=false for ${JSON.stringify(badMd)}`);
    assert.strictEqual(r.fileNodes.size, 0);
    assert.strictEqual(r.edgeWeights.size, 0);
  }

  // 2. Empty directory (no JS or Cargo markers) runs zero probes
  const emptyRepo = makeTmpDir(t, 'ph-cli-empty-');
  const emptyProbe = runOptionalCliAnalyzers(emptyRepo, { env: { PATH: '' } });
  assert.deepStrictEqual(emptyProbe.used, []);
  assert.deepStrictEqual(emptyProbe.skipped, []);

  // 3. Missing binaries on PATH across JS-only, Cargo-only, and JS+Cargo repos
  const jsRepo = makeTmpDir(t, 'ph-cli-js-');
  writeFiles(jsRepo, { 'package.json': '{"name":"js-probe"}\n' });
  const jsMissing = runOptionalCliAnalyzers(jsRepo, { env: { PATH: '' } });
  assert.deepStrictEqual(jsMissing.used, []);
  assert.deepStrictEqual(jsMissing.skipped, [
    { tool: 'depcruise', reason: 'not-installed' },
    { tool: 'madge', reason: 'not-installed' },
    { tool: 'ast-grep', reason: 'not-installed' },
  ]);

  const cargoRepo = makeTmpDir(t, 'ph-cli-cargo-');
  writeFiles(cargoRepo, { 'Cargo.toml': '[package]\nname="probe"\nversion="0.1.0"\n' });
  const cargoMissing = runOptionalCliAnalyzers(cargoRepo, { env: { PATH: '' }, includeCargoBloat: true });
  assert.deepStrictEqual(cargoMissing.used, []);
  assert.deepStrictEqual(cargoMissing.skipped, [
    { tool: 'cargo-modules', reason: 'not-installed' },
    { tool: 'cargo-bloat', reason: 'not-installed' },
  ]);

  if (process.platform === 'win32') return;

  const makeFakeBin = (binDir, name, scriptBody) => {
    const binPath = path.join(binDir, name);
    fs.writeFileSync(binPath, [`#!${process.execPath}`, '"use strict";', scriptBody].join('\n'), { mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
    return binPath;
  };

  // 4. Partial install: only madge present -> depcruise & ast-grep skipped(not-installed), madge used
  {
    const binDir = makeTmpDir(t, 'ph-bin-partial-');
    makeFakeBin(
      binDir,
      'madge',
      'process.stdout.write(JSON.stringify({"src/a.js":["src/b.js"]}));\n'
    );
    const res = runOptionalCliAnalyzers(jsRepo, { env: { PATH: binDir } });
    assert.deepStrictEqual(res.used, ['madge']);
    assert.deepStrictEqual(res.skipped, [
      { tool: 'depcruise', reason: 'not-installed' },
      { tool: 'ast-grep', reason: 'not-installed' },
    ]);
    assert.strictEqual(res.edgeWeights.get('src/a.js\0src/b.js'), 1);
  }

  // 5. Timeout handling: slow depcruise triggers reason: 'timeout' quickly without blocking
  {
    const binDir = makeTmpDir(t, 'ph-bin-timeout-');
    makeFakeBin(
      binDir,
      'depcruise',
      'setTimeout(() => { process.stdout.write("{}"); process.exit(0); }, 5000);\n'
    );
    const t0 = Date.now();
    const res = runOptionalCliAnalyzers(jsRepo, { env: { PATH: binDir }, timeoutMs: 150 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2500, `Expected quick timeout (<2500ms), took ${elapsed}ms`);
    assert.deepStrictEqual(res.used, []);
    assert.deepStrictEqual(res.skipped, [
      { tool: 'depcruise', reason: 'timeout' },
      { tool: 'madge', reason: 'not-installed' },
      { tool: 'ast-grep', reason: 'not-installed' },
    ]);
  }

  // 6. Non-zero exit and malformed JSON must skip cleanly without polluting used or graph edges
  {
    const binDir = makeTmpDir(t, 'ph-bin-bad-');
    makeFakeBin(binDir, 'depcruise', 'process.stdout.write("{bad json");\n');
    makeFakeBin(binDir, 'madge', 'process.stdout.write("[]");\n');
    makeFakeBin(binDir, 'sg', 'process.stderr.write("boom"); process.exit(2);\n');
    const res = runOptionalCliAnalyzers(jsRepo, { env: { PATH: binDir } });
    assert.deepStrictEqual(res.used, []);
    assert.deepStrictEqual(res.skipped, [
      { tool: 'depcruise', reason: 'malformed-json' },
      { tool: 'madge', reason: 'malformed-json' },
      { tool: 'ast-grep', reason: 'exit-2' },
    ]);
    assert.strictEqual(res.fileNodes.size, 0);
    assert.strictEqual(res.edgeWeights.size, 0);
  }

  // 7. Full valid outputs across all 5 tools + scrubbed env + enclave --offline + auditArchitecture integration
  {
    const fullRepo = makeTmpDir(t, 'ph-cli-full-repo-');
    const binDir = makeTmpDir(t, 'ph-bin-valid-');
    const invLog = path.join(fullRepo, 'invocations.jsonl');
    writeFiles(fullRepo, {
      'package.json': '{"name":"full-repo"}\n',
      'Cargo.toml': '[package]\nname="full-repo"\nversion="0.1.0"\n',
      'src/a.js': 'module.exports = 1;\n',
      'src/b.js': 'module.exports = 2;\n',
    });

    const commonLogger = [
      'const fs = require("fs");',
      `const logPath = ${JSON.stringify(invLog)};`,
      'function record(tool) {',
      '  fs.appendFileSync(logPath, JSON.stringify({',
      '    tool,',
      '    argv: process.argv.slice(2),',
      '    nodeOpts: process.env.NODE_OPTIONS || null,',
      '    ldPreload: process.env.LD_PRELOAD || null,',
      '    httpProxy: process.env.HTTP_PROXY || null,',
      '  }) + "\\n");',
      '}',
    ].join('\n');

    makeFakeBin(
      binDir,
      'depcruise',
      `${commonLogger}
record("depcruise");
process.stdout.write(JSON.stringify({
  modules: [
    { source: "src/a.js", dependencies: [{ resolved: "src/b.js" }, { resolved: "../../etc/passwd" }] }
  ]
}));`
    );
    makeFakeBin(
      binDir,
      'madge',
      `${commonLogger}
record("madge");
process.stdout.write(JSON.stringify({ "src/b.js": ["src/a.js"] }));`
    );
    makeFakeBin(binDir, 'sg', `${commonLogger}\nrecord("ast-grep");\nprocess.stdout.write("ast-grep 0.30.0\\n");`);
    makeFakeBin(binDir, 'cargo-modules', `${commonLogger}\nrecord("cargo-modules");\nprocess.stdout.write("crate\\n");`);
    makeFakeBin(binDir, 'cargo-bloat', `${commonLogger}\nrecord("cargo-bloat");\nprocess.stdout.write("{}");`);

    const poisonedEnv = {
      PATH: binDir,
      NODE_OPTIONS: '--require=/evil.js',
      LD_PRELOAD: '/evil/preload.so',
      HTTP_PROXY: 'http://127.0.0.1:9999',
    };

    const probe = runOptionalCliAnalyzers(fullRepo, {
      env: poisonedEnv,
      enclave: true,
      includeCargoBloat: true,
    });
    assert.deepStrictEqual(probe.used, ['depcruise', 'madge', 'ast-grep', 'cargo-modules', 'cargo-bloat']);
    assert.deepStrictEqual(probe.skipped, []);
    assert.deepStrictEqual([...probe.fileNodes].sort(), ['src/a.js', 'src/b.js']);
    assert.strictEqual(probe.edgeWeights.get('src/a.js\0src/b.js'), 1);
    assert.strictEqual(probe.edgeWeights.get('src/b.js\0src/a.js'), 1);

    const invocations = fs
      .readFileSync(invLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.strictEqual(invocations.length, 5);
    for (const inv of invocations) {
      assert.strictEqual(inv.nodeOpts, null);
      assert.strictEqual(inv.ldPreload, null);
      assert.strictEqual(inv.httpProxy, null);
    }
    const cargoModInv = invocations.find((i) => i.tool === 'cargo-modules');
    const cargoBloatInv = invocations.find((i) => i.tool === 'cargo-bloat');
    assert.ok(cargoModInv.argv.includes('--offline'));
    assert.ok(cargoBloatInv.argv.includes('--offline'));

    // End-to-end auditArchitecture surfaces CLI-discovered SCC cycle without static fallback
    const audit = auditArchitecture({
      rootDir: fullRepo,
      env: poisonedEnv,
      enclave: true,
      useCliAnalyzers: true,
    });
    assert.ok(audit.rawReport.sources.includes('depcruise'));
    assert.ok(audit.rawReport.sources.includes('madge'));
    assert.strictEqual(audit.rawReport.summary.cycles, 1);
    assert.deepStrictEqual(audit.rawReport.cycles[0].nodes, ['src/a.js', 'src/b.js']);
  }
});
