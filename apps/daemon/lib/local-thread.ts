import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Store the privacy decision with the Thread so a restart or backup preserves it. */
export function pinLocalThread(
  sqlitePath: string,
  prefix: string | undefined,
  threadId: string,
  enabling: boolean,
): boolean {
  if (sqlitePath === ":memory:" || (!enabling && !existsSync(sqlitePath))) return enabling;
  const key = JSON.stringify([prefix ?? null, threadId]);
  const db = new DatabaseSync(sqlitePath, { readOnly: !enabling });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    if (enabling) {
      db.exec("CREATE TABLE IF NOT EXISTS alfred_local_threads (thread TEXT PRIMARY KEY NOT NULL)");
      db.prepare("INSERT OR IGNORE INTO alfred_local_threads (thread) VALUES (?)").run(key);
      return true;
    }
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'alfred_local_threads'")
      .get();
    return (
      table !== undefined &&
      db.prepare("SELECT 1 FROM alfred_local_threads WHERE thread = ?").get(key) !== undefined
    );
  } finally {
    db.close();
  }
}
