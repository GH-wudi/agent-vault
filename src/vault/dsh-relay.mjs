import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config.mjs';
import { sanitizeId } from '../utils/markdown.mjs';

const FORBIDDEN_TOP_ENTRIES = new Set([
  '.credentials.yaml',
  '.anonymous-user-id',
  'profiles',
  'dsh-runtimes',
]);

function isForbiddenSegment(name) {
  return FORBIDDEN_TOP_ENTRIES.has(String(name || '').toLowerCase());
}

function assertSafePathSegment(segment, label) {
  const val = String(segment || '').trim();
  if (
    !val ||
    val === '.' ||
    val === '..' ||
    val.includes('/') ||
    val.includes('\\') ||
    val.includes('..') ||
    isForbiddenSegment(val)
  ) {
    throw new Error(`Invalid ${label}: "${segment}"`);
  }
  return val;
}

function assertInsideBase(baseDir, targetPath, label) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal detected for ${label}: "${targetPath}"`);
  }
  return resolvedTarget;
}

function collectRelativeFiles(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  let latestMtimeMs = 0;

  for (const entry of entries) {
    if (isForbiddenSegment(entry.name)) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const sub = collectRelativeFiles(rootDir, fullPath, acc);
      if (sub.latestMtimeMs > latestMtimeMs) {
        latestMtimeMs = sub.latestMtimeMs;
      }
    } else if (entry.isFile()) {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs > latestMtimeMs) {
        latestMtimeMs = stat.mtimeMs;
      }
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      acc.push(rel);
    }
  }

  acc.sort();
  return { files: acc, latestMtimeMs };
}

function findProjcachePath(dshRoot, sessionId) {
  const candidates = [
    path.join(dshRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`),
    path.join(dshRoot, 'session_projcache', 'sessions', `${sessionId}.json`),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function resolveRestoreProjcachePath(dshRoot, sessionId) {
  const storagesDir = path.join(dshRoot, 'storages');
  if (fs.existsSync(storagesDir) || !fs.existsSync(path.join(dshRoot, 'session_projcache'))) {
    return path.join(dshRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  }
  return path.join(dshRoot, 'session_projcache', 'sessions', `${sessionId}.json`);
}

/**
 * List available DSH sessions under `<dshDir>/sessions/<workspaceSlug>/<sessionId>/`.
 * Strictly ignores `.credentials.yaml`, `.anonymous-user-id`, `profiles/`, and `dsh-runtimes/`.
 */
export function listDshSessions(dshDir = '~/.dsh') {
  const root = path.resolve(expandHome(dshDir || '~/.dsh'));
  const sessionsRoot = path.join(root, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return [];
  }

  const results = [];
  const workspaceEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  for (const wsEntry of workspaceEntries) {
    if (!wsEntry.isDirectory() || isForbiddenSegment(wsEntry.name)) continue;
    const workspaceSlug = wsEntry.name;
    const wsPath = path.join(sessionsRoot, workspaceSlug);
    const sessionEntries = fs.readdirSync(wsPath, { withFileTypes: true });

    for (const sessEntry of sessionEntries) {
      if (!sessEntry.isDirectory() || isForbiddenSegment(sessEntry.name)) continue;
      const sessionId = sessEntry.name;
      const sessionDir = path.join(wsPath, sessionId);
      const dirStat = fs.statSync(sessionDir);
      const { files, latestMtimeMs } = collectRelativeFiles(sessionDir);
      const mtimeMs = Math.max(dirStat.mtimeMs, latestMtimeMs);

      results.push({
        id: sessionId,
        workspaceSlug,
        dir: sessionDir,
        files,
        mtime: new Date(mtimeMs).toISOString(),
      });
    }
  }

  results.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  return results;
}

/**
 * Check whether a native DSH process appears to be running on this machine.
 */
export function checkDshRunning() {
  try {
    if (process.platform === 'win32') {
      const output = execFileSync(
        'tasklist',
        ['/FI', 'IMAGENAME eq dsh.exe', '/FO', 'CSV', '/NH'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 4000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ).trim();

      const lines = output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('"dsh.exe"'));

      if (lines.length > 0) {
        return {
          running: true,
          details: `Found ${lines.length} running dsh.exe process(es).`,
        };
      }
      return {
        running: false,
        details: 'No dsh.exe process detected.',
      };
    }

    const output = execFileSync('pgrep', ['-x', 'dsh'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (output) {
      return {
        running: true,
        details: `Found running dsh PID(s): ${output.replace(/\s+/g, ', ')}`,
      };
    }
    return {
      running: false,
      details: 'No dsh process detected.',
    };
  } catch (err) {
    // pgrep exits 1 when no process matches.
    if (process.platform !== 'win32' && err?.status === 1) {
      return { running: false, details: 'No dsh process detected.' };
    }
    return {
      running: false,
      details: `Process check fallback (${err?.message || 'unavailable'}).`,
    };
  }
}

/**
 * Pack a single DSH session and its optional projcache metadata into `<vaultDir>/dsh-relay/<id>/`.
 */
export function packDshSession(dshDir, sessionId, vaultDir) {
  const needle = String(sessionId || '').trim();
  if (!needle) {
    throw new Error('DSH session ID or prefix is required.');
  }

  const dshRoot = path.resolve(expandHome(dshDir || '~/.dsh'));
  const resolvedVault = path.resolve(expandHome(vaultDir));
  const sessions = listDshSessions(dshRoot);

  let match = sessions.find((s) => s.id === needle || sanitizeId(s.id) === sanitizeId(needle));
  if (!match) {
    const prefixMatches = sessions.filter((s) => s.id.startsWith(needle));
    if (prefixMatches.length === 0) {
      throw new Error(`DSH session "${needle}" not found in "${dshRoot}".`);
    }
    if (prefixMatches.length > 1) {
      throw new Error(
        `Ambiguous DSH session prefix "${needle}" matched ${prefixMatches.length} sessions.`,
      );
    }
    match = prefixMatches[0];
  }

  assertSafePathSegment(match.id, 'sessionId');
  assertSafePathSegment(match.workspaceSlug, 'workspaceSlug');

  const bundleDir = path.join(resolvedVault, 'dsh-relay', sanitizeId(match.id));
  const bundleSessionDir = path.join(bundleDir, 'session');
  fs.mkdirSync(bundleSessionDir, { recursive: true });

  const filesCopied = [];
  const copiedSessionFiles = [];
  for (const relFile of match.files) {
    const segs = relFile.split('/');
    if (segs.some((seg) => seg === '..' || isForbiddenSegment(seg))) {
      continue;
    }
    const srcFile = assertInsideBase(match.dir, path.join(match.dir, ...segs), 'source session file');
    const dstFile = assertInsideBase(
      bundleSessionDir,
      path.join(bundleSessionDir, ...segs),
      'bundle session file',
    );
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    copiedSessionFiles.push(relFile);
    filesCopied.push(`session/${relFile}`);
  }

  let projcacheRelPath = null;
  const projcacheSrc = findProjcachePath(dshRoot, match.id);
  if (projcacheSrc) {
    projcacheRelPath = `projcache/${match.id}.json`;
    const projcacheDst = path.join(bundleDir, 'projcache', `${match.id}.json`);
    fs.mkdirSync(path.dirname(projcacheDst), { recursive: true });
    fs.copyFileSync(projcacheSrc, projcacheDst);
    filesCopied.push(projcacheRelPath);
  }

  const manifest = {
    version: 1,
    sessionId: match.id,
    workspaceSlug: match.workspaceSlug,
    packedAt: new Date().toISOString(),
    sourceMachine: os.hostname(),
    sessionFiles: copiedSessionFiles,
    projcacheFile: projcacheRelPath,
  };
  fs.writeFileSync(path.join(bundleDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  filesCopied.push('manifest.json');

  return {
    sessionId: match.id,
    bundleDir,
    filesCopied,
  };
}

function findRelayBundleDir(vaultDir, sessionId) {
  const relayRoot = path.join(vaultDir, 'dsh-relay');
  if (!fs.existsSync(relayRoot)) {
    throw new Error(`No dsh-relay directory found in vault "${vaultDir}".`);
  }

  const needle = String(sessionId || '').trim();
  const directDir = path.join(relayRoot, sanitizeId(needle));
  if (fs.existsSync(path.join(directDir, 'manifest.json'))) {
    return directDir;
  }

  const candidates = [];
  for (const entry of fs.readdirSync(relayRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidateDir = path.join(relayRoot, entry.name);
    const manifestPath = path.join(candidateDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.sessionId === needle) {
        return candidateDir;
      }
      if (String(manifest.sessionId || '').startsWith(needle) || entry.name.startsWith(needle)) {
        candidates.push({ dir: candidateDir, sessionId: manifest.sessionId });
      }
    } catch {
      continue;
    }
  }

  if (candidates.length === 1) {
    return candidates[0].dir;
  }
  if (candidates.length > 1) {
    throw new Error(
      `Ambiguous relay session prefix "${needle}" matched ${candidates.length} bundles.`,
    );
  }
  throw new Error(`DSH relay bundle for "${needle}" not found in "${relayRoot}".`);
}

/**
 * Unpack a packed DSH session bundle from `<vaultDir>/dsh-relay/` into `<dshDir>/sessions/`.
 */
export function unpackDshSession(
  vaultDir,
  sessionId,
  dshDir = '~/.dsh',
  { targetWorkspaceSlug, force = false } = {},
) {
  const needle = String(sessionId || '').trim();
  if (!needle) {
    throw new Error('DSH session ID or prefix is required.');
  }

  const proc = checkDshRunning();
  if (proc.running && !force) {
    throw new Error(
      `Refusing to unpack DSH session while DSH is running (${proc.details}). Close DSH first or pass force/ --force.`,
    );
  }

  const resolvedVault = path.resolve(expandHome(vaultDir));
  const dshRoot = path.resolve(expandHome(dshDir || '~/.dsh'));
  const bundleDir = findRelayBundleDir(resolvedVault, needle);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));

  const safeSessionId = assertSafePathSegment(manifest.sessionId, 'manifest.sessionId');
  const safeSlug = assertSafePathSegment(
    targetWorkspaceSlug || manifest.workspaceSlug,
    'targetWorkspaceSlug',
  );

  const sessionsBase = path.join(dshRoot, 'sessions');
  const targetDir = assertInsideBase(
    sessionsBase,
    path.join(sessionsBase, safeSlug, safeSessionId),
    'target DSH session directory',
  );
  fs.mkdirSync(targetDir, { recursive: true });

  const bundleSessionDir = path.join(bundleDir, 'session');
  if (!fs.existsSync(bundleSessionDir)) {
    throw new Error(`Relay bundle "${bundleDir}" is missing its session/ directory.`);
  }

  const filesRestored = [];
  const { files: bundleFiles } = collectRelativeFiles(bundleSessionDir);
  for (const relFile of bundleFiles) {
    const segs = relFile.split('/');
    if (segs.some((seg) => seg === '..' || isForbiddenSegment(seg))) {
      continue;
    }
    const srcFile = assertInsideBase(
      bundleSessionDir,
      path.join(bundleSessionDir, ...segs),
      'bundle file',
    );
    const dstFile = assertInsideBase(targetDir, path.join(targetDir, ...segs), 'restored session file');
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    filesRestored.push(dstFile);
  }

  if (manifest.projcacheFile) {
    const projSrc = assertInsideBase(
      bundleDir,
      path.join(bundleDir, ...String(manifest.projcacheFile).split('/')),
      'bundle projcache file',
    );
    if (fs.existsSync(projSrc)) {
      const projDst = resolveRestoreProjcachePath(dshRoot, safeSessionId);
      fs.mkdirSync(path.dirname(projDst), { recursive: true });
      fs.copyFileSync(projSrc, projDst);
      filesRestored.push(projDst);
    }
  }

  return {
    sessionId: safeSessionId,
    targetDir,
    filesRestored,
  };
}
