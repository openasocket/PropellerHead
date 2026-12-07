'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { performance } = require('perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const OBS_CLI_PATH = path.join(ROOT, 'engine', 'observability-mcp.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const { queryCorpus, sha256Hex } = require('../engine/postmortem-corpus');
const { validateMermaid, validateD2, lintDiagramFile } = require('../engine/diagram-lint');
const { scanVariants } = require('../engine/variant-scan');
const { fenceUntrustedPayload, extractTimelineHints } = require('../engine/observability-mcp');
const { auditArchitecture } = require('../engine/arch-audit');

function makeTmpDir(t, prefix = 'ph-value-bench-') {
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

function evaluateRankingBenchmark(queries, runQuery) {
  let top3Hits = 0;
  let reciprocalRankSum = 0;
  const details = [];

  for (const { query, expectedId } of queries) {
    const ids = runQuery(query);
    const idx = ids.indexOf(expectedId);
    const rank = idx >= 0 ? idx + 1 : 0;
    if (rank >= 1 && rank <= 3) top3Hits += 1;
    if (rank >= 1) reciprocalRankSum += 1 / rank;
    details.push({ query, expectedId, rank, top3: ids.slice(0, 3) });
  }

  return {
    top3Recall: top3Hits / queries.length,
    mrr: reciprocalRankSum / queries.length,
    details,
  };
}

test('Tier 3 Benchmark: postmortem-corpus.js achieves Top-3 recall >= 0.85 and MRR >= 0.70 on labeled incident queries', (t) => {
  const tmp = makeTmpDir(t, 'ph-bench-pm-');
  const emptyCfg = path.join(tmp, 'empty-cfg');
  fs.mkdirSync(emptyCfg, { recursive: true });
  const builtinEnv = { ...process.env, CREW_CONFIG_DIR: emptyCfg };

  // Benchmark A: Built-in 9-class corpus (14 natural incident queries spanning all 9 classes)
  const builtinQueries = [
    { query: 'stale leader writing concurrently after gc pause because lease expired', expectedId: 'pm-state-race-lease' },
    { query: 'parallel git worktrees collided on default dev port and sqlite file', expectedId: 'pm-state-race-worktree' },
    { query: 'malformed bgp route push blackholed ingress traffic', expectedId: 'pm-unvalidated-edge-routing' },
    { query: 'in-place config write crashed mid-flush leaving corrupt json', expectedId: 'pm-partial-write-config' },
    { query: 'database migration crashed halfway leaving cache and replicas out of sync', expectedId: 'pm-partial-write-migration' },
    { query: 'retries multiplied traffic during upstream slowdown and collapsed worker pool', expectedId: 'pm-retry-storm-herd' },
    { query: 'short dns ttl caused cascading upstream timeout fanout', expectedId: 'pm-retry-storm-dns-timeout' },
    { query: 'expired tls certificate triggered permissive auth catch fallback', expectedId: 'pm-auth-bypass-cert' },
    { query: 'renamed json field enum mismatch broke rollout consumer', expectedId: 'pm-schema-drift-contract' },
    { query: 'fixed byte cap sliced trailing delimiters silently', expectedId: 'pm-budget-truncation-tail' },
    { query: 'unbounded worker queue exhausted file descriptors and caused oom', expectedId: 'pm-resource-leak-queue' },
    { query: 'empty catch block swallowed upstream error silently', expectedId: 'pm-symptom-mask-catch' },
    { query: 'thundering herd amplification without jitter', expectedId: 'pm-retry-storm-herd' },
    { query: 'split brain concurrent write missing cas fencing token', expectedId: 'pm-state-race-lease' },
  ];

  const builtinMetrics = evaluateRankingBenchmark(builtinQueries, (q) => {
    const res = queryCorpus({ query: q, limit: 5, enclave: true, env: builtinEnv });
    return res.compact.records.map((r) => r.id);
  });

  assert.ok(
    builtinMetrics.top3Recall >= 0.85,
    `Built-in Top-3 recall ${builtinMetrics.top3Recall.toFixed(3)} < 0.85: ${JSON.stringify(builtinMetrics.details)}`
  );
  assert.ok(
    builtinMetrics.mrr >= 0.70,
    `Built-in MRR ${builtinMetrics.mrr.toFixed(3)} < 0.70: ${JSON.stringify(builtinMetrics.details)}`
  );

  // Benchmark B: Verified 30-record dataset (12 labeled incidents + 18 distractors)
  const records = [
    { id: 'inc-01', failureClass: 'state-race', title: 'Redis lock lease expiry split-brain during GC pause', mechanism: 'Stale primary continues writing after lease expires during stop-the-world GC', rootCause: 'No fencing token checked on storage writes', symptomTrap: 'Extending lock TTL', invariant: 'Storage validates monotonic fencing epoch', tags: ['redis', 'lease', 'split-brain', 'fencing'] },
    { id: 'inc-02', failureClass: 'retry-storm', title: 'Mobile client retry storm melts checkout API', mechanism: 'Synchronized retries without jitter amplify 503 traffic 12x', rootCause: 'Unbounded immediate retry loop', symptomTrap: 'Doubling worker pool timeout', invariant: 'Cap retries with full-jitter exponential backoff', tags: ['retry', 'jitter', '503', 'storm'] },
    { id: 'inc-03', failureClass: 'partial-write', title: 'Half-written JSON config bricks edge proxy on restart', mechanism: 'Non-atomic truncate-and-write interrupted by SIGKILL', rootCause: 'In-place overwrite instead of temp file fsync rename', symptomTrap: 'Catching JSON.parse and booting empty config', invariant: 'Atomic temp write fsync and rename', tags: ['atomic', 'json', 'fsync', 'config'] },
    { id: 'inc-04', failureClass: 'unvalidated-edge', title: 'Malformed BGP route filter blackholes regional ingress', mechanism: 'Empty prefix list pushed to border routers drops all routes', rootCause: 'No schema or blast-radius floor on control-plane push', symptomTrap: 'Restarting downstream resolvers', invariant: 'Validate route count floor before publishing', tags: ['bgp', 'route', 'ingress', 'prefix'] },
    { id: 'inc-05', failureClass: 'auth-bypass', title: 'Expired TLS certificate triggers fail-open JWT fallback', mechanism: 'Exception in OIDC key fetch falls into default allow branch', rootCause: 'Catch block returns authenticated=true on cert error', symptomTrap: 'Disabling TLS verify flag', invariant: 'Auth middleware fails closed on any cert or JWKS error', tags: ['tls', 'cert', 'jwt', 'fail-open'] },
    { id: 'inc-06', failureClass: 'schema-drift', title: 'Protobuf enum rename silently drops billing events', mechanism: 'New status enum value deserializes as UNKNOWN=0 across old workers', rootCause: 'Breaking enum change without expand-contract rollout', symptomTrap: 'Adding optional chaining around missing fields', invariant: 'Pin schemaVersion and reject unknown enum ordinals', tags: ['protobuf', 'enum', 'schema', 'billing'] },
    { id: 'inc-07', failureClass: 'budget-truncation', title: 'Fixed 4KB log truncation strips JSON closing braces', mechanism: 'String slice at 4096 bytes cuts guard footer and breaks parser', rootCause: 'Raw byte slicing after serialization', symptomTrap: 'Bumping buffer cap to 16KB', invariant: 'Structured compaction with truncated flag', tags: ['truncation', 'buffer', 'slice', '4096'] },
    { id: 'inc-08', failureClass: 'resource-leak', title: 'Unclosed HTTP response sockets exhaust file descriptors', mechanism: 'Error branch skips body drain and close causing EMFILE outage', rootCause: 'Missing finally cleanup and connection pool cap', symptomTrap: 'Hourly cron restarts of pods', invariant: 'Drain and close handles in finally with bounded pool', tags: ['fd', 'socket', 'emfile', 'leak'] },
    { id: 'inc-09', failureClass: 'symptom-mask', title: 'Empty catch block hides corrupt shard index for days', mechanism: 'try/catch {} swallows checksum error until backup restore fails', rootCause: 'Silent exception suppression in storage reader', symptomTrap: 'Returning empty array on read error', invariant: 'Propagate typed checksum errors and halt shard', tags: ['catch', 'swallow', 'checksum', 'silent'] },
    { id: 'inc-10', failureClass: 'partial-write', title: 'Dual-write cache invalidation skew after Postgres failover', mechanism: 'DB commits order but Redis invalidation fails leaving stale reads', rootCause: 'Dual write without transactional outbox', symptomTrap: 'Lowering Redis TTL to 5 seconds', invariant: 'Publish cache invalidations via transactional outbox', tags: ['postgres', 'redis', 'outbox', 'cache'] },
    { id: 'inc-11', failureClass: 'retry-storm', title: 'Short DNS TTL and negative caching cascade across mesh', mechanism: 'CoreDNS lookup timeout fans out retries across every microservice hop', rootCause: 'Per-hop timeout exceeds caller deadline with no request coalescing', symptomTrap: 'Raising CoreDNS timeout to 30s', invariant: 'Propagate caller deadline and coalesce in-flight DNS queries', tags: ['dns', 'coredns', 'ttl', 'timeout'] },
    { id: 'inc-12', failureClass: 'state-race', title: 'Parallel CI worktrees collide on SQLite database and port 5173', mechanism: 'Concurrent integration suites fail with EADDRINUSE and SQLITE_BUSY', rootCause: 'Hardcoded port 5173 and shared temp db across runners', symptomTrap: 'Adding sleep 5 between tests', invariant: 'Isolate CREW_PORT_BASE, CREW_DB_PATH, and CREW_TMP_DIR per worker', tags: ['worktree', 'sqlite', 'port', 'eaddrinuse'] },
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `distractor-${i}`,
      failureClass: [
        'state-race',
        'retry-storm',
        'partial-write',
        'unvalidated-edge',
        'auth-bypass',
        'schema-drift',
        'budget-truncation',
        'resource-leak',
        'symptom-mask',
      ][i % 9],
      title: `Routine maintenance notice ${i} for subsystem alpha-${i}`,
      mechanism: `Operational event ${i} in staging environment alpha-${i} during deployment window`,
      rootCause: `Configuration note ${i}`,
      symptomTrap: `Manual workaround ${i}`,
      invariant: `Standard check ${i}`,
      tags: [`alpha-${i}`, 'staging', 'ops'],
    })),
  ];

  const dsCfg = path.join(tmp, 'verified-cfg');
  const verDir = path.join(dsCfg, 'datasets', 'bench-incidents', 'v1');
  fs.mkdirSync(verDir, { recursive: true });
  const bundleText = JSON.stringify({ records });
  fs.writeFileSync(path.join(verDir, 'bundle.json'), bundleText, 'utf8');
  fs.writeFileSync(
    path.join(dsCfg, 'datasets', 'bench-incidents', 'current.json'),
    JSON.stringify({
      id: 'bench-incidents',
      version: 'v1',
      bundleFile: 'bundle.json',
      sha256: sha256Hex(Buffer.from(bundleText, 'utf8')),
    }),
    'utf8'
  );
  const verifiedEnv = { ...process.env, CREW_CONFIG_DIR: dsCfg };

  const verifiedQueries = [
    { query: 'redis lease expiry during gc pause split brain', expectedId: 'inc-01' },
    { query: 'client retry storm 503 without jitter', expectedId: 'inc-02' },
    { query: 'non-atomic json config overwrite sigkill', expectedId: 'inc-03' },
    { query: 'bgp prefix list dropped border router ingress', expectedId: 'inc-04' },
    { query: 'expired tls cert oidc jwt fail-open', expectedId: 'inc-05' },
    { query: 'protobuf enum rename unknown billing events', expectedId: 'inc-06' },
    { query: 'log truncation 4096 byte slice closing braces', expectedId: 'inc-07' },
    { query: 'unclosed http sockets emfile file descriptors', expectedId: 'inc-08' },
    { query: 'empty catch block swallows checksum error', expectedId: 'inc-09' },
    { query: 'postgres failover redis dual write outbox skew', expectedId: 'inc-10' },
    { query: 'coredns short ttl lookup timeout cascade', expectedId: 'inc-11' },
    { query: 'parallel ci worktrees sqlite_busy eaddrinuse 5173', expectedId: 'inc-12' },
  ];

  const verifiedMetrics = evaluateRankingBenchmark(verifiedQueries, (q) => {
    const res = queryCorpus({ dataset: 'bench-incidents', query: q, limit: 5, enclave: true, env: verifiedEnv });
    return res.compact.records.map((r) => r.id);
  });

  assert.ok(
    verifiedMetrics.top3Recall >= 0.85,
    `Verified Top-3 recall ${verifiedMetrics.top3Recall.toFixed(3)} < 0.85`
  );
  assert.ok(
    verifiedMetrics.mrr >= 0.70,
    `Verified MRR ${verifiedMetrics.mrr.toFixed(3)} < 0.70`
  );
});

