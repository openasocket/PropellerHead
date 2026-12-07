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
const RELEASE_BIN_NAME = process.platform === 'win32' ? 'propeller-graph.exe' : 'propeller-graph';
const RELEASE_BIN_DIR = path.join(ROOT, 'native', 'propeller-graph', 'target', 'release');
const RELEASE_BIN_PATH = path.join(RELEASE_BIN_DIR, RELEASE_BIN_NAME);

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  DEFAULT_GRAPH_REL,
  resolvePropellerGraphBin,
  auditArchitecture,
} = require('../engine/arch-audit');
const { queryGraph } = require('../engine/graph-query');

function makeTmpDir(t, prefix = 'ph-propeller-graph-') {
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

function makeFixtureRepo(t, prefix = 'ph-pg-repo-') {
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
  const fakeHome = makeTmpDir(t, 'ph-pg-home-');
  const fakeXdg = makeTmpDir(t, 'ph-pg-xdg-');
  return {
    PATH: pathValue,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: fakeXdg,
  };
}

function hasCompiledReleaseBinary() {
  try {
    const st = fs.lstatSync(RELEASE_BIN_PATH);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(RELEASE_BIN_PATH, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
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

test('live compiled propeller-graph binary: all 7 graph-query subcommands and arch-audit integration within <= 8192 bytes', (t) => {
  if (!hasCompiledReleaseBinary()) {
    t.skip(`Compiled native binary not present at ${RELEASE_BIN_PATH}; skipping live-binary integration test`);
    return;
  }

  const repoDir = makeFixtureRepo(t, 'ph-pg-live-');
  const liveEnv = makeIsolatedEnv(t, RELEASE_BIN_DIR);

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

  // 1. build
  const buildRes = runLiveQuery(['build']);
  assert.strictEqual(buildRes.command, 'build');
  assert.strictEqual(buildRes.graphPath, '.propellerhead-graph/graph.json');
  const persistedGraph = path.join(repoDir, DEFAULT_GRAPH_REL);
  const graphStat = fs.lstatSync(persistedGraph);
  assert.ok(graphStat.isFile() && !graphStat.isSymbolicLink());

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

  // 8. End-to-end arch-audit auto-build via real propeller-graph binary
  const freshRepo = makeFixtureRepo(t, 'ph-pg-live-audit-');
  const audit = auditArchitecture({
    rootDir: freshRepo,
    env: liveEnv,
    enclave: true,
  });
  assert.ok(audit.bytes <= MAX_OUTPUT_BYTES);
  assert.ok(audit.rawReport.sources.includes('propeller-graph'));
  assert.ok(fs.lstatSync(path.join(freshRepo, DEFAULT_GRAPH_REL)).isFile());
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.nodes.includes('src/cycA.js') && c.nodes.includes('src/cycB.js')
    ),
    'expected arch-audit to surface cycle built by live propeller-graph binary'
  );
});

test('stub propeller-graph on PATH & XDG_CONFIG_HOME: env scrubbing, on-demand build flags, and <= 8192B compaction', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX executable stub test skipped on win32');
    return;
  }

  const repoDir = makeFixtureRepo(t, 'ph-pg-stub-');
  const binDir = makeTmpDir(t, 'ph-pg-stub-bin-');
  const invLog = path.join(repoDir, 'stub-invocations.jsonl');

  makeStubBinary(
    binDir,
    'propeller-graph',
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
  const graphDir = path.join(rootDir, '.propellerhead-graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, 'graph.json'), JSON.stringify({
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
  process.stdout.write(JSON.stringify({ ok: true, command: 'build', graphPath: '.propellerhead-graph/graph.json', nodeCount: 3, edgeCount: 2 }));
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

  // 1. arch-audit auto-invokes stub propeller-graph build when graph.json is absent
  const audit1 = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    enclave: true,
  });
  assert.ok(audit1.rawReport.sources.includes('propeller-graph'));
  assert.strictEqual(audit1.rawReport.sources.includes('static-node'), false);
  assert.strictEqual(audit1.rawReport.summary.nodes, 3);

  // 2. With graph.json already present and --no-build-graph, stub is NOT called again
  const auditNoBuild = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    noBuildGraph: true,
    disableCliAnalyzers: false,
  });
  assert.ok(auditNoBuild.rawReport.sources.includes('propeller-graph'));

  // 3. With --build-graph, stub IS re-invoked even though graph.json exists
  const auditForceBuild = auditArchitecture({
    rootDir: repoDir,
    env: poisonedEnv,
    buildGraph: true,
  });
  assert.ok(auditForceBuild.rawReport.sources.includes('propeller-graph'));

  // 4. graph-query compacts oversized stub stats output to <= 8192 bytes and persists --out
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

  // Verify every stub invocation had dangerous env vars scrubbed (and enclave also strips HTTP_PROXY)
  const invocations = fs
    .readFileSync(invLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.strictEqual(invocations.length, 3, 'expected 2 build calls (initial + --build-graph) and 1 stats call');
  for (const inv of invocations) {
    assert.strictEqual(inv.nodeOpts, null);
    assert.strictEqual(inv.ldPreload, null);
  }
  assert.strictEqual(invocations[0].httpProxy, null, 'enclave arch-audit build must strip HTTP_PROXY');
  assert.strictEqual(invocations[2].httpProxy, null, 'enclave graph-query must strip HTTP_PROXY');

  // 5. XDG_CONFIG_HOME/propellerhead/bin/propeller-graph resolution (regular executable allowed, symlink ignored)
  const xdgBase = makeTmpDir(t, 'ph-pg-xdg-bin-');
  const xdgBinDir = path.join(xdgBase, 'propellerhead', 'bin');
  fs.mkdirSync(xdgBinDir, { recursive: true });
  const xdgBinPath = makeStubBinary(xdgBinDir, 'propeller-graph', 'process.stdout.write("{}");\n');
  assert.strictEqual(
    resolvePropellerGraphBin({ PATH: '', XDG_CONFIG_HOME: xdgBase, HOME: xdgBase }),
    path.resolve(xdgBinPath)
  );

  // Replace with symlink -> resolvePropellerGraphBin must ignore symlinked binary
  const outsideTarget = makeStubBinary(makeTmpDir(t, 'ph-pg-sym-bin-'), 'real-pg', 'process.stdout.write("{}");\n');
  fs.unlinkSync(xdgBinPath);
  fs.symlinkSync(outsideTarget, xdgBinPath);
  assert.strictEqual(
    resolvePropellerGraphBin({ PATH: '', XDG_CONFIG_HOME: xdgBase, HOME: xdgBase }),
    null
  );
});

