import { MAX_FRAMES, unwrap, wrap, type Frame } from './envelope.js';
import { array, object, Reader, WireError, Writer } from './fields.js';

export const GRADES = ['A', 'B', 'C'] as const;
export type Grade = typeof GRADES[number];

/**
 * 货位重量的称重来源。
 * - PACK_SCALE：重量取自装箱机秤的装箱申报（与装箱记录、装箱包摘要同源）。
 * - LOAD_SCALE：重量取自装柜机现场扫码秤。
 * 旧装柜机的 SLOT 记录不带来源注记，按装箱记录核对，不臆造来源。
 */
export const WEIGHT_SOURCES = ['PACK_SCALE', 'LOAD_SCALE'] as const;
export type WeightSource = typeof WEIGHT_SOURCES[number];
export const WEIGHT_SOURCE_CODES: Readonly<Record<WeightSource, number>> = {
  PACK_SCALE: 1,
  LOAD_SCALE: 2,
};
const CODE_TO_WEIGHT_SOURCE: readonly (WeightSource | undefined)[] = [
  undefined,
  'PACK_SCALE',
  'LOAD_SCALE',
];

/**
 * 容忍调用方使用的来源别名（JSON 夹具、旧脚本等），统一归一到线协议枚举。
 * 二进制记录只写枚举码，解码结果始终是规范枚举值。
 */
export function weightSource(value: unknown): WeightSource {
  if (value === 'PACK_SCALE' || value === 'LOAD_SCALE') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (normalized === 'PACK' || normalized === 'PACKING' || normalized === 'PACK_SCALE' || normalized === 'PACKSCALE') {
      return 'PACK_SCALE';
    }
    if (normalized === 'LOAD' || normalized === 'LOADING' || normalized === 'LOAD_SCALE' || normalized === 'LOADSCALE') {
      return 'LOAD_SCALE';
    }
  }
  throw new WireError('FIELD', '称重来源须为 PACK_SCALE 或 LOAD_SCALE', { field: 'weightSource' });
}

export const MAX_BIN_ITEMS = 2000;
export const MAX_BIN_GRAMS = 800_000;
export const MAX_CARTON_GRAMS = 40_000;
export const MAX_PORTIONS = 12;
export const MAX_LOAD_GRAMS = 32_000_000;

export type Header = {
  shipmentId: string;
  packetId: string;
  deviceId: string;
  issuedAt: number;
};

export type Bin = {
  id: string;
  orchard: string;
  grade: Grade;
  count: number;
  grams: number;
  defects: number;
};

export type Portion = { binId: string; count: number; grams: number };
export type Carton = { id: string; grade: Grade; grams: number; portions: Portion[] };
/**
 * 货位（箱序）。旧装柜机的 tag-18 记录只有 position/cartonId/grams；
 * 新混级装柜机的 tag-19 记录额外携带逐货位适用等级注记与称重来源。
 */
export type Slot = {
  position: number;
  cartonId: string;
  grams: number;
  /** 新混级装柜机上报的该货位适用等级；旧记录缺省 */
  grade?: Grade;
  /** 该货位申报重量的称重来源；旧记录缺省 */
  weightSource?: WeightSource;
};

export type SortPacket = Header & { kind: 'sort'; bins: Bin[] };
export type PackPacket = Header & { kind: 'pack'; cartons: Carton[] };
export type LoadPacket = Header & {
  kind: 'load';
  containerId: string;
  seal: string;
  grams: number;
  slots: Slot[];
};

export type Packet = SortPacket | PackPacket | LoadPacket;

const MAGIC = 'CQP1';
const KIND = { sort: 1, pack: 2, load: 3 } as const;
const KIND_CODES = new Set<number>(Object.values(KIND));
const MANIFEST = 1;
const BIN = 16;
const CARTON = 17;
const SLOT = 18;
/** 混级货位注记记录：在旧 SLOT 三字段后追加等级码与称重来源码 */
const SLOT_GRADE = 19;

function reader(frame: Frame, expected: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== expected) {
    throw new WireError('RECORD_TYPE', '记录类型与所在包或位置不匹配', row.detail('tag', 0));
  }
  return row;
}

