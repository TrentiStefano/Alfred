import type { ApprovalAnswer } from "./agent-runtime.ts";
import { ApprovalRefusal } from "./approvals.ts";
import type { ProfileAccess } from "./profiles.ts";

type Profiles = Pick<ProfileAccess, "store" | "runtimeFor">;

/** Wakes a parked call in the Harness of the Profile whose Agent made it. */
async function wake(profiles: Profiles, profileId: string, taskId: number, approvalId: string) {
  const runtime = await profiles.runtimeFor(profileId);
  await runtime.wakeApproval?.(taskId, approvalId);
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
  const claimed = approvals.claim(deciderId, answer, { passwordVerified });
  if (claimed.source !== "tool_call") return;
  await wake(profiles, claimed.profileId, claimed.taskId, claimed.approval.id);
}

/** setTimeout cannot wait longer than this; a later expiry is checked again after it. */
const MAX_WAIT_MS = 60 * 60 * 1000;

/** How long to wait before retrying after an Approval could not be expired. */
const RETRY_AFTER_FAILURE_MS = 60 * 1000;

/**
 * Expires each pending Approval when its 7 days are up, and tells its Agent: on start, for
 * everything that came due while the daemon was down, and then at each next expiry. An Approval
 * expires exactly once, because expiring is a recorded change that only a pending Approval can make.
 */
export function startApprovalExpiry(
  profiles: Profiles,
  onError: (error: unknown) => void = () => undefined,
): () => void {
  const { approvals } = profiles.store;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function sweep(): void {
    timer = undefined;
    if (stopped) return;
    let failed = true;
    try {
      const swept = approvals.expireDue(onError);
      for (const call of swept.woken) {
        void wake(profiles, call.profileId, call.taskId, call.approval.id).catch(onError);
      }
      failed = swept.failed > 0;
    } catch (error) {
      onError(error);
    }
    // An Approval that could not be expired stays due; try again later rather than at once.
    arm(failed ? RETRY_AFTER_FAILURE_MS : 0);
  }

  function arm(minimumWaitMs = 0): void {
    if (stopped || timer !== undefined) return;
    const next = approvals.nextExpiry();
    if (next === undefined) return;
    const wait = Math.max(next - approvals.now(), minimumWaitMs, 0);
    timer = setTimeout(sweep, Math.min(wait, MAX_WAIT_MS));
    timer.unref();
  }

  const unsubscribe = approvals.subscribeAll((approval) => {
    if (approval.status === "pending") arm();
  });
  sweep();
  return () => {
    stopped = true;
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
  };
}
