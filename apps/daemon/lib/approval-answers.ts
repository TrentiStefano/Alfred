import type { ApprovalAnswer } from "./agent-runtime.ts";
import { ApprovalRefusal, type ClaimedAnswer } from "./approvals.ts";
import type { ProfileAccess } from "./profiles.ts";
import { startDueTimer } from "./due-timer.ts";

type Profiles = Pick<ProfileAccess, "store" | "runtimeFor">;

/** Wakes a parked call in the Harness of the Agent that made it. */
async function wake(profiles: Profiles, call: ClaimedAnswer) {
  const runtime = await profiles.runtimeFor(call.profileId, call.agentId);
  await runtime.wakeApproval?.(call.taskId, call.approval.id);
}

/**
 * Records `deciderId`'s answer to an Approval and wakes the call it unblocks. The decider may be the
 * Owner answering another Profile's call, so the wake goes to the caller's Harness. Approving a
 * `destructive` call needs the decider's password in the same answer; a missing or wrong one leaves
 * the Approval pending.
 */
export async function answerApproval(
  profiles: Profiles,
  deciderId: string,
  answer: ApprovalAnswer,
): Promise<void> {
  const { approvals } = profiles.store;
  const waiting = approvals.pendingFor(deciderId, answer.approvalId);
  let passwordVerified = false;
  if (waiting?.risk === "destructive" && answer.decision === "approve") {
    if (answer.password === undefined) throw new ApprovalRefusal("approval_password_required");
    passwordVerified = await profiles.store.verifyPassword(deciderId, answer.password);
    if (!passwordVerified) throw new ApprovalRefusal("approval_password_rejected");
  }
  // The answer is recorded first and atomically: the gate obeys the record, so a crash before the
  // wake below still resolves the call correctly when Pi Durable reruns the gate.
  const claimed = approvals.claim(deciderId, answer, {
    passwordVerified,
    ...(answer.channel === undefined ? {} : { channel: answer.channel }),
  });
  if (claimed.source !== "tool_call") return;
  await wake(profiles, claimed);
}

/**
 * Wakes each Shopping List batch call that waits for its Approval once that Approval is settled.
 * Expires each pending Approval when its 7 days are up, and tells its Agent: on start, for
 * everything that came due while the daemon was down, and then at each next expiry. An Approval
 * expires exactly once, because expiring is a recorded change that only a pending Approval can make.
 */
export function startApprovalExpiry(
  profiles: Profiles,
  onError: (error: unknown) => void = () => undefined,
): () => void {
  const { approvals } = profiles.store;
  const timer = startDueTimer({
    next: () => approvals.nextExpiry(),
    now: () => approvals.now(),
    onError,
    run: () => {
      const swept = approvals.expireDue(onError);
      for (const call of swept.woken) {
        void wake(profiles, call).catch(onError);
      }
      return swept.failed > 0;
    },
  });
  const unsubscribe = approvals.subscribeAll((approval) => {
    if (approval.status === "pending") timer.arm();
  });
  const unsubscribeBatches = approvals.subscribeParkedBatches((call) => {
    void wake(profiles, call).catch(onError);
  });
  return () => {
    timer.stop();
    unsubscribe();
    unsubscribeBatches();
  };
}
