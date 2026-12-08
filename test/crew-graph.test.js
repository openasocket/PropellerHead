'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GRAPH_QUERY_CLI = path.join(ROOT, 'engine', 'graph-query.js');
const ARCH_AUDIT_CLI = path.join(ROOT, 'engine', 'arch-audit.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  DEFAULT_GRAPH_REL,
  resolveCrewGraphBin,
  auditArchitecture,
} = require('../engine/arch-audit');
const { queryGraph } = require('../engine/graph-query');
const { verifySlices } = require('../engine/slice-verify');
const {
  PERSONA_GRAPH_OWNER,
  FLASHMOB_OWNER,
  readGlobalGraphOwner,
  readRepoGraphOwner,
  resolveEffectiveGraphOwnership,
  resolveExistingGraphStore,
} = require('../lib/graph-owner');

function makeTmpDir(t, prefix = 'ph-crew-graph-') {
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

function makeFixtureRepo(t, prefix = 'ph-cg-repo-') {
  const repoDir = makeTmpDir(t, prefix);
  writeFiles(repoDir, {
    'src/core.js': [
      'export function computeBudget(limit, used) {',
      '  return Math.max(0, limit - used);',
      '}',
      '',
    ].join('\n'),
    'src/mid.js': [
      "import { computeBudget } from './core.js';",
      'export function checkSlice(limit) {',
      '  return computeBudget(limit, 1);',
      '}',
      '',
    ].join('\n'),
    'src/entry.js': [
      "import { checkSlice } from './mid.js';",
      'export function main() {',
      '  return checkSlice(20);',
      '}',
      '',
    ].join('\n'),
    'src/cycA.js': [
      "const cycB = require('./cycB');",
      'module.exports = { cycB };',
      '',
    ].join('\n'),
    'src/cycB.js': [
      "const cycA = require('./cycA');",
      'module.exports = { cycA };',
      '',
    ].join('\n'),
  });
  return repoDir;
}

function runNodeCli(scriptPath, args, opts = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd || ROOT,
    env: opts.env || process.env,
    shell: false,
    encoding: 'utf8',
  });
}

function makeIsolatedEnv(t, pathValue = '') {
  const fakeHome = makeTmpDir(t, 'ph-cg-home-');
  const fakeXdg = makeTmpDir(t, 'ph-cg-xdg-');
  const fakeCrew = makeTmpDir(t, 'ph-cg-crew-');
  return {
    PATH: pathValue,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: fakeXdg,
    CREW_CONFIG_DIR: fakeCrew,
  };
}

