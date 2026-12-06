# Alfred owns Risk levels and derives them from a call's arguments

Alfred assigns every Tool call's Risk level from its own Connector configuration, never from the System of record. One MCP Tool can carry very different consequences depending on its arguments. For example, Home Assistant's `HassTurnOn`/`HassTurnOff` can switch a light or unlock a door, and Paperless `bulk_edit_documents` changes with its `method`. So a Connector declares a worst-case Risk level per Tool plus argument rules that can lower it for known-safe targets. A call that no rule resolves gets the worst case. A Tool that has no entry in the configuration is `destructive` and flagged as unclassified.

We chose this over trusting MCP tool annotations (`readOnlyHint` / `destructiveHint`). Only Home Assistant emits them, and a server upgrade could silently relax them. Annotations only pre-fill the suggested level when the Owner adds a Connector. We also rejected hiding unclassified Tools, because a server upgrade would then make capabilities disappear without explanation.

## Consequences

- The Owner sets each Tool's baseline and may lower or raise it. A Profile may only raise it for its own calls, and the stricter level applies. Every change is recorded.
- A `destructive` call always needs explicit Approval. No Standing Approval covers it, so argument rules are what make Standing Approvals useful for Tools like `HassTurnOn`.
- Risk level and Standing Approval coverage are evaluated when the call runs, so a reclassification or revocation affects the next call.
