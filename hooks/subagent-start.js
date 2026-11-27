'use strict';
// SubagentStart: inject PropellerHead ruleset only when the spawned subagent matches PropellerHead
// (or in Singleton / CREW_EAGER_LOAD=1 mode). Skips utility subagents (Explore/Plan/research)
// and sibling Crew persona subagents to avoid multi-thousand-token context bloat.
// PROPELLERHEAD_SUBAGENTS=0 turns this off completely.

const {
  readInput,
  readLevel,
  defaultPersona,
  emitContext,
  rules,
} = require('./lib');
const {
  detectCrewEnsemble,
  formatEnsembleRules,
  formatEnsembleRosterIndex,
  decideSubagentInjection,
} = require('./ensemble');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');
const { DIGEST_TOKEN_BUDGET, formatCompactMemoryDigest } = require('./memory');

(async () => {
  if (process.env.PROPELLERHEAD_SUBAGENTS === '0') return;
  const input = await readInput();
  const level = readLevel(input.session_id);
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
  const mode = decideSubagentInjection('propellerhead', input, ensembleInfo, process.env);
  if (mode === 'skip') return;
  if (mode === 'roster') {
    const roster = formatEnsembleRosterIndex(ensembleInfo);
    if (roster) emitContext('SubagentStart', roster);
    return;
  }

  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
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

  emitContext('SubagentStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
