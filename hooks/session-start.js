'use strict';
const _act = require('./activation');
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
const { formatStandaloneToolingContext } = require('./tooling');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

function triggerSoloAutoUpdate(input = {}, env = process.env, opts = {}) {
  try {
    return maybeSpawnBackgroundUpdateCheck({
      env,
      harness: (input && input.harness) || null,
      ...opts,
    });
  } catch {
    return { spawned: false, reason: 'error' };
  }
}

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

  try {
    const toolingCtx = formatStandaloneToolingContext(cwd, safeEnv);
    if (toolingCtx) text += '\n\n' + toolingCtx;
  } catch { /* best-effort */ }

  return text;
}

module.exports = { buildFullPropellerheadContext, buildFullContext: buildFullPropellerheadContext, triggerSoloAutoUpdate };

if (require.main === module) {
  (async () => {
    const input = await readInput();
    const sessionId = input.session_id || input.sessionId || '';
    const cwd = input.cwd || process.cwd();
    triggerSoloAutoUpdate(input, process.env);
    const act = _act.resolveActivation('propellerhead', sessionId, process.env, {
      personaStateDir: typeof stateDir === 'function' ? stateDir() : null,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!act.active) return;
    const level = act.level;
    try { writeLevel(sessionId, level); } catch { /* best-effort */ }
    const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
    if (act.mode === 'crew') {
      if (ensembleInfo.isEnsembleLeader || (ensembleInfo.installedPeers && ensembleInfo.installedPeers.length <= 1)) {
        let roster = _act.formatCrewRosterBanner(ensembleInfo, level);
        try {
          const ctx = formatProjectContext(cwd, process.env, { includeCrew: true });
          const peersLine = ctx && ctx.split('\n').find((l) => l.includes('Crew Peers [active]'));
          if (peersLine) roster += '\n' + peersLine;
        } catch { /* best-effort */ }
        if (roster) emitContext('SessionStart', roster);
      }
      return;
    }
    if (shouldDeferSessionStart(ensembleInfo, process.env) && act.mode !== 'orchestrated' && act.mode !== 'persona' && act.mode !== 'env') {
      if (ensembleInfo.isEnsembleLeader) {
        const roster = formatEnsembleRosterIndex(ensembleInfo);
        if (roster) emitContext('SessionStart', roster);
      }
      return;
    }
    const text = buildFullPropellerheadContext(input, process.env, ensembleInfo, level);
    _act.markHydrated('propellerhead', sessionId, typeof stateDir === 'function' ? stateDir() : null);
    markPersonaHydrated('propellerhead', sessionId, stateDir());
    if (text) emitContext('SessionStart', text);
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
