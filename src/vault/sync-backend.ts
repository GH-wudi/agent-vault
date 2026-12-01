/**
 * SessionDock 同步后端抽象与工厂模块 (Sync Backend Abstraction & Factory)
 *
 * 将 SessionDock 仓库的远程同步协议抽象为统一 `SyncBackend` 接口，v0.2 默认提供 `GitBackend`，
 * 未来可平滑扩展 S3 / WebDAV / Syncthing / Rclone 等自定义后端而无需改动上层 `syncVault`。
 */

import type {
  PullResult,
  PushResult,
  SyncBackend,
  SyncBackendStatus,
  SyncConfig,
} from '../types.ts';
import { GitBackend } from './git-backend.ts';

export type { PullResult, PushResult, SyncBackend, SyncBackendStatus };

/**
 * 根据配置创建对应的同步后端实例（默认 `'git'`）。
 */
export function createSyncBackend(
  vaultDir: string,
  syncConfig?: Partial<SyncConfig>,
): SyncBackend {
  const backendName = (syncConfig?.backend || 'git').trim().toLowerCase();
  if (backendName === 'git') {
    return new GitBackend(vaultDir, {
      timeoutMs: syncConfig?.timeoutMs,
      autoRetryPush: syncConfig?.autoRetryPush,
    });
  }
  throw new Error(
    `Unsupported sync backend "${backendName}". Currently supported backends: "git".`,
  );
}
