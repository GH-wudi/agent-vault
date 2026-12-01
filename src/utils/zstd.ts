/**
 * SessionDock RFC 8878 多帧 Zstd 解压模块 (Multi-Frame Zstd Decompressor)
 *
 * 为什么在 Node.js 26 LTS 上仍然必须保留手写 RFC 8878 帧边界解析？
 * -----------------------------------------------------------------------------
 * 1. 历史原因：早期 Node.js（v22/v24）的 `zlib.zstdDecompressSync` 仅解码多帧流中的第 1 帧。
 * 2. Node.js 26 LTS 实测行为差异：虽然 Node 26 的 `zlib.zstdDecompressSync` 已能解码干净的多帧流，
 *    但面对现实场景仍有两大缺陷：
 *    - **无法挽救实时写入的截断尾帧**：当 DSH 正在向 `events.jsonl.zst` 追加新一帧时，原生 API 会直接
 *      抛出 `unexpected end of file` 并丢弃前面所有完整帧；而本模块在 `allowTruncatedTail: true` 下
 *      可逐帧挽救所有已落盘的完整帧并上报告警；
 *    - **静默忽略尾部非 Zstd 垃圾字节**：在合法帧后拼接非法字节时，原生 `zlib.zstdDecompressSync`
 *      会静默成功而不报错；本模块默认严格模式（`allowTruncatedTail: false`）会按 RFC 8878 精确校验
 *      每一帧边界并拒绝任何损坏或尾部脏数据。
 *
 * 本模块严格按 RFC 8878 第 3.1.1 节步进每帧的 Frame_Header_Descriptor、Window_Descriptor、
 * Dictionary_ID、Frame_Content_Size、逐块 Block_Header（Raw/RLE/Compressed）与可选 4 字节
 * Content_Checksum（同时跳过 Skippable Frames），精确定位每帧起止偏移，避免载荷中偶然出现
 * `0x28 0xB5 0x2F 0xFD` 魔数导致误切分，再逐帧交给 `zlib.zstdDecompressSync` 解压。
 */

import zlib from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

const DICT_ID_BYTES = [0, 1, 2, 4] as const;
const FCS_BYTES_BY_FLAG = [0, 2, 4, 8] as const;

/** 多帧 Zstd 解压可选参数 */
export interface DecompressZstdOptions {
  /**
   * 为 `true` 时，若末尾帧因写入端尚未落盘完毕而被截断或损坏，
   * 将挽救前面所有已完整解压的帧并通过 `onWarning` 上报；
   * 默认 `false`（严格模式，任何截断或损坏均抛出异常）。
   */
  allowTruncatedTail?: boolean;
  /** 最大允许解压输出总字节数（防止恶意压缩炸弹耗尽内存） */
  maxOutputBytes?: number;
  /** 挽救尾部截断帧时的告警回调 */
  onWarning?: (message: string) => void;
}

interface FrameSlice {
  end: number;
  skippable: boolean;
}

function toBuffer(input: Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected a Buffer or Uint8Array for Zstd decompression');
}

/**
 * 依据 RFC 8878 步进单个 Zstd（或 Skippable）帧头与块头，返回精确的帧结束偏移量。
 * 不依赖魔数搜索，因此载荷中出现假阳性 Zstd 魔数字节不会被误判为新帧起点。
 */
function findZstdFrameEnd(buf: Buffer, start: number): FrameSlice {
  if (start + 4 > buf.length) {
    throw new Error(`Invalid or corrupt Zstd frame: truncated header at offset ${start}`);
  }

  const magic = buf.readUInt32LE(start);
  if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
    if (start + 8 > buf.length) {
      throw new Error(`Invalid or corrupt Zstd skippable frame at offset ${start}`);
    }
    const size = buf.readUInt32LE(start + 4);
    const end = start + 8 + size;
    if (end > buf.length) {
      throw new Error(`Invalid or corrupt Zstd skippable frame payload at offset ${start}`);
    }
    return { end, skippable: true };
  }

  if (magic !== ZSTD_MAGIC) {
    if (start === 0) {
      throw new Error('Invalid Zstd stream: missing Zstd frame magic header at offset 0');
    }
    throw new Error(`Invalid or corrupt Zstd frame: unexpected magic at offset ${start}`);
  }

  let pos = start + 4;
  if (pos >= buf.length) {
    throw new Error(`Invalid or corrupt Zstd frame: missing descriptor at offset ${start}`);
  }

  const fhd = buf[pos]!;
  pos += 1;

  const fcsFlag = (fhd >> 6) & 0x03;
  const singleSegment = (fhd >> 5) & 0x01;
  const reserved = (fhd >> 3) & 0x01;
  const checksumFlag = (fhd >> 2) & 0x01;
  const dictIdFlag = fhd & 0x03;

  if (reserved !== 0) {
    throw new Error(`Invalid or corrupt Zstd frame: reserved header bit set at offset ${start}`);
  }

  if (!singleSegment) {
    pos += 1; // Window_Descriptor (1 byte)
  }
  pos += DICT_ID_BYTES[dictIdFlag]!;
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : FCS_BYTES_BY_FLAG[fcsFlag]!;

  if (pos > buf.length) {
    throw new Error(`Invalid or corrupt Zstd frame: truncated frame header at offset ${start}`);
  }

  let lastBlock = 0;
  while (!lastBlock) {
    if (pos + 3 > buf.length) {
      throw new Error(`Invalid or corrupt Zstd frame: truncated block header at offset ${pos}`);
    }
    const bh = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
    pos += 3;

    lastBlock = bh & 0x01;
    const blockType = (bh >> 1) & 0x03;
    const blockSize = bh >> 3;

    if (blockType === 3) {
      throw new Error(`Invalid or corrupt Zstd frame: reserved block type at offset ${pos - 3}`);
    }

    // Block_Type == 1 为 RLE 块：仅占 1 字节载荷，解压后重复 blockSize 次
    const payloadBytes = blockType === 1 ? 1 : blockSize;
    pos += payloadBytes;
    if (pos > buf.length) {
      throw new Error(
        `Invalid or corrupt Zstd frame: truncated block payload at offset ${pos - payloadBytes}`,
      );
    }
  }

  if (checksumFlag) {
    pos += 4;
    if (pos > buf.length) {
      throw new Error(`Invalid or corrupt Zstd frame: truncated checksum at offset ${pos - 4}`);
    }
  }

  return { end: pos, skippable: false };
}

