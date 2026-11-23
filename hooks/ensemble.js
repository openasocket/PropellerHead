'use strict';
/**
 * Crew Universe Singleton vs. Multi-Peer Ensemble Coexistence Helper (`hooks/ensemble.js`)
 *
 * 1. Singleton / Solo Persona (1 persona installed on a harness, or CREW_SOLO_PERSONA=propellerhead):
 *    - Emits full first-person solo rules and mandatory 3-line footer unchanged.
 *    - Emits its own store context and `Crew Peers [active]` summary when repo stores exist.
 * 2. Multi-Peer Ensemble (2+ Crew personas installed on the same harness):
 *    - Detects installed/enabled Crew plugins across Claude Code, Codex, Grok, Antigravity,
 *      Gemini, OpenCode, and repo stores.
 *    - Elects a single deterministic Ensemble Leader in pipeline order:
 *      rainmaker -> propellerhead -> neckbeard -> hipster -> edgelord
 *      so `Crew Peers [active]` and the ensemble banner are emitted once instead of 5 times.
 *    - Adapts `End every reply with ...` to domain-routed Ensemble Mode in `SessionStart` and
 *      `SubagentStart` without modifying `AGENTS.md` or `skills/propellerhead/SKILL.md`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const CREW_PIPELINE_ORDER = ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'];

const CREW_STORE_FILES = {
  rainmaker: '.rainmaker.json',
  propellerhead: '.propellerhead.json',
  neckbeard: '.neckbeard.json',
  hipster: '.hipster.json',
  edgelord: '.edgelord.json',
};

function getHomeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function detectCrewEnsemble(selfId = 'propellerhead', cwd = process.cwd(), env = process.env) {
  const normalizedSelf = String(selfId || 'propellerhead').toLowerCase().trim();

  if (env.CREW_SOLO_PERSONA && env.CREW_SOLO_PERSONA.toLowerCase().trim() === normalizedSelf) {
    return {
      selfId: normalizedSelf,
      installedPeers: [normalizedSelf],
      isEnsemble: false,
      isEnsembleLeader: true,
      leaderId: normalizedSelf,
    };
  }

  const home = getHomeDir(env);
  const claudeRoot = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const detected = new Set();
  if (CREW_PIPELINE_ORDER.includes(normalizedSelf)) {
    detected.add(normalizedSelf);
  }

  let claudeEnabled = null;
  const claudeSettingsPath = path.join(claudeRoot, 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      if (s && s.enabledPlugins && typeof s.enabledPlugins === 'object') {
        claudeEnabled = s.enabledPlugins;
      }
    } catch {}
  }

  let grokInstalled = [];
  const grokInstalledDir = path.join(home, '.grok', 'installed-plugins');
  if (fs.existsSync(grokInstalledDir)) {
    try {
      grokInstalled = fs.readdirSync(grokInstalledDir).map((e) => e.toLowerCase());
    } catch {}
  }

  for (const id of CREW_PIPELINE_ORDER) {
    if (claudeEnabled && claudeEnabled[`${id}@${id}`] === true) {
      detected.add(id);
      continue;
    }
    if (fs.existsSync(path.join(claudeRoot, 'plugins', 'marketplaces', id))) {
      if (!claudeEnabled || claudeEnabled[`${id}@${id}`] !== false) {
        detected.add(id);
        continue;
      }
    }
    if (fs.existsSync(path.join(home, '.codex', 'plugins', 'cache', id))) {
      detected.add(id);
      continue;
    }
    if (fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', id))) {
      detected.add(id);
      continue;
    }
    if (fs.existsSync(path.join(home, '.gemini', 'extensions', id))) {
      detected.add(id);
      continue;
    }
    if (fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', `${id}.mjs`))) {
      detected.add(id);
      continue;
    }
    if (grokInstalled.some((e) => e.startsWith(id))) {
      detected.add(id);
      continue;
    }
    if (cwd && fs.existsSync(path.join(cwd, CREW_STORE_FILES[id]))) {
      detected.add(id);
    }
  }

  const installedPeers = CREW_PIPELINE_ORDER.filter((id) => detected.has(id));
  const leaderId = installedPeers[0] || normalizedSelf;
  const isEnsemble = installedPeers.length >= 2;
  const isEnsembleLeader = leaderId === normalizedSelf;

  return {
    selfId: normalizedSelf,
    installedPeers,
    isEnsemble,
    isEnsembleLeader,
    leaderId,
  };
}

function formatEnsembleRules(rawRulesText, ensembleInfo) {
  const text = String(rawRulesText || '');
  if (!ensembleInfo || !ensembleInfo.isEnsemble) {
    return text;
  }

  const adapted = text.replace(
    /End every reply with ([^.\n]+)\./i,
    'When acting as the lead specialist for this domain (or when invoked directly via its slash command / subagent), end your reply with $1.'
  );

  if (ensembleInfo.isEnsembleLeader) {
    const header =
      `[5-Character Crew Ensemble Active: ${ensembleInfo.installedPeers.join(' -> ')}]\n` +
      "Multiple Crew Universe personas are installed in unison on this harness. Apply every active persona's 3 Gates to its domain (RainMaker for scope/cutline/ROI, PropellerHead for DAG decomposition & root-cause invariants, NeckBeard for Safe/Fast@Load/Done implementation, Hipster for <5s UX/DX & live-glass verification, EdgeLord for hostile red-team & chaos testing). Use the 3-line footer of the persona that owns the primary task domain rather than stacking all 5 footers on one reply.\n\n";
    return header + adapted;
  }

  return adapted;
}

module.exports = {
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  detectCrewEnsemble,
  formatEnsembleRules,
};
