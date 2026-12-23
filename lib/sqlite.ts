/**
 * Opens a SQLite database with better-sqlite3, falling back to the built-in
 * `node:sqlite` (Node >= 22.13) when the native binding is missing, e.g. npm 12
 * blocked the dependency's install script.
 */
import { createRequire } from "node:module";
import type Database from "better-sqlite3";

export type SqliteOptions = { readonly?: boolean; fileMustExist?: boolean };

const require = createRequire(import.meta.url);

export function openDatabase(dbPath: string, options: SqliteOptions = {}): Database.Database {
  let nativeError: unknown;
  try {
    const Native = require("better-sqlite3") as new (p: string, o?: SqliteOptions) => Database.Database;
    // The binding loads in the constructor, not in require().
    return new Native(dbPath, options);
  } catch (error) {
    nativeError = error;
  }
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = require("node:sqlite") as typeof import("node:sqlite");
  } catch {
    throw nativeError;
  }
  // A read-only open already fails on a missing file, which covers fileMustExist.
  return adapt(new sqlite.DatabaseSync(dbPath, { readOnly: options.readonly === true }));
}

/** The subset of the better-sqlite3 API the audit store uses. */
function adapt(db: import("node:sqlite").DatabaseSync): Database.Database {
  const run = <T>(begin: string, fn: () => T): T => {
    db.exec(begin);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
    pragma: (source: string) => db.prepare(`PRAGMA ${source}`).all(),
    transaction: <T>(fn: () => T) =>
      Object.assign(() => run("BEGIN", fn), { immediate: () => run("BEGIN IMMEDIATE", fn) }),
    close: () => db.close(),
  } as unknown as Database.Database;
}
