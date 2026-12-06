'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PITCH = 'Slice every feature into an atomic, conflict-free dependency DAG with pre-mortem defenses; strip every bug and incident down to its root state transition, banned symptom trap, sibling variants, and permanent invariant.';

function p(rel) {
  return path.join(ROOT, rel);
}

function readText(rel) {
  return fs.readFileSync(p(rel), 'utf8');
}

function readJson(rel) {
  return JSON.parse(readText(rel));
}

test('hook file split and host adapter manifests', () => {
  assert.strictEqual(fs.existsSync(p('hooks/hooks.json')), false);
  assert.strictEqual(fs.existsSync(p('hooks/claude-hooks.json')), true);

  const pkg = readJson('package.json');
  const claudePlugin = readJson('.claude-plugin/plugin.json');
  const codexPlugin = readJson('.codex-plugin/plugin.json');
  assert.ok(Array.isArray(claudePlugin.hooks) && claudePlugin.hooks.some((h) => h.includes('hooks/claude-hooks.json')));
  assert.strictEqual('hooks' in codexPlugin, false, '.codex-plugin/plugin.json must not declare dead hooks field');

  for (const manifest of ['plugin.json', '.github/plugin/plugin.json']) {
    assert.strictEqual('hooks' in readJson(manifest), false, `${manifest} must not have a hooks key`);
  }
  assert.strictEqual(fs.existsSync(p('skills/plugin.json')), false, 'stray skills/plugin.json must be deleted');

  const rootPlugin = readJson('plugin.json');
  assert.strictEqual(rootPlugin.version, pkg.version);
  assert.strictEqual(rootPlugin.skills, './skills');
  assert.strictEqual(rootPlugin.agents, './agents');

  const grokMarketplace = readJson('.grok-plugin/marketplace.json');
  assert.strictEqual(grokMarketplace.plugins[0].source, './');

  const geminiExt = readJson('gemini-extension.json');
  assert.strictEqual(geminiExt.contextFileName, 'AGENTS.md');
  for (const skill of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    const openaiYaml = readText(`skills/${skill}/agents/openai.yaml`);
    assert.match(openaiYaml, /allow_implicit_invocation:\s*false/, `${skill}/agents/openai.yaml must disable implicit invocation`);
  }
});

test('repository and skill directory layout matches SPEC.md', () => {
  for (const required of [
    'AGENTS.md',
    'README.md',
    'SPEC.md',
    'CREW_PROTOCOL.md',
    'crew-persona.json',
    '.crew/sparks.example.yaml',
    'assets/hero.jpg',
    'package.json',
    'plugin.json',
    'gemini-extension.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
    '.github/copilot-instructions.md',
    '.github/plugin/plugin.json',
    '.grok-plugin/marketplace.json',
    '.opencode/plugins/propellerhead.mjs',
    'pi-extension/index.js',
    'agents/propellerhead.md',
    'agents/propellerhead-postmortem.md',
    'skills/propellerhead/SKILL.md',
    'skills/propellerhead/agents/openai.yaml',
    'skills/propellerhead-decomp/SKILL.md',
    'skills/propellerhead-decomp/agents/openai.yaml',
    'skills/propellerhead-premortem/SKILL.md',
    'skills/propellerhead-premortem/agents/openai.yaml',
    'skills/propellerhead-postmortem/SKILL.md',
    'skills/propellerhead-postmortem/agents/openai.yaml',
    'skills/propellerhead-gain/SKILL.md',
    'skills/propellerhead-gain/agents/openai.yaml',
    'skills/propellerhead-memory/SKILL.md',
    'skills/propellerhead-memory/agents/openai.yaml',
    'hooks/claude-hooks.json',
    'hooks/lib.js',
    'hooks/ensemble.js',
    'hooks/decomp.js',
    'hooks/memory.js',
    'hooks/guard.js',
    'hooks/prompt.js',
    'hooks/session-start.js',
    'hooks/subagent-start.js',
    'scripts/install-all.js',
  ]) {
    assert.strictEqual(fs.existsSync(p(required)), true, `${required} must exist`);
  }
  for (const skill of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    const openaiYaml = readText(`skills/${skill}/agents/openai.yaml`);
    assert.match(openaiYaml, /allow_implicit_invocation:\s*false/, `${skill}/agents/openai.yaml must disable implicit invocation`);
  }
});

