'use strict';
const _act = require('./activation');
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
  stateDir,
  defaultLevel,
} = require('./lib');
const {
  detectCrewEnsemble,
  formatEnsembleRules,
  formatEnsembleRosterIndex,
  decideSubagentInjection,
} = require('./ensemble');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');
const { DIGEST_TOKEN_BUDGET, formatCompactMemoryDigest } = require('./memory');
const { formatStandaloneToolingContext } = require('./tooling');

(async () => {
  if (process.env.PROPELLERHEAD_SUBAGENTS === '0') return;
  const input = await readInput();
  const _sid = input.session_id || input.sessionId || '';
  const _cwd0 = input.cwd || process.cwd();
  const _ens0 = detectCrewEnsemble('propellerhead', _cwd0, process.env);
  if (_act.isSubagentUtilityOrSibling('propellerhead', input, _ens0)) return;
  const _selfSub = _act.isSubagentTargetingSelf('propellerhead', input);
  const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
  const _actRes = _act.resolveActivation('propellerhead', _sid, process.env, {
    personaStateDir: _sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });
  if (!_selfSub && !_actRes.active) return;
  const level = _actRes.active ? _actRes.level : (typeof defaultLevel === 'function' && defaultLevel(process.env) !== 'off' ? defaultLevel(process.env) : 'full');
  if (!_selfSub && _actRes.mode === 'crew') {
    if (_ens0.isEnsembleLeader || (_ens0.installedPeers && _ens0.installedPeers.length <= 1)) {
      const roster = _act.formatCrewRosterBanner(_ens0, level);
      if (roster) emitContext('SubagentStart', roster);
    }
    return;
  }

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

  try {
    const toolingCtx = formatStandaloneToolingContext(cwd, process.env);
    if (toolingCtx) text += '\n\n' + toolingCtx;
  } catch { /* best-effort */ }

  emitContext('SubagentStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
