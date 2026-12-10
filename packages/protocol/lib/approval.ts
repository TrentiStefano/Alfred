import { z } from "zod";
import { AttachmentRefSchema } from "./attachment.ts";
import { AgentIdSchema } from "./profile.ts";

/** Only `write` and `destructive` Tool calls wait for an Approval. */
export const ApprovalRiskSchema = z.enum(["write", "destructive"]);
export type ApprovalRisk = z.infer<typeof ApprovalRiskSchema>;

/**
 * `cancelled`: the work that asked was stopped before anyone answered, for example a Delegation whose
 * Main Agent turn the Profile stopped. Nothing waits for it any more.
 */
export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

/** SHA-256 hex of the Tool, arguments and Risk level that the Profile is shown. */
export const ApprovalDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const ApprovalNoteSchema = z.string().trim().min(1).max(500);

/** A parked Tool call waiting for, or answered by, an Approval. */
export const ApprovalSchema = z.strictObject({
  id: z.string().min(1),
  agentName: z.string().min(1),
  /** The requesting Agent, as listed by `GET /auth/agents`. */
  agentId: AgentIdSchema.exactOptional(),
  /** The Thread the call was made in. */
  threadId: z.string().min(1),
  /**
   * For a call a Subagent made while answering a delegated question: the Main Agent Thread that
   * delegated it. The Approval belongs inline there as well as in its delegated Thread.
   */
  delegatedFrom: z.string().min(1).exactOptional(),
  tool: z.string().min(1),
  toolLabel: z.string().min(1),
  risk: ApprovalRiskSchema,
  arguments: z.record(z.string(), z.json()),
  /**
   * The Attachments the call's arguments refer to, by id or Environment path. Their content hashes
   * are part of the digest, so a changed file can't be approved under an old digest.
   */
  attachments: z.array(AttachmentRefSchema).exactOptional(),
  digest: ApprovalDigestSchema,
  status: ApprovalStatusSchema,
  note: ApprovalNoteSchema.exactOptional(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /**
   * The username of the Profile whose Agent made the call, present only when an Owner rule routed
   * the Approval to someone else. Such an Approval belongs in the inbox, not in a Thread.
   */
  requestedBy: z.string().min(1).exactOptional(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ApprovalDecisionSchema = z.enum(["approve", "reject"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

/**
 * Client → daemon: answer an Approval exactly as it was shown, identified by its digest. Approving a
 * `destructive` call also carries the answering Profile's password. Approving a `write` call from the
 * answering Profile's own Agent may also grant its Standing Approval for the Tool (`allowFromNowOn`),
 * in the same step, where the Owner allows Standing Approval for the Tool.
 */
export const ApprovalDecisionMessageSchema = z.strictObject({
  type: z.literal("approval_decision"),
  requestId: z.string().min(1),
  approvalId: z.string().min(1),
  decision: ApprovalDecisionSchema,
  digest: ApprovalDigestSchema,
  note: ApprovalNoteSchema.exactOptional(),
  password: z.string().min(1).max(256).exactOptional(),
  allowFromNowOn: z.boolean().exactOptional(),
});
export type ApprovalDecisionMessage = z.infer<typeof ApprovalDecisionMessageSchema>;

/** Daemon → client: an Approval was created or changed status. */
export const DeltaApprovalEventSchema = z.strictObject({
  kind: z.literal("approval"),
  approval: ApprovalSchema,
});
export type DeltaApprovalEvent = z.infer<typeof DeltaApprovalEventSchema>;
