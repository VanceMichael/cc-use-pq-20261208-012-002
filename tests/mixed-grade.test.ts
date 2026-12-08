import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createQuayServer } from '../src/service/http.js';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { cartonDetail, listShipment, loadDetail, shipmentSummary } from '../src/warehouse/query.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeMixedReceipt, decodeReceipt, encodeLegacyReceipt, encodeMixedReceipt, encodeReceipt } from '../src/dispatch/receipt.js';
import { unwrap, wrap } from '../src/wire/envelope.js';
import { Reader, WireError } from '../src/wire/fields.js';
import { decodePacket, encodePacket } from '../src/wire/packets.js';
import {
  MIXED_SHIPMENT,
  WINDOW_START,
  loading,
  mixedLoading,
  mixedPacking,
  mixedRegistration,
  mixedSorting,
  packing,
  registration,
  sorting,
} from '../src/scenario/orchard.js';

const MIXED_RELEASE_AT = WINDOW_START + 1_000_400;

function wireCode(code: string) {
  return (error: unknown) => error instanceof WireError && error.code === code;
}

function warehouseCode(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function expectWireError(fn: () => unknown, code: string): WireError {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof WireError && error.code === code,
      `expected WireError ${code}, got ${error instanceof Error ? error.constructor.name + ': ' + error.message : String(error)}`,
    );
    return error;
  }
  assert.fail(`expected WireError ${code}`);
}

function expectWarehouseError(fn: () => unknown, code: string): WarehouseError {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof WarehouseError && error.code === code,
      `expected WarehouseError ${code}, got ${error instanceof Error ? error.constructor.name + ': ' + error.message : String(error)}`,
    );
    return error;
  }
  assert.fail(`expected WarehouseError ${code}`);
}

type SlotRow = {
  position: number;
  carton: string;
  grams: number;
  grade: string;
  packing_packet: string;
  packing_digest: string;
  annotated_grade: string | null;
  weight_source: string | null;
};
type LoadDetailView = { load: unknown; status: 'released' | 'canceled' | 'staged'; slots: SlotRow[] };
type CartonDetailView = {
  carton: { id: string; grade: string; grams: number; packet: string; digest: string; active_load: string | null };
  portions: Array<{ bin: string; count: number; grams: number; orchard: string; packet: string; digest: string }>;
};

