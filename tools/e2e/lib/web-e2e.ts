import assert from "node:assert/strict";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { WebSocket } from "ws";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
  type SnapshotMessage,
} from "@alfred/protocol";
import {
  WEB_BUILD_DIR,
  isWebBuildStale,
  cleanupTempDir,
  launchPlaywrightBrowser,
  makeTempDir,
  runFlutterBuild,
  spawnE2eDaemon,
  startStaticWebServer,
  type SpawnedDaemon,
  type StaticWebServer,
} from "./harness.ts";

interface ViewportProfile {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
}

const VIEWPORTS: readonly ViewportProfile[] = [
  { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
  { name: "iphone", width: 390, height: 844, isMobile: true, hasTouch: true },
];

/** A 2×2 PNG, picked from the iPhone's photo library in the attachment step. */
const E2E_PHOTO = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM/////w8AH+4F+7C4l8kAAAAASUVORK5CYII=",
  "base64",
);

function statusLocator(page: Page, statusLabel: string) {
  return page
    .locator("flt-semantics-host")
    .getByText(`Connection status: ${statusLabel}`, { exact: true });
}

function ownerMessageCount(page: Page): Promise<number> {
  return page
    .locator("flt-semantics > span")
    .filter({ hasText: /^Owner \(/ })
    .count();
}

async function enterFlutterText(editor: Locator, text: string): Promise<void> {
  // Flutter can transfer focus from the semantics editor on the first keyboard event.
  await editor.press("End");
  await editor.pressSequentially(text, { delay: 75 });
  if ((await editor.inputValue()) !== text) {
    await editor.press("ControlOrMeta+a");
    await editor.pressSequentially(text, { delay: 75 });
  }
  assert.ok((await editor.inputValue()) === text, "Flutter did not accept the test input");
}

async function submitPromptInUi(page: Page, prompt: string): Promise<void> {
  const textbox = page.getByRole("textbox").filter({ visible: true }).first();
  await textbox.waitFor({ state: "visible", timeout: 15_000 });
  await textbox.click();
  await enterFlutterText(page.locator("textarea:focus, input:focus"), prompt);
  const sendButton = page.getByRole("button", { name: "Send" });
  await sendButton.click({ timeout: 10_000 });
}

async function replayRequestOverWs(
  port: number,
  expectedText: string,
): Promise<{ deduplicated: boolean }> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: ((msg: DaemonMessage) => void)[] = [];

  ws.on("message", (data) => {
    const raw =
      typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]).toString("utf8");
    const parsed = parseDaemonMessage(JSON.parse(raw));
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      waiter(parsed);
    } else {
      inbox.push(parsed);
    }
  });

  function nextMessage(): Promise<DaemonMessage> {
    const queued = inbox.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise<DaemonMessage>((resolve) => {
      waiters.push(resolve);
    });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });

    const signIn = await fetch(`http://127.0.0.1:${String(port)}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "fixture-owner", password: "synthetic-password" }),
    });
    const session = ProfileSessionSchema.parse(await signIn.json());
    ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: session.token }));
    const snapMsg = await nextMessage();
    assert.equal(snapMsg.type, "snapshot");
    const snapshot: SnapshotMessage = snapMsg;
    const ownerTurn = snapshot.thread.messages.find(
      (msg) => msg.role === "owner" && msg.text === expectedText,
    );
    assert.ok(ownerTurn?.requestId, `Expected owner turn "${expectedText}" with requestId`);

    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: ownerTurn.requestId,
          text: expectedText,
        }),
      ),
    );

    const ackMsg = await nextMessage();
    assert.equal(ackMsg.type, "ack");
    assert.equal(ackMsg.requestId, ownerTurn.requestId);
    return { deduplicated: ackMsg.deduplicated === true };
  } finally {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        ws.once("close", () => {
          resolve();
        });
        ws.close();
      });
    }
  }
}

async function runViewportScenario(
  browser: Browser,
  webPort: number,
  profile: ViewportProfile,
): Promise<void> {
  process.stdout.write(
    `\n▶ Running Playwright E2E (${profile.name} ${String(profile.width)}x${String(profile.height)})\n`,
  );
  const tempDir = makeTempDir(`alfred-e2e-${profile.name}-`);
  const sqlitePath = join(tempDir, "main.sqlite");

  let daemon1: SpawnedDaemon | undefined;
  let daemon2: SpawnedDaemon | undefined;

  const context = await browser.newContext({
    viewport: { width: profile.width, height: profile.height },
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  try {
    daemon1 = await spawnE2eDaemon({
      ALFRED_E2E_SIGN_IN: "true",
      ALFRED_E2E_SQLITE_PATH: sqlitePath,
      ALFRED_E2E_MODE: "controlled",
      ALFRED_E2E_RETRY_ENABLED: "true",
      ALFRED_E2E_RETRY_BASE_MS: "50",
    });
    const daemonPort = daemon1.port;

    const appUrl = `http://127.0.0.1:${String(webPort)}/?daemonUrl=${encodeURIComponent(
      `http://127.0.0.1:${String(daemonPort)}`,
    )}`;
    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    const initialHistoryLength = await page.evaluate<number>("history.length");
    const username = page.getByRole("textbox").filter({ visible: true }).first();
    await username.waitFor({ state: "visible", timeout: 25_000 });
    await username.click();
    await enterFlutterText(page.locator("input:focus"), "fixture-owner");
    await page.keyboard.press("Tab");
    await enterFlutterText(page.locator('input[type="password"]:focus'), "synthetic-password");
    const signedIn = page.waitForResponse(
      (response) =>
        response.url().endsWith("/auth/sign-in") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    assert.equal((await signedIn).status(), 200);

    // 1. Handshake (hello -> snapshot) shows Connected.
    await statusLocator(page, "Connected").waitFor({ state: "visible", timeout: 25_000 });
    await page
      .getByText("Send a message to start a Thread with Alfred.")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.evaluate("history.length"),
      initialHistoryLength,
      `[${profile.name}] Flutter Web must not add browser history entries`,
    );
    if (profile.name === "iphone") {
      const statusMeta = await page.evaluate<{
        viewport: string | null;
        themeColor: string | null;
        barStyle: string | null;
        bodyBg: string;
      }>(`(() => ({
        viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? null,
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? null,
        barStyle: document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.getAttribute("content") ?? null,
        bodyBg: getComputedStyle(document.body).backgroundColor,
      }))()`);
      assert.match(statusMeta.viewport ?? "", /viewport-fit=cover/);
      assert.equal(statusMeta.themeColor, "#f1f3f7");
      assert.equal(statusMeta.barStyle, "black-translucent");
      assert.equal(statusMeta.bodyBg, "rgb(241, 243, 247)");
    }
    process.stdout.write(`  ✔ [${profile.name}] initial hello -> snapshot Connected\n`);

    // 2. Prompt 1: observe live incremental streaming (Streaming -> Connected).
    await submitPromptInUi(page, "Hello Alfred");
    const firstPrompt = await daemon1.waitForEvent(
      (ev) => ev.event === "stream_started" && ev.callCount === 1,
    );
    assert.equal(firstPrompt.prompt, "Hello Alfred");

    daemon1.sendCommand({ cmd: "push_chunk", text: "Live chunk 1 " });
    await statusLocator(page, "Streaming").waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByText("Alfred (streaming): Live chunk 1 ", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });

    daemon1.sendCommand({ cmd: "push_chunk", text: "and chunk 2." });
    await page
      .getByText("Alfred (streaming): Live chunk 1 and chunk 2.", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });

    daemon1.sendCommand({ cmd: "finish", text: "Live chunk 1 and chunk 2." });
    await statusLocator(page, "Connected").waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByText("Alfred (complete): Live chunk 1 and chunk 2.", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    const firstOwnerTurn = page.getByText("Owner (complete): Hello Alfred", { exact: true });
    await firstOwnerTurn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await firstOwnerTurn.count(), 1);
    process.stdout.write(
      `  ✔ [${profile.name}] live incremental streaming Streaming -> Connected\n`,
    );

    // 3. Prompt 2: stream partial chunk, SIGKILL daemon mid-reply, restart daemon, verify auto-recovery.
    await submitPromptInUi(page, "Recover after crash");
    await daemon1.waitForEvent((ev) => ev.event === "stream_started" && ev.callCount === 2);

    daemon1.sendCommand({ cmd: "push_chunk", text: "Partial before SIGKILL " });
    await page
      .getByText("Alfred (streaming): Partial before SIGKILL ", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });

    await daemon1.killSigkill();
    daemon1 = undefined;

    await statusLocator(page, "Reconnecting").waitFor({ state: "visible", timeout: 10_000 });
    process.stdout.write(`  ✔ [${profile.name}] SIGKILL mid-reply -> Reconnecting observed\n`);

    daemon2 = await spawnE2eDaemon({
      ALFRED_E2E_SIGN_IN: "true",
      ALFRED_DAEMON_PORT: String(daemonPort),
      ALFRED_E2E_SQLITE_PATH: sqlitePath,
      ALFRED_E2E_MODE: "auto",
      ALFRED_E2E_AUTO_REPLY: "Recovered reply after SIGKILL.",
      ALFRED_E2E_RETRY_ENABLED: "true",
      ALFRED_E2E_RETRY_BASE_MS: "50",
    });

    await statusLocator(page, "Connected").waitFor({ state: "visible", timeout: 25_000 });
    await page
      .getByText("Alfred (complete): Recovered reply after SIGKILL.", { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });

    assert.equal(
      await page.getByText("Owner (complete): Hello Alfred", { exact: true }).count(),
      1,
    );
    assert.equal(
      await page.getByText("Owner (complete): Recover after crash", { exact: true }).count(),
      1,
    );
    assert.equal(await ownerMessageCount(page), 2);
    process.stdout.write(
      `  ✔ [${profile.name}] auto-recovered via hello -> snapshot -> delta with 0 duplicate Owner turns\n`,
    );

    // 4. Verify requestId idempotency across restarted daemon and UI reload.
    const replay = await replayRequestOverWs(daemonPort, "Recover after crash");
    assert.equal(replay.deduplicated, true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await statusLocator(page, "Connected").waitFor({ state: "visible", timeout: 25_000 });
    await page
      .getByText("Alfred (complete): Recovered reply after SIGKILL.", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await ownerMessageCount(page), 2);
    process.stdout.write(`  ✔ [${profile.name}] requestId idempotency verified\n`);

    if (profile.name === "iphone") {
      // 4b. Attach a photo from the Chat composer: the device downscales it to JPEG, uploads it,
      // and the sent message shows it.
      await page.getByRole("button", { name: "Attach" }).click();
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("menuitem", { name: "Choose photo" }).click();
      const uploaded = page.waitForResponse(
        (response) =>
          response.url().includes("/auth/attachments?") && response.request().method() === "POST",
      );
      await (
        await chooser
      ).setFiles({ name: "e2e-photo.png", mimeType: "image/png", buffer: E2E_PHOTO });
      assert.equal((await uploaded).status(), 201);
      await page.getByRole("button", { name: "Remove e2e-photo.jpg" }).waitFor({
        state: "visible",
        timeout: 10_000,
      });
      await submitPromptInUi(page, "Here is a photo");
      await page
        .getByText("Owner (complete): Here is a photo (attached: e2e-photo.jpg)", { exact: true })
        .waitFor({ state: "visible", timeout: 15_000 });
      process.stdout.write(`  ✔ [${profile.name}] photo attached, sent and shown in the Thread\n`);
    }

    // 5. The Agent asks for an Approval; the Profile approves it in the inbox; the Tool runs.
    await submitPromptInUi(page, "[save-note] Buy stamps");
    const inboxEntry =
      profile.name === "desktop"
        ? page.getByRole("button", { name: "Approvals (1)" })
        : page.getByRole("button", { name: "Approvals: 1 waiting" });
    await inboxEntry.waitFor({ state: "visible", timeout: 15_000 });
    process.stdout.write(`  · [${profile.name}] Approvals entry shows the waiting call\n`);
    await inboxEntry.click();
    await page.getByText("Approvals inbox", { exact: true }).waitFor({ timeout: 10_000 });
    process.stdout.write(`  · [${profile.name}] inbox opened\n`);
    await page.getByText(/wants to: Save a note/).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Approve once", exact: true }).click();
    await page
      .getByText("Nothing is waiting for your Approval.")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByRole("button", { name: "Back to the Thread" }).click();
    await page
      .getByText("Alfred (complete): Tool result: Saved the note: Buy stamps", { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    process.stdout.write(
      `  ✔ [${profile.name}] Agent asked, approved in the Approvals inbox, Tool ran\n`,
    );

    // 6. The Owner allows Standing Approval for saving notes and grants its own on the
    // Permissions page; the Agent's next save runs without an Approval.
    if (profile.name === "desktop") {
      await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    } else {
      // The phone reaches Settings through the Navigation drawer.
      await page.getByRole("button", { name: "Navigation" }).click();
      await page.getByRole("button", { name: /^Settings/ }).click();
    }
    await page.getByRole("button", { name: /^Permissions/ }).click();
    const allowSwitch = page.getByRole("switch", {
      name: "Profiles may grant Standing Approval for Save a note",
    });
    await allowSwitch.click({ timeout: 15_000 });
    await page
      .getByRole("switch", {
        name: "Profiles may grant Standing Approval for Save a note",
        checked: true,
      })
      .waitFor({ timeout: 10_000 });
    await page.getByRole("switch", { name: "Your Standing Approval for Save a note" }).click();
    await page
      .getByRole("switch", { name: "Your Standing Approval for Save a note", checked: true })
      .waitFor({ timeout: 10_000 });
    process.stdout.write(
      `  · [${profile.name}] Standing Approval granted on the Permissions page\n`,
    );
    await page.getByRole("button", { name: "Back", exact: true }).click();
    if (profile.name === "desktop") {
      await page.getByRole("button", { name: "Alfred", exact: true }).click();
    }
    await submitPromptInUi(page, "[save-note] Buy stamps again");
    const savedTwice = page.getByText(
      "Alfred (complete): Tool result: Saved the note: Buy stamps",
      {
        exact: true,
      },
    );
    await savedTwice.nth(1).waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(
      await page.getByRole("button", { name: /^Approvals(:| \()/ }).count(),
      0,
      "The save asked for an Approval despite the Standing Approval",
    );
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    process.stdout.write(
      `  ✔ [${profile.name}] Standing Approval let the Agent's next save run unasked\n`,
    );
  } finally {
    await context.close();
    if (daemon1 !== undefined) {
      await daemon1.stopGracefully();
    }
    if (daemon2 !== undefined) {
      await daemon2.stopGracefully();
    }
    cleanupTempDir(tempDir);
  }
}

