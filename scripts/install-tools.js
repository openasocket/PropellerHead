#!/usr/bin/env node
'use strict';

// PropellerHead Cross-Platform Local Tooling Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for PropellerHead's 7 local graph, Rust, and diagram tools.
// Never invoked automatically by hooks or engines.
// Security invariants:
//   - shell-free execution everywhere (strict argv arrays, zero remote pipe-to-shell installers)
//   - scrubbed child environment via engine/compact (NODE_OPTIONS, LD_PRELOAD, DYLD_*, BASH_ENV, etc.)
//   - POSIX X_OK executable check + safe Windows PATHEXT allowlist (excluding .ps1)
//   - Windows .cmd/.bat -> sibling .ps1 safe pwsh/powershell invocation
//   - SHA-256-verified release downloads via built-in https/crypto, fail-closed on --enclave or symlinks
//   - zero randomness calls and zero hardcoded local home paths

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { SCRUBBED_ENV_KEYS, scrubChildEnv, runSafeCli } = require('../engine/compact');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
  copyFileSafe,
} = require('../lib/fs-safe');
const { getHomeDir } = require('../hooks/ensemble');
const {
  FLASHMOB_OWNER,
  FLASHMOB_UPGRADE_COMMAND,
  MIN_CREW_GRAPH_VERSION,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_GIT_URL,
  compareSemver,
  getCrewGraphVersion,
  isEnclaveBlocked,
  readGlobalGraphOwner,
  resolveCrewGraphInstallDir,
  isRegularExecutableNoSymlink,
} = require('../lib/graph-owner');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA_VERSION = 'propellerhead.install-tools.v1';
const MAX_JSON_BYTES = 8192;
const MAX_RELEASE_REDIRECTS = 5;
const MAX_CHECKSUMS_BYTES = 256 * 1024;
const MAX_RELEASE_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_RELEASE_BINARY_BYTES = 3 * 1024 * 1024;
const DEFAULT_HTTPS_TIMEOUT_MS = 30000;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const HEX_SHA256_RE = /^[a-fA-F0-9]{64}$/;
const SAFE_RELEASE_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

const ALLOWED_RELEASE_HOSTS = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const ALLOWED_RELEASE_HOST_SET = new Set(ALLOWED_RELEASE_HOSTS);

const RELEASE_TARGETS = Object.freeze({
  'darwin:arm64': Object.freeze({
    target: 'aarch64-apple-darwin',
    archiveExt: '.tar.gz',
    archiveFormat: 'tar.gz',
    binaryName: 'crew-graph',
  }),
  'darwin:x64': Object.freeze({
    target: 'x86_64-apple-darwin',
    archiveExt: '.tar.gz',
    archiveFormat: 'tar.gz',
    binaryName: 'crew-graph',
  }),
  'linux:x64': Object.freeze({
    target: 'x86_64-unknown-linux-gnu',
    archiveExt: '.tar.gz',
    archiveFormat: 'tar.gz',
    binaryName: 'crew-graph',
  }),
  'linux:arm64': Object.freeze({
    target: 'aarch64-unknown-linux-gnu',
    archiveExt: '.tar.gz',
    archiveFormat: 'tar.gz',
    binaryName: 'crew-graph',
  }),
  'win32:x64': Object.freeze({
    target: 'x86_64-pc-windows-msvc',
    archiveExt: '.zip',
    archiveFormat: 'zip',
    binaryName: 'crew-graph.exe',
  }),
});

const VALID_CATEGORIES = Object.freeze(new Set(['graph', 'rust', 'diagram', 'all']));
const ALLOWED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const ALLOWED_WIN_PATHEXT_SET = new Set(ALLOWED_WIN_PATHEXT);
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._+-]+$/;
const POSIX_SYSTEM_SG_PATHS = new Set(['/usr/bin/sg', '/bin/sg', '/sbin/sg', '/usr/sbin/sg']);
const EXTRA_PM_SCRUB_KEYS = Object.freeze([
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_REGISTRY',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'HOMEBREW_CURL_PATH',
  'HOMEBREW_GIT_PATH',
  'DYLD_FRAMEWORK_PATH',
  'LD_AUDIT',
]);

const TOOL_CATALOG = Object.freeze({
  'dependency-cruiser': Object.freeze({
    id: 'dependency-cruiser',
    category: 'graph',
    binaries: Object.freeze(['depcruise', 'dependency-cruiser']),
    description: 'JavaScript/TypeScript dependency graph & layer-boundary validator',
  }),
  madge: Object.freeze({
    id: 'madge',
    category: 'graph',
    binaries: Object.freeze(['madge']),
    description: 'Circular dependency & module graph analyzer for JS/TS',
  }),
  'crew-graph': Object.freeze({
    id: 'crew-graph',
    category: 'graph',
    binaries: Object.freeze(['crew-graph']),
    minVersion: MIN_CREW_GRAPH_VERSION,
    description: 'Standalone pure-Rust 25-language code-graph indexer (openasocket/crew-graph) producing .crew/graph.json',
  }),
  'ast-grep': Object.freeze({
    id: 'ast-grep',
    category: 'graph',
    binaries: Object.freeze(['ast-grep', 'sg']),
    description: 'Structural AST code search for sibling-variant discovery',
  }),
  'cargo-modules': Object.freeze({
    id: 'cargo-modules',
    category: 'rust',
    binaries: Object.freeze(['cargo-modules']),
    description: 'Rust crate module tree & dependency graph visualizer',
  }),
  'cargo-bloat': Object.freeze({
    id: 'cargo-bloat',
    category: 'rust',
    binaries: Object.freeze(['cargo-bloat']),
    description: 'Rust binary size & crate weight analyzer',
  }),
  d2: Object.freeze({
    id: 'd2',
    category: 'diagram',
    binaries: Object.freeze(['d2']),
    description: 'Declarative architecture diagram formatter & compiler',
  }),
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  brew: Object.freeze(['brew']),
  npm: Object.freeze(['npm']),
  cargo: Object.freeze(['cargo']),
  apt: Object.freeze(['apt-get']),
  winget: Object.freeze(['winget']),
  scoop: Object.freeze(['scoop']),
  sudo: Object.freeze(['sudo']),
});

