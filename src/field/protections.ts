import { replay, type Entry } from "./register.js";
import { order, type Lane, type Rules } from "./rules.js";
import type { Evidence, InputFile, Proof, ProofKind } from "../wire/edition-file.js";

/** Default as-of point for a preview without an explicit issue minute: every
 *  record accepted by the supported minute horizon has already arrived. */
export const PREVIEW_AS_OF = 100_000;

export const PROOF_KINDS: readonly ProofKind[] = ["qualification", "ranking"];

export type ProofSourceState = "accepted" | "duplicate" | "competing" | "unclosed";

export interface ProofSource {
  name: string;
  headerIssuer: string | null;
  edition: string | null;
  state: ProofSourceState;
  sha256: string;
  size: number;
  proofs: number;
  faults: number;
}

export interface AdoptedProof {
  kind: ProofKind;
  citation: string;
  id: string;
  version: number;
  issuer: string;
  validFrom: number;
  validTo: number;
  received: number;
  rank: number | null;
  evidence: Evidence;
  sourceName: string;
  sourceSha256: string;
}

export type CandidateState =
  | "adopted"
  | "alternative"
  | "superseded"
  | "pending"
  | "unauthorized"
  | "conflicting";

export interface ProofCandidate {
  kind: ProofKind;
  citation: string;
  issuer: string;
  version: number;
  id: string;
  validFrom: number;
  validTo: number;
  received: number;
  rank: number | null;
  state: CandidateState;
  /** Representative record span (the deterministic primary copy). */
  evidence: Evidence;
  sourceName: string;
  sourceState: ProofSourceState;
  /** Every byte-identical-content copy found in re-sent materials. */
  copies: Evidence[];
  /** Substantive fields that disagree inside one org/version group. */
  conflictFields: string[];
}

export type KindStatus = "adopted" | "absent" | "unauthorized" | "pending" | "conflict";

export interface KindReport {
  kind: ProofKind;
  status: KindStatus;
  reasons: string[];
  adopted: AdoptedProof | null;
  candidates: ProofCandidate[];
}

export interface CredentialReport {
  citation: string;
  players: string[];
  playerConflict: boolean;
  qualification: KindReport;
  ranking: KindReport;
  reasons: string[];
}

export interface ProtectionKindOutcome {
  kind: ProofKind;
  status: KindStatus;
  reasons: string[];
  issuer: string | null;
  version: number | null;
  window: [number, number] | null;
  windowCoversAt: boolean | null;
  rank: number | null;
  adopted: AdoptedProof | null;
}

export interface ProtectionDecision {
  citation: string;
  division: string;
  id: string;
  at: number;
  configured: boolean;
  /** Whether both proofs are simultaneously valid for this registration. */
  valid: boolean;
  /** Channel the entry actually joins. */
  channel: Lane;
  /** Rank used for ordering: the ranking proof rank when valid, else the
   *  registration original rank. */
  rank: number;
  reasons: string[];
  windowFailures: ProofKind[];
  qualification: ProtectionKindOutcome;
  ranking: ProtectionKindOutcome;
  adopted: {
    qualification?: AdoptedProof;
    ranking?: AdoptedProof;
  };
}

export interface ProtectionIssue {
  reason: string;
  count: number;
}

export interface ProtectionReport {
  asOf: number;
  configured: boolean;
  qualificationIssuers: string[];
  rankingIssuers: string[];
  sources: ProofSource[];
  credentials: CredentialReport[];
  decisions: ProtectionDecision[];
  issues: ProtectionIssue[];
}

export interface EffectiveEntry extends Entry {
  declaredLane: Lane;
  protection: ProtectionDecision;
}

interface Fact {
  proof: Proof;
  source: ProofSource;
}

