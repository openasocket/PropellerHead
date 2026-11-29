// PropellerHead native extension for Pi and Oh My Pi (omp).
// Renders live TUI status indicator, registers /propellerhead (/danny, /decomp) commands,
// and injects active PropellerHead gates, .propellerhead.json DAG slices & invariants,
// VIBES TRACE telemetry, and compact $CREW_CONFIG_DIR 3-Tier Memory digest.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  LEVELS,
  DEFAULT_LEVEL,
  normalizeLevel,
  normalizePersona,
  personaLabel,
  defaultLevel,
  defaultPersona,
  readGuardStats,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('../hooks/lib.js');
const {
  readProjectConfig,
  writeProjectConfig,
  formatProjectContext,
  formatVibesIncidentContext,
  formatGainReport,
} = require('../hooks/decomp.js');
const {
  DIGEST_TOKEN_BUDGET,
  formatCompactMemoryDigest,
  runMemoryInspectorCommand,
} = require('../hooks/memory.js');
const { formatStandaloneToolingContext } = require('../hooks/tooling.js');

export function parsePropellerheadCommand(rawInput, currentLevel = DEFAULT_LEVEL) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return currentLevel && currentLevel !== 'off'
      ? { type: 'status' }
      : { type: 'set-level', level: DEFAULT_LEVEL };
  }
  const parts = trimmed.split(/\s+/);
  const verb = parts[0].toLowerCase();
  if (verb === 'status') return { type: 'status' };
  if (verb === 'crew') return { type: 'crew' };
  if (verb === 'gain' || verb === 'stats') return { type: 'gain' };
  if (verb === 'memory') return { type: 'memory', value: trimmed.slice(6).trim() || 'inspect' };
  if (verb === 'persona') {
    const per = normalizePersona(parts[1]);
    return per ? { type: 'persona', value: per } : { type: 'invalid' };
  }
  if (verb === 'slice') return { type: 'slice', value: trimmed.slice(5).trim() };
  if (verb === 'invariant') return { type: 'invariant', value: trimmed.slice(9).trim() };
  if (verb === 'share') {
    const toggle = (parts[1] || '').toLowerCase();
    return toggle === 'on' || toggle === 'off' ? { type: 'share', value: toggle } : { type: 'invalid' };
  }
  const normalized = normalizeLevel(verb);
  if (normalized) return { type: 'set-level', level: normalized };
  const directPersona = normalizePersona(verb);
  if (directPersona) return { type: 'persona', value: directPersona };
  return { type: 'invalid' };
}

