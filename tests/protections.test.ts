import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspect, issue, append } from "../src/editions/snapshot.js";
import { verify } from "../src/editions/audit.js";
import { credits, trace } from "../src/editions/evidence.js";
import { seatOriginal } from "../src/editions/original-span.js";
import { proofOriginal } from "../src/editions/proof-span.js";
import { buildProtectionReport } from "../src/field/protections.js";
import { readRules } from "../src/field/rules.js";
import { FileAdmission, makeFile, type InputFile } from "../src/wire/edition-file.js";

const EVENT = "SongbaiCup";

const rules = {
  event: EVENT,
  issuers: ["North"],
  qualificationIssuers: ["QualA", "QualB"],
  rankingIssuers: ["RankA"],
  divisions: [
    { id: "main", slots: 4, protectedSlots: 1, inviteSlots: 0, opens: 10, closes: 100 },
    { id: "west", slots: 2, protectedSlots: 0, inviteSlots: 0, opens: 10, closes: 80 },
  ],
};
const configured = readRules(rules);

function readBytes(name: string, bytes: Buffer, width = bytes.length): InputFile {
  const admission = new FileAdmission(name);
  for (let offset = 0; offset < bytes.length; offset += width) {
    admission.push(bytes.subarray(offset, offset + width));
  }
  return admission.finish();
}

function source(issuer: string, edition: string, rows: unknown[], label?: string, width?: number): InputFile {
  return readBytes(label ?? issuer + "/" + edition, makeFile({ event: EVENT, issuer, edition }, rows), width);
}

function enter(id: string, rank: number, extra: Record<string, unknown> = {}) {
  return {
    kind: "enter", id, division: "main", name: id + "（合成）",
    lane: "direct", rank, version: 1, at: 45, citation: null, ...extra,
  };
}

function protectedEntry(id: string, citation: string, regRank: number, at = 45) {
  return enter(id, regRank, { lane: "protected", citation, at });
}

function qual(citation: string, id: string, extra: Record<string, unknown> = {}) {
  return {
    kind: "qualification", citation, id,
    validFrom: 20, validTo: 120, received: 30, version: 1, issuer: "QualA", ...extra,
  };
}

function ranking(citation: string, id: string, rank: number, extra: Record<string, unknown> = {}) {
  return {
    kind: "ranking", citation, id, rank,
    validFrom: 20, validTo: 120, received: 32, version: 1, issuer: "RankA", ...extra,
  };
}

function registrationRows(): unknown[] {
  return [
    enter("Q1", 1, { at: 45 }),
    enter("Q2", 2, { at: 46 }),
    enter("Q3", 3, { at: 47 }),
    enter("Q4", 4, { at: 48 }),
    enter("Q5", 5, { at: 49 }),
    protectedEntry("P1", "C-P1", 99, 45),
    protectedEntry("P2", "C-P2", 100, 45),
  ];
}

function happyDocs(width?: number): InputFile[] {
  return [
    source("North", "Base", registrationRows(), "reg", width),
    source("StationQ", "Q1", [qual("C-P1", "P1"), qual("C-P2", "P2", { received: 31 })], "qual", width),
    source("StationR", "R1", [
      ranking("C-P1", "P1", 5),
      ranking("C-P2", "P2", 2, { received: 33 }),
    ], "rank", width),
  ];
}

