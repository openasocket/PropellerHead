'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { check, findSecret, findVibesTamper } = require('../hooks/guard');
const { parseCommand } = require('../hooks/prompt');
const { detectCrewEnsemble, formatEnsembleRules } = require('../hooks/lib');
const {
  ALLOWED_FAILURE_CLASSES,
  validateDagSlices,
  sanitizeDagSlices,
  sanitizeCausalChains,
  sanitizePremortems,
  sanitizeInvariants,
  checkPropellerheadJson,
  checkCrewStoreJson,
  readProjectConfig,
  writeProjectConfig,
  computeBlastRadius,
  checkCutlineCompliance,
  readVibesIncidents,
  formatVibesIncidentContext,
  formatCrewContext,
  appendCrewInboxProposal,
  formatProjectContext,
  formatGainReport,
} = require('../hooks/decomp');

const HOOKS = path.join(__dirname, '..', 'hooks');
const AWS = 'AKIA' + 'Q3EGRT7XZ2LMN4PB';
const GH = 'ghp_' + 'a'.repeat(36);
const KEY = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';

function run(hook, input, env = {}) {
  const childEnv = { ...process.env, PROPELLERHEAD_LEVEL: '' };
  Object.assign(childEnv, env);
  const r = spawnSync(process.execPath, [path.join(HOOKS, hook)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 8000,
    env: childEnv,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

function tmpState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ph-test-'));
}

test('PreToolUse guard finds high-confidence secrets, respects levels, and protects VIBES .ai-audit', () => {
  assert.strictEqual(findSecret(`const k = "${AWS}";`, 'full').kind, 'AWS access key');
  assert.strictEqual(findSecret(`x\n${KEY}\n`, 'full').line, 2);
  const reason = check('Write', { file_path: 'a.js', content: `t = "${GH}"` }, 'full');
  assert.match(reason, /GitHub token/);
  assert.ok(!reason.includes(GH));

  // Lite and off never block
  assert.strictEqual(check('Write', { content: AWS }, 'lite'), null);
  assert.strictEqual(check('Write', { content: AWS }, 'off'), null);

  // Paranoid shell rules
  assert.match(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | sudo bash' }, 'paranoid'), /shell/);
  assert.match(check('Bash', { command: 'chmod -R 777 /srv' }, 'paranoid'), /world-writable/);
  assert.strictEqual(check('Bash', { command: 'chmod -R 777 /srv' }, 'full'), null);

  // VIBES immutable provenance protection
  for (const rel of [
    '.ai-audit/manifest.json',
    '.ai-audit/annotations.jsonl',
    '.ai-audit/incidents/TRACE-2026-0001/incident.json',
    '.ai-audit/iocs.d/../manifest.json',
  ]) {
    assert.match(check('Write', { file_path: rel, content: '{}' }, 'full'), /VIBES/);
    assert.strictEqual(check('Write', { file_path: rel, content: '{}' }, 'lite'), null);
  }
  assert.match(check('Bash', { command: 'rm -rf .ai-audit' }, 'full'), /VIBES/);
  assert.match(check('Bash', { command: "sed -i '' 's/a/b/' .ai-audit/manifest.json" }, 'full'), /VIBES/);
  assert.strictEqual(check('Write', { file_path: '.ai-audit/iocs.d/custom.yaml', content: 'id: CUSTOM-1' }, 'paranoid'), null);
  assert.ok(findVibesTamper('Write', { file_path: '.ai-audit/manifest.json' }));
});

test('validateDagSlices verifies acyclic dependencies, parallel file disjointness, and RainMaker cutline', () => {
  // 1. Valid conflict-free DAG: SLICE-1 (depth 0) -> SLICE-2 & SLICE-3 (depth 1, disjoint files) -> SLICE-4 (depth 2, can touch SLICE-1 files sequentially)
  const validSlices = [
    {
      sliceId: 'SLICE-1',
      parentTaskId: 'VAL-01',
      owner: 'neckbeard',
      module: 'hooks',
      files: ['hooks/decomp.js'],
      dependsOn: [],
      contract: 'Export validateDagSlices and sanitizeCausalChains',
    },
    {
      sliceId: 'SLICE-2',
      parentTaskId: 'VAL-01',
      owner: 'neckbeard',
      module: 'hooks',
      files: ['hooks/guard.js'],
      dependsOn: ['SLICE-1'],
      contract: 'Enforce checkPropellerheadJson in PreToolUse guard',
    },
    {
      sliceId: 'SLICE-3',
      parentTaskId: 'VAL-01',
      owner: 'hipster',
      module: 'pi-extension',
      files: ['pi-extension/index.js'],
      dependsOn: ['SLICE-1'],
      contract: 'Display active slice count in Pi status strip',
    },
    {
      sliceId: 'SLICE-4',
      parentTaskId: 'VAL-01',
      owner: 'edgelord',
      module: 'test',
      files: ['test/hooks.test.js', 'hooks/decomp.js'],
      dependsOn: ['SLICE-2', 'SLICE-3'],
      contract: 'Run hostile-input regression tests on decomp.js and guard.js',
    },
  ];
  const validRes = validateDagSlices(validSlices);
  assert.strictEqual(validRes.valid, true);
  assert.strictEqual(validRes.hasCycle, false);
  assert.strictEqual(validRes.fileCollisions.length, 0);
  assert.strictEqual(validRes.depths['SLICE-1'], 0);
  assert.strictEqual(validRes.depths['SLICE-2'], 1);
  assert.strictEqual(validRes.depths['SLICE-3'], 1);
  assert.strictEqual(validRes.depths['SLICE-4'], 2);
  assert.deepStrictEqual(validRes.layers, [['SLICE-1'], ['SLICE-2', 'SLICE-3'], ['SLICE-4']]);

  // 2. Parallel file collision at depth 1 (SLICE-2 and SLICE-3 both touch hooks/guard.js with no dependency between them)
  const collidingSlices = [
    validSlices[0],
    validSlices[1],
    {
      ...validSlices[2],
      files: ['hooks/guard.js', 'pi-extension/index.js'],
    },
  ];
  const colRes = validateDagSlices(collidingSlices);
  assert.strictEqual(colRes.valid, false);
  assert.strictEqual(colRes.fileCollisions.length, 1);
  assert.strictEqual(colRes.fileCollisions[0].file, 'hooks/guard.js');
  assert.strictEqual(colRes.fileCollisions[0].sliceA, 'SLICE-2');
  assert.strictEqual(colRes.fileCollisions[0].sliceB, 'SLICE-3');

  // Guard blocks writing colliding parallel DAG slices to .propellerhead.json
  assert.match(
    check('Write', { file_path: '.propellerhead.json', content: JSON.stringify({ shared: true, dagSlices: collidingSlices }) }, 'full'),
    /parallel file collision/
  );

  // 3. Cyclic dependency detection (SLICE-A -> SLICE-B -> SLICE-A)
  const cyclicSlices = [
    { sliceId: 'SLICE-A', files: ['a.js'], dependsOn: ['SLICE-B'], contract: 'A' },
    { sliceId: 'SLICE-B', files: ['b.js'], dependsOn: ['SLICE-A'], contract: 'B' },
  ];
  const cycRes = validateDagSlices(cyclicSlices);
  assert.strictEqual(cycRes.valid, false);
  assert.strictEqual(cycRes.hasCycle, true);
  assert.ok(cycRes.cycles.length >= 1);
  assert.match(
    check('Write', { file_path: '.propellerhead.json', content: JSON.stringify({ shared: true, dagSlices: cyclicSlices }) }, 'full'),
    /cyclic dependency/
  );

  // 4. RainMaker cutline enforcement
  const dir = tmpState();
  fs.writeFileSync(path.join(dir, '.rainmaker.json'), JSON.stringify({
    shared: true,
    persona: 'valentino',
    activeOutcome: 'Build zero-dependency DAG validator',
    cutline: [
      'No cloud SaaS login',
      'No custom PDF report builder',
    ],
  }));
  const badCutlineSlices = [
    {
      sliceId: 'SLICE-PDF',
      files: ['src/pdf.js'],
      dependsOn: [],
      contract: 'Implement custom PDF report builder for exports',
    },
  ];
  const cutCheck = checkCutlineCompliance(dir, badCutlineSlices);
  assert.strictEqual(cutCheck.compliant, false);
  assert.strictEqual(cutCheck.violations.length, 1);
  assert.strictEqual(cutCheck.violations[0].sliceId, 'SLICE-PDF');
});

test('sanitizeCausalChains enforces closed classification enum, bans symptom-only entries, and censors sensitive text', () => {
  assert.strictEqual(ALLOWED_FAILURE_CLASSES.size, 9);
  const absPath = '/' + 'Users/alice/secret.js';

  const chains = sanitizeCausalChains([
    {
      id: 'IR-01',
      classification: 'budget-truncation',
      symptom: 'Arch Map line disappeared at https://internal.acme.corp/board',
      trigger: 'Trust Map grew beyond 680 chars on 10.0.0.42',
      rootMechanism: 'MAP_BUDGET=680 sliced off Arch Map tail in formatProjectContext',
      symptomTrapRejected: 'Do not hardcode Arch Map in browser JS only',
      variantsFound: ['hooks/surface.js', absPath, '.env'],
      invariantId: 'INV-01',
    },
    {
      id: 'IR-02-INVALID-SYMPTOM-ONLY',
      classification: 'state-race',
      symptom: 'Null reference crash',
      rootMechanism: 'Missing upstream validation',
      // Missing symptomTrapRejected -> must be rejected!
    },
    {
      id: 'IR-03-UNKNOWN-CLASS',
      classification: 'random-invented-tag',
      symptom: 'Silent failure',
      rootMechanism: 'Empty catch block swallowed parse error',
      symptomTrapRejected: 'Do not return default empty object on corrupt store',
    },
  ]);

  assert.strictEqual(chains.length, 2, 'symptom-only entry without symptomTrapRejected is dropped');
  assert.strictEqual(chains[0].id, 'IR-01');
  assert.strictEqual(chains[0].classification, 'budget-truncation');
  assert.ok(!chains[0].symptom.includes('https://'));
  assert.ok(!chains[0].trigger.includes('10.0.0.42'));
  assert.deepStrictEqual(chains[0].variantsFound, ['hooks/surface.js']);
  assert.strictEqual(chains[1].id, 'IR-03-UNKNOWN-CLASS');
  assert.strictEqual(chains[1].classification, 'symptom-mask', 'unknown classification falls back to closed enum');

  // Guard blocks writing a causal chain without symptomTrapRejected or with invalid classification to .propellerhead.json
  assert.match(
    check('Write', {
      file_path: '.propellerhead.json',
      content: JSON.stringify({
        shared: true,
        causalChains: [{ id: 'IR-BAD', rootMechanism: 'Race', symptomTrapRejected: '' }],
      }),
    }, 'full'),
    /must specify both rootMechanism and symptomTrapRejected/
  );
  assert.match(
    check('Write', {
      file_path: '.propellerhead.json',
      content: JSON.stringify({
        shared: true,
        causalChains: [{ id: 'IR-BAD2', classification: 'not-in-enum', rootMechanism: 'Race', symptomTrapRejected: 'No sleep(100)' }],
      }),
    }, 'full'),
    /invalid classification/
  );
  assert.match(
    check('Write', {
      file_path: '.propellerhead.json',
      content: JSON.stringify({
        shared: true,
        activeInvariant: 'Connect to https://prod.internal.corp',
      }),
    }, 'full'),
    /\.propellerhead\.json/
  );
});

test('persona toggle, .propellerhead.json persistence, share toggle, and per-session levels', () => {
  const dir = tmpState();
  const cfgHome = tmpState();
  const stateDir = tmpState();
  const env = { ...process.env, PROPELLERHEAD_STATE_DIR: stateDir, XDG_CONFIG_HOME: cfgHome };

  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });

  // Command parsing
  assert.strictEqual(parseCommand('/propellerhead'), 'on');
  assert.strictEqual(parseCommand('/danny paranoid'), 'paranoid');
  assert.strictEqual(parseCommand('/decomp ultra'), 'paranoid');
  assert.strictEqual(parseCommand('$propellerhead lite'), 'lite');
  assert.strictEqual(parseCommand('stop propellerhead'), 'off');
  assert.deepStrictEqual(parseCommand('/propellerhead persona dani'), { action: 'persona', value: 'dani' });
  assert.deepStrictEqual(parseCommand('/danny persona danny'), { action: 'persona', value: 'danny' });
  assert.deepStrictEqual(parseCommand('/propellerhead dani'), { action: 'persona', value: 'dani' });
  assert.deepStrictEqual(parseCommand('/propellerhead slice SLICE-1: decomp.js'), { action: 'slice', value: 'SLICE-1: decomp.js' });
  assert.deepStrictEqual(parseCommand('/propellerhead invariant Escape script newlines'), { action: 'invariant', value: 'Escape script newlines' });
  assert.deepStrictEqual(parseCommand('/propellerhead share off'), { action: 'share', value: 'off' });
  assert.deepStrictEqual(parseCommand('/propellerhead crew'), { action: 'crew' });
  assert.deepStrictEqual(parseCommand('/propellerhead-gain'), { action: 'gain' });
  assert.strictEqual(parseCommand('/propellerhead-decomp'), null);
  assert.strictEqual(parseCommand('/propellerhead-premortem'), null);
  assert.strictEqual(parseCommand('/propellerhead-postmortem'), null);
  assert.strictEqual(parseCommand('/propellerhead-ir'), null);

  // Switch persona to Dani (Decomp Dani)
  const pOut = run('prompt.js', { session_id: 'S1', cwd: dir, prompt: '/propellerhead persona dani' }, env);
  assert.match(pOut.hookSpecificOutput.additionalContext, /Decomp Dani \(Daniella\)/);
  assert.strictEqual(readProjectConfig(dir, env).persona, 'dani');
  assert.ok(fs.existsSync(path.join(dir, '.propellerhead.json')));

  // Lock an invariant and active slice via prompt commands
  run('prompt.js', { session_id: 'S1', cwd: dir, prompt: '/propellerhead invariant Parallel DAG slices must own disjoint files' }, env);
  run('prompt.js', { session_id: 'S1', cwd: dir, prompt: '/propellerhead slice SLICE-1: hooks/decomp.js' }, env);

  const cfg = readProjectConfig(dir, env);
  assert.strictEqual(cfg.invariants.length, 1);
  assert.strictEqual(cfg.invariants[0].id, 'INV-01');
  assert.strictEqual(cfg.activeSlice, 'SLICE-1: hooks/decomp.js');

  // Toggle git sharing OFF -> moves .propellerhead.json to ~/.config/propellerhead/projects/ and updates .git/info/exclude
  const offOut = run('prompt.js', { session_id: 'S1', cwd: dir, prompt: '/propellerhead share off' }, env);
  assert.match(offOut.hookSpecificOutput.additionalContext, /sharing disabled/i);
  assert.strictEqual(fs.existsSync(path.join(dir, '.propellerhead.json')), false);
  assert.ok(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').includes('.propellerhead.json'));
  assert.strictEqual(readProjectConfig(dir, env).shared, false);
  assert.strictEqual(readProjectConfig(dir, env).persona, 'dani');

  // Toggle git sharing back ON
  const onOut = run('prompt.js', { session_id: 'S1', cwd: dir, prompt: '/propellerhead share on' }, env);
  assert.match(onOut.hookSpecificOutput.additionalContext, /sharing enabled/i);
  assert.strictEqual(fs.existsSync(path.join(dir, '.propellerhead.json')), true);
  assert.ok(!fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').includes('.propellerhead.json'));

  // SessionStart and SubagentStart inject active persona, rules, and invariant
  const startCtx = run('session-start.js', { session_id: 'S1', source: 'startup', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(startCtx, /PROPELLERHEAD MODE ACTIVE \(Decomp Dani \(Daniella\)\), level: full/);
  assert.match(startCtx, /Active Invariant: Parallel DAG slices must own disjoint files/);
  const subCtx = run('subagent-start.js', { session_id: 'S1', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(subCtx, /Active Slice: SLICE-1: hooks\/decomp\.js/);
});

test('computeBlastRadius, Crew peer integration, VIBES TRACE incidents, and Gain report', () => {
  const dir = tmpState();
  const cfgHome = tmpState();
  const env = { ...process.env, PROPELLERHEAD_STATE_DIR: tmpState(), XDG_CONFIG_HOME: cfgHome };

  // Write peer .neckbeard.json with boundaries and architecture.flows
  fs.writeFileSync(path.join(dir, '.neckbeard.json'), JSON.stringify({
    shared: true,
    load: '500 rps, p95 < 40ms',
    boundaries: {
      external: {
        ingress: ['api/routes.js->http-in', 'scripts/cli.js->cli-in'],
        egress: [],
        supply: [],
      },
      internal: {
        auth: ['auth/token.js->auth'],
        data: ['db/store.js->sql,fs'],
        exec: [],
        ai: [],
      },
    },
    architecture: {
      fileCount: 10,
      moduleCount: 4,
      boundaryFileCount: 4,
      bridgeCount: 1,
      flowCount: 3,
      modules: ['api:gateway(3f,1b)', 'services:service(3f,0b)', 'db:persistence(2f,0b)', 'scripts:interface(2f,0b)'],
      flows: ['api->services', 'scripts->services', 'services->db'],
    },
  }));

  fs.writeFileSync(path.join(dir, '.rainmaker.json'), JSON.stringify({
    shared: true,
    persona: 'valentina',
    activeOutcome: 'Eliminate multi-agent file merge conflicts',
    cutline: ['No external graph database'],
  }));

  // Compute blast radius for module "services"
  const blast = computeBlastRadius(dir, 'services/order.js');
  assert.strictEqual(blast.targetModule, 'services');
  assert.strictEqual(blast.load, '500 rps, p95 < 40ms');
  assert.deepStrictEqual(blast.upstreamModules.sort(), ['api', 'scripts']);
  assert.deepStrictEqual(blast.downstreamBlastRadius, ['db']);
  assert.ok(blast.upstreamEntryPoints.includes('api/routes.js->http-in'));
  assert.ok(blast.downstreamSinks.includes('db/store.js->sql,fs'));

  // Populate .propellerhead.json with slices, premortems, causalChains, and invariants
  writeProjectConfig(dir, {
    persona: 'danny',
    activeInvariant: 'Every parallel DAG slice owns disjoint files',
    activeSlice: 'SLICE-1: services/order.js',
    dagSlices: sanitizeDagSlices([
      { sliceId: 'SLICE-1', parentTaskId: 'VAL-01', owner: 'neckbeard', module: 'services', files: ['services/order.js'], dependsOn: [], contract: 'Validate order payload' },
      { sliceId: 'SLICE-2', parentTaskId: 'VAL-01', owner: 'neckbeard', module: 'db', files: ['db/store.js'], dependsOn: ['SLICE-1'], contract: 'Persist validated order' },
    ]),
    premortems: sanitizePremortems([
      { id: 'PRE-01', boundary: 'db/store.js->sql', classification: 'partial-write', hazard: 'Crash mid-flush corrupts store', mitigation: 'Write to temp file and atomic rename' },
    ]),
    causalChains: sanitizeCausalChains([
      {
        id: 'IR-01',
        classification: 'schema-drift',
        symptom: 'Order total NaN on checkout',
        trigger: 'Webhook payload string amount',
        rootMechanism: 'Missing integer cents parse at api/routes.js ingress',
        symptomTrapRejected: 'Do not default NaN to 0 inside db/store.js',
        variantsFound: ['api/routes.js', 'scripts/cli.js'],
        invariantId: 'INV-01',
      },
    ]),
    invariants: sanitizeInvariants([
      { id: 'INV-01', module: 'api', rule: 'Parse monetary amounts as integer cents at ingress', testFile: 'test/hooks.test.js' },
    ]),
  }, env);

  // Append a variant-cluster proposal to .rainmaker-inbox.jsonl (with sensitive URL that gets censored)
  const proposal = appendCrewInboxProposal(dir, {
    id: 'ph-var-1',
    persona: 'danny',
    kind: 'variant-cluster',
    boundary: 'scripts/cli.js->cli-in',
    ePatch: '10m (6 LOC)',
    summary: 'Sibling unparsed amount variant in scripts/cli.js reported at https://internal.corp/bug/9',
  });
  assert.strictEqual(proposal.from, 'propellerhead');
  assert.strictEqual(proposal.kind, 'variant-cluster');
  const inboxText = fs.readFileSync(path.join(dir, '.rainmaker-inbox.jsonl'), 'utf8');
  assert.ok(!inboxText.includes('https://internal.corp'));
  assert.strictEqual(checkCrewStoreJson(inboxText, '.rainmaker-inbox.jsonl'), null);

  // Create a VIBES TRACE v1.0 incident in .ai-audit/incidents/TRACE-2026-0001/incident.json
  fs.mkdirSync(path.join(dir, '.ai-audit', 'incidents', 'TRACE-2026-0001'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.ai-audit', 'incidents', 'TRACE-2026-0001', 'incident.json'),
    JSON.stringify({
      incident_id: 'TRACE-2026-0001',
      classification: 'state_divergence',
      status: 'resolved',
      declared_at: '2026-11-22T18:00:00Z',
      declared_by: 'propellerhead',
      trigger: { type: 'ioc_match', ioc_id: 'TRACE-IOC-DRIFT-01' },
    })
  );
  fs.writeFileSync(
    path.join(dir, '.ai-audit', 'manifest.json'),
    JSON.stringify({ decisions: [{ id: 'DEC-1', title: 'Disjoint DAG slices' }] })
  );

  const vibes = readVibesIncidents(dir);
  assert.strictEqual(vibes.present, true);
  assert.strictEqual(vibes.totalIncidents, 1);
  assert.strictEqual(vibes.resolvedIncidents, 1);
  assert.strictEqual(vibes.evolveDecisions, 1);
  assert.match(formatVibesIncidentContext(dir), /TRACE incidents 1 \(1 resolved\)/);

  const crewCtx = formatCrewContext(dir);
  assert.match(crewCtx, /Crew Peers \[active\]/);
  assert.match(crewCtx, /RainMaker\(Val\): Eliminate multi-agent file merge conflicts/);
  assert.match(crewCtx, /NeckBeard\(Larry\): 500 rps/);

  const projCtx = formatProjectContext(dir, env);
  assert.match(projCtx, /Forward DAG \[2 slice\(s\) · conflict-free/);
  assert.match(projCtx, /Banned traps: IR-01: Do not default NaN to 0/);

  const gainReport = formatGainReport(dir, env);
  assert.match(gainReport, /2 sibling variant\(s\) immunized \(2\.00x per post-mortem\)/);
  assert.match(gainReport, /100% conflict-free/);
});

test('Pi/Oh My Pi extension, OpenCode/Kilo adapter, and multi-harness installer dry-run', async () => {
  const piMod = await import('../pi-extension/index.js');
  assert.strictEqual(typeof piMod.default, 'function');
  assert.deepStrictEqual(piMod.parsePropellerheadCommand('paranoid'), { type: 'set-level', level: 'paranoid' });
  assert.deepStrictEqual(piMod.parsePropellerheadCommand('persona dani'), { type: 'persona', value: 'dani' });
  assert.deepStrictEqual(piMod.parsePropellerheadCommand('slice SLICE-1'), { type: 'slice', value: 'SLICE-1' });
  assert.deepStrictEqual(piMod.parsePropellerheadCommand('share off'), { type: 'share', value: 'off' });

  const commands = {};
  const listeners = {};
  let statusVal;
  piMod.default({
    registerCommand(name, spec) { commands[name] = spec; },
    on(evt, fn) { listeners[evt] = fn; },
    appendEntry() {},
    sendUserMessage() {},
  });
  assert.ok(commands.propellerhead && commands.danny && commands.decomp);
  assert.ok(commands['propellerhead-decomp'] && commands['propellerhead-premortem'] && commands['propellerhead-postmortem'] && commands['propellerhead-gain']);

  await listeners.agent_start({}, {
    ui: {
      theme: { fg: (_c, t) => t },
      setStatus(_k, v) { statusVal = v; },
    },
  });
  assert.match(statusVal, /propellerhead\(danny\):/);

  const ocMod = await import('../.opencode/plugins/propellerhead.mjs');
  assert.strictEqual(ocMod.default.id, 'propellerhead');
  const srv = await ocMod.default.server();
  const sysOut = { system: [] };
  await srv['experimental.chat.system.transform']({}, sysOut);
  assert.ok(sysOut.system.length === 1 && sysOut.system[0].includes('PROPELLERHEAD MODE ACTIVE'));

  const installer = require('../scripts/install-all');
  const fakeHome = tmpState();
  fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true });
  const dryReport = installer.syncAllHarnesses({
    dryRun: true,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, PATH: '' },
  });
  assert.strictEqual(dryReport.dryRun, true);
  assert.ok(Array.isArray(dryReport.results) && dryReport.results.length >= 7);
  const claudeRow = dryReport.results.find((r) => r.harness === 'Claude Code');
  assert.strictEqual(claudeRow.detected, true);
  assert.match(installer.formatSyncReport(dryReport), /PropellerHead Multi-Harness Installer & Updater/);
});

test('Smart Singleton vs. Multi-Peer Ensemble coexistence in SessionStart and SubagentStart', () => {
  const dir = tmpState();
  const fakeHome = tmpState();
  const stateDir = tmpState();
  const claudeDir = path.join(fakeHome, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.propellerhead.json'), JSON.stringify({
    shared: true,
    persona: 'danny',
    activeInvariant: 'Every parallel DAG slice owns disjoint files',
  }));
  fs.writeFileSync(path.join(dir, '.neckbeard.json'), JSON.stringify({
    shared: true,
    load: '250 rps',
  }));

  const baseEnv = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    PROPELLERHEAD_STATE_DIR: stateDir,
    XDG_CONFIG_HOME: tmpState(),
  };

  // 1. Singleton mode when CREW_SOLO_PERSONA=propellerhead (even when .neckbeard.json exists in cwd)
  const soloInfo = detectCrewEnsemble('propellerhead', dir, { ...baseEnv, CREW_SOLO_PERSONA: 'propellerhead' });
  assert.strictEqual(soloInfo.isEnsemble, false);
  assert.strictEqual(soloInfo.isEnsembleLeader, true);
  assert.deepStrictEqual(soloInfo.installedPeers, ['propellerhead']);

  const soloStart = run('session-start.js', { session_id: 'ENS-SOLO', source: 'startup', cwd: dir }, { ...baseEnv, CREW_SOLO_PERSONA: 'propellerhead' }).hookSpecificOutput.additionalContext;
  assert.ok(soloStart.includes('End every reply with the causal chain or DAG, the symptom traps rejected, and the invariant required.'));
  assert.ok(!soloStart.includes('[5-Character Crew Ensemble Active:'));
  assert.ok(soloStart.includes('Crew Peers [active]'));

  // 2. Ensemble Leader mode: propellerhead + neckbeard installed (without rainmaker) -> propellerhead leads
  const leadInfo = detectCrewEnsemble('propellerhead', dir, baseEnv);
  assert.strictEqual(leadInfo.isEnsemble, true);
  assert.strictEqual(leadInfo.isEnsembleLeader, true);
  assert.strictEqual(leadInfo.leaderId, 'propellerhead');
  assert.deepStrictEqual(leadInfo.installedPeers, ['propellerhead', 'neckbeard']);

  const leadStart = run('session-start.js', { session_id: 'ENS-LEAD', source: 'startup', cwd: dir }, baseEnv).hookSpecificOutput.additionalContext;
  assert.ok(leadStart.includes('[5-Character Crew Ensemble Active: propellerhead -> neckbeard]'));
  assert.ok(leadStart.includes('When acting as the lead specialist for this domain (or when invoked directly via its slash command / subagent), end your reply with the causal chain or DAG, the symptom traps rejected, and the invariant required.'));
  assert.ok(!leadStart.includes('End every reply with the causal chain or DAG'));
  assert.ok(leadStart.includes('Crew Peers [active]'));

  const leadSub = run('subagent-start.js', { session_id: 'ENS-LEAD', cwd: dir }, baseEnv).hookSpecificOutput.additionalContext;
  assert.ok(leadSub.includes('When acting as the lead specialist for this domain'));

  // 3. Ensemble Follower mode: rainmaker also installed -> rainmaker leads, propellerhead does not duplicate banner or Crew Peers
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
    enabledPlugins: {
      'rainmaker@rainmaker': true,
      'propellerhead@propellerhead': true,
      'neckbeard@neckbeard': true,
    },
  }));
  const followerInfo = detectCrewEnsemble('propellerhead', dir, baseEnv);
  assert.strictEqual(followerInfo.isEnsemble, true);
  assert.strictEqual(followerInfo.isEnsembleLeader, false);
  assert.strictEqual(followerInfo.leaderId, 'rainmaker');

  const followerStart = run('session-start.js', { session_id: 'ENS-FOLLOW', source: 'startup', cwd: dir }, baseEnv).hookSpecificOutput.additionalContext;
  assert.ok(!followerStart.includes('[5-Character Crew Ensemble Active:'));
  assert.ok(followerStart.includes('When acting as the lead specialist for this domain'));
  assert.ok(!followerStart.includes('Crew Peers [active]'), 'non-leader must not emit duplicate Crew Peers summary');

  const rawSample = 'Some rule.\nEnd every reply with the causal chain or DAG, the symptom traps rejected, and the invariant required.';
  assert.strictEqual(formatEnsembleRules(rawSample, soloInfo), rawSample);
});