function makeStubBinary(binDir, name, scriptBody) {
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, [`#!${process.execPath}`, '"use strict";', scriptBody].join('\n'), {
    mode: 0o755,
  });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function collectFilesRecursive(dir) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('live crew-graph binary: solo build/query + CrewFlashMob ownership deferral within <= 8192 bytes', (t) => {
  const liveCrewGraphBin = resolveCrewGraphBin(process.env);
  if (!liveCrewGraphBin) {
    t.skip('crew-graph binary not installed on host; skipping live-binary integration test');
    return;
  }

  const repoDir = makeFixtureRepo(t, 'ph-cg-live-');
  const liveEnv = makeIsolatedEnv(t, path.dirname(liveCrewGraphBin));

  const runLiveQuery = (args) => {
    const res = runNodeCli(GRAPH_QUERY_CLI, [...args, '--root', repoDir, '--json'], {
      cwd: repoDir,
      env: liveEnv,
    });
    assert.strictEqual(res.status, 0, `graph-query ${args.join(' ')} failed: ${res.stderr}`);
    const byteLen = Buffer.byteLength(res.stdout, 'utf8');
    assert.ok(
      byteLen <= MAX_OUTPUT_BYTES,
      `graph-query ${args[0]} stdout (${byteLen}B) exceeded ${MAX_OUTPUT_BYTES}B`
    );
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.ok, true, `expected ok=true for ${args.join(' ')}`);
    return parsed;
  };

  // 1. Solo mode build -> writes .crew/graph.json with schema crew.code-graph.v1 and owner=propellerhead
  const buildRes = runLiveQuery(['build']);
  assert.strictEqual(buildRes.command, 'build');
  assert.strictEqual(buildRes.graphPath, '.crew/graph.json');
  assert.strictEqual(buildRes.owner, PERSONA_GRAPH_OWNER);
  const persistedGraph = path.join(repoDir, DEFAULT_GRAPH_REL);
  const graphStat = fs.lstatSync(persistedGraph);
  assert.ok(graphStat.isFile() && !graphStat.isSymbolicLink());
  const persistedJson = JSON.parse(fs.readFileSync(persistedGraph, 'utf8'));
  assert.strictEqual(persistedJson.schema, 'crew.code-graph.v1');
  assert.strictEqual(persistedJson.owner, PERSONA_GRAPH_OWNER);

  // 2. deps
  const depsRes = runLiveQuery(['deps', 'src/mid.js']);
  assert.strictEqual(depsRes.command, 'deps');
  assert.strictEqual(depsRes.target, 'src/mid.js');
  assert.strictEqual(depsRes.found, true);
  assert.ok(
    Array.isArray(depsRes.dependencies) && depsRes.dependencies.some((d) => d.file === 'src/core.js'),
    'expected src/core.js in deps of src/mid.js'
  );

  // 3. rdeps
  const rdepsRes = runLiveQuery(['rdeps', 'src/core.js']);
  assert.strictEqual(rdepsRes.command, 'rdeps');
  assert.strictEqual(rdepsRes.target, 'src/core.js');
  assert.strictEqual(rdepsRes.found, true);
  assert.ok(
    Array.isArray(rdepsRes.dependents) && rdepsRes.dependents.some((d) => d.file === 'src/mid.js'),
    'expected src/mid.js in rdeps of src/core.js'
  );

  // 4. blast-radius
  const brRes = runLiveQuery(['blast-radius', 'src/core.js', '--depth', '2']);
  assert.strictEqual(brRes.command, 'blast-radius');
  assert.strictEqual(brRes.target, 'src/core.js');
  assert.strictEqual(brRes.maxDepth, 2);
  const upstreamByFile = new Map((brRes.upstream || []).map((u) => [u.file, u.hop]));
  assert.strictEqual(upstreamByFile.get('src/mid.js'), 1);
  assert.strictEqual(upstreamByFile.get('src/entry.js'), 2);

  // 5. cycles
  const cyclesRes = runLiveQuery(['cycles']);
  assert.strictEqual(cyclesRes.command, 'cycles');
  assert.ok(cyclesRes.cycleCount >= 1);
  assert.ok(
    Array.isArray(cyclesRes.cycles) &&
      cyclesRes.cycles.some(
        (c) =>
          c.kind === 'scc' &&
          Array.isArray(c.nodes) &&
          c.nodes.includes('src/cycA.js') &&
          c.nodes.includes('src/cycB.js')
      ),
    'expected SCC cycle between src/cycA.js and src/cycB.js'
  );

  // 6. symbol
  const symRes = runLiveQuery(['symbol', 'computeBudget']);
  assert.strictEqual(symRes.command, 'symbol');
  assert.strictEqual(symRes.symbol, 'computeBudget');
  assert.ok(
    Array.isArray(symRes.definitions) && symRes.definitions.some((d) => d.file === 'src/core.js'),
    'expected computeBudget definition in src/core.js'
  );
  assert.ok(
    Array.isArray(symRes.referencedIn) && symRes.referencedIn.includes('src/mid.js'),
    'expected computeBudget reference in src/mid.js'
  );

  // 7. stats + --out
  const statsRes = runLiveQuery(['stats', '--top', '10', '--out', '.local/full-stats.json']);
  assert.strictEqual(statsRes.command, 'stats');
  assert.ok(statsRes.nodeCount >= 5);
  assert.ok(statsRes.edgeCount >= 4);
  assert.ok(Array.isArray(statsRes.hotspots) && statsRes.hotspots.length > 0);
  const outFile = path.join(repoDir, '.local', 'full-stats.json');
  assert.ok(fs.lstatSync(outFile).isFile());
  const fullStats = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.strictEqual(fullStats.command, 'stats');

  // 8. End-to-end arch-audit auto-build in solo mode via real crew-graph binary
  const freshRepo = makeFixtureRepo(t, 'ph-cg-live-audit-');
  const audit = auditArchitecture({
    rootDir: freshRepo,
    env: liveEnv,
    enclave: true,
  });
  assert.ok(audit.bytes <= MAX_OUTPUT_BYTES);
  assert.ok(audit.rawReport.sources.includes('crew-graph'));
  assert.strictEqual(audit.rawReport.graphOwnership.owner, PERSONA_GRAPH_OWNER);
  assert.strictEqual(audit.rawReport.graphOwnership.ownedByFlashmob, false);
  assert.ok(fs.lstatSync(path.join(freshRepo, DEFAULT_GRAPH_REL)).isFile());
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.nodes.includes('src/cycA.js') && c.nodes.includes('src/cycB.js')
    ),
    'expected arch-audit to surface cycle built by live crew-graph binary'
  );

  // 9. CrewFlashMob ownership takeover: $CREW_CONFIG_DIR/graph-owner.json defers writes and keeps queries read-only
  const flashmobEnv = makeIsolatedEnv(t, path.dirname(liveCrewGraphBin));
  fs.writeFileSync(
    path.join(flashmobEnv.CREW_CONFIG_DIR, 'graph-owner.json'),
    JSON.stringify({ schemaVersion: 1, owner: FLASHMOB_OWNER }) + '\n',
    'utf8'
  );
  const beforeRaw = fs.readFileSync(persistedGraph, 'utf8');
  const deferredBuild = queryGraph({
    command: 'build',
    rootDir: repoDir,
    env: flashmobEnv,
  });
  assert.strictEqual(deferredBuild.deferred, true);
  assert.strictEqual(deferredBuild.rawReport.ok, true);
  assert.strictEqual(deferredBuild.rawReport.deferred, true);
  assert.strictEqual(deferredBuild.rawReport.owner, FLASHMOB_OWNER);
  assert.strictEqual(deferredBuild.rawReport.reason, 'owned-by-crew-flashmob');
  assert.strictEqual(deferredBuild.rawReport.guidance.refreshCommand, 'crew-flashmob graph refresh');
  assert.strictEqual(fs.readFileSync(persistedGraph, 'utf8'), beforeRaw, 'deferred build must not overwrite .crew/graph.json');

  // Read-only query still works when crew-flashmob owns the graph
  const flashmobStats = queryGraph({
    command: 'stats',
    rootDir: repoDir,
    env: flashmobEnv,
  });
  assert.strictEqual(flashmobStats.rawReport.ok, true);
  assert.strictEqual(flashmobStats.deferred, false);
  assert.strictEqual(fs.readFileSync(persistedGraph, 'utf8'), beforeRaw, 'read-only query must not mutate .crew/graph.json');

  // Direct arch-audit on a repo without .crew/graph.json must NOT create .crew/graph.json when owned by crew-flashmob
  const unbuiltRepo = makeFixtureRepo(t, 'ph-cg-flashmob-unbuilt-');
  const deferredAudit = auditArchitecture({
    rootDir: unbuiltRepo,
    env: flashmobEnv,
    buildGraph: true,
  });
  assert.strictEqual(fs.existsSync(path.join(unbuiltRepo, DEFAULT_GRAPH_REL)), false);
  assert.strictEqual(deferredAudit.rawReport.graphOwnership.ownedByFlashmob, true);
  assert.strictEqual(deferredAudit.rawReport.graphOwnership.owner, FLASHMOB_OWNER);
  assert.ok(
    deferredAudit.rawReport.cliAnalyzers.skipped.some(
      (s) => s.tool === 'crew-graph' && s.reason === 'owned-by-crew-flashmob'
    )
  );
  assert.ok(deferredAudit.rawReport.sources.includes('static-node'));
});