function withDb<T>(work: (db: WarehouseDatabase) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function submit(db: WarehouseDatabase, packet: unknown) {
  return ingest(db, encodePacket(packet));
}

/** 混级订单的分选、装箱前序资料（不含装柜包） */
function preloadMixedSources(db: WarehouseDatabase) {
  registerShipment(db, mixedRegistration());
  submit(db, mixedSorting());
  submit(db, mixedPacking());
}

function preloadMixed(db: WarehouseDatabase) {
  preloadMixedSources(db);
  return submit(db, mixedLoading());
}

/** 在 tag-19 货位帧中定位等级字节：tag(1)+position(2)+idLen(1)+id+grams(4) 之后 */
function gradeByteOffset(frame: Buffer): number {
  let at = 1 + 2;
  const idLength = frame.readUInt8(at);
  at += 1 + idLength + 4;
  return at;
}

function corruptSlotGrade(bytes: Buffer, frameIndex: number, gradeByte: number): Buffer {
  const { frames } = unwrap(bytes, 'CQP1', new Set([3]));
  const framesCopy = frames.map((frame, index) => {
    if (index !== frameIndex) return frame.bytes;
    const mutated = Buffer.from(frame.bytes);
    mutated[gradeByteOffset(mutated)] = gradeByte;
    return mutated;
  });
  return wrap('CQP1', 3, framesCopy);
}

/** 模拟现场的旧版只读接收方：只懂 CQR1、summary tag32、货位 tag33、等级码 0..1 */
function decodeLegacyReceiver(bytes: Buffer) {
  const { frames } = unwrap(bytes, 'CQR1', new Set([1]));
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR1');
  return frames.slice(1).map((frame) => {
    const row = new Reader(frame.bytes, frame.offset, frame.index);
    assert.equal(row.u8('tag'), 33, '旧接收方只接受 tag 33 货位证据');
    const position = row.number('position', 2, 1, 2047);
    const cartonId = row.id('cartonId');
    const grams = row.number('grams', 4, 1, 40000);
    const gradeCode = row.number('grade', 1, 0, 1);
    row.hash('packingDigest');
    row.end();
    return { position, cartonId, grams, grade: ['A', 'B'][gradeCode] };
  });
}

test('混级装柜包逐货位往返保留适用等级与称重来源，帧使用新标签 19', () => {
  const packet = mixedLoading();
  const bytes = encodePacket(packet);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQP1');
  const { packet: decoded, digest } = decodePacket(bytes);
  assert.deepEqual(decoded, packet);
  assert.equal(digest, bytes.subarray(-32).toString('hex'));
  const { frames } = unwrap(bytes, 'CQP1', new Set([3]));
  assert.deepEqual(frames.slice(1).map((frame) => frame.bytes[0]), [19, 19, 19]);
  if (decoded.kind !== 'load') throw new Error('expected load packet');
  assert.deepEqual(decoded.slots.map((slot) => [slot.grade, slot.weightSource]), [
    ['A', 'PACK_SCALE'],
    ['B', 'LOAD_SCALE'],
    ['C', 'PACK_SCALE'],
  ]);
});

test('无法辨认的必需等级注记带出货位序号，整包回滚且整柜不可签放', () => withDb((db) => {
  preloadMixedSources(db);
  const valid = encodePacket(mixedLoading());
  // 第三个货位（帧索引 3：manifest=0，货位 1/2/3 为帧 1/2/3）等级码改成 9
  const bad = corruptSlotGrade(valid, 3, 9);
  const error = expectWireError(() => ingest(db, bad), 'SLOT_GRADE_UNKNOWN');
  assert.equal(error.detail.position, 3);
  assert.equal(error.detail.field, 'grade');
  assert.equal(error.detail.frame, 3);
  // 失败事务不入账：坏柜包、货位、占用均不存在
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM packets WHERE id=?', 'MLP-1')?.n, 0);
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM slots WHERE load=?', 'MLP-1')?.n, 0);
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM carton_claims')?.n, 0);
  assert.throws(
    () => confirmRelease(db, MIXED_SHIPMENT, 'MLP-1', {
      digest: 'a'.repeat(64), seal: 'SEAL-MIX-1', operator: 'GUARD-1', at: MIXED_RELEASE_AT,
    }),
    warehouseCode('LOAD_UNKNOWN'),
  );
  assert.throws(() => issuedReceipt(db, MIXED_SHIPMENT, 'MLP-1'), warehouseCode('RECEIPT_PENDING'));
  // 值班员定位货位后，合规原包可重投并正常签放
  const accepted = ingest(db, valid);
  assert.equal(accepted.outcome, 'accepted');
  const released = confirmRelease(db, MIXED_SHIPMENT, 'MLP-1', {
    digest: accepted.digest, seal: 'SEAL-MIX-1', operator: 'GUARD-MIX', at: MIXED_RELEASE_AT,
  });
  assert.equal(released.outcome, 'released');
  assert.equal(released.format, 'CQR2');
}));

test('首货位等级码不可辨认时同样指明 position=1', () => withDb((db) => {
  preloadMixedSources(db);
  const bad = corruptSlotGrade(encodePacket(mixedLoading()), 1, 7);
  const error = expectWireError(() => ingest(db, bad), 'SLOT_GRADE_UNKNOWN');
  assert.equal(error.detail.position, 1);
}));

test('无法辨认的称重来源码也按货位拒绝', () => withDb((db) => {
  preloadMixedSources(db);
  const valid = encodePacket(mixedLoading());
  const { frames } = unwrap(valid, 'CQP1', new Set([3]));
  const target = frames[1]!.bytes; // 货位 1：等级字节之后紧邻来源字节
  const sourceOffset = gradeByteOffset(target) + 1;
  const mutated = Buffer.from(target);
  mutated[sourceOffset] = 4;
  const rebuilt = wrap('CQP1', 3, [frames[0]!.bytes, mutated, frames[2]!.bytes, frames[3]!.bytes]);
  const error = expectWireError(() => ingest(db, rebuilt), 'SLOT_SOURCE_UNKNOWN');
  assert.equal(error.detail.position, 1);
}));

test('货位注记等级与装箱证据等级不一致时按货位拒绝且不留下占用', () => withDb((db) => {
  preloadMixedSources(db);
  const divergent = {
    ...mixedLoading(),
    slots: mixedLoading().slots.map((slot) =>
      slot.position === 2 ? { ...slot, grade: 'A' as const } : slot,
    ),
  };
  const error = expectWarehouseError(() => submit(db, divergent), 'SLOT_GRADE_MISMATCH');
  assert.equal(error.context.position, 2);
  assert.equal(error.context.cartonId, 'BOX-MB');
  assert.equal(error.context.annotatedGrade, 'A');
  assert.equal(error.context.recordedGrade, 'B');
  assert.equal(db.all('SELECT * FROM carton_claims').length, 0);
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM packets WHERE id=?', 'MLP-1')?.n, 0);
  assert.equal(submit(db, mixedLoading()).outcome, 'accepted');
}));

test('混级交付后 CQR2 回执逐货位携带等级和来源，接收方可离线核对', () => withDb((db) => {
  const load = preloadMixed(db);
  const request = { digest: load.digest, seal: 'SEAL-MIX-1', operator: 'GUARD-MIX', at: MIXED_RELEASE_AT };
  const released = confirmRelease(db, MIXED_SHIPMENT, 'MLP-1', request);
  assert.equal(released.outcome, 'released');
  assert.equal(released.format, 'CQR2');
  const bytes = issuedReceipt(db, MIXED_SHIPMENT, 'MLP-1');
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR2');
  const decoded = decodeReceipt(bytes);
  assert.equal(decoded.format, 'CQR2');
  assert.equal(decoded.digest, released.digest);
  assert.deepEqual(decoded.receipt.cartons.map((carton) => ({
    position: carton.position, cartonId: carton.cartonId, grams: carton.grams,
    grade: carton.grade, weightSource: carton.weightSource,
  })), [
    { position: 1, cartonId: 'BOX-MA', grams: 3600, grade: 'A', weightSource: 'PACK_SCALE' },
    { position: 2, cartonId: 'BOX-MB', grams: 3600, grade: 'B', weightSource: 'LOAD_SCALE' },
    { position: 3, cartonId: 'BOX-MC', grams: 3600, grade: 'C', weightSource: 'PACK_SCALE' },
  ]);
  assert.equal(decoded.receipt.grams, 10800);
  const mixed = decodeMixedReceipt(bytes);
  assert.equal(mixed.receipt.cartons[2]!.grade, 'C');
  const packDigest = db.one<{ digest: string }>('SELECT digest FROM packets WHERE id=?', 'MPP-1')!.digest;
  assert.ok(decoded.receipt.cartons.every((carton) => carton.packingDigest === packDigest));
  const again = confirmRelease(db, MIXED_SHIPMENT, 'MLP-1', request);
  assert.equal(again.outcome, 'duplicate');
  assert.equal(again.format, 'CQR2');
  assert.ok(issuedReceipt(db, MIXED_SHIPMENT, 'MLP-1').equals(bytes));
}));

test('旧装柜机的单级 A 柜仍签发原格式 CQR1/tag33 回执，旧接收方可按原格式读取', () => withDb((db) => {
  const setup = singleGradeA();
  registerShipment(db, setup.registration);
  submit(db, setup.sort);
  submit(db, setup.pack);
  const load = submit(db, setup.load);
  const released = confirmRelease(db, 'SG-A-01', 'SLP-1', {
    digest: load.digest, seal: 'SEAL-S', operator: 'GUARD-1', at: WINDOW_START + 400,
  });
  assert.equal(released.format, 'CQR1');
  const bytes = issuedReceipt(db, 'SG-A-01', 'SLP-1');
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR1');
  const { frames } = unwrap(bytes, 'CQR1', new Set([1]));
  assert.deepEqual(frames.slice(1).map((frame) => frame.bytes[0]), [33]);
  const decoded = decodeReceipt(bytes);
  assert.equal(decoded.format, 'CQR1');
  assert.equal(decoded.receipt.cartons[0]!.grade, 'A');
  assert.equal('weightSource' in decoded.receipt.cartons[0]!, false);
  const oldView = decodeLegacyReceiver(bytes);
  assert.deepEqual(oldView, [{ position: 1, cartonId: 'BOX-SA', grams: 1800, grade: 'A' }]);
}));

test('初始快照的 A/B 旧柜流程回执保持原格式且可被旧接收方读取', () => withDb((db) => {
  registerShipment(db, registration());
  const sortResult = submit(db, sorting());
  submit(db, packing());
  const load = submit(db, loading());
  const released = confirmRelease(db, 'YD-EXPORT-08', 'LP-1', {
    digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400,
  });
  assert.equal(released.format, 'CQR1');
  const bytes = issuedReceipt(db, 'YD-EXPORT-08', 'LP-1');
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR1');
  const oldView = decodeLegacyReceiver(bytes);
  assert.deepEqual(oldView.map((item) => [item.position, item.cartonId, item.grade]), [
    [1, 'BOX-A', 'A'], [2, 'BOX-B', 'B'],
  ]);
  assert.equal(sortResult.records, 2);
}));

test('旧装柜机装入 C 级箱时回执自动升级为 CQR2', () => withDb((db) => {
  const setup = singleGradeC();
  registerShipment(db, setup.registration);
  submit(db, setup.sort);
  submit(db, setup.pack);
  const load = submit(db, setup.load);
  const released = confirmRelease(db, 'SG-C-01', 'CLP-1', {
    digest: load.digest, seal: 'SEAL-C', operator: 'GUARD-1', at: WINDOW_START + 400,
  });
  assert.equal(released.format, 'CQR2');
  const bytes = issuedReceipt(db, 'SG-C-01', 'CLP-1');
  const decoded = decodeReceipt(bytes);
  assert.equal(decoded.format, 'CQR2');
  assert.equal(decoded.receipt.cartons[0]!.grade, 'C');
  assert.equal(decoded.receipt.cartons[0]!.weightSource, undefined);
}));

test('回执中无法辨认的等级注记同样指明货位', () => {
  const receipt = {
    shipmentId: 'SHIP-1', loadId: 'LOAD-1', destination: 'MANILA', containerId: 'CONT-1',
    seal: 'SEAL-1', operator: 'GUARD-1', confirmedAt: WINDOW_START, grams: 3600,
    loadDigest: 'a'.repeat(64),
    cartons: [{
      position: 1, cartonId: 'BOX-1', grams: 3600, grade: 'C' as const,
      packingDigest: 'b'.repeat(64), weightSource: 'PACK_SCALE' as const,
    }],
  };
  const bytes = encodeMixedReceipt(receipt);
  const { frames } = unwrap(bytes, 'CQR2', new Set([1]));
  const frame = Buffer.from(frames[1]!.bytes);
  // tag(1)+position(2)+idLen(1)+'BOX-1'(5)+grams(4) → 等级字节偏移 13
  frame[1 + 2 + 1 + 5 + 4] = 8;
  const rebuilt = wrap('CQR2', 1, [frames[0]!.bytes, frame]);
  const error = expectWireError(() => decodeReceipt(rebuilt), 'RECEIPT_GRADE_UNKNOWN');
  assert.equal(error.detail.position, 1);
});

test('可理解的补充注记随货位查询返回，其他资料分页与详情保持正常', () => withDb((db) => {
  registerShipment(db, registration());
  preloadMixed(db);
  submit(db, sorting());
  submit(db, packing());
  submit(db, loading());
  const detail = loadDetail(db, MIXED_SHIPMENT, 'MLP-1') as unknown as LoadDetailView;
  assert.equal(detail.status, 'staged');
  assert.deepEqual(detail.slots.map((slot) => ({
    position: slot.position, carton: slot.carton, grade: slot.grade,
    annotated: slot.annotated_grade, source: slot.weight_source,
  })), [
    { position: 1, carton: 'BOX-MA', grade: 'A', annotated: 'A', source: 'PACK_SCALE' },
    { position: 2, carton: 'BOX-MB', grade: 'B', annotated: 'B', source: 'LOAD_SCALE' },
    { position: 3, carton: 'BOX-MC', grade: 'C', annotated: 'C', source: 'PACK_SCALE' },
  ]);
  const carton = cartonDetail(db, MIXED_SHIPMENT, 'BOX-MC') as unknown as CartonDetailView;
  assert.equal(carton.carton.grade, 'C');
  assert.equal(carton.portions.length, 1);
  assert.equal(carton.portions[0]!.bin, 'BIN-MC');
  assert.equal(listShipment(db, MIXED_SHIPMENT, 'bins', new URLSearchParams()).items.length, 3);
  assert.equal(listShipment(db, MIXED_SHIPMENT, 'cartons', new URLSearchParams()).items.length, 3);
  assert.equal(listShipment(db, MIXED_SHIPMENT, 'packets', new URLSearchParams()).items.length, 3);
  assert.equal(listShipment(db, MIXED_SHIPMENT, 'loads', new URLSearchParams()).items.length, 1);
  assert.equal(shipmentSummary(db, MIXED_SHIPMENT).shipment.id, MIXED_SHIPMENT);
  assert.equal(listShipment(db, 'YD-EXPORT-08', 'bins', new URLSearchParams()).items.length, 2);
  const legacyLoad = loadDetail(db, 'YD-EXPORT-08', 'LP-1') as unknown as LoadDetailView;
  assert.equal(legacyLoad.slots.length, 2);
  assert.equal(legacyLoad.slots[0]!.annotated_grade ?? null, null);
  assert.equal(legacyLoad.slots[0]!.weight_source ?? null, null);
}));

test('来源别名可归一，缺失必需来源在编码侧拒绝，旧槽位仍走 tag 18，C 等级须走混级回执', () => {
  const aliased = {
    ...mixedLoading(),
    slots: [
      { position: 1, cartonId: 'BOX-MA', grams: 3600, grade: 'A', weightSource: 'pack' },
      { position: 2, cartonId: 'BOX-MB', grams: 3600, grade: 'B', weighSource: 'load' },
      { ...mixedLoading().slots[2] },
    ],
  };
  const decoded = decodePacket(encodePacket(aliased)).packet;
  if (decoded.kind !== 'load') throw new Error('expected load');
  assert.equal(decoded.slots[0]!.weightSource, 'PACK_SCALE');
  assert.equal(decoded.slots[1]!.weightSource, 'LOAD_SCALE');
  const missingSource = {
    ...mixedLoading(),
    slots: [{ ...mixedLoading().slots[0], weightSource: undefined }, ...mixedLoading().slots.slice(1)],
  };
  assert.throws(() => encodePacket(missingSource), wireCode('FIELD'));
  const legacyOnly = encodePacket(loading());
  const { frames } = unwrap(legacyOnly, 'CQP1', new Set([3]));
  assert.deepEqual(frames.slice(1).map((frame) => frame.bytes[0]), [18, 18]);
  const cReceipt = {
    shipmentId: 'S', loadId: 'L', destination: 'D', containerId: 'C', seal: 'E',
    loadDigest: 'a'.repeat(64), operator: 'G', confirmedAt: WINDOW_START, grams: 1,
    cartons: [{ position: 1, cartonId: 'B', grams: 1, grade: 'C' as const, packingDigest: 'b'.repeat(64) }],
  };
  assert.throws(() => encodeLegacyReceipt(cReceipt), wireCode('FIELD'));
  assert.equal(encodeReceipt(cReceipt).subarray(0, 4).toString('ascii'), 'CQR2');
  assert.equal(encodeMixedReceipt(cReceipt).subarray(0, 4).toString('ascii'), 'CQR2');
});

test('HTTP：混级端到端签放回执可核验，坏等级注记返回带货位的 422', async () => {
  const db = new WarehouseDatabase(':memory:');
  const server = createQuayServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  try {
    const register = await fetch(base + '/shipments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mixedRegistration()),
    });
    assert.equal(register.status, 201);
    const upload = async (packet: unknown) => {
      const response = await fetch(base + '/packets', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(encodePacket(packet)),
      });
      if (response.status !== 201) {
        assert.fail('upload failed: ' + response.status + ' ' + await response.text());
      }
      return response.json() as Promise<{ digest: string }>;
    };
    await upload(mixedSorting());
    await upload(mixedPacking());
    const loadResult = await upload(mixedLoading());
    const release = await fetch(base + `/shipments/${MIXED_SHIPMENT}/loads/MLP-1/release`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ digest: loadResult.digest, seal: 'SEAL-MIX-1', operator: 'GUARD-MIX', at: MIXED_RELEASE_AT }),
    });
    assert.equal(release.status, 201);
    const releaseJson = await release.json() as { format: string };
    assert.equal(releaseJson.format, 'CQR2');
    const receiptResponse = await fetch(base + `/shipments/${MIXED_SHIPMENT}/loads/MLP-1/receipt`);
    assert.equal(receiptResponse.status, 200);
    const receiptBytes = Buffer.from(await receiptResponse.arrayBuffer());
    assert.equal(receiptBytes.subarray(0, 4).toString('ascii'), 'CQR2');
    const verify = await fetch(base + '/receipts/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(receiptBytes),
    });
    assert.equal(verify.status, 200);
    const verified = await verify.json() as {
      format: string;
      receipt: { cartons: Array<{ position: number; grade: string; weightSource?: string }> };
    };
    assert.equal(verified.format, 'CQR2');
    assert.deepEqual(verified.receipt.cartons.map((c) => [c.position, c.grade, c.weightSource]), [
      [1, 'A', 'PACK_SCALE'], [2, 'B', 'LOAD_SCALE'], [3, 'C', 'PACK_SCALE'],
    ]);
    const bad = corruptSlotGrade(encodePacket(mixedLoading()), 2, 5);
    const inspect = await fetch(base + '/packets/inspect', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bad),
    });
    assert.equal(inspect.status, 422);
    const inspectJson = await inspect.json() as { code: string; detail: { position: number } };
    assert.equal(inspectJson.code, 'SLOT_GRADE_UNKNOWN');
    assert.equal(inspectJson.detail.position, 2);
    const ingestBad = await fetch(base + '/packets', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bad),
    });
    assert.equal(ingestBad.status, 422);
    const ingestJson = await ingestBad.json() as { code: string; detail: { position: number } };
    assert.equal(ingestJson.code, 'SLOT_GRADE_UNKNOWN');
    assert.equal(ingestJson.detail.position, 2);
    const detailResponse = await fetch(base + `/shipments/${MIXED_SHIPMENT}/loads/MLP-1`);
    assert.equal(detailResponse.status, 200);
    const detailJson = await detailResponse.json() as { slots: Array<{ annotated_grade: string; weight_source: string }> };
    assert.deepEqual(detailJson.slots.map((s) => [s.annotated_grade, s.weight_source]), [
      ['A', 'PACK_SCALE'], ['B', 'LOAD_SCALE'], ['C', 'PACK_SCALE'],
    ]);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
});