test("both proofs valid at issue minute: protected seat uses the ranking proof rank", () => {
  const report = inspect(rules, happyDocs(1), 100);
  assert.equal(report.register.ready, true);
  assert.equal(report.protections.configured, true);
  const byId = new Map(report.protections.decisions.map(row => [row.id, row]));
  assert.deepEqual(byId.get("P1")?.reasons, []);
  assert.equal(byId.get("P1")?.valid, true);
  assert.equal(byId.get("P1")?.channel, "protected");
  assert.equal(byId.get("P1")?.rank, 5);
  assert.equal(byId.get("P2")?.rank, 2);
  assert.equal(byId.get("P2")?.adopted.ranking?.version, 1);
  assert.equal(byId.get("P1")?.adopted.qualification?.evidence.name, "qual");
  assert.equal(byId.get("P1")?.adopted.ranking?.evidence.name, "rank");

  const [main] = report.lists;
  assert.deepEqual(main.seats.map(row => [row.number, row.id, row.origin, row.entry?.lane, row.entry?.rank]), [
    [1, "Q1", "direct", "direct", 1],
    [2, "Q2", "direct", "direct", 2],
    [3, "Q3", "direct", "direct", 3],
    [4, "P2", "protected", "protected", 2],
  ]);
  assert.deepEqual(main.reserves.map(row => [row.entry.id, row.origin, row.position, row.entry.rank]), [
    ["Q4", "direct", 1, 4],
    ["Q5", "direct", 2, 5],
    ["P1", "protected", 3, 5],
  ]);
  // The draw pairs the fixed seed positions; the protected seat is seed slot 4.
  assert.deepEqual(report.draw.slice(0, 2).map(match => [match.homeEntrant, match.awayEntrant]), [
    ["Q1", "P2"],
    ["Q2", "Q3"],
  ]);
});

test("missing one proof sends the registration back to the ordinary direct ranking", () => {
  const docs = [
    source("North", "Base", registrationRows(), "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1"), qual("C-P2", "P2")], "qual"),
    // No ranking material is delivered at all.
  ];
  const report = inspect(rules, docs, 100);
  assert.equal(report.register.ready, true);
  const p1 = report.protections.decisions.find(row => row.id === "P1")!;
  const p2 = report.protections.decisions.find(row => row.id === "P2")!;
  assert.equal(p1.valid, false);
  assert.deepEqual(p1.reasons, ["missing_ranking"]);
  assert.equal(p1.channel, "direct");
  assert.equal(p1.rank, 99);
  assert.equal(p2.valid, false);
  assert.deepEqual(p2.reasons, ["missing_ranking"]);
  const [main] = report.lists;
  // Protected quota is unused (effective protected pool empty), so four direct
  // seats are filled by the ordinary registration ranks.
  assert.deepEqual(main.seats.map(row => [row.id, row.origin, row.entry?.lane]), [
    ["Q1", "direct", "direct"], ["Q2", "direct", "direct"],
    ["Q3", "direct", "direct"], ["Q4", "direct", "direct"],
  ]);
  assert.deepEqual(main.reserves.map(row => [row.entry.id, row.origin]), [
    ["Q5", "direct"], ["P1", "direct"], ["P2", "direct"],
  ]);
  const traced = trace(report, "P2", "main");
  assert.equal(traced.current?.placement, "reserve");
  assert.equal(traced.current?.number, 3);
  assert.equal(traced.protection?.channel, "direct");
  assert.deepEqual(traced.protection?.reasons, ["missing_ranking"]);
  assert.deepEqual(traced.proofMaterials.map(row => row.name), ["qual"]);
});

test("receipt cutoff uses the issuance minute and a future version cannot revoke early", () => {
  const docs = [
    source("North", "Base", [protectedEntry("P1", "C-P1", 99, 45)], "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1", { received: 30 })], "qual"),
    source("RankOrg", "R1", [ranking("C-P1", "P1", 5, { received: 32 })], "rank-old"),
    source("RankOrg", "R2", [ranking("C-P1", "P1", 1, { received: 150, version: 2 })], "rank-new"),
  ];
  const at100 = inspect(rules, docs, 100);
  const d100 = at100.protections.decisions[0]!;
  assert.equal(d100.valid, true);
  assert.equal(d100.rank, 5);
  assert.equal(d100.adopted.ranking?.version, 1);
  const rankCred100 = at100.protections.credentials[0]!.ranking;
  const v2At100 = rankCred100.candidates.find(candidate => candidate.version === 2)!;
  assert.equal(v2At100.state, "pending");
  const at200 = inspect(rules, docs.slice().reverse(), 200);
  const d200 = at200.protections.decisions[0]!;
  assert.equal(d200.valid, true);
  assert.equal(d200.rank, 1);
  assert.equal(d200.adopted.ranking?.version, 2);
  const rankCred200 = at200.protections.credentials[0]!.ranking;
  assert.equal(rankCred200.status, "adopted");
  const v1 = rankCred200.candidates.find(candidate => candidate.version === 1)!;
  assert.equal(v1.state, "superseded");
  // Delivery order must not change the verdict.
  assert.deepEqual(
    buildProtectionReport(configured, docs.slice().reverse(), 200, at200.register.active)
      .decisions.map(row => [row.id, row.rank, row.adopted.ranking?.version]),
    [["P1", 1, 2]],
  );
});

