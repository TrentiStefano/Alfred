import type { DatabaseSync } from "node:sqlite";
import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { callKeyOf } from "./approvals.ts";

/** The fake `write` Tool on the Main Agent, which exercises the Approval loop on fake data. */
export const SAVE_NOTE_TOOL = {
  name: "alfred_save_note",
  label: "Save a note",
  risk: "write",
} as const;

/** The fake `destructive` Tool, whose Approval needs the Profile's password. */
export const DELETE_NOTE_TOOL = {
  name: "alfred_delete_note",
  label: "Delete a note",
  risk: "destructive",
} as const;

/**
 * Where the fake Tools' effects land: one row per run, so a call that ran twice shows up twice.
 * It touches no System of record.
 */
export function createDemoNoteStore(db: DatabaseSync, now: () => number = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      call_key TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return {
    save(profileId: string, callKey: string, text: string): void {
      db.prepare(
        "INSERT INTO demo_notes (profile_id, call_key, text, created_at) VALUES (?, ?, ?, ?)",
      ).run(profileId, callKey, text, new Date(now()).toISOString());
    },

    /** Deletes the Profile's notes with exactly `text`, and returns how many there were. */
    delete(profileId: string, text: string): number {
      return Number(
        db.prepare("DELETE FROM demo_notes WHERE profile_id = ? AND text = ?").run(profileId, text)
          .changes,
      );
    },

    list(profileId: string): string[] {
      const rows = db
        .prepare("SELECT text FROM demo_notes WHERE profile_id = ? ORDER BY id")
        .all(profileId) as unknown as { text: string }[];
      return rows.map((row) => row.text);
    },
  };
}

export type DemoNoteStore = ReturnType<typeof createDemoNoteStore>;

export function createSaveNoteTool(notes: DemoNoteStore, profileId: string) {
  const saveNote = {
    name: SAVE_NOTE_TOOL.name,
    description:
      "Save a short note for the Profile. This demo Tool touches no System of record and waits for an Approval unless a Standing Approval covers it. Risk level: write.",
    parameters: obj({ text: str({ minLength: 1, maxLength: 500 }) }),
    risk: SAVE_NOTE_TOOL.risk,
    replay: "safe" as const,
    execute: ({ text }, api) => {
      notes.save(profileId, callKeyOf(profileId, api.taskId, api.callId), text);
      return Promise.resolve({
        output: [{ type: "text" as const, text: `Saved the note: ${text}` }],
      });
    },
  } satisfies ToolRegistration<Schema<{ text: string }>> & { risk: RiskLevel };
  const deleteNote = {
    name: DELETE_NOTE_TOOL.name,
    description:
      "Delete the Profile's notes with exactly this text. This demo Tool touches no System of record and always waits for the Profile's Approval and password. Risk level: destructive.",
    parameters: obj({ text: str({ minLength: 1, maxLength: 500 }) }),
    risk: DELETE_NOTE_TOOL.risk,
    replay: "safe" as const,
    execute: ({ text }) => {
      const deleted = notes.delete(profileId, text);
      return Promise.resolve({
        output: [{ type: "text" as const, text: `Deleted ${String(deleted)} note(s): ${text}` }],
      });
    },
  } satisfies ToolRegistration<Schema<{ text: string }>> & { risk: RiskLevel };
  return defineExtension({ name: "alfred_demo_notes", tools: [saveNote, deleteNote] });
}