test('Tier 3 Benchmark: diagram-lint.js achieves 0% false positives on clean diagrams and >= 95% recall on planted anti-patterns', (t) => {
  const tmp = makeTmpDir(t, 'ph-bench-diag-');

  const cleanMermaidDiagrams = [
    'flowchart TD\n  A["Ingress (Edge)"] --> B{"Router"}\n  B --> C(["Worker"])\n',
    'flowchart LR\n  subgraph sg1 ["Core (v2)"]\n    direction TB\n    X[(DB)] -.-> Y[[Proc]]\n  end\n  click X "https://example.com/db" "Docs"\n',
    'graph BT\n  A>Flag] ==> B{{Hex}} & C(((End)))\n  click A href "/runbook/flag"\n',
    'sequenceDiagram\n  autonumber\n  actor U as User\n  U->>+API: GET /items?only=active\n  alt Cached\n    API-->>U: 200 (hit)\n  else Miss\n    API-->>-U: 200 [miss]\n  end\n',
    'sequenceDiagram\n  par Task A\n    A->>B: ping\n  and Task B\n    A->>C: pong\n  end\n  Note over A,C: done\n',
    'stateDiagram\n  [*] --> Idle\n  Idle --> Active : start\n  Active --> [*]\n',
    'stateDiagram-v2\n  state Composite {\n    [*] --> Inner\n    Inner --> [*]\n  }\n  [*] --> Composite\n',
    'classDiagram\n  namespace Core {\n    class Engine~T~ {\n      +run(T item) bool\n    }\n  }\n',
    'erDiagram\n  USER ||--o{ ORDER : places\n  ORDER }|--|{ ITEM : contains\n  USER {\n    string id PK\n  }\n',
    '---\ntitle: Clean Frontmatter\n---\n%%{init: {"theme": "neutral"}}%%\nflowchart TD\n  A["Clean [1]"] --> B["Next (2)"]\n',
  ];

  const cleanD2Diagrams = [
    'api -> db: "SELECT 1"\n',
    'direction: right\na <-> b: \'sync\'\nc <- d\ne -- f\n',
    'cluster: "Prod" {\n  web -> app -> cache\n}\n',
    'users: {\n  shape: sql_table\n  id: int {constraint: primary_key}\n}\n',
    'svc: {\n  shape: class\n  +handle(x int): bool\n}\n',
    'seq: {\n  shape: sequence_diagram\n  a -> b: "hello"\n  b -> a: "world"\n}\n',
    "a.class: [\n  primary\n  tier1\n]\np: 'C:\\\\work\\\\'\n",
    'note: ||md\n  | A | B |\n  | - | - |\n  | 1 | 2 |\n||\n',
    'vars: {\n  c: "#112233"\n}\nbox.style.fill: ${c}\nbox.link: "https://example.com/box"\n',
  ];

  const cleanMdContent = [
    '# Architecture',
    '````markdown',
    '```mermaid',
    'flowchart XX',
    '  ignored example inside outer fence',
    '```',
    '````',
    '',
    '```mermaid',
    'flowchart LR',
    '  A["Edge"] --> B["Core"]',
    '```',
    '',
    '~~~d2',
    'edge -> core: "RPC"',
    '~~~',
  ].join('\n');
  writeFiles(tmp, { 'clean.md': cleanMdContent });

  let falsePositives = 0;
  for (const src of cleanMermaidDiagrams) {
    const res = validateMermaid(src);
    if (!res.valid) falsePositives += 1;
  }
  for (const src of cleanD2Diagrams) {
    const res = validateD2(src, { noCli: true });
    if (!res.valid) falsePositives += 1;
  }
  const mdClean = lintDiagramFile('clean.md', { rootDir: tmp, noCli: true });
  if (!mdClean.valid) falsePositives += 1;

  const totalClean = cleanMermaidDiagrams.length + cleanD2Diagrams.length + 1;
  assert.strictEqual(totalClean, 20);
  assert.strictEqual(falsePositives, 0, `Expected 0% FP across ${totalClean} clean diagrams, got ${falsePositives}`);

  const plantedMermaidAntiPatterns = [
    'unknownHeader\n  A --> B\n',
    'flowchart XX\n  A --> B\n',
    '   \n%% only comments\n',
    'flowchart TD\n  subgraph sg\n    A --> B\n',
    'flowchart TD\n  A --> B\n  end\n',
    'sequenceDiagram\n  alt Ok\n    A->>B: hi\n',
    'sequenceDiagram\n  else Stray\n    A->>B: hi\n',
    'flowchart TD\n  A[Node (unquoted)] --> B\n',
    'flowchart TD\n  A[Arr [0]] --> B\n',
    'flowchart TD\n  A[/Trap (v1)\\] --> B\n',
    'flowchart TD\n  A["unclosed] --> B\n',
    'flowchart TD\n  A[unclosed --> B\n',
    'flowchart TD\n  A["<script>alert(1)</script>"] --> B\n',
    'flowchart TD\n  A["<img onload=alert(1)>"] --> B\n',
    '%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A --> B\n',
    'flowchart TD\n  click A "javascript:alert(1)"\n',
    'flowchart TD\n  click A "jav&#x09;ascript:alert(1)"\n',
    'flowchart TD\n  click A "javascript%3Aalert(1)"\n',
    'flowchart TD\n  click A "data:text/html,<script>alert(1)</script>"\n',
    'flowchart TD\n  click A call evilFn(1)\n',
  ];

  const plantedD2AntiPatterns = [
    'cluster {\n  a -> b\n',
    'a -> b\n}\n',
    'a => b\n',
    'a ->\n',
    'a: ""\n',
    'note: |md\n  unclosed\n',
    'a.link: "javascript:alert(1)"\n',
  ];

  writeFiles(tmp, {
    'broken-fence.md': '# Broken\n```mermaid\nflowchart TD\n  A --> B\n',
  });

  let detected = 0;
  for (const src of plantedMermaidAntiPatterns) {
    if (!validateMermaid(src).valid) detected += 1;
  }
  for (const src of plantedD2AntiPatterns) {
    if (!validateD2(src, { noCli: true }).valid) detected += 1;
  }
  if (!lintDiagramFile('broken-fence.md', { rootDir: tmp, noCli: true }).valid) {
    detected += 1;
  }

  const totalPlanted = plantedMermaidAntiPatterns.length + plantedD2AntiPatterns.length + 1;
  const recall = detected / totalPlanted;
  assert.ok(
    recall >= 0.95,
    `Expected >= 95% anti-pattern recall (${detected}/${totalPlanted} = ${(recall * 100).toFixed(1)}%)`
  );
});