test('stub crew-graph: --owner propellerhead --respect-owner flags, CrewFlashMob deferral, legacy fallback, and $CREW_CONFIG_DIR/bin resolution', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX executable stub test skipped on win32');
    return;
  }

  const repoDir = makeFixtureRepo(t, 'ph-cg-stub-');
  const binDir = makeTmpDir(t, 'ph-cg-stub-bin-');
  const invLog = path.join(repoDir, 'stub-invocations.jsonl');

  makeStubBinary(
    binDir,
    'crew-graph',
    `
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const cmd = args[0] || '';
const rootIdx = args.indexOf('--root');
const rootDir = rootIdx !== -1 && args[rootIdx + 1] ? args[rootIdx + 1] : process.cwd();
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({
  cmd,
  args,
  nodeOpts: process.env.NODE_OPTIONS || null,
  ldPreload: process.env.LD_PRELOAD || null,
  httpProxy: process.env.HTTP_PROXY || null,
}) + '\\n');

if (cmd === 'build') {
  const graphDir = path.join(rootDir, '.crew');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, 'graph.json'), JSON.stringify({
    schema: 'crew.code-graph.v1',
    owner: 'propellerhead',
    nodes: [
      { id: 'src/entry.js', file: 'src/entry.js' },
      { id: 'src/mid.js', file: 'src/mid.js' },
      { id: 'src/core.js', file: 'src/core.js' },
    ],
    edges: [
      { from: 'src/entry.js', to: 'src/mid.js', relation: 'imports', weight: 1 },
      { from: 'src/mid.js', to: 'src/core.js', relation: 'imports', weight: 1 },
    ],
  }), 'utf8');
  process.stdout.write(JSON.stringify({ ok: true, command: 'build', owner: 'propellerhead', graphPath: '.crew/graph.json', nodeCount: 3, edgeCount: 2 }));
  process.exit(0);
}

if (cmd === 'stats') {
  const hotspots = [];
  for (let i = 0; i < 240; i += 1) {
    hotspots.push({
      file: 'src/pkg-' + String(i).padStart(3, '0') + '/very-verbose-component-module.js',
      language: 'javascript',
      fanIn: i % 7,
      fanOut: (i + 1) % 5,
      degree: (i % 7) + ((i + 1) % 5),
      instability: 0.5,
    });
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    command: 'stats',
    owner: 'propellerhead',
    nodeCount: 240,
    edgeCount: 239,
    hotspots,
  }));
  process.exit(0);
}

process.stdout.write(JSON.stringify({ ok: true, command: cmd, args }));
`
  );

  const poisonedEnv = {
    ...makeIsolatedEnv(t, binDir),
    NODE_OPTIONS: '--require=/evil.js',
    LD_PRELOAD: '/evil/preload.so',
    HTTP_PROXY: 'http://127.0.0.1:9999',
  };

  // 1. arch-audit auto-invokes stub crew-graph build with --owner propellerhead --respect-owner
  const audit1 = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    enclave: true,
  });
  assert.ok(audit1.rawReport.sources.includes('crew-graph'));
  assert.strictEqual(audit1.rawReport.sources.includes('static-node'), false);
  assert.strictEqual(audit1.rawReport.summary.nodes, 3);
  assert.strictEqual(audit1.rawReport.graphOwnership.owner, PERSONA_GRAPH_OWNER);

  // 2. With .crew/graph.json already present and --no-build-graph, stub is NOT called again
  const auditNoBuild = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    noBuildGraph: true,
    disableCliAnalyzers: false,
  });
  assert.ok(auditNoBuild.rawReport.sources.includes('crew-graph'));

  // 3. With --build-graph, stub IS re-invoked even though graph.json exists
  const auditForceBuild = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    buildGraph: true,
  });
  assert.ok(auditForceBuild.rawReport.sources.includes('crew-graph'));

  // 4. graph-query compacts oversized stub stats output to <= 8192 bytes and passes --owner/--respect-owner
  const qRes = queryGraph({
    command: 'stats',
    rootDir: repoDir,
    outPath: '.local/stub-stats.json',
    env: poisonedEnv,
    enclave: true,
  });
  assert.strictEqual(qRes.available, true);
  assert.strictEqual(qRes.fallback, false);
  assert.ok(qRes.bytes <= MAX_OUTPUT_BYTES, `compact payload ${qRes.bytes} exceeded ${MAX_OUTPUT_BYTES}`);
  assert.strictEqual(qRes.truncated, true);
  assert.ok(qRes.compact.omitted > 0);
  assert.strictEqual(qRes.fullReportPath, '.local/stub-stats.json');
  const fullOnDisk = JSON.parse(fs.readFileSync(path.join(repoDir, '.local', 'stub-stats.json'), 'utf8'));
  assert.strictEqual(fullOnDisk.hotspots.length, 240);

  const invocations = fs
    .readFileSync(invLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.strictEqual(invocations.length, 3, 'expected 2 build calls (initial + --build-graph) and 1 stats call');
  for (const inv of invocations) {
    assert.strictEqual(inv.nodeOpts, null);
    assert.strictEqual(inv.ldPreload, null);
    const ownerFlagIdx = inv.args.indexOf('--owner');
    assert.notStrictEqual(ownerFlagIdx, -1, 'crew-graph call must include --owner');
    assert.strictEqual(inv.args[ownerFlagIdx + 1], PERSONA_GRAPH_OWNER);
    assert.ok(inv.args.includes('--respect-owner'), 'crew-graph call must include --respect-owner');
  }
  assert.strictEqual(invocations[0].httpProxy, null, 'enclave arch-audit build must strip HTTP_PROXY');
  assert.strictEqual(invocations[2].httpProxy, null, 'enclave graph-query must strip HTTP_PROXY');

  // 5. CrewFlashMob ownership deferral suppresses stub build calls in graph-query, arch-audit, and slice-verify
  const flashmobEnv = {
    ...poisonedEnv,
    CREW_CONFIG_DIR: makeTmpDir(t, 'ph-cg-fm-cfg-'),
  };
  fs.writeFileSync(
    path.join(flashmobEnv.CREW_CONFIG_DIR, 'graph-owner.json'),
    JSON.stringify({ schemaVersion: 1, owner: FLASHMOB_OWNER }) + '\n',
    'utf8'
  );
  const deferredBuild = queryGraph({ command: 'build', rootDir: repoDir, env: flashmobEnv });
  assert.strictEqual(deferredBuild.deferred, true);
  assert.strictEqual(deferredBuild.rawReport.owner, FLASHMOB_OWNER);
  auditArchitecture({ rootDir: repoDir, env: flashmobEnv, buildGraph: true });
  writeFiles(repoDir, {
    '.propellerhead.json': JSON.stringify({
      dagSlices: [
        {
          sliceId: 'S1',
          owner: 'propellerhead',
          module: 'src',
          goal: 'Check core',
          filesInScope: ['src/core.js'],
          filesOutOfScope: ['src/mid.js'],
          doneWhenCommand: 'node -e "process.exit(0)"',
          budget: '$0.50 / 10m',
          reviewer: 'neckbeard',
          dependsOn: [],
          contract: 'core',
        },
      ],
    }),
  });
  verifySlices({ rootDir: repoDir, env: flashmobEnv, buildGraph: true, gitCoupling: false });
  const postDeferInvocations = fs
    .readFileSync(invLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.strictEqual(postDeferInvocations.length, 3, 'stub build must NOT be invoked when crew-flashmob owns the graph');

  // 6. Repo-level .crew/graph.json owner === "crew-flashmob" also triggers deferral even without global graph-owner.json
  const repoOwnedDir = makeFixtureRepo(t, 'ph-cg-repo-owner-');
  writeFiles(repoOwnedDir, {
    '.crew/graph.json': JSON.stringify({
      schema: 'crew.code-graph.v1',
      owner: FLASHMOB_OWNER,
      nodes: [{ id: 'src/core.js' }, { id: 'src/mid.js' }],
      edges: [{ from: 'src/mid.js', to: 'src/core.js', relation: 'imports' }],
    }),
  });
  const soloEnv = makeIsolatedEnv(t, binDir);
  const effRepoOwner = resolveEffectiveGraphOwnership(repoOwnedDir, { env: soloEnv });
  assert.strictEqual(effRepoOwner.ownedByFlashmob, true);
  assert.strictEqual(effRepoOwner.owner, FLASHMOB_OWNER);
  assert.strictEqual(effRepoOwner.source, 'repo-graph');
  const repoDeferred = queryGraph({ command: 'build', rootDir: repoOwnedDir, env: soloEnv });
  assert.strictEqual(repoDeferred.deferred, true);
  assert.strictEqual(repoDeferred.rawReport.owner, FLASHMOB_OWNER);

  // 7. Read-only legacy fallback order: .crew/graph.json -> .propellerhead-graph/graph.json -> rustygraphify-out/graph.json
  const legacyPropRepo = makeFixtureRepo(t, 'ph-cg-leg-prop-');
  writeFiles(legacyPropRepo, {
    '.propellerhead-graph/graph.json': JSON.stringify({
      schema: 'propellerhead.code-graph.v1',
      nodes: [{ id: 'src/a.js' }, { id: 'src/b.js' }],
      edges: [{ from: 'src/a.js', to: 'src/b.js', relation: 'imports' }],
    }),
    'rustygraphify-out/graph.json': JSON.stringify({
      nodes: [{ id: 'src/legacy.js' }],
      edges: [],
    }),
  });
  const storeProp = resolveExistingGraphStore(legacyPropRepo);
  assert.strictEqual(storeProp.found, true);
  assert.strictEqual(storeProp.rel, '.propellerhead-graph/graph.json');
  assert.strictEqual(storeProp.source, 'propeller-graph');

  const legacyRustyRepo = makeFixtureRepo(t, 'ph-cg-leg-rusty-');
  const legacyGraphPath = ['rusty', 'graphify-out/graph.json'].join('');
  writeFiles(legacyRustyRepo, {
    [legacyGraphPath]: JSON.stringify({
      nodes: [{ id: 'src/x.js' }, { id: 'src/y.js' }],
      edges: [{ from: 'src/x.js', to: 'src/y.js', relation: 'imports' }],
    }),
  });
  const storeRusty = resolveExistingGraphStore(legacyRustyRepo);
  assert.strictEqual(storeRusty.found, true);
  assert.strictEqual(storeRusty.rel, legacyGraphPath);
  assert.strictEqual(storeRusty.source, 'legacy-graph');
  const auditRusty = auditArchitecture({
    rootDir: legacyRustyRepo,
    env: makeIsolatedEnv(t, ''),
    disableCliAnalyzers: true,
  });
  assert.ok(auditRusty.rawReport.sources.includes('legacy-graph'));

  // 8. $CREW_CONFIG_DIR/bin/crew-graph and $XDG_CONFIG_HOME/crew/bin/crew-graph resolution (regular executable allowed, symlink ignored)
  const crewBase = makeTmpDir(t, 'ph-cg-crew-bin-');
  const crewBinDir = path.join(crewBase, 'bin');
  fs.mkdirSync(crewBinDir, { recursive: true });
  const crewBinPath = makeStubBinary(crewBinDir, 'crew-graph', 'process.stdout.write("{}");\n');
  assert.strictEqual(
    resolveCrewGraphBin({ PATH: '', CREW_CONFIG_DIR: crewBase, HOME: crewBase }),
    path.resolve(crewBinPath)
  );

  const xdgBase = makeTmpDir(t, 'ph-cg-xdg-bin-');
  const xdgBinDir = path.join(xdgBase, 'crew', 'bin');
  fs.mkdirSync(xdgBinDir, { recursive: true });
  const xdgBinPath = makeStubBinary(xdgBinDir, 'crew-graph', 'process.stdout.write("{}");\n');
  assert.strictEqual(
    resolveCrewGraphBin({ PATH: '', XDG_CONFIG_HOME: xdgBase, HOME: xdgBase }),
    path.resolve(xdgBinPath)
  );

  // Replace with symlink -> resolveCrewGraphBin must ignore symlinked binary
  const outsideTarget = makeStubBinary(makeTmpDir(t, 'ph-cg-sym-bin-'), 'real-cg', 'process.stdout.write("{}");\n');
  fs.unlinkSync(xdgBinPath);
  fs.symlinkSync(outsideTarget, xdgBinPath);
  assert.strictEqual(
    resolveCrewGraphBin({ PATH: '', XDG_CONFIG_HOME: xdgBase, HOME: xdgBase }),
    null
  );
});

