/**
 * Where Connector secrets live, by name (such as `paperless.token`). A value is read only where a
 * Connector needs it and is never sent to a client: a client can only set or replace it.
 */
export interface SecretStore {
  /** The secret's value, or `undefined` when none is stored under `name`. */
  read(name: string): string | undefined;
  /** Store `value` under `name`, replacing any value stored before. */
  write(name: string, value: string): void;
  /** Forget the secret stored under `name`, if any. */
  remove(name: string): void;
}
