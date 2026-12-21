# Alfred

A self-hosted personal assistant that acts on behalf of the people it serves across their systems of record, subject to their access and Approval rules.

## Language

### Who acts

**Owner**:
The person who administers Alfred, grants access and control permissions, and can manage other **Profiles**' **Agents**.
_Avoid_: user, admin

**Profile**:
A person's identity in Alfred, with their own **Agents**, private **Threads**, and permission to access **Systems of record** and grant **Approvals**.
_Avoid_: device profile, local preferences

**Agent**:
A named assistant belonging to one **Profile**, with its own instructions, model choice, allowed **Connectors**, and secrets.
_Avoid_: bot, persona, assistant

**Main Agent**:
A **Profile**'s default **Agent**, named "Alfred" unless renamed. It knows the role and capabilities of the Profile's **Subagents**, answers directly, and delegates when a **Subagent** knows better.
_Avoid_: chief, supervisor, router, orchestrator

**Subagent**:
An **Agent** other than the **Profile**'s **Main Agent**, responsible for a specific topic and available for direct conversation.
_Avoid_: specialist, worker, employee, child agent

**Delegation**:
The **Main Agent** asking a **Subagent** a question and using the answer in its own reply.
_Avoid_: routing, dispatch

**Handoff**:
A person moving a topic from the **Main Agent** to a **Subagent** and continuing with that Subagent directly.
_Avoid_: transfer, redirect

**Thread**:
One durable conversation inside a single **Agent**, such as a **Profile**'s conversation, a **Briefing** run, or a run started by a **Trigger**.
_Avoid_: conversation, session, chat

**Environment**:
The isolated boundary an Agent runs in, holding that Agent's secrets and data so no other Agent can reach them.
_Avoid_: sandbox, workspace, container

### Client

**Agent avatar**:
The selectable Susuwatari illustration and color that represent an **Agent** in the client.

**Page**:
A destination in Alfred's sidebar for a built-in feature, a custom view, or a connected web app. An **Agent** can propose a Page for a person to pin to their **Profile**.
_Avoid_: addon, plugin

**Module**:
An optional Alfred feature that can provide a **Page**, **Tools**, and the data those capabilities share.

**Modules panel**:
A side panel on the phone showing a grid of cards for each **Module** with a **Page** that the **Profile** can open.

**Chat composer**:
The floating card at the bottom of a **Thread** where a person writes, dictates, or attaches what they send to the **Agent**.
_Avoid_: input box, message box, text field

**Attachment**:
A photo or file that a person or an **Agent** adds to a **Thread**. It is kept in its **Profile**'s store after the **Thread** is gone, and only that **Profile** and its **Agents** can see it.
_Avoid_: upload, media, document

**Dictation**:
Speech transcribed as an editable draft for a **Thread**.

**Voice mode**:
A continuous foreground call in an interactive **Thread** where speech and full-duplex audio stream through the host, the Profile can overlap or interrupt aloud or by tap, confirmed heard positions and live **Surfaces** sync across devices, and typed follow-ups resume the same **Thread**, **Agent**, and **Approval** rules.

**Surface**:
An interactive A2UI interface that an **Agent** renders inside a **Thread** (inline or expanded) and keeps updated across the **Profile**'s devices.
_Avoid_: canvas, widget, artifact

**Surface view**:
What one device shows of a **Surface** during a call: the tab, the order of the visible items, filters, sort and selection. It is local to that device and call, never part of the **Surface**, and lets "the second one" mean what the Profile could see.
_Avoid_: layout, local state

### Data and integrations

**Shopping List**:
A list of items to buy that people and their **Agents** can update with the appropriate access. It can be shared or private to one **Profile**.

**System of record**:
A self-hosted application that owns a slice of personal or shared data, such as documents or calendars. Alfred reads and changes the data where it lives.
_Avoid_: backend, service, data store

**Connector**:
Alfred's integration with exactly one System of record, regardless of how it is wired (MCP server or native code).
_Avoid_: plugin, integration, adapter

**Tool**:
One action a **Connector** or **Module** exposes to an **Agent**, always carrying a **Risk level**.
_Avoid_: function, command, capability

**Risk level**:
The consequence Alfred assigns to a Tool call: `read` (observes only), `write` (changes data), or `destructive` (changes data in a way that is hard or impossible to undo). Alfred decides it from the Tool and the call's arguments, never from the System of record alone. When the consequence of a call is uncertain, it gets the Tool's worst case. A Tool nobody has classified is `destructive`. The **Owner** sets each Tool's baseline, and a **Profile** can make it stricter for its own calls. The stricter of the two always applies.
_Avoid_: permission, scope

**Trigger**:
Work a **Profile** sets up for one of its **Agents** to start without anyone asking: on a schedule, on an event from a **Connector**, or on an event in Alfred itself such as a new **Attachment**. Each Trigger has its own **Thread**, where its runs go.
_Avoid_: hook, job, automation, routine

**Missed run**:
A **Trigger**'s scheduled time that passed more than 6 hours ago while Alfred was off. It does not run on its own: the **Profile** is told, and its **Thread** asks "Run now" or "Skip". Unanswered, it counts as skipped at the Trigger's next scheduled time. A scheduled time that comes while the Trigger's previous run is still going is skipped too.

**Follow-up**:
A one-time continuation an **Agent** schedules in its own **Thread**, such as a reminder for tomorrow. It needs no **Approval**; what the Agent does when it continues is gated as usual.
_Avoid_: reminder, commitment, callback

### Human in the loop

**Approval**:
A `write` or `destructive` **Tool** call, or a **Module** change such as a **Shopping List** batch, that has been parked until a person with the required authority accepts or rejects it exactly as shown. Each **Profile** answers its Approvals in one inbox. It goes to the **Profile** whose **Agent** made the call, and to the **Owner** only when an Owner rule requires it. An unanswered Approval expires and counts as rejected. An Approval whose work was stopped, such as a Delegation the **Profile** stopped, is cancelled and leaves the inbox.
_Avoid_: confirmation, permission request

**Standing Approval**:
A scoped **Approval** granted in advance so matching **Tool** calls can run automatically. The **Owner** decides where a **Profile** may grant Standing Approval and where a change needs the Owner's explicit Approval. It covers one **Tool** for one **Profile**, optionally limited to one **Agent** and to argument conditions, and covers unattended runs (those a **Trigger** or **Follow-up** started) only when it says so. It never covers a `destructive` call. It lasts until it is revoked or reaches an optional expiry. Every call it lets through stays attributable to it, even after it is revoked.
_Avoid_: whitelist, auto-approve, rule

**Uncertain call**:
A gated **Tool** call that a restart cut off after it started, so whether its change happened is unknown. Its **Thread** shows it, and the same call made again always waits for a fresh **Approval**, even when a **Standing Approval** covers it. The **Profile** answering that Approval settles it.
_Avoid_: unknown outcome, failed call, retry

**Briefing**:
A **Trigger** that pushes its reply to the **Profile**'s phone, such as a morning summary of the calendar, to-dos and new documents.
_Avoid_: report, summary, digest
