import { MAX_FRAMES, unwrap, wrap, type Frame } from '../wire/envelope.js';
import { Reader, WireError, Writer } from '../wire/fields.js';
import {
  GRADES,
  MAX_CARTON_GRAMS,
  MAX_LOAD_GRAMS,
  WEIGHT_SOURCE_CODES,
  type Grade,
  type WeightSource,
} from '../wire/packets.js';

/** 原格式放行回执标记：旧版只读接收方只认识 CQR1 + tag 32/33。 */
const MAGIC = 'CQR1';
/** 混级回执标记：逐货位携带 A/B/C 适用等级与称重来源（tag 34）。 */
const MIXED_MAGIC = 'CQR2';
const KINDS = new Set([1]);
const SUMMARY = 32;
const CARTON_EVIDENCE = 33;
/** 混级货位证据：在 tag 33 的等级字节上把范围扩到 A/B/C，并追加称重来源码。 */
const MIXED_CARTON_EVIDENCE = 34;

const RECEIPT_SOURCE_BY_CODE: readonly (WeightSource | undefined)[] = [
  undefined,
  'PACK_SCALE',
  'LOAD_SCALE',
];

export type CartonEvidence = {
  position: number;
  cartonId: string;
  grams: number;
  grade: Grade;
  packingDigest: string;
  /** 仅混级回执（tag 34 / CQR2）携带；原格式回执没有该字段 */
  weightSource?: WeightSource;
};

export type Receipt = {
  shipmentId: string;
  loadId: string;
  destination: string;
  containerId: string;
  seal: string;
  loadDigest: string;
  operator: string;
  confirmedAt: number;
  grams: number;
  cartons: CartonEvidence[];
};

export type DecodedReceipt = {
  receipt: Receipt;
  digest: string;
  /** 回执线格式：CQR1 为原格式（tag 33），CQR2 为混级格式（tag 34） */
  format: 'CQR1' | 'CQR2';
};

function verifyTotal(receipt: Receipt): void {
  let total = 0;
  const identifiers = new Set<string>();
  for (const [index, carton] of receipt.cartons.entries()) {
    if (carton.position !== index + 1 || identifiers.has(carton.cartonId)) {
      throw new WireError('RECEIPT_ORDER', '回执的货位须连续且箱号须唯一', { frame: index + 1 });
    }
    total += carton.grams;
    identifiers.add(carton.cartonId);
  }
  if (total !== receipt.grams) {
    throw new WireError('RECEIPT_TOTAL', '回执箱重之和与总重不符');
  }
}

function writeSummary(receipt: Receipt): Buffer {
  return new Writer().u8(SUMMARY)
    .id(receipt.shipmentId, 'shipmentId').id(receipt.loadId, 'loadId')
    .id(receipt.destination, 'destination').id(receipt.containerId, 'containerId')
    .id(receipt.seal, 'seal').hash(receipt.loadDigest, 'loadDigest')
    .id(receipt.operator, 'operator').epoch(receipt.confirmedAt, 'confirmedAt')
    .number(receipt.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS)
    .finish();
}

/**
 * 原格式回执：与初始快照逐字节一致（CQR1，tag 33，等级码仅 0/1 即 A/B）。
 * 旧版只读接收方靠这条路径读取单级柜（及 A/B 柜）回执。
 */
export function encodeLegacyReceipt(receipt: Receipt): Buffer {
  verifyTotal(receipt);
  const cartons = receipt.cartons.map((carton) => new Writer().u8(CARTON_EVIDENCE)
    .number(carton.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(carton.cartonId, 'cartonId')
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .number(GRADES.indexOf(carton.grade), 'grade', 1, 0, 1)
    .hash(carton.packingDigest, 'packingDigest').finish());
  return wrap(MAGIC, 1, [writeSummary(receipt), ...cartons]);
}

/**
 * 混级回执：CQR2，每个货位一条 tag 34 记录，等级码覆盖 A/B/C，
 * 并显式携带称重来源码（0 表示旧证据推导、未标注来源）。
 */
export function encodeMixedReceipt(receipt: Receipt): Buffer {
  verifyTotal(receipt);
  const cartons = receipt.cartons.map((carton) => {
    const gradeCode = GRADES.indexOf(carton.grade);
    if (gradeCode < 0 || gradeCode > 2) {
      throw new WireError('FIELD', '回执等级须为 A、B 或 C', { field: 'grade' });
    }
    const sourceCode = carton.weightSource === undefined ? 0 : WEIGHT_SOURCE_CODES[carton.weightSource];
    return new Writer().u8(MIXED_CARTON_EVIDENCE)
      .number(carton.position, 'position', 2, 1, MAX_FRAMES - 1)
      .id(carton.cartonId, 'cartonId')
      .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
      .number(gradeCode, 'grade', 1, 0, 2)
      .u8(sourceCode)
      .hash(carton.packingDigest, 'packingDigest').finish();
  });
  return wrap(MIXED_MAGIC, 1, [writeSummary(receipt), ...cartons]);
}

/**
 * 按货位证据选择回执格式：所有货位都能用原格式表达（A/B 且无来源注记）时
 * 输出与旧版完全相同的 CQR1 回执；只要出现 C 等级或称重来源注记，
 * 就输出 CQR2 混级回执，使接收方能逐货位核对等级和来源。
 */
export function encodeReceipt(receipt: Receipt): Buffer {
  const legacyCompatible = receipt.cartons.every(
    (carton) => carton.grade !== 'C' && carton.weightSource === undefined,
  );
  return legacyCompatible ? encodeLegacyReceipt(receipt) : encodeMixedReceipt(receipt);
}

function taggedReader(frame: Frame, tag: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== tag) {
    throw new WireError('RECORD_TYPE', '回执记录类型错误', row.detail('tag', 0));
  }
  return row;
}

