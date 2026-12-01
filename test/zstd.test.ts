/**
 * SessionDock `src/utils/{zstd,crypto,fs}.ts` 单元测试套件
 *
 * 覆盖：
 * - 空输入、单帧与多帧（120 帧）Zstd 拼接流解压，以及非零偏移 Uint8Array 视图
 * - 载荷内含假阳性 Zstd 魔数字节时按 RFC 8878 帧边界精确解析不误切分
 * - 严格模式（默认 `allowTruncatedTail: false`）下拒绝非 Zstd 流、损坏帧、尾部垃圾与截断帧
 * - 容错挽救模式（`allowTruncatedTail: true`）下在末尾帧被截断/损坏时挽救前面完整帧并触发 `onWarning`，
 *   同时对偏移 0 处完全非 Zstd 流仍保持拒绝
 * - `maxOutputBytes` 输出字节数安全上限校验
 * - `src/utils/crypto.ts` 新版 `'session-dock-e2ee-v1'` 往返加解密与旧版 `'agent-vault-e2ee-v1'` 无缝兼容解密
 * - `src/utils/fs.ts` 原子写入、路径穿越防护与两层文件锁（含陈旧锁回收）
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { EncryptedEnvelope } from '../src/types.ts';
import {
  DEFAULT_ARGON2_PARAMS,
  ENVELOPE_FORMAT,
  LEGACY_ENVELOPE_FORMAT,
  decryptBuffer,
  encryptBuffer,
  isEncryptedEnvelope,
} from '../src/utils/crypto.ts';
import {
  assertInsideBase,
  assertSafePathSegment,
  atomicWriteFileSync,
  withFileLock,
} from '../src/utils/fs.ts';
import {
  decompressZstdMultiFrame,
  decompressZstdMultiFrameText,
} from '../src/utils/zstd.ts';

/**
 * 构造包含单个未压缩 Raw 块的合法 Zstd 帧，使假阳性 Zstd 魔数字节直接暴露在压缩流中。
 */
function buildRawZstdFrame(payloadBuf: Buffer): Buffer {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // Frame_Header_Descriptor: Single_Segment_Flag=1 (bit 5 -> 0x20), FCS_Field_Size=0 (1 字节 FCS)
  const fhd = Buffer.from([0x20, payloadBuf.length]);
  // Block_Header (3 字节小端): Last_Block=1 (bit 0), Block_Type=0 (Raw, bits 1-2), Block_Size=len (bits 3+)
  const bhVal = (payloadBuf.length << 3) | 1;
  const bh = Buffer.from([bhVal & 0xff, (bhVal >> 8) & 0xff, (bhVal >> 16) & 0xff]);
  return Buffer.concat([magic, fhd, bh, payloadBuf]);
}

/**
 * 构造 RFC 8878 Skippable Frame，用于验证解压器正确跳过非数据元数据帧。
 */
function buildSkippableFrame(payloadBuf: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x184d2a50, 0);
  header.writeUInt32LE(payloadBuf.length, 4);
  return Buffer.concat([header, payloadBuf]);
}

test('decompressZstdMultiFrame handles empty buffers', () => {
  const outBuf = decompressZstdMultiFrame(Buffer.alloc(0));
  assert.equal(outBuf.length, 0);
  assert.equal(decompressZstdMultiFrameText(Buffer.alloc(0)), '');
});

test('decompressZstdMultiFrame decompresses single and multi-frame streams', () => {
  const single = zlib.zstdCompressSync(Buffer.from('single-frame-payload\n', 'utf8'));
  assert.equal(decompressZstdMultiFrameText(single), 'single-frame-payload\n');

  const lines = Array.from({ length: 120 }, (_, i) =>
    JSON.stringify({ seq: i, msg: `frame-line-${i}` }),
  );
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')));
  const combined = Buffer.concat(frames);

  // 多帧解压器完整恢复全部 120 帧
  const fullText = decompressZstdMultiFrameText(combined);
  assert.equal(fullText, `${lines.join('\n')}\n`);

  // 验证非零 byteOffset 的 Uint8Array 切片视图也能正确解压
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb]), combined, Buffer.from([0xcc])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 2, combined.length);
  assert.equal(decompressZstdMultiFrameText(view), `${lines.join('\n')}\n`);
});

test('decompressZstdMultiFrame skips false-positive magic bytes and skippable frames', () => {
  const payloadWithMagic = Buffer.concat([
    Buffer.from('before-magic-', 'utf8'),
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
    Buffer.from('-after-magic\n', 'utf8'),
  ]);
  const frame1 = buildRawZstdFrame(payloadWithMagic);
  const skippable = buildSkippableFrame(Buffer.from('metadata-skip', 'utf8'));
  const frame2 = zlib.zstdCompressSync(Buffer.from('second-frame\n', 'utf8'));
  const combined = Buffer.concat([frame1, skippable, frame2]);

  const out = decompressZstdMultiFrame(combined);
  assert.deepEqual(out, Buffer.concat([payloadWithMagic, Buffer.from('second-frame\n', 'utf8')]));
});