test("the valid minute range is checked at the registration minute, half-open", () => {
  const base = [
    source("North", "Base", [protectedEntry("P1", "C-P1", 99, 45)], "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1", { validFrom: 50, validTo: 120 })], "qual"),
    source("StationR", "R1", [ranking("C-P1", "P1", 5)], "rank"),
  ];
  const lateStart = inspect(rules, base, 100).protections.decisions[0]!;
  assert.equal(lateStart.valid, false);
  assert.deepEqual(lateStart.reasons, ["window_out_of_range"]);
  assert.deepEqual(lateStart.windowFailures, ["qualification"]);
  assert.equal(lateStart.channel, "direct");

  const boundary = [
    source("North", "Base", [protectedEntry("P1", "C-P1", 99, 45)], "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1", { validFrom: 0, validTo: 45 })], "qual"),
    source("StationR", "R1", [ranking("C-P1", "P1", 5)], "rank"),
  ];
  const excludedEnd = inspect(rules, boundary, 100).protections.decisions[0]!;
  assert.equal(excludedEnd.valid, false);
  assert.deepEqual(excludedEnd.windowFailures, ["qualification"]);

  const covering = [
    source("North", "Base", [protectedEntry("P1", "C-P1", 99, 45)], "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1", { validFrom: 45, validTo: 120 })], "qual"),
    source("StationR", "R1", [ranking("C-P1", "P1", 5, { validFrom: 45, validTo: 120 })], "rank"),
  ];
  assert.equal(inspect(rules, covering, 100).protections.decisions[0]?.valid, true);
});

test("same credential number bound to different players cannot be redeemed", () => {
  const docs = [
    source("North", "Base", [protectedEntry("P1", "C-X", 9)], "reg"),
    source("QualOrg", "Q1", [qual("C-X", "P1")], "qual-a"),
    source("QualOrg", "Q2", [qual("C-X", "P2", { version: 1 })], "qual-b"),
    source("RankOrg", "R1", [ranking("C-X", "P1", 3)], "rank"),
  ];
  const report = inspect(rules, docs, 100);
  const credential = report.protections.credentials.find(row => row.citation === "C-X")!;
  assert.equal(credential.playerConflict, true);
  assert.deepEqual(credential.players, ["P1", "P2"]);
  const decision = report.protections.decisions[0]!;
  assert.equal(decision.valid, false);
  assert.ok(decision.reasons.includes("player_conflict"));
  assert.equal(decision.channel, "direct");
  assert.ok(report.protections.issues.some(row => row.reason === "player_conflict" && row.count >= 1));
  const traced = trace(report, "P1", "main");
  assert.deepEqual(traced.protection?.reasons.includes("player_conflict"), true);
});

