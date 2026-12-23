'use strict';

// Compact CLI bridge for the standalone `crew-graph` binary (openasocket/crew-graph).
// Validates --root, .crew/graph.json (and legacy fallback stores), and --out against symlinks/traversal,
// enforces Option A solo-persona -> crew-flashmob ownership deferral (`--owner propellerhead --respect-owner`),
// invokes `crew-graph` shell-free via runSafeCli, enforces <= 8192-byte UTF-8 JSON,
// and returns structured static-node / install guidance when the binary is absent.

const path = require('path');

const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  parseJsonPlainObject,
} = require('../lib/fs-safe');
const {
  MAX_OUTPUT_BYTES,
  writeOverflowArtifact,
  compactPayload,
  compactToonPayload,
  parseOutputFormatFlag,
  resolveOutputFormat,
  runSafeCli,
} = require('./compact');
const {
  DEFAULT_GRAPH_REL,
  MAX_TOP,
} = require('./arch-audit');
const {
  PERSONA_GRAPH_OWNER,
  FLASHMOB_OWNER,
  CREW_GRAPH_REPO,
  CREW_GRAPH_STORE_POSIX,
  GRAPH_STORE_CANDIDATES,
  FLASHMOB_REFRESH_COMMAND,
  FLASHMOB_BUILD_COMMAND,
  resolveEffectiveGraphOwnership,
  resolveCrewGraphBin,
} = require('../lib/graph-owner');

const SCHEMA_VERSION = 'propellerhead.graph-query.v1';
const DEFAULT_BLAST_DEPTH = 3;
const MAX_BLAST_DEPTH = 64;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 60000;

const VALID_SUBCOMMANDS = Object.freeze([
  'build',
  'deps',
  'rdeps',
  'blast-radius',
  'cycles',
  'symbol',
  'stats',
]);
const VALID_SUBCOMMAND_SET = new Set(VALID_SUBCOMMANDS);
const TARGET_REQUIRED_SUBCOMMANDS = new Set(['deps', 'rdeps', 'blast-radius', 'symbol']);
const FILE_TARGET_SUBCOMMANDS = new Set(['deps', 'rdeps', 'blast-radius']);

function validateRootDir(rawRoot) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || /[\r\n\0]/.test(rawRoot)) {
    throw new Error(`Invalid root directory: ${String(rawRoot)}`);
  }
  const resolvedRoot = path.resolve(rawRoot);
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Invalid root directory: ${resolvedRoot}`);
  }

  for (const cand of GRAPH_STORE_CANDIDATES) {
    const candidatePath = path.join(resolvedRoot, ...cand.rel.split('/'));
    assertNoAncestorSymlinks(candidatePath, 'graph.json', resolvedRoot);
    assertNotSymlinkIfExists(candidatePath, 'graph.json');
  }

  return resolvedRoot;
}

function validateOutPath(rawOut, resolvedRoot) {
  if (typeof rawOut !== 'string' || !rawOut.trim() || /[\r\n\0]/.test(rawOut)) {
    throw new Error(`Invalid --out path: ${String(rawOut)}`);
  }
  const trimmed = rawOut.trim();
  const resolvedOut = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);
  const rel = path.relative(resolvedRoot, resolvedOut);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing --out path escaping root: ${rawOut}`);
  }
  const relPosix = rel.replace(/\\/g, '/');
  if (GRAPH_STORE_CANDIDATES.some((cand) => cand.rel === relPosix)) {
    throw new Error(`Refusing --out overwriting internal graph store: ${relPosix}`);
  }
  assertNoAncestorSymlinks(resolvedOut, 'out path', resolvedRoot);
  const existing = assertNotSymlinkIfExists(resolvedOut, 'out path');
  if (existing && existing.isDirectory()) {
    throw new Error(`Refusing directory as --out path: ${resolvedOut}`);
  }
  return {
    resolvedOut,
    relPosix,
  };
}

