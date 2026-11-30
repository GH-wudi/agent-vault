import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  decompressZstdMultiFrame,
  decompressZstdMultiFrameText,
} from '../src/utils/zstd.mjs';

/**
 * Construct a valid Zstd frame containing a single uncompressed (Raw) block
 * so that exact payload bytes (including false-positive Zstd magic bytes)
 * appear inside the compressed frame stream itself.
 */
function buildRawZstdFrame(payloadBuf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // Frame_Header_Descriptor: Single_Segment_Flag=1 (bit 5 -> 0x20), FCS_Field_Size=0 (1 byte FCS)
  const fhd = Buffer.from([0x20, payloadBuf.length]);
  // Block_Header (3 bytes LE): Last_Block=1 (bit 0), Block_Type=0 (Raw, bits 1-2), Block_Size=len (bits 3+)
  const bhVal = (payloadBuf.length << 3) | 1;
  const bh = Buffer.from([bhVal & 0xff, (bhVal >> 8) & 0xff, (bhVal >> 16) & 0xff]);
  return Buffer.concat([magic, fhd, bh, payloadBuf]);
}

test('decompressZstdMultiFrame handles empty buffers', () => {
  const outBuf = decompressZstdMultiFrame(Buffer.alloc(0));
  assert.equal(outBuf.length, 0);
  assert.equal(decompressZstdMultiFrameText(Buffer.alloc(0)), '');
});

test('decompressZstdMultiFrame decompresses single and multi-frame streams', () => {
  const lines = Array.from({ length: 120 }, (_, i) =>
    JSON.stringify({ seq: i, msg: `frame-line-${i}` }),
  );
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')));
  const combined = Buffer.concat(frames);

  // Confirm Node's built-in zstdDecompressSync only returns the first frame
  const nativeFirstOnly = zlib.zstdDecompressSync(combined).toString('utf8');
  assert.equal(nativeFirstOnly, `${lines[0]}\n`);

  // Multi-frame decompressor recovers all 120 frames
  const fullText = decompressZstdMultiFrameText(combined);
  assert.equal(fullText, `${lines.join('\n')}\n`);

  // Also works for a sliced Uint8Array view with non-zero byteOffset
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb]), combined, Buffer.from([0xcc])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 2, combined.length);
  assert.equal(decompressZstdMultiFrameText(view), `${lines.join('\n')}\n`);
});

test('decompressZstdMultiFrame skips false-positive magic bytes inside frame payloads', () => {
  const payloadWithMagic = Buffer.concat([
    Buffer.from('before-magic-', 'utf8'),
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
    Buffer.from('-after-magic\n', 'utf8'),
  ]);
  const frame1 = buildRawZstdFrame(payloadWithMagic);
  const frame2 = zlib.zstdCompressSync(Buffer.from('second-frame\n', 'utf8'));
  const combined = Buffer.concat([frame1, frame2]);

  const out = decompressZstdMultiFrame(combined);
  assert.deepEqual(out, Buffer.concat([payloadWithMagic, Buffer.from('second-frame\n', 'utf8')]));
});

test('decompressZstdMultiFrame rejects invalid/corrupt streams and bad types', () => {
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.from('not-zstd-data', 'utf8')),
    /Invalid Zstd stream/,
  );

  // Corrupt frame starting with valid magic
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])),
    /Invalid or corrupt Zstd frame/,
  );

  // Valid frame followed by trailing non-Zstd garbage
  const goodFrame = zlib.zstdCompressSync(Buffer.from('ok\n', 'utf8'));
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.concat([goodFrame, Buffer.from('trailing-junk')])),
    /Invalid or corrupt Zstd frame/,
  );

  // Valid frame followed by corrupt frame with magic
  const badSecond = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff]);
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.concat([goodFrame, badSecond])),
    /Invalid or corrupt Zstd frame/,
  );

  // Truncated real frame
  assert.throws(
    () => decompressZstdMultiFrame(goodFrame.subarray(0, goodFrame.length - 2)),
    /Invalid or corrupt Zstd frame/,
  );

  assert.throws(() => decompressZstdMultiFrame('not-a-buffer'), TypeError);
});
