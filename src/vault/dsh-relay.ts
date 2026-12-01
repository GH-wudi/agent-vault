/**
 * SessionDock DSH 原生会话安全中转模块 (DSH Native Session Relay with Optional E2EE)
 *
 * 功能与安全边界（v0.2.0）：
 * 1. `checkDshRunning()`：Windows 下对 `tasklist` CSV 输出执行大小写不敏感匹配
 *    （`l.toLowerCase().startsWith('"dsh.exe"')`），区分 `running` 与 `uncertain`；
 *    当检测结果不确定（`uncertain: true`）时，`unpackDshSession()` 默认拒绝覆盖，除非显式传入 `force: true`；
 * 2. `packDshSession()`：严格屏蔽 `.credentials.yaml`、`.anonymous-user-id`、`profiles/`、`dsh-runtimes/`；
 *    - 口令解析优先级：显式 `passphrase` 参数 -> 配置的 `passphraseEnv`（默认 `SESSION_DOCK_RELAY_KEY`）
 *      -> 向后兼容旧版 `AGENT_VAULT_RELAY_KEY`；
 *    - 提供口令时将整个会话包打包并经 Zstd 压缩后，通过 Node 26 原生 Argon2id + AES-256-GCM 加密写入
 *      `<vaultDir>/relay/dsh/<safeId>.enc.json`（格式 `'session-dock-e2ee-v1'`）；
 *    - 若未提供口令，则先清理陈旧的 `<vaultDir>/relay/dsh/<safeId>/session` 再写入明文包，并返回安全告警；
 * 3. `unpackDshSession()`：自动探测 `.enc.json`（同时无缝解密新版 `'session-dock-e2ee-v1'` 与旧版
 *    `'agent-vault-e2ee-v1'`）、`relay/dsh/<id>/`（明文 v2）与旧版 `dsh-relay/<id>/`（明文 v1）；
 *    全路径均经 `assertSafePathSegment` 与 `assertInsideBase` 防穿越校验；
 *    仅调用一次 `checkDshRunning()` 并在返回值中附带 `dshProcess`；
 * 4. `cleanDshRelay()`：支持按会话 ID/前缀清理或 `--all` 清理整个中转目录（含旧版 `dsh-relay/`）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { expandHome } from '../config.ts';
import type { EncryptedEnvelope } from '../types.ts';
import {
  decryptBuffer,
  encryptBuffer,
  type EncryptOptions,
  isEncryptedEnvelope,
} from '../utils/crypto.ts';
import {
  assertInsideBase,
  assertSafePathSegment,
  atomicWriteFileSync,
} from '../utils/fs.ts';
import { sanitizeId } from '../utils/markdown.ts';

/** 绝不允许进入中转包的 DSH 敏感文件或运行时目录 */
const FORBIDDEN_TOP_ENTRIES = new Set([
  '.credentials.yaml',
  '.anonymous-user-id',
  'profiles',
  'dsh-runtimes',
]);

const DEFAULT_PASSPHRASE_ENV = 'SESSION_DOCK_RELAY_KEY';
const LEGACY_PASSPHRASE_ENV = 'AGENT_VAULT_RELAY_KEY';

/** `listDshSessions()` 返回的单条本地 DSH 会话信息 */
export interface DshLocalSessionInfo {
  id: string;
  workspaceSlug: string;
  dir: string;
  files: string[];
  mtime: string;
}

/** `checkDshRunning()` 返回的进程探测状态 */
export interface DshProcessStatus {
  running: boolean;
  uncertain: boolean;
  details: string;
}

/** 中转包清单结构 */
export interface DshRelayManifest {
  version: 1 | 2;
  sessionId: string;
  workspaceSlug: string;
  packedAt: string;
  sourceMachine: string;
  sessionFiles: string[];
  projcacheFile: string | null;
}

/** 加密包内部的明文 JSON 载荷结构 */
interface EncryptedRelayPayload {
  version: 2;
  manifest: DshRelayManifest;
  /** `relPath -> base64` 映射 */
  sessionFiles: Record<string, string>;
  /** 可选 projcache 文件的 base64 内容 */
  projcacheBase64?: string;
}

