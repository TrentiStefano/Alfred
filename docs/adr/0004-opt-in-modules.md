# Alfred can own data for opt-in Modules

Alfred's first opt-in Module owns Shopping Lists and exposes them through a Page and Agent Tools. People can use the shared list and create private lists on a fresh self-hosted setup without provisioning a separate application. Existing external Systems of record keep ownership of their data and are reached through Connectors.

The Owner enables the Module and grants Profiles view or edit access. Authorized Profiles can pin the Page, including from an Agent's suggestion. The Page and Agent Tools use the same Profile access rules and list data, with live updates. An interactive Thread preview lets a person adjust a proposed batch before submitting it under the active Approval policy.

Each Profile can create and edit private lists independently of their access to the shared list. When a request could refer to multiple lists, the Agent asks the person to choose with an A2UI picker in the Thread. The picker offers only lists the active Profile can edit. Choosing a list selects the destination for the proposed change, which then follows that list's Approval policy.

A Profile with write access can edit directly. Agent write and destructive Tools require explicit Approval by default. The Owner can enable automatic routine Shopping List edits or allow scoped Standing Approvals, and a Profile can still request review. An Owner rule requiring explicit Approval takes precedence over any automatic permission.
