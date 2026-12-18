'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const { parseCliArgs, syncAllHarnesses } = require('../scripts/install-all');
const {
  toolingConfigPath,
  findCrewGraphExecutable,
  probeWorktreeTooling,
  resolveRuntimeToolingState,
  formatStandaloneToolingContext,
} = require('../hooks/tooling');

const ROOT = path.join(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'scripts', 'install-all.js');
const SESSION_START_PATH = path.join(ROOT, 'hooks', 'session-start.js');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function tmpDir(prefix = 'ph-tooling-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeExecutableStub(binDir, name) {
  const isWin = process.platform === 'win32';
  const filePath = path.join(binDir, isWin ? `${name}.cmd` : name);
  const body = isWin ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n';
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  if (!isWin) fs.chmodSync(filePath, 0o755);
  return filePath;
}

function extractGraphNavSection(text) {
  const start = text.indexOf('## Graph Navigation');
  assert.notStrictEqual(start, -1, 'missing "## Graph Navigation" heading');
  const rest = text.slice(start);
  const nextHeading = rest.indexOf('\n## ', 1);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  return section.trimEnd();
}

test('standalone instructions enforce <=4-line validate-environment-first lazy-load contract for sloptimize and graph-navigation', () => {
  for (const rel of ['AGENTS.md', 'skills/propellerhead/SKILL.md']) {
    const content = readText(rel);
    const section = extractGraphNavSection(content);
    const lines = section.split('\n');
    assert.ok(
      lines.length <= 4,
      `${rel} Graph Navigation & SlopTimize section must be <= 4 lines (got ${lines.length})`
    );

    for (const token of [
      'ST_DISABLED',
      'CREW_SLOPTIMIZE_MODE',
      'CREW_GRAPH_NAVIGATION_MODE',
      'sloptimize.md',
      '$CREW_SLOPTIMIZE_PROMPT',
      'executiveModel.sloptimizePromptPath',
      'zero `st` prefixing',
    ]) {
      assert.ok(content.includes(token), `${rel} missing SlopTimize token: ${token}`);
    }
  }

  const requiredGraphTokens = [
    'CREW_GRAPH_NAVIGATION_MODE=disabled',
    'command -v crew-graph',
    '.crew/graph.json',
    'crew-flashmob graph build',
    'crew-graph build --json --owner propellerhead --respect-owner',
    'graph-navigation.md',
    '$CREW_GRAPH_NAVIGATION_PROMPT',
    'executiveModel.graphNavigationPromptPath',
    '$CREW_CONFIG_DIR/registry.json',
    'GRAPH-ABSENT: reason=<...>',
  ];

  for (const rel of [
    'AGENTS.md',
    'skills/propellerhead/SKILL.md',
    'skills/propellerhead-decomp/SKILL.md',
    'skills/propellerhead-postmortem/SKILL.md',
  ]) {
    const content = readText(rel);
    for (const token of requiredGraphTokens) {
      assert.ok(content.includes(token), `${rel} missing required graph-bootstrap token: ${token}`);
    }
    assert.ok(
      !content.includes('test -f .crew/graph.json'),
      `${rel} must not gate crew-graph bootstrap behind test -f .crew/graph.json`
    );
    assert.ok(
      !/skip.*unconfigured/i.test(content),
      `${rel} must not misclassify missing .crew/graph.json as unconfigured`
    );
  }

  const forbiddenLegacyTool = ['rusty', 'graphify'].join('');
  for (const nonCodeRel of [
    'skills/propellerhead-gain/SKILL.md',
    'skills/propellerhead-memory/SKILL.md',
  ]) {
    const content = readText(nonCodeRel);
    assert.ok(!content.includes('graph-navigation.md'), `${nonCodeRel} must not include graph-navigation.md`);
    assert.ok(!content.includes('sloptimize.md'), `${nonCodeRel} must not include sloptimize.md`);
    assert.ok(!content.includes('crew-graph'), `${nonCodeRel} must not include crew-graph`);
    assert.ok(!content.includes('propeller-graph'), `${nonCodeRel} must not include propeller-graph`);
    assert.ok(
      !new RegExp(forbiddenLegacyTool, 'i').test(content),
      `${nonCodeRel} must not include legacy private graph tool reference`
    );
  }
});

