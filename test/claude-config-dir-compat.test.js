'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  CLAUDE_DEFAULT_IMPORT_LINE,
  discoverClaudeConfigRoots,
  syncSecondaryClaudeMdHygiene,
  syncAllHarnesses,
} = require('../scripts/install-all');
const { claudeDir, claudeDirs } = require('../hooks/lib');
const { detectCrewEnsemble } = require('../hooks/ensemble');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsoEnv(homeDir, extra = {}) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    CREW_CONFIG_DIR: path.join(homeDir, '.config', 'crew'),
    PATH: '',
    ...extra,
  };
}

function seedClaudeProfile(rootDir) {
  fs.mkdirSync(path.join(rootDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'settings.json'), JSON.stringify({ enabledPlugins: {} }, null, 2) + '\n', 'utf8');
}

test('1. multi-profile ~/.claude-* discovery & sync when CLAUDE_CONFIG_DIR is unset', () => {
  const tmpHome = makeTempDir('ph-claude-multi-');
  const extTarget = makeTempDir('ph-claude-sym-target-');
  try {
    const primary = path.join(tmpHome, '.claude');
    const fyc = path.join(tmpHome, '.claude-fyc');
    const iquint = path.join(tmpHome, '.claude-iquint');
    const nonProfile = path.join(tmpHome, '.claude-notes');
    const symProfile = path.join(tmpHome, '.claude-sym');

    seedClaudeProfile(primary);
    seedClaudeProfile(fyc);
    seedClaudeProfile(iquint);
    fs.mkdirSync(nonProfile, { recursive: true });
    fs.writeFileSync(path.join(nonProfile, 'scratch.txt'), 'not a profile\n', 'utf8');
    seedClaudeProfile(extTarget);
    fs.symlinkSync(extTarget, symProfile);

    const env = makeIsoEnv(tmpHome);
    const roots = discoverClaudeConfigRoots(tmpHome, env, null);
    assert.deepStrictEqual(roots, [primary, fyc, iquint]);

    // Dry-run reports all 3 profiles without mutating files
    const dry = syncAllHarnesses({ dryRun: true, autoPull: false, harnesses: ['claude'], env });
    assert.strictEqual(dry.results[0].detected, true);
    assert.deepStrictEqual(dry.results[0].profiles, ['.claude', '.claude-fyc', '.claude-iquint']);
    assert.match(dry.results[0].action, /across 3 profiles/);
    assert.strictEqual(fs.existsSync(path.join(fyc, 'plugins', 'installed_plugins.json')), false);

    // Live sync installs across all 3 non-symlink profiles and ignores non-profile & symlink
    const live = syncAllHarnesses({ dryRun: false, autoPull: false, harnesses: ['claude'], env });
    assert.strictEqual(live.results[0].detected, true);
    assert.notStrictEqual(live.results[0].ok, false);
    assert.deepStrictEqual(live.results[0].profiles, ['.claude', '.claude-fyc', '.claude-iquint']);

    for (const root of [primary, fyc, iquint]) {
      const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
      assert.strictEqual(settings.enabledPlugins['propellerhead@propellerhead'], true);
      const installed = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'installed_plugins.json'), 'utf8'));
      assert.ok(Array.isArray(installed.plugins['propellerhead@propellerhead']));
      assert.strictEqual(
        fs.existsSync(path.join(root, 'plugins', 'marketplaces', 'propellerhead', 'crew-persona.json')),
        true
      );
    }

    assert.strictEqual(fs.existsSync(path.join(nonProfile, 'plugins')), false);
    assert.strictEqual(fs.existsSync(path.join(extTarget, 'plugins', 'installed_plugins.json')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(extTarget, { recursive: true, force: true });
  }
});

