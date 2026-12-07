'use strict';

// Zero-dependency filesystem safety primitives: symlink-refusal, bounded O_NOFOLLOW reads,
// strict JSON object parsing, atomic exclusive-temp writes with fsync + cleanup, and safe copies.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
const DEFAULT_MAX_COPY_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_WALK_DEPTH = 64;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_LINE_LENGTH = 4096;
const DEFAULT_SCAN_TIMEOUT_MS = 15000;
const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'composer.lock',
  'gemfile.lock',
  'poetry.lock',
  'bun.lock',
  'bun.lockb',
  'pipfile.lock',
  'flake.lock',
]);

function dirInodeKey(stat) {
  if (!stat || typeof stat !== 'object') return null;
  if (!Number.isFinite(stat.ino) || stat.ino <= 0) return null;
  const dev = Number.isFinite(stat.dev) ? stat.dev : 0;
  return `${dev}:${stat.ino}`;
}

function isLockfilePath(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  return LOCKFILE_BASENAMES.has(base);
}

function isMinifiedFilename(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  return (
    base.endsWith('.min.js') ||
    base.endsWith('.min.mjs') ||
    base.endsWith('.min.cjs') ||
    base.endsWith('.min.css') ||
    base.endsWith('.bundle.js') ||
    base.endsWith('.chunk.js') ||
    base.endsWith('-min.js')
  );
}

function isBinaryBuffer(buf, sampleBytes = 8192) {
  if (!Buffer.isBuffer(buf)) return false;
  const limit = Math.min(buf.length, sampleBytes);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0x00) return true;
  }
  return false;
}

function isMinifiedText(text, maxLineLength = DEFAULT_MAX_LINE_LENGTH) {
  if (typeof text !== 'string' || text.length < 2048) return false;
  const limit = Math.min(text.length, 65536);
  let curLine = 0;
  let maxLine = 0;
  let lines = 1;
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) {
      if (curLine > maxLine) maxLine = curLine;
      curLine = 0;
      lines += 1;
    } else {
      curLine += 1;
    }
  }
  if (curLine > maxLine) maxLine = curLine;
  if (maxLine > maxLineLength) return true;
  return lines >= 1 && limit / lines > 500;
}

function createDeadline(timeoutMs = DEFAULT_SCAN_TIMEOUT_MS) {
  const ms =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(120000, Math.max(1, Math.floor(Number(timeoutMs))))
      : DEFAULT_SCAN_TIMEOUT_MS;
  const deadlineMs = Date.now() + ms;
  return {
    timeoutMs: ms,
    deadlineMs,
    isExpired: () => Date.now() >= deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - Date.now()),
  };
}

function assertNotSymlinkIfExists(targetPath, label = 'path') {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`Invalid ${label} path`);
  }
  const resolved = path.resolve(targetPath);
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink ${label}: ${resolved}`);
  }
  return st;
}

function isWithinStopDir(resolvedTarget, resolvedStop) {
  const rel = path.relative(resolvedStop, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkAncestorNode(current, resolvedTarget, label) {
  if (process.platform === 'darwin' && current !== resolvedTarget && DARWIN_SYSTEM_SYMLINKS.has(current)) {
    return true;
  }
  let st;
  try {
    st = fs.lstatSync(current);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink ${label}: ${current}`);
  }
  if (current !== resolvedTarget && !st.isDirectory()) {
    throw new Error(`Refusing non-directory ${label} ancestor: ${current}`);
  }
  return true;
}

function assertNoAncestorSymlinks(targetPath, label = 'path', stopDir = null) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`Invalid ${label} path`);
  }
  const resolvedTarget = path.resolve(targetPath);
  const resolvedStop = typeof stopDir === 'string' && stopDir.trim() ? path.resolve(stopDir) : null;

  if (resolvedStop && isWithinStopDir(resolvedTarget, resolvedStop)) {
    if (!checkAncestorNode(resolvedStop, resolvedTarget, label)) return;
    const rel = path.relative(resolvedStop, resolvedTarget);
    if (!rel) return;
    let current = resolvedStop;
    for (const part of rel.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (!checkAncestorNode(current, resolvedTarget, label)) return;
    }
    return;
  }

  const root = path.parse(resolvedTarget).root;
  const tail = resolvedTarget.slice(root.length);
  const parts = tail.split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!checkAncestorNode(current, resolvedTarget, label)) return;
  }
}

