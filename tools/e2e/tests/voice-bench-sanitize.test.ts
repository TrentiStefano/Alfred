import { describe, expect, it } from "vitest";
import { sanitizeEvidence } from "../index.ts";

const host = { userName: "jdoe", machineName: "WORKSTATION-7" };

describe("sanitizeEvidence", () => {
  it("replaces home folders and the machine name in Windows, WSL and Linux paths", () => {
    const log = [
      String.raw`loaded C:\Users\jdoe\voice\model.gguf on WORKSTATION-7`,
      "venv /home/jdoe/voice/.venv, cache /mnt/c/Users/jdoe/.cache",
      "workstation-7 ready",
    ].join("\n");
    expect(sanitizeEvidence(log, host)).toBe(
      [
        String.raw`loaded <home>\voice\model.gguf on <host>`,
        "venv <home>/voice/.venv, cache <home>/.cache",
        "<host> ready",
      ].join("\n"),
    );
  });

  it("redacts device IDs, network addresses, emails, tokens and the bare user name", () => {
    const log = [
      "GPU 0: Example GPU (UUID: GPU-11111111-2222-3333-4444-555555555555)",
      "listening on 127.0.0.1:8000, peer 192.168.1.20 and 2001:db8::7, loopback ::1",
      "owner jdoe <jdoe@example.com> token hf_AbCdEfGhIjKlMnOpQrStUv",
    ].join("\n");
    expect(sanitizeEvidence(log, host)).toBe(
      [
        "GPU 0: Example GPU (UUID: <gpu-uuid>)",
        "listening on 127.0.0.1:8000, peer <ip> and <ip>, loopback ::1",
        "owner <user> <<email>> token <token>",
      ].join("\n"),
    );
  });
});
