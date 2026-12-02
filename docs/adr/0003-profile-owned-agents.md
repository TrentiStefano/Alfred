# Local Profiles own their Agents

Each person signs in to the self-hosted Alfred daemon with a local username and password. Each Profile owns a separate set of Agents, including its Main Agent, so people can customize their Agents independently while working with shared Systems of record where they have access. The Owner administers permissions and can manage other Profiles' Agents.

This keeps per-Agent isolation from [ADR 0001](0001-agent-environments.md) and gives every device the same identity and access rules. Device-local profiles would leave the daemon without a shared identity across desktop and iPhone. A common Agent roster would couple one person's Agent customization to everyone else's.

Sharing an Agent creates an independently editable copy with the recipient's access. Its original Threads and credentials stay with the source Profile. The Owner can manage Agent configuration without access to the Profile's Thread history through Alfred. The Owner creates local Profiles and handles resets. New Profiles choose their own password after signing in with a temporary one.

Initial setup on the daemon host creates the Owner Profile and assigns the existing Main Agent and Thread history to it. Each later Profile starts with its own Main Agent. A client can restore its signed-in Profile after an app restart. Switching Profiles requires the destination Profile's password, and signing out clears the departing Profile's visible Thread and Page state.
