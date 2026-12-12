'use strict';
const _act = require('./activation');
// UserPromptSubmit for PropellerHead:
//   - "/propellerhead <level>", "/danny <level>", "/decomp <level>", "$propellerhead <level>", "@propellerhead <level>", and "stop propellerhead" change this session's level.
//   - "/propellerhead persona [danny|dani]" views or switches the active persona (Decomp Danny <-> Decomp Dani).
//   - "/propellerhead slice [value]" views or saves the active forward DAG slice summary in .propellerhead.json.
//   - "/propellerhead invariant [value]" views or locks a structural invariant in .propellerhead.json.
//   - "/propellerhead share [on|off]" toggles git sharing of .propellerhead.json (default: shared in repo root).
//   - "/propellerhead crew" shows Crew Universe status and topology seam flows.
//   - "/propellerhead gain" shows local decomposition & forensics telemetry.
//   - "/propellerhead memory [inspect|pin|unpin|edit|forget|reset ...]" & "/propellerhead-memory ..." operate the unified $CREW_CONFIG_DIR 3-Tier Memory Inspector.

const {
  readInput,
  readLevel,
  writeLevel,
  normalizeLevel,
  normalizePersona,
  personaLabel,
  stateDir,
  emitContext,
  rules,
  defaultLevel,
} = require('./lib');
const {
  detectCrewEnsemble,
  shouldDeferSessionStart,
  matchesPersonaIntent,
  isPersonaHydrated,
  markPersonaHydrated,
  clearPersonaHydrated,
} = require('./ensemble');
const { buildFullPropellerheadContext } = require('./session-start');
const {
  readProjectConfig,
  writeProjectConfig,
  formatProjectContext,
  formatCrewContext,
  formatGainReport,
} = require('./decomp');
const { runMemoryInspectorCommand } = require('./memory');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

function parseCommand(prompt) {
  const raw = String(prompt || '').trim();
  const p = raw.toLowerCase();
  if (/^(stop propellerhead|propellerhead off|stop danny|stop decomp)\b/.test(p)) return 'off';
  // Let dedicated skill slash commands (/propellerhead-decomp, /propellerhead-premortem, /propellerhead-postmortem, /propellerhead-ir) pass through to skill handlers,
  // while intercepting /propellerhead-gain and /propellerhead-memory for quick local execution.
  if (/^[/@$](?:propellerhead|danny|dani|decomp)-(?:decomp|premortem|postmortem|ir)(?:\s|$)/i.test(raw)) return null;
  if (/^[/@$](?:propellerhead|danny|dani|decomp)-gain(?:\s|$)/i.test(raw)) return { action: 'gain' };
  const memSlash = raw.match(/^[/@$](?:propellerhead|danny|dani|decomp)-memory(?:\s+([\s\S]+))?$/i);
  if (memSlash) return { action: 'memory', value: (memSlash[1] || 'inspect').trim() };

  const m = raw.match(/^[/@$](?:propellerhead(?::propellerhead)?|danny|dani|decomp)(?:\s+([\s\S]+))?$/i);
  if (!m) return null;
  if (!m[1]) return 'on';
  const rest = m[1].trim();
  const tokens = rest.split(/\s+/);
  const sub = tokens[0].toLowerCase();

  if (tokens.length === 1) {
    if (sub === 'on' || sub === 'enable') return 'on';
    if (sub === 'disable') return 'off';
    if (sub === 'status') return { action: 'status' };
    const lvl = normalizeLevel(sub);
    if (lvl) return lvl;
    const per = normalizePersona(sub);
    if (per) return { action: 'persona', value: per };
    if (sub === 'persona') return { action: 'persona', value: '' };
    if (sub === 'slice') return { action: 'slice', value: '' };
    if (sub === 'invariant') return { action: 'invariant', value: '' };
    if (sub === 'share') return { action: 'share', value: '' };
    if (sub === 'crew') return { action: 'crew' };
    if (sub === 'gain' || sub === 'stats') return { action: 'gain' };
    if (sub === 'memory') return { action: 'memory', value: 'inspect' };
    return 'unknown';
  }

  if (sub === 'persona') {
    const per = normalizePersona(tokens[1]);
    return per ? { action: 'persona', value: per } : 'unknown';
  }
  if (sub === 'slice') {
    return { action: 'slice', value: rest.slice(5).trim() };
  }
  if (sub === 'invariant') {
    return { action: 'invariant', value: rest.slice(9).trim() };
  }
  if (sub === 'share') {
    const mode = tokens[1].toLowerCase();
    return mode === 'on' || mode === 'off' ? { action: 'share', value: mode } : 'unknown';
  }
  if (sub === 'crew') return { action: 'crew' };
  if (sub === 'gain' || sub === 'stats') return { action: 'gain' };
  if (sub === 'memory') return { action: 'memory', value: rest.slice(6).trim() || 'inspect' };
  const _lvlHead = normalizeLevel(sub);
  if (_lvlHead && _lvlHead !== 'off' && tokens.length >= 2) {
    return { action: 'oneshot', level: _lvlHead, prompt: rest.slice(tokens[0].length).trim() };
  }
  if (tokens.length >= 2) {
    return { action: 'oneshot', prompt: rest };
  }
  return 'unknown';
}