const TOOL_INSTALL_RECIPES = Object.freeze({
  'dependency-cruiser': Object.freeze({
    homepage: 'https://github.com/sverweij/dependency-cruiser',
    darwin: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'dependency-cruiser']) }),
    ]),
  }),
  madge: Object.freeze({
    homepage: 'https://github.com/pahen/madge',
    darwin: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', 'madge']) }),
    ]),
  }),
  'crew-graph': Object.freeze({
    homepage: CREW_GRAPH_REPO_URL,
    darwin: Object.freeze([
      Object.freeze({ manager: 'github-release', args: Object.freeze([]) }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze(['install', '--git', CREW_GRAPH_GIT_URL, '--locked', 'crew-graph']),
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'github-release', args: Object.freeze([]) }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze(['install', '--git', CREW_GRAPH_GIT_URL, '--locked', 'crew-graph']),
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'github-release', args: Object.freeze([]) }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze(['install', '--git', CREW_GRAPH_GIT_URL, '--locked', 'crew-graph']),
      }),
    ]),
  }),
  'ast-grep': Object.freeze({
    homepage: 'https://ast-grep.github.io/guide/quick-start.html',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'ast-grep']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'ast-grep.ast-grep',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'ast-grep']) }),
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'ast-grep', '--locked']) }),
      Object.freeze({ manager: 'npm', args: Object.freeze(['install', '-g', '@ast-grep/cli']) }),
    ]),
  }),
  'cargo-modules': Object.freeze({
    homepage: 'https://github.com/regexident/cargo-modules',
    darwin: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-modules']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-modules']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-modules', '--locked']) }),
    ]),
  }),
  'cargo-bloat': Object.freeze({
    homepage: 'https://github.com/RazrFalcon/cargo-bloat',
    darwin: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-bloat']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'cargo-bloat']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({ manager: 'cargo', args: Object.freeze(['install', 'cargo-bloat', '--locked']) }),
    ]),
  }),
  d2: Object.freeze({
    homepage: 'https://d2lang.com/tour/install/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'd2']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'd2']) }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'd2']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'Terrastruct.D2',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'd2']) }),
    ]),
  }),
});

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key];
  }
  const upper = String(key).toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function normalizePlatform(rawPlatform) {
  const p = String(rawPlatform || process.platform).trim().toLowerCase();
  if (p === 'macos' || p === 'mac' || p === 'osx' || p === 'darwin') return 'darwin';
  if (p === 'linux') return 'linux';
  if (p === 'windows' || p === 'win' || p === 'win32') return 'win32';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected darwin, linux, or win32.`);
}

function normalizeArch(rawArch) {
  const a = String(rawArch || process.arch).trim().toLowerCase();
  if (a === 'arm64' || a === 'aarch64') return 'arm64';
  if (a === 'x64' || a === 'x86_64' || a === 'amd64') return 'x64';
  throw new Error(`Unsupported architecture "${rawArch}". Expected x64 or arm64.`);
}

function getReleaseAssetForPlatform(rawPlatform = process.platform, rawArch = process.arch, options = {}) {
  let platInput = rawPlatform;
  let archInput = rawArch;
  let opts = options || {};
  if (rawPlatform && typeof rawPlatform === 'object' && !Array.isArray(rawPlatform)) {
    opts = rawPlatform;
    platInput = opts.platform || process.platform;
    archInput = opts.arch || process.arch;
  }

  const platform = normalizePlatform(platInput);
  const arch = normalizeArch(archInput);
  const key = `${platform}:${arch}`;
  const spec = Object.prototype.hasOwnProperty.call(RELEASE_TARGETS, key) ? RELEASE_TARGETS[key] : null;
  if (!spec) {
    throw new Error(`No prebuilt crew-graph release asset defined for ${platform}/${arch}`);
  }

  const rawTag = opts.tag || opts.version || null;
  let tag = 'latest';
  let version = 'latest';
  let baseReleaseUrl = `${CREW_GRAPH_REPO_URL}/releases/latest/download`;
  if (rawTag !== null && String(rawTag).trim() !== '') {
    const cleanTag = String(rawTag).trim();
    if (!SAFE_RELEASE_TAG_RE.test(cleanTag)) {
      throw new Error(`Invalid release tag "${String(rawTag)}"`);
    }
    tag = cleanTag.startsWith('v') ? cleanTag : `v${cleanTag}`;
    version = tag.slice(1);
    baseReleaseUrl = `${CREW_GRAPH_REPO_URL}/releases/download/${tag}`;
  }

  const assetName = `crew-graph-${spec.target}${spec.archiveExt}`;
  const checksumsName = 'SHA256SUMS.txt';
  const downloadUrl = `${baseReleaseUrl}/${assetName}`;
  const checksumsUrl = `${baseReleaseUrl}/${checksumsName}`;

  return Object.freeze({
    tag,
    version,
    platform,
    arch,
    target: spec.target,
    binaryName: spec.binaryName,
    assetName,
    archiveFormat: spec.archiveFormat,
    checksumsName,
    downloadUrl,
    assetUrl: downloadUrl,
    checksumsUrl,
  });
}

function parseSha256Sums(checksumsText, assetName) {
  if (typeof checksumsText !== 'string' || checksumsText.trim().length === 0) {
    throw new Error('Empty or invalid SHA256SUMS.txt content');
  }
  if (Buffer.byteLength(checksumsText, 'utf8') > MAX_CHECKSUMS_BYTES) {
    throw new Error(`Oversized SHA256SUMS.txt content (> ${MAX_CHECKSUMS_BYTES} bytes)`);
  }
  const targetAsset = String(assetName || '').trim();
  if (
    !targetAsset ||
    !SAFE_ASSET_NAME_RE.test(targetAsset) ||
    targetAsset.includes('..') ||
    targetAsset === '.'
  ) {
    throw new Error(`Invalid release asset name for SHA-256 lookup: "${String(assetName)}"`);
  }

  let matchedHash = null;
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.match(/^([a-fA-F0-9]{64})\s+\*?(\S+)$/);
    if (!parts) continue;
    const hash = parts[1].toLowerCase();
    const entryFile = parts[2].replace(/^\.\//, '');
    if (entryFile.includes('/') || entryFile.includes('\\') || entryFile.includes('..')) {
      continue;
    }
    if (entryFile === targetAsset) {
      if (matchedHash && matchedHash !== hash) {
        throw new Error(`Conflicting SHA-256 entries in SHA256SUMS.txt for ${targetAsset}`);
      }
      matchedHash = hash;
    }
  }

  if (!matchedHash) {
    throw new Error(`Missing SHA-256 entry in SHA256SUMS.txt for ${targetAsset}`);
  }
  return matchedHash;
}

function verifyBinarySha256(binaryData, expectedOrChecksums, assetName = null) {
  let buf;
  if (Buffer.isBuffer(binaryData)) {
    buf = binaryData;
  } else if (binaryData instanceof Uint8Array) {
    buf = Buffer.from(binaryData);
  } else {
    throw new Error('Invalid binary payload for SHA-256 verification: expected Buffer or Uint8Array');
  }
  if (buf.length === 0) {
    throw new Error('Refusing empty binary payload during SHA-256 verification');
  }

  let expectedHex = '';
  let resolvedAsset = typeof assetName === 'string' && assetName.trim() ? assetName.trim() : null;

  if (expectedOrChecksums && typeof expectedOrChecksums === 'object' && !Array.isArray(expectedOrChecksums)) {
    if (expectedOrChecksums.assetName && !resolvedAsset) {
      resolvedAsset = String(expectedOrChecksums.assetName).trim();
    }
    const sumsText = expectedOrChecksums.checksumsText ?? expectedOrChecksums.sha256Sums;
    if (sumsText !== undefined && sumsText !== null) {
      expectedHex = parseSha256Sums(String(sumsText), resolvedAsset);
    } else if (typeof expectedOrChecksums.expectedSha256 === 'string') {
      const candidate = expectedOrChecksums.expectedSha256.trim();
      if (!HEX_SHA256_RE.test(candidate)) {
        throw new Error('Invalid expected SHA-256 digest: expected 64 hex characters');
      }
      expectedHex = candidate.toLowerCase();
    } else {
      throw new Error('Missing expectedSha256 or checksumsText for SHA-256 verification');
    }
  } else if (typeof expectedOrChecksums === 'string') {
    const trimmed = expectedOrChecksums.trim();
    if (HEX_SHA256_RE.test(trimmed)) {
      expectedHex = trimmed.toLowerCase();
    } else if (resolvedAsset) {
      expectedHex = parseSha256Sums(expectedOrChecksums, resolvedAsset);
    } else {
      throw new Error('Invalid expected SHA-256 digest: expected 64 hex characters');
    }
  } else {
    throw new Error('Missing expected SHA-256 digest or SHA256SUMS.txt content');
  }

  const actualHex = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    const label = resolvedAsset ? ` for ${resolvedAsset}` : '';
    throw new Error(`SHA-256 verification failed${label}: expected ${expectedHex}, got ${actualHex}`);
  }

  return {
    ok: true,
    sha256: actualHex,
    bytes: buf.length,
    ...(resolvedAsset ? { assetName: resolvedAsset } : {}),
  };
}

function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nulIdx = slice.indexOf(0);
  return (nulIdx === -1 ? slice : slice.subarray(0, nulIdx)).toString('utf8').trim();
}

function extractBinaryFromTarGz(archiveBuf, binaryName, maxBinaryBytes = MAX_RELEASE_BINARY_BYTES) {
  const maxTarBytes = Math.max(maxBinaryBytes + 1024 * 1024, 4 * 1024 * 1024);
  const tarBuf = zlib.gunzipSync(archiveBuf, { maxOutputLength: maxTarBytes });
  let offset = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = (prefix ? `${prefix}/${name}` : name).replace(/\\/g, '/');
    const sizeRaw = readTarString(header, 124, 12);
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tarBuf.length) {
      throw new Error('Malformed tar archive header in crew-graph release asset');
    }

    const typeByte = header[156];
    const isRegular = typeByte === 0 || typeByte === 0x30; // '\0' or '0'
    const isSymlink = typeByte === 0x32 || typeByte === 0x31; // '2' (symlink) or '1' (hardlink)
    const segments = fullName.split('/').filter(Boolean);
    if (segments.includes('..')) {
      throw new Error(`Refusing path-traversal tar entry: ${fullName}`);
    }
    const base = segments.length > 0 ? segments[segments.length - 1] : '';
    if (base === binaryName) {
      if (isSymlink || !isRegular) {
        throw new Error(`Refusing non-regular tar entry for ${binaryName}`);
      }
      if (size === 0 || size > maxBinaryBytes) {
        throw new Error(`Refusing invalid ${binaryName} binary size (${size} bytes)`);
      }
      return Buffer.from(tarBuf.subarray(offset + 512, offset + 512 + size));
    }

    const padded = Math.ceil(size / 512) * 512;
    offset += 512 + padded;
  }

  throw new Error(`Binary "${binaryName}" not found inside .tar.gz release archive`);
}

function extractBinaryFromZip(archiveBuf, binaryName, maxBinaryBytes = MAX_RELEASE_BINARY_BYTES) {
  if (archiveBuf.length < 22) {
    throw new Error('Malformed zip archive: too small');
  }
  const minEocdOffset = Math.max(0, archiveBuf.length - 65557);
  let eocdOffset = -1;
  for (let pos = archiveBuf.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (archiveBuf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Malformed zip archive: End of Central Directory not found');
  }

  const totalEntries = archiveBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = archiveBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = archiveBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > archiveBuf.length) {
    throw new Error('Malformed zip archive: Central Directory out of bounds');
  }

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > archiveBuf.length || archiveBuf.readUInt32LE(ptr) !== 0x02014b4d) {
      throw new Error('Malformed zip archive: invalid Central Directory entry');
    }
    const method = archiveBuf.readUInt16LE(ptr + 10);
    const compSize = archiveBuf.readUInt32LE(ptr + 20);
    const uncompSize = archiveBuf.readUInt32LE(ptr + 24);
    const nameLen = archiveBuf.readUInt16LE(ptr + 28);
    const extraLen = archiveBuf.readUInt16LE(ptr + 30);
    const commentLen = archiveBuf.readUInt16LE(ptr + 32);
    const externalAttrs = archiveBuf.readUInt32LE(ptr + 38);
    const localHeaderOffset = archiveBuf.readUInt32LE(ptr + 42);

    if (ptr + 46 + nameLen + extraLen + commentLen > archiveBuf.length) {
      throw new Error('Malformed zip archive: truncated entry metadata');
    }
    const entryName = archiveBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    ptr += 46 + nameLen + extraLen + commentLen;

    const segments = entryName.split('/').filter(Boolean);
    if (segments.includes('..')) {
      throw new Error(`Refusing path-traversal zip entry: ${entryName}`);
    }
    const base = segments.length > 0 ? segments[segments.length - 1] : '';
    if (base !== binaryName || entryName.endsWith('/')) continue;

    const unixFileType = (externalAttrs >>> 16) & 0o170000;
    if (unixFileType === 0o120000) {
      throw new Error(`Refusing symlink zip entry for ${binaryName}`);
    }
    if (uncompSize === 0 || uncompSize > maxBinaryBytes) {
      throw new Error(`Refusing invalid ${binaryName} binary size (${uncompSize} bytes)`);
    }
    if (localHeaderOffset + 30 > archiveBuf.length || archiveBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Malformed zip archive: invalid Local File Header');
    }
    const localNameLen = archiveBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archiveBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > archiveBuf.length) {
      throw new Error('Malformed zip archive: compressed data out of bounds');
    }
    const rawData = archiveBuf.subarray(dataStart, dataEnd);
    let extracted;
    if (method === 0) {
      extracted = Buffer.from(rawData);
    } else if (method === 8) {
      extracted = zlib.inflateRawSync(rawData, { maxOutputLength: maxBinaryBytes });
    } else {
      throw new Error(`Unsupported zip compression method ${method} for ${binaryName}`);
    }
    if (extracted.length !== uncompSize) {
      throw new Error(`Zip size mismatch for ${binaryName}: expected ${uncompSize}, got ${extracted.length}`);
    }
    return extracted;
  }

  throw new Error(`Binary "${binaryName}" not found inside .zip release archive`);
}

function extractReleaseBinary(assetBuffer, releaseAsset, options = {}) {
  if (!Buffer.isBuffer(assetBuffer) || assetBuffer.length === 0) {
    throw new Error('Invalid or empty release asset buffer');
  }
  const maxBinaryBytes = Number(options.maxBinaryBytes) > 0 ? Number(options.maxBinaryBytes) : MAX_RELEASE_BINARY_BYTES;
  const assetName = String((releaseAsset && releaseAsset.assetName) || '');
  const binaryName = String((releaseAsset && releaseAsset.binaryName) || 'crew-graph');

  if (assetName.endsWith('.tar.gz') || assetName.endsWith('.tgz')) {
    return extractBinaryFromTarGz(assetBuffer, binaryName, maxBinaryBytes);
  }
  if (assetName.endsWith('.zip')) {
    return extractBinaryFromZip(assetBuffer, binaryName, maxBinaryBytes);
  }
  if (assetBuffer.length > maxBinaryBytes) {
    throw new Error(`Refusing oversized release binary (${assetBuffer.length} > ${maxBinaryBytes} bytes)`);
  }
  return Buffer.from(assetBuffer);
}

function validateReleaseHttpsUrl(rawUrl, allowedHosts = ALLOWED_RELEASE_HOST_SET) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`Invalid release download URL: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS release URL: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing release URL containing embedded credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new Error(`Refusing untrusted release host "${host}"`);
  }
  return parsed;
}

