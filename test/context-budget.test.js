'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { registerCrewPresence, loadAndValidatePersonaManifest } = require('../scripts/install-all');
const { REQUIRED_CHROME_FLAGS, assertSafeChromeLaunch } = require('../engine/compact');

const ROOT = path.resolve(__dirname, '..');
const MAX_SKILL_DESC_BYTES = 140;
const MAX_CONTEXT_FILE_BYTES = 24576; // 24 KiB
const MAX_ENGINE_JSON_BYTES = 8192; // 8 KiB
const CREW_FLASHMOB_HARD_MAX_TURNS = 500;
const CREW_FLASHMOB_READONLY_MIN_TURNS = 350;

const DATASET_EXTENSIONS = new Set([
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.parquet',
  '.sqlite',
  '.db',
]);

const ENV_VARS_TO_CLEAR = [
  'CREW_ACTIVE_PERSONA',
  'CREW_SOLO_PERSONA',
  'CREW_ENABLED',
  'CREW_EAGER_LOAD',
  'PROPELLERHEAD_LEVEL',
  'PROPELLERHEAD_AUTO_ACTIVATE',
  'PROPELLERHEAD_GUARD',
  'PROPELLERHEAD_SUBAGENTS',
  'CREW_SESSION_STATE_DIR',
  'CREW_HARNESS',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX',
  'CODEX_CI',
  'GROK_SESSION_ID',
  'GROK_WORKSPACE_ROOT',
  'GROK_HOOK_EVENT',
  'ANTIGRAVITY_CLI',
  'ANTIGRAVITY_AGENT',
  'AGY_SESSION_ID',
  'CURSOR_PLUGIN_ROOT',
  'CURSOR_TRACE_ID',
  'COPILOT_CLI',
  'GITHUB_COPILOT_CLI',
  'GEMINI_CLI',
  'GEMINI_EXTENSION_ROOT',
  'PI_CODING_AGENT_DIR',
  'OMP_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'KILO_SESSION_ID',
  'CREW_APP',
  'CREW_RUN_ID',
];

function walkFiles(dirPath, out = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function stripMatchingQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function makeStandaloneEnv(tmpHome) {
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
    PROPELLERHEAD_STATE_DIR: path.join(tmpHome, 'state'),
  };
  for (const key of ENV_VARS_TO_CLEAR) {
    delete env[key];
  }
  return env;
}

test('skills frontmatter enforces <= 140B single-line description, disable-model-invocation, allow_implicit_invocation: false, and INV-02 parity', () => {
  const skillsDir = path.join(ROOT, 'skills');
  const skillNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name);

  assert.ok(skillNames.length >= 6, `Expected >= 6 skills, got ${skillNames.length}`);
  for (const required of [
    'propellerhead',
    'propellerhead-decomp',
    'propellerhead-premortem',
    'propellerhead-postmortem',
    'propellerhead-gain',
    'propellerhead-memory',
  ]) {
    assert.ok(skillNames.includes(required), `Missing required skill directory: ${required}`);
  }

  for (const skillName of skillNames) {
    const skillPath = path.join(skillsDir, skillName, 'SKILL.md');
    assert.strictEqual(fs.existsSync(skillPath), true, `Missing ${skillPath}`);
    const raw = fs.readFileSync(skillPath, 'utf8');
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `skills/${skillName}/SKILL.md missing YAML frontmatter`);

    const fmLines = fmMatch[1].split(/\r?\n/);
    const descIdx = fmLines.findIndex((line) => /^description:[ \t]*/.test(line));
    assert.ok(descIdx >= 0, `skills/${skillName}/SKILL.md missing description in frontmatter`);

    const rawDescValue = fmLines[descIdx].replace(/^description:[ \t]*/, '').trim();
    assert.ok(rawDescValue.length > 0, `skills/${skillName}/SKILL.md description must not be empty`);
    assert.ok(
      !/^[>|][+-]?$/.test(rawDescValue),
      `skills/${skillName}/SKILL.md description must be single-line, not block scalar "${rawDescValue}"`
    );

    const nextLine = descIdx + 1 < fmLines.length ? fmLines[descIdx + 1] : '';
    assert.strictEqual(
      /^[ \t]+\S/.test(nextLine),
      false,
      `skills/${skillName}/SKILL.md description must not wrap onto indented continuation lines`
    );

    const desc = stripMatchingQuotes(rawDescValue);
    const descBytes = Buffer.byteLength(desc, 'utf8');
    assert.ok(
      descBytes > 0 && descBytes <= MAX_SKILL_DESC_BYTES,
      `skills/${skillName}/SKILL.md description is ${descBytes} UTF-8 bytes (max ${MAX_SKILL_DESC_BYTES})`
    );

    assert.match(
      fmMatch[1],
      /^disable-model-invocation:\s*true\s*$/m,
      `skills/${skillName}/SKILL.md must set disable-model-invocation: true`
    );

    const openAiYamlPath = path.join(skillsDir, skillName, 'agents', 'openai.yaml');
    assert.strictEqual(fs.existsSync(openAiYamlPath), true, `Missing ${openAiYamlPath}`);
    const openAiYaml = fs.readFileSync(openAiYamlPath, 'utf8');
    assert.match(
      openAiYaml,
      /^\s*allow_implicit_invocation:\s*false\s*$/m,
      `skills/${skillName}/agents/openai.yaml must set allow_implicit_invocation: false`
    );
  }

  // INV-02: AGENTS.md and skills/propellerhead/SKILL.md body byte-for-byte parity <= 110 lines
  const agentsRaw = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  const rootSkillRaw = fs.readFileSync(path.join(skillsDir, 'propellerhead', 'SKILL.md'), 'utf8');
  const rootSkillBody = rootSkillRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, '');

  assert.ok(agentsRaw.trimEnd().split(/\r?\n/).length <= 110, 'AGENTS.md must be <= 110 lines');
  assert.ok(
    rootSkillBody.trimEnd().split(/\r?\n/).length <= 110,
    'skills/propellerhead/SKILL.md body must be <= 110 lines'
  );
  assert.strictEqual(
    rootSkillBody.trim(),
    agentsRaw.trim(),
    'AGENTS.md and skills/propellerhead/SKILL.md body must remain byte-for-byte identical'
  );
});

