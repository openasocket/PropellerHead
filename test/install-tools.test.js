'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_TOOLS_PATH = path.join(ROOT, 'scripts', 'install-tools.js');

const {
  SCHEMA_VERSION,
  MAX_JSON_BYTES,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  ALLOWED_WIN_PATHEXT,
  SCRUBBED_ENV_KEYS,
  EXTRA_PM_SCRUB_KEYS,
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
            item.status === 'would-install' ||
            item.status === 'manual-required',
          `Unexpected status ${item.status} on ${plat}`
        );
      }
    }
  }

  // Unit-level confirmation that dryRun never invokes spawnFn
  let spawnCalls = 0;
  const plan = buildInstallPlan({
    platform: 'linux',
    managers: { npm: '/usr/bin/npm', cargo: '/usr/bin/cargo', brew: '/usr/bin/brew' },
    skipDetectInstalled: true,
    includeDefaultDirs: false,
    env: { PATH: '' },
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
});

test('--category, --tools, and --no-sudo filtering plus cross-platform recipe resolution', () => {
  assert.deepStrictEqual(selectTargetTools({ categories: ['graph'] }), [
    'dependency-cruiser',
    'madge',
    'rustygraphify',
    'ast-grep',
  ]);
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

  const toolFile = path.join(posixBin, 'rustygraphify');
  fs.writeFileSync(toolFile, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  assert.strictEqual(
    findExecutable('rustygraphify', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    null
  );
  fs.chmodSync(toolFile, 0o755);
  assert.strictEqual(
    findExecutable('rustygraphify', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    toolFile
  );
  assert.strictEqual(
    detectToolBinary('rustygraphify', { PATH: posixBin }, { platform: 'darwin', includeDefaultDirs: false }),
    toolFile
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
    findExecutable('rustygraphify', { PATH: '.' }, { platform: 'linux', includeDefaultDirs: false }),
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
