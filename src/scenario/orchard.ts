import { type LoadPacket, type PackPacket, type SortPacket } from '../wire/packets.js';

export const WINDOW_START = 1796682000000;
export const SHIPMENT = 'YD-EXPORT-08';

export function registration() {
  return {
    id: SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 50000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 10000,
    devices: [
      { id: 'SORT-1', role: 'sort' },
      { id: 'PACK-1', role: 'pack' },
      { id: 'LOAD-1', role: 'load' },
    ],
  };
}

export function sorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SHIPMENT, packetId: 'SP-1',
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  };
}

export function packing(): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-1',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-A', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
      { id: 'BOX-B', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-B', count: 20, grams: 3600 }] },
    ],
  };
}

export function loading(): LoadPacket {
  return {
    kind: 'load', shipmentId: SHIPMENT, packetId: 'LP-1',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-1', seal: 'SEAL-1', grams: 7200,
    slots: [
      { cartonId: 'BOX-A', position: 1, grams: 3600 },
      { cartonId: 'BOX-B', position: 2, grams: 3600 },
    ],
  };
}

// ---- 新混级订单：同一柜内 A/B/C 三级，新装柜机逐货位上报等级注记与称重来源 ----

export const MIXED_SHIPMENT = 'YD-MIX-09';
export const MIXED_START = WINDOW_START + 1_000_000;

export function mixedRegistration() {
  return {
    id: MIXED_SHIPMENT,
    destination: 'SINGAPORE',
    allowedGrades: ['A', 'B', 'C'],
    minCartons: 3,
    maxGrams: 60000,
    opensAt: MIXED_START,
    closesAt: MIXED_START + 100000,
    devices: [
      { id: 'SORT-MIX', role: 'sort' },
      { id: 'PACK-MIX', role: 'pack' },
      { id: 'LOAD-MIX', role: 'load' },
    ],
  };
}

export function mixedSorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: MIXED_SHIPMENT, packetId: 'MSP-1',
    deviceId: 'SORT-MIX', issuedAt: MIXED_START + 100,
    bins: [
      { id: 'BIN-MA', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-MB', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
      { id: 'BIN-MC', orchard: 'ORCHARD-3', grade: 'C', count: 100, grams: 18000, defects: 12 },
    ],
  };
}

export function mixedPacking(): PackPacket {
  return {
    kind: 'pack', shipmentId: MIXED_SHIPMENT, packetId: 'MPP-1',
    deviceId: 'PACK-MIX', issuedAt: MIXED_START + 200,
    cartons: [
      { id: 'BOX-MA', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-MA', count: 20, grams: 3600 }] },
      { id: 'BOX-MB', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-MB', count: 20, grams: 3600 }] },
      { id: 'BOX-MC', grade: 'C', grams: 3600, portions: [{ binId: 'BIN-MC', count: 20, grams: 3600 }] },
    ],
  };
}

export function mixedLoading(): LoadPacket {
  return {
    kind: 'load', shipmentId: MIXED_SHIPMENT, packetId: 'MLP-1',
    deviceId: 'LOAD-MIX', issuedAt: MIXED_START + 300,
    containerId: 'CONT-MIX-1', seal: 'SEAL-MIX-1', grams: 10800,
    slots: [
      { cartonId: 'BOX-MA', position: 1, grams: 3600, grade: 'A', weightSource: 'PACK_SCALE' },
      { cartonId: 'BOX-MB', position: 2, grams: 3600, grade: 'B', weightSource: 'LOAD_SCALE' },
      { cartonId: 'BOX-MC', position: 3, grams: 3600, grade: 'C', weightSource: 'PACK_SCALE' },
    ],
  };
}