/**
 * 将多帧拼接的 Zstd 字节流完整解压为单个 Buffer。
 *
 * 当 `options.allowTruncatedTail === true` 时：
 * - 若偏移 0 即非 Zstd 魔数（完全不是 Zstd 流），仍抛出 `Invalid Zstd stream`；
 * - 若已拥有有效 Zstd 魔数但尾部帧被截断/损坏（常见于 DSH 实时追加写入瞬间），
 *   则保留此前所有已成功解压的完整帧，并调用 `options.onWarning` 通知调用方。
 */
export function decompressZstdMultiFrame(
  input: Buffer | Uint8Array,
  options: DecompressZstdOptions = {},
): Buffer {
  const buf = toBuffer(input);
  if (buf.length === 0) {
    return Buffer.alloc(0);
  }

  const allowTruncatedTail = Boolean(options.allowTruncatedTail);
  const maxOutputBytes =
    typeof options.maxOutputBytes === 'number' &&
    Number.isFinite(options.maxOutputBytes) &&
    options.maxOutputBytes > 0
      ? Math.floor(options.maxOutputBytes)
      : undefined;

  const chunks: Buffer[] = [];
  let totalOutputBytes = 0;
  let pos = 0;

  while (pos < buf.length) {
    let frame: FrameSlice;
    try {
      frame = findZstdFrameEnd(buf, pos);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 偏移 0 连有效魔数都没有时，说明根本不是 Zstd 文件，即使开启 allowTruncatedTail 也应报错
      const isInvalidStreamAtZero = pos === 0 && msg.includes('Invalid Zstd stream');
      if (allowTruncatedTail && !isInvalidStreamAtZero) {
        options.onWarning?.(
          `Salvaged ${chunks.length} complete Zstd frame(s); ignored truncated/corrupt tail at offset ${pos}: ${msg}`,
        );
        break;
      }
      throw err;
    }

    if (!frame.skippable) {
      let decoded: Buffer;
      try {
        const remaining =
          maxOutputBytes !== undefined ? maxOutputBytes - totalOutputBytes : undefined;
        decoded =
          remaining !== undefined
            ? zlib.zstdDecompressSync(buf.subarray(pos, frame.end), {
                maxOutputLength: Math.max(1, remaining),
              })
            : zlib.zstdDecompressSync(buf.subarray(pos, frame.end));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 超出 maxOutputBytes 属于安全限制，绝不应被 allowTruncatedTail 吞掉
        if (
          maxOutputBytes !== undefined &&
          (msg.includes('Cannot create a Buffer larger than') ||
            msg.includes('maxOutputLength') ||
            (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE'))
        ) {
          throw new Error(
            `Zstd decompressed output exceeds maxOutputBytes (${maxOutputBytes}) at offset ${pos}`,
          );
        }
        if (allowTruncatedTail && pos > 0) {
          options.onWarning?.(
            `Salvaged ${chunks.length} complete Zstd frame(s); failed to decode trailing frame at offset ${pos}: ${msg}`,
          );
          break;
        }
        throw new Error(`Invalid or corrupt Zstd frame at offset ${pos}: ${msg}`);
      }

      totalOutputBytes += decoded.length;
      if (maxOutputBytes !== undefined && totalOutputBytes > maxOutputBytes) {
        throw new Error(
          `Zstd decompressed output exceeds maxOutputBytes (${maxOutputBytes}) at offset ${pos}`,
        );
      }
      chunks.push(decoded);
    }

    pos = frame.end;
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

/**
 * 将多帧拼接的 Zstd 字节流直接解压为 UTF-8 文本。
 */
export function decompressZstdMultiFrameText(
  input: Buffer | Uint8Array,
  options: DecompressZstdOptions = {},
): string {
  const out = decompressZstdMultiFrame(input, options);
  return out.length === 0 ? '' : out.toString('utf8');
}
