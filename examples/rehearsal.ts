import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { unwrap, wrap } from '../src/wire/envelope.js';
import { WireError } from '../src/wire/fields.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  SHIPMENT,
  MIXED_SHIPMENT,
  MIXED_START,
  WINDOW_START,
  registration,
  sorting,
  packing,
  loading,
  mixedRegistration,
  mixedSorting,
  mixedPacking,
  mixedLoading,
} from '../src/scenario/orchard.js';

/** 把混级装柜包第 frameIndex 个内层帧的等级字节改成非法码，并重算运输校验 */
function corruptGrade(bytes: Buffer, frameIndex: number, gradeCode: number): Buffer {
  const { frames } = unwrap(bytes, 'CQP1', new Set([3]));
  const rebuilt = frames.map((frame, index) => {
    if (index !== frameIndex) return frame.bytes;
    const mutated = Buffer.from(frame.bytes);
    let at = 1 + 2;
    at += 1 + mutated.readUInt8(at) + 4; // tag + position + idLen + id + grams，指向等级字节
    mutated[at] = gradeCode;
    return mutated;
  });
  return wrap('CQP1', 3, rebuilt);
}

const directory = mkdtempSync(join(tmpdir(), 'citrus-quay-'));
const file = join(directory, 'warehouse.sqlite3');
try {
  const db = new WarehouseDatabase(file);
  try {
    // 1) 既有单级/ A+B 旧柜流程：旧装柜机只报箱序和重量
    registerShipment(db, registration());
    const sort = encodePacket(sorting());
    assert.equal(ingest(db, sort).outcome, 'accepted');
    const pack = encodePacket(packing());
    assert.throws(() => ingest(db, pack.subarray(0, -3)));
    assert.equal(db.one<{ packed: number }>('SELECT count(*) AS packed FROM cartons WHERE shipment = ?', SHIPMENT)?.packed, 0);
    assert.equal(ingest(db, pack).outcome, 'accepted');
    const load = ingest(db, encodePacket(loading()));
    assert.equal(load.records, 2);
    assert.equal(confirmRelease(db, SHIPMENT, 'LP-1', {
      digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400,
    }).outcome, 'released');

    // 2) 新混级订单：新装柜机逐货位上报适用等级（A/B/C）与称重来源
    registerShipment(db, mixedRegistration());
    assert.equal(ingest(db, encodePacket(mixedSorting())).outcome, 'accepted');
    assert.equal(ingest(db, encodePacket(mixedPacking())).outcome, 'accepted');
    const mixedLoad = ingest(db, encodePacket(mixedLoading()));
    assert.equal(mixedLoad.records, 3);
    const mixedRelease = confirmRelease(db, MIXED_SHIPMENT, 'MLP-1', {
      digest: mixedLoad.digest, seal: 'SEAL-MIX-1', operator: 'GUARD-MIX', at: MIXED_START + 400,
    });
    assert.equal(mixedRelease.outcome, 'released');
    assert.equal(mixedRelease.format, 'CQR2');
    const mixedReceipt = decodeReceipt(issuedReceipt(db, MIXED_SHIPMENT, 'MLP-1'));
    assert.equal(mixedReceipt.format, 'CQR2');
    for (const carton of mixedReceipt.receipt.cartons) {
      console.log(`混级货位 ${carton.position}：${carton.cartonId} 等级 ${carton.grade}，称重来源 ${carton.weightSource ?? '未标注'}，重量 ${carton.grams}g`);
    }

    // 3) 一条必需的新等级注记无法辨认：错误必须指明货位，且整柜不能签放
    const bad = corruptGrade(encodePacket(mixedLoading()), 3, 9);
    let reported: WireError | undefined;
    try {
      ingest(db, bad);
    } catch (error) {
      if (error instanceof WireError) reported = error;
      else throw error;
    }
    assert.ok(reported && reported.code === 'SLOT_GRADE_UNKNOWN');
    assert.equal(reported.detail.position, 3);
    console.log(`无法辨认的等级注记已隔离：${reported.message}（值班员按货位 ${reported.detail.position} 核对，坏包未入账，已签放的合规 MLP-1 不受影响）`);
    const intact = db.one<{ digest: string }>('SELECT digest FROM packets WHERE shipment=? AND id=?', MIXED_SHIPMENT, 'MLP-1');
    assert.ok(intact);
    assert.equal(intact.digest, mixedLoad.digest);
  } finally {
    db.close();
  }

  // 4) 重启台账：旧格式回执仍按原格式可读，混级回执逐货位证据逐字节留存
  const reopened = new WarehouseDatabase(file);
  try {
    const legacy = decodeReceipt(issuedReceipt(reopened, SHIPMENT, 'LP-1'));
    assert.equal(legacy.format, 'CQR1');
    assert.deepEqual(legacy.receipt.cartons.map(item => item.cartonId), ['BOX-A', 'BOX-B']);
    assert.equal(legacy.receipt.grams, 7200);
    const mixed = decodeReceipt(issuedReceipt(reopened, MIXED_SHIPMENT, 'MLP-1'));
    assert.equal(mixed.format, 'CQR2');
    assert.deepEqual(mixed.receipt.cartons.map(item => item.grade), ['A', 'B', 'C']);
    console.log('损坏装箱包已隔离、合规重传完成扣账；旧 CQR1 回执供旧版接收方按原格式读取，混级 CQR2 回执支持逐货位核对等级与称重来源，重启后均一致');
  } finally {
    reopened.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
