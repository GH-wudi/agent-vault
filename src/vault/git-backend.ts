/**
 * SessionDock Git 异步同步后端实现 (Async Git Sync Backend)
 *
 * 架构与可靠性改进（v0.2.0）：
 * 1. 全链路异步 `util.promisify(execFile)`，避免阻塞 Web Viewer / MCP Server 事件循环；
 * 2. 每次调用构造全新 `env`（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_EDITOR=true`）
 *    并设置 `windowsHide: true` 与分级超时（远端 60s / 本地 15s），绝不弹出交互窗口卡死进程；
 * 3. `pull()` 在 `git fetch` 之后直接执行单次 `git rebase <remoteRef>`，消除旧版二次 `git pull --rebase`
 *    的冗余网络往返；修复 `!rebaseRes.ok && !isRebaseInProgress` 静默吞错缺陷；
 * 4. 冲突自动解决：
 *    - 兼容旧分支遗留的 `index.json` / `README.md` 冲突；
 *    - 针对 `sessions/<agent>/<YYYY-MM>/<id>.json` 同会话并发修改冲突，通过 `git show :2:<path>` / `:3:<path>` 检查双端 JSON，
 *      将 `updatedAt` 较新版本保留于规范路径，若较旧版本存在分叉轮次/产物则无损另存为
 *      `<stem>.conflict.<machine>.json` 并输出告警；
 *    - 其他任意文件冲突立即 `git rebase --abort` 并抛出明确错误；
 * 5. `commitAndPush()` 支持推送遇 non-fast-forward 拒绝时自动执行 1 次 pull-rebase 重试。
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CanonicalSession,
  PullResult,
  PushResult,
  SessionArtifact,
  SessionTurn,
  SyncBackend,
  SyncBackendStatus,
} from '../types.ts';
import { assertInsideBase, atomicWriteFileSync } from '../utils/fs.ts';
import { sanitizeId } from '../utils/markdown.ts';

const execFileAsync = promisify(execFile);

/** Vault 默认 `.gitignore` 内容（忽略本地 SQLite、锁文件及旧版派生索引） */
export const DEFAULT_VAULT_GITIGNORE = [
  '.local/',
  'index.json',
  'README.md',
  '.DS_Store',
  'Thumbs.db',
  '*.tmp',
  '*.bak',
  '*.lock',
  '',
].join('\n');

const DEFAULT_REMOTE_TIMEOUT_MS = 60_000;
const DEFAULT_LOCAL_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_REBASE_STEPS = 25;

/** `GitBackend` 构造选项 */
export interface GitBackendOptions {
  /** 远端网络操作（fetch/push）超时毫秒数，默认 60_000 */
  timeoutMs?: number;
  /** 本地 Git 命令超时毫秒数，默认 15_000 */
  localTimeoutMs?: number;
  /** 推送遭遇 non-fast-forward 拒绝时是否自动 pull-rebase 重试 1 次，默认 `true` */
  autoRetryPush?: boolean;
}

interface GitExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  message: string;
}

interface ParsedSessionConflictSide {
  raw: string;
  data: Partial<CanonicalSession> & Record<string, unknown>;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  // 每次调用基于当前 process.env 构造独立副本，避免陈旧快照或污染全局环境
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_EDITOR: 'true',
  };
}

function parseEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return Number.NaN;
}

function isLegacyGeneratedFile(relPath: string): boolean {
  return relPath === 'index.json' || relPath === 'README.md';
}

function isSessionJsonFile(relPath: string): boolean {
  return /^sessions\/.+\.json$/i.test(relPath);
}

