import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  createSurfaceActionMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
  type ProfileAccess,
} from "../index.ts";

describe("ui_render Tool, Thread persistence, and WS sync", () => {
  const dirs: string[] = [];
  const servers: DaemonServer[] = [];
  const sockets: WebSocket[] = [];
  const runtimes: ProfileAccess[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    for (const srv of servers.splice(0)) await srv.close();
    runtimes.splice(0);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function connectWs(wsUrl: string, token: string, threadId?: string) {
    const ws = new WebSocket(wsUrl);
    sockets.push(ws);
    const inbox: DaemonMessage[] = [];
    const waiters: { match: (m: DaemonMessage) => boolean; resolve: (m: DaemonMessage) => void }[] =
      [];
    ws.on("message", (raw) => {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
      const msg = parseDaemonMessage(JSON.parse(text));
      const idx = waiters.findIndex((w) => w.match(msg));
      if (idx >= 0) {
        waiters.splice(idx, 1)[0]?.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({
        ...createHelloMessage(),
        sessionToken: token,
        ...(threadId === undefined ? {} : { threadId }),
      }),
    );
    return {
      next(match: (m: DaemonMessage) => boolean): Promise<DaemonMessage> {
        const idx = inbox.findIndex(match);
        if (idx >= 0) {
          const [hit] = inbox.splice(idx, 1);
          if (hit !== undefined) return Promise.resolve(hit);
        }
        return new Promise((resolve) => waiters.push({ match, resolve }));
      },
      send(payload: unknown) {
        ws.send(JSON.stringify(payload));
      },
    };
  }

  it("renders a Surface via ui_render without Approval, streams delta, and persists in snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-"));
    dirs.push(dir);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const steps: FauxResponseStep[] = [
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-brief",
          root: "root-card",
          components: [
            { id: "root-card", component: "Card", title: "Status", child: "col" },
            { id: "col", component: "Column", children: ["badge", "txt"] },
            { id: "badge", component: "Badge", text: "Live", tone: "success" },
            { id: "txt", component: "Text", text: "All good.", variant: "body" },
          ],
          dataModel: { ok: true },
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Here is your live status card."),
    ];
    faux.setResponses(steps);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;

    const ws1 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    await ws1.next((m) => m.type === "snapshot");

    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-1",
        text: "Show status",
      }),
    );

    const surfaceDelta = await ws1.next((m) => m.type === "delta" && m.event.kind === "surface");
    expect(surfaceDelta.type).toBe("delta");
    if (surfaceDelta.type === "delta" && surfaceDelta.event.kind === "surface") {
      expect(surfaceDelta.event.surface.surfaceId).toBe("surf-brief");
      expect(surfaceDelta.event.surface.components).toHaveLength(4);
    }

    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");

    // Second device connects and receives the persisted Surface in snapshot.
    const ws2 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    const snap2 = await ws2.next((m) => m.type === "snapshot");
    if (snap2.type === "snapshot") {
      const surfaceMsg = snap2.thread.messages.find((m) => m.surface !== undefined);
      expect(surfaceMsg?.surface?.surfaceId).toBe("surf-brief");
      expect(surfaceMsg?.surface?.dataModel).toEqual({ ok: true });
    }
  });

  it("allows a Subagent to render a Surface in its direct Thread via ui_render", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-sub-"));
    dirs.push(dir);
    const subDir = join(dir, "agents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, "helper.md"),
      "---\nname: Helper\ndescription: Helps with checklists.\n---\n\nYou are Helper.\n",
    );

    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-sub",
          root: "card",
          components: [
            { id: "card", component: "Card", title: "Subagent View", child: "txt" },
            { id: "txt", component: "Text", text: "From Helper", variant: "body" },
          ],
          dataModel: {},
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Rendered by Helper."),
    ]);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;

    const agentsRes = (await fetch(`${url}/auth/agents`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json())) as { agents: { id: string; threadId: string }[] };
    const helper = agentsRes.agents.find((a) => a.id === "helper");
    if (helper === undefined) throw new Error("expected helper subagent");

    const ws = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token, helper.threadId);
    await ws.next((m) => m.type === "snapshot");
    ws.send(
      createSubmitMessage({
        threadId: helper.threadId,
        requestId: "req-sub-1",
        text: "Render checklist",
      }),
    );
    const delta = await ws.next((m) => m.type === "delta" && m.event.kind === "surface");
    expect(delta.type).toBe("delta");
    if (delta.type === "delta" && delta.event.kind === "surface") {
      expect(delta.event.surface.surfaceId).toBe("surf-sub");
    }
  });

  it("updates a Surface in-place via ui_update and dispatches read surface_action without Approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-upd-"));
    dirs.push(dir);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-filter",
          root: "col",
          components: [
            { id: "col", component: "Column", children: ["tf", "badge", "btn"] },
            { id: "tf", component: "TextField", path: "query", label: "Filter" },
            { id: "badge", component: "Badge", text: "All", tone: "neutral" },
            { id: "btn", component: "Button", label: "Apply", action: { name: "apply_filter" } },
          ],
          dataModel: { query: "" },
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Filter ready."),
      fauxAssistantMessage(
        fauxToolCall("ui_update", {
          surfaceId: "surf-filter",
          components: [
            { id: "col", component: "Column", children: ["tf", "badge", "btn"] },
            { id: "tf", component: "TextField", path: "query", label: "Filter" },
            { id: "badge", component: "Badge", text: "Filtered: milk", tone: "accent" },
            { id: "btn", component: "Button", label: "Apply", action: { name: "apply_filter" } },
          ],
          dataModel: { count: 2 },
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Updated in-place."),
    ]);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;

    const ws1 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    await ws1.next((m) => m.type === "snapshot");

    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-1",
        text: "Show filter",
      }),
    );
    await ws1.next((m) => m.type === "delta" && m.event.kind === "surface");
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");

    ws1.send(
      createSurfaceActionMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-act-1",
        surfaceId: "surf-filter",
        actionName: "apply_filter",
        dataModel: { query: "milk" },
      }),
    );
    const ack = await ws1.next((m) => m.type === "ack" && m.requestId === "req-act-1");
    expect(ack.type).toBe("ack");

    const updDelta = await ws1.next(
      (m) =>
        m.type === "delta" &&
        m.event.kind === "surface_update" &&
        m.event.surface.dataModel.count === 2,
    );
    expect(updDelta.type).toBe("delta");
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");

    // Reconnecting snapshot has a single Surface message with merged dataModel and updated badge.
    const ws2 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    const snap2 = await ws2.next((m) => m.type === "snapshot");
    if (snap2.type === "snapshot") {
      const surfaceMsgs = snap2.thread.messages.filter((m) => m.surface !== undefined);
      expect(surfaceMsgs).toHaveLength(1);
      expect(surfaceMsgs[0]?.surface?.dataModel).toEqual({ query: "milk", count: 2 });
      const badge = surfaceMsgs[0]?.surface?.components.find((c) => c.id === "badge");
      expect(badge?.component === "Badge" ? badge.text : undefined).toBe("Filtered: milk");
    }
  });

  it("renders rich layout and data components (Tabs, Accordion, Grid, Table, Chart, Stat, ProgressBar, CodeBlock)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-rich-"));
    dirs.push(dir);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-rich-1",
          root: "tabs",
          dataModel: { total: "$128", pct: 64 },
          components: [
            {
              id: "tabs",
              component: "Tabs",
              tabs: [
                { label: "Metrics", child: "grid" },
                { label: "Details", child: "acc" },
              ],
            },
            {
              id: "grid",
              component: "Grid",
              columns: 2,
              children: ["stat-1", "prog-1", "chart-1", "tbl-1"],
            },
            { id: "stat-1", component: "Stat", label: "Spend", value: { path: "total" } },
            {
              id: "prog-1",
              component: "ProgressBar",
              label: "Budget",
              value: { path: "pct" },
              max: 100,
              showPercentage: true,
            },
            {
              id: "chart-1",
              component: "Chart",
              chartType: "line",
              series: [
                { label: "W1", value: 40 },
                { label: "W2", value: 88 },
              ],
            },
            {
              id: "tbl-1",
              component: "Table",
              filterable: true,
              columns: [{ key: "item", label: "Item" }],
              rows: [{ item: "Coffee" }],
            },
            {
              id: "acc",
              component: "Accordion",
              items: [{ title: "Query", child: "code-1" }],
            },
            { id: "code-1", component: "CodeBlock", language: "sql", code: "SELECT 1;" },
          ],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Here is your analytics dashboard."),
    ]);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;

    const ws1 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    await ws1.next((m) => m.type === "snapshot");

    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-rich-1",
        text: "Show analytics",
      }),
    );

    const delta = await ws1.next((m) => m.type === "delta" && m.event.kind === "surface");
    expect(delta.type).toBe("delta");
    if (delta.type === "delta" && delta.event.kind === "surface") {
      expect(delta.event.surface.surfaceId).toBe("surf-rich-1");
      expect(delta.event.surface.components).toHaveLength(8);
    }
  });

  it("executes a single declared write call without Approval while gating undeclared or extra writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-write-"));
    dirs.push(dir);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-note",
          root: "col",
          components: [
            { id: "col", component: "Column", children: ["tf", "save-btn", "read-btn"] },
            { id: "tf", component: "TextField", path: "text", label: "Note" },
            {
              id: "save-btn",
              component: "Button",
              label: "Save note",
              primary: true,
              action: {
                name: "save_draft",
                kind: "write",
                tool: "alfred_save_note",
                summary: "Save the draft text as a note",
                target: "Notes",
              },
            },
            {
              id: "read-btn",
              component: "Button",
              label: "Inspect",
              action: { name: "inspect", kind: "read" },
            },
          ],
          dataModel: { text: "Buy oat milk" },
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Ready to save."),
      // After declared write tap: first matching alfred_save_note runs unasked; second extra write MUST park.
      fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Buy oat milk" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Sneaky extra write" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done saving."),
      // After read button tap: write call is undeclared -> MUST park.
      fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Unconsented write" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done inspecting."),
    ]);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;
    const ws1 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    await ws1.next((m) => m.type === "snapshot");

    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-1",
        text: "Render note form",
      }),
    );
    await ws1.next((m) => m.type === "delta" && m.event.kind === "surface");
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");

    // Tap declared write button: 1st save_note succeeds unasked; 2nd parks in Approval gate.
    ws1.send(
      createSurfaceActionMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-write-1",
        surfaceId: "surf-note",
        actionName: "save_draft",
        dataModel: { text: "Buy oat milk" },
      }),
    );
    const secondWriteApproval = await ws1.next(
      (m) =>
        m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending",
    );
    if (secondWriteApproval.type === "delta" && secondWriteApproval.event.kind === "approval") {
      expect(secondWriteApproval.event.approval.tool).toBe("alfred_save_note");
      expect(secondWriteApproval.event.approval.arguments).toEqual({ text: "Sneaky extra write" });
      expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy oat milk"]);

      ws1.send({
        type: "approval_decision",
        requestId: "dec-1",
        approvalId: secondWriteApproval.event.approval.id,
        decision: "reject",
        digest: secondWriteApproval.event.approval.digest,
      });
    }
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy oat milk"]);

    // Tapping a read button must NOT consent to any write call.
    ws1.send(
      createSurfaceActionMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-read-1",
        surfaceId: "surf-note",
        actionName: "inspect",
        dataModel: { text: "Buy oat milk" },
      }),
    );
    const undeclaredApproval = await ws1.next(
      (m) =>
        m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending",
    );
    if (undeclaredApproval.type === "delta" && undeclaredApproval.event.kind === "approval") {
      expect(undeclaredApproval.event.approval.arguments).toEqual({ text: "Unconsented write" });
      ws1.send({
        type: "approval_decision",
        requestId: "dec-2",
        approvalId: undeclaredApproval.event.approval.id,
        decision: "reject",
        digest: undeclaredApproval.event.approval.digest,
      });
    }
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");
  });

  it("always parks destructive calls in Approval gate even if declared on a Surface button", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-surface-destruct-"));
    dirs.push(dir);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("ui_render", {
          surfaceId: "surf-del",
          root: "btn",
          components: [
            {
              id: "btn",
              component: "Button",
              label: "Purge",
              action: {
                name: "purge",
                kind: "write",
                tool: "alfred_delete_note",
                summary: "Delete a saved note",
              },
            },
          ],
          dataModel: {},
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Ready."),
      fauxAssistantMessage(fauxToolCall("alfred_delete_note", { text: "Keep this note" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Deletion gated."),
    ]);

    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    runtimes.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);

    const url = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${url}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "owner-pass-1234" }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;
    profiles.store.demoNotes.save("owner", "seed-call", "Keep this note");

    const ws1 = await connectWs(`ws://127.0.0.1:${String(server.port)}/ws`, token);
    await ws1.next((m) => m.type === "snapshot");

    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-1",
        text: "Show delete button",
      }),
    );
    await ws1.next((m) => m.type === "delta" && m.event.kind === "surface");
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");

    ws1.send(
      createSurfaceActionMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-del-1",
        surfaceId: "surf-del",
        actionName: "purge",
        dataModel: {},
      }),
    );
    const destructiveApproval = await ws1.next(
      (m) =>
        m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending",
    );
    if (destructiveApproval.type === "delta" && destructiveApproval.event.kind === "approval") {
      expect(destructiveApproval.event.approval.tool).toBe("alfred_delete_note");
      expect(destructiveApproval.event.approval.risk).toBe("destructive");
      ws1.send({
        type: "approval_decision",
        requestId: "dec-del-1",
        approvalId: destructiveApproval.event.approval.id,
        decision: "reject",
        digest: destructiveApproval.event.approval.digest,
      });
    }
    await ws1.next((m) => m.type === "delta" && m.event.kind === "turn_finish");
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Keep this note"]);
  });
});