function sourceStateOf(files: InputFile[]): Map<string, ProofSource> {
  const list = files.filter(file => file.proofs.length > 0)
    .slice()
    .sort((a, b) => order(a.name, b.name));
  const rows = new Map<string, ProofSource>();
  const groups = new Map<string, InputFile[]>();
  for (const file of list) {
    const row: ProofSource = {
      name: file.name,
      headerIssuer: file.header?.issuer ?? null,
      edition: file.header?.edition ?? null,
      state: file.complete && file.header ? "accepted" : "unclosed",
      sha256: file.hash,
      size: file.size,
      proofs: file.proofs.length,
      faults: file.faults.length,
    };
    rows.set(file.name, row);
    if (file.complete && file.header) {
      const key = file.header.issuer + "/" + file.header.edition;
      const group = groups.get(key) ?? [];
      group.push(file);
      groups.set(key, group);
    }
  }
  for (const group of groups.values()) {
    const first = group[0]!;
    if (group.some(file => file.hash !== first.hash)) {
      for (const file of group) {
        rows.get(file.name)!.state = "competing";
      }
    } else {
      rows.get(first.name)!.state = "accepted";
      for (const file of group.slice(1)) {
        rows.get(file.name)!.state = "duplicate";
      }
    }
  }
  return rows;
}

function substanceKey(proof: Proof): string {
  return JSON.stringify([proof.id, proof.validFrom, proof.validTo, proof.rank]);
}

function conflictFields(variants: Proof[]): string[] {
  const fields: (keyof Proof)[] = ["id", "validFrom", "validTo", "rank"];
  return fields.filter(field => new Set(variants.map(proof => JSON.stringify(proof[field]))).size > 1)
    .map(field => field === "validFrom" || field === "validTo" ? "window" : field);
}

function primaryFact(facts: Fact[]): Fact {
  return facts.slice().sort((a, b) =>
    ((a.source.state === "accepted" ? 0 : 1) - (b.source.state === "accepted" ? 0 : 1)) ||
    order(a.source.name, b.source.name) ||
    a.proof.evidence.from - b.proof.evidence.from ||
    order(a.proof.evidence.sha256, b.proof.evidence.sha256))[0]!;
}

function toAdopted(fact: Fact): AdoptedProof {
  const { proof, source } = fact;
  return {
    kind: proof.kind,
    citation: proof.citation,
    id: proof.id,
    version: proof.version,
    issuer: proof.issuer,
    validFrom: proof.validFrom,
    validTo: proof.validTo,
    received: proof.received,
    rank: proof.rank,
    evidence: proof.evidence,
    sourceName: source.name,
    sourceSha256: source.sha256,
  };
}