test('core ruleset parity, line limits, required phrases, and forbidden terms', () => {
  const skillRaw = readText('skills/propellerhead/SKILL.md');
  const skillBody = skillRaw.replace(/^---[\s\S]*?---\s*/, '');
  const agents = readText('AGENTS.md');

  assert.ok(skillBody.trimEnd().split('\n').length <= 110, 'skill body after frontmatter must be <= 110 lines');
  assert.ok(agents.trimEnd().split('\n').length <= 110, 'AGENTS.md must be <= 110 lines');
  assert.strictEqual(skillBody.trim(), agents.trim(), 'skills/propellerhead/SKILL.md body after frontmatter and AGENTS.md must be identical');

  const requiredPhrases = [
    'Decomp Danny',
    'Decomp Dani',
    'Forward or Reverse?',
    'Where Are the Seams & Flows?',
    'Symptom vs. Root Mechanism:',
    'Where Else Does This Pattern Lurk?',
    'The Decomposition Ladder',
    'Atomic:',
    'Root-Proven:',
    'Immunized:',
    '.propellerhead.json',
    '.rainmaker-inbox.jsonl',
    '[PROPELLERHEAD-SPEC id=...]',
    'filesInScope',
    'filesOutOfScope',
    'doneWhenCommand',
    'budget',
    'reviewer',
    'cross-model-family',
    'CREW_PORT_BASE',
    'CREW_DB_PATH',
    'CREW_TMP_DIR',
    'INV-LLM-07',
    'Grounded Candor (Anti-Sycophancy)',
    'No filler praise',
    'verifiable evidence',
    'compliment sandwiches',
    'social pressure',
    'Git Commits & Releases',
    'Crew: PropellerHead <https://thecrewis.here/propellerhead>',
    'plan.gitTrailer',
    '--generate-notes',
    "## What's Changed",
    '**Full Changelog**',
  ];

  for (const phrase of requiredPhrases) {
    assert.ok(skillRaw.includes(phrase), `skills/propellerhead/SKILL.md missing: ${phrase}`);
    assert.ok(agents.includes(phrase), `AGENTS.md missing: ${phrase}`);
  }

  const forbidden = [
    'CLAUDE_PLUGIN_ROOT',
    'hookSpecificOutput',
  ];

  for (const file of [
    'skills/propellerhead/SKILL.md',
    'AGENTS.md',
    'skills/propellerhead-decomp/SKILL.md',
    'skills/propellerhead-premortem/SKILL.md',
    'skills/propellerhead-postmortem/SKILL.md',
  ]) {
    const content = readText(file);
    for (const term of forbidden) {
      assert.ok(!content.includes(term), `${file} must not contain "${term}"`);
    }
  }
  for (const skill of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    const openaiYaml = readText(`skills/${skill}/agents/openai.yaml`);
    assert.match(openaiYaml, /allow_implicit_invocation:\s*false/, `${skill}/agents/openai.yaml must disable implicit invocation`);
  }
});

