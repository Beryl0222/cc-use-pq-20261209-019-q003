import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { count, label, lane, MAX_MINUTE, permitted, shape, token, type Lane } from "../field/rules.js";
import { frame, RecordReader, type RecordEvent, type Span } from "./netstring.js";

export interface Evidence extends Span {
  name: string;
}

interface EntryFields {
  id: string;
  division: string;
  at: number;
  version: number;
  evidence: Evidence;
}

export type Command = EntryFields & (
  { action: "enter"; name: string; lane: Lane; rank: number; citation: string | null }
  | { action: "withdraw" }
);

export interface Header {
  event: string;
  issuer: string;
  edition: string;
}

export type ProofKind = "qualification" | "ranking";

export interface Proof {
  kind: ProofKind;
  /** Protection credential number, joining the entry citation. */
  citation: string;
  /** Player (entrant id) named by the proof. */
  id: string;
  /** Valid minute window, inclusive start and exclusive end. */
  validFrom: number;
  validTo: number;
  /** Minute the material was received by the workbench. */
  received: number;
  /** Certificate version within the issuing organization. */
  version: number;
  /** Organization that issued the certificate. */
  issuer: string;
  /** Protection rank carried by a ranking proof. */
  rank: number | null;
  evidence: Evidence;
}

export interface InputFile {
  name: string;
  header: Header | null;
  commands: Command[];
  proofs: Proof[];
  faults: { code: string; message?: string; evidence?: Evidence }[];
  size: number;
  hash: string;
  complete: boolean;
}

const MAX_COMMANDS = 50_000;

function header(value: Record<string, unknown>): Header {
  permitted(value, ["kind","schema","event","issuer","edition"], "header");
  if (value.kind !== "open" || value.schema !== 1) {
    throw new Error("missing schema 1 opening");
  }
  return { event: token(value.event, "event"), issuer: token(value.issuer, "issuer"),
    edition: token(value.edition, "edition") };
}

function action(value: Record<string, unknown>, evidence: Evidence): Command {
  const fields = ["kind", "id", "division", "at", "version"];
  const id = token(value.id, "entrant");
  const division = token(value.division, "division");
  const at = count(value.at, "action time", 0, MAX_MINUTE);
  const version = count(value.version, "entry version", 1, 10000);
  const common = { id, division, at, version, evidence };
  if (value.kind === "withdraw") {
    permitted(value, fields, "withdrawal");
    return { action: "withdraw", ...common };
  }
  if (value.kind !== "enter") {
    throw new Error("unknown entry command");
  }
  permitted(value, [...fields,"name","lane","rank","citation"], "entry");
  const track = lane(value.lane);
  const citation = value.citation === null ? null : token(value.citation, "citation");
  if ((track === "direct") !== (citation === null)) {
    throw new Error("only non-direct entries require a citation");
  }
  return { action: "enter", name: label(value.name, "entrant name"), lane: track,
    rank: count(value.rank, "rank", 1, 100_000), citation, ...common };
}

const MAX_PROOF_MINUTE = 100_000;

const PROOF_KIND_ALIASES: Record<string, ProofKind> = {
  qualification: "qualification",
  qualify: "qualification",
  qualifier: "qualification",
  qualifiers: "qualification",
  eligibility: "qualification",
  certificate: "qualification",
  qualificationproof: "qualification",
  ranking: "ranking",
  rank: "ranking",
  ranks: "ranking",
  rankingproof: "ranking",
  protectionrank: "ranking",
};

const PROOF_KEYS = [
  "kind", "citation", "credential", "credentialId", "credentialNumber", "credentialCode",
  "proof", "proofNumber", "proofId", "code",
  "id", "player", "playerId", "entrant", "entrantId", "athlete", "competitor",
  "validFrom", "validTo", "validStart", "validEnd", "valid_from", "valid_to",
  "windowStart", "windowEnd", "start", "end", "from", "to", "begin", "finish",
  "range", "window", "validity", "valid", "period", "interval",
  "received", "receivedAt", "receivedMinute", "received_at", "arrivedAt", "arrivalMinute",
  "arrived", "deliveredAt",
  "version", "revision",
  "issuer", "issuerName", "organization", "org", "authority", "issuedBy", "issuingOrg",
  "rank", "rankValue", "place", "position", "rankingRank", "protectionRank",
];