function validateTargetArg(command, rawTarget, resolvedRoot) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim() || /[\r\n\0]/.test(rawTarget)) {
    throw new Error(`Invalid target argument for '${command}'`);
  }
  const trimmed = rawTarget.trim();
  if (!FILE_TARGET_SUBCOMMANDS.has(command)) {
    return trimmed;
  }
  const resolvedTarget = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing target path escaping root: ${rawTarget}`);
  }
  assertNoAncestorSymlinks(resolvedTarget, 'target file', resolvedRoot);
  assertNotSymlinkIfExists(resolvedTarget, 'target file');
  return rel.replace(/\\/g, '/');
}

function buildFallbackGuidancePayload(opts) {
  return {
    ok: false,
    available: false,
    deferred: false,
    fallback: true,
    schema: SCHEMA_VERSION,
    command: opts.command,
    ...(opts.target ? { target: opts.target } : {}),
    enclave: Boolean(opts.enclave),
    ...(opts.ownedByFlashmob ? { owner: FLASHMOB_OWNER, ownedByFlashmob: true } : {}),
    error: 'crew-graph binary is not installed or not on PATH',
    guidance: {
      installCommand: 'npm run install:tools',
      repo: CREW_GRAPH_REPO,
      fallbackCommand: 'node engine/arch-audit.js --json',
      fallbackSource: 'static-node',
      ...(opts.ownedByFlashmob ? { refreshCommand: FLASHMOB_REFRESH_COMMAND } : {}),
      detail: opts.ownedByFlashmob
        ? `Run \`node engine/arch-audit.js --json\` for pure-Node static-node dependency analysis, or run \`${FLASHMOB_REFRESH_COMMAND}\` via CrewFlashMob.`
        : `Run \`node engine/arch-audit.js --json\` for pure-Node static-node dependency analysis, or install crew-graph (${CREW_GRAPH_REPO}) with \`npm run install:tools\`.`,
    },
  };
}

function buildDeferredOwnershipPayload(opts) {
  return {
    ok: true,
    available: true,
    deferred: true,
    fallback: false,
    schema: SCHEMA_VERSION,
    command: 'build',
    owner: FLASHMOB_OWNER,
    ownedByFlashmob: true,
    reason: 'owned-by-crew-flashmob',
    graphPath: CREW_GRAPH_STORE_POSIX,
    enclave: Boolean(opts.enclave),
    guidance: {
      refreshCommand: FLASHMOB_REFRESH_COMMAND,
      buildCommand: FLASHMOB_BUILD_COMMAND,
      detail: `Graph is owned by ${FLASHMOB_OWNER} (${CREW_GRAPH_STORE_POSIX}); run \`${FLASHMOB_REFRESH_COMMAND}\` to update.`,
    },
  };
}

function finalizeGraphQueryOutput(candidate, rawReport, outputFormat, compactOpts, meta) {
  if (outputFormat === 'toon') {
    const toonRes = compactToonPayload(candidate, compactOpts);
    return {
      rawReport,
      format: 'toon',
      compact: candidate,
      toon: toonRes.toon,
      output: toonRes.toon,
      bytes: toonRes.bytes,
      truncated: toonRes.truncated,
      fullReportPath: compactOpts.fullReportPath || toonRes.fullReportPath,
      ...meta,
    };
  }
  const compacted = compactPayload(candidate, compactOpts);
  return {
    rawReport,
    format: 'json',
    compact: compacted.data,
    json: compacted.json,
    output: compacted.json,
    bytes: compacted.bytes,
    truncated: compacted.truncated,
    fullReportPath: compactOpts.fullReportPath || compacted.fullReportPath,
    ...meta,
  };
}