test('all files under skills/, agents/, rules/, and AGENTS.md are <= 24 KiB with zero inline dataset blobs or large CSV/JSON tables', () => {
  const targets = [
    path.join(ROOT, 'AGENTS.md'),
    ...walkFiles(path.join(ROOT, 'skills')),
    ...walkFiles(path.join(ROOT, 'agents')),
    ...walkFiles(path.join(ROOT, 'rules')),
  ];

  assert.ok(targets.length >= 16, `Expected >= 16 context files, got ${targets.length}`);

  for (const filePath of targets) {
    const rel = path.relative(ROOT, filePath);
    const stat = fs.lstatSync(filePath);
    assert.strictEqual(stat.isFile(), true, `${rel} must be a regular file`);

    const content = fs.readFileSync(filePath, 'utf8');
    const byteLen = Buffer.byteLength(content, 'utf8');
    assert.ok(
      byteLen <= MAX_CONTEXT_FILE_BYTES,
      `${rel} is ${byteLen} bytes, exceeding ${MAX_CONTEXT_FILE_BYTES} byte (24 KiB) ceiling`
    );

    if (rel !== 'AGENTS.md') {
      const ext = path.extname(filePath).toLowerCase();
      assert.strictEqual(
        DATASET_EXTENSIONS.has(ext),
        false,
        `${rel} has forbidden dataset/blob extension "${ext}"`
      );
    }

    const fenceRe = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;
    let fenceMatch;
    while ((fenceMatch = fenceRe.exec(content)) !== null) {
      const lang = (fenceMatch[1] || '').trim().toLowerCase();
      const body = fenceMatch[2] || '';
      const bodyBytes = Buffer.byteLength(body, 'utf8');
      if (lang === 'json' || lang === 'jsonl' || lang === 'csv' || lang === 'tsv') {
        assert.ok(
          bodyBytes <= 2048,
          `${rel} contains oversized ${lang} fenced block (${bodyBytes} bytes > 2048)`
        );
      }
      assert.ok(
        bodyBytes <= 4096,
        `${rel} contains oversized fenced code block (${bodyBytes} bytes > 4096)`
      );
    }

    const lines = content.split(/\r?\n/);
    let csvRun = 0;
    let mdTableRun = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      const isCsvLike =
        trimmed.length > 0 &&
        !trimmed.startsWith('#') &&
        !trimmed.startsWith('>') &&
        !trimmed.includes('http://') &&
        !trimmed.includes('https://') &&
        (trimmed.match(/,/g) || []).length >= 3;
      csvRun = isCsvLike ? csvRun + 1 : 0;
      assert.ok(csvRun < 10, `${rel} contains inline CSV-like block (>= 10 consecutive rows)`);

      const isMdTableRow = /^\s*\|.*\|\s*$/.test(line);
      mdTableRun = isMdTableRow ? mdTableRun + 1 : 0;
      assert.ok(mdTableRun <= 30, `${rel} contains oversized Markdown table (> 30 rows)`);
    }

    const dataUriRe = /data:[^;\s]+;base64,[A-Za-z0-9+/=]+/g;
    let dataMatch;
    while ((dataMatch = dataUriRe.exec(content)) !== null) {
      assert.ok(
        Buffer.byteLength(dataMatch[0], 'utf8') <= 1024,
        `${rel} contains inline base64 data payload > 1024 bytes`
      );
    }
  }
});

