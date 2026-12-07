'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'scripts', 'install-all.js');

const {
  readRegularFileBounded,
  writeAtomicNoFollow,
  copyTreeSafe,
} = require('../lib/fs-safe');
const installer = require('../scripts/install-all');
const { syncCursorHarness, findCursorBinary } = require('../scripts/cursor-sync');
const { findExecutableOnPath } = require('../hooks/tooling');

function makeTmpDir(prefix = 'ph-harden-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsoEnv(tmpHome, extra = {}) {
  return {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_CONFIG_DIR: path.join(tmpHome, '.crew-cfg'),
    PATH: '',
    ...extra,
  };
}

// Single-pass strict SVG/XML validator matching Class 3 rules:
// - Root <svg> element only, balanced tags
// - No unescaped '&', no '<' inside attributes
// - No '--' inside XML comments (or trailing '-' before '-->')
// - No <script> elements or inline event/javascript: vectors
function validateSvgXml(xml) {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new Error('SVG must be a non-empty string');
  }
  let i = 0;
  const n = xml.length;
  const stack = [];
  let rootCount = 0;

  function validateEntities(text, context) {
    let idx = 0;
    while ((idx = text.indexOf('&', idx)) !== -1) {
      const semi = text.indexOf(';', idx + 1);
      if (semi === -1) {
        throw new Error(`Unescaped "&" in ${context}`);
      }
      const entity = text.slice(idx, semi + 1);
      if (!/^&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);$/.test(entity)) {
        throw new Error(`Invalid or unescaped XML entity "${entity}" in ${context}`);
      }
      idx = semi + 1;
    }
  }

  while (i < n) {
    if (xml[i] !== '<') {
      const nextLt = xml.indexOf('<', i);
      const text = nextLt === -1 ? xml.slice(i) : xml.slice(i, nextLt);
      if (text.trim()) {
        if (stack.length === 0) {
          throw new Error('Unexpected character data outside root <svg> element');
        }
        validateEntities(text, 'text node');
      }
      if (nextLt === -1) break;
      i = nextLt;
      continue;
    }

    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end === -1) {
        throw new Error('Unclosed XML comment');
      }
      const body = xml.slice(i + 4, end);
      if (body.includes('--') || body.endsWith('-')) {
        throw new Error('Invalid XML comment: contains "--" or ends with "-"');
      }
      i = end + 3;
      continue;
    }

    if (xml.startsWith('<?', i)) {
      const end = xml.indexOf('?>', i + 2);
      if (end === -1) throw new Error('Unclosed XML processing instruction');
      i = end + 2;
      continue;
    }

    if (xml.startsWith('<!', i)) {
      const end = xml.indexOf('>', i + 2);
      if (end === -1) throw new Error('Unclosed XML declaration');
      i = end + 1;
      continue;
    }

    if (xml.startsWith('</', i)) {
      const closeEnd = xml.indexOf('>', i + 2);
      if (closeEnd === -1) throw new Error('Unclosed closing tag');
      const tagName = xml.slice(i + 2, closeEnd).trim();
      if (!tagName || stack.length === 0) {
        throw new Error(`Unexpected closing tag </${tagName}>`);
      }
      const expected = stack.pop();
      if (expected !== tagName) {
        throw new Error(`Mismatched closing tag </${tagName}> (expected </${expected}>)`);
      }
      i = closeEnd + 1;
      continue;
    }

    // Opening or self-closing tag
    let p = i + 1;
    while (p < n && !/[\s/>]/.test(xml[p])) p += 1;
    const tagName = xml.slice(i + 1, p);
    if (!/^[A-Za-z_][\w:.-]*$/.test(tagName)) {
      throw new Error(`Invalid XML tag name "${tagName}"`);
    }
    if (tagName.toLowerCase() === 'script') {
      throw new Error('Forbidden <script> element in SVG');
    }
    if (stack.length === 0) {
      rootCount += 1;
      if (rootCount > 1 || tagName !== 'svg') {
        throw new Error(`Root element must be a single <svg> (got <${tagName}>)`);
      }
    }

    // Parse attributes while tracking quotes so '>' inside quotes doesn't prematurely end tag
    let selfClosing = false;
    while (p < n) {
      while (p < n && /\s/.test(xml[p])) p += 1;
      if (p >= n) throw new Error(`Unclosed tag <${tagName}>`);
      if (xml[p] === '/' && xml[p + 1] === '>') {
        selfClosing = true;
        p += 2;
        break;
      }
      if (xml[p] === '>') {
        p += 1;
        break;
      }
      const attrStart = p;
      while (p < n && !/[\s=/>]/.test(xml[p])) p += 1;
      const attrName = xml.slice(attrStart, p);
      if (!/^[A-Za-z_][\w:.-]*$/.test(attrName)) {
        throw new Error(`Invalid attribute name "${attrName}" on <${tagName}>`);
      }
      if (/^on/i.test(attrName)) {
        throw new Error(`Forbidden inline event attribute "${attrName}" on <${tagName}>`);
      }
      while (p < n && /\s/.test(xml[p])) p += 1;
      if (xml[p] !== '=') {
        throw new Error(`Expected "=" after attribute "${attrName}" on <${tagName}>`);
      }
      p += 1;
      while (p < n && /\s/.test(xml[p])) p += 1;
      const quote = xml[p];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Expected quoted value for attribute "${attrName}" on <${tagName}>`);
      }
      p += 1;
      const valStart = p;
      while (p < n && xml[p] !== quote) {
        if (xml[p] === '<') {
          throw new Error(`Unescaped "<" inside attribute "${attrName}"`);
        }
        p += 1;
      }
      if (p >= n) {
        throw new Error(`Unclosed attribute "${attrName}" on <${tagName}>`);
      }
      const attrVal = xml.slice(valStart, p);
      validateEntities(attrVal, `attribute ${attrName}`);
      if (/javascript:/i.test(attrVal)) {
        throw new Error(`Forbidden javascript: URI in attribute "${attrName}"`);
      }
      p += 1;
    }

    if (!selfClosing) {
      stack.push(tagName);
    }
    i = p;
  }

  if (rootCount !== 1) {
    throw new Error('SVG must contain exactly one <svg> root element');
  }
  if (stack.length > 0) {
    throw new Error(`Unclosed XML tags remaining: ${stack.join(', ')}`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Class 1: Nested destination symlink escape & bounded O_NOFOLLOW reads
// ---------------------------------------------------------------------------
test('Class 1: copyTreeSafe, syncAllHarnesses, and syncCursorHarness reject nested destination symlinks', () => {
  const tmpDir = makeTmpDir('ph-c1-sym-');
  try {
    const extTarget = path.join(tmpDir, 'external-target.txt');
    fs.writeFileSync(extTarget, 'SAFE_EXTERNAL_CONTENT\n', 'utf8');

    // 1. copyTreeSafe rejects nested symlink in destination
    const srcTree = path.join(tmpDir, 'src-tree');
    const destTree = path.join(tmpDir, 'dest-tree');
    fs.mkdirSync(path.join(srcTree, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcTree, 'nested', 'payload.txt'), 'OVERWRITE\n', 'utf8');
    fs.mkdirSync(path.join(destTree, 'nested'), { recursive: true });
    fs.symlinkSync(extTarget, path.join(destTree, 'nested', 'payload.txt'));
    assert.throws(
      () => copyTreeSafe(srcTree, destTree, 'test tree', tmpDir),
      /Refusing symlink in test tree/
    );
    assert.strictEqual(fs.readFileSync(extTarget, 'utf8'), 'SAFE_EXTERNAL_CONTENT\n');

    // 2. syncCursorHarness rejects nested symlink inside destination plugin dir
    const cursorHome = path.join(tmpDir, 'cursor-home');
    const cursorNested = path.join(cursorHome, '.cursor', 'plugins', 'propellerhead', 'skills', 'propellerhead');
    fs.mkdirSync(cursorNested, { recursive: true });
    fs.symlinkSync(extTarget, path.join(cursorNested, 'SKILL.md'));
    assert.throws(
      () =>
        syncCursorHarness({
          rootDir: ROOT,
          pluginId: 'propellerhead',
          version: '0.2.1',
          env: makeIsoEnv(cursorHome),
          home: cursorHome,
          dryRun: false,
        }),
      /Refusing symlink/
    );
    assert.strictEqual(fs.readFileSync(extTarget, 'utf8'), 'SAFE_EXTERNAL_CONTENT\n');

    // 3. syncAllHarnesses isolates and rejects nested symlink inside Claude & Gemini destination dirs
    const harnessHome = path.join(tmpDir, 'harness-home');
    const claudeNested = path.join(harnessHome, '.claude', 'plugins', 'marketplaces', 'propellerhead', 'hooks');
    const geminiNested = path.join(harnessHome, '.gemini', 'extensions', 'propellerhead', 'skills');
    fs.mkdirSync(claudeNested, { recursive: true });
    fs.mkdirSync(geminiNested, { recursive: true });
    fs.symlinkSync(extTarget, path.join(claudeNested, 'guard.js'));
    fs.symlinkSync(extTarget, path.join(geminiNested, 'trap.md'));

    const report = installer.syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      harnesses: ['claude', 'gemini'],
      env: makeIsoEnv(harnessHome),
    });
    const claudeRow = report.results.find((r) => r.id === 'claude');
    const geminiRow = report.results.find((r) => r.id === 'gemini');
    assert.strictEqual(claudeRow.ok, false);
    assert.match(claudeRow.error, /Refusing symlink/);
    assert.strictEqual(geminiRow.ok, false);
    assert.match(geminiRow.error, /Refusing symlink/);
    assert.strictEqual(fs.readFileSync(extTarget, 'utf8'), 'SAFE_EXTERNAL_CONTENT\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Class 1: readRegularFileBounded and installer reject symlinked or oversized config files', () => {
  const tmpDir = makeTmpDir('ph-c1-read-');
  try {
    const regularFile = path.join(tmpDir, 'regular.json');
    fs.writeFileSync(regularFile, '{"ok":true}', 'utf8');
    const symFile = path.join(tmpDir, 'sym.json');
    fs.symlinkSync(regularFile, symFile);
    const subDir = path.join(tmpDir, 'a-dir');
    fs.mkdirSync(subDir);

    assert.throws(
      () => readRegularFileBounded(symFile, 1024, 'config', tmpDir),
      /Refusing symlink/
    );
    assert.throws(
      () => readRegularFileBounded(subDir, 1024, 'config', tmpDir),
      /Refusing symlinked or non-file/
    );
    assert.throws(
      () => readRegularFileBounded(regularFile, 4, 'config', tmpDir),
      /Refusing oversized/
    );

    const extSentinel = path.join(tmpDir, 'ext-sentinel.txt');
    fs.writeFileSync(extSentinel, 'UNTOUCHED_TARGET\n', 'utf8');

    // Helper to test symlinked and oversized harness config files through syncAllHarnesses
    const harnessConfigs = [
      {
        harness: 'claude',
        setupDirs: ['.claude/plugins'],
        relFile: '.claude/settings.json',
        oversizeBytes: 1024 * 1024 + 64,
        modes: ['symlink', 'oversize'],
      },
      {
        harness: 'claude',
        setupDirs: ['.claude/plugins'],
        relFile: '.claude/plugins/known_marketplaces.json',
        oversizeBytes: 1024 * 1024 + 64,
        modes: ['symlink'],
      },
      {
        harness: 'claude',
        setupDirs: ['.claude/plugins'],
        relFile: '.claude/plugins/installed_plugins.json',
        oversizeBytes: 1024 * 1024 + 64,
        modes: ['oversize'],
      },
      {
        harness: 'codex',
        setupDirs: ['.codex'],
        relFile: '.codex/config.toml',
        oversizeBytes: 2 * 1024 * 1024 + 64,
        modes: ['symlink', 'oversize'],
      },
      {
        harness: 'grok',
        setupDirs: ['.grok/installed-plugins'],
        relFile: '.grok/installed-plugins/registry.json',
        oversizeBytes: 1024 * 1024 + 64,
        modes: ['symlink', 'oversize'],
      },
      {
        harness: 'grok',
        setupDirs: ['.grok/installed-plugins'],
        relFile: '.grok/config.toml',
        oversizeBytes: 2 * 1024 * 1024 + 64,
        modes: ['symlink'],
      },
      {
        harness: 'cursor',
        setupDirs: ['.cursor'],
        relFile: '.cursor/hooks.json',
        oversizeBytes: 1024 * 1024 + 64,
        modes: ['symlink', 'oversize'],
      },
    ];

    for (let idx = 0; idx < harnessConfigs.length; idx += 1) {
      const spec = harnessConfigs[idx];

      if (spec.modes.includes('symlink')) {
        const symHome = path.join(tmpDir, `sym-home-${idx}`);
        for (const d of spec.setupDirs) fs.mkdirSync(path.join(symHome, d), { recursive: true });
        fs.symlinkSync(extSentinel, path.join(symHome, spec.relFile));
        const symReport = installer.syncAllHarnesses({
          dryRun: false,
          autoPull: false,
          harnesses: [spec.harness],
          env: makeIsoEnv(symHome),
        });
        const symRow = symReport.results[0];
        assert.strictEqual(symRow.ok, false, `expected symlink failure for ${spec.relFile}`);
        assert.match(symRow.error, /symlink/i);
        assert.strictEqual(fs.readFileSync(extSentinel, 'utf8'), 'UNTOUCHED_TARGET\n');
      }

      if (spec.modes.includes('oversize')) {
        const bigHome = path.join(tmpDir, `big-home-${idx}`);
        for (const d of spec.setupDirs) fs.mkdirSync(path.join(bigHome, d), { recursive: true });
        fs.writeFileSync(path.join(bigHome, spec.relFile), Buffer.alloc(spec.oversizeBytes, 0x20));
        const bigReport = installer.syncAllHarnesses({
          dryRun: false,
          autoPull: false,
          harnesses: [spec.harness],
          env: makeIsoEnv(bigHome),
        });
        const bigRow = bigReport.results[0];
        assert.strictEqual(bigRow.ok, false, `expected oversize failure for ${spec.relFile}`);
        assert.match(bigRow.error, /oversized|smaller than 1 MiB/i);
        assert.strictEqual(fs.statSync(path.join(bigHome, spec.relFile)).size, spec.oversizeBytes);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 2: Multiline [plugins].enabled TOML parser
// ---------------------------------------------------------------------------
test('Class 2: mergeGrokEnabledPluginsToml handles multiline arrays, comments, escapes, duplicates, and fail-closed errors', () => {
  const multiline = [
    '# Leading comment',
    '[general]',
    'theme = "dark" # ] ignore me',
    '',
    '[plugins]',
    'enabled = [',
    '  "neckbeard", # comment with ]',
    '  "a]b",',
    "  'hipster',",
    ']',
    'keep_me = true',
    '',
    '[telemetry]',
    'opt_out = true',
    '',
  ].join('\n');

  const mergedMultiline = installer.mergeGrokEnabledPluginsToml(multiline, 'propellerhead');
  assert.ok(mergedMultiline.includes('theme = "dark" # ] ignore me'));
  assert.ok(mergedMultiline.includes('keep_me = true'));
  assert.ok(mergedMultiline.includes('[telemetry]\nopt_out = true'));
  assert.ok(
    mergedMultiline.includes('enabled = ["neckbeard", "a]b", "hipster", "propellerhead"]'),
    `unexpected merged output:\n${mergedMultiline}`
  );

  // Escaped quotes & backslashes in basic strings + duplicate enabled lines
  const dupAndEscaped = [
    '[plugins]',
    'enabled = [',
    '  "foo\\"bar",',
    '  "baz\\\\qux"',
    ']',
    'extra = "stay"',
    "enabled = ['rainmaker']",
    '',
    '[other]',
    'val = 1',
    '',
  ].join('\n');

  const mergedDup = installer.mergeGrokEnabledPluginsToml(dupAndEscaped, 'propellerhead');
  const enabledMatches = mergedDup.match(/^enabled\s*=/gm) || [];
  assert.strictEqual(enabledMatches.length, 1, 'duplicate enabled lines must collapse to one');
  assert.ok(mergedDup.includes('"foo\\"bar"'));
  assert.ok(mergedDup.includes('"baz\\\\qux"'));
  assert.ok(mergedDup.includes('"rainmaker"'));
  assert.ok(mergedDup.includes('"propellerhead"'));
  assert.ok(mergedDup.includes('extra = "stay"'));
  assert.ok(mergedDup.includes('[other]\nval = 1'));

  // Fail-closed on malformed TOML arrays (and writes nothing when invoked via installer)
  assert.throws(
    () => installer.mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["a"\n', 'propellerhead'),
    /unclosed \[plugins\]\.enabled array/
  );
  assert.throws(
    () => installer.mergeGrokEnabledPluginsToml('[plugins]\nenabled = "bad"\n', 'propellerhead'),
    /must be a TOML array/
  );

  const tmpHome = makeTmpDir('ph-c2-toml-');
  try {
    const grokDir = path.join(tmpHome, '.grok');
    fs.mkdirSync(grokDir, { recursive: true });
    const badToml = '[plugins]\nenabled = ["unclosed"\n';
    const cfgPath = path.join(grokDir, 'config.toml');
    fs.writeFileSync(cfgPath, badToml, 'utf8');

    const report = installer.syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      harnesses: ['grok'],
      env: makeIsoEnv(tmpHome),
    });
    assert.strictEqual(report.results[0].ok, false);
    assert.match(report.results[0].error, /unclosed \[plugins\]\.enabled array/);
    assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), badToml);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 3: SVG XML well-formedness & scripts/build-assets.py
// ---------------------------------------------------------------------------
test('Class 3: all assets/*.svg pass strict XML validation and build-assets.py escaping/comment guards hold', () => {
  const assetsDir = path.join(ROOT, 'assets');
  const svgFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.svg'));
  assert.ok(svgFiles.length >= 2, 'expected badge.svg and seal.svg in assets/');

  for (const file of svgFiles) {
    const fullPath = path.join(assetsDir, file);
    const content = fs.readFileSync(fullPath, 'utf8');
    assert.strictEqual(validateSvgXml(content), true, `${file} failed XML validation`);
  }

  // Negative tests proving validateSvgXml rejects malformed/unsafe SVGs
  assert.throws(() => validateSvgXml('<svg><title>A & B</title></svg>'), /Unescaped "&"/);
  assert.throws(() => validateSvgXml('<svg aria-label="a<b"></svg>'), /Unescaped "<"/);
  assert.throws(() => validateSvgXml('<svg><title></svg>'), /Mismatched closing tag/);
  assert.throws(() => validateSvgXml('<html><svg></svg></html>'), /Root element must be a single <svg>/);
  assert.throws(() => validateSvgXml('<svg><!-- bad -- comment --></svg>'), /Invalid XML comment/);
  assert.throws(() => validateSvgXml('<svg><script>alert(1)</script></svg>'), /Forbidden <script>/);

  // If python3 is available, parse all assets/*.svg with ElementTree & unit-test build-assets.py
  const pyProbe = spawnSync('python3', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (pyProbe.status === 0) {
    const tmpDir = makeTmpDir('ph-c3-py-');
    try {
      const pyScript = [
        'import glob, importlib.util, os, sys, tempfile, types',
        'import xml.etree.ElementTree as ET',
        "for svg_path in sorted(glob.glob(os.path.join(sys.argv[1], 'assets', '*.svg'))):",
        '    tree = ET.parse(svg_path)',
        '    root = tree.getroot()',
        "    assert root.tag.endswith('svg'), f'bad root tag: {root.tag}'",
        "pil = types.ModuleType('PIL')",
        "for name in ('Image', 'ImageDraw', 'ImageFilter', 'ImageFont'):",
        "    setattr(pil, name, types.ModuleType(f'PIL.{name}'))",
        "sys.modules['PIL'] = pil",
        "spec = importlib.util.spec_from_file_location('build_assets', os.path.join(sys.argv[1], 'scripts', 'build-assets.py'))",
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        "png_path = os.path.join(sys.argv[2], 'tiny.png')",
        "svg_out = os.path.join(sys.argv[2], 'out.svg')",
        "with open(png_path, 'wb') as f:",
        "    f.write(b'\\x89PNG\\r\\n\\x1a\\n')",
        "mod.embed_png_in_svg(png_path, svg_out, 100, 50, 100, 50, 'T & <tag> \"q\"', \"A & <x> 'y' \\\"z\\\"\")",
        'parsed = ET.parse(svg_out).getroot()',
        "assert parsed.attrib['aria-label'] == \"A & <x> 'y' \\\"z\\\"\"",
        "title_el = parsed.find('{http://www.w3.org/2000/svg}title')",
        "assert title_el is not None and title_el.text == 'T & <tag> \"q\"'",
        'try:',
        "    mod.xml_comment('bad -- comment')",
        "    raise AssertionError('xml_comment should reject --')",
        'except ValueError:',
        '    pass',
        'try:',
        "    mod.xml_comment('trailing-')",
        "    raise AssertionError('xml_comment should reject trailing -')",
        'except ValueError:',
        '    pass',
        "assert mod.xml_comment('clean comment') == '<!-- clean comment -->'",
        "print('PY_SVG_OK')",
      ].join('\n');

      const pyRes = spawnSync('python3', ['-c', pyScript, ROOT, tmpDir], {
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.strictEqual(pyRes.status, 0, `python3 SVG/build-assets check failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
      assert.ok(pyRes.stdout.includes('PY_SVG_OK'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('Class 3b: unified 512x512 serrated tax-stamp seal manifest, dark-identity polarity, and PNG/SVG parity', () => {
  const assetsDir = path.join(ROOT, 'assets');
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sealNames = [
    'seal',
    'seal-dark',
    'seal-light',
    'seal-dani',
    'seal-dani-dark',
    'seal-dani-light',
  ];

  const pngByName = {};
  const svgByName = {};

  for (const name of sealNames) {
    const pngPath = path.join(assetsDir, `${name}.png`);
    const svgPath = path.join(assetsDir, `${name}.svg`);
    assert.strictEqual(fs.existsSync(pngPath), true, `missing ${name}.png`);
    assert.strictEqual(fs.existsSync(svgPath), true, `missing ${name}.svg`);

    const pngBuf = fs.readFileSync(pngPath);
    assert.strictEqual(pngBuf.subarray(0, 8).equals(pngSig), true, `${name}.png invalid PNG signature`);
    assert.strictEqual(pngBuf.readUInt32BE(16), 512, `${name}.png width must be 512`);
    assert.strictEqual(pngBuf.readUInt32BE(20), 512, `${name}.png height must be 512`);

    const svgText = fs.readFileSync(svgPath, 'utf8');
    assert.strictEqual(validateSvgXml(svgText), true, `${name}.svg failed XML validation`);
    assert.match(svgText, /\bwidth="512"/, `${name}.svg must declare width="512"`);
    assert.match(svgText, /\bheight="512"/, `${name}.svg must declare height="512"`);
    assert.match(svgText, /\bviewBox="0 0 512 512"/, `${name}.svg must declare viewBox="0 0 512 512"`);
    const expectedDataUri = `href="data:image/png;base64,${pngBuf.toString('base64')}"`;
    assert.strictEqual(svgText.includes(expectedDataUri), true, `${name}.svg must embed exact paired ${name}.png`);

    pngByName[name] = pngBuf;
    svgByName[name] = svgText;
  }

  // Dark-identity polarity contract: default seal.* === seal-dark.*, distinct from seal-light.*
  assert.strictEqual(pngByName['seal'].equals(pngByName['seal-dark']), true, 'seal.png must match dark default');
  assert.strictEqual(pngByName['seal-dani'].equals(pngByName['seal-dani-dark']), true, 'seal-dani.png must match dark default');
  assert.strictEqual(pngByName['seal-dark'].equals(pngByName['seal-light']), false, 'seal-dark.png and seal-light.png must differ');
  assert.strictEqual(pngByName['seal-dani-dark'].equals(pngByName['seal-dani-light']), false, 'seal-dani-dark.png and seal-dani-light.png must differ');
  assert.strictEqual(svgByName['seal'], svgByName['seal-dark'], 'seal.svg must match seal-dark.svg');
  assert.strictEqual(svgByName['seal-dani'], svgByName['seal-dani-dark'], 'seal-dani.svg must match seal-dani-dark.svg');
});

// ---------------------------------------------------------------------------
// Class 4: Windows .cmd shim quoting & .ps1 PATHEXT
// ---------------------------------------------------------------------------
test('Class 4: validateWindowsCmdPath, formatWindowsCmdShim, and PATHEXT .ps1 exclusion', () => {
  const validWinPath = 'C:\\Program Files\\PropellerHead\\cli.js';
  assert.strictEqual(installer.validateWindowsCmdPath(validWinPath), validWinPath);
  assert.strictEqual(
    installer.formatWindowsCmdShim(validWinPath),
    `@echo off\r\nnode "${validWinPath}" %*\r\n`
  );

  for (const badPath of [
    '',
    '   ',
    null,
    'C:\\bad"quote\\cli.js',
    'C:\\bad\rpath\\cli.js',
    'C:\\bad\npath\\cli.js',
    'C:\\bad\0path\\cli.js',
    'C:\\%APPDATA%\\cli.js',
    'C:\\trailing\\',
    'C:/posix/slash/cli.js',
    'C:\\bad&cmd\\cli.js',
    'C:\\bad|pipe\\cli.js',
    'C:\\bad<red\\cli.js',
    'C:\\bad>red\\cli.js',
    'C:\\bad^esc\\cli.js',
    'C:\\bad!var\\cli.js',
  ]) {
    assert.throws(() => installer.validateWindowsCmdPath(badPath), /Invalid Windows cmd/);
    assert.throws(() => installer.formatWindowsCmdShim(badPath), /Invalid Windows cmd/);
  }

  // Both findBinaryOnPath and findExecutableOnPath must ignore .ps1 even when PATHEXT includes .PS1
  const tmpDir = makeTmpDir('ph-c4-pathext-');
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const ps1Path = path.join(binDir, 'mycli.ps1');
    fs.writeFileSync(ps1Path, 'Write-Host "pwn"\n', { mode: 0o755 });

    // On native platform (POSIX or Windows), .ps1 alone must never match
    const nativeEnv = makeIsoEnv(tmpDir, { PATH: binDir, PATHEXT: '.EXE;.CMD;.PS1' });
    assert.strictEqual(installer.findBinaryOnPath('mycli', nativeEnv), null);
    assert.strictEqual(findExecutableOnPath('mycli', nativeEnv), null);

    // Simulate win32 PATHEXT resolution: .PS1 first must be ignored; .cmd fallback selected
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const winEnvOnlyPs1 = makeIsoEnv(tmpDir, { PATH: binDir, PATHEXT: '.PS1;.exe;.cmd' });
    assert.strictEqual(installer.findBinaryOnPath('mycli', winEnvOnlyPs1), null);
    assert.strictEqual(findExecutableOnPath('mycli', winEnvOnlyPs1), null);

    const cmdPath = path.join(binDir, 'mycli.cmd');
    fs.writeFileSync(cmdPath, '@echo off\r\nexit /b 0\r\n', { mode: 0o755 });
    assert.strictEqual(installer.findBinaryOnPath('mycli', winEnvOnlyPs1), cmdPath);
    assert.strictEqual(findExecutableOnPath('mycli', winEnvOnlyPs1), cmdPath);
  } finally {
    if (origPlatformDesc) {
      Object.defineProperty(process, 'platform', origPlatformDesc);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 5: Fresh-install activation, corrupt/non-object JSON isolation, --mirror-skills & pruning
// ---------------------------------------------------------------------------
test('Class 5: fresh install activates all seeded empty harnesses cleanly', () => {
  const tmpHome = makeTmpDir('ph-c5-fresh-');
  try {
    // Seed empty harness roots with NO pre-existing settings.json, config.toml, installed_plugins.json, or registry.json
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.copilot'), { recursive: true });

    const env = makeIsoEnv(tmpHome);
    const report = installer.syncAllHarnesses({ dryRun: false, autoPull: false, env });

    for (const id of ['claude', 'codex', 'grok', 'gemini', 'copilot']) {
      const row = report.results.find((r) => r.id === id);
      assert.ok(row && row.detected && row.ok !== false, `expected ${id} fresh install to succeed: ${JSON.stringify(row)}`);
    }

    // Claude activated from scratch
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.strictEqual(claudeSettings.enabledPlugins['propellerhead@propellerhead'], true);
    assert.ok(claudeSettings.extraKnownMarketplaces.propellerhead);
    const claudeInstalled = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')
    );
    assert.ok(Array.isArray(claudeInstalled.plugins['propellerhead@propellerhead']));
    assert.ok(
      JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'))
        .propellerhead
    );

    // Codex activated from scratch
    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[marketplaces.propellerhead]'));
    assert.ok(codexToml.includes('[plugins."propellerhead@propellerhead"]\nenabled = true'));

    // Grok activated from scratch
    const grokReg = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.grok', 'installed-plugins', 'registry.json'), 'utf8')
    );
    assert.ok(grokReg.repos['propellerhead-local'].plugins.propellerhead);
    const grokToml = fs.readFileSync(path.join(tmpHome, '.grok', 'config.toml'), 'utf8');
    assert.ok(grokToml.includes('[plugins]\nenabled = ["propellerhead"]'));

    // Gemini & Copilot synced from scratch
    assert.strictEqual(
      fs.existsSync(path.join(tmpHome, '.gemini', 'extensions', 'propellerhead', 'gemini-extension.json')),
      true
    );
    assert.strictEqual(
      fs.existsSync(path.join(tmpHome, '.copilot', 'plugins', 'propellerhead', 'crew-persona.json')),
      true
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Class 5: corrupt or non-object JSON in one harness is isolated, preserved untouched, and other harnesses + registry complete', () => {
  const tmpDir = makeTmpDir('ph-c5-corrupt-');
  try {
    const cases = [
      { harness: 'claude', dir: '.claude', file: '.claude/settings.json', payload: 'null', others: ['codex', 'opencode'] },
      { harness: 'cursor', dir: '.cursor', file: '.cursor/hooks.json', payload: '[]', others: ['opencode'] },
      { harness: 'grok', dir: '.grok/installed-plugins', file: '.grok/installed-plugins/registry.json', payload: '"str"', others: ['opencode'] },
      { harness: 'cursor', dir: '.cursor', file: '.cursor/hooks.json', payload: '123', others: ['opencode'] },
      { harness: 'claude', dir: '.claude', file: '.claude/settings.json', payload: '{broken', others: ['opencode'] },
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const home = path.join(tmpDir, `bad-${idx}`);
      fs.mkdirSync(path.join(home, c.dir), { recursive: true });
      if (c.others.includes('codex')) fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      if (c.others.includes('opencode')) fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });

      const targetFile = path.join(home, c.file);
      fs.writeFileSync(targetFile, c.payload, 'utf8');

      const report = installer.syncAllHarnesses({
        dryRun: false,
        autoPull: false,
        harnesses: [c.harness, ...c.others],
        env: makeIsoEnv(home),
      });

      const badRow = report.results.find((r) => r.id === c.harness);
      assert.strictEqual(badRow.ok, false);
      assert.match(badRow.error, /Invalid /);
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), c.payload);

      for (const otherId of c.others) {
        const otherRow = report.results.find((r) => r.id === otherId);
        assert.ok(otherRow.detected && otherRow.ok !== false, `expected ${otherId} to succeed`);
      }
      assert.strictEqual(report.registry.registered, true);
      assert.strictEqual(fs.existsSync(report.registry.targetPath), true);
      assert.strictEqual(report.toolingConfig.persisted, true);
      assert.strictEqual(fs.existsSync(report.toolingConfig.configPath), true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Class 5: default --mirror-skills=false prunes standalone propellerhead* dirs; --mirror-skills mirrors them', () => {
  const tmpHome = makeTmpDir('ph-c5-skills-');
  try {
    assert.strictEqual(installer.parseCliArgs([]).mirrorSkills, false);
    assert.strictEqual(installer.parseCliArgs(['--mirror-skills']).mirrorSkills, true);

    const codexSkills = path.join(tmpHome, '.codex', 'skills');
    const grokSkills = path.join(tmpHome, '.grok', 'skills');
    for (const dir of [codexSkills, grokSkills]) {
      fs.mkdirSync(path.join(dir, 'propellerhead'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'propellerhead-decomp'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'unrelated-skill'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'propellerhead', 'SKILL.md'), 'stale\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'unrelated-skill', 'SKILL.md'), 'keep\n', 'utf8');
    }

    // 1. Default (mirrorSkills=false) prunes standalone propellerhead* dirs while keeping unrelated skills
    const env = makeIsoEnv(tmpHome);
    installer.syncAllHarnesses({ dryRun: false, autoPull: false, harnesses: ['codex', 'grok'], env });
    for (const dir of [codexSkills, grokSkills]) {
      assert.strictEqual(fs.existsSync(path.join(dir, 'propellerhead')), false);
      assert.strictEqual(fs.existsSync(path.join(dir, 'propellerhead-decomp')), false);
      assert.strictEqual(fs.existsSync(path.join(dir, 'unrelated-skill', 'SKILL.md')), true);
    }

    // 2. CLI --mirror-skills mirrors standalone skills cleanly
    const res = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--mirror-skills', '--json', '--harness', 'codex,grok'],
      { encoding: 'utf8', env, timeout: 15000 }
    );
    assert.strictEqual(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.mirrorSkills, true);
    for (const dir of [codexSkills, grokSkills]) {
      assert.strictEqual(fs.existsSync(path.join(dir, 'propellerhead', 'SKILL.md')), true);
      assert.strictEqual(fs.existsSync(path.join(dir, 'propellerhead-decomp', 'SKILL.md')), true);
      assert.strictEqual(fs.existsSync(path.join(dir, 'unrelated-skill', 'SKILL.md')), true);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 6: Atomic write .tmp cleanup, O_EXCL/wx, zero Math.random()
// ---------------------------------------------------------------------------
test('Class 6: writeAtomicNoFollow cleans up .tmp on failure, refuses symlinks, and repo has zero Math.random()', () => {
  const tmpDir = makeTmpDir('ph-c6-atomic-');
  try {
    // 1. Failing rename (target path is an existing directory) leaves zero .tmp files
    const targetAsDir = path.join(tmpDir, 'existing-dir');
    fs.mkdirSync(targetAsDir, { recursive: true });
    assert.throws(() => writeAtomicNoFollow(targetAsDir, '{"x":1}\n', 'dir-target', 0o600, tmpDir));
    const leftAfterDirFail = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftAfterDirFail, []);

    // 2. Symlink target is refused and external target stays intact with zero .tmp files
    const realTarget = path.join(tmpDir, 'real.json');
    fs.writeFileSync(realTarget, 'SAFE\n', 'utf8');
    const symTarget = path.join(tmpDir, 'sym.json');
    fs.symlinkSync(realTarget, symTarget);
    assert.throws(() => writeAtomicNoFollow(symTarget, 'PWN\n', 'sym-target', 0o600, tmpDir), /Refusing symlink/);
    assert.strictEqual(fs.readFileSync(realTarget, 'utf8'), 'SAFE\n');
    const leftAfterSymFail = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftAfterSymFail, []);

    // 3. Static scan across lib/, scripts/, and hooks/ confirms zero Math.random() calls
    for (const relDir of ['lib', 'scripts', 'hooks']) {
      const fullDir = path.join(ROOT, relDir);
      for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const text = fs.readFileSync(path.join(fullDir, entry.name), 'utf8');
        assert.strictEqual(
          text.includes('Math.random('),
          false,
          `${relDir}/${entry.name} must not call Math.random()`
        );
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 7: autoPull default OFF, maybeAutoPullRepo, POSIX X_OK
// ---------------------------------------------------------------------------
test('Class 7: autoPull defaults OFF and maybeAutoPullRepo handles all 5 git states safely', () => {
  assert.strictEqual(installer.parseCliArgs([]).pull, false);
  assert.strictEqual(installer.parseCliArgs([]).noPull, false);
  assert.strictEqual(installer.parseCliArgs(['--pull']).pull, true);
  assert.strictEqual(installer.parseCliArgs(['--no-pull']).pull, false);
  assert.strictEqual(installer.parseCliArgs(['--no-pull']).noPull, true);

  const tmpDir = makeTmpDir('ph-c7-git-');
  try {
    const defaultReport = installer.syncAllHarnesses({
      dryRun: false,
      harnesses: ['pi'],
      env: makeIsoEnv(tmpDir),
    });
    assert.deepStrictEqual(defaultReport.pull, {
      attempted: false,
      pulled: false,
      skipped: true,
      reason: 'disabled-by-default',
      error: null,
    });

    const gitBin = installer.findBinaryOnPath('git', { ...process.env, HOME: tmpDir });
    if (!gitBin) return;

    const gitEnv = {
      ...process.env,
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    const git = (cwd, args) => {
      const res = spawnSync(
        gitBin,
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd, env: gitEnv, encoding: 'utf8', timeout: 10000 }
      );
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };

    // Non-git dir -> skipped
    const nonGit = path.join(tmpDir, 'not-git');
    fs.mkdirSync(nonGit);
    assert.strictEqual(installer.maybeAutoPullRepo(nonGit, gitEnv).reason, 'not-a-git-repo');

    // Create bare remote with initial main commit
    const bareRemote = path.join(tmpDir, 'origin.git');
    fs.mkdirSync(bareRemote);
    git(bareRemote, ['init', '--bare', '-b', 'main']);

    const seedClone = path.join(tmpDir, 'seed');
    git(tmpDir, ['clone', bareRemote, seedClone]);
    git(seedClone, ['checkout', '-b', 'main']);
    fs.writeFileSync(path.join(seedClone, 'README.md'), 'v1\n', 'utf8');
    git(seedClone, ['add', 'README.md']);
    git(seedClone, ['commit', '-m', 'init']);
    git(seedClone, ['push', '-u', 'origin', 'main']);

    const workRepo = path.join(tmpDir, 'work');
    git(tmpDir, ['clone', bareRemote, workRepo]);

    // Advance origin/main by 1 commit from seedClone
    fs.writeFileSync(path.join(seedClone, 'README.md'), 'v2\n', 'utf8');
    git(seedClone, ['add', 'README.md']);
    git(seedClone, ['commit', '-m', 'advance']);
    const remoteHead = git(seedClone, ['rev-parse', 'HEAD']);
    git(seedClone, ['push', 'origin', 'main']);

    // 1. Clean non-main branch -> skipped, branch untouched
    git(workRepo, ['checkout', '-b', 'feature-x']);
    const resBranch = installer.maybeAutoPullRepo(workRepo, gitEnv);
    assert.strictEqual(resBranch.skipped, true);
    assert.strictEqual(resBranch.pulled, false);
    assert.strictEqual(resBranch.reason, 'non-main-branch:feature-x');
    assert.strictEqual(git(workRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature-x');

    // 2. Detached HEAD -> skipped
    git(workRepo, ['checkout', '--detach', 'HEAD']);
    const resDetached = installer.maybeAutoPullRepo(workRepo, gitEnv);
    assert.strictEqual(resDetached.skipped, true);
    assert.strictEqual(resDetached.pulled, false);
    assert.strictEqual(resDetached.reason, 'non-main-branch:HEAD');

    // 3. Missing origin remote on main -> skipped
    git(workRepo, ['checkout', 'main']);
    git(workRepo, ['remote', 'remove', 'origin']);
    const resNoOrigin = installer.maybeAutoPullRepo(workRepo, gitEnv);
    assert.strictEqual(resNoOrigin.skipped, true);
    assert.strictEqual(resNoOrigin.pulled, false);
    assert.strictEqual(resNoOrigin.reason, 'missing-origin-remote');

    // Restore origin remote
    git(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // 4. Dirty main -> skipped
    const dirtyFile = path.join(workRepo, 'untracked.txt');
    fs.writeFileSync(dirtyFile, 'dirty\n', 'utf8');
    const resDirty = installer.maybeAutoPullRepo(workRepo, gitEnv);
    assert.strictEqual(resDirty.skipped, true);
    assert.strictEqual(resDirty.pulled, false);
    assert.strictEqual(resDirty.reason, 'dirty-working-tree');
    fs.unlinkSync(dirtyFile);

    // 5. Clean main with bare origin ahead by 1 commit -> fast-forwards cleanly
    const resPull = installer.maybeAutoPullRepo(workRepo, gitEnv);
    assert.strictEqual(resPull.attempted, true);
    assert.strictEqual(resPull.pulled, true);
    assert.strictEqual(resPull.skipped, false);
    assert.strictEqual(git(workRepo, ['rev-parse', 'HEAD']), remoteHead);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Class 7: POSIX binary lookup skips 0o644 non-executable files and selects 0o755 executable', () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTmpDir('ph-c7-xok-');
  try {
    const dirNonExec = path.join(tmpDir, 'non-exec');
    const dirExec = path.join(tmpDir, 'exec');
    fs.mkdirSync(dirNonExec);
    fs.mkdirSync(dirExec);

    for (const binName of ['mytool', 'cursor']) {
      const nonExecFile = path.join(dirNonExec, binName);
      const execFile = path.join(dirExec, binName);
      fs.writeFileSync(nonExecFile, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      fs.chmodSync(nonExecFile, 0o644);
      fs.writeFileSync(execFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.chmodSync(execFile, 0o755);
    }

    const onlyNonExecEnv = makeIsoEnv(tmpDir, { PATH: dirNonExec });
    assert.strictEqual(installer.findBinaryOnPath('mytool', onlyNonExecEnv), null);
    assert.strictEqual(findCursorBinary(onlyNonExecEnv), null);
    assert.strictEqual(findExecutableOnPath('mytool', onlyNonExecEnv), null);

    const bothEnv = makeIsoEnv(tmpDir, { PATH: `${dirNonExec}:${dirExec}` });
    assert.strictEqual(installer.findBinaryOnPath('mytool', bothEnv), path.join(dirExec, 'mytool'));
    assert.strictEqual(findCursorBinary(bothEnv), path.join(dirExec, 'cursor'));
    assert.strictEqual(findExecutableOnPath('mytool', bothEnv), path.join(dirExec, 'mytool'));

    const isolatedEmptyPathEnv = makeIsoEnv(tmpDir, { PATH: '' });
    assert.strictEqual(installer.findBinaryOnPath('node', isolatedEmptyPathEnv), null);
    assert.strictEqual(installer.findBinaryOnPath('git', isolatedEmptyPathEnv), null);
    assert.strictEqual(findCursorBinary(isolatedEmptyPathEnv), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Class 8: Manifest, INSTALL.md, package.json files allowlist, ci.yml
// ---------------------------------------------------------------------------
test('Class 8: crew-persona.json, INSTALL.md, .github/workflows/ci.yml, and package.json files allowlist', () => {
  const persona = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
  const allHarnesses = ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'];
  assert.deepStrictEqual(persona.installerTargets.harnesses, allHarnesses);

  const installMdPath = path.join(ROOT, 'INSTALL.md');
  assert.strictEqual(fs.existsSync(installMdPath), true, 'INSTALL.md must exist');
  const installMd = fs.readFileSync(installMdPath, 'utf8');
  for (const id of allHarnesses) {
    assert.ok(installMd.includes(id), `INSTALL.md missing harness ${id}`);
  }
  assert.ok(installMd.includes('Crew Registry'), 'INSTALL.md missing Crew Registry');
  assert.ok(installMd.includes('--mirror-skills'), 'INSTALL.md missing --mirror-skills');

  const ciPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
  assert.strictEqual(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
  const ciYml = fs.readFileSync(ciPath, 'utf8');
  assert.match(ciYml, /permissions:\s*\n\s*contents:\s*read/);
  assert.strictEqual(/:\s*write\b|write-all/i.test(ciYml), false, 'ci.yml must not declare write permissions');
  assert.match(ciYml, /\n\s{2}rust-graph:/, 'ci.yml must declare rust-graph job');
  assert.ok(ciYml.includes('cargo test --manifest-path native/propeller-graph/Cargo.toml'), 'ci.yml rust-graph must run cargo test');
  assert.ok(ciYml.includes('cargo build --release --manifest-path native/propeller-graph/Cargo.toml'), 'ci.yml rust-graph must build release binary');
  assert.ok(ciYml.includes('3145728'), 'ci.yml rust-graph must enforce <= 3 MB binary size limit');

  const releaseGraphPath = path.join(ROOT, '.github', 'workflows', 'release-graph.yml');
  assert.strictEqual(fs.existsSync(releaseGraphPath), true, '.github/workflows/release-graph.yml must exist');
  const releaseYml = fs.readFileSync(releaseGraphPath, 'utf8');
  assert.match(releaseYml, /tags:\s*\n\s*-\s*['"]?v\*['"]?/, 'release-graph.yml must trigger on v* tags');
  assert.ok(releaseYml.includes('workflow_dispatch'), 'release-graph.yml must support workflow_dispatch');
  assert.match(releaseYml, /permissions:\s*\n\s+contents:\s*write/, 'release-graph.yml must declare contents: write');
  assert.strictEqual(/(?:packages|actions|issues|pull-requests|id-token|security-events|deployments|pages|statuses|checks):\s*write|write-all/i.test(releaseYml), false, 'release-graph.yml must not declare permissions beyond contents: write');
  for (const target of [
    'aarch64-apple-darwin',
    'x86_64-apple-darwin',
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
    'x86_64-pc-windows-msvc',
  ]) {
    assert.ok(releaseYml.includes(target), `release-graph.yml missing target ${target}`);
  }
  assert.ok(releaseYml.includes('3145728'), 'release-graph.yml must enforce <= 3 MB binary size limit');
  assert.ok(releaseYml.includes('SHA256SUMS.txt'), 'release-graph.yml must generate SHA256SUMS.txt');
  assert.ok(releaseYml.includes("startsWith(github.ref, 'refs/tags/v')"), 'release-graph.yml must gate GitHub Release upload to v* tags');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json must declare a non-empty files allowlist');
  for (const excluded of ['assets/options/', 'test/', '.propellerhead.json', '.maestro/']) {
    const bare = excluded.replace(/\/$/, '');
    assert.strictEqual(
      pkg.files.some((entry) => entry === excluded || entry === bare || entry.startsWith(`${bare}/`)),
      false,
      `package.json files allowlist must exclude ${excluded}`
    );
  }
});
