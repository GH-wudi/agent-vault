/**
 * SessionDock 文件系统安全与并发控制工具模块 (Filesystem Atomicity, Path Safety & File Locking)
 *
 * 提供以下核心能力：
 * 1. `atomicWriteFileSync`：同目录临时文件 + `renameSync` 原子覆盖写（针对 Windows EPERM/EBUSY 提供短暂重试）；
 * 2. `assertInsideBase`：严格防路径穿越校验（支持 Windows 大小写无关比较与符号链接 realpath 检查）；
 * 3. `assertSafePathSegment`：校验单个路径段不含分隔符、控制字符、`..` 或盘符；
 * 4. `withFileLock`：进程内异步互斥锁 + 跨进程独占锁文件（`wx` 标志）+ 死锁/陈旧锁自动恢复。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** `withFileLock` 可选参数 */
export interface FileLockOptions {
  /** 获取锁的最大等待时间（毫秒），默认 30_000 */
  timeoutMs?: number;
  /** 锁被占用时的轮询间隔（毫秒），默认 100 */
  pollIntervalMs?: number;
  /** 锁文件判定为陈旧（stale）的超时阈值（毫秒），默认 120_000 */
  staleMs?: number;
}

interface LockFileMetadata {
  pid?: number;
  hostname?: string;
  createdAt?: string;
}

/** 进程内按规范化锁路径索引的异步互斥链，避免同进程并发任务互相竞争 PID 锁文件 */
const inProcessMutexes = new Map<string, Promise<void>>();

/** 用于在同步重试中短暂阻塞而不空转 CPU 的共享缓冲区 */
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * 原子写入文件：先写入同目录唯一临时文件，再通过 `renameSync` 原子替换目标文件。
 *
 * 同目录临时文件保证与目标路径位于同一文件系统分区，避免跨卷 `EXDEV`；
 * 在 Windows 上杀毒软件或索引服务可能瞬时占用目标文件，遇到 `EPERM` / `EBUSY` / `EACCES`
 * 时会进行有限次短退避重试，失败时确保清理临时文件。
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Uint8Array,
  encoding: BufferEncoding = 'utf8',
): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${suffix}.tmp`);

  try {
    if (typeof data === 'string') {
      fs.writeFileSync(tmpPath, data, { encoding });
    } else {
      fs.writeFileSync(tmpPath, data);
    }

    const maxAttempts = process.platform === 'win32' ? 6 : 2;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, resolved);
        return;
      } catch (err) {
        lastErr = err;
        const code = getErrnoCode(err);
        // Windows 瞬时文件占用重试
        if (
          attempt < maxAttempts &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          sleepSync(attempt * 15);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略清理失败，优先抛出原始写入错误
    }
    throw err;
  }
}

/**
 * 查找路径上最近的已存在祖先目录并解析其 `realpathSync`，用于检测符号链接逃逸。
 */
function resolveRealPathBestEffort(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realBase = fs.realpathSync(cursor);
      return tailSegments.length > 0
        ? path.join(realBase, ...tailSegments.reverse())
        : realBase;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isRelativeOutside(base: string, target: string): boolean {
  const normBase = normalizeComparePath(base);
  const normTarget = normalizeComparePath(target);
  const rel = path.relative(normBase, normTarget);
  return (
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  );
}

/**
 * 断言 `targetPath` 严格位于 `baseDir` 内部（允许等于 `baseDir` 自身）。
 * 同时检查词法解析路径与真实符号链接路径，防止 `..` 穿越与 symlink 逃逸。
 *
 * @returns 解析后的绝对路径 `path.resolve(targetPath)`
 * @throws 若目标路径越界则抛出 Error
 */
export function assertInsideBase(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);

  if (isRelativeOutside(resolvedBase, resolvedTarget)) {
    throw new Error(
      `Path traversal rejected: "${targetPath}" escapes base directory "${resolvedBase}"`,
    );
  }

  // 若基础目录或目标链路上存在符号链接，进一步校验解析后的真实路径是否仍在基准目录内
  const realBase = resolveRealPathBestEffort(resolvedBase);
  const realTarget = resolveRealPathBestEffort(resolvedTarget);
  if (isRelativeOutside(realBase, realTarget)) {
    throw new Error(
      `Symlink path escape rejected: "${targetPath}" resolves outside "${realBase}"`,
    );
  }

  return resolvedTarget;
}

/**
 * 断言给定字符串是安全的单级路径段（如 sessionId、agent 名称、slug 等），
 * 不包含路径分隔符、相对跳转、空字节或 Windows 盘符语法。
 *
 * @returns 去首尾空白后的安全路径段
 * @throws 若包含非法路径字符则抛出 Error
 */
export function assertSafePathSegment(segment: string, label = 'path segment'): string {
  if (typeof segment !== 'string') {
    throw new TypeError(`Invalid ${label}: expected a string`);
  }
  const trimmed = segment.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: must not be empty`);
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid ${label}: relative segment "${trimmed}" is not allowed`);
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid ${label}: "${trimmed}" contains illegal path characters`);
  }
  // 拒绝 Windows 盘符前缀（如 "C:" 或 "C:foo"）以及包含冒号的 NTFS ADS
  if (trimmed.includes(':')) {
    throw new Error(`Invalid ${label}: "${trimmed}" must not contain ":"`);
  }
  return trimmed;
}