test('decompressZstdMultiFrame strictly rejects invalid/corrupt streams and bad types by default', () => {
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.from('not-zstd-data', 'utf8')),
    /Invalid Zstd stream/,
  );

  // 有效魔数但内容损坏
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])),
    /Invalid or corrupt Zstd frame/,
  );

  // 有效帧后紧跟非 Zstd 尾部垃圾
  const goodFrame = zlib.zstdCompressSync(Buffer.from('ok\n', 'utf8'));
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.concat([goodFrame, Buffer.from('trailing-junk')])),
    /Invalid or corrupt Zstd frame/,
  );

  // 有效帧后紧跟损坏的第 2 帧
  const badSecond = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff]);
  assert.throws(
    () => decompressZstdMultiFrame(Buffer.concat([goodFrame, badSecond])),
    /Invalid or corrupt Zstd frame/,
  );

  // 截断的真实帧
  assert.throws(
    () => decompressZstdMultiFrame(goodFrame.subarray(0, goodFrame.length - 2)),
    /Invalid or corrupt Zstd frame/,
  );

  assert.throws(
    () => decompressZstdMultiFrame('not-a-buffer' as unknown as Buffer),
    TypeError,
  );
});

test('decompressZstdMultiFrame salvages complete frames when allowTruncatedTail is enabled', () => {
  const frame1 = zlib.zstdCompressSync(Buffer.from('{"seq":1,"msg":"first"}\n', 'utf8'));
  const frame2 = zlib.zstdCompressSync(Buffer.from('{"seq":2,"msg":"second"}\n', 'utf8'));
  const frame3Full = zlib.zstdCompressSync(
    Buffer.from('{"seq":3,"msg":"incomplete-live-write-tail"}\n', 'utf8'),
  );
  // 模拟正在写入中的第 3 帧被腰斩截断
  const truncatedTail = frame3Full.subarray(0, Math.max(5, Math.floor(frame3Full.length / 2)));
  const liveStream = Buffer.concat([frame1, frame2, truncatedTail]);

  // 严格模式必须报错
  assert.throws(() => decompressZstdMultiFrameText(liveStream), /Invalid or corrupt Zstd frame/);

  // 容错模式挽救前 2 帧完整数据并上报 warning
  const warnings: string[] = [];
  const salvaged = decompressZstdMultiFrameText(liveStream, {
    allowTruncatedTail: true,
    onWarning: (msg) => warnings.push(msg),
  });
  assert.equal(salvaged, '{"seq":1,"msg":"first"}\n{"seq":2,"msg":"second"}\n');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /Salvaged 2 complete Zstd frame/);

  // 偏移 0 连 Zstd 魔数都没有时，即使开启 allowTruncatedTail 也必须拒绝
  assert.throws(
    () => decompressZstdMultiFrameText(Buffer.from('plain text', 'utf8'), { allowTruncatedTail: true }),
    /Invalid Zstd stream/,
  );
});

test('decompressZstdMultiFrame enforces maxOutputBytes limit', () => {
  const frame1 = zlib.zstdCompressSync(Buffer.from('a'.repeat(500), 'utf8'));
  const frame2 = zlib.zstdCompressSync(Buffer.from('b'.repeat(500), 'utf8'));
  const combined = Buffer.concat([frame1, frame2]);

  assert.throws(
    () => decompressZstdMultiFrame(combined, { maxOutputBytes: 700, allowTruncatedTail: true }),
    /exceeds maxOutputBytes/,
  );

  const ok = decompressZstdMultiFrame(combined, { maxOutputBytes: 1000 });
  assert.equal(ok.length, 1000);
});