export function grade(value: unknown): Grade {
  if (value === 'A' || value === 'B' || value === 'C') {
    return value;
  }
  throw new WireError('FIELD', '等级须为 A、B 或 C', { field: 'grade' });
}

function readGrade(row: Reader): Grade {
  return GRADES[row.number('grade', 1, 0, 2)];
}

function writeGrade(row: Writer, value: unknown): Writer {
  return row.u8(GRADES.indexOf(grade(value)));
}

function readHeader(row: Reader): Header {
  return {
    shipmentId: row.id('shipmentId'),
    packetId: row.id('packetId'),
    deviceId: row.id('deviceId'),
    issuedAt: row.epoch('issuedAt'),
  };
}

function writeHeader(row: Record<string, unknown>): Writer {
  return new Writer().u8(MANIFEST)
    .id(row.shipmentId, 'shipmentId')
    .id(row.packetId, 'packetId')
    .id(row.deviceId, 'deviceId')
    .epoch(row.issuedAt, 'issuedAt');
}

function decodeBin(frame: Frame): Bin {
  const row = reader(frame, BIN);
  const bin = {
    id: row.id('binId'),
    orchard: row.id('orchard'),
    grade: readGrade(row),
    count: row.number('count', 2, 1, MAX_BIN_ITEMS),
    grams: row.number('grams', 4, 1, MAX_BIN_GRAMS),
    defects: row.number('defects', 2, 0, MAX_BIN_ITEMS),
  };
  row.end();
  return bin;
}

function encodeBin(input: unknown): Buffer {
  const bin = object(input, 'bin');
  return writeGrade(new Writer().u8(BIN).id(bin.id, 'binId').id(bin.orchard, 'orchard'), bin.grade)
    .number(bin.count, 'count', 2, 1, MAX_BIN_ITEMS)
    .number(bin.grams, 'grams', 4, 1, MAX_BIN_GRAMS)
    .number(bin.defects, 'defects', 2, 0, MAX_BIN_ITEMS)
    .finish();
}

function decodeCarton(frame: Frame): Carton {
  const row = reader(frame, CARTON);
  const id = row.id('cartonId');
  const cartonGrade = readGrade(row);
  const grams = row.number('grams', 4, 1, MAX_CARTON_GRAMS);
  const portionCount = row.number('portionCount', 1, 1, MAX_PORTIONS);
  const portions: Portion[] = [];
  for (let i = 0; i < portionCount; i++) {
    portions.push({
      binId: row.id('binId'),
      count: row.number('count', 2, 1, MAX_BIN_ITEMS),
      grams: row.number('portionGrams', 4, 1, MAX_CARTON_GRAMS),
    });
  }
  row.end();
  return { id, grade: cartonGrade, grams, portions };
}

function encodeCarton(input: unknown): Buffer {
  const carton = object(input, 'carton');
  const portions = array(carton.portions, 'portions', 1, MAX_PORTIONS);
  const row = writeGrade(new Writer().u8(CARTON).id(carton.id, 'cartonId'), carton.grade)
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .u8(portions.length);
  for (const item of portions) {
    const portion = object(item, 'portion');
    row.id(portion.binId, 'binId')
      .number(portion.count, 'count', 2, 1, MAX_BIN_ITEMS)
      .number(portion.grams, 'portionGrams', 4, 1, MAX_CARTON_GRAMS);
  }
  return row.finish();
}

function decodeSlot(frame: Frame): Slot {
  const row = reader(frame, SLOT);
  const slot = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
  };
  row.end();
  return slot;
}

function decodeGradeSlot(frame: Frame): Slot {
  const row = reader(frame, SLOT_GRADE);
  const position = row.number('position', 2, 1, MAX_FRAMES - 1);
  const cartonId = row.id('cartonId');
  const grams = row.number('grams', 4, 1, MAX_CARTON_GRAMS);
  const gradeDetail = row.detail('grade');
  const gradeCode = row.u8('grade');
  if (gradeCode > GRADES.length - 1) {
    throw new WireError(
      'SLOT_GRADE_UNKNOWN',
      `货位 ${position} 的必需等级注记无法辨认（等级码 ${gradeCode}），该柜不能签放`,
      { ...gradeDetail, position },
    );
  }
  const grade = GRADES[gradeCode] as Grade;
  const sourceDetail = row.detail('weightSource');
  const sourceCode = row.u8('weightSource');
  const weightSource = CODE_TO_WEIGHT_SOURCE[sourceCode];
  if (weightSource === undefined) {
    throw new WireError(
      'SLOT_SOURCE_UNKNOWN',
      `货位 ${position} 的称重来源注记无法辨认（来源码 ${sourceCode}），该柜不能签放`,
      { ...sourceDetail, position },
    );
  }
  row.end();
  return { position, cartonId, grams, grade, weightSource };
}

