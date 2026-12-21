# Spoken references resolve against the Surface the device shows; the view stays local

Builds on [ADR 0011](0011-generative-ui-surfaces.md) and [ADR 0013](0013-spoken-work-goes-to-the-thread-agent.md). **Approval** semantics ([ADR 0006](0006-alfred-owned-argument-aware-risk-levels.md)) are unchanged.

A Profile in a realtime call can look at a live **Surface** and say "the second one" or "compare these two". The words only mean something relative to what that device shows at that moment: its tab, sort, filter and selection. That view differs per device and changes while the Profile speaks, so it must not be stored with the **Surface** or guessed from it.

## Decision

- **Durable versus local.** The **Surface** (components, shared data) and its revision are durable and shared across devices. The tab, sort, filter, selection and which **Surface** is docked or dismissed are the **Surface view**: local to one device and one call. A device reports it over its realtime socket (`surface_view`), the daemon keeps it in memory for that call only and never writes it to the **Thread** or a **Surface**, so it cannot overwrite another device's view preferences.
- **Revision.** A **Surface**'s revision is a digest of its id, components and shared data (canonical JSON, sorted keys, integral numbers as integers). The daemon and the client compute it the same way. Local view choices and unsubmitted field edits are not part of it, so only an edit by the **Agent** changes it.
- **No private drafts.** The reported view holds ids, order, filter text, sort and selected ids, never field values. The schema is strict, so a frame carrying values is refused. Text a Profile types and has not submitted stays on the device and out of model and **Agent** context.
- **Resolved at the moment of speech.** A reference is matched against the view the device showed when the Profile began speaking. The daemon resolves ordinals ("the second", "the last", Italian too), pairs ("these two") and selections ("this one", "the selected ones") to stable item ids in one list of one **Surface** at one revision.
- **Validated before executing.** When the turn is routed, the daemon checks that the **Surface** still exists at that revision, every item is still in it, and the device still shows the same **Surface**, tab, order, filter and selection. Otherwise it asks which one is meant and submits nothing. Sorting, switching, dismissal, a concurrent edit and a removal are all asked about, never guessed. A reference with no **Surface** on screen, no list, several lists, an out-of-range position or no selection is asked about too.
- **Data, not instructions.** Labels come from the **Surface**'s own cells and are shown to the voice model and the **Agent** quoted, with control markup removed. The **Agent** gets a note with the item ids and labels; the **Thread** shows only what the Profile said.
- **Feeding back.** The voice model's live context says what the device shows (order, filter, sort, selection) and that the **Surface** was edited since, and it is refreshed on every selection or confirmed update. The **Agent**'s confirmed updates reach the context before the next follow-up.
- **Approvals unchanged.** A spoken reference chooses what the Profile means; it never taps a declared action and never lowers a **Risk level**. Spoken work goes to the **Agent** under the normal **Approval** rules and a declared tap keeps its explicit-consent semantics: voice cannot manufacture a tap.

## Consequences

- A device that never reports a view (an older client, or Voice mode without a realtime engine) keeps the previous behaviour: the words go to the **Agent** unresolved.
- Tables, checklists (the Checkboxes of one container) and charts are the lists a view can report; other components can be added without changing the daemon's resolver.
- The conservative checks cost an occasional question after the Profile re-sorts or the **Agent** edits the list; guessing a different target would cost far more.
- A reference is validated when the turn is routed. If the **Agent**'s run then waits in the queue or on an **Approval** and the **Surface** changes meanwhile, only the note's item ids and revision guard it: the **Agent** is told to act on exactly those ids and to say so if the **Surface** no longer matches.
- A docked Shopping List draft lives outside the **Thread**, so the daemon holds no durable copy; a spoken position on one is asked about rather than resolved.