function fetchHttpsBufferAsync(rawUrl, options = {}) {
  if (options.enclave === true) {
    return Promise.reject(new Error('Refusing network release download in --enclave offline mode'));
  }
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_RELEASE_ARCHIVE_BYTES;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_HTTPS_TIMEOUT_MS;
  const maxRedirects = Number.isInteger(options.maxRedirects) ? options.maxRedirects : MAX_RELEASE_REDIRECTS;
  const allowedHosts = options.allowedHosts instanceof Set
    ? options.allowedHosts
    : (Array.isArray(options.allowedHosts) ? new Set(options.allowedHosts.map((h) => String(h).toLowerCase())) : ALLOWED_RELEASE_HOST_SET);
  const httpsGet = options.httpsGetFn || https.get;

  return new Promise((resolve, reject) => {
    const step = (targetUrl, redirectsRemaining) => {
      let parsedUrl;
      try {
        parsedUrl = validateReleaseHttpsUrl(targetUrl, allowedHosts);
      } catch (err) {
        reject(err);
        return;
      }

      let settled = false;
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const finishOk = (buf) => {
        if (settled) return;
        settled = true;
        resolve(buf);
      };

      const req = httpsGet(
        parsedUrl,
        {
          headers: {
            'User-Agent': 'propellerhead-install-tools',
            Accept: 'application/octet-stream, text/plain, */*',
          },
          rejectUnauthorized: true,
          timeout: timeoutMs,
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          if (status >= 300 && status < 400) {
            res.resume();
            if (redirectsRemaining <= 0) {
              finishErr(new Error(`Redirect error: exceeded maximum ${maxRedirects} redirects`));
              return;
            }
            const location = res.headers && res.headers.location;
            if (typeof location !== 'string' || !location.trim()) {
              finishErr(new Error(`Redirect error: HTTP ${status} missing Location header`));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(location, parsedUrl).toString();
              validateReleaseHttpsUrl(nextUrl, allowedHosts);
            } catch (redirectErr) {
              finishErr(new Error(`Redirect error: ${redirectErr.message}`));
              return;
            }
            step(nextUrl, redirectsRemaining - 1);
            return;
          }

          if (status !== 200) {
            res.resume();
            finishErr(new Error(`HTTPS release download failed with HTTP ${status} for ${parsedUrl.pathname}`));
            return;
          }

          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              req.destroy();
              finishErr(new Error(`Release download exceeded ${maxBytes} bytes limit`));
              return;
            }
            chunks.push(buf);
          });
          res.on('error', (err) => {
            finishErr(new Error(`TLS/HTTPS stream error: ${err.message}`));
          });
          res.on('end', () => {
            finishOk(Buffer.concat(chunks, total));
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`HTTPS download timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        finishErr(new Error(`TLS/HTTPS request error: ${err.message}`));
      });
    };

    step(rawUrl, maxRedirects);
  });
}

function fetchHttpsBufferSync(rawUrl, options = {}) {
  if (options.enclave === true) {
    throw new Error('Refusing network release download in --enclave offline mode');
  }
  validateReleaseHttpsUrl(rawUrl);
  if (typeof options.fetchBufferFn === 'function') {
    const out = options.fetchBufferFn(rawUrl, options);
    if (!Buffer.isBuffer(out)) {
      throw new Error('Custom fetchBufferFn must return a Buffer');
    }
    return out;
  }

  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_RELEASE_ARCHIVE_BYTES;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_HTTPS_TIMEOUT_MS;
  const scrubbed = scrubChildEnv(options.env || process.env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const workerCode = [
    'const mod = require(process.argv[1]);',
    'mod.fetchHttpsBufferAsync(process.argv[2], {',
    '  maxBytes: Number(process.argv[3]),',
    '  timeoutMs: Number(process.argv[4]),',
    '}).then((buf) => {',
    '  process.stdout.write(buf);',
    '}).catch((err) => {',
    '  process.stderr.write(String((err && err.message) || err));',
    '  process.exit(1);',
    '});',
  ].join(' ');

  const res = spawnSync(
    process.execPath,
    ['-e', workerCode, __filename, String(rawUrl), String(maxBytes), String(timeoutMs)],
    {
      env: scrubbed,
      timeout: timeoutMs + 3000,
      maxBuffer: maxBytes + 65536,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (!res || res.error || res.status !== 0) {
    const detail = res && res.error
      ? res.error.message
      : String((res && res.stderr ? res.stderr.toString('utf8') : '') || '').trim();
    throw new Error(detail || 'HTTPS release download failed');
  }
  return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
}

function placeCrewGraphBinary(sourceOrBuffer, env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const installDir = resolveCrewGraphInstallDir(env);
  const binName = platform === 'win32' ? 'crew-graph.exe' : 'crew-graph';
  const destPath = path.join(installDir, binName);

  assertNoAncestorSymlinks(destPath, 'crew-graph destination');
  assertNotSymlinkIfExists(installDir, 'crew-graph install dir');
  assertNotSymlinkIfExists(destPath, 'crew-graph binary');
  fs.mkdirSync(installDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(destPath, 'crew-graph destination');

  if (Buffer.isBuffer(sourceOrBuffer)) {
    if (sourceOrBuffer.length === 0 || sourceOrBuffer.length > MAX_RELEASE_BINARY_BYTES) {
      throw new Error(
        `Refusing invalid crew-graph binary size (${sourceOrBuffer.length} bytes; limit ${MAX_RELEASE_BINARY_BYTES})`
      );
    }
    writeAtomicNoFollow(destPath, sourceOrBuffer, 'crew-graph binary', 0o755);
  } else if (typeof sourceOrBuffer === 'string' && sourceOrBuffer.trim()) {
    copyFileSafe(sourceOrBuffer, destPath, 'crew-graph binary', null, 0o755);
  } else {
    throw new Error('Invalid crew-graph binary source');
  }

  return destPath;
}

function installCrewGraphFromCargo(options = {}) {
  if (isEnclaveBlocked(options.env || process.env, Boolean(options.enclave))) {
    throw new Error('Refusing network cargo git install in --enclave offline mode');
  }
  const platform = normalizePlatform(options.platform || process.platform);
  const rootDir = path.resolve(options.rootDir || ROOT);
  const env = scrubChildEnv(options.env || process.env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 180000);

  const cargoBin =
    options.cargoBinary ||
    findExecutable('cargo', env, { platform, includeDefaultDirs: options.includeDefaultDirs });
  if (!cargoBin) {
    throw new Error('cargo executable not found on PATH');
  }

  const cargoArgs = options.force
    ? ['install', '--git', CREW_GRAPH_GIT_URL, '--locked', '--force', 'crew-graph']
    : ['install', '--git', CREW_GRAPH_GIT_URL, '--locked', 'crew-graph'];
  const inv = resolveWindowsSafeInvocation(cargoBin, cargoArgs, env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });

  if (typeof options.spawnFn === 'function') {
    const res = options.spawnFn(inv.binary, inv.args, {
      cwd: rootDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    if (!res || res.error || res.status !== 0) {
      const msg = res && res.error
        ? res.error.message
        : String((res && (res.stderr || res.stdout)) || `cargo install exited ${res ? res.status : -1}`).trim();
      throw new Error(msg.slice(0, 400));
    }
  } else {
    const cliRes = runSafeCli(inv.binary, inv.args, {
      cwd: rootDir,
      env,
      enclave: false,
      extraStrip: EXTRA_PM_SCRUB_KEYS,
      timeoutMs,
      resolvePath: false,
    });
    if (!cliRes.ok) {
      const msg = String(cliRes.error || cliRes.stderr || cliRes.stdout || `cargo install exited ${cliRes.status}`).trim();
      throw new Error(msg.slice(0, 400));
    }
  }

  const installedPath =
    detectToolBinary('crew-graph', env, { platform, includeDefaultDirs: options.includeDefaultDirs }) ||
    path.join(
      getEnvCaseInsensitive(env, 'HOME') || getEnvCaseInsensitive(env, 'USERPROFILE') || getHomeDir(env),
      '.cargo',
      'bin',
      platform === 'win32' ? 'crew-graph.exe' : 'crew-graph'
    );

  return {
    ok: true,
    method: 'cargo-git',
    installedPath,
  };
}

function installCrewGraphFromRelease(options = {}) {
  if (isEnclaveBlocked(options.env || process.env, Boolean(options.enclave))) {
    throw new Error('Refusing network release download in --enclave offline mode');
  }
  const platform = normalizePlatform(options.platform || process.platform);
  const arch = normalizeArch(options.arch || process.arch);
  const env = scrubChildEnv(options.env || process.env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const timeoutMs = Math.max(5000, Number(options.timeoutMs) || DEFAULT_HTTPS_TIMEOUT_MS);

  // Fail closed on symlinked destination before touching the network
  const installDir = resolveCrewGraphInstallDir(env);
  const releaseAsset = getReleaseAssetForPlatform(platform, arch, {
    tag: options.tag,
    version: options.version,
    rootDir: options.rootDir || ROOT,
  });
  const destCandidate = path.join(installDir, releaseAsset.binaryName);
  assertNoAncestorSymlinks(destCandidate, 'crew-graph destination');
  assertNotSymlinkIfExists(destCandidate, 'crew-graph binary');

  const checksumsBuf = fetchHttpsBufferSync(releaseAsset.checksumsUrl, {
    env,
    enclave: false,
    maxBytes: MAX_CHECKSUMS_BYTES,
    timeoutMs,
    fetchBufferFn: options.fetchBufferFn,
  });
  const checksumsText = checksumsBuf.toString('utf8');

  const archiveBuf = fetchHttpsBufferSync(releaseAsset.downloadUrl, {
    env,
    enclave: false,
    maxBytes: MAX_RELEASE_ARCHIVE_BYTES,
    timeoutMs,
    fetchBufferFn: options.fetchBufferFn,
  });

  const verification = verifyBinarySha256(archiveBuf, checksumsText, releaseAsset.assetName);
  const binaryBuf = extractReleaseBinary(archiveBuf, releaseAsset);
  const destPath = placeCrewGraphBinary(binaryBuf, env, { platform });

  return {
    ok: true,
    method: 'github-release',
    installedPath: destPath,
    sha256: verification.sha256,
    assetName: releaseAsset.assetName,
  };
}

function filterWindowsPathext(pathextEnv) {
  if (typeof pathextEnv !== 'string' || pathextEnv.trim().length === 0) {
    return [...ALLOWED_WIN_PATHEXT];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of pathextEnv.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (!ext || seen.has(ext)) continue;
    if (ALLOWED_WIN_PATHEXT_SET.has(ext)) {
      seen.add(ext);
      filtered.push(ext);
    }
  }
  return filtered.length > 0 ? filtered : [...ALLOWED_WIN_PATHEXT];
}

function findExecutable(binName, env = process.env, options = {}) {
  if (
    typeof binName !== 'string' ||
    binName.trim().length === 0 ||
    !SAFE_BIN_NAME_RE.test(binName) ||
    binName.includes('..')
  ) {
    throw new Error(`Invalid executable name: "${String(binName)}"`);
  }

  const platform = normalizePlatform(options.platform || process.platform);
  const isWin = platform === 'win32';
  const safeEnv = env || {};
  const home =
    getEnvCaseInsensitive(safeEnv, 'HOME') ||
    getEnvCaseInsensitive(safeEnv, 'USERPROFILE') ||
    getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = String(getEnvCaseInsensitive(safeEnv, 'PATH') || '')
    .split(pathSep)
    .filter((d) => {
      if (!d) return false;
      return isWin ? (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(d) || path.posix.isAbsolute(d)) : path.posix.isAbsolute(d);
    });

  const linuxbrewBin = path.posix.join('/', 'home', 'linuxbrew', '.linuxbrew', 'bin');
  const extraDirs = options.includeDefaultDirs === false
    ? []
    : (isWin
      ? [
        path.join(home, 'scoop', 'shims'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, '.local', 'bin'),
      ]
      : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        linuxbrewBin,
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.npm-global', 'bin'),
      ]);

  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? filterWindowsPathext(getEnvCaseInsensitive(safeEnv, 'PATHEXT')) : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext}` : binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const detected = {};
  for (const [mgr, bins] of Object.entries(PACKAGE_MANAGER_BINARIES)) {
    for (const bin of bins) {
      const found = findExecutable(bin, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
      });
      if (found) {
        detected[mgr] = found;
        break;
      }
    }
  }
  return detected;
}

function isAstGrepSgBinary(candidatePath, env, options = {}) {
  if (POSIX_SYSTEM_SG_PATHS.has(candidatePath)) {
    return false;
  }
  const platform = normalizePlatform(options.platform || process.platform);
  if (platform !== process.platform) {
    return true;
  }
  const spawnFn = options.spawnFn || spawnSync;
  const scrubbed = scrubChildEnv(env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const res = spawnFn(candidatePath, ['--version'], {
    env: scrubbed,
    encoding: 'utf8',
    timeout: 2000,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!res || res.error || res.status !== 0) return false;
  const output = `${res.stdout || ''}\n${res.stderr || ''}`;
  return /\bast-grep\b/i.test(output);
}

function detectCrewGraphManagedBinary(env = process.env, options = {}) {
  const safeEnv = env || {};
  const hasExplicitCrewDir = getEnvCaseInsensitive(safeEnv, 'CREW_CONFIG_DIR') !== undefined;
  const hasExplicitXdg = getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME') !== undefined;
  if (options.includeDefaultDirs === false && !hasExplicitXdg && !hasExplicitCrewDir) {
    return null;
  }
  const platform = normalizePlatform(options.platform || process.platform);
  const binNames = platform === 'win32'
    ? ['crew-graph.exe', 'crew-graph']
    : ['crew-graph'];

  const candidateDirs = [];
  try {
    candidateDirs.push(resolveCrewGraphInstallDir(safeEnv));
  } catch {
    return null;
  }

  const rawXdg = getEnvCaseInsensitive(safeEnv, 'XDG_CONFIG_HOME');
  if (typeof rawXdg === 'string' && rawXdg.trim() !== '' && !CONTROL_CHAR_RE.test(rawXdg)) {
    candidateDirs.push(path.resolve(rawXdg.trim(), 'propellerhead', 'bin'));
  }

  for (const dir of candidateDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isRegularExecutableNoSymlink(candidate, path.dirname(dir))) {
        return candidate;
      }
    }
  }
  return null;
}

function detectToolBinary(toolId, env = process.env, options = {}) {
  const spec = TOOL_CATALOG[toolId];
  if (!spec) return null;
  const platform = normalizePlatform(options.platform || process.platform);
  for (const bin of spec.binaries) {
    const found = findExecutable(bin, env, options);
    if (!found) continue;
    if (toolId === 'ast-grep' && bin === 'sg' && platform !== 'win32') {
      if (!isAstGrepSgBinary(found, env, options)) continue;
    }
    return found;
  }
  if (toolId === 'crew-graph') {
    return detectCrewGraphManagedBinary(env, options);
  }
  return null;
}

function selectTargetTools({ tools = [], categories = [] } = {}) {
  const allIds = Object.keys(TOOL_CATALOG);

  const wantedCats = new Set();
  for (const rawCat of categories) {
    const cat = String(rawCat || '').trim().toLowerCase();
    if (!VALID_CATEGORIES.has(cat)) {
      throw new Error(`Unknown category "${rawCat}". Valid categories: graph, rust, diagram, all`);
    }
    wantedCats.add(cat);
  }

  if (tools.length > 0) {
    const normalizedTools = tools.map((id) => String(id || '').trim().toLowerCase());
    const unknown = normalizedTools.filter((id) => !Object.prototype.hasOwnProperty.call(TOOL_CATALOG, id));
    if (unknown.length > 0) {
      throw new Error(`Unknown tool ID(s): ${unknown.join(', ')}. Valid IDs: ${allIds.join(', ')}`);
    }
    const unique = [...new Set(normalizedTools)];
    if (wantedCats.size > 0 && !wantedCats.has('all')) {
      return unique.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
    }
    return unique;
  }

  if (wantedCats.size === 0 || wantedCats.has('all')) {
    return allIds;
  }
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function resolveCrewGraphInstallCommand({
  platform = process.platform,
  arch = process.arch,
  managers = {},
  enclave = false,
  rootDir = ROOT,
  tag = undefined,
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = TOOL_INSTALL_RECIPES['crew-graph'];
  const resolvedRoot = path.resolve(rootDir || ROOT);

  if (enclave) {
    return {
      manager: null,
      installMethod: null,
      enclaveBlocked: true,
      binary: null,
      args: [],
      display: null,
      note: 'Refusing network release download or cargo git install for crew-graph in --enclave offline mode.',
      homepage: recipe.homepage,
      suggestedManagers: ['cargo'],
    };
  }

  try {
    const asset = getReleaseAssetForPlatform(plat, arch, { rootDir: resolvedRoot, tag });
    return {
      manager: 'github-release',
      installMethod: 'github-release',
      binary: asset.downloadUrl,
      args: [asset.checksumsUrl],
      display: `https download ${asset.assetName} (SHA-256 verified via ${asset.checksumsName})`,
      note: null,
      homepage: recipe.homepage,
      releaseAsset: asset,
    };
  } catch (err) {
    if (managers.cargo) {
      const cargoArgs = ['install', '--git', CREW_GRAPH_GIT_URL, '--locked', 'crew-graph'];
      return {
        manager: 'cargo',
        installMethod: 'cargo-git',
        binary: managers.cargo,
        args: cargoArgs,
        display: `${path.basename(managers.cargo)} ${cargoArgs.join(' ')}`,
        note: null,
        homepage: recipe.homepage,
      };
    }
    return {
      manager: null,
      installMethod: null,
      binary: null,
      args: [],
      display: null,
      note: `${err.message}. Install Rust/cargo or download manually: ${recipe.homepage}`,
      homepage: recipe.homepage,
      suggestedManagers: ['cargo'],
    };
  }
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  arch = process.arch,
  managers = {},
  noSudo = false,
  enclave = false,
  rootDir = ROOT,
  tag = undefined,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
} = {}) {
  const plat = normalizePlatform(platform);
  if (toolId === 'crew-graph') {
    return resolveCrewGraphInstallCommand({
      platform: plat,
      arch,
      managers,
      enclave,
      rootDir,
      tag,
    });
  }

  const recipe = Object.prototype.hasOwnProperty.call(TOOL_INSTALL_RECIPES, toolId)
    ? TOOL_INSTALL_RECIPES[toolId]
    : null;
  if (!recipe) return null;

  if (enclave) {
    return {
      manager: null,
      binary: null,
      args: [],
      display: null,
      enclaveBlocked: true,
      note: `Refusing network package-manager install for ${toolId} in --enclave offline mode.`,
      homepage: recipe.homepage,
      suggestedManagers: [...new Set((recipe[plat] || []).map((s) => s.manager))],
    };
  }

  const strategies = recipe[plat] || [];
  for (const strat of strategies) {
    const mgrBin = managers[strat.manager];
    if (!mgrBin) continue;

    if (strat.needsRoot && plat === 'linux' && !isRoot) {
      if (noSudo || !managers.sudo) continue;
      return {
        manager: strat.manager,
        binary: managers.sudo,
        args: [mgrBin, ...strat.args],
        display: `sudo ${path.basename(mgrBin)} ${strat.args.join(' ')}`,
        note: strat.note || null,
        homepage: recipe.homepage,
      };
    }

    return {
      manager: strat.manager,
      binary: mgrBin,
      args: [...strat.args],
      display: `${path.basename(mgrBin)} ${strat.args.join(' ')}`,
      note: strat.note || null,
      homepage: recipe.homepage,
    };
  }

  return {
    manager: null,
    binary: null,
    args: [],
    display: null,
    note: `No supported package manager found on PATH for ${toolId} on ${plat}. Install manually: ${recipe.homepage}`,
    homepage: recipe.homepage,
    suggestedManagers: [...new Set(strategies.map((s) => s.manager))],
  };
}

function resolveWindowsSafeInvocation(binary, args, env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  if (platform !== 'win32' || typeof binary !== 'string') {
    return { binary, args };
  }
  const cleaned = binary.replace(/(?<![.\s])[.\s]+$/, '');
  const lower = cleaned.toLowerCase();
  if (lower.endsWith('.ps1')) {
    throw new Error('Refusing direct .ps1 execution without safe pwsh launcher');
  }
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) {
    return { binary, args };
  }

  // Prefer sibling .ps1 executed directly by pwsh/powershell (avoid cmd.exe shim parsing)
  const siblingPs1 = `${cleaned.slice(0, -4)}.ps1`;
  let siblingStat = null;
  try {
    siblingStat = fs.lstatSync(siblingPs1);
  } catch {
    siblingStat = null;
  }
  if (!siblingStat) {
    throw new Error(
      `Refusing direct Windows .cmd/.bat shim execution without a verified sibling .ps1 script: ${binary}`
    );
  }
  assertNoAncestorSymlinks(siblingPs1, 'sibling .ps1 script');
  if (siblingStat.isSymbolicLink() || !siblingStat.isFile()) {
    throw new Error(`Refusing unsafe sibling .ps1 script: ${siblingPs1}`);
  }
  const pwsh =
    findExecutable('pwsh', env, { platform, includeDefaultDirs: options.includeDefaultDirs }) ||
    findExecutable('powershell', env, { platform, includeDefaultDirs: options.includeDefaultDirs });
  if (!pwsh) {
    throw new Error('Refusing Windows .ps1 execution: neither pwsh nor powershell found on PATH');
  }
  return {
    binary: pwsh,
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, ...args],
  };
}

function buildInstallPlan(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const arch = options.arch || process.arch;
  const upgrade = Boolean(options.upgrade);
  const enclave = isEnclaveBlocked(env, Boolean(options.enclave));
  const rootDir = options.rootDir || ROOT;
  const globalOwner = readGlobalGraphOwner({ env, crewConfigDir: options.crewConfigDir });
  const explicitCrewGraphRequested =
    Array.isArray(options.tools) &&
    options.tools.some((t) => String(t || '').trim().toLowerCase() === 'crew-graph');

  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolBinary(id, env, { platform, includeDefaultDirs: options.includeDefaultDirs });
    const installedVersion =
      installedPath && id === 'crew-graph' && !options.skipVersionProbe
        ? getCrewGraphVersion(installedPath, { env, spawnFn: options.versionSpawnFn })
        : null;
    const minVersion = spec.minVersion || null;
    const outdated = Boolean(
      installedVersion && minVersion && compareSemver(installedVersion, minVersion) < 0
    );
    const upgradeHint = outdated
      ? (globalOwner.ownedByFlashmob
          ? FLASHMOB_UPGRADE_COMMAND
          : 'node scripts/install-tools.js --tools crew-graph --upgrade')
      : null;

    if (id === 'crew-graph' && globalOwner.ownedByFlashmob && !explicitCrewGraphRequested) {
      return {
        id,
        category: spec.category,
        binaries: [...spec.binaries],
        installed: Boolean(installedPath),
        installedPath: installedPath || null,
        installedVersion,
        minVersion,
        outdated,
        upgradeHint,
        action: 'managed-by-crew-flashmob',
        managedBy: FLASHMOB_OWNER,
        ownedByFlashmob: true,
        manager: null,
        installMethod: null,
        enclaveBlocked: false,
        binary: null,
        args: [],
        command: null,
        note: `Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json). Manage via CrewFlashMob (\`crew-flashmob graph status\` / \`crew-flashmob graph refresh\` / \`${FLASHMOB_UPGRADE_COMMAND}\`), or pass \`--tools crew-graph\` to install explicitly.`,
        homepage: CREW_GRAPH_REPO_URL,
        suggestedManagers: [],
      };
    }

    const plan = resolveInstallCommand(id, {
      platform,
      arch,
      managers,
      noSudo,
      enclave,
      rootDir,
      tag: options.tag,
      isRoot,
    });
    const wantsUpgrade = Boolean(installedPath && upgrade);
    const effectiveArgs = plan
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? [...plan.args.slice(0, -1), '--force', plan.args[plan.args.length - 1]]
          : [...plan.args])
      : [];
    const effectiveCommand = plan && plan.display
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? `${path.basename(plan.binary)} ${effectiveArgs.join(' ')}`
          : plan.display)
      : null;

    let action;
    if (installedPath && !wantsUpgrade) {
      action = 'already-installed';
    } else if (wantsUpgrade && enclave) {
      action = 'blocked-enclave';
    } else if (plan && plan.binary) {
      action = wantsUpgrade ? 'upgrade' : 'install';
    } else {
      action = 'manual-required';
    }

    return {
      id,
      category: spec.category,
      binaries: [...spec.binaries],
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      installedVersion,
      minVersion,
      outdated,
      upgradeHint,
      action,
      ...(id === 'crew-graph'
        ? {
            managedBy: globalOwner.ownedByFlashmob ? FLASHMOB_OWNER : null,
            ownedByFlashmob: globalOwner.ownedByFlashmob,
          }
        : {}),
      manager: plan ? plan.manager : null,
      installMethod: plan && plan.installMethod ? plan.installMethod : null,
      enclaveBlocked: Boolean(plan && plan.enclaveBlocked),
      binary: plan ? plan.binary : null,
      args: effectiveArgs,
      command: effectiveCommand,
      note: plan ? plan.note : null,
      homepage: plan ? plan.homepage : null,
      suggestedManagers: (plan && plan.suggestedManagers) || [],
    };
  });

  return {
    schema: SCHEMA_VERSION,
    platform,
    enclave,
    graphOwner: globalOwner.owner || null,
    ownedByFlashmob: globalOwner.ownedByFlashmob,
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed).length,
    managedByOwner: items.filter((i) => i.action === 'managed-by-crew-flashmob').length,
    toInstall: items.filter((i) => i.action === 'install').length,
    toUpgrade: items.filter((i) => i.action === 'upgrade').length,
    outdatedCount: items.filter((i) => i.outdated).length,
    manualRequired: items.filter((i) => i.action === 'manual-required').length,
    items,
  };
}

