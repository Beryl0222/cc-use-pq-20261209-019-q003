import { dirname, join } from "node:path";
import type { Source } from "../field/register.js";
import { count, token } from "../field/rules.js";
import type { Evidence } from "../wire/edition-file.js";
import { readSingleRecord, verifyEvidenceRange } from "./evidence-range.js";
import { parseManifest, readJSON } from "./files.js";
import { verifySeatProofs, type ProofOriginal } from "./proof-span.js";
import type { Release } from "./snapshot.js";

export interface SeatOriginal {
  id: string;
  division: string;
  source: Source;
  evidence: Evidence;
  record: unknown;
  proofs: ProofOriginal[];
}

function locate(release: Release, division: string, position: number) {
  const list = release.sheet.lists.find(row => row.division === division);
  const seat = list?.seats.find(row => row.number === position);
  if (!seat?.entry) {
    throw new Error("seat has no issued entrant");
  }
  const evidence = seat.entry.evidence;
  const source = release.sheet.sources.find(row => row.name === evidence.name);
  if (!source || source.state !== "accepted") {
    throw new Error("seat has no accepted original");
  }
  return { seat, evidence, source };
}

function verifyRecord(bytes: Buffer, evidence: Evidence, id: string, division: string): unknown {
  const fields = readSingleRecord(bytes, evidence) as Partial<{ id: string; division: string; kind: string }>;
  if (!fields || fields.id !== id || fields.division !== division || fields.kind !== "enter") {
    throw new Error("cited record belongs to another entry");
  }
  return fields;
}

export async function seatOriginal(
  release: Release,
  manifestPath: string,
  division: unknown,
  position: unknown,
): Promise<SeatOriginal> {
  const key = token(division, "division");
  const number = count(position, "seat number", 1, 128);
  const { seat, evidence, source } = locate(release, key, number);
  const items = parseManifest(await readJSON(manifestPath, 128 * 1024));
  const material = items.find(row => row.name === source.name);
  if (!material) {
    throw new Error("manifest is missing the cited original");
  }
  const bytes = await verifyEvidenceRange(join(dirname(manifestPath), material.path), source, evidence);
  const record = verifyRecord(bytes, evidence, seat.id!, key);
  const proofs = await verifySeatProofs(release, manifestPath, seat.entry);
  return {
    id: seat.id!,
    division: key,
    source,
    evidence,
    record,
    proofs,
  };
}
