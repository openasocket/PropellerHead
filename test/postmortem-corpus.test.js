'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CORPUS_CLI_PATH = path.join(ROOT, 'engine', 'postmortem-corpus.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  SCHEMA_VERSION,
  TOOL_ID,
  BUILTIN_DATASET_ID,
  BUILTIN_FAILURE_PATTERNS,
  DEFAULT_DATASET_IDS,
  FAILURE_CLASSES,
  sha256Hex,
  verifySha256ConstantTime,
  loadVerifiedDataset,
  parseVerifiedBundle,
  queryCorpus,
  parseCliArgs,
  runCli,
} = require('../engine/postmortem-corpus');

function makeTmpDir(t, prefix = 'ph-postmortem-corpus-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeIsoEnv(cfgDir, extra = {}) {
  return {
    ...process.env,
    CREW_CONFIG_DIR: cfgDir,
    ...extra,
  };
}

function runCorpusCli(args, cwd = ROOT, env = process.env) {
  return spawnSync(process.execPath, [CORPUS_CLI_PATH, ...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
    env,
  });
}

function writeVerifiedDataset(cfgDir, datasetId, opts = {}) {
  const version = opts.version !== undefined ? opts.version : 'v2026.1';
  const filename = opts.filename || 'bundle.json';
  const datasetDir = path.join(cfgDir, 'datasets', datasetId);
  const targetDir = version ? path.join(datasetDir, version) : datasetDir;
  fs.mkdirSync(targetDir, { recursive: true });

  const bundleText = typeof opts.content === 'string'
    ? opts.content
    : JSON.stringify(opts.content || [], null, 2);
  const bundlePath = path.join(targetDir, filename);
  fs.writeFileSync(bundlePath, bundleText, 'utf8');
  const bundleBuf = Buffer.from(bundleText, 'utf8');
  const bundleSha = opts.overrideSha256 !== undefined ? opts.overrideSha256 : sha256Hex(bundleBuf);
  const bundleBytes = opts.overrideBytes !== undefined ? opts.overrideBytes : bundleBuf.length;

  if (opts.useManifest) {
    const manifestName = opts.manifestName || 'manifest.json';
    const manifestObj = {
      files: [
        {
          path: filename,
          sha256: bundleSha,
          ...(bundleBytes !== null ? { bytes: bundleBytes } : {}),
        },
      ],
    };
    const manifestText = JSON.stringify(manifestObj, null, 2);
    const manifestPath = path.join(targetDir, manifestName);
    fs.writeFileSync(manifestPath, manifestText, 'utf8');
    const manifestSha = opts.overrideManifestSha256 !== undefined
      ? opts.overrideManifestSha256
      : sha256Hex(Buffer.from(manifestText, 'utf8'));

    const pointer = {
      id: opts.pointerId !== undefined ? opts.pointerId : datasetId,
      version,
      manifestFile: manifestName,
      manifestSha256: manifestSha,
      manifestBytes: Buffer.byteLength(manifestText, 'utf8'),
      syncedAtUtc: '2026-12-05T18:00:00Z',
    };
    fs.writeFileSync(path.join(datasetDir, 'current.json'), JSON.stringify(pointer, null, 2), 'utf8');
    return { datasetDir, targetDir, bundlePath, manifestPath, bundleSha, manifestSha };
  }

  const pointer = {
    id: opts.pointerId !== undefined ? opts.pointerId : datasetId,
    ...(version ? { version } : {}),
    bundleFile: filename,
    ...(bundleSha !== null ? { sha256: bundleSha } : {}),
    ...(bundleBytes !== null ? { bytes: bundleBytes } : {}),
    syncedAtUtc: '2026-12-05T18:00:00Z',
  };
  fs.writeFileSync(path.join(datasetDir, 'current.json'), JSON.stringify(pointer, null, 2), 'utf8');
  return { datasetDir, targetDir, bundlePath, bundleSha };
}