test('standby hooks emit strictly 0 bytes on ordinary standalone prompts', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-standby-'));
  try {
    const env = makeStandaloneEnv(tmpHome);
    const invocations = [
      ['session-start.js', { session_id: 'ctx-standby-1', cwd: tmpHome, source: 'startup' }],
      ['prompt.js', { session_id: 'ctx-standby-1', cwd: tmpHome, prompt: 'add pagination to the user list endpoint' }],
      ['prompt.js', { session_id: 'ctx-standby-1', cwd: tmpHome, prompt: 'run a 5-whys post-mortem on the failing test outage' }],
      ['subagent-start.js', { session_id: 'ctx-standby-1', cwd: tmpHome, agent_type: 'Explore' }],
      ['subagent-start.js', { session_id: 'ctx-standby-1', cwd: tmpHome, agent_type: 'research' }],
      ['subagent-start.js', { session_id: 'ctx-standby-1', cwd: tmpHome }],
    ];

    for (const [hookScript, payload] of invocations) {
      const res = spawnSync(process.execPath, [path.join(ROOT, 'hooks', hookScript)], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env,
        timeout: 8000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${hookScript} failed: ${res.stderr}`);
      assert.strictEqual(
        Buffer.byteLength(res.stdout || '', 'utf8'),
        0,
        `${hookScript} must emit 0 stdout bytes on standby (got: ${JSON.stringify(res.stdout)})`
      );
      assert.strictEqual(
        Buffer.byteLength(res.stderr || '', 'utf8'),
        0,
        `${hookScript} must emit 0 stderr bytes on standby (got: ${JSON.stringify(res.stderr)})`
      );
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('crew-persona.json tooling paths are relative, repo-contained, and stripped from drop-in registry descriptors', () => {
  const personaPath = path.join(ROOT, 'crew-persona.json');
  const persona = JSON.parse(fs.readFileSync(personaPath, 'utf8'));
  assert.ok(
    persona.tooling && typeof persona.tooling === 'object' && !Array.isArray(persona.tooling),
    'crew-persona.json must define a "tooling" plain object'
  );

  const EXPECTED_ENGINES = [
    'engine/arch-audit.js',
    'engine/slice-verify.js',
    'engine/diagram-lint.js',
    'engine/postmortem-corpus.js',
    'engine/variant-scan.js',
    'engine/graph-query.js',
    'engine/observability-mcp.js',
  ];
  assert.deepStrictEqual(persona.tooling.engine, EXPECTED_ENGINES);
  assert.strictEqual(persona.tooling.graphTool, 'crew-graph');

  const realRoot = fs.realpathSync(ROOT);
  const toolingPathEntries = [
    ...persona.tooling.engine.map((val, idx) => ({ field: `engine[${idx}]`, val, expectDir: false })),
    { field: 'toolInstaller', val: persona.tooling.toolInstaller, expectDir: false },
  ];
  for (const { field, val, expectDir } of toolingPathEntries) {
    assert.strictEqual(typeof val, 'string', `tooling.${field} must be a string`);
    assert.ok(val.trim().length > 0, `tooling.${field} must be non-empty`);
    assert.strictEqual(/[\0\r\n]/.test(val), false, `tooling.${field} must not contain control chars`);
    assert.strictEqual(path.isAbsolute(val), false, `tooling.${field} must not be absolute`);
    assert.strictEqual(val.startsWith('/') || val.startsWith('\\'), false, `tooling.${field} must be relative`);
    assert.strictEqual(/^[A-Za-z]:/.test(val), false, `tooling.${field} must not have drive prefix`);
    assert.strictEqual(val.includes('://'), false, `tooling.${field} must not be a URL`);
    assert.strictEqual(val.split(/[\\/]/).includes('..'), false, `tooling.${field} must not contain ".."`);

    const resolved = path.resolve(ROOT, val);
    const rel = path.relative(ROOT, resolved);
    assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `tooling.${field} escaped repo root`);
    assert.strictEqual(fs.existsSync(resolved), true, `tooling.${field} does not exist: ${val}`);
    const st = fs.lstatSync(resolved);
    assert.strictEqual(st.isSymbolicLink(), false, `tooling.${field} must not be a symlink: ${val}`);
    if (expectDir) {
      assert.strictEqual(st.isDirectory(), true, `tooling.${field} must be a directory: ${val}`);
    } else {
      assert.strictEqual(st.isFile(), true, `tooling.${field} must be a regular file: ${val}`);
    }
    const realTarget = fs.realpathSync(resolved);
    assert.ok(
      realTarget.startsWith(realRoot + path.sep),
      `tooling.${field} realpath must remain inside repo root`
    );
  }

  for (const listField of ['datasets', 'foundryBuiltins']) {
    const arr = persona.tooling[listField];
    assert.ok(Array.isArray(arr), `tooling.${listField} must be an array`);
    for (const item of arr) {
      assert.strictEqual(typeof item, 'string');
      assert.ok(item.trim().length > 0 && !/[\0\r\n]/.test(item));
    }
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-reg-'));
  const badRoots = [];
  try {
    const crewDir = path.join(tmpHome, 'crew-cfg');
    const reg = registerCrewPresence({
      env: { HOME: tmpHome, USERPROFILE: tmpHome, CREW_CONFIG_DIR: crewDir },
      dryRun: false,
      rootDir: ROOT,
    });
    assert.strictEqual(reg.ok, true);
    assert.strictEqual(fs.existsSync(reg.targetPath), true);

    const dropIn = JSON.parse(fs.readFileSync(reg.targetPath, 'utf8'));
    assert.strictEqual(dropIn.id, 'propellerhead');
    assert.strictEqual(dropIn.version, persona.version);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(dropIn, 'tooling'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(dropIn, 'installerTargets'), false);

    // Fail-closed validation rejects empty arrays, duplicates, traversal, untrimmed whitespace, dot-segments, URI schemes, absolute paths, URLs, unknown keys, proto keys, bad dataset IDs, missing targets, and symlinks
    for (const badEngine of [
      [],
      ['engine/arch-audit.js', '../escape.js'],
      ['engine/arch-audit.js', 'engine/arch-audit.js'],
      '../escape.js',
      ' ../escape.js',
      '/abs/engine.js',
      ' /abs/engine.js',
      'https://example.com/engine.js',
      'file:engine/arch-audit.js',
      '.',
      './engine/arch-audit.js',
    ]) {
      const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-bad-manifest-'));
      badRoots.push(badRoot);
      if (Array.isArray(badEngine) && badEngine.includes('engine/arch-audit.js')) {
        fs.mkdirSync(path.join(badRoot, 'engine'), { recursive: true });
        fs.writeFileSync(path.join(badRoot, 'engine', 'arch-audit.js'), '// engine\n', 'utf8');
      }
      const badManifest = {
        ...persona,
        tooling: { ...persona.tooling, engine: badEngine },
      };
      fs.writeFileSync(path.join(badRoot, 'crew-persona.json'), JSON.stringify(badManifest, null, 2), 'utf8');
      assert.throws(
        () => loadAndValidatePersonaManifest(badRoot),
        /(?:relative repo-contained path|forbidden secret, URL|array must not be empty|duplicate entry)/
      );
    }

    const seedToolingFiles = (targetRoot) => {
      fs.mkdirSync(path.join(targetRoot, 'engine'), { recursive: true });
      fs.mkdirSync(path.join(targetRoot, 'scripts'), { recursive: true });
      for (const engRel of EXPECTED_ENGINES) {
        fs.writeFileSync(path.join(targetRoot, engRel), '// engine\n', 'utf8');
      }
      fs.writeFileSync(path.join(targetRoot, 'scripts', 'install-tools.js'), '// installer\n', 'utf8');
    };

    // Reject unknown tooling keys, __proto__ keys, unsafe dataset IDs, missing files, and symlinked tooling targets
    {
      const badKeyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-bad-key-'));
      badRoots.push(badKeyRoot);
      fs.writeFileSync(
        path.join(badKeyRoot, 'crew-persona.json'),
        JSON.stringify({ ...persona, tooling: { ...persona.tooling, extraKey: 'bad' } }, null, 2),
        'utf8'
      );
      assert.throws(() => loadAndValidatePersonaManifest(badKeyRoot), /unknown or forbidden/);

      const protoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-proto-'));
      badRoots.push(protoRoot);
      const rawWithProto = JSON.stringify(persona, null, 2).replace(
        '"schemaVersion": 1,',
        '"schemaVersion": 1,\n  "__proto__": { "polluted": true },'
      );
      fs.writeFileSync(path.join(protoRoot, 'crew-persona.json'), rawWithProto, 'utf8');
      assert.throws(() => loadAndValidatePersonaManifest(protoRoot), /forbidden|__proto__|prototype/i);

      const badDatasetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-bad-ds-'));
      badRoots.push(badDatasetRoot);
      seedToolingFiles(badDatasetRoot);
      fs.writeFileSync(
        path.join(badDatasetRoot, 'crew-persona.json'),
        JSON.stringify({ ...persona, tooling: { ...persona.tooling, datasets: ['../bad'] } }, null, 2),
        'utf8'
      );
      assert.throws(() => loadAndValidatePersonaManifest(badDatasetRoot), /clean identifier/);

      const missingTargetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-missing-'));
      badRoots.push(missingTargetRoot);
      fs.writeFileSync(
        path.join(missingTargetRoot, 'crew-persona.json'),
        JSON.stringify(persona, null, 2),
        'utf8'
      );
      assert.throws(() => loadAndValidatePersonaManifest(missingTargetRoot), /does not exist/);

      const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-sym-'));
      badRoots.push(symRoot);
      const outsideTarget = path.join(tmpHome, 'outside-engine.js');
      fs.writeFileSync(outsideTarget, '// outside\n', 'utf8');
      fs.mkdirSync(path.join(symRoot, 'engine'), { recursive: true });
      fs.mkdirSync(path.join(symRoot, 'scripts'), { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(symRoot, 'engine', 'arch-audit.js'));
      fs.writeFileSync(path.join(symRoot, 'scripts', 'install-tools.js'), '// installer\n', 'utf8');
      fs.writeFileSync(path.join(symRoot, 'crew-persona.json'), JSON.stringify(persona, null, 2), 'utf8');
      assert.throws(() => loadAndValidatePersonaManifest(symRoot), /symlink|within repo root/i);

      // Reject invalid or traversal graphTool identifiers
      for (const badGraphTool of ['../crew-graph', 'openasocket/crew-graph', '']) {
        const badGraphRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-bad-gt-'));
        badRoots.push(badGraphRoot);
        seedToolingFiles(badGraphRoot);
        fs.writeFileSync(
          path.join(badGraphRoot, 'crew-persona.json'),
          JSON.stringify({ ...persona, tooling: { ...persona.tooling, graphTool: badGraphTool } }, null, 2),
          'utf8'
        );
        assert.throws(() => loadAndValidatePersonaManifest(badGraphRoot), /graphTool/);
      }

      // Allowlist drop-in stripping drops any unknown top-level field
      const extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-extra-'));
      badRoots.push(extraRoot);
      seedToolingFiles(extraRoot);
      fs.writeFileSync(
        path.join(extraRoot, 'crew-persona.json'),
        JSON.stringify({ ...persona, unexpectedTopField: 'strip-me' }, null, 2),
        'utf8'
      );
      const extraCrewDir = path.join(tmpHome, 'crew-extra-cfg');
      const extraReg = registerCrewPresence({
        env: { HOME: tmpHome, USERPROFILE: tmpHome, CREW_CONFIG_DIR: extraCrewDir },
        dryRun: false,
        rootDir: extraRoot,
      });
      const extraDropIn = JSON.parse(fs.readFileSync(extraReg.targetPath, 'utf8'));
      assert.strictEqual(Object.prototype.hasOwnProperty.call(extraDropIn, 'unexpectedTopField'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(extraDropIn, 'tooling'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(extraDropIn, 'installerTargets'), false);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    for (const badRoot of badRoots) {
      fs.rmSync(badRoot, { recursive: true, force: true });
    }
  }
});

test('static security scan across engine/, lib/, scripts/, and hooks/ + Chrome/CDP keychain policy flags', () => {
  const codeDirs = ['engine', 'lib', 'scripts', 'hooks'];
  const cdpOrHeadlessRe =
    /(?:--remote-debugging-port|--remote-debugging-pipe|--headless\b|\bpuppeteer\.launch\s*\(|\bchromium\.launch\s*\()/i;

  for (const dirName of codeDirs) {
    const files = walkFiles(path.join(ROOT, dirName));
    assert.ok(files.length >= 1, `Expected >= 1 file in ${dirName}/`);
    for (const filePath of files) {
      const rel = path.relative(ROOT, filePath);
      const src = fs.readFileSync(filePath, 'utf8');

      const codeNoComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
      assert.strictEqual(/\bMath\.random\s*\(/.test(src), false, `${rel} must not use Math.random()`);
      assert.strictEqual(/\bshell\s*[:=]\s*(?:true|True)\b/.test(src), false, `${rel} must not use shell: true`);
      assert.strictEqual(
        /\bshell\s*:\s*(?!false\b)[A-Za-z0-9_$"'`[{]/i.test(codeNoComments),
        false,
        `${rel} must only pass literal shell: false`
      );
      assert.strictEqual(
        /\b(?:curl|wget)\b[^\n|]*\|\s*(?:env\s+)?(?:ba|z|da|a|k)?sh\b/i.test(src),
        false,
        `${rel} must not pipe curl/wget to a shell`
      );

      if (cdpOrHeadlessRe.test(src)) {
        assert.ok(
          src.includes('--use-mock-keychain') && src.includes('--password-store=basic'),
          `${rel} mentions headless/CDP launch flags and must enforce --use-mock-keychain and --password-store=basic`
        );
      }
    }
  }

  assert.ok(REQUIRED_CHROME_FLAGS.includes('--use-mock-keychain'));
  assert.ok(REQUIRED_CHROME_FLAGS.includes('--password-store=basic'));
  assert.throws(() => assertSafeChromeLaunch('google-chrome', ['--headless']), /--use-mock-keychain/);
  assert.throws(() => assertSafeChromeLaunch('chromium', ['--use-mock-keychain']), /--password-store=basic/);
  assert.throws(
    () => assertSafeChromeLaunch('chromium', ['--use-mock-keychain', '--password-store=gnome']),
    /non-basic --password-store/
  );
  assert.throws(() => assertSafeChromeLaunch('node', ['--remote-debugging-port=9222']), /--use-mock-keychain/);
  assert.doesNotThrow(() =>
    assertSafeChromeLaunch('chromium', [
      '--headless',
      '--use-mock-keychain',
      '--password-store=basic',
      '--remote-debugging-port=9222',
    ])
  );
});

