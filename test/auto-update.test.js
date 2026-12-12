'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  DEFAULT_INTERVAL_HOURS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  HARDENED_GIT_FLAGS,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  isRunningInCliHarness,
  resolveAutoUpdatePaths,
  shouldDeferToFlashMob,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  fetchJsonHttps,
  applyPropellerHeadUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  runCli,
} = require('../lib/auto-update');
const { triggerSoloAutoUpdate } = require('../hooks/session-start');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'ph-auto-upd-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function createCleanEnv(cfgDir, extra = {}) {
  const base = { ...process.env };
  for (const key of [
    'CREW_HARNESS',
    'CREW_APP',
    'CREW_RUN_ID',
    'CREW_ACTIVE_PERSONA',
    'CREW_SOLO_PERSONA',
    'CREW_ENABLED',
    'CREW_EAGER_LOAD',
    'CREW_ENCLAVE',
    'CREW_NO_NETWORK',
    'CREW_AUTO_UPDATE',
    'CREW_AUTO_UPDATE_PERSONAS',
    'CREW_AUTO_UPDATE_ALLOW_IN_TEST',
    'PROPELLERHEAD_AUTO_UPDATE',
    'PROPELLERHEAD_LEVEL',
    'PROPELLERHEAD_AUTO_ACTIVATE',
    'PROPELLERHEAD_STATE_DIR',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'CODEX_CI',
    'ANTIGRAVITY_CLI',
    'AGY_SESSION_ID',
    'ANTIGRAVITY_AGENT',
    'GROK_SESSION_ID',
    'GROK_HOOK_EVENT',
    'GROK_WORKSPACE_ROOT',
    'CURSOR_PLUGIN_ROOT',
    'CURSOR_TRACE_ID',
    'GEMINI_CLI',
    'GEMINI_EXTENSION_ROOT',
    'COPILOT_CLI',
    'GITHUB_COPILOT_CLI',
    'OPENCODE_SESSION_ID',
    'KILO_SESSION_ID',
    'PI_CODING_AGENT_DIR',
    'OMP_SESSION_ID',
  ]) {
    delete base[key];
  }
  return { ...base, CREW_CONFIG_DIR: cfgDir, ...extra };
}

test('1. semver comparison, 24-hour default interval validation, and due-time math', () => {
  assert.equal(DEFAULT_INTERVAL_HOURS, 24);
  assert.equal(normalizeSemver('v0.2.4'), '0.2.4');
  assert.equal(normalizeSemver('0.2.3'), '0.2.3');
  assert.equal(normalizeSemver('not-a-version'), null);
  assert.equal(normalizeSemver('0.2.3; rm -rf /'), null);

  assert.equal(compareSemver('0.2.4', '0.2.3'), 1);
  assert.equal(compareSemver('0.2.3', '0.2.3'), 0);
  assert.equal(compareSemver('0.2.2', '0.2.3'), -1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.2.4', '0.2.4-rc.1'), 1);

  assert.equal(parseIntervalHours(undefined), 24);
  assert.equal(parseIntervalHours(1), 1);
  assert.equal(parseIntervalHours(24), 24);
  assert.equal(parseIntervalHours(168), 168);
  assert.throws(() => parseIntervalHours(0), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(169), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours('abc'), /Invalid auto-update interval/i);

  const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;

  assert.equal(isUpdateCheckDue({ enabled: true, intervalHours: 24, lastCheckedAt: null }, baseMs).due, true);
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + dayMs - 60_000
    ).due,
    false
  );
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + dayMs
    ).due,
    true
  );
  assert.equal(
    isUpdateCheckDue({ enabled: false, intervalHours: 24, lastCheckedAt: null }, baseMs).due,
    false
  );
});