export function proofKindOf(value: unknown): ProofKind | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const kind = (value as Record<string, unknown>).kind;
  if (typeof kind !== "string") {
    return null;
  }
  const compact = kind.toLowerCase().replace(/[\s_-]+/g, "");
  return PROOF_KIND_ALIASES[compact] ?? PROOF_KIND_ALIASES[kind.toLowerCase()] ?? null;
}

function pickField(row: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function credentialCode(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 96 || /\p{Cc}/u.test(value)) {
    throw new Error("credential must be a short code");
  }
  return value.normalize("NFC");
}

function validWindow(row: Record<string, unknown>): [number, number] {
  const nested = pickField(row, ["range", "window", "validity", "valid", "period", "interval"]);
  let from: unknown;
  let to: unknown;
  if (Array.isArray(nested) && nested.length === 2) {
    [from, to] = nested;
  } else if (nested && typeof nested === "object") {
    const block = nested as Record<string, unknown>;
    from = pickField(block, ["from", "start", "validFrom", "begin"]);
    to = pickField(block, ["to", "end", "validTo", "finish"]);
  } else {
    from = pickField(row, ["validFrom", "validStart", "valid_from", "windowStart", "start", "from", "begin"]);
    to = pickField(row, ["validTo", "validEnd", "valid_to", "windowEnd", "end", "to", "finish"]);
  }
  const validFrom = count(from, "valid minute from", 0, MAX_PROOF_MINUTE);
  const validTo = count(to, "valid minute to", 0, MAX_PROOF_MINUTE);
  if (validFrom >= validTo) {
    throw new Error("valid minute range must be ordered");
  }
  return [validFrom, validTo];
}

export function parseProof(value: Record<string, unknown>, evidence: Evidence, header: Header | null): Proof {
  const kind = proofKindOf(value);
  if (!kind) {
    throw new Error("unknown proof kind");
  }
  permitted(value, PROOF_KEYS, "proof");
  const citation = credentialCode(pickField(value, [
    "citation", "credential", "credentialId", "credentialNumber", "credentialCode",
    "proof", "proofNumber", "proofId", "code",
  ]));
  const id = token(pickField(value, ["id", "player", "playerId", "entrant", "entrantId", "athlete", "competitor"]), "proof player");
  const [validFrom, validTo] = validWindow(value);
  const received = count(pickField(value, [
    "received", "receivedAt", "receivedMinute", "received_at", "arrivedAt",
    "arrivalMinute", "arrived", "deliveredAt",
  ]), "proof received minute", 0, MAX_PROOF_MINUTE);
  const version = count(pickField(value, ["version", "revision"]), "proof version", 1, 10000);
  const issuerRaw = pickField(value, ["issuer", "issuerName", "organization", "org", "authority", "issuedBy", "issuingOrg"]);
  const issuer = issuerRaw === undefined || issuerRaw === null
    ? (header?.issuer ?? (() => { throw new Error("proof issuer is missing"); })())
    : token(typeof issuerRaw === "string" ? issuerRaw.normalize("NFC") : issuerRaw, "proof issuer");
  const rank = kind === "ranking"
    ? count(pickField(value, ["rank", "rankValue", "place", "position", "rankingRank", "protectionRank"]), "protection rank", 1, 100_000)
    : null;
  return { kind, citation, id, validFrom, validTo, received, version, issuer, rank, evidence };
}

