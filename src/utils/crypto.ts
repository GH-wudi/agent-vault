/**
 * SessionDock 端到端加密信封模块 (Argon2id + AES-256-GCM E2EE Envelope)
 *
 * 基于 Node.js 26 原生 `crypto.argon2Sync('argon2id', ...)` 与 `aes-256-gcm` 实现，
 * 零外部加密依赖，默认采用 OWASP 推荐强度参数（64 MiB 内存、3 轮迭代、1 并行度、32 字节密钥），
 * 同时支持在单元测试中传入较低内存/轮数参数以加速执行。
 *
 * 新加密的信封统一使用 `'session-dock-e2ee-v1'` 格式标识；解密端同时向后兼容历史
 * `'agent-vault-e2ee-v1'` 格式信封，确保平滑过渡。
 */

import crypto from 'node:crypto';
import type { EncryptedEnvelope, EncryptedEnvelopeFormat } from '../types.ts';

/** 当前主加密信封格式标识（SessionDock） */
export const ENVELOPE_FORMAT = 'session-dock-e2ee-v1' as const;

/** 旧版兼容加密信封格式标识（仅用于解密既有历史加密包） */
export const LEGACY_ENVELOPE_FORMAT = 'agent-vault-e2ee-v1' as const;

/** 支持解密的全部信封格式集合 */
const SUPPORTED_ENVELOPE_FORMATS: ReadonlySet<string> = new Set<EncryptedEnvelopeFormat>([
  ENVELOPE_FORMAT,
  LEGACY_ENVELOPE_FORMAT,
]);

/** 默认 Argon2id KDF 参数（64 MiB / 3 passes / parallelism 1 / 256-bit key） */
export const DEFAULT_ARGON2_PARAMS = {
  memory: 65_536,
  passes: 3,
  parallelism: 1,
  tagLength: 32,
} as const;

/** 防止不可信信封通过极端 KDF 参数触发内存/CPU DoS 的安全上限 */
const MAX_ALLOWED_MEMORY_KIB = 1024 * 1024; // 1 GiB
const MAX_ALLOWED_PASSES = 64;
const MAX_ALLOWED_PARALLELISM = 16;

const SALT_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/** `encryptBuffer` 可选参数 */
export interface EncryptOptions {
  /** Argon2id 内存开销（KiB），默认 65536 (64 MiB) */
  memory?: number;
  /** Argon2id 迭代轮数，默认 3 */
  passes?: number;
  /** Argon2id 并行度，默认 1 */
  parallelism?: number;
  /** 派生密钥长度（字节），AES-256-GCM 固定需要 32 */
  tagLength?: number;
  /** 可选附加认证数据（AAD），会与密文一起参与 GCM 完整性校验 */
  aad?: string;
}

/** `decryptBuffer` 可选参数 */
export interface DecryptOptions {
  /** 若指定，则要求信封中携带完全一致的 AAD，否则直接拒绝解密 */
  expectedAad?: string;
}

function assertPositiveInt(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid Argon2 parameter "${name}": expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

function buildGcmAad(format: EncryptedEnvelopeFormat, aad: string | undefined): Buffer {
  // 始终将信封协议格式头纳入 GCM AAD，既防止跨协议重放篡改，又使旧版信封可用其自身 format 无缝验签
  return Buffer.from(aad !== undefined ? `${format}\0${aad}` : format, 'utf8');
}

/**
 * 运行时类型守卫：判断任意 JSON 对象是否为合法的 `EncryptedEnvelope`
 * （同时识别新版 `'session-dock-e2ee-v1'` 与历史兼容格式 `'agent-vault-e2ee-v1'`）。
 */
export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.format !== 'string' ||
    !SUPPORTED_ENVELOPE_FORMATS.has(obj.format) ||
    obj.kdf !== 'argon2id' ||
    obj.cipher !== 'aes-256-gcm'
  ) {
    return false;
  }
  if (
    typeof obj.salt !== 'string' ||
    typeof obj.iv !== 'string' ||
    typeof obj.tag !== 'string' ||
    typeof obj.ciphertext !== 'string'
  ) {
    return false;
  }
  if (obj.aad !== undefined && typeof obj.aad !== 'string') {
    return false;
  }
  const params = obj.kdfParams;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return false;
  }
  const p = params as Record<string, unknown>;
  return (
    typeof p.memory === 'number' &&
    Number.isInteger(p.memory) &&
    p.memory > 0 &&
    typeof p.passes === 'number' &&
    Number.isInteger(p.passes) &&
    p.passes > 0 &&
    typeof p.parallelism === 'number' &&
    Number.isInteger(p.parallelism) &&
    p.parallelism > 0 &&
    p.tagLength === 32
  );
}