function readLegacyCarton(frame: Frame): CartonEvidence {
  const row = taggedReader(frame, CARTON_EVIDENCE);
  const carton: CartonEvidence = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
    grade: GRADES[row.number('grade', 1, 0, 1)] as Grade,
    packingDigest: row.hash('packingDigest'),
  };
  row.end();
  return carton;
}

function readExtendedCarton(frame: Frame): CartonEvidence {
  const row = taggedReader(frame, MIXED_CARTON_EVIDENCE);
  const position = row.number('position', 2, 1, MAX_FRAMES - 1);
  const cartonId = row.id('cartonId');
  const grams = row.number('grams', 4, 1, MAX_CARTON_GRAMS);
  const gradeDetail = row.detail('grade');
  const gradeCode = row.u8('grade');
  if (gradeCode > GRADES.length - 1) {
    throw new WireError(
      'RECEIPT_GRADE_UNKNOWN',
      `回执货位 ${position} 的等级注记无法辨认（等级码 ${gradeCode}）`,
      { ...gradeDetail, position },
    );
  }
  const grade = GRADES[gradeCode] as Grade;
  const sourceDetail = row.detail('weightSource');
  const sourceCode = row.u8('weightSource');
  const weightSource = RECEIPT_SOURCE_BY_CODE[sourceCode];
  if (sourceCode !== 0 && weightSource === undefined) {
    throw new WireError(
      'RECEIPT_SOURCE_UNKNOWN',
      `回执货位 ${position} 的称重来源注记无法辨认（来源码 ${sourceCode}）`,
      { ...sourceDetail, position },
    );
  }
  const carton: CartonEvidence = {
    position,
    cartonId,
    grams,
    grade,
    packingDigest: row.hash('packingDigest'),
  };
  if (weightSource !== undefined) {
    carton.weightSource = weightSource;
  }
  row.end();
  return carton;
}

function readReceiptCarton(frame: Frame): CartonEvidence {
  const tag = frame.bytes[0];
  if (tag === CARTON_EVIDENCE) {
    return readLegacyCarton(frame);
  }
  if (tag === MIXED_CARTON_EVIDENCE) {
    return readExtendedCarton(frame);
  }
  return readLegacyCarton(frame);
}

function decodeFamily(bytes: Buffer, magic: string, format: 'CQR1' | 'CQR2'): DecodedReceipt {
  const { frames, digest } = unwrap(bytes, magic, KINDS);
  if (frames.length < 2) {
    throw new WireError('EMPTY_RECEIPT', '回执缺少装柜箱明细');
  }
  const [summary, ...cartons] = frames;
  const row = taggedReader(summary, SUMMARY);
  const receipt: Receipt = {
    shipmentId: row.id('shipmentId'),
    loadId: row.id('loadId'),
    destination: row.id('destination'),
    containerId: row.id('containerId'),
    seal: row.id('seal'),
    loadDigest: row.hash('loadDigest'),
    operator: row.id('operator'),
    confirmedAt: row.epoch('confirmedAt'),
    grams: row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS),
    cartons: cartons.map(readReceiptCarton),
  };
  row.end('summary');
  verifyTotal(receipt);
  return { receipt, digest, format };
}

/**
 * 解码放行回执：同时接受原格式 CQR1（tag 33，以及前向兼容的 tag 34）
 * 与混级 CQR2（tag 34）。运输校验（CRC/摘要）仍由 unwrap 统一完成。
 */
export function decodeReceipt(bytes: Buffer): DecodedReceipt {
  const magic = bytes.length >= 4 ? bytes.subarray(0, 4).toString('ascii') : '';
  if (magic === MIXED_MAGIC) {
    return decodeFamily(bytes, MIXED_MAGIC, 'CQR2');
  }
  return decodeFamily(bytes, MAGIC, 'CQR1');
}

/** 仅供混级接收方使用：要求 CQR2 混级回执并返回逐货位等级与来源。 */
export function decodeMixedReceipt(bytes: Buffer): { receipt: Receipt; digest: string } {
  const decoded = decodeReceipt(bytes);
  if (decoded.format !== 'CQR2') {
    throw new WireError('MAGIC', '混级逐货位回执须使用 CQR2 标记', { offset: 0 });
  }
  return { receipt: decoded.receipt, digest: decoded.digest };
}