test('missing propeller-graph binary: structured fallback guidance in graph-query and static-node fallback in arch-audit', (t) => {
  const repoDir = makeFixtureRepo(t, 'ph-pg-missing-');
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
  assert.strictEqual(audit.rawReport.sources.includes('propeller-graph'), false);
  assert.ok(
    audit.rawReport.cycles.some(
      (c) => c.nodes.includes('src/cycA.js') && c.nodes.includes('src/cycB.js')
    ),
    'static-node fallback must still detect SCC cycles when propeller-graph is absent'
  );
  assert.ok(audit.bytes <= MAX_OUTPUT_BYTES);
});

test('fail-closed symlink and traversal rejection on .propellerhead-graph, --root, --out, and target', (t) => {
  const outside = makeTmpDir(t, 'ph-pg-outside-');
  writeFiles(outside, {
    'graph.json': JSON.stringify({ nodes: [{ id: 'src/a.js' }], edges: [] }),
    'out-target.json': '{"untouched":true}\n',
    'secret.js': 'module.exports = 1;\n',
  });
  const emptyEnv = makeIsolatedEnv(t, '');

  // 1. Symlinked .propellerhead-graph directory
  const symGraphDirRepo = makeFixtureRepo(t, 'ph-pg-sym-gdir-');
  fs.symlinkSync(outside, path.join(symGraphDirRepo, '.propellerhead-graph'));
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

  // 2. Symlinked .propellerhead-graph/graph.json
  const symGraphFileRepo = makeFixtureRepo(t, 'ph-pg-sym-gfile-');
  fs.mkdirSync(path.join(symGraphFileRepo, '.propellerhead-graph'), { recursive: true });
  fs.symlinkSync(
    path.join(outside, 'graph.json'),
    path.join(symGraphFileRepo, '.propellerhead-graph', 'graph.json')
  );
  assert.throws(
    () => queryGraph({ command: 'stats', rootDir: symGraphFileRepo, env: emptyEnv }),
    /symlink/i
  );
  assert.throws(
    () => auditArchitecture({ rootDir: symGraphFileRepo, env: emptyEnv, disableCliAnalyzers: true }),
    /symlink/i
  );

  // 3. Symlinked --root directory
  const realRoot = makeFixtureRepo(t, 'ph-pg-real-root-');
  const linkHolder = makeTmpDir(t, 'ph-pg-link-holder-');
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
  const outRepo = makeFixtureRepo(t, 'ph-pg-sym-out-');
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
        outPath: '.propellerhead-graph/graph.json',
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

test('engine/ contains zero legacy private graph-tool references, zero Math.random(), and zero shell: true', () => {
  const engineDir = path.join(ROOT, 'engine');
  const files = collectFilesRecursive(engineDir);
  assert.ok(files.length > 0, 'expected files under engine/');
  const legacyPrivateToolRe = new RegExp(['rusty', 'graphify'].join(''), 'i');

  for (const absPath of files) {
    const rel = path.relative(ROOT, absPath).replace(/\\/g, '/');
    const content = fs.readFileSync(absPath, 'utf8');
    assert.strictEqual(
      legacyPrivateToolRe.test(content),
      false,
      `${rel} must contain zero legacy private graph-tool references`
    );
    if (rel.endsWith('.js')) {
      assert.strictEqual(/\bMath\.random\s*\(/.test(content), false, `${rel} must not use Math.random()`);
      assert.strictEqual(/shell\s*:\s*true/.test(content), false, `${rel} must not enable shell: true`);
    }
  }
});
