import type { IncomingMessage } from "node:http";
import {
  AgentAppearanceSchema,
  ProfileCredentialsSchema,
  ProfilePasswordSchema,
  ProfileSessionTokenSchema,
} from "@alfred/protocol";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 4096) {
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function profileHttp(store: ProfileStore) {
  let workInProgress = 0;
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const token = ProfileSessionTokenSchema.safeParse(req.headers.authorization?.slice(7));
    const bearer =
      req.headers.authorization?.startsWith("Bearer ") === true && token.success ? token.data : "";
    const profile = store.profile(bearer);
    const unauthorized = () => {
      reply(401, { error: "unauthorized" });
    };
    const method = req.method;

    const managedAgent =
      /^\/auth\/profiles\/([a-zA-Z0-9._-]{1,64})\/agents\/main\/appearance$/.exec(path);
    if (
      (path === "/auth/agents/main/appearance" || managedAgent !== null) &&
      (method === "GET" || method === "POST")
    ) {
      const body = method === "POST" ? await readJson(req) : undefined;
      const target = store.appearanceProfile(bearer, managedAgent?.[1]);
      if (target === "unauthorized") unauthorized();
      else if (target === "not_found") reply(404, { error: target });
      else if (method === "GET") reply(200, store.mainAgentAppearance(target.id));
      else {
        const appearance = AgentAppearanceSchema.safeParse(body);
        if (!appearance.success) reply(400, { error: "invalid_agent_appearance" });
        else if (!store.saveMainAgentAppearance(target.id, appearance.data)) {
          reply(409, { error: "duplicate_agent_name" });
        } else reply(200, appearance.data);
      }
      return;
    }

    if (method === "GET" && path === "/auth/session") {
      if (profile === undefined) unauthorized();
      else reply(200, profile);
      return;
    }
    if (method === "POST" && path === "/auth/sign-out") {
      store.signOut(bearer);
      reply(200, {});
      return;
    }
    if (method === "GET" && path === "/auth/profiles") {
      if (profile?.owner === true && !profile.passwordChangeRequired) reply(200, store.list());
      else unauthorized();
      return;
    }
    if (method !== "POST") {
      reply(404, { error: "not_found" });
      return;
    }
    if (workInProgress >= 4) {
      reply(429, { error: "try_again" });
      return;
    }
    workInProgress += 1;
    try {
      if (path === "/auth/sign-in") {
        const credentials = ProfileCredentialsSchema.safeParse(await readJson(req));
        if (!credentials.success) {
          unauthorized();
          return;
        }
        const session = await store.signIn(credentials.data.username, credentials.data.password);
        if (session === undefined) unauthorized();
        else reply(200, session);
        return;
      }
      if (profile === undefined) {
        unauthorized();
        return;
      }
      if (path === "/auth/password") {
        const parsed = ProfilePasswordSchema.safeParse(await readJson(req));
        const session = parsed.success
          ? await store.changePassword(bearer, parsed.data.password)
          : undefined;
        if (session === undefined) reply(400, { error: "password_rejected" });
        else reply(200, session);
        return;
      }
      if (!profile.owner || profile.passwordChangeRequired) {
        unauthorized();
        return;
      }
      if (path === "/auth/profiles" || path === "/auth/reset") {
        const parsed = ProfileCredentialsSchema.safeParse(await readJson(req));
        if (
          !parsed.success ||
          !ProfilePasswordSchema.safeParse({ password: parsed.data.password }).success
        ) {
          reply(400, { error: "invalid_credentials" });
          return;
        }
        const { username, password } = parsed.data;
        const success =
          path === "/auth/profiles"
            ? await store.create(bearer, username, password)
            : await store.reset(bearer, username, password);
        reply(success ? 200 : 409, success ? {} : { error: "profile_change_rejected" });
        return;
      }
      reply(404, { error: "not_found" });
    } finally {
      workInProgress -= 1;
    }
  };
}