test('crypto envelope encryptBuffer/decryptBuffer round-trips with Argon2id + AES-256-GCM', () => {
  assert.equal(DEFAULT_ARGON2_PARAMS.memory, 65_536);
  assert.equal(DEFAULT_ARGON2_PARAMS.passes, 3);
  assert.equal(DEFAULT_ARGON2_PARAMS.parallelism, 1);
  assert.equal(DEFAULT_ARGON2_PARAMS.tagLength, 32);

  const payload = Buffer.from('{"session":"dsh-123","secret":"top-secret"}', 'utf8');
  const envelope = encryptBuffer(payload, 'correct-horse-battery-staple', {
    memory: 1024,
    passes: 1,
    parallelism: 1,
    aad: 'dsh-relay:dsh-123',
  });

  assert.equal(isEncryptedEnvelope(envelope), true);
  assert.equal(envelope.format, ENVELOPE_FORMAT);
  assert.equal(envelope.format, 'session-dock-e2ee-v1');
  assert.equal(envelope.kdf, 'argon2id');
  assert.equal(envelope.cipher, 'aes-256-gcm');

  const decrypted = decryptBuffer(envelope, 'correct-horse-battery-staple', {
    expectedAad: 'dsh-relay:dsh-123',
  });
  assert.deepEqual(decrypted, payload);

  // 向后兼容测试：构造历史 'agent-vault-e2ee-v1' 格式信封，验证 decryptBuffer 可无缝解密
  const legacySalt = crypto.randomBytes(16);
  const legacyIv = crypto.randomBytes(12);
  const legacyKey = crypto.argon2Sync('argon2id', {
    message: Buffer.from('legacy-pass', 'utf8'),
    nonce: legacySalt,
    memory: 1024,
    passes: 1,
    parallelism: 1,
    tagLength: 32,
  });
  const legacyCipher = crypto.createCipheriv('aes-256-gcm', legacyKey, legacyIv);
  legacyCipher.setAAD(Buffer.from(`${LEGACY_ENVELOPE_FORMAT}\0dsh:legacy`, 'utf8'));
  const legacyCt = Buffer.concat([
    legacyCipher.update(Buffer.from('legacy-payload', 'utf8')),
    legacyCipher.final(),
  ]);
  const legacyEnvelope: EncryptedEnvelope = {
    format: LEGACY_ENVELOPE_FORMAT,
    kdf: 'argon2id',
    kdfParams: { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 },
    cipher: 'aes-256-gcm',
    salt: legacySalt.toString('base64'),
    iv: legacyIv.toString('base64'),
    tag: legacyCipher.getAuthTag().toString('base64'),
    ciphertext: legacyCt.toString('base64'),
    aad: 'dsh:legacy',
  };
  assert.equal(isEncryptedEnvelope(legacyEnvelope), true);
  assert.equal(
    decryptBuffer(legacyEnvelope, 'legacy-pass', { expectedAad: 'dsh:legacy' }).toString('utf8'),
    'legacy-payload',
  );
  // 篡改信封 format 字段（跨协议降级/升级伪造）必须触发 GCM 验签失败
  assert.throws(
    () =>
      decryptBuffer(
        { ...legacyEnvelope, format: ENVELOPE_FORMAT },
        'legacy-pass',
        { expectedAad: 'dsh:legacy' },
      ),
    /Failed to decrypt/,
  );

  // 错误口令必须拒绝
  assert.throws(
    () => decryptBuffer(envelope, 'wrong-passphrase'),
    /Failed to decrypt/,
  );

  // AAD 不匹配必须拒绝
  assert.throws(
    () => decryptBuffer(envelope, 'correct-horse-battery-staple', { expectedAad: 'other' }),
    /AAD mismatch/,
  );

  // 密文篡改必须触发 GCM 认证失败
  const tampered = {
    ...envelope,
    ciphertext: Buffer.from('tampered-bytes').toString('base64'),
  };
  assert.throws(
    () => decryptBuffer(tampered, 'correct-horse-battery-staple'),
    /Failed to decrypt/,
  );
});

test('fs helpers enforce atomic writes, path safety, and file lock serialization with stale recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-core-utils-'));
  try {
    // 原子写入
    const targetFile = path.join(tmpDir, 'nested', 'state.json');
    atomicWriteFileSync(targetFile, '{"ok":true}\n', 'utf8');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"ok":true}\n');

    // 路径安全断言
    const inside = assertInsideBase(tmpDir, path.join(tmpDir, 'nested', 'state.json'));
    assert.equal(inside, path.resolve(targetFile));
    assert.throws(() => assertInsideBase(tmpDir, path.join(tmpDir, '..', 'escape.json')), /Path traversal/);
    assert.equal(assertSafePathSegment('session_01-a.b'), 'session_01-a.b');
    assert.throws(() => assertSafePathSegment('../bad'));
    assert.throws(() => assertSafePathSegment('a/b'));
    assert.throws(() => assertSafePathSegment('C:drive'));

    // 进程内互斥串行化 + 跨进程锁文件清理
    const lockPath = path.join(tmpDir, '.local', 'sync.lock');
    const order: string[] = [];
    await Promise.all([
      withFileLock(lockPath, async () => {
        order.push('start-1');
        await new Promise((r) => setTimeout(r, 40));
        order.push('end-1');
      }),
      withFileLock(lockPath, async () => {
        order.push('start-2');
        order.push('end-2');
      }),
    ]);
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
    assert.equal(fs.existsSync(lockPath), false);

    // 陈旧锁文件（stale）自动回收
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, hostname: os.hostname() }), 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const recovered = await withFileLock(
      lockPath,
      () => 'recovered',
      { staleMs: 1_000, timeoutMs: 2_000, pollIntervalMs: 20 },
    );
    assert.equal(recovered, 'recovered');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
