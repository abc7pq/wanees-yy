/**
 * Plan epoch: the single linearization point for a session's plan state (V9.5).
 *
 * Every plan transition commits in a transaction that writes the session's
 * `planGeneration`. Creates claim the epoch they observed when the request
 * started; a cancellation bumps the epoch unconditionally. Postgres serializes
 * the concurrent writes on the session row, so a starter plan that commits
 * after a cancellation deterministically aborts (PLAN_CHANGED) instead of
 * reviving the visit the visitor already cancelled.
 */

/** Minimal structural type: prisma's transaction client satisfies it, tests fake it. */
export type PlanEpochStore = {
  visitorSession: {
    updateMany: (args: {
      where: { id: string; planGeneration?: number };
      data: { planGeneration: { increment: number } };
    }) => Promise<{ count: number }>;
  };
};

export class PlanChangedError extends Error {
  constructor() {
    super("plan changed during this request");
    this.name = "PlanChangedError";
  }
}

/**
 * Claim the right to create a plan inside the caller's transaction: succeeds only
 * when the epoch still equals the one observed at request start. A cancellation
 * (or any other transition) that committed meanwhile makes this return false.
 */
export async function claimPlanEpoch(store: PlanEpochStore, sessionId: string, observedGeneration: number): Promise<boolean> {
  const claimed = await store.visitorSession.updateMany({
    where: { id: sessionId, planGeneration: observedGeneration },
    data: { planGeneration: { increment: 1 } },
  });
  return claimed.count === 1;
}