test("same issuer and version with conflicting content blocks the credential", () => {
  const docs = [
    source("North", "Base", [protectedEntry("P1", "C-Y", 9)], "reg"),
    source("QualOrg", "Q1", [qual("C-Y", "P1")], "qual"),
    source("RankStation1", "R1", [ranking("C-Y", "P1", 3)], "rank-one"),
    source("RankStation2", "R2", [ranking("C-Y", "P1", 7)], "rank-two"),
  ];
  const report = inspect(rules, docs, 100);
  const rank = report.protections.credentials[0]!.ranking;
  assert.equal(rank.status, "conflict");
  assert.deepEqual(rank.reasons, ["version_conflict"]);
  const conflicting = rank.candidates.filter(candidate => candidate.state === "conflicting");
  assert.equal(conflicting.length, 2);
  assert.ok(conflicting.every(candidate => candidate.conflictFields.includes("rank")));
  const decision = report.protections.decisions[0]!;
  assert.equal(decision.valid, false);
  assert.ok(decision.reasons.includes("version_conflict"));
  assert.equal(decision.adopted.ranking, undefined);

  // Same header issuer/edition but divergent bytes is the file-level competition
  // case; the record conflict is still attributable to the credential.
  const bytesA = makeFile({ event: EVENT, issuer: "RankOrg", edition: "Same" }, [ranking("C-Z", "P1", 3)]);
  const bytesB = makeFile({ event: EVENT, issuer: "RankOrg", edition: "Same" }, [ranking("C-Z", "P1", 8)]);
  const competing = [
    source("North", "Base", [protectedEntry("P1", "C-Z", 9)], "reg"),
    source("QualOrg", "Q1", [qual("C-Z", "P1")], "qual-z"),
    readBytes("rank-a", bytesA),
    readBytes("rank-b", bytesB),
  ];
  const report2 = inspect(rules, competing, 100);
  const sources = report2.protections.sources.find(row => row.name === "rank-a")!;
  assert.equal(sources.state, "competing");
  assert.equal(report2.protections.sources.find(row => row.name === "rank-b")!.state, "competing");
  const z = report2.protections.credentials.find(row => row.citation === "C-Z")!;
  assert.equal(z.ranking.status, "conflict");
  assert.equal(report2.protections.decisions[0]!.valid, false);
});

test("proofs from issuers outside the maintained lists are unauthorized", () => {
  const docs = [
    source("North", "Base", [protectedEntry("P1", "C-U", 9)], "reg"),
    source("QualOrg", "Q1", [qual("C-U", "P1", { issuer: "RogueQual" })], "qual"),
    source("RankOrg", "R1", [ranking("C-U", "P1", 2, { issuer: "RogueRank" })], "rank"),
  ];
  const report = inspect(rules, docs, 100);
  const credential = report.protections.credentials[0]!;
  assert.equal(credential.qualification.status, "unauthorized");
  assert.equal(credential.ranking.status, "unauthorized");
  assert.deepEqual(credential.qualification.reasons, ["issuer_unauthorized"]);
  const decision = report.protections.decisions[0]!;
  assert.equal(decision.valid, false);
  assert.ok(decision.reasons.includes("issuer_unauthorized"));
});

test("duplicate resends collapse to one adoption and chunked reads agree", () => {
  const bytes = makeFile({ event: EVENT, issuer: "StationR", edition: "R1" }, [ranking("C-P1", "P1", 5)]);
  const docs = [
    source("North", "Base", [protectedEntry("P1", "C-P1", 99, 45)], "reg", 1),
    source("StationQ", "Q1", [qual("C-P1", "P1")], "qual", 7),
    readBytes("rank-a", bytes, 3),
    readBytes("rank-b", bytes, 11),
  ];
  const report = inspect(rules, docs, 100);
  const rankSources = report.protections.sources.filter(row => row.name.startsWith("rank"));
  assert.deepEqual(rankSources.map(row => [row.name, row.state]), [
    ["rank-a", "accepted"], ["rank-b", "duplicate"],
  ]);
  const adopted = report.protections.decisions[0]!.adopted.ranking!;
  assert.equal(adopted.sourceName, "rank-a");
  const candidate = report.protections.credentials[0]!.ranking.candidates[0]!;
  assert.equal(candidate.copies.length, 2);
  assert.equal(report.protections.decisions[0]!.rank, 5);
  // Reversing every input file yields the same decision.
  const reversed = inspect(rules, docs.slice().reverse(), 100);
  assert.deepEqual(
    reversed.protections.decisions.map(d => [d.id, d.valid, d.channel, d.rank, d.adopted.ranking?.version]),
    [["P1", true, "protected", 5, 1]],
  );
});