test('missing crew-graph binary: structured fallback guidance in graph-query and static-node fallback in arch-audit', (t) => {
  const repoDir = makeFixtureRepo(t, 'ph-cg-missing-');
  const emptyEnv = makeIsolatedEnv(t, '');

  // 1. graph-query returns structured fallback guidance without crashing
  const qRes = queryGraph({
    command: 'stats',
    rootDir: repoDir,
    env: emptyEnv,
    enclave: true,
  });
  assert.strictEqual(qRes.available, false);
  assert.strictEqual(qRes.fallback, true);
  assert.strictEqual(qRes.binary, null);
  assert.ok(qRes.bytes <= MAX_OUTPUT_BYTES);
  assert.strictEqual(qRes.compact.ok, false);
  assert.strictEqual(qRes.compact.fallback, true);
  assert.strictEqual(qRes.compact.enclave, true);
  assert.strictEqual(qRes.compact.guidance.fallbackSource, 'static-node');
  assert.strictEqual(qRes.compact.guidance.installCommand, 'npm run install:tools');
  assert.strictEqual(qRes.compact.guidance.repo, 'openasocket/crew-graph');
  assert.strictEqual(qRes.compact.guidance.fallbackCommand, 'node engine/arch-audit.js --json');

  const cliRes = runNodeCli(GRAPH_QUERY_CLI, ['deps', 'src/mid.js', '--root', repoDir, '--json'], {
    cwd: repoDir,
    env: emptyEnv,
  });
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.strictEqual(cliJson.available, false);
  assert.strictEqual(cliJson.fallback, true);
  assert.strictEqual(cliJson.target, 'src/mid.js');
  assert.strictEqual(cliJson.guidance.fallbackSource, 'static-node');

  // 2. arch-audit falls back cleanly to static-node with zero errors
  const audit = auditArchitecture({
    rootDir: repoDir,
    env: emptyEnv,
  });
  assert.strictEqual(audit.rawReport.ok, true);
  assert.ok(audit.rawReport.sources.includes('static-node'));
  assert.strictEqual(audit.rawReport.sources.includes('crew-graph'), false);
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.nodes.includes('src/cycA.js') && c.nodes.includes('src/cycB.js')
    ),
    'static-node fallback must still detect SCC cycles when crew-graph is absent'
  );
  assert.ok(audit.bytes <= MAX_OUTPUT_BYTES);
});

