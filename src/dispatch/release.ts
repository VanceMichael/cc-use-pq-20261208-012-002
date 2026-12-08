import { digestHex, identifier, object, quantity } from '../wire/fields.js';
import type { WeightSource } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from '../warehouse/database.js';
import { checkWindow, requireShipment } from '../warehouse/intake.js';
import { requireManifest, type Manifest } from '../warehouse/loading.js';
import { decodeReceipt, encodeReceipt, type CartonEvidence } from './receipt.js';

type Confirmation = { digest: string; seal: string; at: number };
type SavedRelease = { operator: string; confirmed_at: number; digest: string; body: Uint8Array };
type ReleaseResult = { outcome: 'released' | 'duplicate'; digest: string; confirmedAt: number; format: 'CQR1' | 'CQR2' };

function confirmation(input: Record<string, unknown>): Confirmation {
  return {
    digest: digestHex(input.digest, 'digest'),
    seal: identifier(input.seal, 'seal'),
    at: quantity(input.at, 'at', 1, 253402300799999),
  };
}

function matchLoad(load: Manifest, check: Confirmation): void {
  if (load.digest !== check.digest || load.seal !== check.seal) {
    throw new WarehouseError('LOAD_EVIDENCE', '封签或装柜包摘要与在库申报不符', { loadId: load.packet });
  }
  if (check.at < load.issued_at) {
    throw new WarehouseError('CONFIRMATION_TIME', '确认时间早于装柜申报', { loadId: load.packet }, 422);
  }
}

export function cancelLoad(db: WarehouseDatabase, shipmentId: string, loadId: string, input: unknown): {
  outcome: 'canceled' | 'duplicate';
  canceledAt: number;
} {
  const check = confirmation(object(input, 'cancellation'));
  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    const load = requireManifest(db, shipmentId, loadId);
    matchLoad(load, check);
    if (load.released_at !== null) {
      throw new WarehouseError('ALREADY_RELEASED', '已签放的柜不能撤销装柜', { loadId });
    }
    if (load.canceled_at !== null) {
      if (check.at !== load.canceled_at) {
        throw new WarehouseError('ALREADY_CANCELED', '装柜已有不同的撤销时间', { loadId });
      }
      return { outcome: 'duplicate', canceledAt: check.at };
    }
    checkWindow(shipment, check.at);
    db.sql.prepare('UPDATE loads SET canceled_at = ? WHERE shipment = ? AND packet = ?')
      .run(check.at, shipmentId, loadId);
    db.sql.prepare('DELETE FROM carton_claims WHERE shipment = ? AND load = ?').run(shipmentId, loadId);
    return { outcome: 'canceled', canceledAt: check.at };
  });
}

export function confirmRelease(db: WarehouseDatabase, shipmentId: string, loadId: string, input: unknown): ReleaseResult {
  const body = object(input, 'release');
  const check = confirmation(body);
  const operator = identifier(body.operator, 'operator');
  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    const load = requireManifest(db, shipmentId, loadId);
    matchLoad(load, check);
    if (load.canceled_at !== null) {
      throw new WarehouseError('LOAD_CANCELED', '已撤销的装柜不能签放', { loadId });
    }
    const existing = db.one<SavedRelease>(
      'SELECT * FROM releases WHERE shipment = ? AND load = ?', shipmentId, loadId,
    );
    if (existing) {
      if (existing.operator !== operator || existing.confirmed_at !== check.at) {
        throw new WarehouseError('RELEASE_CONFLICT', '已签放的柜具有不同的经办人或确认时间', { loadId });
      }
      const format = Buffer.from(existing.body).subarray(0, 4).toString('ascii') === 'CQR2'
        ? 'CQR2' as const : 'CQR1' as const;
      return { outcome: 'duplicate', digest: existing.digest, confirmedAt: existing.confirmed_at, format };
    }
    checkWindow(shipment, check.at);
    const rows = db.all<{
      position: number;
      cartonId: string;
      grams: number;
      grade: CartonEvidence['grade'];
      packingDigest: string;
      weightSource: WeightSource | null;
    }>(`
      SELECT s.position, s.carton AS cartonId, s.grams, c.grade, p.digest AS packingDigest,
             s.weight_source AS weightSource
      FROM slots s
      JOIN carton_claims a ON a.shipment = s.shipment AND a.carton = s.carton AND a.load = s.load
      JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
      JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
      WHERE s.shipment = ? AND s.load = ?
      ORDER BY s.position
    `, shipmentId, loadId);
    const cartons: CartonEvidence[] = rows.map((row) => {
      const evidence: CartonEvidence = {
        position: row.position,
        cartonId: row.cartonId,
        grams: row.grams,
        grade: row.grade,
        packingDigest: row.packingDigest,
      };
      if (row.weightSource === 'PACK_SCALE' || row.weightSource === 'LOAD_SCALE') {
        evidence.weightSource = row.weightSource;
      }
      return evidence;
    });
    const recorded = db.one<{ rows: number }>(
      'SELECT rows FROM packets WHERE shipment = ? AND id = ?', shipmentId, loadId,
    );
    if (cartons.length !== recorded?.rows) {
      throw new WarehouseError('CLAIMS_INCOMPLETE', '占用箱明细不完整，无法签发回执', { loadId }, 500);
    }
    const receipt = encodeReceipt({
      shipmentId, loadId, destination: shipment.destination, containerId: load.container,
      seal: load.seal, loadDigest: load.digest, operator, confirmedAt: check.at, grams: load.grams, cartons,
    });
    const digest = receipt.subarray(-32).toString('hex');
    const format = receipt.subarray(0, 4).toString('ascii') === 'CQR2' ? 'CQR2' : 'CQR1';
    db.sql.prepare(`
      INSERT INTO releases (shipment, load, operator, confirmed_at, digest, body) VALUES (?, ?, ?, ?, ?, ?)
    `).run(shipmentId, loadId, operator, check.at, digest, receipt);
    return { outcome: 'released', digest, confirmedAt: check.at, format };
  });
}

export function issuedReceipt(db: WarehouseDatabase, shipmentId: string, loadId: string): Buffer {
  const saved = db.one<SavedRelease>(
    'SELECT operator, confirmed_at, digest, body FROM releases WHERE shipment = ? AND load = ?', shipmentId, loadId,
  );
  if (!saved) {
    throw new WarehouseError('RECEIPT_PENDING', '该柜尚没有可领取的放行回执', { shipmentId, loadId }, 404);
  }
  const bytes = Buffer.from(saved.body);
  if (decodeReceipt(bytes).digest !== saved.digest) {
    throw new WarehouseError('RECEIPT_STORAGE', '在库回执摘要与登记不符', { shipmentId, loadId }, 500);
  }
  return bytes;
}