test("issuance records adopted versions and ranges; verify replays at the same minute", () => {
  const report = inspect(rules, happyDocs(), 100);
  const release = issue(report, "Opening", 100);
  assert.equal(release.sheet.minute, 100);
  assert.equal(release.sheet.protections.asOf, 100);
  const adoptedRank = release.sheet.protections.decisions.find(d => d.id === "P2")!.adopted.ranking!;
  assert.equal(adoptedRank.version, 1);
  assert.match(adoptedRank.evidence.sha256, /^[a-f0-9]{64}$/);
  assert.ok(adoptedRank.evidence.to > adoptedRank.evidence.from);
  assert.equal(release.sheet.proofSources.length, 2);
  const chain = { releases: [release] };
  const result = verify(chain, happyDocs(13));
  assert.equal(result.verified, true);
  assert.deepEqual(result.checks.map(check => check.matches), [true]);
  // A version that has not arrived by the sealed minute does not change the
  // decision recomputed at that same minute.
  const expanded = happyDocs();
  expanded.push(source("RankOrg", "R2", [ranking("C-P2", "P2", 1, { received: 105, version: 2 })], "rank-v2"));
  const replayAt100 = inspect(rules, expanded, 100);
  const p2 = replayAt100.protections.decisions.find(row => row.id === "P2")!;
  assert.equal(p2.valid, true);
  assert.equal(p2.rank, 2);
  assert.equal(p2.adopted.ranking?.version, 1);
  assert.equal(
    replayAt100.protections.credentials.find(row => row.citation === "C-P2")!.ranking
      .candidates.find(candidate => candidate.version === 2)?.state,
    "pending",
  );
});

test("credits and original expose proof ranges that match the preserved bytes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "protection-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regBytes = makeFile({ event: EVENT, issuer: "North", edition: "Base" }, registrationRows());
  const qualBytes = makeFile({ event: EVENT, issuer: "StationQ", edition: "Q1" }, [
    qual("C-P1", "P1"), qual("C-P2", "P2", { received: 31 }),
  ]);
  const rankBytes = makeFile({ event: EVENT, issuer: "StationR", edition: "R1" }, [
    ranking("C-P1", "P1", 5), ranking("C-P2", "P2", 2, { received: 33 }),
  ]);
  await writeFile(join(dir, "reg.bin"), regBytes);
  await writeFile(join(dir, "qual.bin"), qualBytes);
  await writeFile(join(dir, "rank.bin"), rankBytes);
  const manifest = join(dir, "manifest.json");
  await writeFile(manifest, JSON.stringify({ files: [
    { name: "reg", file: "reg.bin" },
    { name: "qual", file: "qual.bin" },
    { name: "rank", file: "rank.bin" },
  ] }));
  const docs = [
    readBytes("reg", regBytes), readBytes("qual", qualBytes), readBytes("rank", rankBytes),
  ];
  const release = issue(inspect(rules, docs, 100), "Opening", 100);

  // Seat 4 is P2 on the protected seat, ranked by the ranking proof rank 2.
  const seat = await seatOriginal(release, manifest, "main", 4);
  assert.equal(seat.id, "P2");
  assert.equal(seat.proofs.length, 2);
  const kinds = seat.proofs.map(proof => proof.kind).sort();
  assert.deepEqual(kinds, ["qualification", "ranking"]);
  const rankProof = seat.proofs.find(proof => proof.kind === "ranking")!;
  assert.equal((rankProof.record as { rank: number }).rank, 2);
  assert.equal(rankProof.source.name, "rank");

  const rows = credits(release, "main").filter(row => row.id === "P2");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.origin, "protected");
  assert.equal(rows[0]!.entrantLane, "protected");
  assert.equal(rows[0]!.protectionValid, true);
  assert.deepEqual(rows[0]!.proofs.map(proof => [proof.kind, proof.version, proof.rank]), [
    ["qualification", 1, null], ["ranking", 1, 2],
  ]);

  const traced = trace(inspect(rules, docs, 100), "P2", "main");
  const replay = await proofOriginal(release, manifest, "C-P2");
  assert.deepEqual(replay.status, { qualification: "adopted", ranking: "adopted" });
  assert.equal(replay.proofs.length, 2);
  assert.ok(traced.proofMaterials.some(source => source.name === "rank"));

  // Tampering with a proof original is detected through the issued span.
  const tampered = Buffer.from(rankBytes);
  tampered[tampered.length - 3] = tampered[tampered.length - 3] === 0x2c ? 0x30 : 0x2c;
  await writeFile(join(dir, "rank.bin"), tampered);
  await assert.rejects(() => proofOriginal(release, manifest, "C-P2", "ranking"), /checksum differs|does not confirm/);
});

