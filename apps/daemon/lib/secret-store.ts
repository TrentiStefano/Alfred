import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretStore } from "@alfred/plugin-sdk";
import { SecretNameSchema } from "@alfred/protocol";

/**
 * Secrets as one file each in `dir` (the daemon's secrets folder), readable only by the daemon's
 * user. Names are checked, so a name can never reach outside the folder.
 */
export function openFileSecretStore(dir: string): SecretStore {
  function pathOf(name: string): string {
    return join(dir, SecretNameSchema.parse(name));
  }

  return {
    read(name) {
      const path = pathOf(name);
      if (!existsSync(path)) return undefined;
      return readFileSync(path, "utf8").trim();
    },
    write(name, value) {
      const path = pathOf(name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, value, { mode: 0o600 });
      chmodSync(path, 0o600);
    },
    remove(name) {
      rmSync(pathOf(name), { force: true });
    },
  };
}