/** Adjudicate every record of one proof kind for one credential number. */
function adjudicateKind(
  kind: ProofKind,
  citation: string,
  facts: Fact[],
  authorizedIssuers: readonly string[],
  asOf: number,
): KindReport {
  const own = facts.filter(fact => fact.proof.kind === kind && fact.proof.citation === citation);
  if (own.length === 0) {
    return { kind, status: "absent", reasons: ["missing_" + kind], adopted: null, candidates: [] };
  }

  // Group collapsed substance variants by (issuer, version).
  const versionGroups = new Map<string, Map<string, Fact[]>>();
  for (const fact of own) {
    const versionKey = fact.proof.issuer + "\u0000" + fact.proof.version;
    const variants = versionGroups.get(versionKey) ?? new Map<string, Fact[]>();
    const substance = substanceKey(fact.proof);
    const bucket = variants.get(substance) ?? [];
    bucket.push(fact);
    variants.set(substance, bucket);
    versionGroups.set(versionKey, variants);
  }

  interface Winning {
    issuer: string;
    version: number;
    facts: Fact[];
    conflict: string[];
  }
  const winners: Winning[] = [];
  const candidates: ProofCandidate[] = [];

  // Latest received version per issuing organization.
  const latestByIssuer = new Map<string, { version: number; key: string }>();
  for (const [versionKey, variants] of versionGroups) {
    const [issuer, versionText] = versionKey.split("\u0000");
    const version = Number(versionText);
    const issuerAuthorized = authorizedIssuers.includes(issuer);
    const receivedFacts = [...variants.values()].flat()
      .filter(fact => fact.proof.received <= asOf);
    const hasReceived = receivedFacts.length > 0;
    const current = latestByIssuer.get(issuer);
    if (issuerAuthorized && hasReceived && (!current || version > current.version)) {
      latestByIssuer.set(issuer, { version, key: versionKey });
    }
  }

  for (const [versionKey, variants] of versionGroups) {
    const [issuer, versionText] = versionKey.split("\u0000");
    const version = Number(versionText);
    const authorized = authorizedIssuers.includes(issuer);
    const variantList = [...variants.values()];
    const allFacts = variantList.flat();
    const proofs = variantList.map(bucket => bucket[0]!.proof);
    const conflicts = variantList.length > 1 ? conflictFields(proofs) : [];
    const latest = latestByIssuer.get(issuer);
    const isLatestReceived = authorized && allFacts.some(fact => fact.proof.received <= asOf) &&
      latest?.key === versionKey;

    for (const bucket of variantList) {
      const representative = primaryFact(bucket);
      const proof = representative.proof;
      const copies = bucket.map(fact => fact.proof.evidence)
        .sort((a, b) => order(a.name, b.name) || a.from - b.from);
      let state: CandidateState;
      if (!authorized) {
        state = "unauthorized";
      } else if (bucket.every(fact => fact.proof.received > asOf)) {
        state = "pending";
      } else if (conflicts.length > 0 && isLatestReceived) {
        state = "conflicting";
      } else if (isLatestReceived && conflicts.length === 0) {
        state = "adopted";
      } else if (authorized && allFacts.some(fact => fact.proof.received <= asOf) &&
                 latest && version < latest.version) {
        state = "superseded";
      } else {
        state = "alternative";
      }
      candidates.push({
        kind, citation, issuer, version,
        id: proof.id, validFrom: proof.validFrom, validTo: proof.validTo,
        received: proof.received, rank: proof.rank, state,
        evidence: proof.evidence, sourceName: representative.source.name,
        sourceState: representative.source.state, copies,
        conflictFields: state === "conflicting" ? conflicts : [],
      });
    }

    if (isLatestReceived && conflicts.length > 0) {
      winners.push({ issuer, version, facts: allFacts, conflict: conflicts });
    } else if (isLatestReceived && conflicts.length === 0) {
      winners.push({ issuer, version, facts: variantList[0]!, conflict: [] });
    }
  }

  candidates.sort((a, b) =>
    order(a.issuer, b.issuer) || b.version - a.version ||
    a.received - b.received || order(a.evidence.name, b.evidence.name) || a.evidence.from - b.evidence.from);

  const cleanWinners = winners.filter(winner => winner.conflict.length === 0);
  const conflictWinners = winners.filter(winner => winner.conflict.length > 0);
  if (cleanWinners.length > 0) {
    // Deterministic choice when several authorized orgs each hold a current
    // version: newest version wins, then earliest receipt, then org label.
    const chosen = cleanWinners.slice().sort((a, b) =>
      b.version - a.version ||
      Math.min(...a.facts.map(f => f.proof.received)) - Math.min(...b.facts.map(f => f.proof.received)) ||
      order(a.issuer, b.issuer))[0]!;
    const chosenFact = primaryFact(chosen.facts);
    const chosenEvidence = chosenFact.proof.evidence;
    // Only the globally selected proof keeps the "adopted" candidate label;
    // other authorized current versions remain visible as alternatives.
    for (const candidate of candidates) {
      if (candidate.state !== "adopted") {
        continue;
      }
      const isChosen = candidate.issuer === chosen.issuer && candidate.version === chosen.version &&
        candidate.evidence.name === chosenEvidence.name && candidate.evidence.from === chosenEvidence.from &&
        candidate.evidence.sha256 === chosenEvidence.sha256;
      if (!isChosen) {
        candidate.state = "alternative";
      }
    }
    return {
      kind, status: "adopted", reasons: [], adopted: toAdopted(chosenFact), candidates,
    };
  }
  if (conflictWinners.length > 0) {
    return { kind, status: "conflict", reasons: ["version_conflict"], adopted: null, candidates };
  }
  const authorizedFacts = own.filter(fact => authorizedIssuers.includes(fact.proof.issuer));
  if (authorizedFacts.length === 0) {
    return { kind, status: "unauthorized", reasons: ["issuer_unauthorized"], adopted: null, candidates };
  }
  if (authorizedFacts.every(fact => fact.proof.received > asOf)) {
    return { kind, status: "pending", reasons: ["not_received"], adopted: null, candidates };
  }
  return { kind, status: "absent", reasons: ["missing_" + kind], adopted: null, candidates };
}