test('Tier 3 Benchmark: variant-scan.js achieves >= 0.90 recall and <= 10% false positives', (t) => {
  const tmp = makeTmpDir(t, 'ph-bench-variant-');
  const p1420 = '14' + '20';
  const p3000 = '30' + '00';
  const p5173 = '51' + '73';
  const tmpSlash = '/t' + 'mp/';
  const tmpBare = '/t' + 'mp';
  const mathRandCall = 'Math' + '.random()';

  // Part A: Symptom-traps labeled benchmark (16 planted trap files + 16 clean files)
  const trapFiles = {
    'traps/t01.js': 'export function f() { try { run(); } catch {} }\n',
    'traps/t02.js': 'export function f() { try { run(); } catch (err) {   } }\n',
    'traps/t03.js': 'export const p = Promise.resolve(1).catch(() => {});\n',
    'traps/t04.js': 'export const p = Promise.resolve(1).catch((e) => null);\n',
    'traps/t05.py': 'def run():\n    try:\n        work()\n    except Exception:\n        pass\n',
    'traps/t06.js': `export const url = "http://localhost:${p1420}/api";\n`,
    'traps/t07.js': `export function serve(app) { app.listen(${p3000}); }\n`,
    'traps/t08.js': `export const cfg = { port: ${p5173} };\n`,
    'traps/t09.js': `export const dbPath = "${tmpSlash}shared-cache.sqlite";\n`,
    'traps/t10.js': `export const cacheFile = path.join("${tmpBare}", "state.db");\n`,
    'traps/t11.js': `export const uri = "sqlite://${tmpSlash}shared.db";\n`,
    'traps/t12.py': `import os\nDB = os.path.join("${tmpBare}", "worker.db")\n`,
    'traps/t13.js': `export const tmpFile = "${tmpSlash}art-" + ${mathRandCall};\n`,
    'traps/t14.js': `export const tok = ${mathRandCall};\n`,
    'traps/t15.js': `export function id() { return \`tmp-\${${mathRandCall}}\`; }\n`,
    'traps/t16.js': `export function boot() { try { init(); } catch {} const port = ${p3000}; }\n`,
  };

  const cleanFiles = {
    'clean/c01.js': 'export function f() { try { run(); } catch (err) { throw err; } }\n',
    'clean/c02.js': 'export const p = Promise.resolve(1).catch((e) => { console.error(e); return false; });\n',
    'clean/c03.py': 'def run():\n    try:\n        work()\n    except Exception as exc:\n        raise RuntimeError("failed") from exc\n',
    'clean/c04.js': `export const port = Number(process.env.CREW_PORT_BASE || ${p3000});\n`,
    'clean/c05.js': `export const url = \`http://localhost:\${process.env.CREW_PORT_BASE || ${p1420}}\`;\n`,
    'clean/c06.js': `export const db = process.env.CREW_DB_PATH || "${tmpSlash}isolated.sqlite";\n`,
    'clean/c07.js': `export const dir = process.env.CREW_TMP_DIR || path.join("${tmpBare}", "work");\n`,
    'clean/c08.js': 'const crypto = require("crypto");\nexport const nonce = crypto.randomBytes(8).toString("hex");\n',
    'clean/c09.js': 'export const msg = "try { x(); } catch {}";\n',
    'clean/c10.js': `// try { x(); } catch {}\n// http://localhost:${p5173}\nexport const ok = 1;\n`,
    'clean/c11.js': `/* "${tmpSlash}commented.db" ${mathRandCall} */\nexport const ok = 2;\n`,
    'clean/c12.js': 'export const re = /([\'"])\\/tmp\\/[^\\1]+/;\nexport const ok = 3;\n',
    'clean/c13.js': 'export function add(a, b) { return a + b; }\n',
    'clean/c14.py': '# except Exception: pass\ndef ok(x):\n    return x * 2\n',
    'clean/c15.js': 'export const port = 8443;\n',
    'clean/c16.js': 'export const label = `catch {} inside template string`;\n',
  };

  writeFiles(tmp, { ...trapFiles, ...cleanFiles });

  const trapRes = scanVariants({
    rootDir: tmp,
    symptomTraps: true,
    limit: 200,
    noCli: true,
    enclave: true,
  });

  const flaggedFiles = new Set(trapRes.rawReport.variantsFound.map((f) => f.file));
  const trapKeys = Object.keys(trapFiles);
  const cleanKeys = Object.keys(cleanFiles);

  let tp = 0;
  let fn = 0;
  for (const f of trapKeys) {
    if (flaggedFiles.has(f)) tp += 1;
    else fn += 1;
  }

  let fp = 0;
  let tn = 0;
  for (const f of cleanKeys) {
    if (flaggedFiles.has(f)) fp += 1;
    else tn += 1;
  }

  const recall = tp / (tp + fn);
  const fpr = fp / (fp + tn);
  const fdr = tp + fp > 0 ? fp / (tp + fp) : 0;

  assert.ok(recall >= 0.90, `Expected symptom-traps recall >= 0.90, got ${recall.toFixed(3)} (tp=${tp}, fn=${fn})`);
  assert.ok(fpr <= 0.10, `Expected symptom-traps FPR <= 0.10, got ${fpr.toFixed(3)} (fp=${fp}, tn=${tn})`);
  assert.ok(fdr <= 0.10, `Expected symptom-traps FDR <= 0.10, got ${fdr.toFixed(3)} (fp=${fp}, tp=${tp})`);

  // Part B: Sibling-variant --pattern sweep benchmark (10 planted siblings + 10 decoy clean files)
  const sweepTmp = makeTmpDir(t, 'ph-bench-sweep-');
  const sweepFiles = {};
  const siblingPositives = [];
  const siblingNegatives = [];
  for (let i = 0; i < 10; i += 1) {
    const posFile = `svc/pos_${i}.js`;
    siblingPositives.push(posFile);
    sweepFiles[posFile] = `const cfg = loadAuthPolicy(req, "svc-${i}");\nmodule.exports = cfg;\n`;

    const negFile = `svc/neg_${i}.js`;
    siblingNegatives.push(negFile);
    sweepFiles[negFile] = [
      `// loadAuthPolicy(req, "comment-${i}");`,
      `/* loadAuthPolicy(req, "block-${i}"); */`,
      `const v2 = loadAuthPolicyV2(req, "svc-${i}");`,
      `const re = reloadAuthPolicy(req, "svc-${i}");`,
      `const other = loadUserProfile(req, "svc-${i}");`,
      'module.exports = { v2, re, other };',
    ].join('\n');
    sweepFiles[`docs/guide_${i}.md`] = `loadAuthPolicy(req, "docs-${i}");\n`;
  }
  writeFiles(sweepTmp, sweepFiles);

  const sweepRes = scanVariants({
    rootDir: sweepTmp,
    pattern: 'loadAuthPolicy($REQ, $SVC)',
    limit: 200,
    noCli: true,
    enclave: true,
  });
  const matchedSweepFiles = new Set(sweepRes.rawReport.causalChainVariants);
  const sweepTp = siblingPositives.filter((f) => matchedSweepFiles.has(f)).length;
  const sweepFp = siblingNegatives.filter((f) => matchedSweepFiles.has(f)).length;
  const sweepRecall = sweepTp / siblingPositives.length;
  const sweepFpr = sweepFp / siblingNegatives.length;

  assert.ok(sweepRecall >= 0.90, `Expected pattern sweep recall >= 0.90, got ${sweepRecall.toFixed(3)}`);
  assert.ok(sweepFpr <= 0.10, `Expected pattern sweep FPR <= 0.10, got ${sweepFpr.toFixed(3)}`);
});

