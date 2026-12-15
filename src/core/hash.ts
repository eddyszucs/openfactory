import { createHash } from "node:crypto"

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

/** Stable content hash used in ledger records, trust keys and skill tags. */
export function contentHash(value: string): string {
  return sha256(value).slice(0, 16)
}

/** Full SHA-256 content hash used as the strong trust binding. */
export function fullContentHash(value: string): string {
  return sha256(value)
}
