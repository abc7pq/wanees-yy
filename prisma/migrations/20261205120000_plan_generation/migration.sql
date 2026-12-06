-- V9.5 plan epoch: a session-level generation counter. Every plan transition bumps it;
-- a create that observed an older epoch aborts (PLAN_CHANGED), so a plan built while the
-- visitor cancels can never revive the visit.
ALTER TABLE "VisitorSession" ADD COLUMN "planGeneration" INTEGER NOT NULL DEFAULT 0;