test('2. CrewFlashMob deferral respects flashmob.json, auto-update.json toggles, env override, and symlink fail-closed', async () => {
  const tmp = makeTempDir('ph-auto-upd-defer-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'propellerhead', version: '0.2.3' }), 'utf8');

  try {
    const cliEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    const { flashmobRegistryPath, flashmobConfigPath } = resolveAutoUpdatePaths(cliEnv);

    // (a) Absent flashmob.json -> does NOT defer
    assert.equal(shouldDeferToFlashMob(cliEnv).defer, false);
    assert.equal(shouldDeferToFlashMob(cliEnv).reason, 'flashmob_not_installed');

    // (b) Present flashmob.json + absent auto-update.json -> defers to CrewFlashMob (0 network calls)
    fs.mkdirSync(path.dirname(flashmobRegistryPath), { recursive: true });
    fs.writeFileSync(flashmobRegistryPath, JSON.stringify({ id: 'flashmob', version: '0.8.9' }), 'utf8');
    assert.deepEqual(shouldDeferToFlashMob(cliEnv), { defer: true, reason: 'flashmob_active' });

    const deferredRes = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT be called when deferred to CrewFlashMob');
      },
    });
    assert.equal(deferredRes.ok, true);
    assert.equal(deferredRes.checked, false);
    assert.equal(deferredRes.updated, false);
    assert.equal(deferredRes.deferred, true);
    assert.equal(deferredRes.status, 'deferred_to_flashmob');

    const deferredSpawn = maybeSpawnBackgroundUpdateCheck({
      env: cliEnv,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run when deferred to CrewFlashMob');
      },
    });
    assert.equal(deferredSpawn.spawned, false);
    assert.equal(deferredSpawn.reason, 'deferred_to_flashmob');

    // (c) Explicit enabled: true & updatePersonas: true -> defers
    fs.writeFileSync(flashmobConfigPath, JSON.stringify({ enabled: true, updatePersonas: true }), 'utf8');
    assert.deepEqual(shouldDeferToFlashMob(cliEnv), { defer: true, reason: 'flashmob_active' });

    // (d) FlashMob enabled: false -> does NOT defer
    fs.writeFileSync(flashmobConfigPath, JSON.stringify({ enabled: false, updatePersonas: true }), 'utf8');
    assert.deepEqual(shouldDeferToFlashMob(cliEnv), { defer: false, reason: 'flashmob_disabled' });

    // (e) FlashMob updatePersonas: false -> does NOT defer
    fs.writeFileSync(flashmobConfigPath, JSON.stringify({ enabled: true, updatePersonas: false }), 'utf8');
    assert.deepEqual(shouldDeferToFlashMob(cliEnv), { defer: false, reason: 'flashmob_personas_disabled' });

    // (f) CREW_AUTO_UPDATE_PERSONAS=0 -> does NOT defer
    fs.writeFileSync(flashmobConfigPath, JSON.stringify({ enabled: true, updatePersonas: true }), 'utf8');
    const noPersonasEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', CREW_AUTO_UPDATE_PERSONAS: '0' });
    assert.deepEqual(shouldDeferToFlashMob(noPersonasEnv), { defer: false, reason: 'flashmob_personas_disabled_env' });

    // (g) Symlinked flashmob.json -> fail closed (does NOT defer)
    const targetFile = path.join(tmp, 'evil-flashmob.json');
    fs.writeFileSync(targetFile, JSON.stringify({ id: 'flashmob' }), 'utf8');
    fs.unlinkSync(flashmobRegistryPath);
    fs.symlinkSync(targetFile, flashmobRegistryPath);
    assert.deepEqual(shouldDeferToFlashMob(cliEnv), { defer: false, reason: 'flashmob_registry_invalid' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. atomic state (0o600) in $CREW_CONFIG_DIR/auto-update/propellerhead.json, symlink refusal, env kill-switch, and 5m stale lock recovery', async () => {
  const tmp = makeTempDir('ph-auto-upd-state-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'propellerhead', version: '0.2.3' }), 'utf8');

  try {
    const env = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    const { stateDir, statePath, lockPath } = resolveAutoUpdatePaths(env);
    assert.equal(statePath, path.join(cfgDir, 'auto-update', 'propellerhead.json'));

    const written = writeAutoUpdateState(
      { enabled: true, intervalHours: 24, lastCheckStatus: 'up_to_date', latestVersion: '0.2.3' },
      { env, rootDir: fakeRoot }
    );
    assert.equal(written.persona, 'propellerhead');
    assert.equal(written.intervalHours, 24);
    assert.equal(fs.existsSync(statePath), true);
    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(statePath).mode & 0o777;
      assert.equal(mode, 0o600, 'auto-update state file must have 0o600 permissions');
    }

    // Env kill-switches override persisted enabled=true
    assert.equal(readAutoUpdateState({ env: { ...env, CREW_AUTO_UPDATE: '0' }, rootDir: fakeRoot }).enabled, false);
    assert.equal(readAutoUpdateState({ env: { ...env, PROPELLERHEAD_AUTO_UPDATE: 'off' }, rootDir: fakeRoot }).enabled, false);

    // Symlinked state file refuses write fail-closed
    const outsideTarget = path.join(tmp, 'outside.json');
    fs.writeFileSync(outsideTarget, '{}', 'utf8');
    fs.unlinkSync(statePath);
    fs.symlinkSync(outsideTarget, statePath);
    assert.throws(() => writeAutoUpdateState({ enabled: true }, { env, rootDir: fakeRoot }), /Refusing symlink/);
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), '{}');
    fs.unlinkSync(statePath);

    // Symlinked parent auto-update dir refuses read/write fail-closed
    const symDirTarget = path.join(tmp, 'sym-dir');
    fs.mkdirSync(symDirTarget, { recursive: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.symlinkSync(symDirTarget, stateDir);
    assert.throws(() => writeAutoUpdateState({ enabled: true }, { env, rootDir: fakeRoot }), /Refusing symlink/);
    fs.unlinkSync(stateDir);

    // Symlinked lock file blocks background spawn safely
    fs.mkdirSync(stateDir, { recursive: true });
    fs.symlinkSync(outsideTarget, lockPath);
    const symLockSpawn = maybeSpawnBackgroundUpdateCheck({
      env,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run on symlinked lock');
      },
    });
    assert.equal(symLockSpawn.spawned, false);
    assert.equal(symLockSpawn.reason, 'lock_error');
    fs.unlinkSync(lockPath);

    // Fresh lock blocks concurrent check; stale (>5m) lock is recovered automatically
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999 }), { mode: 0o600 });
    fs.utimesSync(lockPath, new Date(t0 - 60_000), new Date(t0 - 60_000));
    const lockedRes = await checkAndMaybeAutoUpdate({
      env,
      rootDir: fakeRoot,
      nowMs: t0,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run while fresh lock active');
      },
    });
    assert.equal(lockedRes.checked, false);
    assert.equal(lockedRes.status, 'locked');

    // Backdate lock > 5 minutes -> stale lock is cleared and check runs
    fs.utimesSync(lockPath, new Date(t0 - 6 * 60_000), new Date(t0 - 6 * 60_000));
    const recoveredRes = await checkAndMaybeAutoUpdate({
      env,
      rootDir: fakeRoot,
      nowMs: t0,
      force: true,
      fetchLatest: async () => ({ ok: true, version: '0.2.3', source: 'mock' }),
    });
    assert.equal(recoveredRes.checked, true);
    assert.equal(recoveredRes.status, 'up_to_date');
    assert.equal(fs.existsSync(lockPath), false, 'lockfile must be cleaned up after check');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. guards enforce 24h cadence, Crew Desktop (CREW_APP=1), enclave/no-network, and NODE_TEST_CONTEXT', async () => {
  const tmp = makeTempDir('ph-auto-upd-guards-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'propellerhead', version: '0.2.3' }), 'utf8');

  try {
    const t0 = Date.parse('2026-12-12T00:00:00.000Z');

    // (a) Crew Desktop (`CREW_APP=1`, even if CLAUDECODE=1 inherited) -> never applies update, never spawns
    let applyCalls = 0;
    const desktopEnv = createCleanEnv(cfgDir, { CREW_APP: '1', CLAUDECODE: '1' });
    assert.equal(isRunningInCliHarness(desktopEnv).isCliHarness, false);
    assert.equal(isRunningInCliHarness(desktopEnv).harness, 'crew');

    const desktopRes = await checkAndMaybeAutoUpdate({
      env: desktopEnv,
      rootDir: fakeRoot,
      nowMs: t0,
      fetchLatest: async () => ({ ok: true, version: '0.2.4', source: 'mock' }),
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.2.4' };
      },
    });
    assert.equal(desktopRes.ok, true);
    assert.equal(desktopRes.checked, true);
    assert.equal(desktopRes.updated, false);
    assert.equal(desktopRes.status, 'skipped_non_cli');
    assert.equal(applyCalls, 0);

    const desktopSpawn = maybeSpawnBackgroundUpdateCheck({
      env: desktopEnv,
      nowMs: t0 + 48 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run under CREW_APP=1');
      },
    });
    assert.equal(desktopSpawn.spawned, false);
    assert.equal(desktopSpawn.reason, 'non_cli_harness');

    // (b) Inside CLI harness 12h later -> throttled (< 24h since t0)
    let fetchCalls = 0;
    const claudeEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    const throttledRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 12 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.2.4', source: 'mock' };
      },
    });
    assert.equal(throttledRes.checked, false);
    assert.equal(throttledRes.reason, 'not_due');
    assert.equal(fetchCalls, 0);

    // (c) Inside CLI harness 24h later -> due -> applies update automatically
    const updatedRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.2.4', source: 'mock' };
      },
      applyUpdate: async ({ latestVersion, harness }) => {
        applyCalls += 1;
        assert.equal(latestVersion, '0.2.4');
        assert.equal(harness, 'claude');
        return { ok: true, method: 'mock-install', installedVersion: '0.2.4' };
      },
    });
    assert.equal(updatedRes.ok, true);
    assert.equal(updatedRes.updated, true);
    assert.equal(updatedRes.status, 'updated');
    assert.equal(updatedRes.previousVersion, '0.2.3');
    assert.equal(updatedRes.installedVersion, '0.2.4');
    assert.equal(fetchCalls, 1);
    assert.equal(applyCalls, 1);

    // (d) Enclave & no-network hard-block even with force=true
    for (const extra of [{ CREW_ENCLAVE: '1' }, { CREW_NO_NETWORK: '1' }]) {
      const blockedEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', ...extra });
      const res = await checkAndMaybeAutoUpdate({
        env: blockedEnv,
        rootDir: fakeRoot,
        nowMs: t0 + 48 * 60 * 60 * 1000,
        force: true,
        fetchLatest: async () => {
          throw new Error('fetchLatest MUST NOT run in enclave/no-network mode');
        },
      });
      assert.equal(res.checked, false);
      assert.equal(res.status, 'skipped_enclave');

      const sp = maybeSpawnBackgroundUpdateCheck({
        env: blockedEnv,
        allowInTest: true,
        spawn: () => {
          throw new Error('spawn MUST NOT run in enclave/no-network mode');
        },
      });
      assert.equal(sp.spawned, false);
      assert.equal(sp.reason, 'enclave');
    }

    // (e) NODE_TEST_CONTEXT blocks background spawn unless allowInTest
    const testCtxRes = maybeSpawnBackgroundUpdateCheck({
      env: createCleanEnv(cfgDir, { CLAUDECODE: '1', NODE_TEST_CONTEXT: 'child-v8' }),
      spawn: () => {
        throw new Error('spawn MUST NOT run under NODE_TEST_CONTEXT');
      },
    });
    assert.equal(testCtxRes.spawned, false);
    assert.equal(testCtxRes.reason, 'test_context');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. dirty local git worktree refuses automatic overwrite and reports update_available', async () => {
  const tmp = makeTempDir('ph-auto-upd-dirty-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');

  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/openasocket/PropellerHead.git'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'propellerhead', version: '0.2.3' }), 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'wip\n', 'utf8');

    const env = createCleanEnv(cfgDir, { CODEX_THREAD_ID: 'thr-1' });
    const dirtyApply = applyPropellerHeadUpdate({ latestVersion: '0.2.4', rootDir: repo, env });
    assert.equal(dirtyApply.ok, false);
    assert.equal(dirtyApply.skippedDirtyWorktree, true);
    assert.match(dirtyApply.error, /uncommitted changes/i);

    const res = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => ({ ok: true, version: '0.2.4', source: 'mock' }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.checked, true);
    assert.equal(res.updated, false);
    assert.equal(res.updateAvailable, true);
    assert.equal(res.status, 'update_available');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. HTTPS-only URL guard, hardened shallow-clone standalone update, manifest verification, and temp cleanup', async () => {
  const tmp = makeTempDir('ph-auto-upd-clone-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const standaloneRoot = path.join(tmp, 'installed-plugin');
  fs.mkdirSync(standaloneRoot, { recursive: true });
  fs.writeFileSync(path.join(standaloneRoot, 'package.json'), JSON.stringify({ name: 'propellerhead', version: '0.2.3' }), 'utf8');

  try {
    await assert.rejects(() => fetchJsonHttps('http://api.github.com/repos/openasocket/PropellerHead/releases/latest'), /Refusing non-HTTPS/);
    await assert.rejects(() => fetchJsonHttps('file:///etc/passwd'), /Refusing non-HTTPS/);

    assert.deepEqual(HARDENED_GIT_FLAGS, [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.symlinks=false',
      '-c', 'protocol.file.allow=never',
    ]);

    const env = createCleanEnv(cfgDir, { CLAUDECODE: '1' });

    // (a) Manifest version mismatch in cloned release tag fails closed
    let mismatchTmpParent = null;
    const mismatchRes = applyPropellerHeadUpdate({
      latestVersion: '0.2.4',
      rootDir: standaloneRoot,
      env,
      runGit: (args) => {
        if (args[0] === 'clone') {
          const cloneDir = args[args.length - 1];
          mismatchTmpParent = path.dirname(cloneDir);
          fs.mkdirSync(cloneDir, { recursive: true });
          fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ version: '0.2.3' }), 'utf8');
          fs.writeFileSync(path.join(cloneDir, 'crew-persona.json'), JSON.stringify({ version: '0.2.3' }), 'utf8');
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      runInstall: () => {
        throw new Error('runInstall MUST NOT run on manifest mismatch');
      },
    });
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.error, /mismatch/i);
    assert.equal(fs.existsSync(mismatchTmpParent), false, 'temp clone dir must be cleaned up on mismatch');

    // (b) Matching cloned release tag verifies package.json + crew-persona.json and runs install-all.js --no-pull
    let seenCloneArgs = null;
    let seenInstallPath = null;
    let okTmpParent = null;
    const okRes = applyPropellerHeadUpdate({
      latestVersion: '0.2.4',
      rootDir: standaloneRoot,
      env,
      runGit: (args) => {
        seenCloneArgs = args;
        const cloneDir = args[args.length - 1];
        okTmpParent = path.dirname(cloneDir);
        fs.mkdirSync(path.join(cloneDir, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ version: '0.2.4' }), 'utf8');
        fs.writeFileSync(path.join(cloneDir, 'crew-persona.json'), JSON.stringify({ version: '0.2.4' }), 'utf8');
        fs.writeFileSync(path.join(cloneDir, 'scripts', 'install-all.js'), '// stub\n', 'utf8');
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      runInstall: (installScript) => {
        seenInstallPath = installScript;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.method, 'release-clone-install');
    assert.equal(okRes.installedVersion, '0.2.4');
    assert.deepEqual(seenCloneArgs.slice(0, 5), [
      'clone',
      '--depth',
      '1',
      '--branch',
      'v0.2.4',
    ]);
    assert.ok(seenInstallPath && seenInstallPath.endsWith(path.join('scripts', 'install-all.js')));
    assert.equal(fs.existsSync(okTmpParent), false, 'temp clone dir must be cleaned up after sync');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. CLI status/config/check --background and SessionStart/UserPromptSubmit hook wiring emit 0 bytes on standby', async () => {
  const tmp = makeTempDir('ph-auto-upd-cli-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const env = createCleanEnv(cfgDir, {
    HOME: tmp,
    USERPROFILE: tmp,
    PROPELLERHEAD_STATE_DIR: path.join(tmp, 'ph-state'),
    ANTIGRAVITY_CLI: '1',
  });

  try {
    // CLI --help
    const helpRes = await runCli(['--help'], { env, rootDir: REPO_ROOT });
    assert.equal(helpRes.ok, true);
    assert.match(helpRes.stdout, /24-hour solo auto-update/i);

    // CLI status --json <= 8192B and default intervalHours === 24
    const st0 = await runCli(['status', '--json'], { env, rootDir: REPO_ROOT });
    assert.equal(st0.ok, true);
    assert.ok(Buffer.byteLength(st0.stdout, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES);
    const st0Json = JSON.parse(st0.stdout);
    assert.equal(st0Json.enabled, true);
    assert.equal(st0Json.intervalHours, 24);
    assert.equal(st0Json.harness, 'antigravity');
    assert.equal(st0Json.isCliHarness, true);

    // CLI config --disable and --enable --interval-hours 12
    const cfgOff = await runCli(['config', '--disable', '--json'], { env, rootDir: REPO_ROOT });
    assert.equal(JSON.parse(cfgOff.stdout).enabled, false);
    const cfg12 = await runCli(['config', '--enable', '--interval-hours', '12', '--json'], { env, rootDir: REPO_ROOT });
    assert.equal(JSON.parse(cfg12.stdout).enabled, true);
    assert.equal(JSON.parse(cfg12.stdout).intervalHours, 12);
    await assert.rejects(() => runCli(['config', '--enable', '--disable'], { env, rootDir: REPO_ROOT }), /at most one/i);

    // CLI check --background emits 0 stdout/stderr bytes
    const bgRes = await runCli(['check', '--background', '--force'], {
      env,
      rootDir: REPO_ROOT,
      fetchLatest: async () => ({ ok: true, version: st0Json.installedVersion, source: 'mock' }),
    });
    assert.equal(bgRes.exitCode, 0);
    assert.equal(bgRes.stdout, '');
    assert.equal(bgRes.stderr, '');

    // triggerSoloAutoUpdate spawns detached unref'd background check when due
    const freshCfg = path.join(tmp, 'fresh-cfg');
    const freshEnv = createCleanEnv(freshCfg, { ANTIGRAVITY_CLI: '1' });
    const spawned = [];
    let unrefCalled = false;
    const trig = triggerSoloAutoUpdate({ session_id: 's1', cwd: tmp }, freshEnv, {
      allowInTest: true,
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return {
          unref() {
            unrefCalled = true;
          },
        };
      },
    });
    assert.equal(trig.spawned, true);
    assert.equal(trig.harness, 'antigravity');
    assert.equal(unrefCalled, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.stdio, 'ignore');
    assert.equal(spawned[0].opts.shell, false);
    assert.deepEqual(spawned[0].args.slice(-4), ['check', '--background', '--harness', 'antigravity']);

    // SessionStart & UserPromptSubmit emit 0 stdout/stderr bytes in standalone standby (with NODE_TEST_CONTEXT active)
    for (const [hookName, payload] of [
      ['session-start.js', { session_id: 'auto-upd-standby', cwd: tmp, source: 'startup' }],
      ['prompt.js', { session_id: 'auto-upd-standby', cwd: tmp, prompt: 'explain how git rebase works' }],
    ]) {
      const hookRun = spawnSync(process.execPath, [path.join(REPO_ROOT, 'hooks', hookName)], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env,
        timeout: 8000,
        shell: false,
      });
      assert.equal(hookRun.status, 0, `${hookName} stderr: ${hookRun.stderr}`);
      assert.equal(hookRun.stdout, '', `${hookName} must emit 0 stdout bytes on standby`);
      assert.equal(hookRun.stderr, '', `${hookName} must emit 0 stderr bytes on standby`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