export class FileAdmission {
  private readonly reader: RecordReader;
  private readonly body = createHash("sha256");
  private readonly source = createHash("sha256");
  private readonly commands: Command[] = [];
  private readonly proofs: Proof[] = [];
  private readonly faults: InputFile["faults"] = [];
  private first = true;
  private head: Header | null = null;
  private closed = false;
  private size = 0;
  private records = 0;
  private final: InputFile | undefined;

  constructor(private readonly fileName: string) {
    this.reader = new RecordReader(event => this.accept(event));
  }

  private fault(code: string, evidence?: Evidence, error?: unknown): void {
    if (this.faults.length === 4096) throw new Error("too many errors in source");
    this.faults.push(error instanceof Error ? { code, evidence, message: error.message } : { code, evidence });
  }

  private accept(event: RecordEvent): void {
    const first = this.first;
    this.first = false;
    const proof = { name: this.fileName, ...event.span };
    if (event.kind === "invalid") {
      this.fault(event.code, proof);
      return;
    }
    if (this.closed) {
      this.fault("after_end", proof);
      return;
    }
    try {
      const value = shape(event.json, "record");
      if (first) {
        this.head = header(value);
      } else if (value.kind === "close") {
        this.finishBody(value, proof);
      } else {
        this.records++;
        if (this.records > MAX_COMMANDS) {
          throw new Error("too many commands");
        }
        this.body.update(event.payload);
        if (proofKindOf(value)) {
          this.proofs.push(parseProof(value, proof, this.head));
        } else {
          this.commands.push(action(value, proof));
        }
      }
    } catch (error) {
      this.fault("schema", proof, error);
    }
  }

  private finishBody(value: Record<string, unknown>, proof: Evidence): void {
    this.closed = true;
    permitted(value, ["kind","count","body"], "close");
    if (value.count !== this.records) {
      this.fault("count", proof);
    }
    if (value.body !== this.body.digest("hex")) {
      this.fault("body", proof);
    }
  }

  push(bytes: Buffer): void {
    if (this.final) throw new Error("input file closed");
    this.reader.push(bytes);
    this.source.update(bytes);
    this.size += bytes.length;
  }

  finish(): InputFile {
    if (this.final) return this.final;
    this.reader.finish();
    if (!this.closed) this.fault("missing_close");
    if (!this.head) this.fault("missing_header");
    return this.final = {
      name: this.fileName, header: this.head, commands: this.commands, proofs: this.proofs,
      faults: this.faults,
      size: this.size, hash: this.source.digest("hex"), complete: this.faults.length === 0,
    };
  }
}

export function makeFile(id: Header, lines: unknown[]): Buffer {
  if (lines.length > MAX_COMMANDS) throw new Error("too many commands");
  const head = frame({ kind: "open", schema: 1, ...id });
  const body = createHash("sha256");
  let size = head.length;
  const entries = lines.map(line => {
    const wrapped = frame(line);
    size += wrapped.length;
    if (size > 47 * 1024 * 1024) throw new Error("file is too large");
    body.update(wrapped.subarray(wrapped.indexOf(58) + 1, -1));
    return wrapped;
  });
  const tail = frame({ kind: "close", count: entries.length, body: body.digest("hex") });
  const bytes = Buffer.concat([head, ...entries, tail]);
  const admissions = new FileAdmission("new");
  admissions.push(bytes);
  const result = admissions.finish();
  if (!result.complete) {
    throw new Error("fixture is invalid: " + result.faults.map(f => f.message ?? f.code).join("; "));
  }
  return bytes;
}

export async function readFileAtWidth(name: string, path: string, width: number): Promise<InputFile> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(48 * 1024 * 1024)) {
      throw new Error("expected a regular file within the input limit");
    }
    const admission = new FileAdmission(name);
    for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: width })) {
      admission.push(bytes as Buffer);
    }
    const report = admission.finish();
    const after = await handle.stat({ bigint: true });
    if (BigInt(report.size) !== before.size || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("source changed while reading: " + name);
    }
    return report;
  } finally {
    await handle.close();
  }
}
