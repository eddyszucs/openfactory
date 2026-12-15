import type { CoreHost, SessionLedger } from "../types.js"
import { createLedger, migrateLedger } from "./ledger.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validEpoch(value: unknown): string | number | undefined {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  return undefined
}

async function resolveSessionEpoch(
  host: CoreHost,
  sessionID: string,
): Promise<string | number | undefined> {
  try {
    return validEpoch(await host.sessionEpoch?.(sessionID))
  } catch {
    return undefined
  }
}

function storedLedgerDroppedRuns(stored: unknown, migrated: SessionLedger): boolean {
  if (!isRecord(stored)) return true
  const runsValue = Object.hasOwn(stored, "runs") ? stored.runs : undefined
  if (runsValue === undefined) return false
  if (!isRecord(runsValue)) return true
  const storedKeys = Object.keys(runsValue)
  const migratedKeys = Object.keys(migrated.runs)
  if (storedKeys.length !== migratedKeys.length) return true
  return storedKeys.some((key) => !Object.hasOwn(migrated.runs, key))
}

/**
 * Read and migrate a persisted session ledger. Invalid, unsupported or
 * partially-dropped ledgers are preserved under `ledger/<id>.corrupt` and a
 * fresh ledger is returned instead. Storage failures fall back to memory.
 */
export async function loadLedger(host: CoreHost, sessionID: string): Promise<SessionLedger> {
  const currentEpoch = await resolveSessionEpoch(host, sessionID)
  let ledger = createLedger(sessionID, currentEpoch)
  try {
    const stored = await host.storage.get(`ledger/${sessionID}`)
    if (stored !== undefined) {
      const migrated = migrateLedger(stored, sessionID)
      const invalid = !migrated || storedLedgerDroppedRuns(stored, migrated)
      if (migrated && !invalid) {
        if (
          currentEpoch !== undefined &&
          migrated.epoch !== undefined &&
          migrated.epoch !== currentEpoch
        ) {
          host.log("warn", `session epoch changed for ${sessionID}; starting fresh ledger`, {
            sessionID,
            storedEpoch: migrated.epoch,
            currentEpoch,
          })
          ledger = createLedger(sessionID, currentEpoch)
        } else {
          if (currentEpoch !== undefined && migrated.epoch === undefined) {
            migrated.epoch = currentEpoch
          }
          ledger = migrated
        }
      } else {
        const backupKey = `ledger/${sessionID}.corrupt`
        host.log(
          "warn",
          `cannot restore ledger for ${sessionID}; stored ledger is invalid or unsupported, starting fresh and preserving it under ${backupKey}`,
          { sessionID, backupKey },
        )
        try {
          await host.storage.set(backupKey, stored)
        } catch (error) {
          host.log("warn", `cannot back up corrupt ledger for ${sessionID}`, {
            error: String(error),
          })
        }
        ledger = createLedger(sessionID, currentEpoch)
      }
    }
  } catch (error) {
    ledger = createLedger(sessionID, currentEpoch)
    host.log("warn", `cannot restore ledger for ${sessionID}; using memory`, {
      error: String(error),
    })
  }
  return ledger
}

/** Persist a session ledger; storage errors are logged and swallowed. */
export async function saveLedger(host: CoreHost, ledger: SessionLedger): Promise<void> {
  try {
    await host.storage.set(`ledger/${ledger.sessionID}`, ledger)
  } catch (error) {
    host.log("warn", `cannot persist ledger for ${ledger.sessionID}`, { error: String(error) })
  }
}
