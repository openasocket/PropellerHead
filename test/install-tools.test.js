'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_TOOLS_PATH = path.join(ROOT, 'scripts', 'install-tools.js');

const {
  SCHEMA_VERSION,
  MIN_CREW_GRAPH_VERSION,
  MAX_JSON_BYTES,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  ALLOWED_WIN_PATHEXT,
  SCRUBBED_ENV_KEYS,
  EXTRA_PM_SCRUB_KEYS,
  resolveCrewGraphInstallDir,
  getReleaseAssetForPlatform,
  parseSha256Sums,
  verifyBinarySha256,
  placeCrewGraphBinary,
  installCrewGraphFromCargo,
  installCrewGraphFromRelease,
  fetchHttpsBufferAsync,
  fetchHttpsBufferSync,
  filterWindowsPathext,
  scrubChildEnv,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  normalizePlatform,
  selectTargetTools,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  formatReportJson,
  parseCliArgs,
  runCli,
} = require('../scripts/install-tools');

function makeTmpDir(t, prefix = 'ph-install-tools-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runInstallerCli(args, env = process.env) {
  return spawnSync(process.execPath, [INSTALL_TOOLS_PATH, ...args], {
    cwd: ROOT,
    shell: false,
    encoding: 'utf8',
    env,
  });
}

test('CLI --check --json, --list --json, and --dry-run --json across darwin, linux, and win32 without spawning installers', () => {
  assert.strictEqual(Object.keys(TOOL_CATALOG).length, 7);
  assert.deepStrictEqual(Object.keys(TOOL_CATALOG), Object.keys(TOOL_INSTALL_RECIPES));
  assert.strictEqual(MAX_JSON_BYTES, 8192);
  assert.ok(VALID_CATEGORIES.has('graph') && VALID_CATEGORIES.has('rust') && VALID_CATEGORIES.has('diagram') && VALID_CATEGORIES.has('all'));
  assert.ok(PACKAGE_MANAGER_BINARIES.npm && PACKAGE_MANAGER_BINARIES.cargo && PACKAGE_MANAGER_BINARIES.brew);

  for (const plat of ['darwin', 'linux', 'win32']) {
    for (const modeFlag of ['--check', '--list', '--dry-run']) {
      const res = runInstallerCli([modeFlag, '--json', '--platform', plat]);
      assert.strictEqual(res.status, 0, `${modeFlag} ${plat} stderr: ${res.stderr}`);
      assert.ok(
        Buffer.byteLength(res.stdout, 'utf8') <= MAX_JSON_BYTES,
        `${modeFlag} ${plat} exceeded ${MAX_JSON_BYTES} bytes`
      );
      const report = JSON.parse(res.stdout);
      assert.strictEqual(report.schema, SCHEMA_VERSION);
      assert.strictEqual(report.platform, plat);
      assert.strictEqual(report.dryRun, true);
      assert.strictEqual(report.summary.total, 7);
      assert.strictEqual(report.summary.installed, 0);
      assert.strictEqual(report.results.length, 7);
      for (const item of report.results) {
        assert.ok(
          item.status === 'skipped-installed' ||
            item.status === 'skipped-managed' ||
            item.status === 'would-install' ||
            item.status === 'manual-required',
          `Unexpected status ${item.status} on ${plat}`
        );
      }
    }
  }

  // Unit-level confirmation that dryRun never invokes spawnFn
  let spawnCalls = 0;
  const soloTmpCrew = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-it-solo-'));
  try {
    const plan = buildInstallPlan({
      platform: 'linux',
      managers: { npm: '/usr/bin/npm', cargo: '/usr/bin/cargo', brew: '/usr/bin/brew' },
      skipDetectInstalled: true,
      includeDefaultDirs: false,
      env: { PATH: '', CREW_CONFIG_DIR: soloTmpCrew },
    });
    const dryReport = executeInstallPlan(plan, {
      dryRun: true,
      spawnFn: () => {
        spawnCalls += 1;
        return { status: 0 };
      },
    });
    assert.strictEqual(spawnCalls, 0);
    assert.strictEqual(dryReport.summary.wouldInstall, 7);
    assert.strictEqual(dryReport.summary.installed, 0);
  } finally {
    fs.rmSync(soloTmpCrew, { recursive: true, force: true });
  }
});