test('(a) CLI flag parsing & invalid-value rejection on scripts/install-all.js', () => {
  const defaultOpts = parseCliArgs([]);
  assert.strictEqual(defaultOpts.sloptimizeMode, undefined);
  assert.strictEqual(defaultOpts.graphNavigationMode, undefined);

  const enabledOpts = parseCliArgs(['--sloptimize', '--graph-nav']);
  assert.strictEqual(enabledOpts.sloptimizeMode, 'enabled');
  assert.strictEqual(enabledOpts.graphNavigationMode, 'enabled');

  const disabledOpts = parseCliArgs(['--no-sloptimize', '--no-graph-nav']);
  assert.strictEqual(disabledOpts.sloptimizeMode, 'disabled');
  assert.strictEqual(disabledOpts.graphNavigationMode, 'disabled');

  for (const [raw, expected] of [
    ['auto', 'auto'],
    ['enabled', 'enabled'],
    ['disabled', 'disabled'],
    ['on', 'enabled'],
    ['off', 'disabled'],
    ['true', 'enabled'],
    ['false', 'disabled'],
    ['1', 'enabled'],
    ['0', 'disabled'],
  ]) {
    const parsed = parseCliArgs([`--sloptimize=${raw}`, `--graph-nav=${raw}`]);
    assert.strictEqual(parsed.sloptimizeMode, expected);
    assert.strictEqual(parsed.graphNavigationMode, expected);
  }

  for (const badArgs of [
    ['--sloptimize=invalid'],
    ['--sloptimize='],
    ['--graph-nav=bogus'],
    ['--graph-nav='],
    ['--bogus-flag'],
  ]) {
    assert.throws(() => parseCliArgs(badArgs), /Invalid --|Unknown installer option/);
  }

  const sandbox = tmpDir('ph-cli-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const xdgDir = path.join(sandbox, 'xdg');
    const crewDir = path.join(sandbox, 'crew');
    fs.mkdirSync(fakeHome, { recursive: true });

    const isoEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
    };

    const okRun = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--dry-run', '--no-pull', '--json', '--sloptimize=enabled', '--no-graph-nav'],
      { encoding: 'utf8', env: isoEnv, timeout: 8000 }
    );
    assert.strictEqual(okRun.status, 0, okRun.stderr);
    const report = JSON.parse(okRun.stdout);
    assert.strictEqual(report.dryRun, true);
    assert.strictEqual(report.tooling.sloptimize, 'enabled');
    assert.strictEqual(report.tooling.graphNavigation, 'disabled');
    assert.strictEqual(report.toolingConfig.persisted, false);
    assert.strictEqual(fs.existsSync(xdgDir), false, '--dry-run must not create XDG_CONFIG_HOME');
    assert.strictEqual(fs.existsSync(crewDir), false, '--dry-run must not create CREW_CONFIG_DIR');

    for (const invalidFlag of ['--sloptimize=invalid', '--graph-nav=bogus']) {
      const badRun = spawnSync(process.execPath, [INSTALLER_PATH, '--dry-run', '--no-pull', invalidFlag], {
        encoding: 'utf8',
        env: isoEnv,
        timeout: 8000,
      });
      assert.strictEqual(badRun.status, 1);
      assert.match(badRun.stderr, /Invalid --/);
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(b) CREW_SLOPTIMIZE_MODE / CREW_GRAPH_NAVIGATION_MODE env and registry inheritance from Crew', () => {
  const sandbox = tmpDir('ph-inherit-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const xdgDir = path.join(sandbox, 'xdg');
    const crewDir = path.join(sandbox, 'crew');
    const promptsDir = path.join(sandbox, 'prompts');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(xdgDir, 'propellerhead'), { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(promptsDir, { recursive: true });

    const stPrompt = path.join(promptsDir, 'sloptimize.md');
    const gnPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(stPrompt, '# SlopTimize\n');
    fs.writeFileSync(gnPrompt, '# Graph Nav\n');

    // Pre-seed standalone config.json to verify existing keys survive atomic merge
    const cfgFile = path.join(xdgDir, 'propellerhead', 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ defaultLevel: 'paranoid', defaultPersona: 'dani' }, null, 2));

    // 1. Subprocess inherits CREW_* env vars from Crew installer
    const inheritedEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
      CREW_SLOPTIMIZE_MODE: 'disabled',
      CREW_GRAPH_NAVIGATION_MODE: 'enabled',
      CREW_SLOPTIMIZE_PROMPT: stPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: gnPrompt,
      ST_DISABLED: '1',
    };
    const subRes = spawnSync(process.execPath, [INSTALLER_PATH, '--no-pull', '--json'], {
      encoding: 'utf8',
      env: inheritedEnv,
      timeout: 8000,
    });
    assert.strictEqual(subRes.status, 0, subRes.stderr);
    const subReport = JSON.parse(subRes.stdout);
    assert.strictEqual(subReport.tooling.sloptimize, 'disabled');
    assert.strictEqual(subReport.tooling.graphNavigation, 'enabled');
    assert.strictEqual(subReport.tooling.stDisabled, true);

    const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.strictEqual(saved.defaultLevel, 'paranoid');
    assert.strictEqual(saved.defaultPersona, 'dani');
    assert.strictEqual(saved.toolingIntegration.sloptimize, 'disabled');
    assert.strictEqual(saved.toolingIntegration.graphNavigation, 'enabled');
    assert.strictEqual(saved.toolingIntegration.sloptimizePromptPath, stPrompt);
    assert.strictEqual(saved.toolingIntegration.graphNavigationPromptPath, gnPrompt);

    // 2. Explicit CLI flags override inherited CREW_* env vars
    const overrideRes = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--json', '--sloptimize=enabled', '--no-graph-nav'],
      { encoding: 'utf8', env: inheritedEnv, timeout: 8000 }
    );
    assert.strictEqual(overrideRes.status, 0, overrideRes.stderr);
    const overrideReport = JSON.parse(overrideRes.stdout);
    assert.strictEqual(overrideReport.tooling.sloptimize, 'enabled');
    assert.strictEqual(overrideReport.tooling.graphNavigation, 'disabled');

    // 3. Fallback inheritance from $CREW_CONFIG_DIR/registry.json when env vars & CLI flags are absent
    const freshXdg = path.join(sandbox, 'xdg-registry');
    fs.writeFileSync(
      path.join(crewDir, 'registry.json'),
      JSON.stringify({
        executiveModel: {
          sloptimizePromptPath: stPrompt,
          graphNavigationPromptPath: gnPrompt,
          toolingIntegration: {
            sloptimize: 'enabled',
            graphNavigation: 'disabled',
          },
        },
      })
    );
    const regReport = syncAllHarnesses({
      autoPull: false,
      env: {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: freshXdg,
        CREW_CONFIG_DIR: crewDir,
        PATH: '',
      },
    });
    assert.strictEqual(regReport.tooling.sloptimize, 'enabled');
    assert.strictEqual(regReport.tooling.graphNavigation, 'disabled');
    assert.strictEqual(regReport.tooling.sloptimizePromptPath, stPrompt);
    assert.strictEqual(regReport.tooling.graphNavigationPromptPath, gnPrompt);
    const regSaved = JSON.parse(fs.readFileSync(toolingConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: freshXdg }), 'utf8'));
    assert.strictEqual(regSaved.toolingIntegration.sloptimize, 'enabled');
    assert.strictEqual(regSaved.toolingIntegration.graphNavigation, 'disabled');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(c) environment-validated lazy-load for both sloptimize and graph-navigation', () => {
  const sandbox = tmpDir('ph-lazyload-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const xdgDir = path.join(sandbox, 'xdg');
    const crewDir = path.join(sandbox, 'crew');
    const stateDir = path.join(sandbox, 'state');
    const binDir = path.join(sandbox, 'bin');
    const promptsDir = path.join(sandbox, 'prompts');
    const graphRepo = path.join(sandbox, 'repo-with-graph');
    const emptyRepo = path.join(sandbox, 'repo-empty');

    for (const d of [fakeHome, xdgDir, crewDir, stateDir, binDir, promptsDir, path.join(graphRepo, '.crew'), emptyRepo]) {
      fs.mkdirSync(d, { recursive: true });
    }
    writeExecutableStub(binDir, 'st');
    const pathGraphBin = writeExecutableStub(binDir, 'crew-graph');
    fs.writeFileSync(path.join(graphRepo, '.crew', 'graph.json'), '{"nodes":[]}');

    const stPrompt = path.join(promptsDir, 'sloptimize.md');
    const gnPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(stPrompt, '# SlopTimize\n');
    fs.writeFileSync(gnPrompt, '# Graph Nav\n');

    const baseEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PROPELLERHEAD_STATE_DIR: stateDir,
      CREW_SOLO_PERSONA: 'propellerhead',
      CREW_SLOPTIMIZE_PROMPT: stPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: gnPrompt,
    };

    // 1. auto + st & crew-graph on PATH + .crew/graph.json -> both active and prompt paths resolved
    const readyEnv = { ...baseEnv, PATH: binDir };
    assert.strictEqual(findCrewGraphExecutable(readyEnv), pathGraphBin);
    const readyState = resolveRuntimeToolingState(graphRepo, readyEnv);
    assert.strictEqual(readyState.sloptimizeActive, true);
    assert.strictEqual(readyState.graphActive, true);
    assert.strictEqual(readyState.probe.hasCrewGraph, true);
    assert.strictEqual(readyState.probe.hasWorktreeGraph, true);
    assert.strictEqual(readyState.probe.ownedByFlashmob, false);
    assert.strictEqual(readyState.sloptimizePromptPath, stPrompt);
    assert.strictEqual(readyState.graphNavigationPromptPath, gnPrompt);

    const readyStart = spawnSync(process.execPath, [SESSION_START_PATH], {
      input: JSON.stringify({ session_id: 'LL-READY', source: 'startup', cwd: graphRepo }),
      encoding: 'utf8',
      env: readyEnv,
      timeout: 8000,
    });
    assert.strictEqual(readyStart.status, 0, readyStart.stderr);
    const readyCtx = JSON.parse(readyStart.stdout).hookSpecificOutput.additionalContext;
    assert.ok(readyCtx.includes('SlopTimize (st): active'), 'SessionStart must activate SlopTimize when st is present');
    assert.ok(readyCtx.includes('$CREW_SLOPTIMIZE_PROMPT'), 'SessionStart must emit lazy-load $CREW_SLOPTIMIZE_PROMPT hint');
    assert.ok(readyCtx.includes('Graph Navigation: active'), 'SessionStart must activate Graph Navigation when graph is present');
    assert.ok(readyCtx.includes('crew-graph'), 'SessionStart must advertise crew-graph capability');
    assert.ok(readyCtx.includes('$CREW_GRAPH_NAVIGATION_PROMPT'), 'SessionStart must emit lazy-load $CREW_GRAPH_NAVIGATION_PROMPT hint');
    assert.ok(!readyCtx.includes(sandbox), 'SessionStart output must never leak raw host temp/prompt paths (INV-13)');

    // 1b. auto + crew-graph in $XDG_CONFIG_HOME/crew/bin/crew-graph (empty PATH) -> detected & active
    const xdgBinDir = path.join(xdgDir, 'crew', 'bin');
    fs.mkdirSync(xdgBinDir, { recursive: true });
    const xdgGraphBin = path.join(xdgBinDir, process.platform === 'win32' ? 'crew-graph.exe' : 'crew-graph');
    fs.writeFileSync(xdgGraphBin, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    if (process.platform !== 'win32') fs.chmodSync(xdgGraphBin, 0o755);

    const xdgOnlyEnv = { ...baseEnv, PATH: '' };
    assert.strictEqual(findCrewGraphExecutable(xdgOnlyEnv), path.resolve(xdgGraphBin));
    const xdgProbe = probeWorktreeTooling(graphRepo, xdgOnlyEnv);
    assert.strictEqual(xdgProbe.hasSt, false);
    assert.strictEqual(xdgProbe.hasCrewGraph, true);
    assert.strictEqual(xdgProbe.hasWorktreeGraph, true);
    assert.strictEqual(xdgProbe.isGraphReady, true);
    const xdgState = resolveRuntimeToolingState(graphRepo, xdgOnlyEnv);
    assert.strictEqual(xdgState.sloptimizeActive, false);
    assert.strictEqual(xdgState.graphActive, true);
    assert.strictEqual(xdgState.graphNavigationPromptPath, gnPrompt);
    assert.match(formatStandaloneToolingContext(graphRepo, xdgOnlyEnv), /Graph Navigation: active \(mode=auto, crew-graph\)/);

    // 1b2. CrewFlashMob ownership surfaces read-only owner hint in SessionStart/tooling context
    fs.writeFileSync(path.join(crewDir, 'graph-owner.json'), JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob' }));
    assert.match(
      formatStandaloneToolingContext(graphRepo, xdgOnlyEnv),
      /Graph Navigation: active \(mode=auto, crew-graph, owner=crew-flashmob read-only\)/
    );
    fs.unlinkSync(path.join(crewDir, 'graph-owner.json'));

    // 1c. Symlinked $XDG_CONFIG_HOME/crew/bin/crew-graph is rejected fail-closed
    const symXdg = path.join(sandbox, 'xdg-symlink');
    const symXdgBinDir = path.join(symXdg, 'crew', 'bin');
    fs.mkdirSync(symXdgBinDir, { recursive: true });
    fs.symlinkSync(
      xdgGraphBin,
      path.join(symXdgBinDir, process.platform === 'win32' ? 'crew-graph.exe' : 'crew-graph')
    );
    const symXdgEnv = { ...baseEnv, XDG_CONFIG_HOME: symXdg, PATH: '' };
    assert.strictEqual(findCrewGraphExecutable(symXdgEnv), null);
    assert.strictEqual(probeWorktreeTooling(graphRepo, symXdgEnv).hasCrewGraph, false);

    // Clean up xdgGraphBin before testing completely unconfigured empty-PATH state
    fs.unlinkSync(xdgGraphBin);

    // 2. auto + binaries on PATH + empty worktree -> st active, graph-nav skipped
    const noGraphState = resolveRuntimeToolingState(emptyRepo, readyEnv);
    assert.strictEqual(noGraphState.sloptimizeActive, true);
    assert.strictEqual(noGraphState.graphActive, false);
    assert.strictEqual(noGraphState.graphNavigationPromptPath, null);

    // 3. auto + empty PATH -> neither active, formatStandaloneToolingContext emits 0 bytes
    const emptyPathEnv = { ...baseEnv, PATH: '' };
    const unconfiguredState = resolveRuntimeToolingState(emptyRepo, emptyPathEnv);
    assert.strictEqual(unconfiguredState.sloptimizeActive, false);
    assert.strictEqual(unconfiguredState.graphActive, false);
    assert.strictEqual(formatStandaloneToolingContext(emptyRepo, emptyPathEnv), '');

    // 4. Symlinked prompt path is rejected fail-closed
    const symPromptDir = path.join(sandbox, 'sym-prompts');
    fs.mkdirSync(symPromptDir, { recursive: true });
    const symStPrompt = path.join(symPromptDir, 'sloptimize.md');
    fs.symlinkSync(stPrompt, symStPrompt);
    const symState = resolveRuntimeToolingState(graphRepo, { ...readyEnv, CREW_SLOPTIMIZE_PROMPT: symStPrompt });
    assert.strictEqual(symState.sloptimizeActive, true);
    assert.strictEqual(symState.sloptimizePromptPath, null);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(d) clean opt-out (disabled, ST_DISABLED=1, and st absent) suppresses st prefixing and graph tools', () => {
  const sandbox = tmpDir('ph-optout-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const xdgDir = path.join(sandbox, 'xdg');
    const crewDir = path.join(sandbox, 'crew');
    const stateDir = path.join(sandbox, 'state');
    const binDir = path.join(sandbox, 'bin');
    const promptsDir = path.join(sandbox, 'prompts');
    const graphRepo = path.join(sandbox, 'repo');

    for (const d of [fakeHome, xdgDir, crewDir, stateDir, binDir, promptsDir, path.join(graphRepo, '.crew')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    writeExecutableStub(binDir, 'st');
    writeExecutableStub(binDir, 'crew-graph');
    fs.writeFileSync(path.join(graphRepo, '.crew', 'graph.json'), '{"nodes":[]}');
    const stPrompt = path.join(promptsDir, 'sloptimize.md');
    const gnPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(stPrompt, '# SlopTimize\n');
    fs.writeFileSync(gnPrompt, '# Graph Nav\n');

    const baseEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PROPELLERHEAD_STATE_DIR: stateDir,
      CREW_SOLO_PERSONA: 'propellerhead',
      CREW_SLOPTIMIZE_PROMPT: stPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: gnPrompt,
    };

    // 1. Persisted disabled via installer (--no-sloptimize --no-graph-nav) even when st + graph exist
    syncAllHarnesses({
      autoPull: false,
      sloptimizeMode: 'disabled',
      graphNavigationMode: 'disabled',
      env: { ...baseEnv, PATH: '' },
    });

    const disabledEnv = { ...baseEnv, PATH: binDir };
    const disabledState = resolveRuntimeToolingState(graphRepo, disabledEnv);
    assert.strictEqual(disabledState.sloptimizeMode, 'disabled');
    assert.strictEqual(disabledState.graphNavigationMode, 'disabled');
    assert.strictEqual(disabledState.sloptimizeActive, false);
    assert.strictEqual(disabledState.graphActive, false);
    assert.strictEqual(disabledState.sloptimizePromptPath, null);
    assert.strictEqual(disabledState.graphNavigationPromptPath, null);

    const disabledStart = spawnSync(process.execPath, [SESSION_START_PATH], {
      input: JSON.stringify({ session_id: 'OPT-DIS', source: 'startup', cwd: graphRepo }),
      encoding: 'utf8',
      env: disabledEnv,
      timeout: 8000,
    });
    assert.strictEqual(disabledStart.status, 0, disabledStart.stderr);
    const disabledCtx = JSON.parse(disabledStart.stdout).hookSpecificOutput.additionalContext;
    assert.match(disabledCtx, /SlopTimize \(st\): disabled.*zero st prefixing/);
    assert.match(disabledCtx, /Graph Navigation: disabled.*skip graph tools/);

    // 2. ST_DISABLED=1 overrides persisted enabled mode even with st on PATH
    syncAllHarnesses({
      autoPull: false,
      sloptimizeMode: 'enabled',
      graphNavigationMode: 'enabled',
      env: { ...baseEnv, PATH: '' },
    });
    const stDisabledEnv = { ...baseEnv, PATH: binDir, ST_DISABLED: '1' };
    const stDisabledState = resolveRuntimeToolingState(graphRepo, stDisabledEnv);
    assert.strictEqual(stDisabledState.stDisabled, true);
    assert.strictEqual(stDisabledState.sloptimizeActive, false);
    assert.strictEqual(stDisabledState.sloptimizePromptPath, null);
    assert.match(formatStandaloneToolingContext(graphRepo, stDisabledEnv), /SlopTimize \(st\): disabled.*zero st prefixing/);

    // 3. Persisted enabled mode with st/propeller-graph absent from PATH fails gracefully without prefixing st
    const absentEnv = { ...baseEnv, PATH: '' };
    const absentState = resolveRuntimeToolingState(graphRepo, absentEnv);
    assert.strictEqual(absentState.sloptimizeActive, false);
    assert.strictEqual(absentState.graphActive, false);
    const absentCtx = formatStandaloneToolingContext(graphRepo, absentEnv);
    assert.match(absentCtx, /SlopTimize \(st\): unavailable.*zero st prefixing/);
    assert.match(absentCtx, /Graph Navigation: unavailable.*ordinary search\/reads/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(e) zero eager full-guide prompt bloat or hardcoded local user paths in repo instructions and tracked files', () => {
  const legacyGraphTool = ['rusty', 'graphify'].join('');
  const bloatMarkers = [
    'st search SYMBOL',
    'st graph query',
    'st graph path',
    'st tee --key',
    'st gain --history',
    'propeller-graph query',
    'propeller-graph explain',
    'propeller-graph path',
    'propeller-graph scan',
    'crew-graph query',
    'crew-graph explain',
    'crew-graph path',
    'crew-graph scan',
    `${legacyGraphTool} query`,
    `${legacyGraphTool} explain`,
    `${legacyGraphTool} path`,
    `${legacyGraphTool} scan`,
    'Tool Routing',
    'ST_GRAPH_BENCHMARK_SAMPLE',
  ];

  const instructionFiles = [
    'AGENTS.md',
    'rules/propellerhead.mdc',
    '.github/copilot-instructions.md',
    ...fs.readdirSync(path.join(ROOT, 'agents')).map((f) => path.join('agents', f)),
    ...fs
      .readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join('skills', d.name, 'SKILL.md')),
  ];

  for (const rel of instructionFiles) {
    const content = readText(rel);
    for (const marker of bloatMarkers) {
      assert.ok(!content.includes(marker), `${rel} must not inline full-guide bloat marker: ${marker}`);
    }
  }

  let files = [];
  try {
    files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .map((s) => s.trim())
      .filter((f) => f && !/\.(jpg|png|gif|ico|webp)$/i.test(f));
  } catch {
    files = [...instructionFiles];
  }
  for (const extra of ['.gitignore', 'hooks/tooling.js', 'scripts/codex-config.js', 'test/graph-nav.test.js']) {
    if (!files.includes(extra)) files.push(extra);
  }

  const realLocalPathRe = new RegExp('/(?:' + 'Users|home)/' + '[A-Za-z0-9_-]+');
  const winLocalPathRe = new RegExp('[A-Za-z]:\\\\' + 'Users\\\\[A-Za-z0-9._-]+');

  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    assert.ok(!realLocalPathRe.test(text), `${rel} must not contain a hardcoded local home path`);
    assert.ok(!winLocalPathRe.test(text), `${rel} must not contain a hardcoded Windows local home path`);
  }
});

test('.gitignore protects /.crew/graph.json, /.propellerhead-graph/, and /.sloptimize/ while keeping .crew/sparks.example.yaml and ordinary source files tracked', () => {
  const gitignorePath = path.join(ROOT, '.gitignore');
  assert.strictEqual(fs.existsSync(gitignorePath), true, '.gitignore must exist');

  const lines = fs
    .readFileSync(gitignorePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  assert.ok(lines.includes('/.crew/graph.json'), '.gitignore must contain /.crew/graph.json');
  assert.ok(lines.includes('/.propellerhead-graph/'), '.gitignore must contain /.propellerhead-graph/');
  assert.ok(lines.includes('/.sloptimize/'), '.gitignore must contain /.sloptimize/');

  const tmpRepo = tmpDir('ph-gitignore-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
    fs.copyFileSync(gitignorePath, path.join(tmpRepo, '.gitignore'));

    const ignoredCrewGraph = spawnSync('git', ['check-ignore', '-q', '.crew/graph.json'], { cwd: tmpRepo });
    assert.strictEqual(ignoredCrewGraph.status, 0, '.crew/graph.json must be gitignored');

    const trackedSparks = spawnSync('git', ['check-ignore', '-q', '.crew/sparks.example.yaml'], { cwd: tmpRepo });
    assert.strictEqual(trackedSparks.status, 1, '.crew/sparks.example.yaml must NOT be ignored');

    const ignoredGraph = spawnSync('git', ['check-ignore', '-q', '.propellerhead-graph/graph.json'], { cwd: tmpRepo });
    assert.strictEqual(ignoredGraph.status, 0, '.propellerhead-graph/graph.json must be gitignored');

    const ignoredDir = spawnSync('git', ['check-ignore', '-q', '.propellerhead-graph/'], { cwd: tmpRepo });
    assert.strictEqual(ignoredDir.status, 0, '.propellerhead-graph/ must be gitignored');

    const ignoredSloptimizeDir = spawnSync('git', ['check-ignore', '-q', '.sloptimize/'], { cwd: tmpRepo });
    assert.strictEqual(ignoredSloptimizeDir.status, 0, '.sloptimize/ must be gitignored');

    const ignoredSloptimizeCache = spawnSync('git', ['check-ignore', '-q', '.sloptimize/cache.json'], { cwd: tmpRepo });
    assert.strictEqual(ignoredSloptimizeCache.status, 0, '.sloptimize/cache.json must be gitignored');

    const trackedAgents = spawnSync('git', ['check-ignore', '-q', 'AGENTS.md'], { cwd: tmpRepo });
    assert.strictEqual(trackedAgents.status, 1, 'AGENTS.md must not be ignored by .gitignore');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