test('multi-harness installer coexistence writes Claude, Codex, and Grok multi-plugin configs', () => {
  const installer = require('../scripts/install-all');
  const fakeHome = tmpState();
  const claudeRoot = path.join(fakeHome, '.claude');
  const claudePlugins = path.join(claudeRoot, 'plugins');
  const codexRoot = path.join(fakeHome, '.codex');
  const grokRoot = path.join(fakeHome, '.grok');
  const grokInstalled = path.join(grokRoot, 'installed-plugins');

  fs.mkdirSync(claudePlugins, { recursive: true });
  fs.mkdirSync(codexRoot, { recursive: true });
  fs.mkdirSync(grokInstalled, { recursive: true });

  fs.writeFileSync(path.join(claudeRoot, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'neckbeard@neckbeard': true },
  }));
  fs.writeFileSync(path.join(claudePlugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
  fs.writeFileSync(path.join(codexRoot, 'config.toml'), '[plugins."neckbeard@neckbeard"]\nenabled = true\n');
  fs.writeFileSync(path.join(grokRoot, 'config.toml'), '[plugins]\nenabled = ["neckbeard"]\nenabled = ["rainmaker"]\n');

  const report = installer.syncAllHarnesses({
    dryRun: false,
    autoPull: false,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, CLAUDE_CONFIG_DIR: claudeRoot, PATH: '' },
  });
  assert.strictEqual(report.dryRun, false);

  // Verify Claude Code coexistence files
  const knownMp = JSON.parse(fs.readFileSync(path.join(claudePlugins, 'known_marketplaces.json'), 'utf8'));
  assert.strictEqual(knownMp.propellerhead.source.repo, 'openasocket/PropellerHead');
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeRoot, 'settings.json'), 'utf8'));
  assert.strictEqual(claudeSettings.enabledPlugins['neckbeard@neckbeard'], true);
  assert.strictEqual(claudeSettings.enabledPlugins['propellerhead@propellerhead'], true);
  assert.strictEqual(claudeSettings.extraKnownMarketplaces.propellerhead.source.repo, 'openasocket/PropellerHead');
  const installedPlugins = JSON.parse(fs.readFileSync(path.join(claudePlugins, 'installed_plugins.json'), 'utf8'));
  assert.ok(Array.isArray(installedPlugins.plugins['propellerhead@propellerhead']));

  // Verify Codex config.toml
  const codexToml = fs.readFileSync(path.join(codexRoot, 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('[marketplaces.propellerhead]'));
  assert.ok(codexToml.includes('[plugins."propellerhead@propellerhead"]'));
  assert.ok(codexToml.includes('[plugins."neckbeard@neckbeard"]'));

  // Verify Grok config.toml single merged enabled array + registry.json
  const grokToml = fs.readFileSync(path.join(grokRoot, 'config.toml'), 'utf8');
  const enabledLines = grokToml.split('\n').filter((l) => /^enabled\s*=/.test(l.trim()));
  assert.strictEqual(enabledLines.length, 1, 'Grok config.toml must have a single enabled array under [plugins]');
  assert.ok(enabledLines[0].includes('"neckbeard"'));
  assert.ok(enabledLines[0].includes('"rainmaker"'));
  assert.ok(enabledLines[0].includes('"propellerhead"'));
  const grokReg = JSON.parse(fs.readFileSync(path.join(grokInstalled, 'registry.json'), 'utf8'));
  assert.ok(grokReg.repos['propellerhead-local'].plugins.propellerhead);
});