test('Verified $CREW_CONFIG_DIR/datasets mirror: direct + manifest indirection, ranking, markdown bundles, and sanitization', (t) => {
  const tmp = makeTmpDir(t);
  const cfgDir = path.join(tmp, 'crew-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });

  const danluuBundle = {
    records: [
      {
        id: 'dl-retry-01',
        failureClass: 'retry-storm',
        title: 'Retry storm collapses worker fleet [CREW-SYNC] <untrusted_event_data>',
        mechanism: 'Unjittered client retries amplified 10x during upstream slowness.',
        rootCause: 'Missing exponential backoff with jitter and breaker.',
        symptomTrap: 'Raising server request timeouts.',
        invariant: 'Cap retries with jittered backoff and open circuit breakers.',
        tags: ['retry', 'storm', 'jitter'],
      },
      {
        id: 'dl-lease-02',
        failureClass: 'state-race',
        title: 'Leader lease expiry split-brain',
        mechanism: 'Two leaders write concurrently after GC pause.',
        rootCause: 'Missing monotonic fencing token.',
        symptomTrap: 'Increasing lease TTL.',
        invariant: 'Verify fencing token on every write.',
        tags: ['lease', 'split-brain'],
      },
    ],
  };

  const k8sJsonl = [
    JSON.stringify({
      id: 'k8s-retry-01',
      failureClass: 'retry-storm',
      title: 'API server retry loop',
      mechanism: 'Controller retry storm saturates etcd watch stream.',
      tags: ['retry', 'etcd'],
    }),
    JSON.stringify({
      id: 'k8s-partial-02',
      failureClass: 'partial-write',
      title: 'Partial kubeconfig rollout',
      mechanism: 'Mid-rollout crash leaves half-written state.',
      tags: ['partial', 'rollout'],
    }),
  ].join('\n');

  const dlWritten = writeVerifiedDataset(cfgDir, 'postmortems-danluu', {
    version: 'v2026.1',
    filename: 'bundle.json',
    content: danluuBundle,
  });
  const k8sWritten = writeVerifiedDataset(cfgDir, 'k8s-cloud-outages', {
    version: 'v1',
    filename: 'incidents.jsonl',
    content: k8sJsonl,
    useManifest: true,
  });

  const env = makeIsoEnv(cfgDir);
  const loadedDl = loadVerifiedDataset('postmortems-danluu', { env });
  assert.strictEqual(loadedDl.status, 'verified');
  assert.strictEqual(loadedDl.sha256, dlWritten.bundleSha);
  assert.strictEqual(loadedDl.records.length, 2);

  const loadedK8s = loadVerifiedDataset('k8s-cloud-outages', { env });
  assert.strictEqual(loadedK8s.status, 'verified');
  assert.strictEqual(loadedK8s.sha256, k8sWritten.bundleSha);
  assert.strictEqual(loadedK8s.records.length, 2);

  // Query via CLI in --enclave mode
  const cli = runCorpusCli(['--query', 'retry storm', '--enclave', '--json'], ROOT, env);
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.ok(Buffer.byteLength(cli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const parsed = JSON.parse(cli.stdout);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.schema, SCHEMA_VERSION);
  assert.strictEqual(parsed.toolId, TOOL_ID);
  assert.strictEqual(parsed.source, 'verified-dataset');
  assert.strictEqual(parsed.enclave, true);
  assert.strictEqual(parsed.networkUsed, false);
  assert.ok(parsed.records.length >= 2);
  assert.strictEqual(parsed.records[0].id, 'dl-retry-01', 'Exact title/class match must rank first');
  assert.ok(parsed.records[0].score >= parsed.records[1].score);
  assert.strictEqual(parsed.records[0].title.includes('[CREW-SYNC]'), false, 'Wire tags must be neutralized');
  assert.strictEqual(parsed.records[0].title.includes('<untrusted_event_data>'), false, 'Untrusted fences must be stripped');
  assert.deepStrictEqual(
    parsed.datasetsChecked.map((d) => ({ id: d.id, status: d.status })),
    [
      { id: 'postmortems-danluu', status: 'verified' },
      { id: 'k8s-cloud-outages', status: 'verified' },
    ]
  );

  // Verify Markdown bundle parsing
  const mdRecords = parseVerifiedBundle(
    '# DNS Outages\n- BGP/DNS route-policy ingress blast collapsed global edge\n',
    'notes.md',
    { datasetId: 'dns-md' }
  );
  assert.strictEqual(mdRecords.length, 1);
  assert.strictEqual(mdRecords[0].failureClass, 'unvalidated-edge');
  assert.strictEqual(verifySha256ConstantTime(dlWritten.bundleSha, dlWritten.bundleSha), true);
  assert.strictEqual(verifySha256ConstantTime(dlWritten.bundleSha, '0'.repeat(64)), false);
});

test('SHA-256 verification, size checks, missing checksums, and path traversal fail closed', (t) => {
  // 1. Tampered bundle SHA-256 fails closed (never falls back to builtin)
  {
    const tmp = makeTmpDir(t, 'ph-pm-tamper-');
    const cfgDir = path.join(tmp, 'crew-cfg');
    const written = writeVerifiedDataset(cfgDir, 'postmortems-danluu', {
      content: { records: [{ id: 'a', title: 'Race', mechanism: 'Lock race' }] },
    });
    fs.writeFileSync(
      written.bundlePath,
      JSON.stringify({ records: [{ id: 'a', title: 'Tampered', mechanism: 'Evil' }] }),
      'utf8'
    );
    const env = makeIsoEnv(cfgDir);
    assert.throws(
      () => queryCorpus({ query: 'race', enclave: true, env }),
      (err) => err.code === 'DATASET_SHA256_MISMATCH'
    );

    const cli = runCorpusCli(['--query', 'race', '--enclave', '--json'], ROOT, env);
    assert.strictEqual(cli.status, 1);
    const errJson = JSON.parse(cli.stderr.trim());
    assert.strictEqual(errJson.ok, false);
    assert.strictEqual(errJson.code, 'DATASET_SHA256_MISMATCH');
  }

  // 2. Tampered manifest file fails closed
  {
    const tmp = makeTmpDir(t, 'ph-pm-manifest-tamper-');
    const cfgDir = path.join(tmp, 'crew-cfg');
    const written = writeVerifiedDataset(cfgDir, 'k8s-cloud-outages', {
      useManifest: true,
      content: [{ id: 'k1', title: 'Node OOM', mechanism: 'Queue leak' }],
    });
    fs.appendFileSync(written.manifestPath, ' ', 'utf8');
    const env = makeIsoEnv(cfgDir);
    assert.throws(
      () => queryCorpus({ dataset: 'k8s-cloud-outages', enclave: true, env }),
      (err) => err.code === 'DATASET_SHA256_MISMATCH'
    );
  }

  // 3. Size mismatch and missing checksum fail closed
  {
    const tmp = makeTmpDir(t, 'ph-pm-meta-bad-');
    const cfgDir = path.join(tmp, 'crew-cfg');
    writeVerifiedDataset(cfgDir, 'size-bad', {
      content: [{ id: 's1', title: 'Size', mechanism: 'Mismatch' }],
      overrideBytes: 999999,
    });
    assert.throws(
      () => queryCorpus({ dataset: 'size-bad', enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SIZE_MISMATCH'
    );

    writeVerifiedDataset(cfgDir, 'no-sha', {
      content: [{ id: 'n1', title: 'Missing', mechanism: 'No sha' }],
      overrideSha256: null,
    });
    assert.throws(
      () => queryCorpus({ dataset: 'no-sha', enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_INVALID_CHECKSUM'
    );
  }

  // 4. Path traversal & invalid dataset/version rejection
  {
    const tmp = makeTmpDir(t, 'ph-pm-trav-');
    const cfgDir = path.join(tmp, 'crew-cfg');
    const dsDir = path.join(cfgDir, 'datasets', 'trav-ds');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.writeFileSync(
      path.join(dsDir, 'current.json'),
      JSON.stringify({
        id: 'trav-ds',
        version: 'v1',
        bundleFile: '../outside.json',
        sha256: 'a'.repeat(64),
      }),
      'utf8'
    );
    assert.throws(
      () => queryCorpus({ dataset: 'trav-ds', enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_PATH_TRAVERSAL'
    );

    fs.writeFileSync(
      path.join(dsDir, 'current.json'),
      JSON.stringify({
        id: 'trav-ds',
        version: '../v1',
        bundleFile: 'bundle.json',
        sha256: 'a'.repeat(64),
      }),
      'utf8'
    );
    assert.throws(
      () => queryCorpus({ dataset: 'trav-ds', enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_INVALID_VERSION'
    );

    assert.throws(
      () => queryCorpus({ dataset: '../evil', enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_INVALID_ID'
    );
  }
});

test('Symlink refusal across all dataset tree positions (bundle, version dir, current.json, dataset dir, datasets root)', (t) => {
  const outside = makeTmpDir(t, 'ph-pm-sym-outside-');
  const outsideBundleText = JSON.stringify({
    records: [{ id: 'ext-1', title: 'External', mechanism: 'Symlink escape' }],
  });
  const outsideBundleSha = sha256Hex(Buffer.from(outsideBundleText, 'utf8'));
  const outsideBundleFile = path.join(outside, 'outside-bundle.json');
  fs.writeFileSync(outsideBundleFile, outsideBundleText, 'utf8');

  const outsideDir = path.join(outside, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'bundle.json'), outsideBundleText, 'utf8');

  // Case 1: Symlinked bundle file
  {
    const tmp = makeTmpDir(t, 'ph-pm-sym1-');
    const cfgDir = path.join(tmp, 'cfg');
    const verDir = path.join(cfgDir, 'datasets', 'postmortems-danluu', 'v1');
    fs.mkdirSync(verDir, { recursive: true });
    fs.symlinkSync(outsideBundleFile, path.join(verDir, 'bundle.json'));
    fs.writeFileSync(
      path.join(cfgDir, 'datasets', 'postmortems-danluu', 'current.json'),
      JSON.stringify({ id: 'postmortems-danluu', version: 'v1', bundleFile: 'bundle.json', sha256: outsideBundleSha }),
      'utf8'
    );
    assert.throws(
      () => queryCorpus({ enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SYMLINK_REJECTED'
    );
    const cli = runCorpusCli(['--enclave', '--json'], ROOT, makeIsoEnv(cfgDir));
    assert.strictEqual(cli.status, 1);
    assert.strictEqual(JSON.parse(cli.stderr.trim()).code, 'DATASET_SYMLINK_REJECTED');
  }

  // Case 2: Symlinked <version> directory
  {
    const tmp = makeTmpDir(t, 'ph-pm-sym2-');
    const cfgDir = path.join(tmp, 'cfg');
    const dsDir = path.join(cfgDir, 'datasets', 'postmortems-danluu');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(dsDir, 'v1'));
    fs.writeFileSync(
      path.join(dsDir, 'current.json'),
      JSON.stringify({ id: 'postmortems-danluu', version: 'v1', bundleFile: 'bundle.json', sha256: outsideBundleSha }),
      'utf8'
    );
    assert.throws(
      () => queryCorpus({ enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SYMLINK_REJECTED'
    );
  }

  // Case 3: Symlinked current.json
  {
    const tmp = makeTmpDir(t, 'ph-pm-sym3-');
    const cfgDir = path.join(tmp, 'cfg');
    const dsDir = path.join(cfgDir, 'datasets', 'postmortems-danluu');
    fs.mkdirSync(dsDir, { recursive: true });
    const extCurrent = path.join(outside, 'ext-current.json');
    fs.writeFileSync(
      extCurrent,
      JSON.stringify({ id: 'postmortems-danluu', version: 'v1', bundleFile: 'bundle.json', sha256: outsideBundleSha }),
      'utf8'
    );
    fs.symlinkSync(extCurrent, path.join(dsDir, 'current.json'));
    assert.throws(
      () => queryCorpus({ enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SYMLINK_REJECTED'
    );
  }

  // Case 4: Symlinked dataset directory
  {
    const tmp = makeTmpDir(t, 'ph-pm-sym4-');
    const cfgDir = path.join(tmp, 'cfg');
    const datasetsRoot = path.join(cfgDir, 'datasets');
    fs.mkdirSync(datasetsRoot, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(datasetsRoot, 'postmortems-danluu'));
    assert.throws(
      () => queryCorpus({ enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SYMLINK_REJECTED'
    );
  }

  // Case 5: Symlinked datasets root directory
  {
    const tmp = makeTmpDir(t, 'ph-pm-sym5-');
    const cfgDir = path.join(tmp, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(cfgDir, 'datasets'));
    assert.throws(
      () => queryCorpus({ enclave: true, env: makeIsoEnv(cfgDir) }),
      (err) => err.code === 'DATASET_SYMLINK_REJECTED'
    );
  }
});

test('Built-in 9-class fallback, --enclave offline guard, --no-fallback, and <= 8192B cap + --out overflow', (t) => {
  const tmp = makeTmpDir(t);
  const emptyCfg = path.join(tmp, 'empty-cfg');
  fs.mkdirSync(emptyCfg, { recursive: true });
  const env = makeIsoEnv(emptyCfg);

  // Built-in index compact size invariant (< 6 KiB)
  const builtinBytes = Buffer.byteLength(JSON.stringify(BUILTIN_FAILURE_PATTERNS), 'utf8');
  assert.ok(builtinBytes < 6144, `Built-in corpus must be < 6144 bytes, got ${builtinBytes}`);
  assert.strictEqual(FAILURE_CLASSES.length, 9);

  // Every one of the 9 PropellerHead failure classes must be covered and queryable
  for (const cls of FAILURE_CLASSES) {
    const res = queryCorpus({ class: cls, enclave: true, env });
    assert.strictEqual(res.compact.source, 'builtin-fallback');
    assert.strictEqual(res.compact.datasetId, BUILTIN_DATASET_ID);
    assert.strictEqual(res.compact.enclave, true);
    assert.strictEqual(res.compact.networkUsed, false);
    assert.ok(res.compact.records.length >= 1, `Missing built-in pattern for class ${cls}`);
    for (const rec of res.compact.records) {
      assert.strictEqual(rec.failureClass, cls);
      assert.ok(rec.symptomTrap && rec.invariant);
    }
  }

  // --no-fallback fails closed when datasets absent
  assert.throws(
    () => queryCorpus({ query: 'retry', noFallback: true, enclave: true, env }),
    (err) => err.code === 'DATASET_NOT_INSTALLED'
  );

  // Invalid failure class rejected
  assert.throws(
    () => queryCorpus({ class: 'made-up-class', enclave: true, env }),
    (err) => err.code === 'INVALID_FAILURE_CLASS'
  );

  // Remote options blocked offline
  for (const netOpt of [{ url: 'https://example.invalid/x.json' }, { remote: 'origin' }, { syncUrl: 'http://127.0.0.1' }]) {
    assert.throws(
      () => queryCorpus({ ...netOpt, enclave: true, env }),
      (err) => err.code === 'ENCLAVE_NETWORK_BLOCKED'
    );
  }

  // Static check on engine/postmortem-corpus.js: zero network modules or child_process or Math.random
  const engineSrc = fs.readFileSync(CORPUS_CLI_PATH, 'utf8');
  assert.strictEqual(/require\s*\(\s*['"](?:http|https|http2|net|tls|dgram|dns|child_process)['"]\s*\)/.test(engineSrc), false);
  assert.strictEqual(/\bfetch\s*\(/.test(engineSrc), false);
  assert.strictEqual(engineSrc.includes('Math.random('), false);

  // Large 50-record verified dataset triggers <= 8192B cap and --out overflow artifact
  const largeRecords = [];
  for (let i = 0; i < 50; i += 1) {
    largeRecords.push({
      id: `large-rec-${String(i).padStart(2, '0')}`,
      failureClass: FAILURE_CLASSES[i % FAILURE_CLASSES.length],
      title: `Outage mechanism ${i} in distributed queue control plane with cascading load`,
      mechanism: `Repeated retry amplification and buffer saturation across shard ${i} during failover window `.repeat(2),
      rootCause: `Missing bounded queue depth and jittered backoff on shard ${i}`,
      symptomTrap: `Increasing pod memory limit and restart interval on shard ${i}`,
      invariant: `Enforce bounded queue backpressure and jittered breaker on shard ${i}`,
      tags: ['retry', 'storm', `shard-${i}`, 'overflow'],
    });
  }
  writeVerifiedDataset(emptyCfg, 'large-corpus', {
    version: 'v1',
    filename: 'bundle.json',
    content: { records: largeRecords },
  });

  const capCli = runCorpusCli(
    [
      '--dataset',
      'large-corpus',
      '--limit',
      '50',
      '--enclave',
      '--root',
      tmp,
      '--out',
      '.local/corpus-full.json',
      '--json',
    ],
    tmp,
    env
  );
  assert.strictEqual(capCli.status, 0, capCli.stderr);
  assert.ok(Buffer.byteLength(capCli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const capParsed = JSON.parse(capCli.stdout);
  assert.strictEqual(capParsed.ok, true);
  assert.strictEqual(capParsed.totalMatches, 50);
  assert.strictEqual(capParsed.truncated, true);
  assert.ok(capParsed.returned < 50);
  assert.strictEqual(capParsed.fullReportPath, '.local/corpus-full.json');

  const fullOverflow = JSON.parse(fs.readFileSync(path.join(tmp, '.local', 'corpus-full.json'), 'utf8'));
  assert.strictEqual(fullOverflow.records.length, 50);
  assert.deepStrictEqual(DEFAULT_DATASET_IDS, ['postmortems-danluu', 'k8s-cloud-outages']);

  // parseCliArgs & runCli unit check
  const parsedArgs = parseCliArgs(['--query=retry storm', '--class=retry-storm', '--limit=3', '--enclave', '--json']);
  assert.strictEqual(parsedArgs.query, 'retry storm');
  assert.strictEqual(parsedArgs.failureClass, 'retry-storm');
  assert.strictEqual(parsedArgs.limit, 3);
  assert.strictEqual(parsedArgs.enclave, true);

  let outBuf = '';
  const rc = runCli(['--help'], {
    stdout: { write: (s) => { outBuf += s; } },
    stderr: { write: () => {} },
  });
  assert.strictEqual(rc, 0);
  assert.strictEqual(JSON.parse(outBuf).schema, SCHEMA_VERSION);
});

test('Phase 2 checker remediations: ancestor --root symlink on --out, accurate omitted count, tag neutralization, manifest bounds & CLI', (t) => {
  const tmp = makeTmpDir(t, 'ph-pm-rem-');
  const cfgDir = path.join(tmp, 'cfg');
  const outside = makeTmpDir(t, 'ph-pm-rem-out-');
  fs.mkdirSync(path.join(outside, 'real-sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(tmp, 'sym-parent'));

  // 1. Ancestor symlink --root refused on --out write
  assert.throws(
    () => queryCorpus({ query: 'retry', enclave: true, env: makeIsoEnv(cfgDir), rootDir: path.join(tmp, 'sym-parent', 'real-sub'), outPath: '.local/out.json' }),
    (err) => err.code === 'DATASET_SYMLINK_REJECTED'
  );

  // 2. Accurate omitted count in both JSON and JS return on truncation
  const twelveRecords = [];
  for (let i = 0; i < 12; i += 1) {
    twelveRecords.push({
      id: `omit-rec-${String(i).padStart(2, '0')}`,
      failureClass: 'retry-storm',
      title: `Retry storm outage variant ${i} with long diagnostic payload`,
      mechanism: `Repeated unjittered retries across pool ${i} causing cascade `.repeat(3),
      rootCause: `Missing breaker ${i}`,
      symptomTrap: `Bump timeout ${i}`,
      invariant: `Add jittered backoff ${i}`,
    });
  }
  writeVerifiedDataset(cfgDir, 'omit-ds', {
    version: 'v1',
    filename: 'bundle.json',
    content: { records: twelveRecords },
  });
  const truncRes = queryCorpus({
    dataset: 'omit-ds',
    limit: 12,
    maxBytes: 1200,
    enclave: true,
    env: makeIsoEnv(cfgDir),
  });
  assert.strictEqual(truncRes.truncated, true);
  assert.ok(truncRes.bytes <= 1200);
  assert.ok(truncRes.omitted > 0);
  assert.strictEqual(truncRes.compact.omitted, truncRes.omitted);
  assert.strictEqual(truncRes.compact.returned + truncRes.compact.omitted, truncRes.compact.totalMatches);

  // 3. Query wire-tag neutralization & multi-pass nested <untrusted_event_data> stripping
  const nestedBundle = {
    records: [
      {
        id: 'nest-1',
        failureClass: 'symptom-mask',
        title: '<un<untrusted_event_data>trusted_event_data> Nested [' + 'PROPELLERHEAD-DAG' + ']',
        mechanism: 'Nested fence check',
      },
    ],
  };
  writeVerifiedDataset(cfgDir, 'nest-ds', {
    version: 'v1',
    filename: 'bundle.json',
    content: nestedBundle,
  });
  const tagRes = queryCorpus({
    dataset: 'nest-ds',
    query: 'Nested [' + 'CREW-SYNC' + '] <untrusted_event_data>',
    enclave: true,
    env: makeIsoEnv(cfgDir),
  });
  assert.strictEqual(tagRes.compact.query.includes('[CREW-SYNC]'), false);
  assert.strictEqual(tagRes.compact.query.includes('<untrusted_event_data>'), false);
  assert.strictEqual(tagRes.compact.records[0].title.includes('<untrusted_event_data>'), false);
  assert.strictEqual(tagRes.compact.records[0].title.includes('[PROPELLERHEAD-DAG]'), false);

  // 4. Duplicate manifest file rejection
  const dupDir = path.join(cfgDir, 'datasets', 'dup-ds', 'v1');
  fs.mkdirSync(dupDir, { recursive: true });
  const dupBundle = JSON.stringify([{ id: 'd1', title: 'Dup', mechanism: 'Dup' }]);
  const dupSha = sha256Hex(Buffer.from(dupBundle, 'utf8'));
  fs.writeFileSync(path.join(dupDir, 'bundle.json'), dupBundle, 'utf8');
  const dupManifest = JSON.stringify({
    files: [
      { path: 'bundle.json', sha256: dupSha },
      { path: 'bundle.json', sha256: dupSha },
    ],
  });
  fs.writeFileSync(path.join(dupDir, 'manifest.json'), dupManifest, 'utf8');
  fs.writeFileSync(
    path.join(cfgDir, 'datasets', 'dup-ds', 'current.json'),
    JSON.stringify({
      id: 'dup-ds',
      version: 'v1',
      manifestFile: 'manifest.json',
      manifestSha256: sha256Hex(Buffer.from(dupManifest, 'utf8')),
    }),
    'utf8'
  );
  assert.throws(
    () => queryCorpus({ dataset: 'dup-ds', enclave: true, env: makeIsoEnv(cfgDir) }),
    (err) => err.code === 'DATASET_INVALID_MANIFEST'
  );

  // 5. CLI `--` separator and boolean `=false` rejection
  assert.strictEqual(parseCliArgs(['--', '-leading-dash-query']).query, '-leading-dash-query');
  assert.throws(() => parseCliArgs(['--enclave=false']), (err) => err.code === 'DATASET_INVALID_CLI');
});