test("later revocation changes a re-preview while the old chain still replays its materials", async t => {
  const dir = await mkdtemp(join(tmpdir(), "protection-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regBytes = makeFile({ event: EVENT, issuer: "North", edition: "Base" }, [
    enter("Q1", 1), enter("Q2", 2), enter("Q3", 3), enter("Q4", 4),
    protectedEntry("P1", "C-P1", 99, 45),
  ]);
  const qualBytes = makeFile({ event: EVENT, issuer: "StationQ", edition: "Q1" }, [qual("C-P1", "P1")]);
  const rankV1 = makeFile({ event: EVENT, issuer: "RankOrg", edition: "R1" }, [ranking("C-P1", "P1", 9, { received: 32 })]);
  const rankV2 = makeFile({ event: EVENT, issuer: "RankOrg", edition: "R2" }, [ranking("C-P1", "P1", 1, { received: 105, version: 2 })]);
  await Promise.all([
    writeFile(join(dir, "reg.bin"), regBytes),
    writeFile(join(dir, "qual.bin"), qualBytes),
    writeFile(join(dir, "rank-v1.bin"), rankV1),
    writeFile(join(dir, "rank-v2.bin"), rankV2),
    writeFile(join(dir, "rules.json"), JSON.stringify(rules)),
  ]);
  const manifest1 = join(dir, "manifest1.json");
  await writeFile(manifest1, JSON.stringify({ files: [
    { name: "reg", file: "reg.bin" },
    { name: "qual", file: "qual.bin" },
    { name: "rank1", file: "rank-v1.bin" },
  ] }));
  const manifest2 = join(dir, "manifest2.json");
  await writeFile(manifest2, JSON.stringify({ files: [
    { name: "reg", file: "reg.bin" },
    { name: "qual", file: "qual.bin" },
    { name: "rank1", file: "rank-v1.bin" },
    { name: "rank2", file: "rank-v2.bin" },
  ] }));

  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const runCli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" }));

  // Opening issued at minute 100 with only v1 received.
  const chainA = join(dir, "chain-a.json");
  const opened = runCli("issue", "--rules", join(dir, "rules.json"), "--sources", manifest1,
    "--name", "Opening", "--minute", "100", "--out", chainA);
  assert.match(opened.digest, /^[a-f0-9]{64}$/);
  const opening = JSON.parse(await readFile(chainA, "utf8"));
  const sheetA = opening.releases[0].sheet;
  assert.equal(sheetA.protections.decisions[0].adopted.ranking.version, 1);
  assert.equal(sheetA.protections.decisions[0].rank, 9);

  // The preserved original manifest replays the old issuance at its sealed
  // minute and verifies every recorded field path.
  const verified = runCli("verify", "--chain", chainA, "--sources", manifest1, "--width", "17");
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.checks.map((c: { name: string }) => c.name), ["Opening"]);

  // The old issuance's adopted bytes stay retrievable through the expanded
  // manifest because it still carries the original rank-v1 material label.
  const oldProof = runCli("proof", "--chain", chainA, "--sources", manifest2,
    "--name", "Opening", "--citation", "C-P1", "--kind", "ranking");
  assert.equal(oldProof.proofs.length, 1);
  assert.equal(oldProof.proofs[0].record.rank, 9);
  assert.equal(oldProof.proofs[0].source.name, "rank1");
  const oldSeat = runCli("original", "--chain", chainA, "--sources", manifest2,
    "--name", "Opening", "--division", "main", "--seat", "4");
  assert.equal(oldSeat.id, "P1");
  assert.equal(oldSeat.proofs.find((p: { kind: string }) => p.kind === "ranking").record.rank, 9);

  // Re-preview at minute 110 with the revocation version: the decision and the
  // seat/reserve picture change.
  const preview = runCli("preview", "--rules", join(dir, "rules.json"), "--sources", manifest2, "--minute", "110");
  const decision = preview.report.protections.decisions.find((d: { id: string }) => d.id === "P1");
  assert.equal(decision.valid, true);
  assert.equal(decision.rank, 1);
  assert.equal(decision.adopted.ranking.version, 2);
  const rankCred = preview.report.protections.credentials.find((c: { citation: string }) => c.citation === "C-P1").ranking;
  assert.equal(rankCred.candidates.find((c: { version: number }) => c.version === 1).state, "superseded");
  assert.equal(rankCred.candidates.find((c: { version: number }) => c.version === 2).state, "adopted");
});