function parseSessionJsonSide(raw: string): ParsedSessionConflictSide | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return {
      raw,
      data: parsed as Partial<CanonicalSession> & Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

function extractTurns(obj: Partial<CanonicalSession> & Record<string, unknown>): SessionTurn[] {
  if (!Array.isArray(obj.turns)) return [];
  return obj.turns.map((t) => ({
    role: t?.role === 'assistant' ? 'assistant' : 'user',
    timestamp: String(t?.timestamp ?? ''),
    text: String(t?.text ?? ''),
    tools: Array.isArray(t?.tools) ? t.tools.map((tool) => String(tool)) : [],
  }));
}

function extractArtifacts(
  obj: Partial<CanonicalSession> & Record<string, unknown>,
): SessionArtifact[] {
  if (!Array.isArray(obj.artifacts)) return [];
  return obj.artifacts
    .filter((a) => Boolean(a && a.name))
    .map((a) => ({
      name: String(a.name),
      content: String(a.content ?? ''),
    }));
}

/**
 * 比较冲突双方的新旧程度：返回 >0 表示 `a` 更新，<0 表示 `b` 更新。
 * 优先级：`updatedAt` 时间戳 > `turns.length` > `artifacts.length`。
 */
function compareConflictSideFreshness(
  a: Partial<CanonicalSession> & Record<string, unknown>,
  b: Partial<CanonicalSession> & Record<string, unknown>,
): number {
  const msA = parseEpochMs(a.updatedAt ?? a.updated_at);
  const msB = parseEpochMs(b.updatedAt ?? b.updated_at);
  const validA = Number.isFinite(msA);
  const validB = Number.isFinite(msB);
  if (validA && validB && msA !== msB) {
    return msA - msB;
  }
  if (validA !== validB) {
    return validA ? 1 : -1;
  }

  const turnsA = Array.isArray(a.turns) ? a.turns.length : 0;
  const turnsB = Array.isArray(b.turns) ? b.turns.length : 0;
  if (turnsA !== turnsB) {
    return turnsA - turnsB;
  }

  const artsA = Array.isArray(a.artifacts) ? a.artifacts.length : 0;
  const artsB = Array.isArray(b.artifacts) ? b.artifacts.length : 0;
  return artsA - artsB;
}

/**
 * 判断较旧版本 `loser` 是否包含 `winner` 中不存在的分叉对话轮次或产物。
 */
function hasDivergedContent(
  loser: Partial<CanonicalSession> & Record<string, unknown>,
  winner: Partial<CanonicalSession> & Record<string, unknown>,
): boolean {
  const winnerTurns = extractTurns(winner);
  const loserTurns = extractTurns(loser);
  const winnerTurnSet = new Set(
    winnerTurns.map((t) => `${t.role}::${t.text.trim()}`),
  );

  for (const t of loserTurns) {
    if (!winnerTurnSet.has(`${t.role}::${t.text.trim()}`)) {
      return true;
    }
  }

  const winnerArts = extractArtifacts(winner);
  const loserArts = extractArtifacts(loser);
  const winnerArtSet = new Set(winnerArts.map((a) => `${a.name}::${a.content.trim()}`));
  for (const a of loserArts) {
    if (!winnerArtSet.has(`${a.name}::${a.content.trim()}`)) {
      return true;
    }
  }

  if (loserTurns.length === 0 && winnerTurns.length === 0) {
    return String(loser.title ?? '') !== String(winner.title ?? '');
  }

  return false;
}

/**
 * 基于 Git CLI 的异步同步后端实现。
 */
export class GitBackend implements SyncBackend {
  readonly name = 'git';
  readonly vaultDir: string;
  private readonly remoteTimeoutMs: number;
  private readonly localTimeoutMs: number;
  private readonly autoRetryPush: boolean;

  constructor(vaultDir: string, options: GitBackendOptions = {}) {
    this.vaultDir = path.resolve(vaultDir);
    this.remoteTimeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_REMOTE_TIMEOUT_MS;
    this.localTimeoutMs =
      typeof options.localTimeoutMs === 'number' && options.localTimeoutMs > 0
        ? options.localTimeoutMs
        : DEFAULT_LOCAL_TIMEOUT_MS;
    this.autoRetryPush = options.autoRetryPush !== false;
  }

  /**
   * 异步执行 `git` 子进程，统一注入非交互环境变量与超时保护。
   */
  async runGit(
    args: string[],
    options: { allowFail?: boolean; timeoutMs?: number } = {},
  ): Promise<GitExecResult> {
    const allowFail = Boolean(options.allowFail);
    const timeout = options.timeoutMs ?? this.localTimeoutMs;

    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd: this.vaultDir,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGitEnv(),
        timeout,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
      });
      return {
        ok: true,
        code: 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        message: '',
      };
    } catch (err) {
      const e = err as {
        code?: number | string;
        killed?: boolean;
        signal?: string;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      const stdout = e?.stdout ? String(e.stdout) : '';
      const stderr = e?.stderr ? String(e.stderr) : '';
      const numericCode = typeof e?.code === 'number' ? e.code : 1;
      const timedOut = Boolean(e?.killed && e?.signal);
      const detail = timedOut
        ? `Timed out after ${timeout}ms`
        : stderr.trim() || stdout.trim() || e?.message || 'Git command failed';

      if (allowFail) {
        return {
          ok: false,
          code: numericCode,
          stdout,
          stderr,
          message: detail,
        };
      }
      throw new Error(`git ${args.join(' ')} failed in "${this.vaultDir}": ${detail}`);
    }
  }

  /**
   * 判断 `vaultDir` 自身（而非其某个上层祖先目录）是否为 Git 仓库根目录。
   */
  async isGitRepo(): Promise<boolean> {
    if (!fs.existsSync(this.vaultDir)) {
      return false;
    }
    const res = await this.runGit(['rev-parse', '--show-toplevel'], { allowFail: true });
    if (!res.ok) return false;
    try {
      const topLevel = fs.realpathSync(res.stdout.trim());
      const realVault = fs.realpathSync(this.vaultDir);
      if (process.platform === 'win32') {
        return path.resolve(topLevel).toLowerCase() === path.resolve(realVault).toLowerCase();
      }
      return path.resolve(topLevel) === path.resolve(realVault);
    } catch {
      return false;
    }
  }

  /**
   * 判断该 Vault 是否已配置为可用 Git 仓库且存在至少一个远端 remote。
   */
  async isConfigured(): Promise<boolean> {
    if (!(await this.isGitRepo())) return false;
    const remote = await this.getPrimaryRemote();
    return Boolean(remote);
  }

  async getCurrentBranch(): Promise<string> {
    const sym = await this.runGit(['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
    if (sym.ok && sym.stdout.trim()) {
      return sym.stdout.trim();
    }
    return 'main';
  }

  async hasCommitHead(): Promise<boolean> {
    const res = await this.runGit(['rev-parse', '--verify', 'HEAD'], { allowFail: true });
    return res.ok;
  }

  async getPrimaryRemote(): Promise<string | null> {
    const res = await this.runGit(['remote'], { allowFail: true });
    if (!res.ok) return null;
    const remotes = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (remotes.length === 0) return null;
    return remotes.includes('origin') ? 'origin' : remotes[0]!;
  }

  async getWorktreeDirty(): Promise<boolean> {
    const res = await this.runGit(['status', '--porcelain'], { allowFail: true });
    return res.ok && res.stdout.trim().length > 0;
  }

  async getGitIdentityFlags(warnings?: string[]): Promise<string[]> {
    const [nameRes, emailRes] = await Promise.all([
      this.runGit(['config', '--get', 'user.name'], { allowFail: true }),
      this.runGit(['config', '--get', 'user.email'], { allowFail: true }),
    ]);
    const hasName = nameRes.ok && nameRes.stdout.trim().length > 0;
    const hasEmail = emailRes.ok && emailRes.stdout.trim().length > 0;

    if (hasName && hasEmail) {
      return [];
    }

    warnings?.push(
      'Git user.name/user.email is not configured in this repository; used fallback local identity "SessionDock <session-dock@local>".',
    );
    const flags: string[] = [];
    if (!hasName) flags.push('-c', 'user.name=SessionDock');
    if (!hasEmail) flags.push('-c', 'user.email=session-dock@local');
    return flags;
  }

  async commitAllSafe(message: string, warnings?: string[]): Promise<boolean> {
    await this.ensureLocalExclude();
    if (!(await this.getWorktreeDirty())) {
      return false;
    }
    await this.runGit(['add', '-A']);
    const staged = await this.runGit(['diff', '--cached', '--quiet'], { allowFail: true });
    if (staged.ok) {
      return false;
    }
    const idFlags = await this.getGitIdentityFlags(warnings);
    await this.runGit([...idFlags, 'commit', '-m', message]);
    return true;
  }

  async isRebaseInProgress(): Promise<boolean> {
    const gitDirRes = await this.runGit(['rev-parse', '--git-dir'], { allowFail: true });
    if (!gitDirRes.ok) return false;
    const gitDir = path.resolve(this.vaultDir, gitDirRes.stdout.trim());
    return (
      fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
      fs.existsSync(path.join(gitDir, 'rebase-apply'))
    );
  }

  async getConflictedFiles(): Promise<string[]> {
    const res = await this.runGit(
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'],
      { allowFail: true },
    );
    if (!res.ok) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, '/'))
      .filter(Boolean);
  }

  /**
   * 确保仓库本地 `.git/info/exclude` 忽略 `.local/`，防止升级自 v0.1 或远端 `.gitignore`
   * 尚未包含 `.local/` 时将本地 SQLite / 锁文件意外纳入 `git add -A`。
   */
  async ensureLocalExclude(): Promise<void> {
    const gitDirRes = await this.runGit(['rev-parse', '--git-dir'], { allowFail: true });
    if (!gitDirRes.ok) return;
    const gitDir = path.resolve(this.vaultDir, gitDirRes.stdout.trim());
    const excludePath = path.join(gitDir, 'info', 'exclude');
    try {
      const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      const lines = existing.split(/\r?\n/).map((l) => l.trim());
      if (!lines.includes('.local/') && !lines.includes('.local')) {
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
        atomicWriteFileSync(excludePath, `${prefix}.local/\n`, 'utf8');
      }
    } catch {
      // 非致命保护，忽略只读 gitdir 等极端情况
    }
  }

  /**
   * 初始化 Git 仓库与可选 `origin` 远端（幂等，用于 `initVault`）。
   */
  async initRepository(remoteUrl?: string): Promise<{
    gitInitialized: boolean;
    remoteUrl: string | null;
  }> {
    let gitInitialized = await this.isGitRepo();
    if (!gitInitialized) {
      const initRes = await this.runGit(['init', '-b', 'main'], { allowFail: true });
      if (!initRes.ok) {
        await this.runGit(['init']);
        await this.runGit(['branch', '-M', 'main'], { allowFail: true });
      }
      gitInitialized = await this.isGitRepo();
    }

    let effectiveRemoteUrl: string | null = remoteUrl || null;
    if (gitInitialized && remoteUrl) {
      const existingOrigin = await this.runGit(['remote', 'get-url', 'origin'], {
        allowFail: true,
      });
      if (existingOrigin.ok) {
        await this.runGit(['remote', 'set-url', 'origin', remoteUrl]);
      } else {
        await this.runGit(['remote', 'add', 'origin', remoteUrl]);
      }
      effectiveRemoteUrl = remoteUrl;
    } else if (gitInitialized && !remoteUrl) {
      const existingOrigin = await this.runGit(['remote', 'get-url', 'origin'], {
        allowFail: true,
      });
      if (existingOrigin.ok && existingOrigin.stdout.trim()) {
        effectiveRemoteUrl = existingOrigin.stdout.trim();
      }
    }

    return { gitInitialized, remoteUrl: effectiveRemoteUrl };
  }

  /**
   * 解决单个 `sessions/<agent>/.../<id>.json` rebase 冲突：
   * - 通过 `git show :2:<relPath>` 与 `git show :3:<relPath>` 读取双端 JSON；
   * - 保留 `updatedAt` 更新的一侧于原路径；
   * - 若较旧一侧包含分叉对话轮次或产物，则将其完整另存为 `<stem>.conflict.<machine>.json`
   *   并赋予独立 ID 防止 SQLite 主键冲突，同时记录警告。
   */
  private async resolveSessionJsonConflict(
    relPath: string,
    warnings: string[],
  ): Promise<boolean> {
    const [stage2Res, stage3Res] = await Promise.all([
      this.runGit(['show', `:2:${relPath}`], { allowFail: true }),
      this.runGit(['show', `:3:${relPath}`], { allowFail: true }),
    ]);

    const side2 = stage2Res.ok ? parseSessionJsonSide(stage2Res.stdout) : null;
    const side3 = stage3Res.ok ? parseSessionJsonSide(stage3Res.stdout) : null;

    if (!side2 && !side3) {
      return false;
    }

    const canonicalDiskPath = assertInsideBase(
      this.vaultDir,
      path.join(this.vaultDir, ...relPath.split('/')),
    );

    if (side2 && !side3) {
      atomicWriteFileSync(canonicalDiskPath, `${JSON.stringify(side2.data, null, 2)}\n`, 'utf8');
      await this.runGit(['add', '--', relPath]);
      warnings.push(`Resolved delete/modify conflict in "${relPath}" by preserving intact session.`);
      return true;
    }
    if (!side2 && side3) {
      atomicWriteFileSync(canonicalDiskPath, `${JSON.stringify(side3.data, null, 2)}\n`, 'utf8');
      await this.runGit(['add', '--', relPath]);
      warnings.push(`Resolved delete/modify conflict in "${relPath}" by preserving intact session.`);
      return true;
    }

    // 双端均为合法 JSON，按时间戳/轮次数选出胜出者与较旧分叉版本
    const cmp = compareConflictSideFreshness(side2!.data, side3!.data);
    const winner = cmp >= 0 ? side2!.data : side3!.data;
    const loser = cmp >= 0 ? side3!.data : side2!.data;

    atomicWriteFileSync(canonicalDiskPath, `${JSON.stringify(winner, null, 2)}\n`, 'utf8');
    await this.runGit(['add', '--', relPath]);

    if (hasDivergedContent(loser, winner)) {
      const ext = path.posix.extname(relPath);
      const stem = relPath.slice(0, relPath.length - ext.length);
      const rawMachine = typeof loser.machine === 'string' && loser.machine.trim()
        ? loser.machine.trim()
        : 'unknown';
      const safeMachine = sanitizeId(rawMachine);

      let conflictSuffix = '';
      let conflictRelPath = `${stem}.conflict.${safeMachine}${ext}`;
      let conflictDiskPath = assertInsideBase(
        this.vaultDir,
        path.join(this.vaultDir, ...conflictRelPath.split('/')),
      );
      if (fs.existsSync(conflictDiskPath)) {
        const hash = crypto
          .createHash('sha256')
          .update(JSON.stringify(loser), 'utf8')
          .digest('hex')
          .slice(0, 6);
        conflictSuffix = `.${hash}`;
        conflictRelPath = `${stem}.conflict.${safeMachine}${conflictSuffix}${ext}`;
        conflictDiskPath = assertInsideBase(
          this.vaultDir,
          path.join(this.vaultDir, ...conflictRelPath.split('/')),
        );
        // 若连同哈希副本也已存在（极端重复冲突），追加序号确保文件名与 ID 均唯一
        let counter = 2;
        while (fs.existsSync(conflictDiskPath)) {
          conflictSuffix = `.${hash}-${counter}`;
          conflictRelPath = `${stem}.conflict.${safeMachine}${conflictSuffix}${ext}`;
          conflictDiskPath = assertInsideBase(
            this.vaultDir,
            path.join(this.vaultDir, ...conflictRelPath.split('/')),
          );
          counter += 1;
        }
      }

      const loserBaseId = String(loser.id || path.posix.basename(stem));
      const loserBaseTitle = String(loser.title || loserBaseId);
      const preservedLoser: Record<string, unknown> = {
        ...loser,
        id: `${loserBaseId}.conflict.${safeMachine}${conflictSuffix}`,
        title: loserBaseTitle.includes('[conflict:')
          ? loserBaseTitle
          : `${loserBaseTitle} [conflict: ${rawMachine}]`,
        conflictOf: loserBaseId,
      };

      atomicWriteFileSync(conflictDiskPath, `${JSON.stringify(preservedLoser, null, 2)}\n`, 'utf8');
      await this.runGit(['add', '--', conflictRelPath]);
      warnings.push(
        `Resolved session conflict in "${relPath}": kept newer version (${String(winner.updatedAt ?? winner.updated_at ?? 'unknown')}) and preserved diverged older turns in "${conflictRelPath}".`,
      );
    } else {
      warnings.push(
        `Resolved session conflict in "${relPath}": kept newer superseding version (${String(winner.updatedAt ?? winner.updated_at ?? 'unknown')}).`,
      );
    }

    return true;
  }

  /**
   * 从远端拉取变更并变基合并到本地分支：
   * `git fetch` -> 空分支领养 -> 本地预提交 -> `behind === 0` 快速返回 -> 单次 `git rebase <remoteRef>`。
   */
  async pull(warnings: string[] = []): Promise<PullResult> {
    if (!(await this.isGitRepo())) {
      return { pulled: false, branch: 'main', warnings, conflictsResolved: 0 };
    }
    const remoteName = await this.getPrimaryRemote();
    const initialBranch = await this.getCurrentBranch();
    if (!remoteName) {
      return { pulled: false, branch: initialBranch, warnings, conflictsResolved: 0 };
    }

    const fetchRes = await this.runGit(['fetch', remoteName], {
      allowFail: true,
      timeoutMs: this.remoteTimeoutMs,
    });
    if (!fetchRes.ok) {
      throw new Error(`Failed to fetch from "${remoteName}": ${fetchRes.message}`);
    }

    let targetBranch = initialBranch;
    let remoteRef = `${remoteName}/${targetBranch}`;
    let hasRemoteBranch = (
      await this.runGit(['rev-parse', '--verify', remoteRef], { allowFail: true })
    ).ok;

    const hasHead = await this.hasCommitHead();

    // 本地尚无提交且远端分支名不同于默认 `main`（如 `master`）时自动领养远端分支
    if (!hasRemoteBranch && !hasHead) {
      const remoteHeads = await this.runGit(
        ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${remoteName}`],
        { allowFail: true },
      );
      if (remoteHeads.ok) {
        const candidates = remoteHeads.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && s !== `${remoteName}/HEAD` && s.startsWith(`${remoteName}/`));
        if (candidates.length > 0) {
          const preferred =
            candidates.find((c) => c === `${remoteName}/main` || c === `${remoteName}/master`) ??
            candidates[0]!;
          targetBranch = preferred.slice(remoteName.length + 1);
          remoteRef = preferred;
          hasRemoteBranch = true;
        }
      }
    }

    if (!hasRemoteBranch) {
      return { pulled: false, branch: targetBranch, warnings, conflictsResolved: 0 };
    }

    if (!hasHead) {
      // 未诞生提交的空仓库：清理可能阻塞 checkout 的默认未跟踪文件
      for (const fileName of ['index.json', 'README.md']) {
        const target = path.join(this.vaultDir, fileName);
        if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
        }
      }
      const gitignorePath = path.join(this.vaultDir, '.gitignore');
      if (
        fs.existsSync(gitignorePath) &&
        fs.readFileSync(gitignorePath, 'utf8') === DEFAULT_VAULT_GITIGNORE
      ) {
        fs.rmSync(gitignorePath, { force: true });
      }

      await this.runGit(['checkout', '-B', targetBranch, remoteRef]);
      if (!fs.existsSync(gitignorePath)) {
        atomicWriteFileSync(gitignorePath, DEFAULT_VAULT_GITIGNORE, 'utf8');
      }
      return { pulled: true, branch: targetBranch, warnings, conflictsResolved: 0 };
    }

    // Rebase 前先提交本地工作区变更，避免脏工作区阻塞 rebase
    await this.commitAllSafe('chore(session-dock): pre-sync local snapshot', warnings);

    const countRes = await this.runGit(
      ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`],
      { allowFail: true },
    );
    if (countRes.ok) {
      const parts = countRes.stdout.trim().split(/\s+/);
      const behind = Number(parts[1] || 0);
      if (behind === 0) {
        return { pulled: true, branch: targetBranch, warnings, conflictsResolved: 0 };
      }
    }

    const idFlags = await this.getGitIdentityFlags(warnings);
    // 已完成 fetch，直接基于本地追踪引用执行单次 rebase（杜绝二次网络 pull）
    const rebaseRes = await this.runGit([...idFlags, 'rebase', remoteRef], {
      allowFail: true,
    });
    if (rebaseRes.ok) {
      return {
        pulled: true,
        branch: await this.getCurrentBranch(),
        warnings,
        conflictsResolved: 0,
      };
    }

    // 关键修复：若 rebase 失败且并未进入冲突暂停状态，立即显式抛错绝不静默吞错
    if (!(await this.isRebaseInProgress())) {
      throw new Error(`Git rebase against "${remoteRef}" failed: ${rebaseRes.message}`);
    }

    let conflictsResolved = 0;
    let guard = 0;
    while ((await this.isRebaseInProgress()) && guard < MAX_REBASE_STEPS) {
      guard += 1;
      const conflicts = await this.getConflictedFiles();
      const unresolvable = conflicts.filter(
        (f) => !isLegacyGeneratedFile(f) && !isSessionJsonFile(f),
      );

      if (unresolvable.length > 0) {
        await this.runGit(['rebase', '--abort'], { allowFail: true });
        throw new Error(
          `Git rebase conflict in non-session files: ${unresolvable.join(', ')}. Aborted rebase; resolve manually.`,
        );
      }

      for (const relPath of conflicts) {
        if (isLegacyGeneratedFile(relPath)) {
          // 兼容历史 v0.1 提交中遗留的 index.json / README.md 冲突：直接采用远端版本或移除
          const coRes = await this.runGit(['checkout', '--ours', '--', relPath], {
            allowFail: true,
          });
          if (coRes.ok) {
            await this.runGit(['add', '--', relPath]);
          } else {
            await this.runGit(['rm', '-f', '--ignore-unmatch', '--', relPath], { allowFail: true });
          }
          conflictsResolved += 1;
          continue;
        }

        if (isSessionJsonFile(relPath)) {
          const ok = await this.resolveSessionJsonConflict(relPath, warnings);
          if (!ok) {
            await this.runGit(['rebase', '--abort'], { allowFail: true });
            throw new Error(
              `Git rebase conflict in malformed session JSON "${relPath}". Aborted rebase; resolve manually.`,
            );
          }
          conflictsResolved += 1;
        }
      }

      const stagedDiff = await this.runGit(['diff', '--cached', '--quiet'], { allowFail: true });
      const nextAction = stagedDiff.ok ? ['rebase', '--skip'] : ['rebase', '--continue'];
      const contRes = await this.runGit([...idFlags, '-c', 'core.editor=true', ...nextAction], {
        allowFail: true,
      });

      if (contRes.ok) {
        break;
      }
      if (!(await this.isRebaseInProgress())) {
        throw new Error(`Git rebase failed: ${contRes.message}`);
      }
    }

    if (await this.isRebaseInProgress()) {
      await this.runGit(['rebase', '--abort'], { allowFail: true });
      throw new Error('Git rebase exceeded maximum conflict resolution steps and was aborted.');
    }

    return {
      pulled: true,
      branch: await this.getCurrentBranch(),
      warnings,
      conflictsResolved,
    };
  }

  /**
   * 提交工作区变更并在 `push: true` 时推送至远端；
   * 若遇 non-fast-forward 拒绝且启用了 `autoRetryPush`，自动执行 1 次 pull-rebase 后重试推送。
   */
  async commitAndPush(options: {
    message: string;
    push: boolean;
    warnings?: string[];
  }): Promise<PushResult> {
    const warnings = options.warnings ?? [];
    if (!(await this.isGitRepo())) {
      if (options.push) {
        warnings.push('Push skipped because vault directory is not a Git repository.');
      }
      return { committed: false, pushed: false, branch: 'main', retried: false, warnings };
    }

    const committed = await this.commitAllSafe(options.message, warnings);
    let branch = await this.getCurrentBranch();

    if (!options.push) {
      return { committed, pushed: false, branch, retried: false, warnings };
    }

    const remoteName = await this.getPrimaryRemote();
    if (!remoteName) {
      warnings.push('Push skipped because no Git remote is configured.');
      return { committed, pushed: false, branch, retried: false, warnings };
    }

    if (!(await this.hasCommitHead())) {
      return { committed, pushed: false, branch, retried: false, warnings };
    }

    const pushRes = await this.runGit(['push', '-u', remoteName, branch], {
      allowFail: true,
      timeoutMs: this.remoteTimeoutMs,
    });
    if (pushRes.ok) {
      return { committed, pushed: true, branch, retried: false, warnings };
    }

    const combinedErr = `${pushRes.stderr}\n${pushRes.stdout}\n${pushRes.message}`;
    const isNonFastForward = /non-fast-forward|fetch first|rejected|failed to push some refs/i.test(
      combinedErr,
    );

    if (this.autoRetryPush && isNonFastForward) {
      warnings.push(
        `Git push to "${remoteName}/${branch}" rejected (non-fast-forward); pulling with rebase and retrying once.`,
      );
      await this.pull(warnings);
      branch = await this.getCurrentBranch();
      await this.runGit(['push', '-u', remoteName, branch], {
        allowFail: false,
        timeoutMs: this.remoteTimeoutMs,
      });
      return { committed, pushed: true, branch, retried: true, warnings };
    }

    throw new Error(`git push -u ${remoteName} ${branch} failed in "${this.vaultDir}": ${pushRes.message}`);
  }

  /**
   * 返回当前 Git 仓库配置与脏状态快照。
   */
  async getStatus(): Promise<SyncBackendStatus> {
    const isRepo = await this.isGitRepo();
    if (!isRepo) {
      return {
        configured: false,
        backend: this.name,
        remote: null,
        dirty: false,
        hasHead: false,
      };
    }

    const [remote, branch, dirty, hasHead] = await Promise.all([
      this.getPrimaryRemote(),
      this.getCurrentBranch(),
      this.getWorktreeDirty(),
      this.hasCommitHead(),
    ]);

    return {
      configured: Boolean(remote),
      backend: this.name,
      branch,
      remote,
      dirty,
      hasHead,
    };
  }
}