// ---- 本地夹具：纯单级 A / 纯 C 旧装柜机流程 ----

function singleGradeA() {
  return {
    registration: {
      id: 'SG-A-01', destination: 'TOKYO', allowedGrades: ['A'] as string[],
      minCartons: 1, maxGrams: 20000, opensAt: WINDOW_START, closesAt: WINDOW_START + 100000,
      devices: [
        { id: 'SORT-SA', role: 'sort' }, { id: 'PACK-SA', role: 'pack' }, { id: 'LOAD-SA', role: 'load' },
      ],
    },
    sort: {
      kind: 'sort' as const, shipmentId: 'SG-A-01', packetId: 'SSP-1', deviceId: 'SORT-SA', issuedAt: WINDOW_START + 10,
      bins: [{ id: 'BIN-SA', orchard: 'ORCHARD-1', grade: 'A' as const, count: 50, grams: 9000, defects: 0 }],
    },
    pack: {
      kind: 'pack' as const, shipmentId: 'SG-A-01', packetId: 'SPP-1', deviceId: 'PACK-SA', issuedAt: WINDOW_START + 20,
      cartons: [{ id: 'BOX-SA', grade: 'A' as const, grams: 1800, portions: [{ binId: 'BIN-SA', count: 10, grams: 1800 }] }],
    },
    load: {
      kind: 'load' as const, shipmentId: 'SG-A-01', packetId: 'SLP-1', deviceId: 'LOAD-SA', issuedAt: WINDOW_START + 30,
      containerId: 'CONT-SA', seal: 'SEAL-S', grams: 1800,
      slots: [{ position: 1, cartonId: 'BOX-SA', grams: 1800 }],
    },
  };
}