test('Tier 3 Benchmark: observability-mcp.js achieves >= 92% compaction while preserving T_0 -> divergence -> symptom', (t) => {
  const tmp = makeTmpDir(t, 'ph-bench-obs-');

  // 1. > 120 KiB interleaved multi-service OTel trace (~500 spans across 5 services)
  const services = ['api-gateway', 'auth-svc', 'catalog-svc', 'inventory-svc', 'payments-db'];
  const resourceSpans = services.map((svc, svcIdx) => ({
    resource: { attributes: [{ key: 'service.name', value: { stringValue: svc } }] },
    scopeSpans: [
      {
        spans: Array.from({ length: 100 }, (_, i) => {
          const seq = i * 5 + svcIdx;
          const tsNano = String(1764928800000000000n + BigInt(seq) * 10000000n);
          if (svc === 'api-gateway' && i === 0) {
            return {
              name: 'POST /v1/checkout ingress_started',
              spanId: 'sp-t0',
              startTimeUnixNano: tsNano,
              status: { code: 0 },
              attributes: [{ key: 'http.route', value: { stringValue: '/v1/checkout' } }],
            };
          }
          if (svc === 'inventory-svc' && i === 55) {
            return {
              name: 'reserve_inventory',
              spanId: 'sp-div',
              parentSpanId: 'sp-t0',
              startTimeUnixNano: tsNano,
              status: { code: 0 },
              events: [{ name: 'retry backoff stale lease lock_contention', timeUnixNano: tsNano }],
            };
          }
          if (svc === 'payments-db' && i === 99) {
            return {
              name: 'COMMIT ledger_tx',
              spanId: 'sp-sym',
              parentSpanId: 'sp-div',
              startTimeUnixNano: tsNano,
              status: { code: 2, message: 'fatal deadlock 503 transaction aborted' },
            };
          }
          return {
            name: `bg_health_check_${svc}_${i}`,
            spanId: `sp-${svcIdx}-${i}`,
            startTimeUnixNano: tsNano,
            status: { code: 0 },
            attributes: [{ key: 'payload.pad', value: { stringValue: 'ok-steady-traffic-' + 'a'.repeat(48) } }],
          };
        }),
      },
    ],
  }));

  const rawOtelObj = { resourceSpans };
  const rawOtelJson = JSON.stringify(rawOtelObj);
  const rawOtelBytes = Buffer.byteLength(rawOtelJson, 'utf8');
  assert.ok(rawOtelBytes > 120 * 1024, `Expected > 120 KiB raw OTel trace, got ${rawOtelBytes}`);

  const otelHints = extractTimelineHints(rawOtelObj, { source: 'otel' });
  const otelCompactBytes = Buffer.byteLength(JSON.stringify(otelHints), 'utf8');
  const otelCompaction = (rawOtelBytes - otelCompactBytes) / rawOtelBytes;

  assert.ok(
    otelCompaction >= 0.92,
    `Expected OTel compaction >= 92%, got ${(otelCompaction * 100).toFixed(2)}% (${otelCompactBytes} / ${rawOtelBytes})`
  );
  assert.strictEqual(otelHints.timeline.t0.service, 'api-gateway');
  assert.ok(otelHints.timeline.t0.message.includes('ingress_started'));
  assert.strictEqual(otelHints.timeline.divergence.service, 'inventory-svc');
  assert.ok(otelHints.timeline.divergence.message.includes('retry backoff stale lease'));
  assert.strictEqual(otelHints.timeline.symptom.service, 'payments-db');
  assert.ok(otelHints.timeline.symptom.message.includes('deadlock 503 transaction aborted'));
  assert.match(
    otelHints.causalChainHint,
    /^T_0 \(.*ingress_started.*\) -> divergence \(.*retry backoff.*\) -> symptom \(.*deadlock 503.*\)$/
  );

  // 2. > 120 KiB Loki log bundle via CLI `fence` command
  const lokiLines = [];
  for (let i = 0; i < 650; i += 1) {
    const ts = new Date(Date.UTC(2026, 11, 5, 12, 0, 0) + i * 1000).toISOString();
    if (i === 0) {
      lokiLines.push(`${ts} INFO edge-gateway boot ingress listener ready`);
    } else if (i === 320) {
      lokiLines.push(`${ts} WARN worker-pool queue full throttling retry backoff`);
    } else if (i === 649) {
      lokiLines.push(`${ts} ERROR billing-api uncaught crash 503 pool exhausted`);
    } else {
      lokiLines.push(`${ts} INFO metrics-agent heartbeat steady sample=${i} pad=${'k'.repeat(120)}`);
    }
  }
  const rawLokiText = lokiLines.join('\n') + '\n';
  const rawLokiBytes = Buffer.byteLength(rawLokiText, 'utf8');
  assert.ok(rawLokiBytes > 120 * 1024, `Expected > 120 KiB raw Loki log, got ${rawLokiBytes}`);

  const lokiPath = path.join(tmp, 'loki-big.log');
  fs.writeFileSync(lokiPath, rawLokiText, 'utf8');

  const cliRes = spawnSync(
    process.execPath,
    [OBS_CLI_PATH, 'fence', '--source', 'loki', '--file', lokiPath, '--root', tmp, '--json'],
    { cwd: tmp, encoding: 'utf8', shell: false, timeout: 10000 }
  );
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  const cliBytes = Buffer.byteLength(cliRes.stdout, 'utf8');
  assert.ok(cliBytes <= MAX_OUTPUT_BYTES, `CLI stdout ${cliBytes} exceeded ${MAX_OUTPUT_BYTES}`);
  const lokiCompaction = (rawLokiBytes - cliBytes) / rawLokiBytes;
  assert.ok(
    lokiCompaction >= 0.92,
    `Expected CLI Loki compaction >= 92%, got ${(lokiCompaction * 100).toFixed(2)}% (${cliBytes} / ${rawLokiBytes})`
  );

  const parsedCli = JSON.parse(cliRes.stdout);
  assert.ok(parsedCli.fenced.startsWith('<untrusted_external_human_data source="loki">'));
  assert.ok(parsedCli.fenced.endsWith('</untrusted_external_human_data>'));
  assert.ok(parsedCli.timelineHints.timeline.t0.message.includes('ingress listener ready'));
  assert.ok(parsedCli.timelineHints.timeline.divergence.message.includes('queue full throttling'));
  assert.ok(parsedCli.timelineHints.timeline.symptom.message.includes('uncaught crash 503'));
});

