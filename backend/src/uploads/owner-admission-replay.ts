import { BadRequestException, ConflictException, GoneException } from "@nestjs/common";
import type { EntityManager } from "typeorm";

export interface OwnerAdmissionOperation {
  ownerId: number;
  kind: "folder" | "session";
  key: string;
  input: readonly unknown[];
}

const LIFETIME_MS = 24 * 60 * 60_000;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const OWNER_UPLOAD_KEY_PATTERN = /^\d{13}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function ownerAdmissionOperation(
  ownerId: number, kind: OwnerAdmissionOperation["kind"], key: string | undefined, input: readonly unknown[],
): OwnerAdmissionOperation | undefined {
  if (key === undefined) return undefined;
  if (typeof key !== "string" || !OWNER_UPLOAD_KEY_PATTERN.test(key))
    throw new BadRequestException("Invalid upload request key");
  const created = Number(key.slice(0, 13));
  if (created > Date.now() + MAX_CLOCK_SKEW_MS)
    throw new BadRequestException("Upload request key has a future timestamp");
  if (created + LIFETIME_MS <= Date.now())
    throw new GoneException("Upload request key has expired; use the existing item");
  return { ownerId, kind, key, input };
}

function requireTransaction(manager: EntityManager) {
  if (manager.queryRunner?.isTransactionActive !== true)
    throw new Error("Owner admission receipt requires the creating transaction");
}

/** Caller must hold the owner's mutation lock before checking/recording. */
export async function findOwnerAdmissionReceipt(manager: EntityManager, op?: OwnerAdmissionOperation): Promise<number | undefined> {
  if (!op) return undefined;
  requireTransaction(manager);
  const [row]: { matched: boolean; resultId: number }[] = await manager.query(
    'SELECT input = $4::jsonb AS matched, "resultId" FROM owner_admission_receipts WHERE "ownerId"=$1 AND kind=$2 AND key=$3',
    [op.ownerId, op.kind, op.key, JSON.stringify(op.input)],
  );
  if (!row) return undefined;
  if (row.matched !== true)
    throw new ConflictException("Upload request key is already associated with different input");
  return row.resultId;
}

export async function recordOwnerAdmissionReceipt(manager: EntityManager, op: OwnerAdmissionOperation | undefined, resultId: number) {
  if (!op) return;
  requireTransaction(manager);
  // Expired keys cannot be used even after removal of their receipts. Grace
  // protects intra-request processing and small clock differences.
  await manager.query('DELETE FROM owner_admission_receipts WHERE "ownerId"=$1 AND "retainUntil"<clock_timestamp()', [op.ownerId]);
  await manager.query(
    'INSERT INTO owner_admission_receipts ("ownerId",kind,key,input,"resultId","retainUntil") VALUES ($1,$2,$3,$4::jsonb,$5,$6)',
    [op.ownerId, op.kind, op.key, JSON.stringify(op.input), resultId,
      new Date(Number(op.key.slice(0, 13)) + LIFETIME_MS + 2 * MAX_CLOCK_SKEW_MS)],
  );
}