function queryGraph(options = {}) {
  const outputFormat = resolveOutputFormat({
    format: options.format,
    toon: Boolean(options.toon),
    explicitJson: Boolean(options.explicitJson),
  });
  const command = typeof options.command === 'string' ? options.command.trim() : '';
  if (!VALID_SUBCOMMAND_SET.has(command)) {
    throw new Error(
      `Unknown or missing subcommand '${command}' (expected: ${VALID_SUBCOMMANDS.join(', ')})`
    );
  }

  const rawRoot = options.rootDir !== undefined && options.rootDir !== null ? options.rootDir : process.cwd();
  const resolvedRoot = validateRootDir(rawRoot);

  let validatedTarget = null;
  if (TARGET_REQUIRED_SUBCOMMANDS.has(command)) {
    if (options.target === undefined || options.target === null || !String(options.target).trim()) {
      throw new Error(`Missing required target argument for '${command}'`);
    }
    validatedTarget = validateTargetArg(command, String(options.target), resolvedRoot);
  } else if (options.target !== undefined && options.target !== null && String(options.target).trim()) {
    throw new Error(`Unexpected extra argument '${options.target}' for '${command}'`);
  }

  let depth = undefined;
  if (options.depth !== undefined && options.depth !== null) {
    if (command !== 'blast-radius') {
      throw new Error("--depth is only supported with the 'blast-radius' subcommand");
    }
    const parsedDepth = Number(options.depth);
    if (!Number.isInteger(parsedDepth) || parsedDepth < 0 || parsedDepth > MAX_BLAST_DEPTH) {
      throw new Error(`Invalid --depth value (expected integer 0..${MAX_BLAST_DEPTH}): ${options.depth}`);
    }
    depth = parsedDepth;
  } else if (command === 'blast-radius') {
    depth = DEFAULT_BLAST_DEPTH;
  }

  let top = undefined;
  if (options.top !== undefined && options.top !== null) {
    const parsedTop = Number(options.top);
    if (!Number.isInteger(parsedTop) || parsedTop < 1 || parsedTop > MAX_TOP) {
      throw new Error(`Invalid --top value (expected integer 1..${MAX_TOP}): ${options.top}`);
    }
    top = parsedTop;
  }

  const validatedOut = options.outPath ? validateOutPath(options.outPath, resolvedRoot) : null;
  const maxCompactBytes = options.maxBytes !== undefined ? options.maxBytes : MAX_OUTPUT_BYTES;
  const env = options.env || process.env;
  const ownership = resolveEffectiveGraphOwnership(resolvedRoot, {
    env,
    crewConfigDir: options.crewConfigDir,
  });
  const crewBin = resolveCrewGraphBin(env);

  if (ownership.ownedByFlashmob && command === 'build') {
    const deferredReport = buildDeferredOwnershipPayload({
      enclave: Boolean(options.enclave),
    });
    let overflowResult = null;
    if (validatedOut) {
      overflowResult = writeOverflowArtifact(validatedOut.resolvedOut, deferredReport, resolvedRoot, {
        prefix: 'graph-query',
      });
    }
    const fullPath = overflowResult ? overflowResult.relativePath : null;
    return finalizeGraphQueryOutput(
      overflowResult ? { ...deferredReport, fullReportPath: fullPath } : deferredReport,
      deferredReport,
      outputFormat,
      {
        maxBytes: maxCompactBytes,
        rootDir: resolvedRoot,
        fullReportPath: fullPath,
        trailingNewline: true,
      },
      {
        available: true,
        deferred: true,
        fallback: false,
        binary: crewBin,
      }
    );
  }

  if (!crewBin) {
    const fallbackReport = buildFallbackGuidancePayload({
      command,
      target: validatedTarget,
      enclave: Boolean(options.enclave),
      ownedByFlashmob: ownership.ownedByFlashmob,
    });
    let overflowResult = null;
    if (validatedOut) {
      overflowResult = writeOverflowArtifact(validatedOut.resolvedOut, fallbackReport, resolvedRoot, {
        prefix: 'graph-query',
      });
    }
    const fullPath = overflowResult ? overflowResult.relativePath : null;
    return finalizeGraphQueryOutput(
      overflowResult ? { ...fallbackReport, fullReportPath: fullPath } : fallbackReport,
      fallbackReport,
      outputFormat,
      {
        maxBytes: maxCompactBytes,
        rootDir: resolvedRoot,
        fullReportPath: fullPath,
        trailingNewline: true,
      },
      {
        available: false,
        deferred: false,
        fallback: true,
        binary: null,
      }
    );
  }

  const cliArgs = [command];
  if (validatedTarget !== null) {
    cliArgs.push(validatedTarget);
  }
  cliArgs.push('--root', resolvedRoot, '--owner', PERSONA_GRAPH_OWNER, '--respect-owner');
  if (command === 'blast-radius' && depth !== undefined) {
    cliArgs.push('--depth', String(depth));
  }
  if (top !== undefined) {
    cliArgs.push('--top', String(top));
  }
  if (validatedOut) {
    cliArgs.push('--out', validatedOut.relPosix);
  }
  if (options.force === true) {
    cliArgs.push('--force');
  }
  cliArgs.push('--json');

  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Math.min(MAX_TIMEOUT_MS, Math.max(100, Math.floor(Number(options.timeoutMs))))
      : DEFAULT_TIMEOUT_MS;

  const res = runSafeCli(crewBin, cliArgs, {
    cwd: resolvedRoot,
    env,
    enclave: Boolean(options.enclave),
    timeoutMs,
  });

  if (!res.ok) {
    const detail = (res.stderr || res.error || '').trim();
    const reason = res.timedOut ? 'timed out' : `exit ${res.status ?? 'error'}`;
    throw new Error(detail ? `crew-graph ${command} failed (${reason}): ${detail}` : `crew-graph ${command} failed (${reason})`);
  }

  const parsed = parseJsonPlainObject(res.stdout, 'crew-graph output');
  const rawReport = {
    schema: SCHEMA_VERSION,
    ...parsed,
    enclave: Boolean(options.enclave),
  };

  let fullReportPath = typeof parsed.fullReportPath === 'string' ? parsed.fullReportPath : null;
  if (validatedOut) {
    assertNoAncestorSymlinks(validatedOut.resolvedOut, 'out path', resolvedRoot);
    const outStat = assertNotSymlinkIfExists(validatedOut.resolvedOut, 'out path');
    if (!outStat) {
      const written = writeOverflowArtifact(validatedOut.resolvedOut, rawReport, resolvedRoot, {
        prefix: 'graph-query',
      });
      fullReportPath = written.relativePath;
    } else if (!fullReportPath) {
      fullReportPath = validatedOut.relPosix;
    }
  }

  const compactCandidate = fullReportPath ? { ...rawReport, fullReportPath } : rawReport;
  return finalizeGraphQueryOutput(
    compactCandidate,
    rawReport,
    outputFormat,
    {
      maxBytes: maxCompactBytes,
      top,
      rootDir: resolvedRoot,
      fullReportPath,
      trailingNewline: true,
    },
    {
      available: true,
      deferred: Boolean(parsed.deferred),
      fallback: false,
      binary: crewBin,
    }
  );
}

