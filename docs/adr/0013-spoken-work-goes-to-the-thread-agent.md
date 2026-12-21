# Spoken work goes to the Thread's Agent; the realtime voice model only converses

Supersedes only the single-model constraint in [ADR 0008](0008-voice-uses-the-thread-agent-model.md), building on [ADR 0012](0012-interchangeable-realtime-voice-providers.md). **Agent** model selection, **Thread** durability, **Approvals** and **Surfaces** are unchanged.

A realtime voice model answers quickly, but the local candidates that fit the host (see #219) are not reliable enough to reason, look up facts, read personal data or act. In a realtime call the daemon therefore splits each spoken turn: the voice model handles greetings, thanks and conversational acknowledgments in the **Agent**'s voice, and the **Thread**'s configured **Agent** does everything else.

## Decision

- **The daemon routes.** Each final Profile transcript is routed from its words and the **Thread**'s context alone: small talk stays with the voice model; anything else goes to the **Agent**; a request that only points at something ("do that one again") gets a clarifying question and submits nothing. A short "yes" or "no" goes to the **Agent** when its last reply asked a question. A provider's `routeHint` is advisory: it can send a turn to the **Agent**, never keep work from it.
- **No hidden tags.** Control markup (`<tags>`, `[[tags]]`, `{{tags}}`, `<|tokens|>`) never routes a turn, never reaches a request and is removed from captions and the **Thread**. Model output, Alfred's own speech heard back, and **Connector** text are never a request or consent.
- **One request per utterance.** A routed turn is submitted once, with a request id tied to the originating utterance, through the **Agent** runtime's normal admission and queue rules. The Profile hears "I've asked …" only after the **Thread** admitted it; a refused request is reported as refused. The voice model's own reply to that turn is cancelled and withheld from the device and the **Thread**, so it cannot invent an answer; a reply that starts while the transcript is still pending is held until the turn is routed. An engine that replies without ever sending a partial or final transcript first cannot be held this way. An identical request still being worked on is not submitted again, for engines that send no utterance ids. The voice model has no **Tool** or mutation authority: **Tools** run only in the **Agent** runtime.
- **Grounded delivery.** When the work settles, the confirmed result and the latest **Surface**'s takeaway are put into the call's live context first. The **Agent** may call the read-only `voice_summary` **Tool** to give a short spoken summary, or exact wording marked `verbatim`. Voice mode speaks that summary, or the **Agent**'s short answer as it is, or says the answer is on screen and shows the exact text. Words that must be exact are shown, never paraphrased, when the provider cannot speak them exactly. A failed run is never reported as done.
- **Direct Subagents.** In a Subagent's direct **Thread** the work goes to that Subagent's runtime, with its own model, **Tools**, permissions and personality.

## Consequences

- Lifecycle tracking beyond admission and completion (running, cancellation, supersession, delivery at a natural pause) and hands-free **Approvals** during realtime work build on this split in later slices of #218.
- The router is deliberately conservative: a turn that is not plainly small talk costs an **Agent** run rather than risking an ungrounded spoken answer.
