# Spoken Approvals in Voice mode

In existing ASR + TTS **Voice mode**, an authorized **Profile** can hear a pending **Approval** read back and decide it once by voice in **Italian** or **English** (`Approve` / `Reject` or `Approva` / `Rifiuta`) without a second tap, while keeping touch controls available at all times.

## Consent channel semantics

When a single eligible `write` Approval is waiting in the foreground **Thread** during an active, unmuted Voice mode session:

1. **Ordinary dialogue pauses** and the daemon (`POST /voice/approval/prompt`) reads back the exact pending **Agent**, action (`toolLabel`), target/material parameters, and available choices (`Approve` or `Reject` / `Approva` or `Rifiuta`).
2. **Decision window**: After readback completes, a short, visibly indicated decision window opens (`POST /voice/approval/decide`). Only a **final** ASR utterance (`isFinal: true`, `source: "asr_final"`) carrying an explicit decision (`approve`, `yes approve it`, `approva`, `sì approva`, `reject`, `no reject`, `rifiuta`, `nega`) resolves the Approval—executing at most once via `answerApproval` (`approvalId` + exact `digest` + authenticated foreground `Profile` + `Thread` + `voiceSessionId`).
3. **Strict refusals**: Partial transcripts, ambient playback or prompt echo, Agent reply text, ambiguous phrases, unrelated affirmations (`"yes"`, `"sì"` alone), stale/expired windows, changed digests, replays, and simultaneous tap/voice races never produce a second or unintended decision.
4. **Remembering a scoped action rule by voice (#223)**: When `policy.canRemember` permits it (`write` Risk level, Standing Approval allowed by Owner, not `ownerExplicit`, not cross-Profile), a Profile can speak `"Approve it and don't ask me again for this action"` / `"Approva e non chiedere più per questa azione"`. Alfred atomically executes the Approval and saves a tight scoped Standing Approval (`Profile`, `Agent`, `Tool`, stable target, material conditions; excluding other Agents, Profiles, targets, and unattended Trigger/Follow-up runs), reads back the saved scope, and records `channel: "voice"` in audit history. Overbroad/unclear scope (`"all tools"`, `"everything"`, `"triggers"`) or forbidden rules (`!standingAllowed`, `ownerExplicit`) refuse cleanly (`remember_scope_unclear` / `remember_forbidden`) and offer the one-time `"Approve once"` choice without half-executing.
5. **Inspecting, revoking, and resetting rules by voice (#223)**: During idle Voice mode (`POST /voice/approval/rules`), a Profile can ask `"What is allowed?"` / `"Cosa è permesso?"`, revoke or restore default (`"Revoke rule for …"`, `"Restore default for …"`), or require a fresh decision (`"Always ask for …"` / `"Chiedi sempre per …"`). Ambiguous targets clarify without modifying any rule; unauthorized cross-Profile or standing-enablement attempts refuse without altering rules or writing audit entries.
6. **Multiple pending Approvals**: When more than one Approval waits in the foreground Thread, spoken decisions are refused until the Profile disambiguates via the touch cards.

## Shared-room exposure limitation

A microphone is **not** proof of identity: Alfred does not perform voice biometrics or speaker verification. Anyone within earshot of an active, unmuted Voice mode session during an open decision window could speak `"approve"` or `"approva"` for an eligible `write` action.

Mitigations:

- Decision windows are short-lived and visibly indicated on screen, preceded by a full readback of the action and its parameters.
- Capture stays closed while prompt audio plays and whenever the session is muted; tapping **Mute** immediately stops capture and blocks spoken decisions.
- The **Owner** can disallow spoken consent per Tool (`GET` / `POST /voice/approval/policy`, `voiceAllowed: false`), forcing touch-only approval for sensitive actions.

## Password capture stop rule

Whenever password entry is required—for any `destructive` **Risk level** Approval or an Owner-password rule—ordinary dialogue is immediately cancelled and microphone capture stops completely:

- Alfred **never** opens capture for spoken credentials and **never** accepts a `password` field on spoken approval endpoints.
- Touch controls remain visible so the Profile can enter their password safely on screen.
- Voice dialogue resumes only after the password-gated Approval is resolved and the session is unmuted and safe.

## Owner restrictions

- **Owner-only rules** (`ownerExplicit`), **Risk level** escalations, and per-action `voiceAllowed` overrides are re-evaluated by the daemon on both prompt creation and commit (`outdatedBy` / `route` / `pendingFor`).
- A non-Owner Profile cannot speak an approval for an action routed to the Owner (`owner_only`), nor toggle `voiceAllowed` policy (`rule_owner_only`).
- Approvals routed to the Owner's inbox from another Profile (`requestedBy`) are answered in the inbox by touch, never through another Thread's foreground Voice mode.
- Read-only Threads (`delegated` and `trigger`) do not allow Voice mode or spoken decisions.

## During a realtime call (#229)

A realtime call decides Approvals through the same consent path as classic **Voice mode**: the same eligibility checks, decision window, refusals, remembering rules and Owner restrictions. The daemon runs it in the call itself, so nothing switches modes and the **Agent**'s pending result is not lost.

1. When the **Agent**'s work waits for an **Approval**, the decision is offered at the next natural pause, before any waiting result. Alfred reads the pending call back exactly, through the engine's verbatim speech, and only then opens the decision window (`approval_window` frames: `reading`, `open`, `closed`, `unavailable`).
2. While the decision is read back or open, ordinary dialogue waits. The voice model's reply is withheld, waiting results and recaps are held, and spoken references to a **Surface** are not resolved. Every final transcript goes to the decision alone (`route: "decision"`). Words spoken over the read-back decide nothing.
3. "Approve", "Reject", and "Approve and don't ask again" in one utterance decide it with no tap (`approval_decision` frame). The call runs once, and a remembered rule covers the next matching call. An unclear answer ("sure") is asked again while the window stays open.
4. "Stop talking" stops playback, not the decision. "Cancel that" cancels the work, and with it the pending **Approval**. "End the call" ends the call; the **Approval** stays pending in the **Thread**.
5. A tap on any device, a change to the pending call, expiry, mute or a safety stop closes the window. A muted microphone is never reopened for a decision.
6. A `destructive` or password-bound call never opens a window: capture stops with a `password_required` safety stop, and the password is entered on screen.
7. After "Stop talking", nothing is read back until the Profile speaks again: the decision waits on screen. An engine that cannot speak exact words has no hands-free decisions; the **Approval** is announced and decided by touch.

Limits: a read-back counts as heard once the engine accepted it, not once the device finished playing it, so the decision window (20 s) starts while the read-back may still be playing. The prompt echo check refuses the read-back heard back. Only the first of several pending **Approvals** is offered, and with more than one waiting, the existing `multiple_pending` refusal asks the Profile to tap.
