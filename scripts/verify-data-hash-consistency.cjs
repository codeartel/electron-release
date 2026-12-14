#!/usr/bin/env node
/**
 * 字节口径一致性回归护栏（永久，非一次性探针）
 *
 * 钉住的不变量：calculateDataHash(data) === writeFileAtomic 写盘后 calculateFileHash(磁盘字节)。
 * 这是 webdav pull 覆盖防护（src/sync/webdav/index.ts 拉取分支守卫）赖以成立的命门：
 *   - changelog.sha256 由 calculateDataHash(写盘 data) 记录（changelog.ts update/patch）；
 *   - 守卫用 calculateFileHash(磁盘) 与之比对，不一致即判「本地已改、记账滞后」跳过覆盖。
 * 二者口径若分叉（例如 writeFile 改了序列化而 calculateDataHash 没同步），守卫会恒不匹配
 * → 永远跳过 pull → 同步静默卡死。本护栏逐类型比对，分叉即红。
 *
 * 运行：node scripts/verify-data-hash-consistency.cjs
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 即时编译 TS 源（transpileOnly 跳过类型检查；commonjs 配合 require）
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: {
    module: 'commonjs',
    moduleResolution: 'node',
    target: 'ES2018',
    esModuleInterop: true
  }
});

const { calculateDataHash, calculateFileHash } = require('../src/util');
const { writeFileAtomic } = require('../src/file');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slinote-hash-'));
let passed = 0;
let failed = 0;

async function check(name, data) {
  const file = path.join(dir, `${name}.bin`);
  const w = await writeFileAtomic(file, data);
  assert.equal(w.ok, 1, `${name}: 写盘失败 ${JSON.stringify(w.error)}`);
  const diskHash = await calculateFileHash(file);
  const dataHash = calculateDataHash(data);
  if (diskHash === dataHash) {
    passed++;
    console.log(`  \u2713 ${name}: ${dataHash}`);
  } else {
    failed++;
    console.error(`  \u2717 ${name}: calculateDataHash=${dataHash} != calculateFileHash(磁盘)=${diskHash}`);
  }
}

(async () => {
  console.log('字节口径一致性（calculateDataHash vs writeFileAtomic+calculateFileHash）：');
  // 覆盖 writeFile 的全部序列化分支：Object/Array→JSON.stringify(,null,2)、
  // ArrayBuffer→Buffer.from、Uint8Array/Buffer/string→原字节 utf8
  await check('object', { a: 1, b: { c: 'x' }, d: [1, 2, 3] });
  await check('array', [1, 2, { x: 'y' }, [3, 4]]);
  await check('string', 'hello 书立\n');
  await check('uint8array', new Uint8Array([0, 1, 2, 255, 128]));
  await check('arraybuffer', new Uint8Array([9, 8, 7]).buffer);
  await check('buffer', Buffer.from([1, 2, 3, 4]));
  // 模拟 editor/catalog/reference .sli：压缩字节（Uint8Array）写盘
  const { gzipSync } = require('fflate');
  const plain = Buffer.from(JSON.stringify({ data: { children: [], type: 'root' }, uids: {} }), 'utf8');
  await check('compressed-editor', gzipSync(plain));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(1);
});