test('--category, --tools, and --no-sudo filtering plus cross-platform recipe resolution', () => {
  assert.deepStrictEqual(selectTargetTools({ categories: ['graph'] }), [
    'dependency-cruiser',
    'madge',
    'crew-graph',
    'ast-grep',
  ]);
  assert.strictEqual(TOOL_CATALOG['crew-graph'].category, 'graph');
  assert.deepStrictEqual([...TOOL_CATALOG['crew-graph'].binaries], ['crew-graph']);
  assert.strictEqual(
    TOOL_INSTALL_RECIPES['crew-graph'].homepage,
    'https://github.com/openasocket/crew-graph'
  );
  assert.deepStrictEqual(selectTargetTools({ categories: ['rust'] }), ['cargo-modules', 'cargo-bloat']);
  assert.deepStrictEqual(selectTargetTools({ categories: ['diagram'] }), ['d2']);
  assert.strictEqual(selectTargetTools({ categories: ['all'] }).length, 7);
  assert.deepStrictEqual(selectTargetTools({ tools: ['d2', 'madge'] }), ['d2', 'madge']);
  assert.deepStrictEqual(selectTargetTools({ categories: ['graph'], tools: ['d2', 'madge'] }), ['madge']);

  // CLI --category & --tools filtering
  const catRes = runInstallerCli(['--dry-run', '--json', '--platform', 'darwin', '--category', 'rust']);
  assert.strictEqual(catRes.status, 0, catRes.stderr);
  const catJson = JSON.parse(catRes.stdout);
  assert.deepStrictEqual(
    catJson.results.map((r) => r.id),
    ['cargo-modules', 'cargo-bloat']
  );

  const toolsRes = runInstallerCli(['--dry-run', '--json', '--platform', 'win32', '--tools', 'd2,madge']);
  assert.strictEqual(toolsRes.status, 0, toolsRes.stderr);
  const toolsJson = JSON.parse(toolsRes.stdout);
  assert.deepStrictEqual(
    toolsJson.results.map((r) => r.id),
    ['d2', 'madge']
  );

  // --no-sudo on Linux skips apt-get sudo wrapper for non-root users
  const linuxAptManagers = { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' };
  const withSudo = resolveInstallCommand('d2', {
    platform: 'linux',
    managers: linuxAptManagers,
    noSudo: false,
    isRoot: false,
  });
  assert.strictEqual(withSudo.manager, 'apt');
  assert.strictEqual(withSudo.binary, '/usr/bin/sudo');
  assert.deepStrictEqual(withSudo.args, ['/usr/bin/apt-get', 'install', '-y', 'd2']);

  const withoutSudo = resolveInstallCommand('d2', {
    platform: 'linux',
    managers: linuxAptManagers,
    noSudo: true,
    isRoot: false,
  });
  assert.strictEqual(withoutSudo.manager, null);
  assert.strictEqual(withoutSudo.binary, null);

  const asRoot = resolveInstallCommand('ast-grep', {
    platform: 'linux',
    managers: linuxAptManagers,
    noSudo: false,
    isRoot: true,
  });
  assert.strictEqual(asRoot.manager, 'apt');
  assert.strictEqual(asRoot.binary, '/usr/bin/apt-get');
  assert.deepStrictEqual(asRoot.args, ['install', '-y', 'ast-grep']);

  // Plan-level --no-sudo check
  const noSudoPlan = buildInstallPlan({
    platform: 'linux',
    managers: linuxAptManagers,
    tools: ['ast-grep', 'd2'],
    noSudo: true,
    isRoot: false,
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: { PATH: '' },
  });
  assert.strictEqual(noSudoPlan.manualRequired, 2);
  assert.ok(noSudoPlan.items.every((i) => i.action === 'manual-required' && i.binary === null));

  // Platform alias normalization & darwin/win32 recipes
  assert.strictEqual(normalizePlatform('macos'), 'darwin');
  assert.strictEqual(normalizePlatform('windows'), 'win32');
  const winD2 = resolveInstallCommand('d2', {
    platform: 'win32',
    managers: { scoop: 'C:\\scoop\\shims\\scoop.cmd' },
  });
  assert.strictEqual(winD2.manager, 'scoop');
  assert.deepStrictEqual(winD2.args, ['install', 'd2']);
});

test('Fail-closed CLI validation on unknown flags, categories, tool IDs, platforms, and missing values', () => {
  const invalidArgSets = [
    ['--unknown-flag'],
    ['--shell'],
    ['--category', 'bogus'],
    ['--category'],
    ['--category='],
    ['--tools', 'nonexistent-tool'],
    ['--tools'],
    ['--tools='],
    ['--platform', 'freebsd'],
    ['--platform'],
    ['--platform='],
  ];

  for (const args of invalidArgSets) {
    const res = runInstallerCli(args);
    assert.strictEqual(res.status, 1, `Expected fail-closed exit 1 for ${args.join(' ')}`);
    assert.ok(res.stderr.includes('[propellerhead-install-tools]'), `Expected error message on stderr for ${args.join(' ')}`);
  }

  assert.throws(() => parseCliArgs(['--unknown-flag']));
  assert.throws(() => selectTargetTools({ categories: ['bogus'] }));
  assert.throws(() => selectTargetTools({ tools: ['nonexistent-tool'] }));
  assert.throws(() => normalizePlatform('solaris'));

  // -h / --help exits 0
  let out = '';
  const helpCode = runCli(['--help'], {
    stdout: { write(chunk) { out += chunk; } },
    stderr: { write() {} },
  });
  assert.strictEqual(helpCode, 0);
  assert.ok(out.includes('PropellerHead Cross-Platform Local Tooling Installer'));
});

test('Scrubbed child environment and shell: false execution with failFast handling', () => {
  const expectedScrubKeys = [
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'BASH_ENV',
    'ENV',
    'PROMPT_COMMAND',
    'GIT_SSH_COMMAND',
    'GIT_EXEC_PATH',
  ];
  for (const key of expectedScrubKeys) {
    assert.ok(SCRUBBED_ENV_KEYS.includes(key), `Missing scrubbed key ${key}`);
  }

  const hostileEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/ph-home',
    SAFE_KEEP: 'yes',
    NODE_OPTIONS: '--require /tmp/evil.js',
    node_options: '--inspect=0.0.0.0:9229',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/evil-lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dylib',
    BASH_ENV: '/tmp/evil.sh',
    ENV: '/tmp/evil-sh-env',
    PROMPT_COMMAND: 'echo pwned',
    GIT_SSH_COMMAND: 'sh -c evil',
    GIT_EXEC_PATH: '/tmp/evil-git',
  };

  const scrubbed = scrubChildEnv(hostileEnv);
  assert.strictEqual(scrubbed.SAFE_KEEP, 'yes');
  assert.strictEqual(scrubbed.PATH, '/usr/bin:/bin');
  for (const key of expectedScrubKeys) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(scrubbed, key), false, `${key} was not scrubbed`);
  }
  assert.strictEqual(Object.prototype.hasOwnProperty.call(scrubbed, 'node_options'), false);

  const plan = buildInstallPlan({
    platform: 'linux',
    tools: ['madge', 'd2'],
    managers: { npm: '/usr/bin/npm', brew: '/usr/bin/brew' },
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: hostileEnv,
  });

  const capturedCalls = [];
  const report = executeInstallPlan(plan, {
    dryRun: false,
    env: hostileEnv,
    includeDefaultDirs: false,
    spawnFn: (binary, args, opts) => {
      capturedCalls.push({ binary, args, opts });
      return { status: 0, stdout: 'ok', stderr: '' };
    },
  });

  assert.strictEqual(report.summary.installed, 2);
  assert.strictEqual(capturedCalls.length, 2);
  for (const call of capturedCalls) {
    assert.strictEqual(call.opts.shell, false);
    assert.strictEqual(call.opts.windowsHide, true);
    assert.ok(Array.isArray(call.args));
    for (const key of expectedScrubKeys) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(call.opts.env, key), false);
    }
    assert.strictEqual(call.opts.env.SAFE_KEEP, 'yes');
  }

  // failFast stops after first non-zero exit
  let ffCalls = 0;
  const ffReport = executeInstallPlan(plan, {
    dryRun: false,
    failFast: true,
    env: hostileEnv,
    includeDefaultDirs: false,
    spawnFn: () => {
      ffCalls += 1;
      return { status: 1, stderr: 'boom' };
    },
  });
  assert.strictEqual(ffCalls, 1);
  assert.strictEqual(ffReport.summary.failed, 1);
  assert.strictEqual(ffReport.results.length, 1);
});

