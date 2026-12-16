# General-purpose generative UI uses a declarative native A2UI Surface catalog

Alfred previously rendered A2UI v1.0 surfaces only for Shopping List drafts and list pickers ([ADR 0004](0004-opt-in-modules.md)). To let any **Agent** build rich interactive interfaces (tables, charts, forms, calculators, dashboards, checklists) across **Threads** and **Triggers**, Alfred generalizes **Surfaces** using an extended declarative A2UI v1.0 catalog rendered natively in Flutter rather than an HTML/CSS/JS iframe or WebView sandbox.

We chose a declarative native catalog over arbitrary HTML/JS because Alfred ships both a Desktop app and an iPhone Web PWA ([ADR 0002](0002-flutter-client.md)) with per-Profile custom themes (`AlfredTokens`). Native rendering inherits the active theme automatically, avoids WebView/CSP/offline divergence, and eliminates arbitrary script execution when a Surface is built from untrusted Connector data.

## Consequences

- Every **Agent** (Main Agent, Subagents, and Trigger runs) gets a `read`-level `ui_render` / `ui_update` Tool to create or update a **Surface** in-place by `surfaceId` inside its **Thread**, stored durably and synced across all devices of the **Profile**.
- **Surfaces** render inline in the **Thread** by default and can be expanded into a side-by-side panel on Desktop or a full-screen sheet on iPhone.
- Actions triggered by explicit Profile taps distinguish between exploration/read actions (no **Approval**) and declared `write` actions (where the button/control visibly declares the target action and parameters so the tap itself counts as explicit consent without a second **Approval** popup). **`destructive`** calls and any undeclared `write` calls still require explicit **Approval** ([ADR 0006](0006-alfred-owned-argument-aware-risk-levels.md)).
- The existing Shopping List A2UI renderer in the client unifies onto the general **Surface** engine while keeping `/auth/shopping-list/*` APIs and rules unchanged.
