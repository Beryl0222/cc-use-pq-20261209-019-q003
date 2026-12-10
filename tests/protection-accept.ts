// End-to-end acceptance for the two-material protection verification:
// issues an opening list backed by qualification + ranking proofs, replays it
// at the sealed minute, then brings a same-issuer later ranking version and
// checks the re-preview changes while the old issuance stays traceable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFile } from "../src/wire/edition-file.js";

const event = "SongbaiCup";
const command = new URL("../src/cli.js", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "court-protection-accept-"));
const invoke = (...args: string[]): any =>
  JSON.parse(execFileSync(process.execPath, [command, ...args], { encoding: "utf8" }));

const rules = {
  event,
  issuers: ["North"],
  qualificationIssuers: ["QualA"],
  rankingIssuers: ["RankA"],
  divisions: [{ id: "main", slots: 4, protectedSlots: 1, inviteSlots: 0, opens: 10, closes: 100 }],
};

const enter = (id: string, rank: number, extra: Record<string, unknown> = {}) => ({
  kind: "enter", id, division: "main", name: id, lane: "direct", rank, version: 1, at: 45,
  citation: null, ...extra,
});
const protectedEnter = (id: string, citation: string, regRank: number) =>
  enter(id, regRank, { lane: "protected", citation });
const qualProof = (citation: string, id: string, extra: Record<string, unknown> = {}) => ({
  kind: "qualification", citation, id, validFrom: 15, validTo: 120, received: 40,
  version: 1, issuer: "QualA", ...extra,
});
const rankProof = (citation: string, id: string, rank: number, extra: Record<string, unknown> = {}) => ({
  kind: "ranking", citation, id, rank, validFrom: 15, validTo: 120, received: 42,
  version: 1, issuer: "RankA", ...extra,
});

try {
  const reg = makeFile({ event, issuer: "North", edition: "Base" }, [
    enter("Q1", 1), enter("Q2", 2, { at: 46 }), enter("Q3", 3, { at: 47 }), enter("Q4", 4, { at: 48 }),
    protectedEnter("Reed", "Proof_Reed", 12),
    protectedEnter("Flax", "Proof_Flax", 14),
  ]);
  const qual = makeFile({ event, issuer: "StationQ", edition: "Q1" }, [
    qualProof("Proof_Reed", "Reed"), qualProof("Proof_Flax", "Flax", { received: 41 }),
  ]);
  const rankV1 = makeFile({ event, issuer: "StationR", edition: "R1" }, [
    rankProof("Proof_Reed", "Reed", 7), rankProof("Proof_Flax", "Flax", 3),
  ]);
  const rankV2 = makeFile({ event, issuer: "StationR", edition: "R2" }, [
    rankProof("Proof_Flax", "Flax", 1, { received: 105, version: 2 }),
  ]);

  await writeFile(join(dir, "rules.json"), JSON.stringify(rules));
  await writeFile(join(dir, "reg.bin"), reg);
  await writeFile(join(dir, "qual.bin"), qual);
  await writeFile(join(dir, "rank-v1.bin"), rankV1);
  await writeFile(join(dir, "rank-v2.bin"), rankV2);
  const manifest1 = join(dir, "manifest1.json");
  const manifest2 = join(dir, "manifest2.json");
  await writeFile(manifest1, JSON.stringify({ files: [
    { name: "reg", file: "reg.bin" },
    { name: "qual", file: "qual.bin" },
    { name: "rank1", file: "rank-v1.bin" },
  ] }));
  await writeFile(manifest2, JSON.stringify({ files: [
    { name: "reg", file: "reg.bin" },
    { name: "qual", file: "qual.bin" },
    { name: "rank1", file: "rank-v1.bin" },
    { name: "rank2", file: "rank-v2.bin" },
  ] }));
  const config = join(dir, "rules.json");
  const chain = join(dir, "chain.json");

  const preview1 = invoke("preview", "--rules", config, "--sources", manifest1, "--minute", "100");
  assert.equal(preview1.report.register.ready, true);
  const openingSeats = preview1.report.lists[0].seats.map((s: any) => [s.number, s.id, s.origin]);
  assert.deepEqual(openingSeats, [
    [1, "Q1", "direct"], [2, "Q2", "direct"], [3, "Q3", "direct"], [4, "Flax", "protected"],
  ]);
  assert.equal(
    preview1.report.protections.decisions.find((d: any) => d.id === "Flax").adopted.ranking.version, 1,
  );

  const issued = invoke("issue", "--rules", config, "--sources", manifest1,
    "--name", "Opening", "--minute", "100", "--out", chain);
  assert.match(issued.digest, /^[0-9a-f]{64}$/);

  const verified = invoke("verify", "--chain", chain, "--sources", manifest1, "--width", "13");
  assert.equal(verified.verified, true);

  const proof = invoke("proof", "--chain", chain, "--sources", manifest2,
    "--name", "Opening", "--citation", "Proof_Flax", "--kind", "ranking");
  assert.equal(proof.proofs.length, 1);
  assert.equal(proof.proofs[0].record.rank, 3);
  assert.equal(proof.proofs[0].source.name, "rank1");

  const original = invoke("original", "--chain", chain, "--sources", manifest2,
    "--name", "Opening", "--division", "main", "--seat", "4");
  assert.equal(original.id, "Flax");
  assert.equal(original.proofs.length, 2);

  const preview2 = invoke("preview", "--rules", config, "--sources", manifest2, "--minute", "110");
  const flax = preview2.report.protections.decisions.find((d: any) => d.id === "Flax");
  assert.equal(flax.valid, true);
  assert.equal(flax.rank, 1);
  assert.equal(flax.adopted.ranking.version, 2);
  const rankingCred = preview2.report.protections.credentials
    .find((c: any) => c.citation === "Proof_Flax").ranking;
  assert.equal(rankingCred.candidates.find((c: any) => c.version === 1).state, "superseded");
  assert.equal(rankingCred.candidates.find((c: any) => c.version === 2).state, "adopted");
  const seats2 = preview2.report.lists[0].seats.map((s: any) => [s.number, s.id, s.origin, s.entry?.rank]);
  assert.deepEqual(seats2[3], [4, "Flax", "protected", 1]);

  console.log(JSON.stringify({
    issued: issued.name,
    openingProtectedSeat: openingSeats[3]?.[1],
    oldProofRank: proof.proofs[0].record.rank,
    repreviewFlaxRank: flax.rank,
    adoptedVersion: flax.adopted.ranking.version,
    verified: verified.verified,
  }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
