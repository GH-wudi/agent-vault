import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectAllSessions } from '../adapters/registry.mjs';
import { DEFAULT_CONFIG_PATH, expandHome, loadConfig, resolveVaultDir, saveConfig } from '../config.mjs';
import { rebuildIndex, writeSessionsToVault } from './store.mjs';

const DEFAULT_GITIGNORE = [
  '.DS_Store',
  'Thumbs.db',
  '*.tmp',
  '*.bak',
  'dsh-relay/*.tmp',
  '',
].join('\n');

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_EDITOR: 'true',
};

function runGit(vaultDir, args, { allowFail = false } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: vaultDir,
      encoding: 'utf8',
      windowsHide: true,
      env: GIT_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout || '', stderr: '' };
  } catch (err) {
    const stdout = err?.stdout ? String(err.stdout) : '';
    const stderr = err?.stderr ? String(err.stderr) : '';
    if (allowFail) {
      return {
        ok: false,
        code: err?.status ?? 1,
        stdout,
        stderr,
        message: stderr.trim() || stdout.trim() || err?.message || 'Git command failed',
      };
    }
    const detail = stderr.trim() || stdout.trim() || err?.message || 'Git command failed';
    throw new Error(`git ${args.join(' ')} failed in "${vaultDir}": ${detail}`);
  }
}

function isVaultGitRepo(vaultDir) {
  if (!fs.existsSync(vaultDir)) {
    return false;
  }
  const res = runGit(vaultDir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!res.ok) {
    return false;
  }
  try {
    const topLevel = fs.realpathSync(res.stdout.trim());
    const realVault = fs.realpathSync(vaultDir);
    if (process.platform === 'win32') {
      return path.resolve(topLevel).toLowerCase() === path.resolve(realVault).toLowerCase();
    }
    return path.resolve(topLevel) === path.resolve(realVault);
  } catch {
    return false;
  }
}

function getCurrentBranch(vaultDir) {
  const sym = runGit(vaultDir, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
  if (sym.ok && sym.stdout.trim()) {
    return sym.stdout.trim();
  }
  return 'main';
}

function hasCommitHead(vaultDir) {
  return runGit(vaultDir, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }).ok;
}

function getPrimaryRemote(vaultDir) {
  const res = runGit(vaultDir, ['remote'], { allowFail: true });
  if (!res.ok) return null;
  const remotes = res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (remotes.length === 0) return null;
  return remotes.includes('origin') ? 'origin' : remotes[0];
}

function getGitIdentityFlags(vaultDir, warnings) {
  const nameRes = runGit(vaultDir, ['config', '--get', 'user.name'], { allowFail: true });
  const emailRes = runGit(vaultDir, ['config', '--get', 'user.email'], { allowFail: true });
  const hasName = nameRes.ok && nameRes.stdout.trim().length > 0;
  const hasEmail = emailRes.ok && emailRes.stdout.trim().length > 0;

  if (hasName && hasEmail) {
    return [];
  }

  warnings?.push(
    'Git user.name/user.email is not configured in this repository; used fallback local identity "AgentVault <agent-vault@local>".',
  );
  const flags = [];
  if (!hasName) flags.push('-c', 'user.name=AgentVault');
  if (!hasEmail) flags.push('-c', 'user.email=agent-vault@local');
  return flags;
}

function getWorktreeDirty(vaultDir) {
  const res = runGit(vaultDir, ['status', '--porcelain'], { allowFail: true });
  return res.ok && res.stdout.trim().length > 0;
}

function commitAllSafe(vaultDir, message, warnings) {
  if (!getWorktreeDirty(vaultDir)) {
    return false;
  }
  runGit(vaultDir, ['add', '-A']);
  const staged = runGit(vaultDir, ['diff', '--cached', '--quiet'], { allowFail: true });
  if (staged.ok) {
    return false;
  }
  const idFlags = getGitIdentityFlags(vaultDir, warnings);
  runGit(vaultDir, [...idFlags, 'commit', '-m', message]);
  return true;
}

function isRebaseInProgress(vaultDir) {
  const gitDirRes = runGit(vaultDir, ['rev-parse', '--git-dir'], { allowFail: true });
  if (!gitDirRes.ok) return false;
  const gitDir = path.resolve(vaultDir, gitDirRes.stdout.trim());
  return (
    fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
    fs.existsSync(path.join(gitDir, 'rebase-apply'))
  );
}

function getConflictedFiles(vaultDir) {
  const res = runGit(vaultDir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true });
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter(Boolean);
}

function isAutoResolvableIndexFile(relPath) {
  return relPath === 'index.json' || relPath === 'README.md';
}