function parseIntFlag(raw, flagName, min, max) {
  if (raw === undefined || raw === null || !/^\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${flagName} value: ${raw}`);
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${flagName} value (expected integer ${min}..${max}): ${raw}`);
  }
  return n;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    command: null,
    target: null,
    rootDir: process.cwd(),
    top: undefined,
    depth: undefined,
    outPath: null,
    enclave: false,
    format: 'json',
    explicitJson: false,
    toon: false,
    json: true,
    force: false,
    help: false,
  };
  let rawFormat = undefined;

  const takeValue = (args, i, inlineVal, flag) => {
    if (inlineVal !== null) {
      if (!inlineVal.length) throw new Error(`Missing value for ${flag}`);
      return { val: inlineVal, nextIndex: i };
    }
    if (i + 1 >= args.length || String(args[i + 1]).startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: args[i + 1], nextIndex: i + 1 };
  };

  const positionals = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (passthrough) {
      positionals.push(raw);
      continue;
    }
    if (raw === '--') {
      passthrough = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '--help' || flag === '-h') {
      opts.help = true;
      continue;
    }
    if (flag === '--enclave') {
      if (inlineVal !== null) throw new Error(`Unexpected value for ${flag}`);
      opts.enclave = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) throw new Error(`Unexpected value for ${flag}`);
      opts.explicitJson = true;
      continue;
    }
    if (flag === '--toon') {
      if (inlineVal !== null) throw new Error(`Unexpected value for ${flag}`);
      opts.toon = true;
      continue;
    }
    if (flag === '--format') {
      const res = takeValue(argv, i, inlineVal, flag);
      rawFormat = parseOutputFormatFlag(res.val);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--force') {
      if (inlineVal !== null) throw new Error(`Unexpected value for ${flag}`);
      opts.force = true;
      continue;
    }
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--out') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.outPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--top') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.top = parseIntFlag(res.val, '--top', 1, MAX_TOP);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--depth') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.depth = parseIntFlag(res.val, '--depth', 0, MAX_BLAST_DEPTH);
      i = res.nextIndex;
      continue;
    }
    if (raw.startsWith('-')) {
      throw new Error(`Unknown CLI flag: ${raw}`);
    }
    positionals.push(raw);
  }

  opts.format = resolveOutputFormat({
    format: rawFormat,
    toon: opts.toon,
    explicitJson: opts.explicitJson,
  });
  opts.json = opts.format === 'json';

  if (opts.help) {
    return opts;
  }

  if (positionals.length === 0) {
    throw new Error(
      `Missing subcommand (expected: ${VALID_SUBCOMMANDS.join(', ')}; pass --help for usage)`
    );
  }

  const cmd = positionals[0];
  if (cmd === 'help') {
    opts.help = true;
    return opts;
  }
  if (!VALID_SUBCOMMAND_SET.has(cmd)) {
    throw new Error(`Unknown subcommand '${cmd}' (expected: ${VALID_SUBCOMMANDS.join(', ')})`);
  }

  opts.command = cmd;
  if (TARGET_REQUIRED_SUBCOMMANDS.has(cmd)) {
    if (positionals.length < 2) {
      throw new Error(`Missing required target argument for '${cmd}'`);
    }
    if (positionals.length > 2) {
      throw new Error(`Unexpected extra argument '${positionals[2]}' for '${cmd}'`);
    }
    opts.target = positionals[1];
  } else if (positionals.length > 1) {
    throw new Error(`Unexpected extra argument '${positionals[1]}' for '${cmd}'`);
  }

  if (opts.depth !== undefined && cmd !== 'blast-radius') {
    throw new Error("--depth is only supported with the 'blast-radius' subcommand");
  }

  return opts;
}