function assertNoSymlinksInTree(rootPath, label = 'tree', options = {}) {
  const resolved = path.resolve(rootPath);
  const rootStat = assertNotSymlinkIfExists(resolved, label);
  if (!rootStat) return null;
  if (!rootStat.isDirectory()) return rootStat;

  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_WALK_DEPTH;
  const maxEntries =
    Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : 100000;

  const visitedDirs = new Set();
  const rootKey = dirInodeKey(rootStat);
  if (rootKey) visitedDirs.add(rootKey);

  const stack = [{ dir: resolved, depth: 0 }];
  let seenEntries = 0;
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) {
      throw new Error(`Refusing excessive directory depth (>${maxDepth}) in ${label}: ${dir}`);
    }
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      seenEntries += 1;
      if (seenEntries > maxEntries) {
        throw new Error(`Refusing excessive entry count (>${maxEntries}) in ${label}: ${dir}`);
      }
      const child = path.join(dir, entry);
      const st = fs.lstatSync(child);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in ${label}: ${child}`);
      }
      if (st.isDirectory()) {
        if (depth + 1 > maxDepth) {
          throw new Error(`Refusing excessive directory depth (>${maxDepth}) in ${label}: ${child}`);
        }
        const key = dirInodeKey(st);
        if (key && visitedDirs.has(key)) continue;
        if (key) visitedDirs.add(key);
        stack.push({ dir: child, depth: depth + 1 });
      }
    }
  }
  return rootStat;
}

function readRegularFileBytesBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes for ${label}: ${maxBytes}`);
  }
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);

  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlinked or non-file ${label}: ${resolved}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Refusing oversized ${label} (${st.size} > ${maxBytes} bytes): ${resolved}`);
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, flags);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refusing non-regular file ${label}: ${resolved}`);
    }
    if (fst.size > maxBytes) {
      throw new Error(`Refusing oversized ${label} (${fst.size} > ${maxBytes} bytes): ${resolved}`);
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(65536, Math.max(1, maxBytes + 1));
    while (true) {
      const toRead = Math.min(chunkSize, maxBytes - total + 1);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`Refusing oversized ${label} (exceeds ${maxBytes} bytes): ${resolved}`);
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

function readRegularFileBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  return readRegularFileBytesBounded(filePath, maxBytes, label, stopDir).toString('utf8');
}

function parseJsonPlainObject(raw, label = 'JSON') {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid ${label}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: expected JSON plain object`);
  }
  return parsed;
}

function writeAllSync(fd, buf, label) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error(`Short write while writing ${label}`);
    }
    offset += written;
  }
}

function writeAtomicNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlinkIfExists(resolved, label);

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, mode);
    writeAllSync(fd, buf, label);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    assertNotSymlinkIfExists(resolved, label);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try {
      if (fs.lstatSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function appendLineNoFollow(filePath, line, label = 'log', mode = 0o600, stopDir = null) {
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  assertNotSymlinkIfExists(resolved, label);

  const text = String(line).endsWith('\n') ? String(line) : `${String(line)}\n`;
  const buf = Buffer.from(text, 'utf8');
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_APPEND |
    fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW || 0);

  const fd = fs.openSync(resolved, flags, mode);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refusing non-regular file ${label}: ${resolved}`);
    }
    writeAllSync(fd, buf, label);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function copyTreeSafe(srcPath, destPath, label = 'tree', stopDir = null) {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  assertNoAncestorSymlinks(resolvedDest, label, stopDir);
  const srcStat = assertNoSymlinksInTree(resolvedSrc, `${label} source`);
  if (!srcStat) {
    throw new Error(`Missing ${label} source: ${resolvedSrc}`);
  }
  assertNoSymlinksInTree(resolvedDest, label);
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  fs.cpSync(resolvedSrc, resolvedDest, { recursive: true, force: true, dereference: false });
}

function copyFileSafe(srcPath, destPath, label = 'file', stopDir = null, mode = 0o644) {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  assertNoAncestorSymlinks(resolvedDest, label, stopDir);
  assertNotSymlinkIfExists(resolvedSrc, `${label} source`);
  assertNotSymlinkIfExists(resolvedDest, label);
  const buf = readRegularFileBytesBounded(resolvedSrc, DEFAULT_MAX_COPY_FILE_BYTES, `${label} source`);
  writeAtomicNoFollow(resolvedDest, buf, label, mode, stopDir);
}

module.exports = {
  DARWIN_SYSTEM_SYMLINKS,
  DEFAULT_MAX_COPY_FILE_BYTES,
  DEFAULT_MAX_WALK_DEPTH,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_LINE_LENGTH,
  DEFAULT_SCAN_TIMEOUT_MS,
  LOCKFILE_BASENAMES,
  dirInodeKey,
  isLockfilePath,
  isMinifiedFilename,
  isBinaryBuffer,
  isMinifiedText,
  createDeadline,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBytesBounded,
  readRegularFileBounded,
  parseJsonPlainObject,
  writeAtomicNoFollow,
  appendLineNoFollow,
  copyTreeSafe,
  copyFileSafe,
};