export interface ProofLedger {
  sources: ProofSource[];
  credentials: CredentialReport[];
}

/** Parse and adjudicate every proof material independent of delivery order. */
export function adjudicateProofs(rules: Rules, files: readonly InputFile[], asOf: number): ProofLedger {
  const sourceRows = sourceStateOf([...files]);
  const sources = [...sourceRows.values()].sort((a, b) => order(a.name, b.name));
  const facts: Fact[] = [];
  for (const file of files) {
    if (!file.complete) {
      continue;
    }
    const source = sourceRows.get(file.name);
    if (!source) {
      continue;
    }
    for (const proof of file.proofs) {
      facts.push({ proof, source });
    }
  }

  const citations = [...new Set(facts.map(fact => fact.proof.citation))].sort(order);
  const credentials: CredentialReport[] = citations.map(citation => {
    const citationFacts = facts.filter(fact => fact.proof.citation === citation);
    const players = [...new Set(citationFacts.map(fact => fact.proof.id))].sort(order);
    const qualification = adjudicateKind("qualification", citation, citationFacts,
      rules.qualificationIssuers, asOf);
    const ranking = adjudicateKind("ranking", citation, citationFacts,
      rules.rankingIssuers, asOf);
    const reasons: string[] = [];
    if (players.length > 1) {
      reasons.push("player_conflict");
    }
    for (const kindReport of [qualification, ranking]) {
      if (kindReport.status !== "adopted") {
        reasons.push(...kindReport.reasons);
      }
    }
    return {
      citation, players, playerConflict: players.length > 1,
      qualification, ranking, reasons: [...new Set(reasons)],
    };
  });
  return { sources, credentials };
}

function kindOutcome(entryAt: number, report: KindReport): ProtectionKindOutcome {
  const adopted = report.adopted;
  return {
    kind: report.kind,
    status: report.status,
    reasons: report.reasons,
    issuer: adopted?.issuer ?? null,
    version: adopted?.version ?? null,
    window: adopted ? [adopted.validFrom, adopted.validTo] : null,
    windowCoversAt: adopted ? adopted.validFrom <= entryAt && entryAt < adopted.validTo : null,
    rank: adopted?.rank ?? null,
    adopted,
  };
}

/** Decision for one active protected registration at the issuance as-of minute. */
export function decideProtection(
  entry: Entry,
  ledger: ProofLedger,
  asOf: number,
  configured: boolean,
): ProtectionDecision {
  const citation = entry.citation ?? "";
  const credential = ledger.credentials.find(row => row.citation === citation) ?? null;
  const reasons: string[] = [];
  const windowFailures: ProofKind[] = [];
  const adopted: ProtectionDecision["adopted"] = {};

  const qualification = credential
    ? kindOutcome(entry.at, credential.qualification)
    : {
        kind: "qualification" as ProofKind, status: "absent" as KindStatus,
        reasons: ["missing_qualification"], issuer: null, version: null,
        window: null, windowCoversAt: null, rank: null, adopted: null,
      };
  const ranking = credential
    ? kindOutcome(entry.at, credential.ranking)
    : {
        kind: "ranking" as ProofKind, status: "absent" as KindStatus,
        reasons: ["missing_ranking"], issuer: null, version: null,
        window: null, windowCoversAt: null, rank: null, adopted: null,
      };

  if (!entry.citation) {
    reasons.push("missing_citation");
  }
  if (credential) {
    if (credential.playerConflict) {
      reasons.push("player_conflict");
    } else if (credential.players.length > 0 && !credential.players.includes(entry.id)) {
      reasons.push("player_mismatch");
    }
  } else if (entry.citation) {
    reasons.push("missing_qualification", "missing_ranking");
  }
  for (const outcome of [qualification, ranking]) {
    if (outcome.status !== "adopted") {
      for (const reason of outcome.reasons) {
        if (!reasons.includes(reason)) {
          reasons.push(reason);
        }
      }
    } else if (outcome.windowCoversAt === false) {
      reasons.push("window_out_of_range");
      windowFailures.push(outcome.kind);
    } else {
      adopted[outcome.kind] = outcome.adopted!;
    }
  }

  const valid = configured && reasons.length === 0 &&
    !!adopted.qualification && !!adopted.ranking;
  const channel: Lane = valid ? "protected" : "direct";
  const rank = valid && adopted.ranking?.rank !== null && adopted.ranking?.rank !== undefined
    ? adopted.ranking.rank
    : entry.rank;
  return {
    citation, division: entry.division, id: entry.id, at: entry.at, configured,
    valid, channel, rank, reasons: [...new Set(reasons)], windowFailures,
    qualification, ranking, adopted,
  };
}

