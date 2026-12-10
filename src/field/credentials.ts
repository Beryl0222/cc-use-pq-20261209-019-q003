// Compatibility entry point for the protection credential ledger.
export * from "./protections.js";
export { parseProof, proofKindOf } from "../wire/edition-file.js";
export type { Proof, ProofKind } from "../wire/edition-file.js";