test('fail-closed symlink and traversal rejection on .crew, graph-owner.json, --root, --out, and target', (t) => {
  const outside = makeTmpDir(t, 'ph-cg-outside-');
  writeFiles(outside, {
    'graph.json': JSON.stringify({ nodes: [{ id: 'src/a.js' }], edges: [] }),
    'graph-owner.json': JSON.stringify({ schemaVersion: 1, owner: FLASHMOB_OWNER }),
    'out-target.json': '{"untouched":true}\n',
    'secret.js': 'module.exports = 1;\n',
  });
  const emptyEnv = makeIsolatedEnv(t, '');

  // 1. Symlinked .crew directory
  const symGraphDirRepo = makeFixtureRepo(t, 'ph-cg-sym-gdir-');
  fs.symlinkSync(outside, path.join(symGraphDirRepo, '.crew'));
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: symGraphDirRepo, env: emptyEnv }),
    /symlink/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: symGraphDirRepo, env: emptyEnv, disableCliAnalyzers: true }),
    /symlink/i
  );
  const symGraphDirCli = runNodeCli(GRAPH_QUERY_CLI, ['stats', '--root', symGraphDirRepo, '--json'], {
    env: emptyEnv,
  });
  assert.strictEqual(symGraphDirCli.status, 1);
  assert.strictEqual(JSON.parse(symGraphDirCli.stderr).ok, false);

  // 2. Symlinked .crew/graph.json
  const symGraphFileRepo = makeFixtureRepo(t, 'ph-cg-sym-gfile-');
  fs.mkdirSync(path.join(symGraphFileRepo, '.crew'), { recursive: true });
  fs.symlinkSync(
    path.join(outside, 'graph.json'),
    path.join(symGraphFileRepo, '.crew', 'graph.json')
  );
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: symGraphFileRepo, env: emptyEnv }),
    /symlink/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: symGraphFileRepo, env: emptyEnv, disableCliAnalyzers: true }),
    /symlink/i
  );
  assert.throws(() => readRepoGraphOwner(symGraphFileRepo), /symlink/i);

  // 2b. Symlinked $CREW_CONFIG_DIR/graph-owner.json fails closed
  const symOwnerCrew = makeTmpDir(t, 'ph-cg-sym-owner-');
  fs.symlinkSync(path.join(outside, 'graph-owner.json'), path.join(symOwnerCrew, 'graph-owner.json'));
  assert.throws(
    () => readGlobalGraphOwner({ crewConfigDir: symOwnerCrew }),
    /symlink/i
  );
  assert.throws(
    () => queryGraph({ command: 'build', rootDir: makeFixtureRepo(t, 'ph-cg-sym-owner-repo-'), env: { ...emptyEnv, CREW_CONFIG_DIR: symOwnerCrew } }),
    /symlink/i
  );

  // 3. Symlinked --root directory
  const realRoot = makeFixtureRepo(t, 'ph-cg-real-root-');
  const linkHolder = makeTmpDir(t, 'ph-cg-link-holder-');
  const symlinkedRoot = path.join(linkHolder, 'linked-repo');
  fs.symlinkSync(realRoot, symlinkedRoot);
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: symlinkedRoot, env: emptyEnv }),
    /symlink/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: symlinkedRoot, env: emptyEnv, disableCliAnalyzers: true }),
    /symlink/i
  );
  const symRootQueryCli = runNodeCli(GRAPH_QUERY_CLI, ['stats', '--root', symlinkedRoot, '--json'], {
    env: emptyEnv,
  });
  assert.strictEqual(symRootQueryCli.status, 1);
  assert.strictEqual(JSON.parse(symRootQueryCli.stderr).ok, false);

  const symRootAuditCli = runNodeCli(ARCH_AUDIT_CLI, ['--root', symlinkedRoot, '--json'], {
    env: emptyEnv,
  });
  assert.strictEqual(symRootAuditCli.status, 1);
  assert.strictEqual(JSON.parse(symRootAuditCli.stderr).ok, false);

  // 4. Symlinked --out file and symlinked --out ancestor dir (must not touch outside target)
  const outRepo = makeFixtureRepo(t, 'ph-cg-sym-out-');
  fs.mkdirSync(path.join(outRepo, '.local'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'out-target.json'), path.join(outRepo, '.local', 'evil.json'));
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: outRepo, outPath: '.local/evil.json', env: emptyEnv }),
    /symlink/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: outRepo, outPath: '.local/evil.json', env: emptyEnv, disableCliAnalyzers: true }),
    /symlink/i
  );
  assert.strictEqual(
    fs.readFileSync(path.join(outside, 'out-target.json'), 'utf8'),
    '{"untouched":true}\n'
  );

  fs.symlinkSync(outside, path.join(outRepo, 'sym-out-dir'));
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: outRepo, outPath: 'sym-out-dir/report.json', env: emptyEnv }),
    /symlink/i
  );

  // 5. Traversal --out, internal graph overwrite --out, escaping target, and symlinked target file
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: outRepo, outPath: '../escape.json', env: emptyEnv }),
    /escaping root/i
  );
  assert.throws(
    () =>
      queryGraph({
        command: 'stats',
        rootDir: outRepo,
        outPath: '.crew/graph.json',
        env: emptyEnv,
      }),
    /internal graph store/i
  );
  assert.throws(
    () => queryGraph({ command: 'deps', target: '../secret.js', rootDir: outRepo, env: emptyEnv }),
    /escaping root/i
  );

  fs.symlinkSync(path.join(outside, 'secret.js'), path.join(outRepo, 'src', 'linked-secret.js'));
  assert.throws(
    () => queryGraph({ command: 'deps', target: 'src/linked-secret.js', rootDir: outRepo, env: emptyEnv }),
    /symlink/i
  );
});

test('engine/ and lib/ contain zero private graph-tool install leaks, zero Math.random(), and zero shell: true', () => {
  const legacyPrivateInstallRe = new RegExp(
    ['openasocket/', 'rusty', 'graphify'].join('') + '|github\\.com/[^\\s"\']*' + ['rusty', 'graphify'].join(''),
    'i'
  );
  for (const dirName of ['engine', 'lib']) {
    const dir = path.join(ROOT, dirName);
    const files = collectFilesRecursive(dir);
    assert.ok(files.length > 0, `expected files under ${dirName}/`);
    for (const absPath of files) {
      const rel = path.relative(ROOT, absPath).replace(/\\/g, '/');
      const content = fs.readFileSync(absPath, 'utf8');
      assert.strictEqual(
        legacyPrivateInstallRe.test(content),
        false,
        `${rel} must contain zero private graph-tool install references`
      );
      if (rel.endsWith('.js')) {
        assert.strictEqual(/\bMath\.random\s*\(/.test(content), false, `${rel} must not use Math.random()`);
        assert.strictEqual(/shell\s*:\s*true/.test(content), false, `${rel} must not enable shell: true`);
      }
    }
  }
});