test('POSIX X_OK check, Windows PATHEXT .ps1 exclusion, and Windows .cmd/.bat -> .ps1 safe pwsh invocation', (t) => {
  const tmp = makeTmpDir(t);
  const posixBin = path.join(tmp, 'posix-bin');
  const winBin = path.join(tmp, 'win-bin');
  fs.mkdirSync(posixBin, { recursive: true });
  fs.mkdirSync(winBin, { recursive: true });

  // POSIX X_OK enforcement & directory skipping
  const dirCollision = path.join(posixBin, 'madge');
  fs.mkdirSync(dirCollision);
  assert.strictEqual(
    findExecutable('madge', { PATH: posixBin }, { platform: 'linux', includeDefaultDirs: false }),
    null
  );

  const toolFile = path.join(posixBin, 'crew-graph');
  fs.writeFileSync(toolFile, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  assert.strictEqual(
    findExecutable('crew-graph', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    null
  );
  fs.chmodSync(toolFile, 0o755);
  assert.strictEqual(
    findExecutable('crew-graph', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    toolFile
  );
  assert.strictEqual(
    detectToolBinary('crew-graph', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    toolFile
  );

  // Also detect crew-graph in $XDG_CONFIG_HOME/crew/bin and $CREW_CONFIG_DIR/bin when PATH is empty
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgBinDir = path.join(xdgConfig, 'crew', 'bin');
  fs.mkdirSync(xdgBinDir, { recursive: true });
  const xdgToolFile = path.join(xdgBinDir, 'crew-graph');
  fs.writeFileSync(xdgToolFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(xdgToolFile, 0o755);
  assert.strictEqual(
    detectToolBinary(
      'crew-graph',
      { PATH: '', XDG_CONFIG_HOME: xdgConfig },
      { platform: 'darwin', includeDefaultDirs: false }
    ),
    xdgToolFile
  );

  // Path traversal / invalid executable names rejected
  for (const badBin of ['../sh', 'a/b', 'a\\b', 'foo\0bar', '']) {
    assert.throws(() => findExecutable(badBin, { PATH: posixBin }, { platform: 'linux', includeDefaultDirs: false }));
  }

  // Windows PATHEXT allowlist strictly excludes .ps1, .vbs, .js
  assert.deepStrictEqual(ALLOWED_WIN_PATHEXT, ['.exe', '.cmd', '.bat', '.com']);
  assert.deepStrictEqual(
    filterWindowsPathext('.PS1;.VBS;.JS;.EXE;.CMD;.BAT;.COM;.EXE'),
    ['.exe', '.cmd', '.bat', '.com']
  );
  assert.deepStrictEqual(filterWindowsPathext('.PS1;.VBS'), ['.exe', '.cmd', '.bat', '.com']);

  const ps1Only = path.join(winBin, 'd2.ps1');
  fs.writeFileSync(ps1Only, 'Write-Host hi\n', 'utf8');
  assert.strictEqual(
    findExecutable('d2', { PATH: winBin, PATHEXT: '.PS1;.EXE;.CMD' }, { platform: 'win32', includeDefaultDirs: false }),
    null
  );

  const exeWin = path.join(winBin, 'd2.exe');
  fs.writeFileSync(exeWin, 'MZ', 'utf8');
  assert.strictEqual(
    findExecutable('d2', { PATH: winBin, PATHEXT: '.PS1;.EXE;.CMD' }, { platform: 'win32', includeDefaultDirs: false }),
    exeWin
  );

  const npmCmd = path.join(winBin, 'npm.cmd');
  fs.writeFileSync(npmCmd, '@echo off\n', 'utf8');
  const detectedWinMgrs = detectPackageManagers(
    { PATH: winBin, PATHEXT: '.PS1;.CMD;.EXE' },
    { platform: 'win32', includeDefaultDirs: false }
  );
  assert.strictEqual(detectedWinMgrs.npm, npmCmd);

  // resolveWindowsSafeInvocation: direct .ps1 refused, .cmd -> sibling .ps1 via pwsh, symlink .ps1 refused
  assert.throws(() =>
    resolveWindowsSafeInvocation(ps1Only, ['--version'], { PATH: winBin }, { platform: 'win32', includeDefaultDirs: false })
  );

  const pwshExe = path.join(winBin, 'pwsh.exe');
  fs.writeFileSync(pwshExe, 'MZ', 'utf8');
  const scoopCmd = path.join(winBin, 'scoop.cmd');
  const scoopPs1 = path.join(winBin, 'scoop.ps1');
  fs.writeFileSync(scoopCmd, '@echo off\n', 'utf8');
  fs.writeFileSync(scoopPs1, 'Write-Output ok\n', 'utf8');

  const safeInv = resolveWindowsSafeInvocation(
    scoopCmd,
    ['install', 'd2'],
    { PATH: winBin, PATHEXT: '.EXE;.CMD' },
    { platform: 'win32', includeDefaultDirs: false }
  );
  assert.strictEqual(safeInv.binary, pwshExe);
  assert.deepStrictEqual(safeInv.args, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scoopPs1, 'install', 'd2']);

  // Symlink sibling .ps1 must fail closed
  const symCmd = path.join(winBin, 'symtool.cmd');
  const symPs1 = path.join(winBin, 'symtool.ps1');
  fs.writeFileSync(symCmd, '@echo off\n', 'utf8');
  fs.symlinkSync(scoopPs1, symPs1);
  assert.throws(() =>
    resolveWindowsSafeInvocation(symCmd, ['--help'], { PATH: winBin }, { platform: 'win32', includeDefaultDirs: false })
  );

  // .cmd without sibling .ps1 must fail closed (CVE-2024-27980); trailing-space .ps1 and missing pwsh must fail closed
  const plainCmd = path.join(winBin, 'plain.cmd');
  fs.writeFileSync(plainCmd, '@echo off\n', 'utf8');
  assert.throws(() =>
    resolveWindowsSafeInvocation(plainCmd, ['install'], { PATH: winBin }, { platform: 'win32', includeDefaultDirs: false })
  );
  assert.throws(() =>
    resolveWindowsSafeInvocation(`${ps1Only}   `, ['--version'], { PATH: winBin }, { platform: 'win32', includeDefaultDirs: false })
  );
  assert.throws(() =>
    resolveWindowsSafeInvocation(scoopCmd, ['install', 'd2'], { PATH: '' }, { platform: 'win32', includeDefaultDirs: false })
  );
  assert.deepStrictEqual(
    resolveWindowsSafeInvocation('/usr/bin/npm', ['install'], {}, { platform: 'linux' }),
    { binary: '/usr/bin/npm', args: ['install'] }
  );

  // Relative PATH entries must be ignored (CWD hijack defense) & non-ast-grep sg binary must be rejected
  assert.strictEqual(
    findExecutable('crew-graph', { PATH: '.' }, { platform: 'linux', includeDefaultDirs: false }),
    null
  );
  const fakeNonAstGrepSg = path.join(posixBin, 'sg');
  fs.writeFileSync(fakeNonAstGrepSg, '#!/bin/sh\necho "sg: invalid option"\nexit 1\n', { mode: 0o755 });
  assert.strictEqual(
    detectToolBinary('ast-grep', { PATH: posixBin }, { platform: process.platform, includeDefaultDirs: false }),
    null
  );
  assert.strictEqual(
    detectToolBinary(
      'ast-grep',
      { PATH: posixBin },
      {
        platform: process.platform,
        includeDefaultDirs: false,
        spawnFn: () => ({ status: 0, stdout: 'ast-grep 0.30.0', stderr: '' }),
      }
    ),
    fakeNonAstGrepSg
  );

  // Cross-OS --platform without --dry-run must fail closed, and package-manager hijack env keys must be scrubbed
  const crossPlat = process.platform === 'win32' ? 'linux' : 'win32';
  const crossPlatRes = runInstallerCli(['--platform', crossPlat, '--json']);
  assert.strictEqual(crossPlatRes.status, 1);

  const pmEnv = {
    PATH: '/usr/bin',
    NPM_CONFIG_SCRIPT_SHELL: '/tmp/evil.sh',
    RUSTC_WRAPPER: '/tmp/evil-rustc',
    HOMEBREW_CURL_PATH: '/tmp/evil-curl',
  };
  let capturedPmEnv = null;
  executeInstallPlan(
    buildInstallPlan({
      platform: 'linux',
      tools: ['madge'],
      managers: { npm: '/usr/bin/npm' },
      skipDetectInstalled: true,
      includeDefaultDirs: false,
      env: pmEnv,
    }),
    {
      dryRun: false,
      env: pmEnv,
      includeDefaultDirs: false,
      spawnFn: (_b, _a, opts) => {
        capturedPmEnv = opts.env;
        return { status: 0, stdout: '', stderr: '' };
      },
    }
  );
  for (const k of EXTRA_PM_SCRUB_KEYS) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedPmEnv, k), false, `Expected ${k} scrubbed`);
  }

  // formatReportJson enforces <= 8192 bytes INCLUDING trailing newline even on oversized payloads
  const hugeReport = {
    schema: SCHEMA_VERSION,
    platform: 'linux',
    dryRun: true,
    managers: ['npm'],
    summary: { total: 40, alreadyInstalled: 0, installed: 0, wouldInstall: 40, failed: 0, manualRequired: 0 },
    results: Array.from({ length: 40 }, (_, idx) => ({
      id: `tool-${idx}`,
      category: 'graph',
      action: 'install',
      status: 'would-install',
      ok: true,
      manager: 'npm',
      command: `npm install -g tool-${idx}-${'x'.repeat(240)}`,
    })),
  };
  const formattedJson = formatReportJson(hugeReport);
  assert.ok(Buffer.byteLength(`${formattedJson}\n`, 'utf8') <= MAX_JSON_BYTES);
  const parsedFormatted = JSON.parse(formattedJson);
  assert.strictEqual(parsedFormatted.truncated, true);
});

test('Static security scan and packaging invariants across scripts/install-tools.js, package.json, and .gitignore', () => {
  const src = fs.readFileSync(INSTALL_TOOLS_PATH, 'utf8');
  assert.strictEqual(/shell\s*:\s*true/i.test(src), false, 'Must not contain shell: true');
  assert.strictEqual(/curl\b[^\n]*\|\s*(?:ba)?sh/i.test(src), false, 'Must not contain curl | sh');
  assert.strictEqual(/wget\b[^\n]*\|\s*(?:ba)?sh/i.test(src), false, 'Must not contain wget | sh');
  assert.strictEqual(/Math\.random\s*\(/.test(src), false, 'Must not contain Math.random()');
  assert.strictEqual(/\b(?:execSync|exec)\s*\(/.test(src), false, 'Must not contain exec/execSync');
  assert.strictEqual(/\beval\s*\(/.test(src), false, 'Must not contain eval()');
  assert.strictEqual(/new\s+Function\b/.test(src), false, 'Must not contain new Function');
  assert.ok(/shell\s*:\s*false/.test(src), 'Must explicitly set shell: false');
  const posixUsersRe = new RegExp('/(?:' + 'Users|home)/[A-Za-z0-9._-]+');
  const winUsersRe = new RegExp('[A-Za-z]:\\\\' + 'Users\\\\[A-Za-z0-9._-]+');
  assert.strictEqual(posixUsersRe.test(src), false, 'Must not contain hardcoded POSIX home path');
  assert.strictEqual(winUsersRe.test(src), false, 'Must not contain hardcoded Windows home path');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const scriptName of ['check:tools', 'install:tools', 'arch:audit', 'slice:verify', 'variant:scan']) {
    assert.ok(pkg.scripts && typeof pkg.scripts[scriptName] === 'string', `Missing npm script ${scriptName}`);
  }
  assert.ok(Array.isArray(pkg.files));
  assert.ok(pkg.files.includes('engine/'));
  assert.ok(pkg.files.includes('scripts/install-tools.js'));
  for (const excluded of ['.maestro/', 'test/', '.propellerhead.json', 'assets/options/', '.crew/flashmob/']) {
    assert.strictEqual(pkg.files.includes(excluded), false, `package.json files must exclude ${excluded}`);
  }

  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.split(/\r?\n/).some((line) => line.trim() === '/.local/'));
});

function buildTestTarGz(entryName, payloadBuffer) {
  const header = Buffer.alloc(512, 0);
  header.write(entryName, 0, Math.min(entryName.length, 100), 'utf8');
  header.write('0000755\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${payloadBuffer.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const padLen = (512 - (payloadBuffer.length % 512)) % 512;
  const tarBuf = Buffer.concat([
    header,
    payloadBuffer,
    Buffer.alloc(padLen, 0),
    Buffer.alloc(1024, 0),
  ]);
  return zlib.gzipSync(tarBuf);
}

test('crew-graph SHA-256 verification enforces exact match and fails closed on mismatch or malformed sums', (t) => {
  const tmp = makeTmpDir(t, 'ph-sha256-');
  const xdgDir = path.join(tmp, 'xdg');
  fs.mkdirSync(xdgDir, { recursive: true });

  const latestAsset = getReleaseAssetForPlatform('linux', 'x64');
  assert.strictEqual(latestAsset.target, 'x86_64-unknown-linux-gnu');
  assert.strictEqual(latestAsset.assetName, 'crew-graph-x86_64-unknown-linux-gnu.tar.gz');
  assert.strictEqual(
    latestAsset.downloadUrl,
    'https://github.com/openasocket/crew-graph/releases/latest/download/crew-graph-x86_64-unknown-linux-gnu.tar.gz'
  );
  assert.strictEqual(
    latestAsset.checksumsUrl,
    'https://github.com/openasocket/crew-graph/releases/latest/download/SHA256SUMS.txt'
  );

  const asset = getReleaseAssetForPlatform('linux', 'x64', { tag: 'v0.1.0' });
  assert.strictEqual(asset.target, 'x86_64-unknown-linux-gnu');
  assert.strictEqual(asset.assetName, 'crew-graph-x86_64-unknown-linux-gnu.tar.gz');
  assert.strictEqual(
    asset.downloadUrl,
    'https://github.com/openasocket/crew-graph/releases/download/v0.1.0/crew-graph-x86_64-unknown-linux-gnu.tar.gz'
  );
  assert.strictEqual(
    asset.checksumsUrl,
    'https://github.com/openasocket/crew-graph/releases/download/v0.1.0/SHA256SUMS.txt'
  );

  const winAsset = getReleaseAssetForPlatform('win32', 'x64', { tag: 'v0.1.0' });
  assert.strictEqual(winAsset.binaryName, 'crew-graph.exe');
  assert.strictEqual(winAsset.archiveFormat, 'zip');

  const payload = Buffer.from('#!/bin/sh\necho crew-graph-ok\n', 'utf8');
  const archiveBuf = buildTestTarGz('crew-graph', payload);
  const goodSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  const badSha = `${goodSha[0] === '0' ? '1' : '0'}${goodSha.slice(1)}`;
  const goodSums = `${goodSha}  ${asset.assetName}\n`;
  const badSums = `${badSha}  ${asset.assetName}\n`;

  // Pure helper verification
  assert.strictEqual(parseSha256Sums(goodSums, asset.assetName), goodSha);
  const okDirect = verifyBinarySha256(archiveBuf, goodSha);
  assert.strictEqual(okDirect.ok, true);
  assert.strictEqual(okDirect.sha256, goodSha);
  assert.strictEqual(okDirect.bytes, archiveBuf.length);

  const okViaSums = verifyBinarySha256(archiveBuf, goodSums, asset.assetName);
  assert.strictEqual(okViaSums.ok, true);
  assert.strictEqual(okViaSums.assetName, asset.assetName);

  // Tampered bytes, wrong digest, missing asset, conflicting sums, and empty payload all fail closed
  const tamperedBuf = Buffer.from(archiveBuf);
  tamperedBuf[tamperedBuf.length - 1] ^= 0xff;
  assert.throws(() => verifyBinarySha256(tamperedBuf, goodSums, asset.assetName), /SHA-256 verification failed/);
  assert.throws(() => verifyBinarySha256(archiveBuf, badSha), /SHA-256 verification failed/);
  assert.throws(() => verifyBinarySha256(archiveBuf, badSums, asset.assetName), /SHA-256 verification failed/);
  assert.throws(() => verifyBinarySha256(archiveBuf, `${goodSha}  other-file.tar.gz\n`, asset.assetName), /Missing SHA-256 entry/);
  assert.throws(
    () => verifyBinarySha256(archiveBuf, `${goodSha}  ${asset.assetName}\n${badSha}  ${asset.assetName}\n`, asset.assetName),
    /Conflicting SHA-256 entries/
  );
  assert.throws(() => verifyBinarySha256(Buffer.alloc(0), goodSha), /empty binary payload/i);

  // End-to-end release install fails closed on mismatch and leaves destination untouched
  const failXdg = path.join(tmp, 'xdg-mismatch');
  assert.throws(
    () =>
      installCrewGraphFromRelease({
        platform: 'linux',
        arch: 'x64',
        tag: 'v0.1.0',
        env: { XDG_CONFIG_HOME: failXdg, PATH: '' },
        fetchBufferFn: (url) => (url.endsWith('SHA256SUMS.txt') ? Buffer.from(badSums, 'utf8') : archiveBuf),
      }),
    /SHA-256 verification failed/
  );
  assert.strictEqual(
    fs.existsSync(path.join(failXdg, 'crew', 'bin', 'crew-graph')),
    false,
    'SHA-256 mismatch must never place binary'
  );

  // End-to-end release install succeeds when SHA-256 matches and places executable 0755 atomically
  const res = installCrewGraphFromRelease({
    platform: 'linux',
    arch: 'x64',
    tag: 'v0.1.0',
    env: { XDG_CONFIG_HOME: xdgDir, PATH: '' },
    fetchBufferFn: (url) => (url.endsWith('SHA256SUMS.txt') ? Buffer.from(goodSums, 'utf8') : archiveBuf),
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.method, 'github-release');
  assert.strictEqual(res.sha256, goodSha);
  const expectedPath = path.join(xdgDir, 'crew', 'bin', 'crew-graph');
  assert.strictEqual(res.installedPath, expectedPath);
  assert.deepStrictEqual(fs.readFileSync(expectedPath), payload);
  if (process.platform !== 'win32') {
    const mode = fs.lstatSync(expectedPath).mode & 0o777;
    assert.strictEqual(mode, 0o755);
  }

  // Cargo git fallback invokes `cargo install --git https://github.com/openasocket/crew-graph.git --locked crew-graph`
  const cargoBinDir = path.join(tmp, 'cargo-bin');
  fs.mkdirSync(cargoBinDir, { recursive: true });
  const fakeCargo = path.join(cargoBinDir, 'cargo');
  fs.writeFileSync(fakeCargo, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let capturedCargo = null;
  const cargoRes = installCrewGraphFromCargo({
    platform: 'linux',
    env: { HOME: tmp, USERPROFILE: tmp, PATH: cargoBinDir },
    cargoBinary: fakeCargo,
    includeDefaultDirs: false,
    spawnFn: (bin, args, opts) => {
      capturedCargo = { bin, args, opts };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.strictEqual(cargoRes.ok, true);
  assert.strictEqual(cargoRes.method, 'cargo-git');
  assert.deepStrictEqual(capturedCargo.args, [
    'install',
    '--git',
    'https://github.com/openasocket/crew-graph.git',
    '--locked',
    'crew-graph',
  ]);
  assert.strictEqual(capturedCargo.opts.shell, false);
});

test('CrewFlashMob graph-owner.json defers crew-graph install unless --tools crew-graph is explicit', (t) => {
  const tmp = makeTmpDir(t, 'ph-fm-owner-');
  const crewDir = path.join(tmp, 'crew-cfg');
  const xdgDir = path.join(tmp, 'xdg');
  fs.mkdirSync(crewDir, { recursive: true });
  fs.mkdirSync(xdgDir, { recursive: true });
  fs.writeFileSync(
    path.join(crewDir, 'graph-owner.json'),
    JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob' }) + '\n',
    'utf8'
  );

  const ownedEnv = {
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: xdgDir,
    CREW_CONFIG_DIR: crewDir,
    PATH: '',
  };

  // 1. Default plan (category/all) yields crew-graph to crew-flashmob without fetching or spawning
  const plan = buildInstallPlan({
    platform: 'linux',
    arch: 'x64',
    categories: ['graph'],
    managers: {},
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: ownedEnv,
  });
  assert.strictEqual(plan.graphOwner, 'crew-flashmob');
  assert.strictEqual(plan.ownedByFlashmob, true);
  assert.strictEqual(plan.managedByOwner, 1);
  const cgItem = plan.items.find((i) => i.id === 'crew-graph');
  assert.strictEqual(cgItem.action, 'managed-by-crew-flashmob');
  assert.strictEqual(cgItem.managedBy, 'crew-flashmob');
  assert.strictEqual(cgItem.ownedByFlashmob, true);

  let fetched = false;
  const report = executeInstallPlan(plan, {
    dryRun: false,
    env: ownedEnv,
    fetchBufferFn: () => {
      fetched = true;
      return Buffer.from('');
    },
  });
  assert.strictEqual(fetched, false);
  const cgResult = report.results.find((r) => r.id === 'crew-graph');
  assert.strictEqual(cgResult.status, 'skipped-managed');
  assert.strictEqual(cgResult.ok, true);
  assert.strictEqual(report.summary.managedByOwner, 1);

  // 2. CLI --check --json cleanly reports skipped-managed when CrewFlashMob owns graph tooling
  const cliCheck = runInstallerCli(['--check', '--json', '--category', 'graph'], ownedEnv);
  assert.strictEqual(cliCheck.status, 0, cliCheck.stderr);
  const cliJson = JSON.parse(cliCheck.stdout);
  assert.strictEqual(cliJson.ownedByFlashmob, true);
  assert.strictEqual(cliJson.results.find((r) => r.id === 'crew-graph').status, 'skipped-managed');

  // 3. Explicit --tools crew-graph still plans release install when absent
  const explicitPlan = buildInstallPlan({
    platform: 'linux',
    arch: 'x64',
    tools: ['crew-graph'],
    managers: {},
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: ownedEnv,
  });
  assert.strictEqual(explicitPlan.items[0].action, 'install');
  assert.strictEqual(explicitPlan.items[0].manager, 'github-release');

  // 4. Symlinked $CREW_CONFIG_DIR/graph-owner.json fails closed
  const symCrew = path.join(tmp, 'sym-crew');
  fs.mkdirSync(symCrew, { recursive: true });
  fs.symlinkSync(path.join(crewDir, 'graph-owner.json'), path.join(symCrew, 'graph-owner.json'));
  assert.throws(
    () =>
      buildInstallPlan({
        platform: 'linux',
        tools: ['crew-graph'],
        env: { ...ownedEnv, CREW_CONFIG_DIR: symCrew },
      }),
    /symlink/i
  );
});

test('--enclave blocks network release downloads fail-closed across helpers, plans, and CLI', async (t) => {
  const tmp = makeTmpDir(t, 'ph-enclave-');
  const xdgDir = path.join(tmp, 'xdg');
  const crewDir = path.join(tmp, 'crew');
  fs.mkdirSync(xdgDir, { recursive: true });
  fs.mkdirSync(crewDir, { recursive: true });

  assert.strictEqual(parseCliArgs(['--enclave']).enclave, true);

  const resolved = resolveInstallCommand('crew-graph', {
    platform: 'linux',
    arch: 'x64',
    managers: {},
    enclave: true,
  });
  assert.strictEqual(resolved.enclaveBlocked, true);
  assert.strictEqual(resolved.manager, null);
  assert.strictEqual(resolved.binary, null);
  assert.match(resolved.note, /--enclave/i);

  let fetched = false;
  assert.throws(
    () =>
      installCrewGraphFromRelease({
        platform: 'linux',
        arch: 'x64',
        enclave: true,
        env: { XDG_CONFIG_HOME: xdgDir, CREW_CONFIG_DIR: crewDir, PATH: '' },
        fetchBufferFn: () => {
          fetched = true;
          return Buffer.from('nope');
        },
      }),
    /--enclave/i
  );
  assert.strictEqual(fetched, false, '--enclave must refuse before any fetchBufferFn call');

  assert.throws(
    () =>
      installCrewGraphFromCargo({
        platform: 'linux',
        enclave: true,
        env: { XDG_CONFIG_HOME: xdgDir, CREW_CONFIG_DIR: crewDir, PATH: '' },
      }),
    /--enclave/i
  );

  assert.throws(
    () =>
      fetchHttpsBufferSync('https://github.com/openasocket/crew-graph/releases/latest/download/SHA256SUMS.txt', {
        enclave: true,
      }),
    /--enclave/i
  );
  await assert.rejects(
    () =>
      fetchHttpsBufferAsync('https://github.com/openasocket/crew-graph/releases/latest/download/SHA256SUMS.txt', {
        enclave: true,
      }),
    /--enclave/i
  );

  const enclavePlan = buildInstallPlan({
    platform: 'linux',
    tools: ['crew-graph'],
    managers: {},
    enclave: true,
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: { XDG_CONFIG_HOME: xdgDir, CREW_CONFIG_DIR: crewDir, PATH: '' },
  });
  const enclaveReport = executeInstallPlan(enclavePlan, {
    dryRun: false,
    enclave: true,
    env: { XDG_CONFIG_HOME: xdgDir, CREW_CONFIG_DIR: crewDir, PATH: '' },
  });
  assert.strictEqual(enclaveReport.enclave, true);
  assert.strictEqual(enclaveReport.summary.failed, 1);
  assert.strictEqual(enclaveReport.summary.installed, 0);
  assert.strictEqual(enclaveReport.results[0].status, 'failed');
  assert.strictEqual(enclaveReport.results[0].ok, false);
  assert.match(enclaveReport.results[0].error, /--enclave/i);

  // CLI end-to-end --enclave with isolated empty PATH and isolated root/env blocks network download fail-closed
  const cliEnv = {
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: xdgDir,
    CREW_CONFIG_DIR: crewDir,
    PATH: '',
  };
  const cliDry = runInstallerCli(['--enclave', '--dry-run', '--json', '--tools', 'crew-graph'], cliEnv);
  assert.strictEqual(cliDry.status, 0, cliDry.stderr);
  const dryParsed = JSON.parse(cliDry.stdout);
  assert.strictEqual(dryParsed.enclave, true);
});

test('crew-graph destination bin directory and target file refuse symlinks fail-closed', (t) => {
  const tmp = makeTmpDir(t, 'ph-symlink-dest-');
  const outsideDir = path.join(tmp, 'outside-dir');
  const outsideFile = path.join(outsideDir, 'sentinel');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'untouched', 'utf8');

  // 1. Symlinked destination bin dir: $XDG_CONFIG_HOME/crew/bin -> outsideDir
  const xdgSymBin = path.join(tmp, 'xdg-sym-bin');
  fs.mkdirSync(path.join(xdgSymBin, 'crew'), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(xdgSymBin, 'crew', 'bin'));

  assert.throws(
    () => resolveCrewGraphInstallDir({ XDG_CONFIG_HOME: xdgSymBin }),
    /symlink/i
  );
  assert.throws(
    () => placeCrewGraphBinary(Buffer.from('#!/bin/sh\nexit 0\n'), { XDG_CONFIG_HOME: xdgSymBin }),
    /symlink/i
  );
  let releaseFetched = false;
  assert.throws(
    () =>
      installCrewGraphFromRelease({
        platform: 'linux',
        arch: 'x64',
        env: { XDG_CONFIG_HOME: xdgSymBin, PATH: '' },
        fetchBufferFn: () => {
          releaseFetched = true;
          return Buffer.from('');
        },
      }),
    /symlink/i
  );
  assert.strictEqual(releaseFetched, false, 'Symlinked destination must fail before network fetch');

  // 2. Symlinked ancestor directory: $XDG_CONFIG_HOME/crew -> outsideDir
  const xdgSymAncestor = path.join(tmp, 'xdg-sym-ancestor');
  fs.mkdirSync(xdgSymAncestor, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(xdgSymAncestor, 'crew'));
  assert.throws(
    () => resolveCrewGraphInstallDir({ XDG_CONFIG_HOME: xdgSymAncestor }),
    /symlink/i
  );

  // 3. Symlinked existing target binary: $XDG_CONFIG_HOME/crew/bin/crew-graph -> outsideFile
  const xdgSymTarget = path.join(tmp, 'xdg-sym-target');
  const realBinDir = path.join(xdgSymTarget, 'crew', 'bin');
  fs.mkdirSync(realBinDir, { recursive: true });
  const targetBin = path.join(realBinDir, process.platform === 'win32' ? 'crew-graph.exe' : 'crew-graph');
  fs.symlinkSync(outsideFile, targetBin);
  assert.throws(
    () => placeCrewGraphBinary(Buffer.from('payload'), { XDG_CONFIG_HOME: xdgSymTarget }),
    /symlink/i
  );
  assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), 'untouched');
  assert.strictEqual(
    detectToolBinary(
      'crew-graph',
      { PATH: '', XDG_CONFIG_HOME: xdgSymTarget },
      { platform: process.platform, includeDefaultDirs: false }
    ),
    null,
    'detectToolBinary must ignore symlinked XDG crew-graph binary'
  );
});

test('Anti-leak regression: tracked repository files contain zero private legacy graph-tool install references', () => {
  const legacyTool = ['rusty', 'graphify'].join('');
  const privateInstallRe = new RegExp(
    `(?:openasocket/${legacyTool}|github\\.com/[^\\s"']*${legacyTool}|${legacyTool}(?!-out))`,
    'i'
  );
  const trackedFiles = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((rel) => {
      if (rel.startsWith('.maestro/') || rel.startsWith('.crew/flashmob/')) return false;
      if (/\.(png|jpg|jpeg|gif|ico|webp|pdf|svg|woff2?)$/i.test(rel)) return false;
      return true;
    });

  assert.ok(trackedFiles.length > 0, 'Expected tracked files from git ls-files');
  const leaks = [];
  for (const rel of trackedFiles) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (privateInstallRe.test(text)) {
      leaks.push(rel);
    }
  }
  assert.deepStrictEqual(
    leaks,
    [],
    `Found forbidden legacy private graph-tool install references in tracked files: ${leaks.join(', ')}`
  );
});

test('offline crew-graph version check (MIN_CREW_GRAPH_VERSION=0.4.0), --upgrade, and --enclave hard-block', (t) => {
  const {
    parseCrewGraphVersion,
    compareSemver,
    isEnclaveBlocked,
  } = require('../lib/graph-owner');

  assert.strictEqual(MIN_CREW_GRAPH_VERSION, '0.4.0');
  assert.strictEqual(parseCrewGraphVersion('crew-graph 0.3.1\n'), '0.3.1');
  assert.strictEqual(parseCrewGraphVersion('crew-graph v0.4.0 (abc123)\n'), '0.4.0');
  assert.strictEqual(compareSemver('0.3.1', '0.4.0'), -1);
  assert.strictEqual(compareSemver('0.4.0', '0.4.0'), 0);
  assert.strictEqual(compareSemver('0.5.0', '0.4.0'), 1);
  assert.strictEqual(isEnclaveBlocked({ CREW_ENCLAVE: '1' }, false), true);
  assert.strictEqual(isEnclaveBlocked({}, true), true);
  assert.strictEqual(isEnclaveBlocked({}, false), false);
  assert.strictEqual(parseCliArgs(['--upgrade']).upgrade, true);

  const tmp = makeTmpDir(t, 'ph-cg-ver-');
  const binDir = path.join(tmp, 'bin');
  const crewDir = path.join(tmp, 'crew-cfg');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(crewDir, { recursive: true });

  const stubName = process.platform === 'win32' ? 'crew-graph.cmd' : 'crew-graph';
  const stubPath = path.join(binDir, stubName);
  fs.writeFileSync(
    stubPath,
    process.platform === 'win32' ? '@echo off\r\necho crew-graph 0.3.1\r\n' : '#!/bin/sh\necho "crew-graph 0.3.1"\n',
    { mode: 0o755 }
  );
  if (process.platform !== 'win32') fs.chmodSync(stubPath, 0o755);

  const baseEnv = {
    HOME: tmp,
    USERPROFILE: tmp,
    CREW_CONFIG_DIR: crewDir,
    PATH: binDir,
  };

  // 1. Outdated solo crew-graph (0.3.1 < 0.4.0) reports outdated + --upgrade hint
  const outdatedPlan = buildInstallPlan({
    platform: 'linux',
    tools: ['crew-graph'],
    managers: {},
    includeDefaultDirs: false,
    env: baseEnv,
  });
  const outdatedItem = outdatedPlan.items[0];
  assert.strictEqual(outdatedItem.installedVersion, '0.3.1');
  assert.strictEqual(outdatedItem.minVersion, '0.4.0');
  assert.strictEqual(outdatedItem.outdated, true);
  assert.strictEqual(outdatedPlan.outdatedCount, 1);
  assert.match(outdatedItem.upgradeHint, /--upgrade/);

  // 2. Owned by crew-flashmob surfaces `crew-flashmob graph upgrade` hint
  fs.writeFileSync(
    path.join(crewDir, 'graph-owner.json'),
    JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob' }) + '\n',
    'utf8'
  );
  const ownedOutdatedPlan = buildInstallPlan({
    platform: 'linux',
    categories: ['graph'],
    managers: {},
    includeDefaultDirs: false,
    env: baseEnv,
  });
  const ownedItem = ownedOutdatedPlan.items.find((i) => i.id === 'crew-graph');
  assert.strictEqual(ownedItem.action, 'managed-by-crew-flashmob');
  assert.strictEqual(ownedItem.installedVersion, '0.3.1');
  assert.strictEqual(ownedItem.outdated, true);
  assert.strictEqual(ownedItem.upgradeHint, 'crew-flashmob graph upgrade');
  assert.match(ownedItem.note, /crew-flashmob graph upgrade/);
  fs.unlinkSync(path.join(crewDir, 'graph-owner.json'));

  // 3. Current crew-graph (0.4.0) reports outdated: false and upgradeHint: null
  fs.writeFileSync(
    stubPath,
    process.platform === 'win32' ? '@echo off\r\necho crew-graph 0.4.0\r\n' : '#!/bin/sh\necho "crew-graph 0.4.0"\n',
    { mode: 0o755 }
  );
  if (process.platform !== 'win32') fs.chmodSync(stubPath, 0o755);
  const freshPlan = buildInstallPlan({
    platform: 'linux',
    tools: ['crew-graph'],
    managers: {},
    includeDefaultDirs: false,
    env: baseEnv,
  });
  assert.strictEqual(freshPlan.items[0].installedVersion, '0.4.0');
  assert.strictEqual(freshPlan.items[0].outdated, false);
  assert.strictEqual(freshPlan.items[0].upgradeHint, null);

  // 4. --upgrade plans upgrade (would-upgrade on dry-run) and adds --force for cargo fallback
  const upgradePlan = buildInstallPlan({
    platform: 'linux',
    arch: 'x64',
    tools: ['crew-graph'],
    upgrade: true,
    managers: { cargo: '/usr/bin/cargo' },
    includeDefaultDirs: false,
    env: baseEnv,
    tag: 'bad tag!',
  });
  assert.strictEqual(upgradePlan.toUpgrade, 1);
  assert.strictEqual(upgradePlan.items[0].action, 'upgrade');
  assert.ok(upgradePlan.items[0].args.includes('--force'), 'cargo upgrade must pass --force');
  const dryUpgrade = executeInstallPlan(upgradePlan, { dryRun: true, env: baseEnv });
  assert.strictEqual(dryUpgrade.results[0].status, 'would-upgrade');
  assert.strictEqual(dryUpgrade.summary.wouldUpgrade, 1);

  // 5. --enclave and CREW_ENCLAVE=1 hard-block --upgrade
  for (const encCase of [{ enclave: true, env: baseEnv }, { enclave: false, env: { ...baseEnv, CREW_ENCLAVE: '1' } }]) {
    const blockedPlan = buildInstallPlan({
      platform: 'linux',
      tools: ['crew-graph'],
      upgrade: true,
      enclave: encCase.enclave,
      managers: {},
      includeDefaultDirs: false,
      env: encCase.env,
    });
    assert.strictEqual(blockedPlan.enclave, true);
    assert.strictEqual(blockedPlan.items[0].action, 'blocked-enclave');
    const blockedReport = executeInstallPlan(blockedPlan, {
      dryRun: false,
      enclave: encCase.enclave,
      env: encCase.env,
    });
    assert.strictEqual(blockedReport.results[0].status, 'failed');
    assert.strictEqual(blockedReport.results[0].ok, false);
    assert.match(blockedReport.results[0].error, /--enclave/i);
  }
});
