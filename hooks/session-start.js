'use strict';
// SessionStart: load the PropellerHead ruleset for this session's level and active persona (danny|dani),
// inject persisted .propellerhead.json active invariants, forward DAG slices, topology seam flows from .neckbeard.json,
// Crew peer summary (.rainmaker.json, .neckbeard.json, .hipster.json, .edgelord.json), and VIBES (.ai-audit/) TRACE incidents.

const { readInput, readLevel, writeLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext, formatVibesIncidentContext } = require('./decomp');

(async () => {
  const input = await readInput();
  const level = readLevel(input.session_id);
  try { writeLevel(input.session_id, level); } catch { /* state is best-effort */ }
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
  let text = rules(level, persona);

  try {
    const ctx = formatProjectContext(cwd);
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  try {
    const vibes = formatVibesIncidentContext(cwd);
    if (vibes) text += '\n\n' + vibes;
  } catch { /* best-effort */ }

  emitContext('SessionStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));