/** `packDshSession()` 可选项 */
export interface PackDshOptions {
  /** 显式加密口令（优先级高于环境变量） */
  passphrase?: string;
  /** 读取加密口令的环境变量名，默认 `SESSION_DOCK_RELAY_KEY`（回退 `AGENT_VAULT_RELAY_KEY`） */
  passphraseEnv?: string;
  /** 可选 Argon2id 参数覆写（例如单元测试中降低内存开销以提速） */
  kdfParams?: Pick<EncryptOptions, 'memory' | 'passes' | 'parallelism'>;
}

/** `packDshSession()` 返回结果 */
export interface PackDshResult {
  sessionId: string;
  encrypted: boolean;
  bundlePath: string;
  bundleDir: string;
  filesCopied: string[];
  warnings: string[];
}

/** `unpackDshSession()` 可选项 */
export interface UnpackDshOptions {
  targetWorkspaceSlug?: string;
  force?: boolean;
  passphrase?: string;
  passphraseEnv?: string;
}

/** `unpackDshSession()` 返回结果 */
export interface UnpackDshResult {
  sessionId: string;
  targetDir: string;
  filesRestored: string[];
  encrypted: boolean;
  dshProcess: DshProcessStatus;
}

/** `cleanDshRelay()` 可选项 */
export interface CleanDshRelayOptions {
  sessionId?: string;
  all?: boolean;
}

/** `cleanDshRelay()` 返回结果 */
export interface CleanDshRelayResult {
  removed: string[];
  count: number;
}

/** 已识别的 Vault 中转包定位描述 */
export interface LocatedRelayBundle {
  kind: 'encrypted' | 'plaintext' | 'legacy-plaintext';
  sessionId: string;
  targetPath: string;
}

function isForbiddenSegment(name: string): boolean {
  return FORBIDDEN_TOP_ENTRIES.has(String(name || '').toLowerCase());
}

function assertSafeDshSegment(segment: string, label: string): string {
  const safe = assertSafePathSegment(segment, label);
  if (safe.includes('..') || isForbiddenSegment(safe)) {
    throw new Error(`Invalid ${label}: "${segment}"`);
  }
  return safe;
}

