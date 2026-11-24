'use strict';
// SessionStart: load the PropellerHead ruleset for this session's level and active persona (danny|dani),
// adapt rules for Singleton vs. Dynamic Multi-Peer Crew Ensemble coexistence, inject compact persisted
// .propellerhead.json active invariants, forward DAG slices, topology seam flows from .neckbeard.json,
// Crew peer summary (emitted once by the deterministic Ensemble Leader), VIBES (.ai-audit/) TRACE incidents,
// and Deviation-Driven $CREW_CONFIG_DIR 3-Tier Memory digest (when non-empty).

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
const { DIGEST_TOKEN_BUDGET, formatCompactMemoryDigest } = require('./memory');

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

  try {
    const mem = formatCompactMemoryDigest(cwd, { maxTokens: DIGEST_TOKEN_BUDGET }, process.env);
    if (mem) text += '\n\n' + mem;
  } catch { /* best-effort */ }

  emitContext('SessionStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
