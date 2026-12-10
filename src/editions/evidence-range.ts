import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Evidence } from "../wire/edition-file.js";
import { MAX_BODY, RecordReader, type RecordEvent } from "../wire/netstring.js";

/** Read the exact framed record byte range from an original file and confirm
 *  the whole-file checksum and the record span digest. */
export async function verifyEvidenceRange(
  path: string,
  original: { size: number; sha256: string },
  evidence: Evidence,
): Promise<Buffer> {
  const length = evidence.to - evidence.from;
  if (!Number.isSafeInteger(evidence.from) || !Number.isSafeInteger(evidence.to) ||
      evidence.from < 0 || length < 1 || length > MAX_BODY + 8 || evidence.to > original.size) {
    throw new Error("issued evidence range is invalid");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(original.size) || original.size > 48 * 1024 * 1024) {
      throw new Error("original length differs from the issued sheet");
    }
    const bytes = Buffer.alloc(length);
    let rangeWritten = 0;
    let position = 0;
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      const start = Math.max(evidence.from, position);
      const end = Math.min(evidence.to, position + chunk.length);
      if (start < end) {
        chunk.copy(bytes, start - evidence.from, start - position, end - position);
        rangeWritten += end - start;
      }
      position += chunk.length;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(position) !== before.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
      throw new Error("original changed during evidence verification");
    }
    if (rangeWritten !== bytes.length || hash.digest("hex") !== original.sha256) {
      throw new Error("original checksum differs from the issued sheet");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

/** Decode one framed record from its exact bytes and confirm the span hash. */
export function readSingleRecord(bytes: Buffer, evidence: Evidence): unknown {
  const events: RecordEvent[] = [];
  const reader = new RecordReader(event => events.push(event));
  reader.push(bytes);
  reader.finish();
  const row = events[0];
  if (events.length !== 1 || !row || row.kind !== "value" || row.span.sha256 !== evidence.sha256) {
    throw new Error("original does not confirm the cited record");
  }
  return row.json;
}
