// Compatibility entry point: the protection-verification ledger lives in
// ./protections.js and the proof record wire types/parser in the wire layer.
export * from "./protections.js";
export { parseProof, proofKindOf } from "../wire/edition-file.js";
export type { Proof, ProofKind } from "../wire/edition-file.js";
