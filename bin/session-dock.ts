#!/usr/bin/env node
/**
 * SessionDock CLI 可执行入口 (`bin/session-dock.ts`)
 *
 * 在 Node 26 原生 TypeScript 运行时下直接启动 SessionDock CLI：
 * 1. 先通过 `assertSupportedNodeVersion(26)` 校验最低 Node 版本；
 * 2. 妥善处理 stdout `EPIPE`（例如管道至 `head` / `Select-Object` 提前关闭时）；
 * 3. 调用 `runCli()` 并映射退出码，异常仅写入 stderr。
 */

import { runCli } from '../src/cli.ts';
import { assertSupportedNodeVersion } from '../src/config.ts';

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err && err.code === 'EPIPE') {
    process.exit(0);
  }
});

try {
  assertSupportedNodeVersion(26);
  const exitCode = await runCli(process.argv.slice(2));
  if (typeof exitCode === 'number' && exitCode !== 0) {
    process.exitCode = exitCode;
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exitCode = 1;
}