function executeInstallPlan(plan, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const enclave = isEnclaveBlocked(
    options.env || process.env,
    options.enclave !== undefined ? Boolean(options.enclave) : Boolean(plan && plan.enclave)
  );
  const env = scrubChildEnv(options.env || process.env, null, { extraStrip: EXTRA_PM_SCRUB_KEYS });
  const spawnFn = options.spawnFn || spawnSync;
  const failFast = Boolean(options.failFast);
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 300000);
  const rootDir = options.rootDir || ROOT;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const results = [];
  for (const item of plan.items) {
    if (item.action === 'managed-by-crew-flashmob') {
      const rec = { ...item, status: 'skipped-managed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'already-installed') {
      const rec = { ...item, status: 'skipped-installed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'blocked-enclave') {
      if (dryRun) {
        const rec = { ...item, status: 'blocked-enclave', ok: true };
        results.push(rec);
        if (onProgress) onProgress(rec);
        continue;
      }
      const rec = {
        ...item,
        status: 'failed',
        ok: false,
        exitCode: 1,
        error: item.note || 'Refusing network upgrade in --enclave offline mode',
      };
      results.push(rec);
      if (onProgress) onProgress(rec);
      if (failFast) break;
      continue;
    }
    if (!dryRun && (item.enclaveBlocked || (enclave && item.manager === 'github-release'))) {
      const rec = {
        ...item,
        status: 'failed',
        ok: false,
        exitCode: 1,
        error: item.note || 'Refusing network release download in --enclave offline mode',
      };
      results.push(rec);
      if (onProgress) onProgress(rec);
      if (failFast) break;
      continue;
    }
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: item.action === 'upgrade' ? 'would-upgrade' : 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }

    if (item.id === 'crew-graph' && (item.installMethod === 'cargo-git' || item.installMethod === 'github-release' || item.manager === 'github-release')) {
      try {
        const isUpgrade = item.action === 'upgrade';
        const installed = item.installMethod === 'cargo-git'
          ? installCrewGraphFromCargo({
              platform: plan.platform,
              rootDir,
              env,
              enclave,
              force: isUpgrade,
              cargoBinary: item.binary,
              timeoutMs,
              includeDefaultDirs: options.includeDefaultDirs,
              inheritStdio: options.inheritStdio,
              spawnFn: options.spawnFn,
            })
          : installCrewGraphFromRelease({
              platform: plan.platform,
              arch: options.arch || process.arch,
              rootDir,
              env,
              enclave,
              tag: options.tag,
              timeoutMs,
              fetchBufferFn: options.fetchBufferFn,
            });
        const rec = {
          ...item,
          installed: true,
          installedPath: installed.installedPath,
          status: isUpgrade ? 'upgraded' : 'installed',
          ok: true,
          exitCode: 0,
          error: null,
        };
        results.push(rec);
        if (onProgress) onProgress(rec);
      } catch (err) {
        const rec = {
          ...item,
          status: 'failed',
          ok: false,
          exitCode: 1,
          error: String((err && err.message) || err).slice(0, 400),
        };
        results.push(rec);
        if (onProgress) onProgress(rec);
        if (failFast) break;
      }
      continue;
    }

    const inv = resolveWindowsSafeInvocation(item.binary, item.args, env, {
      platform: plan.platform,
      includeDefaultDirs: options.includeDefaultDirs,
    });
    const res = spawnFn(inv.binary, inv.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const ok = Boolean(res) && !res.error && res.status === 0;
    const rec = {
      ...item,
      status: ok ? (item.action === 'upgrade' ? 'upgraded' : 'installed') : 'failed',
      ok,
      exitCode: res && typeof res.status === 'number' ? res.status : -1,
      error: res && res.error
        ? res.error.message
        : (!ok ? String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 400) : null),
    };
    results.push(rec);
    if (onProgress) onProgress(rec);
    if (!ok && failFast) break;
  }

  const installedCount = results.filter((r) => r.status === 'installed').length;
  const upgradedCount = results.filter((r) => r.status === 'upgraded').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;
  const managedCount = results.filter((r) => r.status === 'skipped-managed').length;
  return {
    schema: SCHEMA_VERSION,
    platform: plan.platform,
    dryRun,
    enclave,
    graphOwner: plan.graphOwner || null,
    ownedByFlashmob: Boolean(plan.ownedByFlashmob),
    managers: plan.managers,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      managedByOwner: managedCount,
      installed: installedCount,
      upgraded: upgradedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      wouldUpgrade: results.filter((r) => r.status === 'would-upgrade').length,
      outdated: Number(plan.outdatedCount || 0),
      failed: failedCount,
      manualRequired: manualCount,
    },
    results,
  };
}

