'use strict';
// SessionStart: load the PropellerHead ruleset for this session's level and active persona (danny|dani),
// adapt rules for Singleton vs. Multi-Peer Crew Ensemble coexistence, and inject persisted .propellerhead.json
// active invariants, forward DAG slices, topology seam flows from .neckbeard.json,
// Crew peer summary (emitted once by the deterministic Ensemble Leader), and VIBES (.ai-audit/) TRACE incidents.

const {
  readInput,
  readLevel,
  writeLevel,
  defaultPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./lib');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');

(async () => {
  const input = await readInput();
  const level = readLevel(input.session_id);
  try { writeLevel(input.session_id, level); } catch { /* state is best-effort */ }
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

  emitContext('SessionStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