function handleSubcommand(cmd, cwd, env = process.env) {
  if (cmd.action === 'persona') {
    const cfg = readProjectConfig(cwd, env);
    if (!cmd.value) {
      const currentPersona = (cfg && cfg.persona) || 'danny';
      return `PROPELLERHEAD persona is currently ${personaLabel(currentPersona)}. Toggle with /propellerhead persona danny|dani (or /danny persona dani). Confirm in one short line.`;
    }
    const saved = writeProjectConfig(cwd, { persona: cmd.value }, env);
    return `PROPELLERHEAD persona switched to ${personaLabel(saved.persona)} (${saved.shared ? '.propellerhead.json, shared' : 'local'}). Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`;
  }

  if (cmd.action === 'slice') {
    const cfg = readProjectConfig(cwd, env);
    if (!cmd.value) {
      const currentSlice = (cfg && cfg.activeSlice) || 'unset';
      return `PROPELLERHEAD active slice: ${currentSlice}. Set with /propellerhead slice <ID: summary>. Confirm in one short line.`;
    }
    const saved = writeProjectConfig(cwd, { activeSlice: cmd.value }, env);
    return `PROPELLERHEAD active slice saved (${saved.shared ? '.propellerhead.json, shared' : 'local'}): "${saved.activeSlice}". Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`;
  }

  if (cmd.action === 'invariant') {
    const cfg = readProjectConfig(cwd, env);
    if (!cmd.value) {
      const currentInv = (cfg && cfg.activeInvariant) || 'unset';
      return `PROPELLERHEAD active invariant: ${currentInv}. Lock a permanent invariant with /propellerhead invariant <rule>. Confirm in one short line.`;
    }
    const existingInvs = (cfg && Array.isArray(cfg.invariants)) ? cfg.invariants : [];
    const nextId = `INV-${String(existingInvs.length + 1).padStart(2, '0')}`;
    const saved = writeProjectConfig(cwd, {
      activeInvariant: cmd.value,
      invariants: [
        ...existingInvs,
        { id: nextId, module: '(root)', rule: cmd.value },
      ],
    }, env);
    return `PROPELLERHEAD invariant [${nextId}] locked (${saved.shared ? '.propellerhead.json, shared' : 'local'}): "${saved.activeInvariant}". Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`;
  }

  if (cmd.action === 'share') {
    if (!cmd.value) {
      const cfg = readProjectConfig(cwd, env);
      const shared = !cfg || cfg.shared !== false;
      return `PROPELLERHEAD sharing is currently ${shared ? 'ON (stored in .propellerhead.json for git commit)' : 'OFF (stored locally in ~/.config/propellerhead/projects/ and excluded via .git/info/exclude)'}. Toggle with /propellerhead share on|off. Confirm in one short line.`;
    }
    const shared = cmd.value === 'on';
    writeProjectConfig(cwd, { shared }, env);
    return shared
      ? `PROPELLERHEAD sharing enabled: sanitized DAG slices, causal chains, and invariants written to .propellerhead.json (ready to commit to git). Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`
      : 'PROPELLERHEAD sharing disabled: .propellerhead.json moved to local storage (~/.config/propellerhead/projects/) and added to .git/info/exclude. Confirm in one short line.';
  }

  if (cmd.action === 'crew') {
    const crewSummary = formatCrewContext(cwd, env) || 'No sibling Crew Universe stores (.headhoncho.json, .rainmaker.json, .neckbeard.json, .hipster.json, .edgelord.json, etc.) initialized in this workspace yet.';
    return `PROPELLERHEAD (Decomp Danny / Decomp Dani) Crew Universe Status:\n${crewSummary}\n\n${formatProjectContext(cwd, env)}`;
  }

  if (cmd.action === 'gain') {
    return `${formatGainReport(cwd, env)}\n\nPresent this PropellerHead decomposition & forensics summary clearly to the user.`;
  }

  if (cmd.action === 'memory') {
    const result = runMemoryInspectorCommand(cmd.value || 'inspect', cwd, env);
    return `${result}\n\nPresent this PropellerHead 3-Tier Memory Inspector result clearly to the user.`;
  }

  return '';
}