/**
 * 检测给定的本机 PID 是否仍在存活。
 * 返回 `false` 仅在明确确认进程不存在（ESRCH）时；遇到权限拒绝（EPERM）视为存活。
 */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = getErrnoCode(err);
    // EPERM 表示进程存在但当前用户无权发信号；ESRCH 表示进程已退出
    return code === 'EPERM';
  }
}

/**
 * 检查既有锁文件是否已陈旧（超过 `staleMs`，或同主机 PID 已退出），若确认陈旧则安全清理。
 */
function tryCleanStaleLock(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return true; // 锁文件已消失，可直接重试获取
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > staleMs) {
    try {
      fs.rmSync(lockPath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  // 检查锁文件记录的本机 PID 是否已崩溃退出
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw.startsWith('{')) {
      const meta = JSON.parse(raw) as LockFileMetadata;
      if (
        meta.hostname === os.hostname() &&
        typeof meta.pid === 'number' &&
        meta.pid !== process.pid &&
        !isPidAlive(meta.pid)
      ) {
        fs.rmSync(lockPath, { force: true });
        return true;
      }
    }
  } catch {
    // 锁文件可能正处于写入瞬间或已被释放，稍后重查即可
  }

  return false;
}

/**
 * 在两层互斥保护下执行临界区函数 `fn`：
 * 1. 进程内异步队列互斥（同一 Node.js 进程内的并发调用严格串行化）；
 * 2. 跨进程独占锁文件（`fs.openSync(lockPath, 'wx')`，支持陈旧锁与崩溃进程锁自动回收）。
 *
 * 典型用法：保护 `<vaultDir>/.local/sync.lock`，防止 CLI / MCP / Web Viewer / Watch 守护进程并发同步冲突。
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: FileLockOptions = {},
): Promise<T> {
  const resolvedLockPath = path.resolve(lockPath);
  const mutexKey = normalizeComparePath(resolvedLockPath);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 100);
  const staleMs = Math.max(1_000, options.staleMs ?? 120_000);

  // 第一层：进程内互斥排队
  const previousTurn = inProcessMutexes.get(mutexKey) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const currentTurn = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chainedTurn = previousTurn.then(() => currentTurn);
  inProcessMutexes.set(mutexKey, chainedTurn);

  await previousTurn;

  let lockFd: number | null = null;
  const lockToken = crypto.randomBytes(8).toString('hex');

  try {
    fs.mkdirSync(path.dirname(resolvedLockPath), { recursive: true });
    const deadline = Date.now() + timeoutMs;

    // 第二层：跨进程独占锁文件获取循环
    while (true) {
      try {
        lockFd = fs.openSync(resolvedLockPath, 'wx');
        const payload: LockFileMetadata & { token: string } = {
          pid: process.pid,
          hostname: os.hostname(),
          createdAt: new Date().toISOString(),
          token: lockToken,
        };
        fs.writeFileSync(lockFd, `${JSON.stringify(payload)}\n`, 'utf8');
        // 立即关闭文件句柄，避免 Windows 上其他进程 stat/read 锁元数据或清理时受限
        fs.closeSync(lockFd);
        lockFd = null;
        break;
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'EEXIST') {
          throw err;
        }
        if (tryCleanStaleLock(resolvedLockPath, staleMs)) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out after ${timeoutMs}ms waiting for file lock "${resolvedLockPath}"`,
          );
        }
        await sleepAsync(pollIntervalMs);
      }
    }

    return await fn();
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // 忽略关闭错误
      }
    }

    // 仅在锁文件仍属于当前持有者时执行删除，防止误删已因超时被接管的新锁
    try {
      const currentRaw = fs.readFileSync(resolvedLockPath, 'utf8');
      if (currentRaw.includes(lockToken)) {
        fs.rmSync(resolvedLockPath, { force: true });
      }
    } catch {
      // 文件可能已不存在，安全忽略
    }

    releaseInProcess();
    if (inProcessMutexes.get(mutexKey) === chainedTurn) {
      inProcessMutexes.delete(mutexKey);
    }
  }
}
