import zlib from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

const DICT_ID_BYTES = [0, 1, 2, 4];
const FCS_BYTES_BY_FLAG = [0, 2, 4, 8];

function toBuffer(input) {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected a Buffer or Uint8Array for Zstd decompression');
}

/**
 * Walk a single Zstd (or skippable) frame header and block headers per RFC 8878
 * to determine its exact byte end offset without mis-splitting on false-positive
 * magic bytes inside payloads or silently accepting truncated frames.
 */
function findZstdFrameEnd(buf, start) {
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

  const fhd = buf[pos];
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
    pos += 1; // Window_Descriptor
  }
  pos += DICT_ID_BYTES[dictIdFlag];
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : FCS_BYTES_BY_FLAG[fcsFlag];

  if (pos > buf.length) {
    throw new Error(`Invalid or corrupt Zstd frame: truncated frame header at offset ${start}`);
  }

  let lastBlock = 0;
  while (!lastBlock) {
    if (pos + 3 > buf.length) {
      throw new Error(`Invalid or corrupt Zstd frame: truncated block header at offset ${pos}`);
    }
    const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    pos += 3;

    lastBlock = bh & 0x01;
    const blockType = (bh >> 1) & 0x03;
    const blockSize = bh >> 3;

    if (blockType === 3) {
      throw new Error(`Invalid or corrupt Zstd frame: reserved block type at offset ${pos - 3}`);
    }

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
 * Decompress a concatenated multi-frame Zstd stream into a single Buffer.
 * Node's built-in `zlib.zstdDecompressSync` only reads the first Zstd frame in
 * a multi-frame stream (and can silently return partial data on truncated frames),
 * so we frame-walk per RFC 8878 and decompress each exact frame slice.
 */
export function decompressZstdMultiFrame(input) {
  const buf = toBuffer(input);
  if (buf.length === 0) {
    return Buffer.alloc(0);
  }

  const chunks = [];
  let pos = 0;
  while (pos < buf.length) {
    const { end, skippable } = findZstdFrameEnd(buf, pos);
    if (!skippable) {
      try {
        chunks.push(zlib.zstdDecompressSync(buf.subarray(pos, end)));
      } catch (err) {
        throw new Error(`Invalid or corrupt Zstd frame at offset ${pos}: ${err.message}`);
      }
    }
    pos = end;
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

/**
 * Decompress a concatenated multi-frame Zstd stream directly to UTF-8 text.
 */
export function decompressZstdMultiFrameText(input) {
  const out = decompressZstdMultiFrame(input);
  return out.length === 0 ? '' : out.toString('utf8');
}
