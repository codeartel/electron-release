#!/usr/bin/env node
/**
 * 官方云同步共享测试向量生成（M5 契约 §5，四端共享基线）
 *
 * 用途：
 * - 以 electron 生产源码为参照实现（esbuild 打包 reconcile/task/view 纯函数面），
 *   跑确定性用例生成期望输出，落盘 slinote/docs/official-cloud-vectors/
 * - android/ios/harmony 原生引擎各自加载同一份向量逐字段比对（M5.2~M5.4 单测）
 * - 协议/判定/组构造/恢复口径变更必须重跑本脚本，差异逐字段可控
 *
 * 用法：
 *   node scripts/gen-official-vectors.mjs [输出目录]
 *   默认输出：../slinote/docs/official-cloud-vectors/
 *
 * 说明：
 * - reconcile/taskObjectReusable/loadSyncTask/refreshManifestView 直接调用打包后的
 *   生产函数（electron 占位与 test/helpers/electron-placeholder 同口径，仅 stub
 *   require('electron')，磁盘走真实临时目录）；manifest 的 getManifest 用固定页序列
 *   夹具（协议数据，不是服务 mock——整机行为另由 official-sync.integration.test.ts
 *   对真实 nodejs 服务验证）
 * - groups 段为契约级声明向量（buildGroups 是 syncOfficial 闭包内函数，不可直接调用），
 *   期望布局按生产规则手工钉死，夹具 schema 见 README
 * - 加密向量不重造：直接复制 M3 冻结的 test/crypto-vectors.json
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(rootDir, '..', 'slinote', 'docs', 'official-cloud-vectors');

/* ── 打包生产纯函数面（electron 占位与测试同口径） ── */
const dbgDir = path.join(rootDir, '.dbg');
fs.mkdirSync(dbgDir, { recursive: true });
const shimPath = path.join(dbgDir, 'gen-official-electron-shim.cjs');
fs.writeFileSync(shimPath, [
  'module.exports = {',
  '  app: null,',
  '  BrowserWindow: class BrowserWindow {},',
  '  ipcMain: { on() {}, handle() {} }',
  '};',
  ''
].join('\n'));
const bundlePath = path.join(dbgDir, 'gen-official-core.cjs');
await build({
  stdin: {
    contents: [
      `export { isLocalDeleted, isSyncResourcePath, reconcilePath } from ${JSON.stringify(path.join(rootDir, 'src/sync/official/reconcile'))};`,
      `export { taskObjectReusable, loadSyncTask, saveSyncTask, syncTaskFile } from ${JSON.stringify(path.join(rootDir, 'src/sync/official/task'))};`,
      `export { loadManifestView, saveManifestView, refreshManifestView } from ${JSON.stringify(path.join(rootDir, 'src/sync/official/view'))};`,
      `export { OFFICIAL_ERROR_CODES, OFFICIAL_COMMIT_MAX_ROUNDS, OFFICIAL_UPLOADS_BATCH, OFFICIAL_GROUPS_PER_COMMIT, OFFICIAL_CHANGES_PER_GROUP, OFFICIAL_MANIFEST_PAGE_SIZE } from ${JSON.stringify(path.join(rootDir, 'src/sync/official/protocol'))};`
    ].join('\n'),
    resolveDir: rootDir
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundlePath,
  logLevel: 'silent',
  plugins: [{
    name: 'electron-placeholder',
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: shimPath }));
    }
  }]
});
const require = createRequire(import.meta.url);
const core = require(bundlePath);

const sha32 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
const sha64 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const txt = (s) => new TextEncoder().encode(s);
const b64 = (buf) => Buffer.from(buf).toString('base64');