test('branch skills, subagents, and copilot instructions content', () => {
  const decomp = readText('skills/propellerhead-decomp/SKILL.md');
  assert.match(decomp, /Dependency DAG of Atomic Slices/);
  assert.match(decomp, /100% disjoint `files` arrays/);
  assert.ok(decomp.includes('[PROPELLERHEAD-SPEC'));
  for (const term of [
    'goal',
    'filesInScope',
    'filesOutOfScope',
    'doneWhenCommand',
    'budget',
    'reviewer',
    'cross-model-family',
    'CREW_PORT_BASE',
    'CREW_DB_PATH',
    'CREW_TMP_DIR',
    'INV-LLM-07',
  ]) {
    assert.ok(decomp.includes(term), `skills/propellerhead-decomp/SKILL.md missing: ${term}`);
  }
  assert.match(decomp, /context is passed, never assumed/i);
  assert.match(decomp, />\s*20 min/);
  assert.match(decomp, /3.*review rounds/i);

  const premortem = readText('skills/propellerhead-premortem/SKILL.md');
  assert.match(premortem, /state-race/);
  assert.match(premortem, /budget-truncation/);
  assert.match(premortem, /symptom-mask/);
  for (const term of ['CREW_PORT_BASE', 'CREW_DB_PATH', 'CREW_TMP_DIR', 'INV-LLM-07', 'doneWhenCommand']) {
    assert.ok(premortem.includes(term), `skills/propellerhead-premortem/SKILL.md missing: ${term}`);
  }
  assert.match(premortem, />\s*20 min/);
  assert.match(premortem, /3.*review rounds/i);

  const postmortem = readText('skills/propellerhead-postmortem/SKILL.md');
  assert.match(postmortem, /Post-Mortem Analysis/);
  assert.match(postmortem, /symptomTrapRejected/);
  assert.match(postmortem, /rootMechanism/);
  assert.match(postmortem, /variantsFound/);

  const gain = readText('skills/propellerhead-gain/SKILL.md');
  assert.match(gain, /Variant Multiplier/);
  assert.ok(gain.includes('node hooks/decomp.js --gain'));

  const memory = readText('skills/propellerhead-memory/SKILL.md');
  assert.match(memory, /3-Tier Memory Inspector/);
  assert.ok(memory.includes('node hooks/memory.js'));
  assert.match(memory, /Hard Compliance Compartment Wall/);
  assert.match(memory, /Anti-Memory-Poisoning Gate/);

  const sparks = readText('.crew/sparks.example.yaml');
  assert.match(sparks, /engine:\s*crew-spark/);
  assert.match(sparks, /persona:\s*propellerhead/);
  assert.match(sparks, /delta_only:\s*true/);
  assert.match(sparks, /INV-15/);
  assert.ok(sparks.includes('{{SPARK_'));

  const copilot = readText('.github/copilot-instructions.md');
  assert.ok(copilot.includes('AGENTS.md'));
  assert.ok(copilot.includes('propellerhead-decomp'));
  assert.ok(copilot.includes('propellerhead-postmortem'));
  assert.ok(copilot.includes('propellerhead-memory'));
  for (const rel of ['agents/propellerhead.md', '.github/copilot-instructions.md', 'rules/propellerhead.mdc']) {
    const content = readText(rel);
    assert.ok(content.includes('Crew: PropellerHead <https://thecrewis.here/propellerhead>'), `${rel} must enforce Crew: trailer`);
    assert.ok(content.includes('plan.gitTrailer'), `${rel} must reference FlashMob plan.gitTrailer`);
    assert.ok(content.includes('--generate-notes'), `${rel} must explicitly ban bare --generate-notes`);
    assert.ok(content.includes("What's Changed"), `${rel} must require What's Changed in release notes`);
    assert.ok(content.includes('Full Changelog'), `${rel} must require Full Changelog in release notes`);
  }
  for (const skill of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    const openaiYaml = readText(`skills/${skill}/agents/openai.yaml`);
    assert.match(openaiYaml, /allow_implicit_invocation:\s*false/, `${skill}/agents/openai.yaml must disable implicit invocation`);
  }
});