test("a later ranking version reshuffles protected seats and reserves on re-preview", () => {
  const docs = [
    source("North", "Base", [
      enter("Q1", 1), enter("Q2", 2), enter("Q3", 3),
      protectedEntry("A", "C-A", 100),
      protectedEntry("B", "C-B", 101),
    ], "reg"),
    source("StationQ", "Q1", [qual("C-A", "A"), qual("C-B", "B")], "qual"),
    source("StationR", "R1", [
      ranking("C-A", "A", 2),
      ranking("C-B", "B", 5),
    ], "rank-v1"),
    source("StationR", "R2", [
      ranking("C-B", "B", 1, { received: 105, version: 2 }),
    ], "rank-v2"),
  ];
  const at100 = inspect(rules, docs, 100);
  assert.deepEqual(at100.lists[0].seats[3]!.id, "A");
  assert.deepEqual(at100.lists[0].reserves.map(row => [row.entry.id, row.origin]), [["B", "protected"]]);
  const b100 = at100.protections.decisions.find(row => row.id === "B")!;
  assert.equal(b100.rank, 5);
  assert.equal(b100.adopted.ranking?.version, 1);

  const at110 = inspect(rules, docs, 110);
  assert.deepEqual(at110.lists[0].seats[3]!.id, "B");
  assert.equal(at110.lists[0].seats[3]!.entry?.rank, 1);
  assert.deepEqual(at110.lists[0].reserves.map(row => [row.entry.id, row.origin, row.entry.rank]), [
    ["A", "protected", 2],
  ]);
  const b110 = at110.protections.decisions.find(row => row.id === "B")!;
  assert.equal(b110.rank, 1);
  assert.equal(b110.adopted.ranking?.version, 2);
  const bLedger = at110.protections.credentials.find(row => row.citation === "C-B")!.ranking;
  assert.equal(bLedger.candidates.find(candidate => candidate.version === 1)!.state, "superseded");
  assert.equal(bLedger.candidates.find(candidate => candidate.version === 2)!.state, "adopted");
});

