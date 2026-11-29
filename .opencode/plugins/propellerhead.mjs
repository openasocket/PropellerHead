// PropellerHead native plugin for OpenCode & Kilo Code.
// Mounts the PropellerHead skills and injects the active Decomposition Ladder & 3 Gates,
// .propellerhead.json DAG slices / invariants / banned symptom traps, Crew peer summary,
// VIBES TRACE telemetry, and compact $CREW_CONFIG_DIR 3-Tier Memory digest.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { defaultLevel, defaultPersona, normalizeLevel, rules, detectCrewEnsemble, formatEnsembleRules } = require('../../hooks/lib.js');
const { handleSubcommand, parseCommand } = require('../../hooks/prompt.js');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('../../hooks/decomp.js');
const { DIGEST_TOKEN_BUDGET, formatCompactMemoryDigest } = require('../../hooks/memory.js');
const { formatStandaloneToolingContext } = require('../../hooks/tooling.js');

let sessionLevel = defaultLevel();

function assembleContextPayload(workspaceRoot = process.cwd()) {
  if (!sessionLevel || sessionLevel === 'off') return '';
  const cfg = readProjectConfig(workspaceRoot);
  const persona = (cfg && cfg.persona) || defaultPersona();
  const ensembleInfo = detectCrewEnsemble('propellerhead', workspaceRoot, process.env);
  const blocks = [formatEnsembleRules(rules(sessionLevel, persona), ensembleInfo)];
  try {
    const projBlock = formatProjectContext(workspaceRoot, process.env, { includeCrew: ensembleInfo.isEnsembleLeader });
    if (projBlock) blocks.push(projBlock);
  } catch {}
  try {
    const vibesBlock = formatVibesIncidentContext(workspaceRoot);
    if (vibesBlock) blocks.push(vibesBlock);
  } catch {}
  try {
    const memBlock = formatCompactMemoryDigest(workspaceRoot, { maxTokens: DIGEST_TOKEN_BUDGET }, process.env);
    if (memBlock) blocks.push(memBlock);
  } catch {}
  try {
    const toolingBlock = formatStandaloneToolingContext(workspaceRoot, process.env);
    if (toolingBlock) blocks.push(toolingBlock);
  } catch {}
  return blocks.join('\n\n');
}

function loadBundledSkills() {
  const rootSkillsDir = path.resolve(pluginDir, '../../skills');
  try {
    return fs
      .readdirSync(rootSkillsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => {
        const skillPath = path.join(rootSkillsDir, ent.name, 'SKILL.md');
        const raw = fs.readFileSync(skillPath, 'utf8');
        return {
          id: ent.name,
          name: ent.name,
          description: `PropellerHead skill (${ent.name})`,
          path: skillPath,
          content: raw.replace(/^---[\s\S]*?---\s*/, '').trim(),
        };
      });
  } catch {
    return [];
  }
}

export default {
  id: 'propellerhead',

  async setup(hostCtx) {
    const skills = loadBundledSkills();
    if (hostCtx?.skill?.transform) {
      await hostCtx.skill.transform((registry) => {
        for (const s of skills) registry.add(s);
      });
    }
    if (hostCtx?.command?.transform) {
      await hostCtx.command.transform((registry) => {
        registry.add({
          name: 'propellerhead',
          description: 'Manage PropellerHead level, persona (danny|dani), DAG slices, invariants, memory, git sharing, and Crew status',
          execute: async ({ prompt }) => {
            const parsed = parseCommand(`/propellerhead ${(prompt && prompt.text) || ''}`);
            if (typeof parsed === 'string' && normalizeLevel(parsed)) sessionLevel = normalizeLevel(parsed);
            else if (parsed === 'on') sessionLevel = sessionLevel === 'off' ? 'full' : sessionLevel;
            else if (parsed && typeof parsed === 'object') handleSubcommand(parsed, process.cwd());
          },
        });
      });
    }
    const appendSystemContext = (evt) => {
      const payload = assembleContextPayload(process.cwd());
      if (payload && Array.isArray(evt?.system)) {
        evt.system.push({ type: 'text', text: payload });
      }
    };
    if (hostCtx?.session?.hook) {
      await hostCtx.session.hook('context', appendSystemContext);
      await hostCtx.session.hook('compaction', appendSystemContext);
    }
  },

  async server() {
    return {
      config: async (cfg) => {
        cfg.skills = cfg.skills || {};
        cfg.skills.paths = cfg.skills.paths || [];
        const rootSkillsDir = path.resolve(pluginDir, '../../skills');
        if (!cfg.skills.paths.includes(rootSkillsDir)) cfg.skills.paths.push(rootSkillsDir);
      },
      'experimental.chat.system.transform': async (_req, res) => {
        const payload = assembleContextPayload(process.cwd());
        if (!payload) return;
        if (res.system.length > 0) res.system[res.system.length - 1] += '\n\n' + payload;
        else res.system.push(payload);
      },
    };
  },
};