/** 固定种子 LCG 伪随机字节（与 gen-crypto-vectors 同口径） */
function prngBytes(len, seed) {
  const out = Buffer.alloc(len);
  let state = seed >>> 0;
  for (let i = 0; i < len; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

const NOW = 1700000000000;
const FP_A = 'a'.repeat(32);
const FP_B = 'b'.repeat(32);
const FP_C = 'c'.repeat(32);

/* ═══ 1. 字节哈希 ═══ */
const byteHash = { cases: [], assetIdentity: [] };
const pushHash = (name, bytes, note) => {
  byteHash.cases.push({ name, bytes: b64(bytes), expect: sha32(bytes), ...(note ? { note } : {}) });
};
pushHash('empty', Buffer.alloc(0));
pushHash('utf8-text', Buffer.from(txt('你好，官方云同步')));
pushHash('binary-4096', prngBytes(4096, 601));
pushHash('trailing-newline', Buffer.from(txt('{"a":1}\n')), '尾随换行参与哈希');

/* JSON 对象哈希≠字节哈希反例：磁盘紧凑字节 vs calculateDataHash 的 null,2 美化串 */
const obj = { a: 1, b: 'x', nested: { ok: true } };
const diskBytes = Buffer.from(txt(JSON.stringify(obj)));
const prettyBytes = Buffer.from(txt(JSON.stringify(obj, null, 2)));
byteHash.cases.push({
  name: 'json-object-vs-bytes',
  bytes: b64(diskBytes),
  expect: sha32(diskBytes),
  counterExample: { prettyBytes: b64(prettyBytes), prettyHash: sha32(prettyBytes) },
  note: '合并回写哈希一律磁盘字节；对象美化串哈希是错误口径'
});
if (sha32(diskBytes) === sha32(prettyBytes)) {
  throw new Error('字节哈希反例自检失败');
}

/* assets 文件名主干身份（32/64 位 hex 混存归一，与四端 extractHash 同规则） */
const HASH_RE = /^[0-9a-f]{32}$|^[0-9a-f]{64}$/i;
const assetIdentityOf = (relativePath) => {
  if (!relativePath.startsWith('assets/')) return null;
  const fileName = relativePath.split('/').pop();
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  return HASH_RE.test(stem) ? stem.toLowerCase() : null;
};
const H32 = '0123456789abcdef0123456789abcdef';
const H64 = H32 + H32;
for (const [name, p, expect] of [
  ['stem-32', `assets/${H32}.png`, H32],
  ['stem-64', `assets/${H64}.jpeg`, H64],
  ['uppercase-normalize', `assets/${H32.toUpperCase()}.gif`, H32],
  ['nested-dir', `assets/sub/${H32}.bin`, H32],
  ['no-extension', `assets/${H64}`, H64],
  ['non-hex-name', 'assets/photo-2026.png', null],
  ['short-31', `assets/${H32.slice(0, 31)}.png`, null],
  ['outside-assets', `editor/${H32}.sli`, null]
]) {
  const actual = assetIdentityOf(p);
  if (actual !== expect) throw new Error(`assetIdentity 自检失败：${name}`);
  byteHash.assetIdentity.push({ name, path: p, expect });
}

/* ═══ 2. L/B/R 判定表（直接跑生产 reconcilePath） ═══ */
const reconcile = { cases: [] };
const cloud = (rev, sha256, deleted = false) => ({ rev, sha256, deleted, at: NOW });
const active = (sha256, mtime = 100) => ({ mtime, sha256, size: 10 });
const tomb = (deltime = 200) => ({ deltime });
const remote = (rev, fingerprint, deleted = false) => ({
  path: 'editor/x.sli', rev, fingerprint, size: 10,
  blobId: deleted ? null : `blob-${rev}`, deleted, deltime: deleted ? 1700000000 : null
});
const pushReconcile = (name, local, rem, localFingerprint, expect) => {
  const result = core.reconcilePath(local, rem, localFingerprint);
  if (expect && (result.decision !== expect.decision || result.baseRev !== expect.baseRev)) {
    throw new Error(`L/B/R 自检失败：${name} → ${JSON.stringify(result)}`);
  }
  reconcile.cases.push({
    name, fn: 'reconcilePath',
    args: { local: local ?? null, remote: rem ?? null, ...(localFingerprint ? { localFingerprint } : {}) },
    expect: result
  });
};
/* 四格（有基线） */
pushReconcile('baseline/noop', { ...active(FP_A), cloud: cloud(3, FP_A) }, remote(3, FP_A), undefined, { decision: 'noop', baseRev: 3 });
pushReconcile('baseline/push', { ...active(FP_B), cloud: cloud(3, FP_A) }, remote(3, FP_A), undefined, { decision: 'push', baseRev: 3 });
pushReconcile('baseline/pull', { ...active(FP_A), cloud: cloud(3, FP_A) }, remote(4, FP_B), undefined, { decision: 'pull', baseRev: 3 });
pushReconcile('baseline/conflict', { ...active(FP_B, 999999), cloud: cloud(3, FP_A) }, remote(4, FP_C), undefined, { decision: 'conflict', baseRev: 3 });
/* 同秒修改：正确性来自指纹不来自时钟（mtime 与基线确认时刻同秒仍判 push） */
pushReconcile('baseline/same-second-edit', { ...active(FP_B, NOW), cloud: cloud(3, FP_A) }, remote(3, FP_A), undefined, { decision: 'push', baseRev: 3 });
/* 收敛短路 */
pushReconcile('baseline/both-same-content', { ...active(FP_C), cloud: cloud(3, FP_A) }, remote(4, FP_C), undefined, { decision: 'confirm', baseRev: 3 });
pushReconcile('baseline/both-deleted', { ...tomb(), cloud: cloud(3, FP_A) }, remote(4, FP_A, true), undefined, { decision: 'confirm', baseRev: 3 });
/* 单侧删除 */
pushReconcile('baseline/local-delete-only', { ...tomb(), cloud: cloud(3, FP_A) }, remote(3, FP_A), undefined, { decision: 'deleteRemote', baseRev: 3 });
pushReconcile('baseline/remote-delete-only', { ...active(FP_A), cloud: cloud(3, FP_A) }, remote(4, FP_A, true), undefined, { decision: 'deleteLocal', baseRev: 3 });
/* 活跃对墓碑（有基线）＝冲突，不按时间覆盖 */
pushReconcile('baseline/active-vs-tomb', { ...active(FP_B), cloud: cloud(3, FP_A) }, remote(4, FP_A, true), undefined, { decision: 'conflict', baseRev: 3 });
pushReconcile('baseline/tomb-vs-active', { ...tomb(), cloud: cloud(3, FP_A) }, remote(4, FP_B), undefined, { decision: 'conflict', baseRev: 3 });
/* 有基线但远端缺项＝异常态 */
pushReconcile('baseline/remote-missing-anomaly', { ...active(FP_A), cloud: cloud(3, FP_A) }, undefined, undefined, { decision: 'anomaly', baseRev: 3 });
/* L 侧指纹覆写（assets 主干/bootstrap 投影口径） */
pushReconcile('baseline/fingerprint-override', { ...active(FP_A), cloud: cloud(3, FP_B) }, remote(3, FP_B), FP_B, { decision: 'noop', baseRev: 3 });
/* 无基线（首次同步/新设备/换绑定） */
pushReconcile('fresh/both-absent', undefined, undefined, undefined, { decision: 'noop', baseRev: 0 });
pushReconcile('fresh/local-only', active(FP_A), undefined, undefined, { decision: 'push', baseRev: 0 });
pushReconcile('fresh/remote-only', undefined, remote(5, FP_A), undefined, { decision: 'pull', baseRev: 5 });
pushReconcile('fresh/local-tomb-vs-never-existed', tomb(), undefined, undefined, { decision: 'noop', baseRev: 0 });
pushReconcile('fresh/adopt-remote-tombstone', undefined, remote(5, FP_A, true), undefined, { decision: 'adoptTombstone', baseRev: 5 });
pushReconcile('fresh/both-tombstone', tomb(), remote(5, FP_A, true), undefined, { decision: 'confirm', baseRev: 5 });
pushReconcile('fresh/same-content', active(FP_A), remote(5, FP_A), undefined, { decision: 'confirm', baseRev: 5 });
pushReconcile('fresh/first-conflict', active(FP_B), remote(5, FP_A), undefined, { decision: 'conflict', baseRev: 5 });
pushReconcile('fresh/active-vs-tomb', active(FP_A), remote(5, FP_A, true), undefined, { decision: 'conflict', baseRev: 5 });
pushReconcile('fresh/tomb-vs-active', tomb(), remote(5, FP_A), undefined, { decision: 'conflict', baseRev: 5 });
/* 本地删除态边界（deltime 与 mtime 比较） */
for (const [name, entry, expect] of [
  ['deltime-after-mtime', { mtime: 100, deltime: 200 }, true],
  ['deltime-equals-mtime', { mtime: 200, deltime: 200 }, true],
  ['undo-revive', { mtime: 300, deltime: 200 }, false],
  ['no-deltime', { mtime: 100 }, false],
  ['tomb-only', { deltime: 200 }, true]
]) {
  const actual = core.isLocalDeleted(entry);
  if (actual !== expect) throw new Error(`isLocalDeleted 自检失败：${name}`);
  reconcile.cases.push({ name, fn: 'isLocalDeleted', args: { entry }, expect: actual });
}
/* 同步范围白名单 */
for (const [p, expect] of [
  ['editor/x.sli', true], ['segment/s1.sli', true], ['catalog/0.sli', true],
  ['reference/r1.sli', true], ['assets/a.png', true], ['bootstrap.json', true],
  ['changelog.sli', false], ['.cache/official/task.json', false], ['.history/log.bin', false],
  ['update', false], ['../etc/passwd', false], ['/abs/path.sli', false], ['editor/../x.sli', false], ['', false]
]) {
  const actual = core.isSyncResourcePath(p);
  if (actual !== expect) throw new Error(`isSyncResourcePath 自检失败：${p}`);
  reconcile.cases.push({ name: `scope/${p || 'empty'}`, fn: 'isSyncResourcePath', args: { path: p }, expect: actual });
}

/* ═══ 3. 组构造（契约级声明向量，schema 见 README） ═══ */
const groups = { cases: [] };
const put = (p, kind, extra = {}) => ({ path: p, kind, baseRev: 0, fingerprint: FP_A, size: 10, ...extra });
const del = (p, kind, baseRev = 3) => ({ path: p, kind, baseRev });
const ch = (p, op = 'put', baseRev = 0) => ({ path: p, op, baseRev });
const pushGroups = (name, input, expect) => groups.cases.push({ name, input, expect });

pushGroups('hard/editor-segment-asset', {
  puts: [
    put('editor/doc-1.sli', 'editor', { baseRev: 2, segments: ['s1'], assetIds: [H32] }),
    put('segment/s1.sli', 'segment'),
    put(`assets/${H32}.png`, 'asset')
  ],
  deletes: [], remoteActive: [], diskPresent: []
}, {
  groups: [[ch('editor/doc-1.sli', 'put', 2), ch('segment/s1.sli'), ch(`assets/${H32}.png`)]],
  deferred: []
});
pushGroups('hard/missing-segment-deferred', {
  puts: [
    put('editor/doc-1.sli', 'editor', { segments: ['s-missing'] }),
    put(`assets/${H32}.png`, 'asset')
  ],
  deletes: [], remoteActive: [], diskPresent: []
}, {
  groups: [[ch(`assets/${H32}.png`)]],
  deferred: ['editor/doc-1.sli']
});
pushGroups('hard/segment-already-remote', {
  puts: [put('editor/doc-1.sli', 'editor', { segments: ['s-old'] })],
  deletes: [], remoteActive: ['segment/s-old.sli'], diskPresent: []
}, { groups: [[ch('editor/doc-1.sli')]], deferred: [] });
pushGroups('hard/segment-on-disk-only', {
  puts: [put('editor/doc-1.sli', 'editor', { segments: ['s-local'] })],
  deletes: [], remoteActive: [], diskPresent: ['segment/s-local.sli']
}, { groups: [[ch('editor/doc-1.sli')]], deferred: [] });
pushGroups('hard/page-id-not-dependency', {
  puts: [put('editor/doc-1.sli', 'editor', { assetIds: ['page-of-another-doc'] })],
  deletes: [], remoteActive: [], diskPresent: []
}, { groups: [[ch('editor/doc-1.sli')]], deferred: [] });
pushGroups('hard/missing-hex-asset-deferred', {
  puts: [put('editor/doc-1.sli', 'editor', { assetIds: [H64] })],
  deletes: [], remoteActive: [], diskPresent: []
}, { groups: [], deferred: ['editor/doc-1.sli'] });
pushGroups('shared-and-soft-order', {
  puts: [
    put('segment/free.sli', 'segment'),
    put(`assets/${H64}.bin`, 'asset'),
    put('catalog/pool-1.sli', 'soft', { baseRev: 4 }),
    put('reference/index.sli', 'soft', { baseRev: 1 }),
    put('bootstrap.json', 'soft', { baseRev: 7 })
  ],
  deletes: [], remoteActive: [], diskPresent: []
}, {
  groups: [
    [ch('segment/free.sli'), ch(`assets/${H64}.bin`)],
    [ch('catalog/pool-1.sli', 'put', 4), ch('reference/index.sli', 'put', 1), ch('bootstrap.json', 'put', 7)]
  ],
  deferred: []
});
pushGroups('deletes/editor-standalone-retire-soft', {
  puts: [],
  deletes: [
    del('editor/doc-1.sli', 'editor'),
    del('segment/s1.sli', 'segment'),
    del('segment/s2.sli', 'segment'),
    del('catalog/pool-1.sli', 'soft', 5)
  ],
  remoteActive: [], diskPresent: []
}, {
  groups: [
    [ch('editor/doc-1.sli', 'delete', 3)],
    [ch('segment/s1.sli', 'delete', 3), ch('segment/s2.sli', 'delete', 3)],
    [ch('catalog/pool-1.sli', 'delete', 5)]
  ],
  deferred: []
});
/* B 模式：size/cipherHash 按密文信封口径，指纹仍为明文快照 */
const cipherHash = sha64(prngBytes(256, 602));
pushGroups('cipher/envelope-declaration', {
  puts: [put('editor/doc-1.sli', 'editor', { baseRev: 2 })],
  deletes: [], remoteActive: [], diskPresent: [],
  sealed: { 'editor/doc-1.sli': { size: 4123, cipherHash } }
}, {
  groups: [[{ path: 'editor/doc-1.sli', op: 'put', baseRev: 2, fingerprint: FP_A, size: 4123, cipherHash }]],
  deferred: []
});
/* 共享组 256 条上限切分（257 → 256＋1，顺序保持） */
const manyPuts = [];
const manyExpectedA = [];
const manyExpectedB = [];
for (let i = 0; i < 257; i++) {
  const stem = i.toString(16).padStart(32, '0');
  const p = `assets/${stem}.bin`;
  manyPuts.push(put(p, 'asset'));
  (i < 256 ? manyExpectedA : manyExpectedB).push(ch(p));
}
pushGroups('shared/chunk-256', { puts: manyPuts, deletes: [], remoteActive: [], diskPresent: [] }, {
  groups: [manyExpectedA, manyExpectedB], deferred: []
});

/* ═══ 4. 任务恢复三态 ═══ */
const taskRecovery = { reusable: [], taskFile: [], decisionTable: [] };
const pushReusable = (name, object, currentFingerprint, expect) => {
  const actual = core.taskObjectReusable(object, currentFingerprint, NOW);
  if (actual !== expect) throw new Error(`taskObjectReusable 自检失败：${name}`);
  taskRecovery.reusable.push({ name, args: { object, currentFingerprint, now: NOW }, expect: actual });
};
const ticket = (fingerprint, expiresAt) => ({ blobId: 'blob-1', fingerprint, size: 10, expiresAt });
pushReusable('reuse/fresh-ticket', ticket(FP_A, new Date(NOW + 3600_000).toISOString()), FP_A, true);
pushReusable('reject/fingerprint-changed', ticket(FP_A, new Date(NOW + 3600_000).toISOString()), FP_B, false);
pushReusable('reject/expired', ticket(FP_A, new Date(NOW - 1000).toISOString()), FP_A, false);
pushReusable('reject/within-60s-margin', ticket(FP_A, new Date(NOW + 60_000).toISOString()), FP_A, false);
pushReusable('reuse/beyond-60s-margin', ticket(FP_A, new Date(NOW + 60_001).toISOString()), FP_A, true);
pushReusable('reject/invalid-date', ticket(FP_A, 'not-a-date'), FP_A, false);

/* 任务文件校验（真实临时目录＋生产 loadSyncTask） */
const tmpDirs = [];
const makeDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slinote-official-vectors-'));
  tmpDirs.push(dir);
  return dir;
};
const validTask = {
  commitId: 'commit-1', generation: 1, createdAt: NOW,
  groups: [{ changes: [{ path: 'editor/a.sli', baseRev: 0, op: 'put', blobId: 'blob-1', fingerprint: FP_A, size: 10 }] }],
  objects: { 'editor/a.sli': ticket(FP_A, new Date(NOW + 3600_000).toISOString()) }
};
{
  const dir = makeDir();
  const saved = await core.saveSyncTask(dir, validTask);
  const loaded = await core.loadSyncTask(dir);
  if (!saved || JSON.stringify(loaded) !== JSON.stringify(validTask)) {
    throw new Error('任务文件往返自检失败');
  }
  taskRecovery.taskFile.push({ name: 'roundtrip', task: validTask, expect: validTask });
}
for (const [name, broken] of [
  ['empty-commit-id', { commitId: '', generation: 1, groups: [{}], objects: {} }],
  ['generation-not-number', { commitId: 'c', generation: 'x', groups: [], objects: {} }],
  ['empty-groups', { commitId: 'c', generation: 1, groups: [], objects: {} }],
  ['missing-objects', { commitId: 'c', generation: 1, groups: [{ changes: [] }] }],
  ['not-an-object', 'not-an-object']
]) {
  const dir = makeDir();
  fs.mkdirSync(path.dirname(core.syncTaskFile(dir)), { recursive: true });
  fs.writeFileSync(core.syncTaskFile(dir), JSON.stringify(broken), 'utf8');
  const loaded = await core.loadSyncTask(dir);
  if (loaded !== null) throw new Error(`任务文件拒绝例自检失败：${name}`);
  taskRecovery.taskFile.push({ name, task: broken, expect: null });
}
/* 三态决策表（recoverPendingTask 契约口径：回执补记/复用 staging 重提/弃任务） */
for (const [name, receipt, localMatches, ticketValid, expect] of [
  ['receipt-found/confirm', 'found', true, true, 'confirmReceipt'],
  ['receipt-found/local-changed-still-confirm', 'found', false, false, 'confirmReceipt'],
  ['receipt-missing/reuse-staging', 'missing', true, true, 'reuseStaging'],
  ['receipt-missing/local-changed-drop', 'missing', false, true, 'dropTask'],
  ['receipt-missing/ticket-expired-drop', 'missing', true, false, 'dropTask']
]) {
  taskRecovery.decisionTable.push({ name, input: { receipt, localMatches, ticketValid }, expect });
}

/* ═══ 5. manifest 增量四态（生产 refreshManifestView＋固定页序列夹具＋真实临时目录） ═══ */
const manifest = { cases: [] };
const entry = (p, rev, fingerprint, deleted = false) => ({
  path: p, rev, fingerprint, size: 10, blobId: deleted ? null : `blob-${p}-${rev}`,
  deleted, deltime: deleted ? 1700000000 : null
});
const change = (p, rev, fingerprint, seq, op, deleted = false) => ({ ...entry(p, rev, fingerprint, deleted), seq, op });
const seedView = (generation, version, lastCursor, resources) => ({
  generation, version, lastCursor,
  resources: Object.fromEntries(resources.map(item => [item.path, item]))
});
const runManifest = async (name, initialView, pages, sanity) => {
  const dir = makeDir();
  if (initialView) {
    const saved = await core.saveManifestView(dir, initialView);
    if (!saved) throw new Error(`manifest 视图写盘失败：${name}`);
  }
  let index = 0;
  const queries = [];
  const client = {
    async getManifest(query) {
      queries.push(query);
      if (index >= pages.length) throw new Error(`页序列耗尽：${name}`);
      return { ok: 1, data: pages[index++] };
    }
  };
  const result = await core.refreshManifestView(dir, client);
  if (index !== pages.length) throw new Error(`页序列未消费完：${name}`);
  sanity?.(result);
  manifest.cases.push({
    name,
    initialView: initialView ?? null,
    pages,
    expect: result.ok
      ? { ok: true, view: result.view }
      : { ok: false, message: result.message }
  });
};
const mustOk = (result) => {
  if (!result.ok) throw new Error(`manifest 期望成功：${result.message}`);
};
await runManifest('full/two-pages', null, [
  { mode: 'full', generation: 1, version: 5, cursor: 100, hasMore: true, resources: [entry('editor/a.sli', 1, FP_A), entry('editor/b.sli', 1, FP_B)] },
  { mode: 'full', generation: 1, version: 5, cursor: 100, hasMore: false, resources: [entry('catalog/0.sli', 2, FP_C)] }
], (result) => {
  mustOk(result);
  if (Object.keys(result.view.resources).length !== 3 || result.view.lastCursor !== 100) {
    throw new Error('full 分页合并自检失败');
  }
});
await runManifest('unchanged/short-circuit', seedView(1, 5, 100, [entry('editor/a.sli', 1, FP_A)]), [
  { mode: 'unchanged', generation: 1, version: 6 }
], (result) => {
  mustOk(result);
  if (result.view.version !== 6 || result.view.lastCursor !== 100) throw new Error('unchanged 短路自检失败');
});
await runManifest('changes/two-pages-cross-commit', seedView(1, 5, 100, [entry('editor/a.sli', 1, FP_A), entry('editor/b.sli', 1, FP_B)]), [
  { mode: 'changes', generation: 1, version: 7, cursor: 150, hasMore: true, changes: [change('editor/a.sli', 2, FP_B, 101, 'put'), change('editor/b.sli', 2, FP_B, 102, 'delete', true)] },
  { mode: 'changes', generation: 1, version: 8, cursor: 180, hasMore: false, changes: [change('editor/a.sli', 3, FP_C, 151, 'put'), change('editor/c.sli', 1, FP_A, 180, 'put')] }
], (result) => {
  mustOk(result);
  const r = result.view.resources;
  if (r['editor/a.sli'].rev !== 3 || !r['editor/b.sli'].deleted || r['editor/c.sli'].rev !== 1 || result.view.lastCursor !== 180) {
    throw new Error('changes 跨 commit 末行生效自检失败');
  }
});
await runManifest('reset/rebuild', seedView(1, 5, 100, [entry('editor/a.sli', 1, FP_A)]), [
  { mode: 'reset', generation: 1 },
  { mode: 'full', generation: 1, version: 9, cursor: 200, hasMore: false, resources: [entry('editor/a.sli', 4, FP_C)] }
], (result) => {
  mustOk(result);
  if (result.view.resources['editor/a.sli'].rev !== 4 || result.view.lastCursor !== 200) throw new Error('reset 重建自检失败');
});
await runManifest('generation-mismatch/rebuild', seedView(1, 5, 100, [entry('editor/a.sli', 1, FP_A)]), [
  { mode: 'changes', generation: 2, version: 1, cursor: 1, hasMore: false, changes: [] },
  { mode: 'full', generation: 2, version: 1, cursor: 1, hasMore: false, resources: [entry('editor/z.sli', 1, FP_B)] }
], (result) => {
  mustOk(result);
  if (result.view.generation !== 2 || result.view.resources['editor/a.sli']) throw new Error('代际失配重建自检失败');
});
await runManifest('full/generation-switch-mid-pagination', null, [
  { mode: 'full', generation: 1, version: 5, cursor: 100, hasMore: true, resources: [entry('editor/a.sli', 1, FP_A)] },
  { mode: 'full', generation: 2, version: 1, cursor: 1, hasMore: false, resources: [entry('editor/z.sli', 1, FP_B)] }
], (result) => {
  if (result.ok) throw new Error('分页期间代际切换必须弃视图');
});
await runManifest('changes/tombstone-only', seedView(1, 5, 100, [entry('editor/d.sli', 1, FP_A)]), [
  { mode: 'changes', generation: 1, version: 6, cursor: 120, hasMore: false, changes: [change('editor/d.sli', 2, FP_A, 120, 'delete', true)] }
], (result) => {
  mustOk(result);
  const d = result.view.resources['editor/d.sli'];
  if (!d.deleted || d.blobId !== null) throw new Error('墓碑增量自检失败');
});

/* ═══ 输出 ═══ */
fs.mkdirSync(outDir, { recursive: true });
const vectors = {
  format: 'slinote-official-sync-golden',
  formatVersion: 1,
  reference: 'electron/src/sync/official/{reconcile,task,view}.ts（生产函数直跑）＋组构造契约声明',
  knobs: {
    OFFICIAL_COMMIT_MAX_ROUNDS: core.OFFICIAL_COMMIT_MAX_ROUNDS,
    OFFICIAL_UPLOADS_BATCH: core.OFFICIAL_UPLOADS_BATCH,
    OFFICIAL_GROUPS_PER_COMMIT: core.OFFICIAL_GROUPS_PER_COMMIT,
    OFFICIAL_CHANGES_PER_GROUP: core.OFFICIAL_CHANGES_PER_GROUP,
    OFFICIAL_MANIFEST_PAGE_SIZE: core.OFFICIAL_MANIFEST_PAGE_SIZE
  },
  errorCodes: core.OFFICIAL_ERROR_CODES,
  sections: { byteHash, reconcile, groups, taskRecovery, manifest }
};
const syncPath = path.join(outDir, 'official-sync-vectors.json');
fs.writeFileSync(syncPath, JSON.stringify(vectors, null, 2) + '\n');
/* 加密向量：M3 已冻结，直接纳入不重造 */
const cryptoSource = path.join(rootDir, 'test', 'crypto-vectors.json');
fs.copyFileSync(cryptoSource, path.join(outDir, 'crypto-vectors.json'));
for (const dir of tmpDirs) {
  fs.rmSync(dir, { recursive: true, force: true });
}
const counts = {
  byteHash: byteHash.cases.length + byteHash.assetIdentity.length,
  reconcile: reconcile.cases.length,
  groups: groups.cases.length,
  taskRecovery: taskRecovery.reusable.length + taskRecovery.taskFile.length + taskRecovery.decisionTable.length,
  manifest: manifest.cases.length
};
console.log(`[gen-official-vectors] 已生成：${syncPath}`);
console.log(`[gen-official-vectors] 用例分布：${JSON.stringify(counts)}；crypto-vectors.json 已从 M3 冻结件复制`);