test("rules without proof issuer lists keep the declared protected lane", () => {
  const legacyRules = {
    event: EVENT,
    issuers: ["North"],
    divisions: [{ id: "main", slots: 4, protectedSlots: 1, inviteSlots: 0, opens: 10, closes: 100 }],
  };
  const docs = [
    source("North", "Base", [
      enter("Q1", 1), enter("Q2", 2), enter("Q3", 3), enter("Q4", 4),
      protectedEntry("P1", "C-P1", 99),
    ], "reg"),
    source("StationQ", "Q1", [qual("C-P1", "P1")], "qual"),
    source("StationR", "R1", [ranking("C-P1", "P1", 1)], "rank"),
  ];
  const report = inspect(legacyRules, docs, 100);
  assert.equal(report.protections.configured, false);
  assert.deepEqual(report.protections.decisions, []);
  const [main] = report.lists;
  // Legacy ordering uses the registration rank: P1 (99) loses the protected seat
  // to... there is only one protected entrant, so P1 holds it regardless.
  assert.deepEqual(main.seats.map(row => [row.id, row.origin, row.entry?.rank]), [
    ["Q1", "direct", 1], ["Q2", "direct", 2], ["Q3", "direct", 3], ["P1", "protected", 99],
  ]);
});

test("late withdrawal promotes the next protection-verified reserve in the same lane", () => {
  const divisionRules = {
    event: EVENT,
    issuers: ["North"],
    qualificationIssuers: ["QualA"],
    rankingIssuers: ["RankA"],
    divisions: [{ id: "main", slots: 4, protectedSlots: 2, inviteSlots: 0, opens: 10, closes: 100 }],
  };
  const docs = [
    source("North", "Base", [
      enter("Q1", 1), enter("Q2", 2),
      protectedEntry("P2", "C-P2", 100),
      protectedEntry("P1", "C-P1", 99),
      protectedEntry("P3", "C-P3", 98),
    ], "reg"),
    source("StationQ", "Q1", [
      qual("C-P1", "P1"), qual("C-P2", "P2"), qual("C-P3", "P3"),
    ], "qual"),
    source("StationR", "R1", [
      ranking("C-P1", "P1", 5), ranking("C-P2", "P2", 2), ranking("C-P3", "P3", 8),
    ], "rank"),
  ];
  const report = inspect(divisionRules, docs, 100);
  const opening = issue(report, "Opening", 100);
  const initial = opening.sheet.lists[0];
  // Two direct seats, then protected seats ordered by proof rank: P2(2), P1(5).
  assert.deepEqual(initial.seats.map(row => [row.number, row.id, row.origin, row.entry?.rank]), [
    [1, "Q1", "direct", 1],
    [2, "Q2", "direct", 2],
    [3, "P2", "protected", 2],
    [4, "P1", "protected", 5],
  ]);
  assert.deepEqual(initial.reserves.map(row => [row.position, row.entry.id, row.origin, row.entry.rank]), [
    [1, "P3", "protected", 8],
  ]);

  const chain = { releases: [opening] };
  const next = append(chain, "Update", 110, [
    { division: "main", id: "P2", minute: 102, reference: "Notice_P2" },
  ]);
  const updated = next.releases[1]!;
  const list = updated.sheet.lists[0]!;
  // Seat 3 (the withdrawn P2 protected slot) is taken by the P3 protected reserve.
  assert.deepEqual(list.seats.map(row => [row.number, row.id, row.origin, row.entry?.lane, row.entry?.rank]), [
    [1, "Q1", "direct", "direct", 1],
    [2, "Q2", "direct", "direct", 2],
    [3, "P3", "protected", "protected", 8],
    [4, "P1", "protected", "protected", 5],
  ]);
  assert.deepEqual(updated.sheet.changes.map(row => [row.id, row.seat, row.state, row.replacement]), [
    ["P2", 3, "replaced", "P3"],
  ]);
  assert.deepEqual(list.reserves, []);
  // The draw position is preserved and the recomputed matchup uses P3.
  const matchAt3 = updated.sheet.draw.find(match => match.position === 2)!;
  assert.equal(matchAt3.homeEntrant, "Q2");
  assert.equal(matchAt3.awayEntrant, "P3");
  const replay = verify(next, docs);
  assert.equal(replay.verified, true);
});