function getHelpPayload() {
  return {
    ok: true,
    schema: SCHEMA_VERSION,
    usage:
      'node engine/graph-query.js <build|deps <target>|rdeps <target>|blast-radius <target> [--depth <n>]|cycles|symbol <name>|stats> [--root <dir>] [--top <n>] [--out <path>] [--enclave] [--format <json|toon>|--toon|--json]',
    subcommands: VALID_SUBCOMMANDS,
    defaults: {
      graph: DEFAULT_GRAPH_REL,
      depth: DEFAULT_BLAST_DEPTH,
      maxDepth: MAX_BLAST_DEPTH,
      maxTop: MAX_TOP,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    },
  };
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      if (opts.format === 'toon') {
        const help = compactToonPayload(getHelpPayload(), { trailingNewline: true });
        io.stdout.write(`${help.toon}\n`);
      } else {
        const help = compactPayload(getHelpPayload(), { trailingNewline: true });
        io.stdout.write(`${help.json}\n`);
      }
      return 0;
    }
    const result = queryGraph(opts);
    io.stdout.write(`${result.format === 'toon' ? result.toon : result.json}\n`);
    return 0;
  } catch (err) {
    const errPayload = compactPayload(
      {
        ok: false,
        schema: SCHEMA_VERSION,
        error: err && err.message ? err.message : String(err),
      },
      { trailingNewline: true }
    );
    io.stderr.write(`${errPayload.json}\n`);
    return 1;
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_GRAPH_REL,
  DEFAULT_BLAST_DEPTH,
  MAX_BLAST_DEPTH,
  VALID_SUBCOMMANDS,
  validateRootDir,
  validateOutPath,
  validateTargetArg,
  buildFallbackGuidancePayload,
  buildDeferredOwnershipPayload,
  queryGraph,
  parseCliArgs,
  getHelpPayload,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