function singleGradeC() {
  return {
    registration: {
      id: 'SG-C-01', destination: 'OSAKA', allowedGrades: ['C'] as string[],
      minCartons: 1, maxGrams: 20000, opensAt: WINDOW_START, closesAt: WINDOW_START + 100000,
      devices: [
        { id: 'SORT-SC', role: 'sort' }, { id: 'PACK-SC', role: 'pack' }, { id: 'LOAD-SC', role: 'load' },
      ],
    },
    sort: {
      kind: 'sort' as const, shipmentId: 'SG-C-01', packetId: 'CSP-1', deviceId: 'SORT-SC', issuedAt: WINDOW_START + 10,
      bins: [{ id: 'BIN-SC', orchard: 'ORCHARD-3', grade: 'C' as const, count: 50, grams: 9000, defects: 10 }],
    },
    pack: {
      kind: 'pack' as const, shipmentId: 'SG-C-01', packetId: 'CPP-1', deviceId: 'PACK-SC', issuedAt: WINDOW_START + 20,
      cartons: [{ id: 'BOX-SC', grade: 'C' as const, grams: 1800, portions: [{ binId: 'BIN-SC', count: 10, grams: 1800 }] }],
    },
    load: {
      kind: 'load' as const, shipmentId: 'SG-C-01', packetId: 'CLP-1', deviceId: 'LOAD-SC', issuedAt: WINDOW_START + 30,
      containerId: 'CONT-SC', seal: 'SEAL-C', grams: 1800,
      slots: [{ position: 1, cartonId: 'BOX-SC', grams: 1800 }],
    },
  };
}