test('2. explicit CLAUDE_CONFIG_DIR targets ONLY that profile and leaves siblings untouched', () => {
  const tmpHome = makeTempDir('ph-claude-explicit-');
  try {
    const primary = path.join(tmpHome, '.claude');
    const fyc = path.join(tmpHome, '.claude-fyc');
    const iquint = path.join(tmpHome, '.claude-iquint');

    seedClaudeProfile(primary);
    seedClaudeProfile(fyc);
    seedClaudeProfile(iquint);

    const primaryBefore = fs.readFileSync(path.join(primary, 'settings.json'), 'utf8');
    const iquintBefore = fs.readFileSync(path.join(iquint, 'settings.json'), 'utf8');

    const env = makeIsoEnv(tmpHome, { CLAUDE_CONFIG_DIR: fyc });
    const report = syncAllHarnesses({ dryRun: false, autoPull: false, harnesses: ['claude'], env });

    assert.strictEqual(report.results[0].detected, true);
    assert.notStrictEqual(report.results[0].ok, false);
    assert.deepStrictEqual(report.results[0].profiles, ['.claude-fyc']);

    const fycSettings = JSON.parse(fs.readFileSync(path.join(fyc, 'settings.json'), 'utf8'));
    assert.strictEqual(fycSettings.enabledPlugins['propellerhead@propellerhead'], true);

    assert.strictEqual(fs.readFileSync(path.join(primary, 'settings.json'), 'utf8'), primaryBefore);
    assert.strictEqual(fs.existsSync(path.join(primary, 'plugins', 'installed_plugins.json')), false);
    assert.strictEqual(fs.readFileSync(path.join(iquint, 'settings.json'), 'utf8'), iquintBefore);
    assert.strictEqual(fs.existsSync(path.join(iquint, 'plugins', 'installed_plugins.json')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('3. zero-bloat CLAUDE.md hygiene links @~/.claude/CLAUDE.md, strips duplicate bridges, and honors CREW_CLAUDE_NO_IMPORT=1', () => {
  const tmpHome = makeTempDir('ph-claude-md-');
  try {
    const primary = path.join(tmpHome, '.claude');
    const fyc = path.join(tmpHome, '.claude-fyc');
    const noImportRoot = path.join(tmpHome, '.claude-noimport');
    const absentPrimaryRoot = path.join(tmpHome, '.claude-empty');

    seedClaudeProfile(primary);
    seedClaudeProfile(fyc);
    seedClaudeProfile(noImportRoot);
    seedClaudeProfile(absentPrimaryRoot);

    // When primary ~/.claude/CLAUDE.md does not exist, secondary CLAUDE.md is never created (zero bloat)
    const noPrimary = syncSecondaryClaudeMdHygiene(absentPrimaryRoot, tmpHome, tmpHome, {});
    assert.strictEqual(noPrimary.changed, false);
    assert.strictEqual(fs.existsSync(path.join(absentPrimaryRoot, 'CLAUDE.md')), false);

    // Seed primary CLAUDE.md with user rules + Crew standby bridge
    const primaryMd = `## Global Rules\nKeep diffs minimal.\n\n${CLAUDE_BRIDGE_START}\nCrew standby bridge\n${CLAUDE_BRIDGE_END}\n`;
    fs.writeFileSync(path.join(primary, 'CLAUDE.md'), primaryMd, 'utf8');

    // Secondary profile initially has duplicate bridge + custom profile note
    fs.writeFileSync(
      path.join(fyc, 'CLAUDE.md'),
      `Profile-specific note.\n\n${CLAUDE_BRIDGE_START}\nstale duplicate bridge\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );

    const res = syncAllHarnesses({ dryRun: false, autoPull: false, harnesses: ['claude'], env: makeIsoEnv(tmpHome) });
    assert.notStrictEqual(res.results[0].ok, false);

    // Primary CLAUDE.md preserved untouched
    assert.strictEqual(fs.readFileSync(path.join(primary, 'CLAUDE.md'), 'utf8'), primaryMd);

    // Secondary CLAUDE.md starts with @~/.claude/CLAUDE.md, retains profile note, and has zero duplicate bridge
    const fycMd = fs.readFileSync(path.join(fyc, 'CLAUDE.md'), 'utf8');
    assert.ok(fycMd.startsWith(`${CLAUDE_DEFAULT_IMPORT_LINE}\n`));
    assert.ok(fycMd.includes('Profile-specific note.'));
    assert.strictEqual(fycMd.includes(CLAUDE_BRIDGE_START), false);
    assert.strictEqual(fycMd.includes(CLAUDE_BRIDGE_END), false);

    // Idempotent on second sync
    const second = syncSecondaryClaudeMdHygiene(fyc, tmpHome, tmpHome, {});
    assert.strictEqual(second.changed, false);

    // Opt-out via CREW_CLAUDE_NO_IMPORT=1 preserves self-contained secondary CLAUDE.md
    fs.writeFileSync(
      path.join(noImportRoot, 'CLAUDE.md'),
      `Isolated profile.\n\n${CLAUDE_BRIDGE_START}\nkeep isolated bridge\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );
    const optOut = syncSecondaryClaudeMdHygiene(noImportRoot, tmpHome, tmpHome, { CREW_CLAUDE_NO_IMPORT: '1' });
    assert.strictEqual(optOut.changed, false);
    const noImpText = fs.readFileSync(path.join(noImportRoot, 'CLAUDE.md'), 'utf8');
    assert.strictEqual(noImpText.includes(CLAUDE_DEFAULT_IMPORT_LINE), false);
    assert.ok(noImpText.includes(CLAUDE_BRIDGE_START));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('4. fail-closed symlink rejection for explicit CLAUDE_CONFIG_DIR and secondary CLAUDE.md', () => {
  const tmpHome = makeTempDir('ph-claude-symlink-');
  const outsideDir = makeTempDir('ph-claude-outside-');
  try {
    const sentinel = path.join(outsideDir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'DO_NOT_TOUCH\n', 'utf8');

    // (a) Explicit CLAUDE_CONFIG_DIR pointing to a symlink fails closed
    const symConfigDir = path.join(tmpHome, '.claude-link');
    fs.symlinkSync(outsideDir, symConfigDir);
    const symRootReport = syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      harnesses: ['claude'],
      env: makeIsoEnv(tmpHome, { CLAUDE_CONFIG_DIR: symConfigDir }),
    });
    assert.strictEqual(symRootReport.results[0].ok, false);
    assert.match(symRootReport.results[0].error, /Refusing symlink/);
    assert.strictEqual(fs.existsSync(path.join(outsideDir, 'settings.json')), false);

    // (b) Symlinked secondary CLAUDE.md fails closed before mutating settings.json
    const primary = path.join(tmpHome, '.claude');
    const secRoot = path.join(tmpHome, '.claude-sec');
    seedClaudeProfile(primary);
    seedClaudeProfile(secRoot);
    fs.writeFileSync(path.join(primary, 'CLAUDE.md'), '## Primary Rule\n', 'utf8');
    fs.symlinkSync(sentinel, path.join(secRoot, 'CLAUDE.md'));

    const secBefore = fs.readFileSync(path.join(secRoot, 'settings.json'), 'utf8');
    const secReport = syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      harnesses: ['claude'],
      env: makeIsoEnv(tmpHome, { CLAUDE_CONFIG_DIR: secRoot }),
    });
    assert.strictEqual(secReport.results[0].ok, false);
    assert.match(secReport.results[0].error, /Refusing symlink/);
    assert.strictEqual(fs.readFileSync(sentinel, 'utf8'), 'DO_NOT_TOUCH\n');
    assert.strictEqual(fs.readFileSync(path.join(secRoot, 'settings.json'), 'utf8'), secBefore);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('5. hook read-only fallback resolves CLAUDE_CONFIG_DIR first, falls back to ~/.claude, and rejects symlinks', () => {
  const tmpHome = makeTempDir('ph-hook-fallback-');
  const tmpCwd = makeTempDir('ph-hook-cwd-');
  const outsideDir = makeTempDir('ph-hook-outside-');
  try {
    const primary = path.join(tmpHome, '.claude');
    const secondary = path.join(tmpHome, '.claude-fyc');
    fs.mkdirSync(path.join(primary, 'plugins', 'cache', 'neckbeard'), { recursive: true });
    fs.mkdirSync(path.join(primary, 'plugins', 'cache', 'rainmaker'), { recursive: true });
    fs.mkdirSync(path.join(secondary, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(secondary, 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'rainmaker@rainmaker': false } }, null, 2) + '\n',
      'utf8'
    );

    const env = makeIsoEnv(tmpHome, {
      CLAUDE_CONFIG_DIR: secondary,
      CREW_HARNESS: 'claude',
      CREW_SOLO_PERSONA: '',
    });

    assert.strictEqual(claudeDir(env), secondary);
    assert.deepStrictEqual(claudeDirs(env), [secondary, primary]);

    // Active secondary profile finds neckbeard via read-only fallback to ~/.claude,
    // while honoring secondary's explicit `rainmaker@rainmaker: false` override
    const info = detectCrewEnsemble('propellerhead', tmpCwd, env);
    assert.ok(info.installedPeers.includes('neckbeard'));
    assert.strictEqual(info.installedPeers.includes('rainmaker'), false);

    // Fail-closed: if ~/.claude is a symlink, fallback must NOT traverse it
    const symHome = makeTempDir('ph-hook-symhome-');
    try {
      const symPrimary = path.join(symHome, '.claude');
      const symSecondary = path.join(symHome, '.claude-fyc');
      fs.mkdirSync(path.join(outsideDir, 'plugins', 'cache', 'headhoncho'), { recursive: true });
      fs.symlinkSync(outsideDir, symPrimary);
      fs.mkdirSync(path.join(symSecondary, 'plugins'), { recursive: true });

      const symEnv = makeIsoEnv(symHome, {
        CLAUDE_CONFIG_DIR: symSecondary,
        CREW_HARNESS: 'claude',
        CREW_SOLO_PERSONA: '',
      });
      const symInfo = detectCrewEnsemble('propellerhead', tmpCwd, symEnv);
      assert.strictEqual(symInfo.installedPeers.includes('headhoncho'), false);
    } finally {
      fs.rmSync(symHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('6. --no-hooks and CREW_MANAGED_INSTALL=1 keep disable-model-invocation: true and avoid enabling standalone hooks', () => {
  const tmpHome = makeTempDir('ph-nohooks-');
  try {
    const primary = path.join(tmpHome, '.claude');
    const fyc = path.join(tmpHome, '.claude-fyc');
    const cursorRoot = path.join(tmpHome, '.cursor');
    const openCodeDir = path.join(tmpHome, '.config', 'opencode');

    seedClaudeProfile(primary);
    seedClaudeProfile(fyc);
    fs.mkdirSync(cursorRoot, { recursive: true });
    fs.mkdirSync(openCodeDir, { recursive: true });

    const cursorSentinel = JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'node "/keep/me.js"' }] } }, null, 2) + '\n';
    fs.writeFileSync(path.join(cursorRoot, 'hooks.json'), cursorSentinel, 'utf8');

    const report = syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      harnesses: ['claude', 'cursor', 'opencode'],
      env: makeIsoEnv(tmpHome, { CREW_MANAGED_INSTALL: '1' }),
    });

    for (const id of ['claude', 'cursor', 'opencode']) {
      const row = report.results.find((r) => r.id === id);
      assert.ok(row && row.detected && row.ok !== false, `expected ${id} to succeed`);
    }

    // Claude cache synced across both profiles, enabledPlugins kept false
    for (const root of [primary, fyc]) {
      const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
      assert.strictEqual(settings.enabledPlugins['propellerhead@propellerhead'], false);
      const skillFile = path.join(root, 'plugins', 'cache', 'propellerhead', 'propellerhead', report.version, 'skills', 'propellerhead', 'SKILL.md');
      assert.strictEqual(fs.existsSync(skillFile), true);
      const skillContent = fs.readFileSync(skillFile, 'utf8');
      assert.match(skillContent, /^disable-model-invocation:\s*true$/m);
    }

    // Cursor hooks.json untouched and OpenCode plugin hook skipped
    assert.strictEqual(fs.readFileSync(path.join(cursorRoot, 'hooks.json'), 'utf8'), cursorSentinel);
    assert.strictEqual(fs.existsSync(path.join(openCodeDir, 'plugins', 'propellerhead.mjs')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
