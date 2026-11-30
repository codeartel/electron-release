#!/usr/bin/env node
/**
 * 端到端加密黄金向量生成（M3 契约 §6，四端共享基线）
 *
 * 用途：
 * - electron 用 src/crypto-core.ts（@noble 纯 JS 实现）跑一组确定性用例，
 *   生成期望输出向量（base64 编码的二进制）
 * - M5 由 sync 脚本分发 android/ios/harmony 测试资源，三端跑同一向量集逐字节比对
 * - 密码学规格变更（信封布局/KDF 参数/AAD 模板）必须重跑本脚本，差异逐字节可控
 *
 * 用法：
 *   node scripts/gen-crypto-vectors.mjs [输出路径]
 *   默认输出：test/crypto-vectors.json
 *
 * 说明：
 * - 输入全部确定性（固定种子伪随机＋固定 nonce），向量文件可直接入库
 * - fn 分发面：argon2id / hkdf / contentAad / wrapAad / seal / open / keyCheck
 * - 拒绝例统一走 open，expect { ok:false }（错钥/tag 翻转/AAD 篡改/版本字节/截断）
 */
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(rootDir, 'test', 'crypto-vectors.json');

/* crypto-core 是 TS：先 esbuild 打成临时 cjs 再 require（与测试打包同口径） */
const bundlePath = path.join(rootDir, '.dbg', 'gen-crypto-core.cjs');
buildSync({
  entryPoints: [path.join(rootDir, 'src', 'crypto-core.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundlePath,
  logLevel: 'silent'
});
const require = createRequire(import.meta.url);
const core = require(bundlePath);

const enc = (buf) => Buffer.from(buf).toString('base64');
const dec = (text) => new Uint8Array(Buffer.from(text, 'base64'));
const txt = (s) => new TextEncoder().encode(s);

/** 固定种子 LCG 伪随机字节（跨平台确定性，与 gen-history-vectors 同口径） */
function prngBytes(len, seed) {
  const out = Buffer.alloc(len);
  let state = seed >>> 0;
  for (let i = 0; i < len; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

const cases = [];
const push = (name, fn, args, expect) => cases.push({ name, fn, args, expect });

const USER = 'user-vector';
const VAULT = 'vault-alpha';
const PATH = 'editor/doc-1.sli';
const BLOB = 'blob-0001';
const masterKey = prngBytes(32, 201);

// ---------------------------------------------------------------------------
// 1. argon2id：冻结参数（m=65536, t=3, p=4, version=0x13）→ dk
// ---------------------------------------------------------------------------
const argonPasswords = ['correct horse battery staple', '', '密码🔐αβγ-2026'];
argonPasswords.forEach((password, i) => {
  const salt = prngBytes(16, 101 + i);
  const dk = core.deriveWrappingKey(password, salt);
  push(`argon2id/case-${i}`, 'argon2id', { password, salt: enc(salt) }, { dk: enc(dk) });
});

// ---------------------------------------------------------------------------
// 2. hkdf：固定 salt/info 模板，两库不同 info → 不同 vaultKey
// ---------------------------------------------------------------------------
for (const vaultId of [VAULT, 'vault-beta']) {
  const vaultKey = core.deriveVaultKey(masterKey, vaultId);
  push(`hkdf/${vaultId}`, 'hkdf', { masterKey: enc(masterKey), vaultId }, { vaultKey: enc(vaultKey) });
}

// ---------------------------------------------------------------------------
// 3. AAD 构造：内容串/包裹串逐字节锁定
// ---------------------------------------------------------------------------
const aadArgs = { userId: USER, vaultId: VAULT, path: PATH, blobId: BLOB, keyVersion: 1 };
const contentAadBytes = core.contentAad(USER, VAULT, PATH, BLOB, 1);
push('aad/content', 'contentAad', aadArgs, { aad: enc(contentAadBytes) });
const wrapAadBytes = core.wrapAad(USER, 1);
push('aad/wrap', 'wrapAad', { userId: USER, keyVersion: 1 }, { aad: enc(wrapAadBytes) });

// ---------------------------------------------------------------------------
// 4. seal/open：固定 nonce 锁信封字节＋回环（空明文/文本/二进制）
// ---------------------------------------------------------------------------
const vaultKey = core.deriveVaultKey(masterKey, VAULT);
const plaintexts = [Buffer.alloc(0), Buffer.from(txt('你好，端到端加密')), prngBytes(4096, 301)];
const sealedEnvelopes = [];
plaintexts.forEach((plaintext, i) => {
  const nonce = prngBytes(12, 401 + i);
  const envelope = core.sealEnvelope(vaultKey, plaintext, contentAadBytes, nonce);
  sealedEnvelopes.push(envelope);
  const args = { key: enc(vaultKey), plaintext: enc(plaintext), aad: enc(contentAadBytes), nonce: enc(nonce) };
  push(`seal/content-${i}`, 'seal', args, { envelope: enc(envelope) });
  const opened = core.openEnvelope(vaultKey, envelope, contentAadBytes);
  if (!opened.ok || !Buffer.from(opened.bytes).equals(Buffer.from(plaintext))) {
    throw new Error(`seal/open 回环自检失败：content-${i}`);
  }
  push(`open/content-${i}`, 'open', { key: enc(vaultKey), envelope: enc(envelope), aad: enc(contentAadBytes) }, { ok: true, bytes: enc(plaintext) });
});

// ---------------------------------------------------------------------------
// 5. wrap/unwrap：固定 password/salt/nonce/masterKey → 确定 wrapped 信封＋回环
// ---------------------------------------------------------------------------
const wrapSalt = prngBytes(16, 501);
const wrapPassword = 'wrap-password-向量';
const wrappingKey = core.deriveWrappingKey(wrapPassword, wrapSalt);
const wrapNonce = prngBytes(12, 502);
const wrapped = core.sealEnvelope(wrappingKey, masterKey, wrapAadBytes, wrapNonce);
push('wrap/fixed-nonce', 'seal', { key: enc(wrappingKey), plaintext: enc(masterKey), aad: enc(wrapAadBytes), nonce: enc(wrapNonce) }, { envelope: enc(wrapped) });
push('unwrap/roundtrip', 'open', { key: enc(wrappingKey), envelope: enc(wrapped), aad: enc(wrapAadBytes) }, { ok: true, bytes: enc(masterKey) });

// ---------------------------------------------------------------------------
// 6. keyCheck：固定 masterKey → 确定 HMAC
// ---------------------------------------------------------------------------
push('keyCheck/fixed', 'keyCheck', { masterKey: enc(masterKey) }, { keyCheck: enc(core.computeKeyCheck(masterKey)) });

// ---------------------------------------------------------------------------
// 7. 拒绝例：open 一律 { ok:false }，不产出任何明文
// ---------------------------------------------------------------------------
const sample = sealedEnvelopes[1]; // 非空明文信封
const reject = (name, key, envelope, aad) => {
  const opened = core.openEnvelope(key, envelope, aad);
  if (opened.ok) {
    throw new Error(`拒绝例自检失败（竟然解开了）：${name}`);
  }
  push(name, 'open', { key: enc(key), envelope: enc(envelope), aad: enc(aad) }, { ok: false });
};

const wrongKey = Buffer.from(vaultKey);
wrongKey[0] ^= 0xff;
reject('reject/wrong-key', wrongKey, sample, contentAadBytes);

const tagFlipped = Buffer.from(sample);
tagFlipped[tagFlipped.length - 1] ^= 0xff;
reject('reject/tag-flip', vaultKey, tagFlipped, contentAadBytes);

const cipherFlipped = Buffer.from(sample);
cipherFlipped[20] ^= 0xff;
reject('reject/ciphertext-flip', vaultKey, cipherFlipped, contentAadBytes);

const nonceFlipped = Buffer.from(sample);
nonceFlipped[1] ^= 0xff;
reject('reject/nonce-flip', vaultKey, nonceFlipped, contentAadBytes);

/* AAD 任一字段篡改（userId/vaultId/path/blobId/keyVersion） */
const tamperedAads = {
  userId: core.contentAad('user-evil', VAULT, PATH, BLOB, 1),
  vaultId: core.contentAad(USER, 'vault-evil', PATH, BLOB, 1),
  path: core.contentAad(USER, VAULT, 'editor/evil.sli', BLOB, 1),
  blobId: core.contentAad(USER, VAULT, PATH, 'blob-evil', 1),
  keyVersion: core.contentAad(USER, VAULT, PATH, BLOB, 2)
};
for (const [field, aad] of Object.entries(tamperedAads)) {
  reject(`reject/aad-tamper-${field}`, vaultKey, sample, aad);
}

const badVersion = Buffer.from(sample);
badVersion[0] = 0x02;
reject('reject/version-byte', vaultKey, badVersion, contentAadBytes);

reject('reject/truncated-tag', vaultKey, sample.subarray(0, sample.length - 1), contentAadBytes);
reject('reject/truncated-header', vaultKey, sample.subarray(0, 12), contentAadBytes);
reject('reject/empty-envelope', vaultKey, Buffer.alloc(0), contentAadBytes);

/* 错误密码 unwrap：wrongWrappingKey 直接进 args（消费端无需重跑 Argon2id） */
const wrongWrapping = core.deriveWrappingKey('wrong-password', wrapSalt);
reject('reject/wrong-password-unwrap', wrongWrapping, wrapped, wrapAadBytes);

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const vectors = {
  format: 'slinote-crypto-golden',
  formatVersion: 1,
  spec: {
    kdfParams: core.FROZEN_KDF_PARAMS,
    envelopeOverhead: core.ENVELOPE_OVERHEAD,
    hkdfSalt: 'slinote-cloud/v1/vault-salt',
    hkdfInfoTemplate: 'slinote-cloud/v1/content|{vaultId}',
    contentAadTemplate: 'slinote-cloud/v1/content|{userId}|{vaultId}|{path}|{blobId}|{keyVersion}',
    wrapAadTemplate: 'slinote-cloud/v1/wrap|{userId}|{keyVersion}',
    keyCheckMessage: 'slinote-cloud/v1/key-check'
  },
  caseCount: cases.length,
  cases
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(vectors, null, 2) + '\n');
console.log(`[gen-crypto-vectors] 已生成 ${cases.length} 个用例：${outPath}`);