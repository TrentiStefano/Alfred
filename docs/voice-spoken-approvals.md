# Spoken Approvals in Voice mode

In existing ASR + TTS **Voice mode**, an authorized **Profile** can hear a pending **Approval** read back and decide it once by voice in **Italian** or **English** (`Approve` / `Reject` or `Approva` / `Rifiuta`) without a second tap, while keeping touch controls available at all times.

## Consent channel semantics

When a single eligible `write` Approval is waiting in the foreground **Thread** during an active, unmuted Voice mode session:

1. **Ordinary dialogue pauses** and the daemon (`POST /voice/approval/prompt`) reads back the exact pending **Agent**, action (`toolLabel`), target/material parameters, and available choices (`Approve` or `Reject` / `Approva` or `Rifiuta`).
2. **Decision window**: After readback completes, a short, visibly indicated decision window opens (`POST /voice/approval/decide`). Only a **final** ASR utterance (`isFinal: true`, `source: "asr_final"`) carrying an explicit decision (`approve`, `yes approve it`, `approva`, `sì approva`, `reject`, `no reject`, `rifiuta`, `nega`) resolves the Approval—executing at most once via `answerApproval` (`approvalId` + exact `digest` + authenticated foreground `Profile` + `Thread` + `voiceSessionId`).
3. **Strict refusals**: Partial transcripts, ambient playback or prompt echo, Agent reply text, ambiguous phrases, unrelated affirmations (`"yes"`, `"sì"` alone), stale/expired windows, changed digests, replays, and simultaneous tap/voice races never produce a second or unintended decision. Combined _"approve and remember"_ utterances are refused with clarification rather than silently downgraded to a one-time approval.
4. **Multiple pending Approvals**: When more than one Approval waits in the foreground Thread, spoken decisions are refused until the Profile disambiguates via the touch cards.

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