function collectRelativeFiles(
  rootDir: string,
  currentDir: string = rootDir,
  acc: string[] = [],
): { files: string[]; latestMtimeMs: number } {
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

function findProjcachePath(dshRoot: string, sessionId: string): string | null {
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

function resolveRestoreProjcachePath(dshRoot: string, sessionId: string): string {
  const storagesDir = path.join(dshRoot, 'storages');
  if (fs.existsSync(storagesDir) || !fs.existsSync(path.join(dshRoot, 'session_projcache'))) {
    return path.join(dshRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  }
  return path.join(dshRoot, 'session_projcache', 'sessions', `${sessionId}.json`);
}

/**
 * 按优先级解析加密口令：
 * 1. 调用方显式传入的 `options.passphrase`（允许传入 `""` 主动选择明文模式）；
 * 2. 配置指定的环境变量（默认 `SESSION_DOCK_RELAY_KEY`）；
 * 3. 向后兼容旧版 `AGENT_VAULT_RELAY_KEY` 环境变量。
 */
function resolvePassphrase(options?: { passphrase?: string; passphraseEnv?: string }): string {
  if (typeof options?.passphrase === 'string') {
    return options.passphrase;
  }
  const envName = options?.passphraseEnv?.trim() || DEFAULT_PASSPHRASE_ENV;
  const primary = process.env[envName];
  if (typeof primary === 'string' && primary.length > 0) {
    return primary;
  }
  const legacy = process.env[LEGACY_PASSPHRASE_ENV];
  if (typeof legacy === 'string' && legacy.length > 0) {
    return legacy;
  }
  return '';
}

/**
 * 列出 `<dshDir>/sessions/<workspaceSlug>/<sessionId>/` 下的可用 DSH 原生会话。
 * 严格跳过 `.credentials.yaml`、`.anonymous-user-id`、`profiles/` 和 `dsh-runtimes/`。
 */
export function listDshSessions(dshDir: string = '~/.dsh'): DshLocalSessionInfo[] {
  const root = path.resolve(expandHome(dshDir || '~/.dsh'));
  const sessionsRoot = path.join(root, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return [];
  }

  const results: DshLocalSessionInfo[] = [];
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
 * 检测本机是否正在运行原生 DSH 进程。
 * - Windows 使用 `tasklist /FI "IMAGENAME eq dsh.exe" /FO CSV /NH` 并执行大小写不敏感匹配；
 * - POSIX 使用 `pgrep -x dsh`；
 * - 当探测工具异常或超时时返回 `{ running: false, uncertain: true, details }`，供调用方安全拒写。
 */
export function checkDshRunning(): DshProcessStatus {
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
        .filter((l) => l.toLowerCase().startsWith('"dsh.exe"'));

      if (lines.length > 0) {
        return {
          running: true,
          uncertain: false,
          details: `Found ${lines.length} running dsh.exe process(es).`,
        };
      }
      return {
        running: false,
        uncertain: false,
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
        uncertain: false,
        details: `Found running dsh PID(s): ${output.replace(/\s+/g, ', ')}`,
      };
    }
    return {
      running: false,
      uncertain: false,
      details: 'No dsh process detected.',
    };
  } catch (err) {
    const e = err as { status?: number; message?: string };
    // pgrep 返回状态码 1 代表明确未匹配到进程
    if (process.platform !== 'win32' && e?.status === 1) {
      return {
        running: false,
        uncertain: false,
        details: 'No dsh process detected.',
      };
    }
    return {
      running: false,
      uncertain: true,
      details: `Process check uncertain (${e?.message || 'unavailable'}).`,
    };
  }
}

/**
 * 打包指定 DSH 原生会话（及可选 `session_projcache`）至 SessionDock 仓库：
 * - 若提供了口令（`options.passphrase`、`SESSION_DOCK_RELAY_KEY` 或旧版 `AGENT_VAULT_RELAY_KEY`），
 *   执行 Zstd 压缩 + Argon2id/AES-256-GCM 加密，写入 `<vaultDir>/relay/dsh/<safeId>.enc.json`；
 * - 若未提供口令，则先清理陈旧 `<vaultDir>/relay/dsh/<safeId>/session` 再写出明文包并附带安全警告。
 */
export function packDshSession(
  dshDir: string,
  sessionId: string,
  vaultDir: string,
  options: PackDshOptions = {},
): PackDshResult {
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
    match = prefixMatches[0]!;
  }

  assertSafeDshSegment(match.id, 'sessionId');
  assertSafeDshSegment(match.workspaceSlug, 'workspaceSlug');

  const safeId = sanitizeId(match.id);
  const relayRoot = path.join(resolvedVault, 'relay', 'dsh');
  fs.mkdirSync(relayRoot, { recursive: true });

  const projcacheSrc = findProjcachePath(dshRoot, match.id);
  const projcacheRelPath = projcacheSrc ? `projcache/${match.id}.json` : null;
  const passphrase = resolvePassphrase(options);

  // 加密模式：收集全部字节至内存载荷 -> Zstd 压缩 -> Argon2id + AES-256-GCM 加密信封
  if (passphrase.length > 0) {
    const copiedSessionFiles: string[] = [];
    const filesCopied: string[] = [];
    const sessionFilesPayload: Record<string, string> = {};

    for (const relFile of match.files) {
      const segs = relFile.split('/');
      if (segs.some((seg) => seg === '..' || isForbiddenSegment(seg))) {
        continue;
      }
      const srcFile = assertInsideBase(match.dir, path.join(match.dir, ...segs));
      const buf = fs.readFileSync(srcFile);
      sessionFilesPayload[relFile] = buf.toString('base64');
      copiedSessionFiles.push(relFile);
      filesCopied.push(`session/${relFile}`);
    }

    let projcacheBase64: string | undefined;
    if (projcacheSrc && projcacheRelPath) {
      projcacheBase64 = fs.readFileSync(projcacheSrc).toString('base64');
      filesCopied.push(projcacheRelPath);
    }

    const manifest: DshRelayManifest = {
      version: 2,
      sessionId: match.id,
      workspaceSlug: match.workspaceSlug,
      packedAt: new Date().toISOString(),
      sourceMachine: os.hostname(),
      sessionFiles: copiedSessionFiles,
      projcacheFile: projcacheRelPath,
    };
    filesCopied.push('manifest.json');

    const payload: EncryptedRelayPayload = {
      version: 2,
      manifest,
      sessionFiles: sessionFilesPayload,
      ...(projcacheBase64 !== undefined ? { projcacheBase64 } : {}),
    };

    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    const envelope = encryptBuffer(compressed, passphrase, {
      ...options.kdfParams,
      aad: `dsh-relay:${match.id}`,
    });

    const encPath = assertInsideBase(relayRoot, path.join(relayRoot, `${safeId}.enc.json`));
    atomicWriteFileSync(encPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');

    // 若同 ID 曾存在旧明文目录，安全清理以免明文敏感会话残留
    const stalePlainDir = path.join(relayRoot, safeId);
    if (fs.existsSync(stalePlainDir)) {
      fs.rmSync(stalePlainDir, { recursive: true, force: true });
    }

    return {
      sessionId: match.id,
      encrypted: true,
      bundlePath: encPath,
      bundleDir: relayRoot,
      filesCopied,
      warnings: [],
    };
  }

  // 明文模式：先清理陈旧 session/ 目录及加密包，防止残留过期文件
  const bundleDir = assertInsideBase(relayRoot, path.join(relayRoot, safeId));
  const bundleSessionDir = path.join(bundleDir, 'session');
  if (fs.existsSync(bundleSessionDir)) {
    fs.rmSync(bundleSessionDir, { recursive: true, force: true });
  }
  fs.mkdirSync(bundleSessionDir, { recursive: true });

  const staleEncPath = path.join(relayRoot, `${safeId}.enc.json`);
  if (fs.existsSync(staleEncPath)) {
    fs.rmSync(staleEncPath, { force: true });
  }

  const filesCopied: string[] = [];
  const copiedSessionFiles: string[] = [];
  for (const relFile of match.files) {
    const segs = relFile.split('/');
    if (segs.some((seg) => seg === '..' || isForbiddenSegment(seg))) {
      continue;
    }
    const srcFile = assertInsideBase(match.dir, path.join(match.dir, ...segs));
    const dstFile = assertInsideBase(bundleSessionDir, path.join(bundleSessionDir, ...segs));
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    copiedSessionFiles.push(relFile);
    filesCopied.push(`session/${relFile}`);
  }

  if (projcacheSrc && projcacheRelPath) {
    const projcacheDst = assertInsideBase(
      bundleDir,
      path.join(bundleDir, 'projcache', `${match.id}.json`),
    );
    fs.mkdirSync(path.dirname(projcacheDst), { recursive: true });
    fs.copyFileSync(projcacheSrc, projcacheDst);
    filesCopied.push(projcacheRelPath);
  }

  const manifest: DshRelayManifest = {
    version: 2,
    sessionId: match.id,
    workspaceSlug: match.workspaceSlug,
    packedAt: new Date().toISOString(),
    sourceMachine: os.hostname(),
    sessionFiles: copiedSessionFiles,
    projcacheFile: projcacheRelPath,
  };
  atomicWriteFileSync(
    path.join(bundleDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  filesCopied.push('manifest.json');

  return {
    sessionId: match.id,
    encrypted: false,
    bundlePath: bundleDir,
    bundleDir,
    filesCopied,
    warnings: [
      `DSH relay bundle was written in plaintext because no passphrase or ${options.passphraseEnv || DEFAULT_PASSPHRASE_ENV} was provided. Set ${options.passphraseEnv || DEFAULT_PASSPHRASE_ENV} or pass --passphrase to enable Argon2id + AES-256-GCM encryption.`,
    ],
  };
}

/**
 * 枚举 Vault 中所有可用的 DSH 中转包（覆盖 `relay/dsh/*.enc.json`、`relay/dsh/<id>/` 与旧版 `dsh-relay/<id>/`）。
 */
export function listRelayBundles(vaultDir: string): LocatedRelayBundle[] {
  const resolvedVault = path.resolve(expandHome(vaultDir));
  const bundles: LocatedRelayBundle[] = [];

  const v2Root = path.join(resolvedVault, 'relay', 'dsh');
  if (fs.existsSync(v2Root)) {
    for (const entry of fs.readdirSync(v2Root, { withFileTypes: true })) {
      const fullPath = path.join(v2Root, entry.name);
      if (entry.isFile() && entry.name.endsWith('.enc.json')) {
        let sessionId = entry.name.slice(0, -'.enc.json'.length);
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Partial<EncryptedEnvelope>;
          if (typeof parsed.aad === 'string' && parsed.aad.startsWith('dsh-relay:')) {
            sessionId = parsed.aad.slice('dsh-relay:'.length);
          }
        } catch {
          // 保留文件名推导的 sessionId
        }
        bundles.push({ kind: 'encrypted', sessionId, targetPath: fullPath });
      } else if (entry.isDirectory()) {
        const manifestPath = path.join(fullPath, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<DshRelayManifest>;
          bundles.push({
            kind: 'plaintext',
            sessionId: String(manifest.sessionId || entry.name),
            targetPath: fullPath,
          });
        } catch {
          continue;
        }
      }
    }
  }

  const legacyRoot = path.join(resolvedVault, 'dsh-relay');
  if (fs.existsSync(legacyRoot)) {
    for (const entry of fs.readdirSync(legacyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(legacyRoot, entry.name);
      const manifestPath = path.join(fullPath, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<DshRelayManifest>;
        bundles.push({
          kind: 'legacy-plaintext',
          sessionId: String(manifest.sessionId || entry.name),
          targetPath: fullPath,
        });
      } catch {
        continue;
      }
    }
  }

  return bundles;
}

function resolveRelayBundle(vaultDir: string, sessionId: string): LocatedRelayBundle {
  const needle = String(sessionId || '').trim();
  const safeNeedle = sanitizeId(needle);
  const all = listRelayBundles(vaultDir);

  if (all.length === 0) {
    throw new Error(`No DSH relay bundles found in vault "${vaultDir}".`);
  }

  // 优先匹配：加密 v2 > 明文 v2 > 旧版 v1 的精确 ID
  const exact = all.filter(
    (b) => b.sessionId === needle || sanitizeId(b.sessionId) === safeNeedle,
  );
  if (exact.length === 1) {
    return exact[0]!;
  }
  if (exact.length > 1) {
    // 若同时存在新版 relay/dsh 与旧版 dsh-relay 的同一会话，优先选择新版加密/明文包
    const v2Enc = exact.find((b) => b.kind === 'encrypted');
    if (v2Enc) return v2Enc;
    const v2Plain = exact.find((b) => b.kind === 'plaintext');
    if (v2Plain) return v2Plain;
    return exact[0]!;
  }

  const prefixMatches = all.filter(
    (b) => b.sessionId.startsWith(needle) || sanitizeId(b.sessionId).startsWith(safeNeedle),
  );
  if (prefixMatches.length === 1) {
    return prefixMatches[0]!;
  }
  if (prefixMatches.length > 1) {
    const distinctIds = new Set(prefixMatches.map((b) => b.sessionId));
    if (distinctIds.size === 1) {
      return (
        prefixMatches.find((b) => b.kind === 'encrypted') ??
        prefixMatches.find((b) => b.kind === 'plaintext') ??
        prefixMatches[0]!
      );
    }
    throw new Error(
      `Ambiguous relay session prefix "${needle}" matched ${distinctIds.size} bundles: ${[...distinctIds].join(', ')}.`,
    );
  }

  throw new Error(`DSH relay bundle for "${needle}" not found in vault "${vaultDir}".`);
}

/**
 * 将 Vault 中的 DSH 中转包（自动识别 `.enc.json`、明文 `relay/dsh/<id>/` 与旧版 `dsh-relay/<id>/`）
 * 安全解包恢复到本机 `<dshDir>/sessions/`。
 *
 * - 仅执行一次 `checkDshRunning()` 并在结果中返回 `dshProcess`；
 * - 若检测到 DSH 正在运行或状态不确定（`uncertain: true`），除非传入 `force: true` 否则拒绝写入。
 */
export function unpackDshSession(
  vaultDir: string,
  sessionId: string,
  dshDir: string = '~/.dsh',
  options: UnpackDshOptions = {},
): UnpackDshResult {
  const needle = String(sessionId || '').trim();
  if (!needle) {
    throw new Error('DSH session ID or prefix is required.');
  }

  const force = Boolean(options.force);
  const proc = checkDshRunning();
  if ((proc.running || proc.uncertain) && !force) {
    const reason = proc.running
      ? `DSH is currently running (${proc.details})`
      : `DSH running status could not be confirmed (${proc.details})`;
    throw new Error(
      `Refusing to unpack DSH session because ${reason}. Close DSH first or pass force / --force.`,
    );
  }

  const resolvedVault = path.resolve(expandHome(vaultDir));
  const dshRoot = path.resolve(expandHome(dshDir || '~/.dsh'));
  const located = resolveRelayBundle(resolvedVault, needle);
  const sessionsBase = path.join(dshRoot, 'sessions');

  if (located.kind === 'encrypted') {
    const passphrase = resolvePassphrase(options);
    if (!passphrase) {
      throw new Error(
        `Encrypted DSH relay bundle "${path.basename(located.targetPath)}" requires a passphrase. Pass --passphrase or set ${options.passphraseEnv || DEFAULT_PASSPHRASE_ENV}.`,
      );
    }

    const rawEnvelope = JSON.parse(fs.readFileSync(located.targetPath, 'utf8')) as unknown;
    if (!isEncryptedEnvelope(rawEnvelope)) {
      throw new Error(`Invalid encrypted relay bundle format: "${located.targetPath}".`);
    }

    const compressed = decryptBuffer(rawEnvelope, passphrase);
    const jsonBuf = zlib.zstdDecompressSync(compressed);
    const payload = JSON.parse(jsonBuf.toString('utf8')) as EncryptedRelayPayload;
    const manifest = payload.manifest;
    if (!manifest || !manifest.sessionId) {
      throw new Error(`Decrypted relay bundle "${located.targetPath}" is missing manifest metadata.`);
    }

    const safeSessionId = assertSafeDshSegment(manifest.sessionId, 'manifest.sessionId');
    const safeSlug = assertSafeDshSegment(
      options.targetWorkspaceSlug || manifest.workspaceSlug,
      'targetWorkspaceSlug',
    );
    const targetDir = assertInsideBase(sessionsBase, path.join(sessionsBase, safeSlug, safeSessionId));
    fs.mkdirSync(targetDir, { recursive: true });

    const filesRestored: string[] = [];
    const sessionFiles = payload.sessionFiles || {};
    for (const [relFile, b64] of Object.entries(sessionFiles)) {
      const segs = relFile.split('/');
      if (segs.some((seg) => !seg || seg === '.' || seg === '..' || isForbiddenSegment(seg))) {
        throw new Error(`Unsafe file path inside encrypted relay bundle: "${relFile}"`);
      }
      const dstFile = assertInsideBase(targetDir, path.join(targetDir, ...segs));
      atomicWriteFileSync(dstFile, Buffer.from(b64, 'base64'));
      filesRestored.push(dstFile);
    }

    if (payload.projcacheBase64 !== undefined) {
      const projDst = assertInsideBase(
        dshRoot,
        resolveRestoreProjcachePath(dshRoot, safeSessionId),
      );
      atomicWriteFileSync(projDst, Buffer.from(payload.projcacheBase64, 'base64'));
      filesRestored.push(projDst);
    }

    return {
      sessionId: safeSessionId,
      targetDir,
      filesRestored,
      encrypted: true,
      dshProcess: proc,
    };
  }

  // 明文模式（relay/dsh/<id>/ 或旧版 dsh-relay/<id>/）
  const bundleDir = located.targetPath;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'),
  ) as DshRelayManifest;

  const safeSessionId = assertSafeDshSegment(manifest.sessionId, 'manifest.sessionId');
  const safeSlug = assertSafeDshSegment(
    options.targetWorkspaceSlug || manifest.workspaceSlug,
    'targetWorkspaceSlug',
  );

  const targetDir = assertInsideBase(sessionsBase, path.join(sessionsBase, safeSlug, safeSessionId));
  fs.mkdirSync(targetDir, { recursive: true });

  const bundleSessionDir = path.join(bundleDir, 'session');
  if (!fs.existsSync(bundleSessionDir)) {
    throw new Error(`Relay bundle "${bundleDir}" is missing its session/ directory.`);
  }

  const filesRestored: string[] = [];
  const { files: bundleFiles } = collectRelativeFiles(bundleSessionDir);
  for (const relFile of bundleFiles) {
    const segs = relFile.split('/');
    if (segs.some((seg) => seg === '..' || isForbiddenSegment(seg))) {
      continue;
    }
    const srcFile = assertInsideBase(bundleSessionDir, path.join(bundleSessionDir, ...segs));
    const dstFile = assertInsideBase(targetDir, path.join(targetDir, ...segs));
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    filesRestored.push(dstFile);
  }

  if (manifest.projcacheFile) {
    const projSrc = assertInsideBase(
      bundleDir,
      path.join(bundleDir, ...String(manifest.projcacheFile).split('/')),
    );
    if (fs.existsSync(projSrc)) {
      const projDst = assertInsideBase(
        dshRoot,
        resolveRestoreProjcachePath(dshRoot, safeSessionId),
      );
      fs.mkdirSync(path.dirname(projDst), { recursive: true });
      fs.copyFileSync(projSrc, projDst);
      filesRestored.push(projDst);
    }
  }

  return {
    sessionId: safeSessionId,
    targetDir,
    filesRestored,
    encrypted: false,
    dshProcess: proc,
  };
}

/**
 * 清理 Vault 中已打包的 DSH 中转文件（支持按会话 ID/前缀删除，或传入 `{ all: true }` 全部清除）。
 */
export function cleanDshRelay(
  vaultDir: string,
  options: CleanDshRelayOptions = {},
): CleanDshRelayResult {
  const resolvedVault = path.resolve(expandHome(vaultDir));
  const removed: string[] = [];

  if (options.all) {
    for (const root of [
      path.join(resolvedVault, 'relay', 'dsh'),
      path.join(resolvedVault, 'dsh-relay'),
    ]) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const target = assertInsideBase(resolvedVault, path.join(root, entry.name));
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(path.relative(resolvedVault, target).replace(/\\/g, '/'));
      }
    }
    return { removed, count: removed.length };
  }

  const needle = String(options.sessionId || '').trim();
  if (!needle) {
    throw new Error('Specify a sessionId or pass { all: true } to clean DSH relay bundles.');
  }

  const all = listRelayBundles(resolvedVault);
  const safeNeedle = sanitizeId(needle);
  let matches = all.filter(
    (b) => b.sessionId === needle || sanitizeId(b.sessionId) === safeNeedle,
  );
  if (matches.length === 0) {
    matches = all.filter(
      (b) => b.sessionId.startsWith(needle) || sanitizeId(b.sessionId).startsWith(safeNeedle),
    );
    const distinctIds = new Set(matches.map((b) => b.sessionId));
    if (distinctIds.size > 1) {
      throw new Error(
        `Ambiguous relay session prefix "${needle}" matched ${distinctIds.size} bundles: ${[...distinctIds].join(', ')}.`,
      );
    }
  }

  if (matches.length === 0) {
    throw new Error(`DSH relay bundle for "${needle}" not found in vault "${resolvedVault}".`);
  }

  for (const bundle of matches) {
    const safeTarget = assertInsideBase(resolvedVault, bundle.targetPath);
    fs.rmSync(safeTarget, { recursive: true, force: true });
    removed.push(path.relative(resolvedVault, safeTarget).replace(/\\/g, '/'));
  }

  return { removed, count: removed.length };
}