export function protectionIssues(report: ProtectionReport): ProtectionIssue[] {
  return report.issues;
}

export function buildProtectionReport(
  rules: Rules,
  files: readonly InputFile[],
  asOf: number = PREVIEW_AS_OF,
  active: readonly Entry[] = [],
): ProtectionReport {
  const configured = rules.qualificationIssuers.length > 0 || rules.rankingIssuers.length > 0;
  const ledger = adjudicateProofs(rules, files, asOf);
  if (!configured) {
    // The rules do not maintain proof issuers: the workbench keeps the legacy
    // behaviour of honouring the lane declared on the registration original.
    return {
      asOf,
      configured: false,
      qualificationIssuers: [],
      rankingIssuers: [],
      sources: ledger.sources,
      credentials: [],
      decisions: [],
      issues: [],
    };
  }
  const decisions = active
    .filter(entry => entry.lane === "protected")
    .map(entry => decideProtection(entry, ledger, asOf, configured))
    .sort((a, b) => order(a.division, b.division) || order(a.id, b.id) || order(a.citation, b.citation));

  const counts = new Map<string, number>();
  const bump = (reason: string): void => {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  };
  for (const decision of decisions) {
    for (const reason of decision.reasons) {
      bump(reason);
    }
  }
  for (const source of ledger.sources) {
    if (source.state === "competing") {
      bump("proof_source_competing");
    } else if (source.state === "unclosed") {
      bump("proof_source_unclosed");
    }
  }
  const issues = [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => order(a.reason, b.reason));

  return {
    asOf, configured,
    qualificationIssuers: [...rules.qualificationIssuers],
    rankingIssuers: [...rules.rankingIssuers],
    sources: ledger.sources,
    credentials: ledger.credentials,
    decisions,
    issues,
  };
}

/** Convenience entry point that replays the registration originals first and
 *  then adjudicates every protected active entry at the as-of minute. */
export function evaluateProtections(
  rules: Rules,
  files: readonly InputFile[],
  asOf: number = PREVIEW_AS_OF,
): ProtectionReport {
  return buildProtectionReport(rules, files, asOf, replay(rules, [...files]).active);
}

/** Replace protected entries with the effective channel/rank after verification.
 *  When protection rules are not configured the declared lanes are untouched,
 *  preserving the original workbench behaviour. */
export function effectiveEntries(
  active: readonly Entry[],
  report: ProtectionReport,
): Entry[] {
  if (!report.configured) {
    return active.slice();
  }
  const byPosition = new Map(report.decisions.map(decision =>
    [decision.division + "/" + decision.id, decision]));
  return active.map(entry => {
    if (entry.lane !== "protected") {
      return entry;
    }
    const decision = byPosition.get(entry.division + "/" + entry.id);
    if (!decision) {
      return entry;
    }
    const effective: EffectiveEntry = {
      ...entry,
      lane: decision.channel,
      rank: decision.rank,
      declaredLane: "protected",
      protection: decision,
    };
    return effective;
  });
}

/** Find the protection decision attached to a seated/reserved entry. */
export function protectionOf(entry: Entry | null | undefined): ProtectionDecision | null {
  const candidate = entry as (Entry & { protection?: ProtectionDecision }) | null | undefined;
  return candidate?.protection ?? null;
}
