import { dirname, join } from "node:path";
import {
  protectionOf,
  type AdoptedProof,
  type ProofSource,
} from "../field/protections.js";
import type { Entry } from "../field/register.js";
import type { Evidence, ProofKind } from "../wire/edition-file.js";
import { parseManifest, readJSON } from "./files.js";
import { readSingleRecord, verifyEvidenceRange } from "./evidence-range.js";
import type { Release } from "./snapshot.js";

export interface ProofOriginal {
  kind: ProofKind;
  citation: string;
  source: ProofSource;
  evidence: Evidence;
  record: unknown;
}

export function parseProofKind(value: unknown): ProofKind {
  if (value === "qualification" || value === "ranking") {
    return value;
  }
  throw new Error("proof kind must be qualification or ranking");
}

async function manifestMaterial(manifestPath: string, name: string) {
  const items = parseManifest(await readJSON(manifestPath, 128 * 1024));
  const material = items.find(row => row.name === name);
  if (!material) {
    throw new Error("manifest is missing the cited original: " + name);
  }
  return material;
}

/** Verify one adopted proof's exact byte range against the preserved original. */
export async function verifyAdoptedProof(
  release: Release,
  manifestPath: string,
  adopted: AdoptedProof,
): Promise<ProofOriginal> {
  const source = release.sheet.proofSources.find(row => row.name === adopted.sourceName)
    ?? release.sheet.proofSources.find(row => row.name === adopted.evidence.name);
  if (!source) {
    throw new Error("issued proof refers to an absent proof source");
  }
  const material = await manifestMaterial(manifestPath, source.name);
  const bytes = await verifyEvidenceRange(join(dirname(manifestPath), material.path), source, adopted.evidence);
  const record = readSingleRecord(bytes, adopted.evidence) as Partial<{
    kind: string; citation: string; id: string; version: number;
  }>;
  if (record.kind !== adopted.kind || record.citation !== adopted.citation ||
      record.id !== adopted.id || record.version !== adopted.version) {
    throw new Error("proof range belongs to another certificate");
  }
  return {
    kind: adopted.kind,
    citation: adopted.citation,
    source,
    evidence: adopted.evidence,
    record,
  };
}

/** Verify every proof actually adopted for a seated/reserved entry. */
export async function verifySeatProofs(
  release: Release,
  manifestPath: string,
  entry: Entry | null,
): Promise<ProofOriginal[]> {
  const decision = protectionOf(entry);
  if (!decision) {
    return [];
  }
  const adopted = Object.values(decision.adopted).filter((row): row is AdoptedProof => !!row);
  const result: ProofOriginal[] = [];
  for (const proof of adopted) {
    result.push(await verifyAdoptedProof(release, manifestPath, proof));
  }
  return result;
}

export interface ProofReplay {
  citation: string;
  asOf: number;
  configured: boolean;
  status: { qualification: string; ranking: string };
  reasons: string[];
  proofs: ProofOriginal[];
}

/** Trace a credential number's adopted proofs and verify their original ranges. */
export async function proofOriginal(
  release: Release,
  manifestPath: string,
  citation: string,
  kindFilter?: string,
): Promise<ProofReplay> {
  if (!citation || !citation.trim() || citation.length > 96) {
    throw new Error("citation must be a short credential code");
  }
  const credential = release.sheet.protections.credentials.find(row => row.citation === citation);
  if (!credential) {
    throw new Error("no protection credential recorded: " + citation);
  }
  const kinds: ProofKind[] = kindFilter ? [parseProofKind(kindFilter)] : ["qualification", "ranking"];
  const proofs: ProofOriginal[] = [];
  for (const kind of kinds) {
    const report = credential[kind];
    if (report.adopted) {
      proofs.push(await verifyAdoptedProof(release, manifestPath, report.adopted));
    }
  }
  const decision = release.sheet.protections.decisions.find(row => row.citation === citation) ?? null;
  return {
    citation,
    asOf: release.sheet.protections.asOf,
    configured: release.sheet.protections.configured,
    status: {
      qualification: credential.qualification.status,
      ranking: credential.ranking.status,
    },
    reasons: decision?.reasons ?? credential.reasons,
    proofs,
  };
}