test('all 7 engine/ CLIs emit valid compact JSON <= 8192 UTF-8 bytes by default', () => {
  const tmpCrew = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-ctx-engine-'));
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: tmpCrew };
    const cliInvocations = [
      ['engine/arch-audit.js', '--git-coupling', '--json'],
      ['engine/slice-verify.js', '--json'],
      ['engine/diagram-lint.js', 'README.md', 'SPEC.md', '--no-cli', '--json'],
      ['engine/postmortem-corpus.js', '--query', 'state-race', '--enclave', '--json'],
      ['engine/variant-scan.js', '--symptom-traps', '--json'],
      ['engine/graph-query.js', 'stats', '--json'],
      ['engine/observability-mcp.js', 'list', '--json'],
    ];

    for (const args of cliInvocations) {
      const res = spawnSync(process.execPath, args, {
        cwd: ROOT,
        encoding: 'utf8',
        env,
        timeout: 20000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${args[0]} failed (exit ${res.status}): ${res.stderr}`);
      const byteLen = Buffer.byteLength(res.stdout || '', 'utf8');
      assert.ok(
        byteLen > 0 && byteLen <= MAX_ENGINE_JSON_BYTES,
        `${args[0]} stdout is ${byteLen} UTF-8 bytes (must be > 0 and <= ${MAX_ENGINE_JSON_BYTES})`
      );
      assert.doesNotThrow(
        () => JSON.parse(res.stdout),
        `${args[0]} stdout must be valid JSON`
      );
    }
  } finally {
    fs.rmSync(tmpCrew, { recursive: true, force: true });
  }
});

test('--help contract test for every CLI entrypoint declared in crew-persona.json', () => {
  const persona = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
  const engines = Array.isArray(persona.tooling.engine) ? persona.tooling.engine : [persona.tooling.engine];
  const scriptEntrypoints = [persona.installerScript, persona.tooling.toolInstaller];

  for (const engineRel of engines) {
    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [path.join(ROOT, engineRel), flag], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 10000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${engineRel} ${flag} failed: ${res.stderr}`);
      assert.strictEqual(res.stderr, '', `${engineRel} ${flag} must emit empty stderr`);
      const byteLen = Buffer.byteLength(res.stdout || '', 'utf8');
      assert.ok(byteLen > 0 && byteLen <= MAX_ENGINE_JSON_BYTES, `${engineRel} ${flag} bytes=${byteLen}`);

      const help = JSON.parse(res.stdout);
      assert.strictEqual(help.ok, true, `${engineRel} ${flag} ok must be true`);
      assert.strictEqual(typeof help.schema, 'string', `${engineRel} ${flag} schema must be a string`);
      assert.ok(help.schema.length > 0, `${engineRel} ${flag} schema must be non-empty`);
      if (typeof help.usage === 'string') {
        assert.ok(help.usage.trim().length > 0, `${engineRel} ${flag} usage string must be non-empty`);
      } else {
        assert.ok(
          help.usage && typeof help.usage === 'object' && !Array.isArray(help.usage) && Object.keys(help.usage).length > 0,
          `${engineRel} ${flag} usage must be a non-empty string or map`
        );
        for (const u of Object.values(help.usage)) {
          assert.ok(typeof u === 'string' && u.trim().length > 0);
        }
      }
      assert.ok(
        help.defaults && typeof help.defaults === 'object' && !Array.isArray(help.defaults),
        `${engineRel} ${flag} defaults must be a plain object`
      );
    }
  }

  for (const scriptRel of scriptEntrypoints) {
    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [path.join(ROOT, scriptRel), flag], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 10000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${scriptRel} ${flag} failed: ${res.stderr}`);
      assert.strictEqual(res.stderr, '', `${scriptRel} ${flag} must emit empty stderr`);
      const byteLen = Buffer.byteLength(res.stdout || '', 'utf8');
      assert.ok(byteLen > 0 && byteLen <= MAX_ENGINE_JSON_BYTES, `${scriptRel} ${flag} bytes=${byteLen}`);
      assert.match(res.stdout, /Usage:/, `${scriptRel} ${flag} must include Usage:`);
    }
  }
});

test('agent turn caps meet CrewFlashMob v0.8.8 floors and skills/agents/rules contain zero soft tool-call caps', () => {
  const agentsDir = path.join(ROOT, 'agents');
  const agentFiles = fs
    .readdirSync(agentsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith('.md'))
    .map((ent) => ent.name)
    .sort();

  for (const required of ['propellerhead.md', 'propellerhead-postmortem.md']) {
    assert.ok(agentFiles.includes(required), `Missing required agent definition: agents/${required}`);
  }

  for (const agentFile of agentFiles) {
    const rel = `agents/${agentFile}`;
    const raw = fs.readFileSync(path.join(agentsDir, agentFile), 'utf8');
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `${rel} missing YAML frontmatter`);

    const turnEntries = [];
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const m = line.match(/^(?:maxTurns|max_turns):[ \t]*(.+)$/);
      if (m) {
        turnEntries.push(m[1].trim());
      }
    }

    assert.strictEqual(turnEntries.length, 1, `${rel} must declare exactly one maxTurns/max_turns frontmatter field`);
    assert.match(turnEntries[0], /^\d+$/, `${rel} maxTurns must be a positive integer (got "${turnEntries[0]}")`);
    const maxTurns = Number.parseInt(turnEntries[0], 10);
    assert.ok(maxTurns > 0, `${rel} maxTurns must be > 0`);

    const isReadOnlyVerifier =
      /(?:verifier|reviewer)/i.test(agentFile) && !/(?:postmortem|audit)/i.test(agentFile);
    const minRequired = isReadOnlyVerifier ? CREW_FLASHMOB_READONLY_MIN_TURNS : CREW_FLASHMOB_HARD_MAX_TURNS;
    assert.ok(
      maxTurns >= minRequired,
      `${rel} maxTurns=${maxTurns} is below CrewFlashMob v0.8.8 floor (${minRequired})`
    );
  }

  const runtimeTurnCapRe = /\b(?:maxTurns|max_turns)\b[ \t]*[:=][ \t]*(\d+)\b/g;
  for (const dirName of ['engine', 'hooks', 'lib', 'scripts']) {
    for (const filePath of walkFiles(path.join(ROOT, dirName))) {
      const rel = path.relative(ROOT, filePath);
      const src = fs.readFileSync(filePath, 'utf8');
      runtimeTurnCapRe.lastIndex = 0;
      let m;
      while ((m = runtimeTurnCapRe.exec(src)) !== null) {
        const cap = Number.parseInt(m[1], 10);
        assert.ok(
          cap >= CREW_FLASHMOB_READONLY_MIN_TURNS,
          `${rel} declares turn cap ${cap} < ${CREW_FLASHMOB_READONLY_MIN_TURNS}`
        );
      }
    }
  }

  const softToolCapPatterns = [
    /\b(?:at most|maximum|max|no more than|limited to|limit to|capped at|cap at)[ \t]+\d+[ \t]+tool[ \t-]?calls?\b/i,
    /\b\d+[ \t]+tool[ \t-]?calls?[ \t]+(?:max|maximum|cap|limit)\b/i,
  ];
  const promptTargets = [
    path.join(ROOT, 'AGENTS.md'),
    ...walkFiles(path.join(ROOT, 'agents')).filter((f) => f.endsWith('.md')),
    ...walkFiles(path.join(ROOT, 'skills')).filter((f) => path.basename(f) === 'SKILL.md'),
    ...walkFiles(path.join(ROOT, 'rules')).filter((f) => f.endsWith('.mdc')),
  ];
  for (const filePath of promptTargets) {
    const rel = path.relative(ROOT, filePath);
    const content = fs.readFileSync(filePath, 'utf8');
    for (const re of softToolCapPatterns) {
      assert.strictEqual(re.test(content), false, `${rel} must not contain soft tool-call caps (${re})`);
    }
  }
});

function readMicroSparkHook(rel) {
  const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const start = content.indexOf('## Graph Navigation');
  assert.notStrictEqual(start, -1, `${rel} missing "## Graph Navigation" heading`);
  const rest = content.slice(start);
  const nextHeading = rest.indexOf('\n## ', 1);
  const section = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trimEnd();
  const lines = section.split(/\r?\n/);

  assert.ok(lines.length <= 4, `${rel} Graph Navigation & SlopTimize section must be <= 4 lines (got ${lines.length})`);

  const slopIdx = lines.findIndex((line) => line.startsWith('- **SlopTimize:**'));
  const graphIdx = lines.findIndex((line) => line.startsWith('- **Graph Nav:**'));
  const sparkIdx = lines.findIndex((line) => line.startsWith('- **Micro-Spark:**'));

  assert.ok(slopIdx >= 0, `${rel} missing - **SlopTimize:** bullet`);
  assert.ok(graphIdx >= 0, `${rel} missing - **Graph Nav:** bullet`);
  assert.strictEqual(
    sparkIdx,
    graphIdx + 1,
    `${rel} - **Micro-Spark:** must appear immediately after - **Graph Nav:**`
  );

  return { content, section, lines, microSparkLine: lines[sparkIdx] };
}

test('Micro-Spark (a): enforces env/config gates and zero-bloat skip conditions in SKILL.md and AGENTS.md', () => {
  const requiredGateTokens = [
    'Gate ',
    'CREW_MICROSPARK!=off/0/false',
    'CREW_MICROSPARK_STANDALONE!=0/false',
    '$CREW_CONFIG_DIR/microspark.json',
    '0t skip if off/trivial/1-line/no CLI',
  ];

  for (const rel of ['skills/propellerhead/SKILL.md', 'AGENTS.md']) {
    const { microSparkLine } = readMicroSparkHook(rel);
    for (const token of requiredGateTokens) {
      assert.ok(microSparkLine.includes(token), `${rel} Micro-Spark bullet missing gate/skip token: ${token}`);
    }
  }

  for (const nonCodeRel of ['skills/propellerhead-gain/SKILL.md', 'skills/propellerhead-memory/SKILL.md']) {
    const content = fs.readFileSync(path.join(ROOT, nonCodeRel), 'utf8');
    assert.strictEqual(
      content.includes('Micro-Spark'),
      false,
      `${nonCodeRel} must not include Micro-Spark hook`
    );
    assert.strictEqual(
      content.includes('SPARK_HYPOTHESIS'),
      false,
      `${nonCodeRel} must not include SPARK_HYPOTHESIS wire format`
    );
  }
});

test('Micro-Spark (b): declares PropellerHead standalone WHEN triggers in SKILL.md and AGENTS.md', () => {
  const requiredWhenClause =
    'When(W1/W2): architecture design,cross-subsystem audit,state-machine edge cases,refactor.';
  const requiredTriggers = [
    'architecture design',
    'cross-subsystem audit',
    'state-machine edge cases',
    'refactor',
  ];

  for (const rel of ['skills/propellerhead/SKILL.md', 'AGENTS.md']) {
    const { microSparkLine } = readMicroSparkHook(rel);
    assert.ok(
      microSparkLine.includes(requiredWhenClause),
      `${rel} Micro-Spark bullet missing WHEN clause: ${requiredWhenClause}`
    );
    for (const trigger of requiredTriggers) {
      assert.ok(microSparkLine.includes(trigger), `${rel} Micro-Spark bullet missing trigger: ${trigger}`);
    }
  }
});

test('Micro-Spark (c): enforces SPARK_HYPOTHESIS wire format, 0-tool procedure, and toggle command (HOW to use)', () => {
  const requiredHowTokens = [
    'crew-flashmob microspark persona-contract|toggle --persona propellerhead',
    'How: 0-tool check(min loop;invert A#?)->1-3',
    'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target=.. | hypothesis=.. | check=..',
    'on gap/fix',
  ];

  for (const rel of ['skills/propellerhead/SKILL.md', 'AGENTS.md']) {
    const { microSparkLine } = readMicroSparkHook(rel);
    for (const token of requiredHowTokens) {
      assert.ok(microSparkLine.includes(token), `${rel} Micro-Spark bullet missing HOW/wire token: ${token}`);
    }
  }
});

test('Micro-Spark (d): scopes eligibility strictly to Wave 1 & Wave 2 (W1/W2)', () => {
  for (const rel of ['skills/propellerhead/SKILL.md', 'AGENTS.md']) {
    const { microSparkLine } = readMicroSparkHook(rel);
    assert.match(microSparkLine, /When\(W1\/W2\):/, `${rel} Micro-Spark bullet must scope eligibility to W1/W2`);
    assert.strictEqual(
      /\bW[3-9]\b/.test(microSparkLine),
      false,
      `${rel} Micro-Spark bullet must not declare Wave 3+ triggers`
    );
  }
});

test('Micro-Spark (e): enforces <= 480 B hook ceiling, SKILL.md byte/line budgets, disable-model-invocation: true, description <= 140 B, and INV-02 parity', () => {
  const MAX_MICROSPARK_HOOK_BYTES = 480;

  for (const rel of ['skills/propellerhead/SKILL.md', 'AGENTS.md']) {
    const { content, lines, microSparkLine } = readMicroSparkHook(rel);
    const hookBytes = Buffer.byteLength(microSparkLine, 'utf8');
    assert.ok(
      hookBytes > 0 && hookBytes <= MAX_MICROSPARK_HOOK_BYTES,
      `${rel} Micro-Spark bullet is ${hookBytes} UTF-8 bytes (max ${MAX_MICROSPARK_HOOK_BYTES})`
    );
    const fileBytes = Buffer.byteLength(content, 'utf8');
    assert.ok(
      fileBytes <= MAX_CONTEXT_FILE_BYTES,
      `${rel} is ${fileBytes} UTF-8 bytes (max ${MAX_CONTEXT_FILE_BYTES})`
    );
    assert.ok(lines.length <= 4, `${rel} Graph Navigation & SlopTimize section must be <= 4 lines`);
  }

  const skillPath = path.join(ROOT, 'skills', 'propellerhead', 'SKILL.md');
  const skillRaw = fs.readFileSync(skillPath, 'utf8');
  const fmMatch = skillRaw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, 'skills/propellerhead/SKILL.md missing YAML frontmatter');

  assert.match(
    fmMatch[1],
    /^disable-model-invocation:\s*true\s*$/m,
    'skills/propellerhead/SKILL.md must set disable-model-invocation: true'
  );

  const fmLines = fmMatch[1].split(/\r?\n/);
  const descIdx = fmLines.findIndex((line) => /^description:[ \t]*/.test(line));
  assert.ok(descIdx >= 0, 'skills/propellerhead/SKILL.md missing description in frontmatter');
  const rawDescValue = fmLines[descIdx].replace(/^description:[ \t]*/, '').trim();
  assert.ok(rawDescValue.length > 0, 'skills/propellerhead/SKILL.md description must not be empty');
  assert.strictEqual(
    /^[>|][+-]?$/.test(rawDescValue),
    false,
    `skills/propellerhead/SKILL.md description must be single-line, not "${rawDescValue}"`
  );
  const nextLine = descIdx + 1 < fmLines.length ? fmLines[descIdx + 1] : '';
  assert.strictEqual(
    /^[ \t]+\S/.test(nextLine),
    false,
    'skills/propellerhead/SKILL.md description must not wrap onto indented continuation lines'
  );
  const descBytes = Buffer.byteLength(stripMatchingQuotes(rawDescValue), 'utf8');
  assert.ok(
    descBytes > 0 && descBytes <= MAX_SKILL_DESC_BYTES,
    `skills/propellerhead/SKILL.md description is ${descBytes} UTF-8 bytes (max ${MAX_SKILL_DESC_BYTES})`
  );

  const openAiYaml = fs.readFileSync(
    path.join(ROOT, 'skills', 'propellerhead', 'agents', 'openai.yaml'),
    'utf8'
  );
  assert.match(
    openAiYaml,
    /^\s*allow_implicit_invocation:\s*false\s*$/m,
    'skills/propellerhead/agents/openai.yaml must set allow_implicit_invocation: false'
  );

  const agentsRaw = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  const skillBody = skillRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, '');
  assert.ok(
    skillBody.trimEnd().split(/\r?\n/).length <= 110,
    'skills/propellerhead/SKILL.md body must be <= 110 lines'
  );
  assert.strictEqual(
    skillBody.trim(),
    agentsRaw.trim(),
    'AGENTS.md and skills/propellerhead/SKILL.md body must remain byte-for-byte identical (INV-02)'
  );
});
