'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIAGRAM_LINT_PATH = path.join(ROOT, 'engine', 'diagram-lint.js');

const { MAX_OUTPUT_BYTES } = require('../engine/compact');
const {
  SCHEMA_VERSION,
  detectFormat,
  extractMarkdownBlocks,
  validateMermaid,
  validateD2,
  lintDiagramFile,
  lintDiagrams,
  parseCliArgs,
  runCli,
} = require('../engine/diagram-lint');

function makeTmpDir(t, prefix = 'ph-diagram-lint-') {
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

function runDiagramLintCli(args, cwd = ROOT, env = process.env) {
  return spawnSync(process.execPath, [DIAGRAM_LINT_PATH, ...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
    env,
  });
}

test('Mermaid: validates supported headers, quoted labels, subgraphs, sequence blocks, and ER cardinality', () => {
  const validFlow = [
    '---',
    'title: Gateway Flow',
    '---',
    '%%{init: {"theme": "neutral"}}%%',
    'flowchart TD',
    '  %% Ingress edge',
    '  subgraph ingress ["Ingress (Edge)"]',
    '    A["Gateway (ext) [v2]"] --> B{"Router"}',
    '    B --> C(["Worker (pool)"])',
    '  end',
  ].join('\n');
  const flowRes = validateMermaid(validFlow);
  assert.strictEqual(flowRes.valid, true, JSON.stringify(flowRes.errors));
  assert.strictEqual(flowRes.diagramType, 'flowchart');
  assert.strictEqual(flowRes.direction, 'TD');

  const validSeq = [
    'sequenceDiagram',
    '  participant C as Client',
    '  participant S as Server',
    '  loop Retry Window',
    '    alt Healthy',
    '      C->>S: GET /status',
    '    else Degraded',
    '      C->>S: GET /health',
    '    end',
    '  end',
  ].join('\n');
  const seqRes = validateMermaid(validSeq);
  assert.strictEqual(seqRes.valid, true, JSON.stringify(seqRes.errors));
  assert.strictEqual(seqRes.diagramType, 'sequenceDiagram');

  const validState = [
    'stateDiagram-v2',
    '  state Active {',
    '    [*] --> Running',
    '    Running --> [*]',
    '  }',
  ].join('\n');
  assert.strictEqual(validateMermaid(validState).valid, true);

  const validClass = [
    'classDiagram',
    '  class DagNode {',
    '    +string id',
    '    +run()',
    '  }',
  ].join('\n');
  assert.strictEqual(validateMermaid(validClass).valid, true);

  const validEr = [
    'erDiagram',
    '  USER ||--o{ ORDER : places',
    '  USER {',
    '    string id PK',
    '  }',
  ].join('\n');
  const erRes = validateMermaid(validEr);
  assert.strictEqual(erRes.valid, true, JSON.stringify(erRes.errors));
});

test('Mermaid: rejects unclosed subgraph/sequence blocks, unquoted ()/[], unsafe HTML, bad headers, quotes & brackets', () => {
  const unclosedSubgraph = validateMermaid('flowchart LR\n  subgraph core\n    A --> B\n');
  assert.strictEqual(unclosedSubgraph.valid, false);
  assert.ok(unclosedSubgraph.errors.some((e) => e.code === 'MERMAID_UNCLOSED_BLOCK'));

  const unmatchedEnd = validateMermaid('flowchart LR\n  A --> B\n  end\n');
  assert.strictEqual(unmatchedEnd.valid, false);
  assert.ok(unmatchedEnd.errors.some((e) => e.code === 'MERMAID_UNMATCHED_END'));

  const unclosedSeq = validateMermaid('sequenceDiagram\n  alt Ok\n    A->>B: ping\n');
  assert.strictEqual(unclosedSeq.valid, false);
  assert.ok(unclosedSeq.errors.some((e) => e.code === 'MERMAID_UNCLOSED_BLOCK'));

  const strayElse = validateMermaid('sequenceDiagram\n  else Bad\n    A->>B: ping\n');
  assert.strictEqual(strayElse.valid, false);
  assert.ok(strayElse.errors.some((e) => e.code === 'MERMAID_UNMATCHED_END'));

  const unquotedParens = validateMermaid('flowchart TD\n  A[Gateway (ext)] --> B[OK]\n');
  assert.strictEqual(unquotedParens.valid, false);
  assert.ok(unquotedParens.errors.some((e) => e.code === 'MERMAID_UNQUOTED_SPECIAL_CHARS'));

  const unquotedBrackets = validateMermaid('flowchart TD\n  A[Items [0]] --> B["Items [1]"]\n');
  assert.strictEqual(unquotedBrackets.valid, false);
  assert.ok(unquotedBrackets.errors.some((e) => e.code === 'MERMAID_UNQUOTED_SPECIAL_CHARS'));

  for (const vector of [
    'flowchart TD\n  A["<script>alert(1)</script>"] --> B',
    'flowchart TD\n  A["<iframe src=x>"] --> B',
    'flowchart TD\n  A["<img onload=alert(1)>"] --> B',
    'flowchart TD\n  click A "javascript:alert(1)"',
  ]) {
    const res = validateMermaid(vector);
    assert.strictEqual(res.valid, false, `Expected unsafe HTML rejection for: ${vector}`);
    assert.ok(res.errors.some((e) => e.code === 'MERMAID_UNSAFE_HTML'));
  }

  assert.ok(validateMermaid('unknownChart\n  A --> B').errors.some((e) => e.code === 'MERMAID_UNKNOWN_HEADER'));
  assert.ok(validateMermaid('flowchart XX\n  A --> B').errors.some((e) => e.code === 'MERMAID_INVALID_DIRECTION'));
  assert.ok(validateMermaid('   \n%% comment only\n').errors.some((e) => e.code === 'MERMAID_EMPTY'));
  assert.ok(validateMermaid('flowchart TD\n  A["unclosed] --> B').errors.some((e) => e.code === 'MERMAID_UNCLOSED_QUOTE'));
  assert.ok(validateMermaid('flowchart TD\n  A[unclosed --> B').errors.some((e) => e.code === 'MERMAID_UNBALANCED_BRACKET'));
});

test('D2: validates valid diagrams, rejects unclosed braces, bad operators, missing endpoints, empty labels, and quotes', () => {
  const validD2 = [
    '# Architecture topology',
    'direction: right',
    'edge: "Edge Proxy" {',
    '  api-gateway -> auth-svc: "verify JWT"',
    '  auth-svc <-> session-db: \'sync\'',
    '  worker <- queue',
    '  cache -- monitor',
    '}',
    'notes: |md',
    '  Multi-line block label',
    '|',
  ].join('\n');
  const validRes = validateD2(validD2, { noCli: true });
  assert.strictEqual(validRes.valid, true, JSON.stringify(validRes.errors));
  assert.deepStrictEqual(validRes.cliCheck, {
    tool: 'd2',
    ran: false,
    skippedReason: 'no-cli',
  });

  const unclosedBrace = validateD2('cluster {\n  a -> b\n', { noCli: true });
  assert.strictEqual(unclosedBrace.valid, false);
  assert.ok(unclosedBrace.errors.some((e) => e.code === 'D2_UNCLOSED_BRACE'));

  const unmatchedBrace = validateD2('a -> b\n}\n', { noCli: true });
  assert.strictEqual(unmatchedBrace.valid, false);
  assert.ok(unmatchedBrace.errors.some((e) => e.code === 'D2_UNMATCHED_BRACE'));

  for (const badOp of ['a => b', 'a ---> b', 'a >> b']) {
    const res = validateD2(badOp, { noCli: true });
    assert.strictEqual(res.valid, false, `Expected bad operator failure for ${badOp}`);
    assert.ok(res.errors.some((e) => e.code === 'D2_INVALID_OPERATOR'));
  }

  for (const missingEp of ['a ->', '-> b']) {
    const res = validateD2(missingEp, { noCli: true });
    assert.strictEqual(res.valid, false, `Expected missing endpoint failure for ${missingEp}`);
    assert.ok(res.errors.some((e) => e.code === 'D2_MISSING_ENDPOINT'));
  }

  for (const emptyLabel of ['a:', 'a: ""', "a: ''", 'note: |md |']) {
    const res = validateD2(emptyLabel, { noCli: true });
    assert.strictEqual(res.valid, false, `Expected empty label failure for ${emptyLabel}`);
    assert.ok(res.errors.some((e) => e.code === 'D2_EMPTY_LABEL'));
  }

  assert.ok(validateD2('a: "unclosed', { noCli: true }).errors.some((e) => e.code === 'D2_UNCLOSED_QUOTE'));
  assert.ok(validateD2('# comment only\n').errors.some((e) => e.code === 'D2_EMPTY'));
});

test('D2 CLI wiring: --no-cli skips binary, while enabled mode scrubs env and executes d2 fmt --check -', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmpDir(t, 'ph-d2-cli-');
  const binDir = path.join(tmp, 'bin');
  const logFile = path.join(tmp, 'd2-invoked.json');
  fs.mkdirSync(binDir, { recursive: true });

  const fakeD2 = path.join(binDir, 'd2');
  fs.writeFileSync(
    fakeD2,
    [
      `#!${process.execPath}`,
      '"use strict";',
      'const fs = require("fs");',
      'const stdinData = fs.readFileSync(0, "utf8");',
      'const record = {',
      '  argv: process.argv.slice(2),',
      '  stdin: stdinData,',
      '  scrubbed: {',
      '    NODE_OPTIONS: process.env.NODE_OPTIONS || null,',
      '    LD_PRELOAD: process.env.LD_PRELOAD || null,',
      '    DYLD_INSERT_LIBRARIES: process.env.DYLD_INSERT_LIBRARIES || null,',
      '    BASH_ENV: process.env.BASH_ENV || null,',
      '  },',
      '};',
      `fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(record), "utf8");`,
      'if (stdinData.includes("TRIGGER_CLI_SYNTAX_ERR")) {',
      '  process.stderr.write("err: syntax error near arrow\\n");',
      '  process.exit(1);',
      '}',
      'process.exit(0);',
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.chmodSync(fakeD2, 0o755);

  const poisonedEnv = {
    PATH: binDir,
    NODE_OPTIONS: '--require=/evil.js',
    LD_PRELOAD: '/evil/lib.so',
    DYLD_INSERT_LIBRARIES: '/evil/lib.dylib',
    BASH_ENV: '/evil/bash_env',
  };

  const skipped = validateD2('a -> b\n', { noCli: true, env: poisonedEnv });
  assert.strictEqual(skipped.valid, true);
  assert.strictEqual(skipped.cliCheck.ran, false);
  assert.strictEqual(skipped.cliCheck.skippedReason, 'no-cli');
  assert.strictEqual(fs.existsSync(logFile), false, '--no-cli must not invoke d2 binary');

  const ranOk = validateD2('a -> b\n', { noCli: false, env: poisonedEnv });
  assert.strictEqual(ranOk.valid, true);
  assert.strictEqual(ranOk.cliCheck.ran, true);
  assert.strictEqual(ranOk.cliCheck.ok, true);
  const recorded = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.deepStrictEqual(recorded.argv, ['fmt', '--check', '-']);
  assert.strictEqual(recorded.stdin, 'a -> b\n');
  assert.deepStrictEqual(recorded.scrubbed, {
    NODE_OPTIONS: null,
    LD_PRELOAD: null,
    DYLD_INSERT_LIBRARIES: null,
    BASH_ENV: null,
  });

  const cliErr = validateD2('TRIGGER_CLI_SYNTAX_ERR -> b\n', { noCli: false, env: poisonedEnv });
  assert.strictEqual(cliErr.valid, false);
  assert.ok(cliErr.errors.some((e) => e.code === 'D2_CLI_ERROR'));
});

test('Markdown fenced-block extraction, nested fence isolation, line offsets, and standalone files', (t) => {
  const md = [
    '# System Diagrams',
    '',
    '````markdown',
    '```mermaid',
    'flowchart XX',
    '  this is inside an outer markdown example and must be ignored',
    '```',
    '````',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '~~~d2',
    'api => db',
    '~~~',
    '',
    '```mmd',
    'sequenceDiagram',
    '  loop Retry',
    '    A->>B: ping',
    '```',
  ].join('\n');

  const extracted = extractMarkdownBlocks(md);
  assert.strictEqual(extracted.errors.length, 0);
  assert.strictEqual(extracted.blocks.length, 3);
  assert.deepStrictEqual(
    extracted.blocks.map((b) => b.kind),
    ['mermaid', 'd2', 'mermaid']
  );

  const unclosedFence = extractMarkdownBlocks('# Broken\n```mermaid\nflowchart TD\n  A --> B\n');
  assert.strictEqual(unclosedFence.blocks.length, 0);
  assert.strictEqual(unclosedFence.errors.length, 1);
  assert.strictEqual(unclosedFence.errors[0].code, 'UNCLOSED_FENCE');

  const tmp = makeTmpDir(t);
  writeFiles(tmp, {
    'docs/arch.md': md,
    'diagrams/flow.mmd': 'flowchart TD\n  A["Edge"] --> B["Core"]\n',
    'diagrams/mesh.d2': 'edge -> core: "RPC"\n',
  });

  const mdReport = lintDiagramFile('docs/arch.md', { rootDir: tmp, noCli: true });
  assert.strictEqual(mdReport.format, 'markdown');
  assert.strictEqual(mdReport.blocksChecked, 3);
  assert.strictEqual(mdReport.valid, false);
  const d2Err = mdReport.errors.find((e) => e.code === 'D2_INVALID_OPERATOR');
  assert.ok(d2Err);
  assert.strictEqual(d2Err.line, 16, 'D2 error line must map to Markdown line number');
  const mmdErr = mdReport.errors.find((e) => e.code === 'MERMAID_UNCLOSED_BLOCK');
  assert.ok(mmdErr);
  assert.strictEqual(mmdErr.line, 21, 'Mermaid error line must map to Markdown line number');

  assert.strictEqual(detectFormat('diagrams/flow.mmd'), 'mermaid');
  assert.strictEqual(detectFormat('diagrams/mesh.d2'), 'd2');
  assert.strictEqual(lintDiagramFile('diagrams/flow.mmd', { rootDir: tmp, noCli: true }).valid, true);
  assert.strictEqual(lintDiagramFile('diagrams/mesh.d2', { rootDir: tmp, noCli: true }).valid, true);

  const forced = lintDiagramFile('diagrams/flow.mmd', { rootDir: tmp, format: 'mermaid', noCli: true });
  assert.strictEqual(forced.format, 'mermaid');
  assert.strictEqual(forced.valid, true);
});

test('Symlink refusal, static security checks, CLI exit codes, <= 8192B cap & --out overflow artifact', (t) => {
  const tmp = makeTmpDir(t);
  const outsideDir = makeTmpDir(t, 'ph-diagram-outside-');
  writeFiles(tmp, {
    'valid.mmd': 'flowchart TD\n  A["Clean"] --> B["Node"]\n',
    'real-dir/inner.mmd': 'flowchart LR\n  X --> Y\n',
  });
  writeFiles(outsideDir, {
    'secret.mmd': 'flowchart TD\n  S --> T\n',
  });

  // Direct symlink refusal
  const symFile = path.join(tmp, 'link.mmd');
  fs.symlinkSync(path.join(outsideDir, 'secret.mmd'), symFile);
  assert.throws(
    () => lintDiagramFile('link.mmd', { rootDir: tmp, noCli: true }),
    /symlink/i
  );

  // Ancestor symlink refusal
  const symDir = path.join(tmp, 'link-dir');
  fs.symlinkSync(path.join(tmp, 'real-dir'), symDir);
  assert.throws(
    () => lintDiagramFile('link-dir/inner.mmd', { rootDir: tmp, noCli: true }),
    /symlink/i
  );

  // CLI refusal on symlink exits 1 with structured stderr JSON
  const symCli = runDiagramLintCli(['link.mmd', '--no-cli', '--root', tmp, '--json'], tmp);
  assert.strictEqual(symCli.status, 1);
  const symErr = JSON.parse(symCli.stderr.trim());
  assert.strictEqual(symErr.ok, false);
  assert.strictEqual(symErr.schema, SCHEMA_VERSION);

  // CLI exit 0 on valid diagram and <= 8192 bytes
  const okCli = runDiagramLintCli(['valid.mmd', '--no-cli', '--root', tmp, '--json'], tmp);
  assert.strictEqual(okCli.status, 0, okCli.stderr);
  assert.ok(Buffer.byteLength(okCli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const okParsed = JSON.parse(okCli.stdout);
  assert.strictEqual(okParsed.summary.valid, true);

  // Large broken Markdown (> 120 blocks) triggers <= 8192B compaction + --out overflow artifact
  const manyBlocks = [];
  for (let i = 0; i < 125; i += 1) {
    manyBlocks.push('```mermaid\nflowchart TD\n  subgraph sg_' + i + '\n    N' + i + '[Label (unquoted)] --> M' + i + '\n```');
  }
  writeFiles(tmp, { 'many-broken.md': manyBlocks.join('\n\n') });

  const capResult = lintDiagrams({
    paths: ['many-broken.md'],
    rootDir: tmp,
    noCli: true,
    outPath: '.local/diagram-full.json',
  });
  assert.ok(capResult.rawReport.errors.length >= 250);
  assert.ok(capResult.bytes <= MAX_OUTPUT_BYTES, `Expected <= ${MAX_OUTPUT_BYTES}, got ${capResult.bytes}`);
  assert.strictEqual(capResult.truncated, true);
  assert.strictEqual(capResult.fullReportPath, '.local/diagram-full.json');

  const capCli = runDiagramLintCli(
    ['many-broken.md', '--no-cli', '--root', tmp, '--out', '.local/cli-diagram-full.json', '--json'],
    tmp
  );
  assert.strictEqual(capCli.status, 1, 'Invalid diagrams must exit 1');
  assert.ok(Buffer.byteLength(capCli.stdout, 'utf8') <= MAX_OUTPUT_BYTES);
  const cliParsed = JSON.parse(capCli.stdout);
  assert.strictEqual(cliParsed.ok, true);
  assert.strictEqual(cliParsed.summary.valid, false);
  assert.strictEqual(cliParsed.truncated, true);
  assert.strictEqual(cliParsed.fullReportPath, '.local/cli-diagram-full.json');

  const overflowFull = JSON.parse(fs.readFileSync(path.join(tmp, '.local', 'cli-diagram-full.json'), 'utf8'));
  assert.ok(overflowFull.errors.length >= 250);

  // parseCliArgs and runCli unit check
  const parsedArgs = parseCliArgs(['valid.mmd', '--format=mermaid', '--no-cli', '--enclave', '--json']);
  assert.deepStrictEqual(parsedArgs.paths, ['valid.mmd']);
  assert.strictEqual(parsedArgs.format, 'mermaid');
  assert.strictEqual(parsedArgs.noCli, true);
  assert.strictEqual(parsedArgs.enclave, true);

  let outBuf = '';
  let errBuf = '';
  const rc = runCli(['--help'], {
    stdout: { write: (s) => { outBuf += s; } },
    stderr: { write: (s) => { errBuf += s; } },
  });
  assert.strictEqual(rc, 0);
  assert.strictEqual(errBuf, '');
  assert.strictEqual(JSON.parse(outBuf).schema, SCHEMA_VERSION);

  // Static security check on engine/diagram-lint.js
  const engineSrc = fs.readFileSync(DIAGRAM_LINT_PATH, 'utf8');
  assert.strictEqual(/shell\s*:\s*true/.test(engineSrc), false);
  assert.strictEqual(engineSrc.includes('Math.random('), false);
});

test('Phase 2 checker remediations: ancestor --root symlink, Mermaid/D2 XSS, benign only=/sequence text, trapezoids & D2 multi-line', (t) => {
  const tmp = makeTmpDir(t, 'ph-diag-rem-');
  const outside = makeTmpDir(t, 'ph-diag-rem-out-');
  writeFiles(outside, {
    'real-sub/secret.mmd': 'flowchart TD\n  A --> B\n',
  });
  fs.symlinkSync(outside, path.join(tmp, 'sym-parent'));

  // 1. Ancestor symlink of --root must be refused on reads and --out writes
  assert.throws(
    () => lintDiagramFile('secret.mmd', { rootDir: path.join(tmp, 'sym-parent', 'real-sub'), noCli: true }),
    /symlink/i
  );
  writeFiles(tmp, { 'ok.mmd': 'flowchart TD\n  A --> B\n' });
  assert.throws(
    () => lintDiagrams({ paths: ['ok.mmd'], rootDir: path.join(tmp, 'sym-parent', 'real-sub'), noCli: true }),
    /symlink/i
  );
  const { writeOverflowArtifact } = require('../engine/compact');
  assert.throws(
    () => writeOverflowArtifact('.local/out.json', { ok: true }, path.join(tmp, 'sym-parent', 'real-sub')),
    /symlink/i
  );

  // 2. Mermaid frontmatter, directive, entity-encoded, data:text/html, <svg>, and D2 XSS rejected
  for (const vec of [
    '---\ntitle: "<script>alert(1)</script>"\n---\nflowchart TD\n  A --> B\n',
    '%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A --> B\n',
    '%%{init: {"x": "<script>alert(1)</script>"}}%%\nflowchart TD\n  A --> B\n',
    'flowchart TD\n  click A "&#106;avascript:alert(1)"\n',
    'flowchart TD\n  click A "data:text/html;base64,PHNjcmlwdD4="\n',
    'flowchart TD\n  A["<svg onload=alert(1)>"] --> B\n',
  ]) {
    const res = validateMermaid(vec);
    assert.strictEqual(res.valid, false, `Expected Mermaid HTML/XSS rejection for: ${vec}`);
    assert.ok(res.errors.some((e) => e.code === 'MERMAID_UNSAFE_HTML'));
  }

  for (const d2Xss of [
    'a: "<script>alert(1)</script>"\n',
    'a.link: "javascript:alert(1)"\n',
    'note: |md\n  <iframe src=x></iframe>\n|\n',
  ]) {
    const res = validateD2(d2Xss, { noCli: true });
    assert.strictEqual(res.valid, false, `Expected D2 HTML/XSS rejection for: ${d2Xss}`);
    assert.ok(res.errors.some((e) => e.code === 'D2_UNSAFE_HTML'));
  }

  // 3. Benign only=/online=, sequence free-text brackets, edge labels, graph & stateDiagram v1 headers pass
  assert.strictEqual(validateMermaid('sequenceDiagram\n  C->>S: GET /users?only=active\n  A->>B: Step 1) Check auth :)\n').valid, true);
  assert.strictEqual(validateMermaid('flowchart TD\n  A["online=true"] -->|fn(a[0])| B\n').valid, true);
  assert.strictEqual(validateMermaid('graph LR\n  A --> B\n').diagramType, 'graph');
  assert.strictEqual(validateMermaid('stateDiagram\n  [*] --> Idle\n').valid, true);

  // 4. Trapezoid shapes and multi-shape fallback detect unquoted ()/[]
  const trapErr = validateMermaid('flowchart TD\n  A[/Trapezoid (v1)\\] --> B\n');
  assert.strictEqual(trapErr.valid, false);
  assert.ok(trapErr.errors.some((e) => e.code === 'MERMAID_UNQUOTED_SPECIAL_CHARS'));

  const fallbackErr = validateMermaid('flowchart TD\n  A[(foo) bar] --> B\n');
  assert.strictEqual(fallbackErr.valid, false);
  assert.ok(fallbackErr.errors.some((e) => e.code === 'MERMAID_UNQUOTED_SPECIAL_CHARS'));

  // 5. D2 multi-line arrays, raw single quotes, and invalid operator before block string
  const d2Multi = validateD2("a.class: [\n  primary\n]\np: 'C:\\temp\\'\n", { noCli: true });
  assert.strictEqual(d2Multi.valid, true, JSON.stringify(d2Multi.errors));

  const d2PreBlockErr = validateD2('a => b: |md\n  hello\n|\n', { noCli: true });
  assert.strictEqual(d2PreBlockErr.valid, false);
  assert.ok(d2PreBlockErr.errors.some((e) => e.code === 'D2_INVALID_OPERATOR'));

  // 6. Wire-tag neutralization on Mermaid unknown header & boolean CLI =false rejection
  const wireRes = validateMermaid('[' + 'CREW-SYNC' + ']\n  A --> B\n');
  assert.strictEqual(wireRes.errors[0].message.includes('[CREW-SYNC]'), false);
  assert.throws(() => parseCliArgs(['ok.mmd', '--no-cli=false']), /Boolean flag/);
});

test('Mermaid and D2: advanced diagram constructs pass with 0 errors', () => {
  const advancedMermaidFlow = [
    'flowchart LR',
    '  classDef hot fill:#fee,stroke:#c00',
    '  subgraph outer ["Outer Zone"]',
    '    direction TB',
    '    subgraph inner ["Inner Zone"]',
    '      A[Rect] --> B(Round)',
    '      B -.-> C(["Stadium (v2)"])',
    '      C ==> D[[Subroutine]]',
    '      D <--> E[(Database)]',
    '    end',
    '    E --> F((Circle)) & G(((Stop)))',
    '    F --> H{Decide} --> I{{Hexagon}}',
    '    I --> J>Flag] --> K[/Parallelogram/]',
    '    K --> L[\\Alt Par\\] --> M[/Trapezoid\\]',
    '    M --> N[\\Inv Trap/]:::hot',
    '  end',
    '  class A,B hot',
    '  style C stroke:#333',
    '  linkStyle 0 stroke:#0a0',
    '  click A "https://example.com/runbook" "Runbook" _blank',
    '  click B href "/docs/flow"',
    '  click C "mailto:ops@example.com"',
  ].join('\n');
  const flowRes = validateMermaid(advancedMermaidFlow);
  assert.strictEqual(flowRes.valid, true, JSON.stringify(flowRes.errors));

  const advancedSeq = [
    'sequenceDiagram',
    '  autonumber',
    '  actor U as User',
    '  box Internal Core',
    '    participant G as Gateway',
    '    participant S as Service',
    '  end',
    '  U->>+G: POST /order',
    '  par Auth & Stock',
    '    G->>S: verify()',
    '  and',
    '    G->>S: reserve()',
    '  end',
    '  critical Commit Tx',
    '    S-->>G: committed',
    '  option Timeout',
    '    G-->>U: 504',
    '  end',
    '  rect rgb(240, 240, 255)',
    '    opt Audit',
    '      Note over G,S: Recorded',
    '    end',
    '    break Aborted',
    '      G-->>-U: 499',
    '    end',
    '  end',
  ].join('\n');
  assert.strictEqual(validateMermaid(advancedSeq).valid, true);

  const advancedState = [
    'stateDiagram-v2',
    '  state fork_state <<fork>>',
    '  state join_state <<join>>',
    '  state Composite {',
    '    [*] --> SubA',
    '    SubA --> SubB : next',
    '    SubB --> [*]',
    '  }',
    '  [*] --> fork_state',
    '  fork_state --> Composite',
    '  Composite --> join_state',
    '  join_state --> [*]',
  ].join('\n');
  assert.strictEqual(validateMermaid(advancedState).valid, true);

  const advancedClass = [
    'classDiagram',
    '  namespace Billing {',
    '    class Ledger~Entry~ {',
    '      +List~Entry~ entries',
    '      +append(Entry e) bool',
    '    }',
    '    class Invoice {',
    '      +string id',
    '    }',
    '  }',
    '  Ledger "1" *-- "many" Invoice : tracks',
  ].join('\n');
  assert.strictEqual(validateMermaid(advancedClass).valid, true);

  const advancedEr = [
    'erDiagram',
    '  CUSTOMER ||--o{ ORDER : places',
    '  ORDER }|--|{ LINE_ITEM : contains',
    '  PRODUCT }o..o{ LINE_ITEM : referenced_by',
    '  ORDER {',
    '    string id PK',
    '    string customer_id FK',
    '    string code UK',
    '  }',
  ].join('\n');
  assert.strictEqual(validateMermaid(advancedEr).valid, true);

  const advancedD2 = [
    'vars: {',
    '  primary: "#1a2b3c"',
    '}',
    'classes: {',
    '  critical: {',
    '    style.stroke: ${primary}',
    '    tags: [',
    '      tier1',
    '      prod',
    '    ]',
    '  }',
    '}',
    'grid-rows: 2',
    'grid-columns: 2',
    'platform: {',
    '  users: {',
    '    shape: sql_table',
    '    id: int {constraint: primary_key}',
    '    email: varchar {constraint: unique}',
    '  }',
    '  service: {',
    '    shape: class',
    '    +handle(req Request): Response',
    '  }',
    '  users -> service -> audit: "emit"',
    '}',
    '(platform.users -> platform.service)[0].style.stroke: red',
    'platform.service.link: "https://docs.example.com/service"',
    'flow: {',
    '  shape: sequence_diagram',
    '  client -> gateway: "GET /v1"',
    '  gateway -> client: "200 OK"',
    '}',
    'spec: ||md',
    '  | Key | Value |',
    '  | --- | ----- |',
    '  | SLA | 99.9% |',
    '||',
    'snippet: |ts',
    '  export const ok = (x: number) => x > 0;',
    '|',
    'layers: {',
    '  failover: {',
    '    platform.service.class: critical',
    '  }',
    '}',
    'scenarios: {',
    '  degraded: {',
    '    platform.users -> platform.service: "read-only"',
    '  }',
    '}',
    'steps: {',
    '  1: {',
    '    platform.service.label: "Step 1"',
    '  }',
    '}',
  ].join('\n');
  const d2Res = validateD2(advancedD2, { noCli: true });
  assert.strictEqual(d2Res.valid, true, JSON.stringify(d2Res.errors));
});

test('Mermaid and D2: click directive XSS, javascript:/vbscript:/data: URI obfuscation, and unsafe callbacks blocked', () => {
  const unsafeClickVectors = [
    'flowchart TD\n  click A "javascript:alert(1)"\n',
    'flowchart TD\n  click A href "JAVASCRIPT:void(0)" "Open"\n',
    'flowchart TD\n  click A "jav&#x09;ascript:alert(1)"\n',
    'flowchart TD\n  click A "j&#x61;v&#97;script&#x3a;alert(1)"\n',
    'flowchart TD\n  click A "javascript%3Aalert(1)"\n',
    'flowchart TD\n  click A javascript:alert(1)\n',
    'flowchart TD\n  click A "vbscript:msgbox(1)"\n',
    'flowchart TD\n  click A "data:text/html,<script>alert(1)</script>"\n',
    'flowchart TD\n  click A "data:image/svg+xml;base64,PHN2Zz4="\n',
    'flowchart TD\n  click A call evilCallback(1)\n',
    'flowchart TD\n  click A href "ftp://untrusted.example/x"\n',
  ];

  for (const vec of unsafeClickVectors) {
    const res = validateMermaid(vec);
    assert.strictEqual(res.valid, false, `Expected unsafe click rejection for: ${vec}`);
    assert.ok(res.errors.some((e) => e.code === 'MERMAID_UNSAFE_HTML'), `Missing MERMAID_UNSAFE_HTML for: ${vec}`);
  }

  const d2TabJs = validateD2('a.link: "jav&#x09;ascript:alert(1)"\n', { noCli: true });
  assert.strictEqual(d2TabJs.valid, false);
  assert.ok(d2TabJs.errors.some((e) => e.code === 'D2_UNSAFE_HTML'));

  const safeClickFlow = [
    'flowchart TD',
    '  A["Gateway"] --> B["Runbook"]',
    '  click A "https://example.com/docs" "Open docs" _blank',
    '  click B href "/runbooks/inc-42"',
    '  click B "mailto:ops@example.com"',
  ].join('\n');
  const safeRes = validateMermaid(safeClickFlow);
  assert.strictEqual(safeRes.valid, true, JSON.stringify(safeRes.errors));
});