function decodeLoadRow(frame: Frame): Slot {
  // 标签是每条记录的首字节；旧标签 18 走原解析，新标签 19 走混级注记解析，
  // 其余标签沿用 reader() 的 RECORD_TYPE 拒绝（含帧位置细节）。
  if (frame.bytes[0] === SLOT_GRADE) {
    return decodeGradeSlot(frame);
  }
  return decodeSlot(frame);
}

function encodeSlot(input: unknown): Buffer {
  const slot = object(input, 'slot');
  const grade = slot.grade;
  // 兼容个别调用方使用 weighSource 命名；线协议与解码结果统一为 weightSource。
  const weightSourceValue = slot.weightSource ?? slot.weighSource;
  if (grade !== undefined || weightSourceValue !== undefined) {
    return encodeGradeSlot(slot, grade, weightSourceValue);
  }
  return new Writer().u8(SLOT)
    .number(slot.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(slot.cartonId, 'cartonId')
    .number(slot.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .finish();
}

function encodeGradeSlot(slot: Record<string, unknown>, grade: unknown, weightSourceValue: unknown): Buffer {
  // 混级货位记录中等级与来源都是必需注记：缺失或不可辨认在编码侧即拒绝，
  // 与解码侧的 SLOT_GRADE_UNKNOWN / SLOT_SOURCE_UNKNOWN 形成对称约束。
  const row = writeGrade(new Writer().u8(SLOT_GRADE)
    .number(slot.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(slot.cartonId, 'cartonId')
    .number(slot.grams, 'grams', 4, 1, MAX_CARTON_GRAMS), grade);
  return row.u8(WEIGHT_SOURCE_CODES[weightSource(weightSourceValue)]).finish();
}

export function decodePacket(bytes: Buffer): { packet: Packet; digest: string } {
  const { kind, frames, digest } = unwrap(bytes, MAGIC, KIND_CODES);
  if (frames.length < 2) {
    throw new WireError('EMPTY_PACKET', '交接包缺少业务记录');
  }
  const [manifest, ...rows] = frames;
  const row = reader(manifest, MANIFEST);
  const header = readHeader(row);
  let packet: Packet;
  switch (kind) {
    case KIND.sort:
      row.end('manifest');
      packet = { ...header, kind: 'sort', bins: rows.map(decodeBin) };
      break;
    case KIND.pack:
      row.end('manifest');
      packet = { ...header, kind: 'pack', cartons: rows.map(decodeCarton) };
      break;
    default: {
      const containerId = row.id('containerId');
      const seal = row.id('seal');
      const grams = row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS);
      row.end('manifest');
      packet = { ...header, kind: 'load', containerId, seal, grams, slots: rows.map(decodeLoadRow) };
    }
  }
  return { packet, digest };
}

export function encodePacket(input: unknown): Buffer {
  const packet = object(input, 'packet');
  const header = writeHeader(packet);
  switch (packet.kind) {
    case 'sort':
      return wrap(MAGIC, KIND.sort, [header.finish(), ...array(packet.bins, 'bins', 1, MAX_FRAMES - 1).map(encodeBin)]);
    case 'pack':
      return wrap(MAGIC, KIND.pack, [header.finish(), ...array(packet.cartons, 'cartons', 1, MAX_FRAMES - 1).map(encodeCarton)]);
    case 'load':
      header.id(packet.containerId, 'containerId')
        .id(packet.seal, 'seal')
        .number(packet.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS);
      return wrap(MAGIC, KIND.load, [header.finish(), ...array(packet.slots, 'slots', 1, MAX_FRAMES - 1).map(encodeSlot)]);
    default:
      throw new WireError('FIELD', '包类型须为 sort、pack 或 load', { field: 'kind' });
  }
}
