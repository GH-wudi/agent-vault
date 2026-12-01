/**
 * SessionDock 离线 Web 工作台构建脚本 (Offline Viewer HTML Builder)
 *
 * 使用 esbuild 将 `src/viewer/client.ts`（含 marked、highlight.js 14 种语言包与 DOMPurify）
 * 打包为浏览器 IIFE 脚本，再通过函数替换器安全注入 `src/viewer/ui-template.html`，
 * 原子生成 100% 离线、零外部 CDN 链接的 `src/viewer/ui.html`。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const CLIENT_ENTRY = path.join(PROJECT_ROOT, 'src', 'viewer', 'client.ts');
const TEMPLATE_PATH = path.join(PROJECT_ROOT, 'src', 'viewer', 'ui-template.html');
const OUTPUT_PATH = path.join(PROJECT_ROOT, 'src', 'viewer', 'ui.html');
const PLACEHOLDER = '/*__SESSION_DOCK_CLIENT_BUNDLE__*/';

/** 防止构建产物意外引入任何外部 CDN 资源 */
const FORBIDDEN_CDN_PATTERN =
  /https?:\/\/[^"'\s<>]*(?:cdn\.|unpkg\.com|jsdelivr\.net|googleapis\.com|cdnjs\.cloudflare\.com)/i;

/**
 * 构建离线 `src/viewer/ui.html` 文件。
 *
 * @returns 生成文件路径、最终 HTML 字节数与内联 JS 字节数
 */
export async function buildViewerHtml(): Promise<{
  outputPath: string;
  htmlBytes: number;
  jsBytes: number;
}> {
  if (!fs.existsSync(CLIENT_ENTRY)) {
    throw new Error(`Missing viewer client entry: ${CLIENT_ENTRY}`);
  }
  if (!fs.existsSync(TEMPLATE_PATH)) {
    throw new Error(`Missing viewer HTML template: ${TEMPLATE_PATH}`);
  }

  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  if (!template.includes(PLACEHOLDER)) {
    throw new Error(`Template "${TEMPLATE_PATH}" does not contain placeholder ${PLACEHOLDER}`);
  }

  const buildResult = await esbuild.build({
    entryPoints: [CLIENT_ENTRY],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    minify: true,
    platform: 'browser',
    legalComments: 'none',
  });

  const outputFile = buildResult.outputFiles?.[0];
  if (!outputFile) {
    throw new Error('esbuild produced no output for src/viewer/client.ts');
  }

  const bundledJs = outputFile.text;

  // 必须使用函数替换器 () => ...，避免压缩 JS 中的 $& / $' / $$ 被 String.replace 误解析；
  // 同时将 </script 转义为 <\/script，防止脚本字面量提前闭合外层 <script> 标签。
  const finalHtml = template.replace(PLACEHOLDER, () =>
    bundledJs.replace(/<\/script/gi, '<\\/script'),
  );

  if (FORBIDDEN_CDN_PATTERN.test(finalHtml)) {
    throw new Error('Built ui.html contains a forbidden external CDN URL.');
  }
  if (/>AV</.test(finalHtml)) {
    throw new Error('Built ui.html still contains legacy >AV< badge.');
  }

  // 通过同目录临时文件 + rename 原子落盘，避免运行中服务读到半截 HTML
  const tmpPath = `${OUTPUT_PATH}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, finalHtml, 'utf8');
  fs.renameSync(tmpPath, OUTPUT_PATH);

  return {
    outputPath: OUTPUT_PATH,
    htmlBytes: Buffer.byteLength(finalHtml, 'utf8'),
    jsBytes: Buffer.byteLength(bundledJs, 'utf8'),
  };
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    const res = await buildViewerHtml();
    const htmlKb = (res.htmlBytes / 1024).toFixed(1);
    const jsKb = (res.jsBytes / 1024).toFixed(1);
    process.stdout.write(
      `[build:viewer] Generated ${res.outputPath} (${htmlKb} KB HTML, ${jsKb} KB bundled JS)\n`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[build:viewer] Build failed: ${message}\n`);
    process.exit(1);
  }
}
