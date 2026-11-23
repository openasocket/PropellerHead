'use strict';
// SubagentStart: inject active PropellerHead ruleset (adapted for Singleton vs. Multi-Peer Ensemble coexistence),
// active slice contract, banned symptom traps, permanent invariants, and Crew peer summary into child subagents.
// PROPELLERHEAD_SUBAGENTS=0 turns this off.

const {
  readInput,
  readLevel,
  defaultPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./lib');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');

(async () => {
  if (process.env.PROPELLERHEAD_SUBAGENTS === '0') return;
  const input = await readInput();
  const level = readLevel(input.session_id);
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
  const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
  let text = formatEnsembleRules(rules(level, persona), ensembleInfo);

  try {
    const ctx = formatProjectContext(cwd, process.env, { includeCrew: ensembleInfo.isEnsembleLeader });
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  try {
    const vibes = formatVibesIncidentContext(cwd);
    if (vibes) text += '\n\n' + vibes;
  } catch { /* best-effort */ }

  emitContext('SubagentStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