function _buildActivationFullContext(input, env, ensembleInfo, level) {
  try {
    const ss = require('./session-start');
    if (typeof ss.buildFullContext === 'function') {
      const out = ss.buildFullContext(input, env, ensembleInfo, level);
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionStartContext === 'function') {
      const out = ss.buildSessionStartContext(input, { ...(env || process.env), PROPELLERHEAD_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionContext === 'function') {
      const out = ss.buildSessionContext(input, { ...(env || process.env), PROPELLERHEAD_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
  } catch { /* fallback to rules */ }
  try {
    return typeof formatEnsembleRules === 'function'
      ? formatEnsembleRules(rules(level), ensembleInfo)
      : rules(level);
  } catch {
    return '';
  }
}

function _handleActivatedPrompt(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeEnv = env || process.env;
  const promptText = String(safeInput.prompt || '');
  const sessionId = safeInput.session_id || safeInput.sessionId || '';
  const cwd = safeInput.cwd || process.cwd();
  const sDir = typeof stateDir === 'function' ? stateDir(safeEnv) : null;
  const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, safeEnv);
  const isLeader = Boolean(ensembleInfo.isEnsembleLeader || !ensembleInfo.installedPeers || ensembleInfo.installedPeers.length <= 1);
  const defLvl = (typeof defaultLevel === 'function' && defaultLevel(safeEnv) !== 'off') ? defaultLevel(safeEnv) : 'full';

  // 1. Global /crew on | /crew off | /crew status toggle
  const crewCmd = _act.parseCrewCommand(promptText);
  if (crewCmd) {
    if (crewCmd.crewAction === 'on') {
      _act.writeCrewSessionState(sessionId, { enabled: true, level: crewCmd.level || defLvl }, safeEnv);
      _act.writePersonaSessionState('propellerhead', sessionId, { enabled: null, oneShot: false, oneShotLevel: null }, safeEnv, sDir);
      _act.clearHydrated('propellerhead', sessionId, sDir);
      return isLeader ? _act.formatCrewRosterBanner(ensembleInfo, crewCmd.level || defLvl) : '';
    }
    if (crewCmd.crewAction === 'off') {
      _act.writeCrewSessionState(sessionId, { enabled: false }, safeEnv);
      _act.writePersonaSessionState('propellerhead', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
      _act.clearHydrated('propellerhead', sessionId, sDir);
      return isLeader
        ? 'CREW MODE OFF for this session. All personas returned to standby (use /<persona> <prompt> for one-shot tasks, /<persona> on to enable one persona, or /crew on to re-enable Crew). Confirm in one short line.'
        : '';
    }
    if (crewCmd.crewAction === 'status') {
      return isLeader ? _act.formatCrewStatusBanner(ensembleInfo, sessionId, safeEnv) : '';
    }
  }

  const cmd = parseCommand(promptText);
  const actBefore = _act.resolveActivation('propellerhead', sessionId, safeEnv, {
    personaStateDir: sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });

  // 2. Ordinary prompt (no /<persona> command)
  if (!cmd) {
    if (_act.isPersonaBranchSlash('propellerhead', ["decomp","danny","dani"], promptText)) {
      _act.writePersonaSessionState('propellerhead', sessionId, { oneShot: true, oneShotLevel: actBefore.active ? actBefore.level : defLvl }, safeEnv, sDir);
      return '';
    }
    _act.clearPersonaOneShot('propellerhead', sessionId, safeEnv, sDir);
    const act = _act.resolveActivation('propellerhead', sessionId, safeEnv, {
      personaStateDir: sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!act.active) return '';
    if ((act.mode === 'crew' || act.mode === 'persona') && !_act.isHydrated('propellerhead', sessionId, sDir) && _act.matchesPersonaRelevance('propellerhead', promptText)) {
      _act.markHydrated('propellerhead', sessionId, sDir);
      return _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, act.level);
    }
    return '';
  }

  // 3. One-shot ("onesie-twosie") task invocation: /<id> <prompt>
  if (typeof cmd === 'object' && cmd.action === 'oneshot') {
    const oneLevel = cmd.level || (actBefore.active ? actBefore.level : defLvl);
    _act.writePersonaSessionState('propellerhead', sessionId, { oneShot: true, oneShotLevel: oneLevel }, safeEnv, sDir);
    const fullCtx = _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, oneLevel);
    return _act.formatOneShotHeader('PropellerHead', 'propellerhead', oneLevel) + (fullCtx ? '\n\n' + fullCtx : '');
  }

  // 4. Status query: /<id> status
  if (typeof cmd === 'object' && cmd.action === 'status') {
    return _act.formatPersonaStatusLine('PropellerHead', 'propellerhead', actBefore);
  }

  // 5. Known subcommands (map, load, memory, triage, verify, persona, share, etc.)
  if (typeof cmd === 'object' && cmd.action) {
    return null; // delegate to native main() subcommand handler
  }

  // 6. Explicit enable / disable / level switch
  if (cmd === 'off') {
    _act.writePersonaSessionState('propellerhead', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
    _act.clearHydrated('propellerhead', sessionId, sDir);
    try { writeLevel(sessionId, 'off', safeEnv); } catch { /* best-effort */ }
    return 'PROPELLERHEAD MODE OFF for this session (returned to standby). Confirm in one short line.';
  }
  if (cmd === 'on' || cmd === 'lite' || cmd === 'full' || cmd === 'paranoid') {
    const curLvl = actBefore.active ? actBefore.level : defLvl;
    const next = cmd === 'on' ? curLvl : cmd;
    _act.writePersonaSessionState('propellerhead', sessionId, { enabled: true, level: next, oneShot: false }, safeEnv, sDir);
    _act.markHydrated('propellerhead', sessionId, sDir);
    try { writeLevel(sessionId, next, safeEnv); } catch { /* best-effort */ }
    return null; // delegate to native main() to emit persona-flavored level confirmation + rules
  }

  return null;
}

async function main() {
  const input = await readInput();
  try {
    maybeSpawnBackgroundUpdateCheck({
      env: process.env,
      harness: (input && input.harness) || null,
    });
  } catch { /* best-effort */ }
  const _activatedOut = _handleActivatedPrompt(input, process.env);
  if (_activatedOut !== null) {
    if (_activatedOut) emitContext('UserPromptSubmit', _activatedOut);
    return;
  }
  const cmd = parseCommand(input.prompt);
  const id = input.session_id;
  const cwd = input.cwd || process.cwd();
  const current = readLevel(id);
  const sDir = stateDir();

  if (!cmd) {
    if (current === 'off') return;
    const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
    if (
      shouldDeferSessionStart(ensembleInfo, process.env) &&
      !isPersonaHydrated('propellerhead', id, sDir) &&
      matchesPersonaIntent('propellerhead', input.prompt)
    ) {
      markPersonaHydrated('propellerhead', id, sDir);
      const hydrated = buildFullPropellerheadContext(input, process.env, ensembleInfo, current);
      if (hydrated) emitContext('UserPromptSubmit', hydrated);
    }
    return;
  }

  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || 'danny';

  if (typeof cmd === 'object' && cmd.action) {
    markPersonaHydrated('propellerhead', id, sDir);
    emitContext('UserPromptSubmit', handleSubcommand(cmd, cwd));
    return;
  }

  if (cmd === 'unknown') {
    emitContext('UserPromptSubmit', `PROPELLERHEAD: unknown command or level. Use lite, full, paranoid, off, persona danny|dani, slice <val>, invariant <rule>, share on|off, crew, gain, or memory <verb>. Level stays ${current}.`);
    return;
  }
  const next = cmd === 'on' ? (current === 'off' ? 'full' : current) : cmd;
  writeLevel(id, next);
  if (next === 'off') {
    clearPersonaHydrated('propellerhead', id, sDir);
  } else {
    markPersonaHydrated('propellerhead', id, sDir);
  }
  emitContext('UserPromptSubmit', next === 'off'
    ? 'PROPELLERHEAD MODE OFF for this session. Confirm in one short line.'
    : `PROPELLERHEAD level is now ${next}. Confirm in one short line.\n\n${rules(next, persona)}`);
}

module.exports = { parseCommand, handleSubcommand };

if (require.main === module) main().finally(() => setTimeout(() => process.exit(0), 0));