export default function registerPropellerheadPi(host) {
  let activeLevel = defaultLevel();
  let agentBusy = false;

  function renderStatusStrip(ctx) {
    const ui = ctx?.ui;
    if (!ui?.setStatus) return;
    if (activeLevel === 'off') {
      ui.setStatus('propellerhead', undefined);
      return;
    }
    let paint = (_tone, text) => text;
    try {
      if (ui.theme && typeof ui.theme.fg === 'function') paint = (t, s) => ui.theme.fg(t, s);
    } catch {
      return;
    }
    const workspaceCfg = readProjectConfig(process.cwd());
    const persona = (workspaceCfg && workspaceCfg.persona) || defaultPersona();
    const dot = agentBusy ? paint('accent', '●') : paint('dim', '○');
    const badge = `${dot} 🧢 ${paint('muted', `propellerhead(${persona}):`)} ${paint('text', activeLevel.toUpperCase())}`;
    const guard = readGuardStats();
    const details = [];
    if (workspaceCfg && workspaceCfg.dagSlices && workspaceCfg.dagSlices.length > 0) {
      details.push(`${workspaceCfg.dagSlices.length} slices`);
    }
    if (workspaceCfg && workspaceCfg.invariants && workspaceCfg.invariants.length > 0) {
      details.push(`${workspaceCfg.invariants.length} inv`);
    }
    if (guard && guard.total > 0) details.push(`🛡️ ${guard.total} blocked`);
    const suffix = details.length ? paint('muted', ` · ${details.join(' · ')}`) : '';
    ui.setStatus('propellerhead', badge + suffix);
  }

  const commandSpec = {
    description: 'Configure PropellerHead level (lite|full|paranoid|off), persona (danny|dani), slice, invariant, memory, or git sharing',
    getArgumentCompletions: (prefix) => {
      const p = String(prefix || '').trimStart();
      return [...LEVELS, 'ultra', 'off', 'status', 'persona danny', 'persona dani', 'slice ', 'invariant ', 'share on', 'share off', 'crew', 'gain', 'memory inspect']
        .filter((opt) => opt.startsWith(p))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const cmd = parsePropellerheadCommand(args, activeLevel);
      if (cmd.type === 'status') {
        const cfg = readProjectConfig(process.cwd());
        const persona = (cfg && cfg.persona) || defaultPersona();
        ctx?.ui?.notify?.(`PropellerHead [${activeLevel}] • ${personaLabel(persona)} • slice: ${(cfg && cfg.activeSlice) || 'unset'}`, 'info');
        return;
      }
      if (cmd.type === 'set-level') {
        activeLevel = cmd.level;
        host.appendEntry?.('propellerhead-level', { level: activeLevel });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`PropellerHead level switched to ${activeLevel}.`, 'info');
        return;
      }
      if (cmd.type === 'persona') {
        const saved = writeProjectConfig(process.cwd(), { persona: cmd.value });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`PropellerHead persona switched to ${personaLabel(saved.persona)}.`, 'info');
        return;
      }
      if (cmd.type === 'slice') {
        const saved = writeProjectConfig(process.cwd(), { activeSlice: cmd.value });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Saved active slice: ${saved.activeSlice || 'unset'}`, 'info');
        return;
      }
      if (cmd.type === 'invariant') {
        const cfg = readProjectConfig(process.cwd());
        const existingInvs = (cfg && Array.isArray(cfg.invariants)) ? cfg.invariants : [];
        const nextId = `INV-${String(existingInvs.length + 1).padStart(2, '0')}`;
        const saved = writeProjectConfig(process.cwd(), {
          activeInvariant: cmd.value,
          invariants: [...existingInvs, { id: nextId, module: '(root)', rule: cmd.value }],
        });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Locked invariant [${nextId}]: ${saved.activeInvariant}`, 'info');
        return;
      }
      if (cmd.type === 'share') {
        const shared = cmd.value === 'on';
        writeProjectConfig(process.cwd(), { shared });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Git sharing of .propellerhead.json ${shared ? 'enabled' : 'disabled (moved local)'}.`, 'info');
        return;
      }
      if (cmd.type === 'crew') {
        ctx?.ui?.notify?.(formatProjectContext(process.cwd()), 'info');
        return;
      }
      if (cmd.type === 'gain') {
        ctx?.ui?.notify?.(formatGainReport(process.cwd()), 'info');
        return;
      }
      if (cmd.type === 'memory') {
        ctx?.ui?.notify?.(runMemoryInspectorCommand(cmd.value, process.cwd(), process.env), 'info');
        return;
      }
      ctx?.ui?.notify?.('Usage: /propellerhead [lite|full|paranoid|off|persona danny|dani|slice <val>|invariant <rule>|share on|off|crew|gain|memory inspect]', 'warning');
    },
  };

  for (const alias of ['propellerhead', 'danny', 'decomp']) {
    host.registerCommand(alias, commandSpec);
  }

  for (const skillCmd of ['propellerhead-decomp', 'propellerhead-premortem', 'propellerhead-postmortem', 'propellerhead-gain', 'propellerhead-memory']) {
    host.registerCommand(skillCmd, {
      description: `Run /skill:${skillCmd}`,
      handler: (args, ctx) => {
        const trimmed = String(args || '').trim();
        const prompt = trimmed ? `/skill:${skillCmd} ${trimmed}` : `/skill:${skillCmd}`;
        if (ctx?.isIdle?.() === false) {
          host.sendUserMessage(prompt, { expandPromptTemplates: true, deliverAs: 'followUp' });
        } else {
          host.sendUserMessage(prompt, { expandPromptTemplates: true });
        }
      },
    });
  }

  host.on('session_start', async (_evt, ctx) => {
    activeLevel = defaultLevel();
    renderStatusStrip(ctx);
  });

  host.on('agent_start', async (_evt, ctx) => {
    agentBusy = true;
    renderStatusStrip(ctx);
  });

  host.on('agent_end', async (_evt, ctx) => {
    agentBusy = false;
    renderStatusStrip(ctx);
  });

  host.on('before_agent_start', async (evt) => {
    if (!activeLevel || activeLevel === 'off') {
      if (evt?.systemPromptOptions?.sections) delete evt.systemPromptOptions.sections.propellerhead;
      return;
    }
    const cwd = process.cwd();
    const cfg = readProjectConfig(cwd);
    const persona = (cfg && cfg.persona) || defaultPersona();
    const ensembleInfo = detectCrewEnsemble('propellerhead', cwd, process.env);
    const parts = [formatEnsembleRules(rules(activeLevel, persona), ensembleInfo)];
    try {
      const projCtx = formatProjectContext(cwd, process.env, { includeCrew: ensembleInfo.isEnsembleLeader });
      if (projCtx) parts.push(projCtx);
    } catch {}
    try {
      const vibesCtx = formatVibesIncidentContext(cwd);
      if (vibesCtx) parts.push(vibesCtx);
    } catch {}
    try {
      const memCtx = formatCompactMemoryDigest(cwd, { maxTokens: DIGEST_TOKEN_BUDGET }, process.env);
      if (memCtx) parts.push(memCtx);
    } catch {}
    try {
      const toolingCtx = formatStandaloneToolingContext(cwd, process.env);
      if (toolingCtx) parts.push(toolingCtx);
    } catch {}
    const bundle = parts.join('\n\n');
    if (evt?.systemPromptOptions?.sections && typeof evt.systemPromptOptions.sections === 'object') {
      evt.systemPromptOptions.sections.propellerhead = bundle;
      return;
    }
    if (Array.isArray(evt?.systemPrompt)) {
      return { systemPrompt: [...evt.systemPrompt, bundle] };
    }
    const prefix = evt?.systemPrompt ? `${evt.systemPrompt}\n\n` : '';
    return { systemPrompt: `${prefix}${bundle}` };
  });
}