function pullWithRebase(vaultDir, remoteName, branch, warnings) {
  const fetchRes = runGit(vaultDir, ['fetch', remoteName], { allowFail: true });
  if (!fetchRes.ok) {
    throw new Error(`Failed to fetch from "${remoteName}": ${fetchRes.message}`);
  }

  let targetBranch = branch;
  let remoteRef = `${remoteName}/${targetBranch}`;
  let hasRemoteBranch = runGit(vaultDir, ['rev-parse', '--verify', remoteRef], {
    allowFail: true,
  }).ok;

  if (!hasRemoteBranch && !hasCommitHead(vaultDir)) {
    const remoteHeads = runGit(
      vaultDir,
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
          candidates.find((c) => c === `${remoteName}/main` || c === `${remoteName}/master`) ||
          candidates[0];
        targetBranch = preferred.slice(remoteName.length + 1);
        remoteRef = preferred;
        hasRemoteBranch = true;
      }
    }
  }

  if (!hasRemoteBranch) {
    return false;
  }

  if (!hasCommitHead(vaultDir)) {
    // Unborn local branch: avoid untracked initial index/README/gitignore blocking checkout.
    for (const fileName of ['index.json', 'README.md']) {
      const target = path.join(vaultDir, fileName);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
      }
    }
    const gitignorePath = path.join(vaultDir, '.gitignore');
    if (fs.existsSync(gitignorePath) && fs.readFileSync(gitignorePath, 'utf8') === DEFAULT_GITIGNORE) {
      fs.rmSync(gitignorePath, { force: true });
    }

    runGit(vaultDir, ['checkout', '-B', targetBranch, remoteRef]);
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, DEFAULT_GITIGNORE, 'utf8');
    }
    return true;
  }

  commitAllSafe(vaultDir, 'chore(vault): pre-sync local snapshot', warnings);

  const countRes = runGit(
    vaultDir,
    ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`],
    { allowFail: true },
  );
  if (countRes.ok) {
    const parts = countRes.stdout.trim().split(/\s+/);
    const behind = Number(parts[1] || 0);
    if (behind === 0) {
      return true;
    }
  }

  const idFlags = getGitIdentityFlags(vaultDir, warnings);
  const rebaseRes = runGit(vaultDir, [...idFlags, 'pull', '--rebase', remoteName, branch], {
    allowFail: true,
  });
  if (rebaseRes.ok) {
    return true;
  }

  let guard = 0;
  while (isRebaseInProgress(vaultDir) && guard < 25) {
    guard += 1;
    const conflicts = getConflictedFiles(vaultDir);
    const nonIndexConflicts = conflicts.filter((f) => !isAutoResolvableIndexFile(f));

    if (nonIndexConflicts.length > 0) {
      runGit(vaultDir, ['rebase', '--abort'], { allowFail: true });
      throw new Error(
        `Git rebase conflict in non-index files: ${nonIndexConflicts.join(', ')}. Aborted rebase; resolve manually.`,
      );
    }

    if (conflicts.length > 0) {
      rebuildIndex(vaultDir);
      runGit(vaultDir, ['add', 'index.json', 'README.md']);
    }

    const stagedDiff = runGit(vaultDir, ['diff', '--cached', '--quiet'], { allowFail: true });
    const nextAction = stagedDiff.ok ? ['rebase', '--skip'] : ['rebase', '--continue'];
    const contRes = runGit(vaultDir, [...idFlags, '-c', 'core.editor=true', ...nextAction], {
      allowFail: true,
    });

    if (contRes.ok) {
      break;
    }
    if (!isRebaseInProgress(vaultDir)) {
      throw new Error(`Git rebase failed: ${contRes.message}`);
    }
  }

  if (isRebaseInProgress(vaultDir)) {
    runGit(vaultDir, ['rebase', '--abort'], { allowFail: true });
    throw new Error('Git rebase exceeded maximum conflict resolution steps and was aborted.');
  }

  return true;
}

/**
 * Initialize an Agent Vault directory, index files, Git repository, and config entry.
 */
export async function initVault(vaultDir, { remoteUrl, machine, configPath } = {}) {
  const effectiveConfigPath = configPath ? expandHome(configPath) : DEFAULT_CONFIG_PATH;
  const resolvedVaultDir = path.resolve(
    expandHome(vaultDir || resolveVaultDir(configPath ? { configPath: effectiveConfigPath } : {})),
  );

  fs.mkdirSync(resolvedVaultDir, { recursive: true });
  fs.mkdirSync(path.join(resolvedVaultDir, 'sessions'), { recursive: true });

  const gitignorePath = path.join(resolvedVaultDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, DEFAULT_GITIGNORE, 'utf8');
  }

  rebuildIndex(resolvedVaultDir);

  let gitInitialized = isVaultGitRepo(resolvedVaultDir);
  if (!gitInitialized) {
    const initRes = runGit(resolvedVaultDir, ['init', '-b', 'main'], { allowFail: true });
    if (!initRes.ok) {
      runGit(resolvedVaultDir, ['init']);
      runGit(resolvedVaultDir, ['branch', '-M', 'main'], { allowFail: true });
    }
    gitInitialized = isVaultGitRepo(resolvedVaultDir);
  }

  let effectiveRemoteUrl = remoteUrl || null;
  if (gitInitialized && remoteUrl) {
    const existingOrigin = runGit(resolvedVaultDir, ['remote', 'get-url', 'origin'], {
      allowFail: true,
    });
    if (existingOrigin.ok) {
      runGit(resolvedVaultDir, ['remote', 'set-url', 'origin', remoteUrl]);
    } else {
      runGit(resolvedVaultDir, ['remote', 'add', 'origin', remoteUrl]);
    }
    effectiveRemoteUrl = remoteUrl;
  } else if (gitInitialized && !remoteUrl) {
    const existingOrigin = runGit(resolvedVaultDir, ['remote', 'get-url', 'origin'], {
      allowFail: true,
    });
    if (existingOrigin.ok && existingOrigin.stdout.trim()) {
      effectiveRemoteUrl = existingOrigin.stdout.trim();
    }
  }

  const cfg = loadConfig(configPath ? { configPath: effectiveConfigPath } : {});
  cfg.vaultDir = resolvedVaultDir;
  if (machine) {
    cfg.machine = machine;
  }
  const savedConfigPath = saveConfig(cfg, effectiveConfigPath);

  return {
    vaultDir: resolvedVaultDir,
    gitInitialized,
    remoteUrl: effectiveRemoteUrl,
    configPath: savedConfigPath,
  };
}

/**
 * Synchronize the vault: optionally pull with rebase, export local sessions,
 * rebuild index, commit changes, and optionally push.
 */
export async function syncVault(
  config,
  { pull = true, exportLocal = true, push = false, agents, commitMessage } = {},
) {
  const effectiveConfig = config && typeof config === 'object' ? config : loadConfig();
  const vaultDir = path.resolve(expandHome(effectiveConfig.vaultDir || resolveVaultDir()));
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'sessions'), { recursive: true });

  const warnings = [];
  const isGitRepo = isVaultGitRepo(vaultDir);
  const remoteName = isGitRepo ? getPrimaryRemote(vaultDir) : null;
  let branch = isGitRepo ? getCurrentBranch(vaultDir) : 'main';

  let pulled = false;
  if (isGitRepo && remoteName && pull) {
    pulled = pullWithRebase(vaultDir, remoteName, branch, warnings);
    branch = getCurrentBranch(vaultDir);
  }

  let exported = null;
  if (exportLocal) {
    const collected = await collectAllSessions(effectiveConfig, { agents });
    if (Array.isArray(collected?.warnings) && collected.warnings.length > 0) {
      warnings.push(...collected.warnings);
    }
    const sessions = Array.isArray(collected?.sessions) ? collected.sessions : [];
    exported = writeSessionsToVault(vaultDir, sessions, {
      redact: effectiveConfig.redactSecrets !== false,
    });
  }

  const idx = rebuildIndex(vaultDir);
  const indexed = {
    count: idx.count,
    agents: idx.agents,
  };

  let committed = false;
  if (isGitRepo) {
    const msg =
      commitMessage ||
      `sync(${effectiveConfig.machine || os.hostname()}): ${idx.count} sessions`;
    committed = commitAllSafe(vaultDir, msg, warnings);
  }

  let pushed = false;
  if (isGitRepo && remoteName && push && hasCommitHead(vaultDir)) {
    const pushBranch = getCurrentBranch(vaultDir);
    runGit(vaultDir, ['push', '-u', remoteName, pushBranch]);
    pushed = true;
  } else if (push && !isGitRepo) {
    warnings.push('Push skipped because vault directory is not a Git repository.');
  } else if (push && !remoteName) {
    warnings.push('Push skipped because no Git remote is configured.');
  }

  const exportPart = exported
    ? `exported ${exported.written} new, ${exported.updated} updated, ${exported.unchanged} unchanged`
    : 'export skipped';
  const summary = `Vault sync complete (${idx.count} total): pulled=${pulled}, ${exportPart}, committed=${committed}, pushed=${pushed}.`;

  return {
    pulled,
    exported,
    indexed,
    committed,
    pushed,
    warnings,
    summary,
  };
}
