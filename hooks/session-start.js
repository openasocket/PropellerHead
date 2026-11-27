'use strict';
// SessionStart: load the PropellerHead ruleset for this session's level and active persona (danny|dani).
// In Multi-Peer Ensemble mode (default lazy loading; CREW_EAGER_LOAD=1 for upfront):
//   - Only the elected Ensemble Leader emits a compact Crew Roster Index (~250 tokens).
//   - Non-leader peers defer (0 bytes) and hydrate on demand via UserPromptSubmit when relevant.
// In Singleton mode (or CREW_SOLO_PERSONA=propellerhead), loads immediately.

const {
  readInput,
  readLevel,
  writeLevel,
  defaultPersona,
  stateDir,
  emitContext,
  rules,
} = require('./lib');
const {
  detectCrewEnsemble,
  formatEnsembleRules,
  shouldDeferSessionStart,
  formatEnsembleRosterIndex,
  markPersonaHydrated,
} = require('./ensemble');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');
const { DIGEST_TOKEN_BUDGET, formatCompactMemoryDigest } = require('./memory');

function buildFullPropellerheadContext(input = {}, env = process.env, ensembleInfoOverride = null, levelOverride = null) {
  const safeInput = input || {};
  const safeEnv = env || process.env;
  const level = levelOverride || readLevel(safeInput.session_id, safeEnv);
  if (level === 'off') return '';

  const cwd = safeInput.cwd || process.cwd();
  const cfg = readProjectConfig(cwd, safeEnv);
  const persona = (cfg && cfg.persona) || defaultPersona(safeEnv);
  const ensembleInfo = ensembleInfoOverride || detectCrewEnsemble('propellerhead', cwd, safeEnv);
  let text = formatEnsembleRules(rules(level, persona), ensembleInfo);

  try {
    const ctx = formatProjectContext(cwd, safeEnv, { includeCrew: ensembleInfo.isEnsembleLeader });
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  try {
    const vibes = formatVibesIncidentContext(cwd);
    if (vibes) text += '\n\n' + vibes;
  } catch { /* best-effort */ }

  try {
    const mem = formatCompactMemoryDigest(cwd, { maxTokens: DIGEST_TOKEN_BUDGET }, safeEnv);
    if (mem) text += '\n\n' + mem;
  } catch { /* best-effort */ }

  return text;
}

module.exports = { buildFullPropellerheadContext };

if (require.main === module) {
  (async () => {
    const input = await readInput();
    const level = readLevel(input.session_id);
    try { writeLevel(input.session_id, level); } catch { /* state is best-effort */ }
    if (level === 'off') return;

    const cwd = input.cwd || process.cwd();
    const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
    if (shouldDeferSessionStart(ensembleInfo, process.env)) {
      if (ensembleInfo.isEnsembleLeader) {
        let roster = formatEnsembleRosterIndex(ensembleInfo);
        try {
          const ctx = formatProjectContext(cwd, process.env, { includeCrew: true });
          const peersLine = ctx && ctx.split('\n').find((l) => l.includes('Crew Peers [active]'));
          if (peersLine) roster += '\n' + peersLine;
        } catch { /* best-effort */ }
        if (roster) emitContext('SessionStart', roster);
      }
      return;
    }

    const text = buildFullPropellerheadContext(input, process.env, ensembleInfo, level);
    markPersonaHydrated('propellerhead', input.session_id, stateDir());
    if (text) emitContext('SessionStart', text);
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