test('Tier 3 Benchmark: 300-node architecture graph processes in <= 500 ms with >= 95% context-byte reduction', (t) => {
  const tmp = makeTmpDir(t, 'ph-bench-300node-');
  const nodes = [];
  const edges = [];
  const communities = {};
  const cohesion = {};

  for (let i = 0; i < 300; i += 1) {
    const pkg = `pkg-${String(i % 15).padStart(2, '0')}`;
    const file = `src/${pkg}/service-component-module-${String(i).padStart(3, '0')}.js`;
    const id = `v2:${file}::handleRequest_${i}`;
    nodes.push({
      id,
      source_file: file,
      kind: 'function',
      signature: `async function handleRequest_${i}(ctx, payload, options)`,
      metadata: {
        lines: 120 + (i % 80),
        complexity: 4 + (i % 12),
        description: `Detailed architecture node metadata payload for context reduction benchmarking ${'x'.repeat(120)}`,
      },
    });
    const comm = `comm-${i % 15}`;
    communities[id] = comm;
    cohesion[comm] = Number((0.2 + (i % 15) * 0.05).toFixed(2));
  }

  for (let i = 0; i < 300; i += 1) {
    edges.push({ source: nodes[i].id, target: nodes[(i + 1) % 300].id, relation: 'imports', weight: 1 });
    edges.push({ source: nodes[i].id, target: nodes[(i + 7) % 300].id, relation: 'requires', weight: 2 });
    edges.push({ source: nodes[i].id, target: nodes[(i + 23) % 300].id, relation: 'uses', weight: 1 });
  }

  const rawGraphJson = JSON.stringify({ nodes, edges, communities, cohesion_scores: cohesion });
  const rawGraphBytes = Buffer.byteLength(rawGraphJson, 'utf8');
  writeFiles(tmp, { '.propellerhead-graph/graph.json': rawGraphJson });

  const t0 = performance.now();
  const audit = auditArchitecture({
    rootDir: tmp,
    disableCliAnalyzers: true,
  });
  const elapsedMs = performance.now() - t0;

  assert.strictEqual(audit.rawReport.summary.nodes, 300);
  assert.strictEqual(audit.rawReport.summary.edges, 900);
  assert.ok(audit.rawReport.summary.cycles >= 1, 'Expected at least 1 SCC cycle detected');
  assert.ok(audit.bytes <= MAX_OUTPUT_BYTES, `Compact output ${audit.bytes} exceeded ${MAX_OUTPUT_BYTES}`);

  const reduction = (rawGraphBytes - audit.bytes) / rawGraphBytes;
  assert.ok(
    elapsedMs <= 500,
    `Expected 300-node architecture audit <= 500 ms, took ${elapsedMs.toFixed(2)} ms`
  );
  assert.ok(
    reduction >= 0.95,
    `Expected >= 95% context-byte reduction, got ${(reduction * 100).toFixed(2)}% (${audit.bytes} / ${rawGraphBytes})`
  );
});
