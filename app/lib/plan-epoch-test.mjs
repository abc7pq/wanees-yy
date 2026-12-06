// Plan-epoch guard: a create only commits against the epoch it observed; a cancel claims
// the same epoch, so an in-flight create deterministically aborts (claim refused).
import assert from "node:assert/strict";
import { claimPlanEpoch, PlanChangedError } from "./plan-epoch.ts";

const store = (generations = new Map([["s1", 0]])) => ({
  visitorSession: {
    updateMany: async (args) => {
      const current = generations.get(args.where.id);
      if (current === undefined) return { count: 0 };
      if (args.where.planGeneration !== undefined && args.where.planGeneration !== current) return { count: 0 };
      generations.set(args.where.id, current + args.data.planGeneration.increment);
      return { count: 1 };
    },
  },
});

// A create against the observed epoch claims it and moves the epoch forward.
{
  const generations = new Map([["s1", 0]]);
  assert.equal(await claimPlanEpoch(store(generations), "s1", 0), true);
  assert.equal(generations.get("s1"), 1);
}

// A create that observed a stale epoch (a cancel or another transition bumped it) is refused
// deterministically, and the refusal must not move the epoch.
{
  const generations = new Map([["s1", 3]]);
  assert.equal(await claimPlanEpoch(store(generations), "s1", 2), false);
  assert.equal(generations.get("s1"), 3, "a refused claim must not move the epoch");
  assert.ok(PlanChangedError.prototype instanceof Error);
}

// A later deliberate build reads the new epoch and still succeeds: cancel invalidates
// the past, not the future.
{
  const generations = new Map([["s1", 1]]);
  assert.equal(await claimPlanEpoch(store(generations), "s1", 1), true, "a fresh claim succeeds after a cancel");
}

// A vanished session is a refused claim, never a silent success.
{
  assert.equal(await claimPlanEpoch(store(new Map()), "gone", 0), false);
}

console.log("plan-epoch tests passed");