function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (next === undefined || String(next).startsWith('-')) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

function parseCsvFlagValues(raw, flagName) {
  const parts = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return parts;
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    checkOnly: false,
    upgrade: false,
    json: false,
    noSudo: false,
    enclave: false,
    failFast: false,
    help: false,
    platform: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--upgrade') {
      opts.upgrade = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--no-sudo') {
      opts.noSudo = true;
    } else if (a === '--enclave') {
      opts.enclave = true;
    } else if (a === '--fail-fast') {
      opts.failFast = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--platform') {
      opts.platform = readFlagValue(argv, i, '--platform');
      i += 1;
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length).trim();
      if (!val) throw new Error('Missing value for --platform');
      opts.platform = val;
    } else if (a === '--category' || a === '--categories') {
      opts.categories.push(...parseCsvFlagValues(readFlagValue(argv, i, a), a));
      i += 1;
    } else if (a.startsWith('--category=') || a.startsWith('--categories=')) {
      const flag = a.slice(0, a.indexOf('='));
      const val = a.slice(a.indexOf('=') + 1);
      opts.categories.push(...parseCsvFlagValues(val, flag));
    } else if (a === '--tool' || a === '--tools') {
      opts.tools.push(...parseCsvFlagValues(readFlagValue(argv, i, a), a));
      i += 1;
    } else if (a.startsWith('--tool=') || a.startsWith('--tools=')) {
      const flag = a.slice(0, a.indexOf('='));
      const val = a.slice(a.indexOf('=') + 1);
      opts.tools.push(...parseCsvFlagValues(val, flag));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function getUsageText() {
  return [
    'PropellerHead Cross-Platform Local Tooling Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    '  --dry-run                       Preview exact install plan without installing anything',
    '  --check, --list                 Show installed vs. missing status for all 7 tools',
    '  --upgrade                       Re-install/upgrade already-installed tools (e.g., crew-graph via release/cargo --force)',
    '  --category <list>               Filter by category: graph,rust,diagram,all',
    '  --tools <id[,id...]>            Install specific tool IDs only (comma-separated)',
    '  --platform <darwin|linux|win32> Override OS target for --dry-run inspection',
    '  --no-sudo                       Skip Linux root package managers (use user-space managers only)',
    '  --enclave                       Enforce offline enclave mode (refuse network release downloads)',
    '  --fail-fast                     Stop on first install failure (default: continue remaining tools)',
    '  --json                          Output machine-readable JSON summary',
    '  -h, --help                      Show this help text',
    '',
    'Supported tools (7):',
    `  ${Object.keys(TOOL_CATALOG).join(', ')}`,
    '',
    'Note: PropellerHead NEVER silently installs tools during runs; this script is strictly opt-in.',
  ].join('\n');
}

function formatReportJson(report) {
  const bodyBudget = MAX_JSON_BYTES - 1; // reserve 1 byte for trailing '\n'
  const pretty = JSON.stringify(report, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= bodyBudget) {
    return pretty;
  }
  const compact = JSON.stringify(report);
  if (Buffer.byteLength(compact, 'utf8') <= bodyBudget) {
    return compact;
  }
  const trimmed = {
    schema: report.schema,
    platform: report.platform,
    dryRun: report.dryRun,
    enclave: Boolean(report.enclave),
    graphOwner: report.graphOwner || null,
    ownedByFlashmob: Boolean(report.ownedByFlashmob),
    managers: report.managers,
    summary: report.summary,
    results: (report.results || []).map((r) => ({
      id: r.id,
      category: r.category,
      action: r.action,
      status: r.status,
      ok: r.ok,
      manager: r.manager,
      command: r.command,
    })),
  };
  let out = JSON.stringify(trimmed);
  let omitted = 0;
  while (Buffer.byteLength(out, 'utf8') > bodyBudget && trimmed.results.length > 0) {
    trimmed.results.pop();
    omitted += 1;
    trimmed.truncated = true;
    trimmed.omitted = omitted;
    out = JSON.stringify(trimmed);
  }
  return out;
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const stdout = (io && io.stdout) || process.stdout;
  const stderr = (io && io.stderr) || process.stderr;

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    return 1;
  }

  if (opts.help) {
    stdout.write(`${getUsageText()}\n`);
    return 0;
  }

  let plan;
  try {
    const requestedPlatform = opts.platform ? normalizePlatform(opts.platform) : normalizePlatform(process.platform);
    const hostPlatform = normalizePlatform(process.platform);
    if (opts.platform && requestedPlatform !== hostPlatform && !opts.dryRun) {
      throw new Error(
        `Cross-platform override --platform=${requestedPlatform} is only allowed with --dry-run, --check, or --list`
      );
    }
    plan = buildInstallPlan({
      platform: requestedPlatform,
      categories: opts.categories,
      tools: opts.tools,
      noSudo: opts.noSudo,
      upgrade: opts.upgrade,
      enclave: opts.enclave,
    });
  } catch (err) {
    if (opts.json) {
      stderr.write(`${JSON.stringify({ ok: false, schema: SCHEMA_VERSION, error: err.message })}\n`);
    } else {
      stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    }
    return 1;
  }

  if (!opts.json) {
    stdout.write(
      `PropellerHead Tooling Installer (${plan.platform}) — detected package managers: ${plan.managers.join(', ') || 'none'}\n`
    );
  }

  let report;
  try {
    report = executeInstallPlan(plan, {
      dryRun: opts.dryRun,
      enclave: opts.enclave,
      failFast: opts.failFast,
      inheritStdio: !opts.json && !opts.dryRun,
      onProgress: (rec) => {
        if (opts.json) return;
        const verSuffix = rec.installedVersion
          ? ` (v${rec.installedVersion}${rec.outdated ? `, OUTDATED < v${rec.minVersion}; run \`${rec.upgradeHint || FLASHMOB_UPGRADE_COMMAND}\`` : ''})`
          : '';
        if (rec.status === 'skipped-managed') {
          stdout.write(`  [managed] ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) owned by ${rec.managedBy || 'crew-flashmob'}${verSuffix} (manage via \`crew-flashmob graph refresh\` / \`${FLASHMOB_UPGRADE_COMMAND}\`)\n`);
        } else if (rec.status === 'skipped-installed') {
          stdout.write(`  [ok]      ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) already installed at ${rec.installedPath}${verSuffix}\n`);
        } else if (rec.status === 'would-install' || rec.status === 'would-upgrade') {
          stdout.write(`  [plan]    ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) -> ${rec.command}\n`);
        } else if (rec.status === 'blocked-enclave') {
          stdout.write(`  [enclave] ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.note}\n`);
        } else if (rec.status === 'installed' || rec.status === 'upgraded') {
          stdout.write(`  [added]   ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.status} via ${rec.manager}\n`);
        } else if (rec.status === 'manual-required') {
          stdout.write(`  [manual]  ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.note}\n`);
        } else {
          stdout.write(`  [failed]  ${rec.id.padEnd(19)} (${rec.category.padEnd(7)}) ${rec.command || 'blocked'} -> ${rec.error || `exit ${rec.exitCode}`}\n`);
        }
      },
    });
  } catch (err) {
    if (opts.json) {
      stderr.write(`${JSON.stringify({ ok: false, schema: SCHEMA_VERSION, error: err.message })}\n`);
    } else {
      stderr.write(`[propellerhead-install-tools] ${err.message}\n`);
    }
    return 1;
  }

  if (opts.json) {
    stdout.write(`${formatReportJson(report)}\n`);
  } else {
    const s = report.summary;
    stdout.write('\n');
    stdout.write(
      `Summary: total=${s.total} installed=${s.alreadyInstalled + s.installed} `
      + (opts.dryRun ? `wouldInstall=${s.wouldInstall} ` : `newlyInstalled=${s.installed} failed=${s.failed} `)
      + `manualRequired=${s.manualRequired}\n`
    );
    if (!opts.dryRun && s.installed > 0) {
      const hint = plan.platform === 'win32'
        ? 'Ensure %CREW_CONFIG_DIR%\\bin, %XDG_CONFIG_HOME%\\crew\\bin, %USERPROFILE%\\.cargo\\bin, %USERPROFILE%\\AppData\\Roaming\\npm, and %USERPROFILE%\\scoop\\shims are on PATH.'
        : 'Ensure ~/.config/crew/bin, ~/.local/bin, and ~/.cargo/bin are on PATH, then run `npm run check:tools` to verify.';
      stdout.write(`Tip: ${hint}\n`);
    }
  }

  if (!opts.dryRun && report.summary.failed > 0) {
    return 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  SCHEMA_VERSION,
  MIN_CREW_GRAPH_VERSION,
  MAX_JSON_BYTES,
  MAX_RELEASE_BINARY_BYTES,
  ALLOWED_RELEASE_HOSTS,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  ALLOWED_WIN_PATHEXT,
  SCRUBBED_ENV_KEYS,
  EXTRA_PM_SCRUB_KEYS,
  resolveCrewGraphInstallDir,
  getReleaseAssetForPlatform,
  parseSha256Sums,
  verifyBinarySha256,
  extractReleaseBinary,
  fetchHttpsBufferAsync,
  fetchHttpsBufferSync,
  placeCrewGraphBinary,
  installCrewGraphFromCargo,
  installCrewGraphFromRelease,
  filterWindowsPathext,
  scrubChildEnv,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  normalizePlatform,
  normalizeArch,
  selectTargetTools,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  formatReportJson,
  parseCliArgs,
  runCli,
};