/** The Owner's pending Approvals, read from a fresh snapshot. */
async function pendingApprovalIds(port: number): Promise<string[]> {
  const signIn = await fetch(`http://127.0.0.1:${String(port)}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "fixture-owner", password: "synthetic-password" }),
  });
  const session = ProfileSessionSchema.parse(await signIn.json());
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  try {
    const snapshot = await new Promise<SnapshotMessage>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => {
        ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: session.token }));
      });
      ws.on("message", (data) => {
        const text = Array.isArray(data)
          ? Buffer.concat(data).toString("utf8")
          : Buffer.from(data as ArrayBuffer).toString("utf8");
        const message = parseDaemonMessage(JSON.parse(text));
        if (message.type === "snapshot") resolve(message);
      });
    });
    return (snapshot.thread.approvals ?? [])
      .filter((approval) => approval.status === "pending")
      .map((approval) => approval.id);
  } finally {
    ws.close();
  }
}

/**
 * The installed app opens with the daemon out of reach (issue #73): it loaded once from the
 * daemon's own origin, the daemon goes away, and a notification's `/approvals/<id>` link still
 * opens Alfred on "Not connected", then the Approval once the daemon is back.
 */
async function runOfflineLaunchScenario(browser: Browser): Promise<void> {
  process.stdout.write("\n▶ Running Playwright E2E (offline launch from a notification link)\n");
  const tempDir = makeTempDir("alfred-e2e-offline-");
  const daemonEnv = {
    ALFRED_E2E_SIGN_IN: "true",
    ALFRED_E2E_SQLITE_PATH: join(tempDir, "main.sqlite"),
    ALFRED_E2E_MODE: "auto",
    ALFRED_E2E_AUTO_REPLY: "Saved.",
    ALFRED_E2E_WEB_ROOT: WEB_BUILD_DIR,
  };
  let daemon: SpawnedDaemon | undefined;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    daemon = await spawnE2eDaemon(daemonEnv);
    const port = daemon.port;
    const origin = `http://127.0.0.1:${String(port)}`;

    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    const username = page.getByRole("textbox").filter({ visible: true }).first();
    await username.waitFor({ state: "visible", timeout: 25_000 });
    await username.click();
    await enterFlutterText(page.locator("input:focus"), "fixture-owner");
    await page.keyboard.press("Tab");
    await enterFlutterText(page.locator('input[type="password"]:focus'), "synthetic-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await statusLocator(page, "Connected").waitFor({ state: "visible", timeout: 25_000 });

    await submitPromptInUi(page, "[save-note] Buy stamps");
    await page
      .getByRole("button", { name: "Approvals: 1 waiting" })
      .waitFor({ state: "visible", timeout: 15_000 });
    const [approvalId] = await pendingApprovalIds(port);
    assert.ok(approvalId !== undefined, "Expected a pending Approval");

    // The app shell worker has taken over and kept the app's files.
    // Runs in the page (this package has no DOM types); evaluate awaits the result.
    const shellKept = `(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration?.active?.scriptURL.endsWith("/alfred_service_worker.js")) return false;
      const kept = await Promise.all(
        ["index.html", "main.dart.js", "flutter_bootstrap.js"].map((file) =>
          caches.match(new URL(file, location.origin).href, { ignoreSearch: true }),
        ),
      );
      return kept.every((response) => response !== undefined);
    })()`;
    const keptBy = Date.now() + 20_000;
    while ((await page.evaluate(shellKept)) !== true) {
      assert.ok(Date.now() < keptBy, "Alfred's service worker did not keep the app shell");
      await page.waitForTimeout(250);
    }
    process.stdout.write("  ✔ [offline] app shell kept by Alfred's service worker\n");

    await daemon.stopGracefully();
    daemon = undefined;
    await page.goto(`${origin}/approvals/${approvalId}`, { waitUntil: "domcontentloaded" });
    const deepLinkHistoryLength = await page.evaluate<number>("history.length");
    await page.getByText("Not connected", { exact: true }).waitFor({ timeout: 25_000 });
    process.stdout.write("  ✔ [offline] notification link opens Alfred on Not connected\n");
    assert.equal(
      await page.locator("#alfred-placeholder").count(),
      0,
      "The placeholder should be gone once Flutter has drawn",
    );

    daemon = await spawnE2eDaemon({ ...daemonEnv, ALFRED_DAEMON_PORT: String(port) });
    // The client retries every few seconds, then opens the linked Approval with its exact arguments.
    const approval = page.getByText(/wants to: Save a note/);
    await approval.waitFor({ timeout: 45_000 });
    assert.match(await approval.innerText(), /"text": "Buy stamps"/);
    assert.equal(await page.getByText("Not connected", { exact: true }).count(), 0);
    assert.equal(
      await page.evaluate("history.length"),
      deepLinkHistoryLength,
      "[offline] deep-link launch must not add browser history entries",
    );
    process.stdout.write("  ✔ [offline] the Approval opens on its own once the daemon is back\n");
  } finally {
    await context.close();
    if (daemon !== undefined) await daemon.stopGracefully();
    cleanupTempDir(tempDir);
  }
}

/** Playwright Web E2E: compiled Flutter Web app against a real spawned daemon, desktop and iPhone viewports. */
export async function runWebE2e(): Promise<void> {
  if (process.env.ALFRED_E2E_REBUILD === "1" || isWebBuildStale()) {
    process.stdout.write("Building Flutter Web bundle...\n");
    runFlutterBuild("web");
  }

  let webServer: StaticWebServer | undefined;
  let browser: Browser | undefined;

  try {
    webServer = await startStaticWebServer(WEB_BUILD_DIR);
    browser = await launchPlaywrightBrowser();

    for (const profile of VIEWPORTS) {
      await runViewportScenario(browser, webServer.port, profile);
    }
    await runOfflineLaunchScenario(browser);
    process.stdout.write("\n✔ Playwright Web E2E passed for all viewports.\n");
  } finally {
    if (browser !== undefined) {
      await browser.close();
    }
    if (webServer !== undefined) {
      await webServer.close();
    }
  }
}
