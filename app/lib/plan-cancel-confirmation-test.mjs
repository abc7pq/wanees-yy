import assert from "node:assert/strict";
import { resolveCancelConfirmation } from "./plan-cancel-confirmation.ts";

const now = new Date("2026-12-05T12:00:00.000Z");
const pending = { itineraryId: "route-a", surfaceId: "wanees_confirmation_1", askedAt: "2026-12-05T11:59:30.000Z" };
const action = (name, surfaceId = pending.surfaceId, sourceComponentId = name === "confirm_cancel_plan" ? "cancel_yes" : "cancel_no") => ({ name, surfaceId, sourceComponentId });

assert.equal(resolveCancelConfirmation(pending, "route-a", action("confirm_cancel_plan"), null, now), "confirm");
assert.equal(resolveCancelConfirmation(pending, "route-a", action("keep_plan"), null, now), "keep");
assert.equal(resolveCancelConfirmation(pending, "route-a", null, "نعم", now), "confirm");
assert.equal(resolveCancelConfirmation(pending, "route-a", null, "yes", now), "confirm");
assert.equal(resolveCancelConfirmation(pending, "route-a", null, "لا", now), "keep");
assert.equal(resolveCancelConfirmation(pending, "route-a", null, "no", now), "keep");
for (const [label, candidate, route, click, spoken, time] of [
  ["no question", null, "route-a", action("confirm_cancel_plan"), null, now],
  ["wrong route", pending, "route-b", action("confirm_cancel_plan"), null, now],
  ["wrong surface", pending, "route-a", action("confirm_cancel_plan", "forged"), null, now],
  ["wrong button", pending, "route-a", action("confirm_cancel_plan", pending.surfaceId, "cancel_no"), null, now],
  ["expired question", pending, "route-a", action("confirm_cancel_plan"), null, new Date("2026-12-05T12:02:01Z")],
  ["qualified yes", pending, "route-a", null, "نعم بس خله", now],
  ["conditional yes", pending, "route-a", null, "yes if it rains", now],
  ["retraction", pending, "route-a", null, "نعم، لا", now],
  ["unrelated answer", pending, "route-a", null, "تمام أنا عند المطعم", now],
  ["wrong action", pending, "route-a", action("choose"), null, now],
]) {
  assert.equal(resolveCancelConfirmation(candidate, route, click, spoken, time), null, label);
}
console.log("plan cancel confirmation tests passed");