/**
 * 使用 Argon2id + AES-256-GCM 加密明文字节流并返回可 JSON 序列化的 `EncryptedEnvelope`。
 */
export function encryptBuffer(
  plaintext: Buffer | Uint8Array,
  passphrase: string,
  options: EncryptOptions = {},
): EncryptedEnvelope {
  if (!(plaintext instanceof Uint8Array)) {
    throw new TypeError('Expected plaintext to be a Buffer or Uint8Array');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase must be a non-empty string');
  }

  const memory = assertPositiveInt(
    options.memory ?? DEFAULT_ARGON2_PARAMS.memory,
    'memory',
    8,
    MAX_ALLOWED_MEMORY_KIB,
  );
  const passes = assertPositiveInt(
    options.passes ?? DEFAULT_ARGON2_PARAMS.passes,
    'passes',
    1,
    MAX_ALLOWED_PASSES,
  );
  const parallelism = assertPositiveInt(
    options.parallelism ?? DEFAULT_ARGON2_PARAMS.parallelism,
    'parallelism',
    1,
    MAX_ALLOWED_PARALLELISM,
  );
  const tagLength = options.tagLength ?? DEFAULT_ARGON2_PARAMS.tagLength;
  if (tagLength !== 32) {
    throw new RangeError(`AES-256-GCM requires tagLength=32, got ${tagLength}`);
  }

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const key = crypto.argon2Sync('argon2id', {
    message: Buffer.from(passphrase, 'utf8'),
    nonce: salt,
    memory,
    passes,
    parallelism,
    tagLength,
  });

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(buildGcmAad(ENVELOPE_FORMAT, options.aad));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const envelope: EncryptedEnvelope = {
      format: ENVELOPE_FORMAT,
      kdf: 'argon2id',
      kdfParams: { memory, passes, parallelism, tagLength },
      cipher: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: authTag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
    if (options.aad !== undefined) {
      envelope.aad = options.aad;
    }
    return envelope;
  } finally {
    // 擦除内存中的派生密钥，缩小敏感材料驻留窗口
    key.fill(0);
  }
}

/**
 * 校验并解密 `EncryptedEnvelope`（支持新版 `'session-dock-e2ee-v1'` 与旧版 `'agent-vault-e2ee-v1'`），
 * 返回原始明文 Buffer。若口令错误、密文/认证标签被篡改或 AAD 不匹配，均抛出明确的解密异常。
 */
export function decryptBuffer(
  envelope: EncryptedEnvelope,
  passphrase: string,
  options: DecryptOptions = {},
): Buffer {
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error('Invalid SessionDock encrypted envelope format');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase must be a non-empty string');
  }
  if (options.expectedAad !== undefined && envelope.aad !== options.expectedAad) {
    throw new Error('Encrypted envelope AAD mismatch');
  }

  const memory = assertPositiveInt(envelope.kdfParams.memory, 'memory', 8, MAX_ALLOWED_MEMORY_KIB);
  const passes = assertPositiveInt(envelope.kdfParams.passes, 'passes', 1, MAX_ALLOWED_PASSES);
  const parallelism = assertPositiveInt(
    envelope.kdfParams.parallelism,
    'parallelism',
    1,
    MAX_ALLOWED_PARALLELISM,
  );
  const tagLength = envelope.kdfParams.tagLength;

  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  if (salt.length < 8) {
    throw new Error('Invalid encrypted envelope: salt is too short');
  }
  if (iv.length !== GCM_IV_BYTES) {
    throw new Error(`Invalid encrypted envelope: expected ${GCM_IV_BYTES}-byte IV`);
  }
  if (authTag.length !== GCM_TAG_BYTES) {
    throw new Error(`Invalid encrypted envelope: expected ${GCM_TAG_BYTES}-byte auth tag`);
  }

  const key = crypto.argon2Sync('argon2id', {
    message: Buffer.from(passphrase, 'utf8'),
    nonce: salt,
    memory,
    passes,
    parallelism,
    tagLength,
  });

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(buildGcmAad(envelope.format, envelope.aad));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(
      'Failed to decrypt SessionDock envelope: wrong passphrase or corrupted/tampered data',
    );
  } finally {
    key.fill(0);
  }
}