test('shared description pitch across manifests, README, and zero real local paths in tracked files', () => {
  assert.strictEqual(readJson('package.json').description, PITCH);
  assert.strictEqual(readJson('.claude-plugin/plugin.json').description, PITCH);
  const claudeMarketplace = readJson('.claude-plugin/marketplace.json');
  assert.strictEqual(claudeMarketplace.description, PITCH);
  assert.strictEqual(claudeMarketplace.plugins[0].description, PITCH);
  assert.strictEqual(readJson('.codex-plugin/plugin.json').description, PITCH);
  assert.strictEqual(readJson('.github/plugin/plugin.json').description, PITCH);
  assert.strictEqual(readJson('plugin.json').description, PITCH);
  assert.strictEqual(readJson('gemini-extension.json').description, PITCH);
  assert.strictEqual(readJson('.grok-plugin/marketplace.json').plugins[0].description, PITCH);

  const readme = readText('README.md');
  for (const s of [
    PITCH,
    'claude plugin marketplace add openasocket/PropellerHead',
    'claude plugin install propellerhead@propellerhead',
    'codex plugin marketplace add openasocket/PropellerHead',
    'codex plugin add propellerhead@propellerhead',
    'copilot plugin marketplace add openasocket/PropellerHead',
    'copilot plugin install propellerhead@propellerhead',
    'grok plugin install openasocket/PropellerHead --trust',
    'agy plugin install https://github.com/openasocket/PropellerHead',
    'gemini extensions install https://github.com/openasocket/PropellerHead',
    'scripts/install-all.js',
    'AGENTS.md',
  ]) {
    assert.ok(readme.includes(s), `README.md missing: ${s}`);
  }

  let tracked = [];
  try {
    tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .map((s) => s.trim())
      .filter((f) => f && !/\.(jpg|png|gif|ico|webp)$/i.test(f));
  } catch {
    tracked = ['AGENTS.md', 'README.md', 'SPEC.md', 'CREW_PROTOCOL.md', 'package.json'];
  }

  const realLocalPathRe = /\/(?:Users|home)\/[A-Za-z0-9_-]+/;
  const winLocalPathRe = /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/;
  for (const rel of tracked) {
    if (!fs.existsSync(p(rel))) continue;
    const text = readText(rel);
    assert.ok(!realLocalPathRe.test(text), `${rel} must not contain a real local user home path`);
    assert.ok(!winLocalPathRe.test(text), `${rel} must not contain a real Windows local user home path`);
  }
  for (const skill of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    const openaiYaml = readText(`skills/${skill}/agents/openai.yaml`);
    assert.match(openaiYaml, /allow_implicit_invocation:\s*false/, `${skill}/agents/openai.yaml must disable implicit invocation`);
  }
});

test('version lockstep across all manifests, README badge, SPEC.md, and installer fallback', () => {
  const pkg = readJson('package.json');
  const expected = pkg.version;
  assert.match(expected, /^\d+\.\d+\.\d+$/);

  for (const manifest of [
    'plugin.json',
    'crew-persona.json',
    'gemini-extension.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
  ]) {
    assert.strictEqual(readJson(manifest).version, expected, `${manifest} version must match package.json (${expected})`);
  }

  const cursorMp = readJson('.cursor-plugin/marketplace.json');
  assert.strictEqual(cursorMp.metadata && cursorMp.metadata.version, expected, `.cursor-plugin/marketplace.json metadata.version must match ${expected}`);

  const readme = readText('README.md');
  assert.ok(readme.includes(`version-v${expected}%20`), `README.md badge URL must match v${expected}`);
  assert.ok(readme.includes(`alt="v${expected} · AGPL-3.0-only"`), `README.md badge alt must match v${expected}`);

  const spec = readText('SPEC.md');
  assert.ok(spec.includes(`"version": "${expected}"`), `SPEC.md package.json tree note must match ${expected}`);

  const installer = readText('scripts/install-all.js');
  assert.ok(installer.includes(`parsed.version.trim() : '${expected}'`), `scripts/install-all.js fallback version must match ${expected}`);
});
