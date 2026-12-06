// Regression: an impossible five-minute request must not silently use the previous three-hour
// profile, and a destructive cancel-all must be confirmed before it archives anything — plus the
// V9.5 plan-epoch race: a starter plan built while the visitor cancels can never revive the visit.
// Sessions are always deleted.
import assert from "node:assert/strict";

const base = (process.argv[2] ?? process.env.WANEES_BASE_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "");
const slug = process.argv[3] ?? "boulevard-world-demo";
const api = `${base}/api/v1/events/${encodeURIComponent(slug)}`;
let cookie = "";

async function call(method, path, body, expected = 200, extraHeaders = {}, attempts = 0) {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: base,
      ...(cookie ? { cookie } : {}),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 429 && !expectedList.includes(429) && attempts < 3) {
    const retryAfter = Math.max(1, Number(response.headers.get("retry-after") ?? "1"));
    await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
    return call(method, path, body, expected, extraHeaders, attempts + 1);
  }
  const setCookie = response.headers.getSetCookie().find((item) => item.startsWith("wanees_visitor_session="));
  if (setCookie) cookie = setCookie.split(";")[0];
  const payload = await response.json().catch(() => null);
  assert.ok(expectedList.includes(response.status), `${method} ${path}: expected ${expectedList}, got ${response.status}: ${JSON.stringify(payload?.error ?? { mode: payload?.data?.mode, itineraryId: payload?.data?.itineraryId })}`);
  return { status: response.status, data: payload?.data };
}

const cancelConfirmAction = (surfaceId) => ({
  version: "1.0",
  action: {
    name: "confirm_cancel_plan",
    surfaceId,
    sourceComponentId: "cancel_yes",
    timestamp: new Date().toISOString(),
    context: {},
  },
});

try {
  await call("POST", "/session", {
    clientType: "web", locale: "ar-SA", entryPoint: "short-cancel-smoke",
    preferences: { interests: [], availableMinutes: 150, optInPersist: false },
  }, [201]);

  const short = await call("POST", "/assistant", { message: "سوّ لي جدول لمدة 5 دقايق بس" });
  assert.match(short.data.message, /5|خمس/);
  assert.equal(short.data.plan.status, "none", "five minutes cannot produce a long plan from prior preferences");
  assert.equal(short.data.itinerary, null);
  assert.equal((await call("GET", "/itinerary")).data.itinerary, null, "a short request must not save a plan");

  const builtRequest = { generatedReason: "short-cancel-smoke" };
  const builtKey = crypto.randomUUID();
  const built = await call("POST", "/itinerary", builtRequest, [201], { "idempotency-key": builtKey });
  assert.ok(built.data.itinerary?.stops?.length > 0);
  for (const message of [
    "سو لي جدول خمس دقايق",
    "Build me a 5-minute plan",
  ]) {
    const shortAgain = await call("POST", "/assistant", { message });
    assert.equal(shortAgain.data.plan.status, "unchanged", `short request must not replace the active plan: ${message}`);
    assert.equal((await call("GET", "/itinerary")).data.itineraryId, built.data.itineraryId);
  }
  // An old pending stop clarification must not resurrect a cancelled confirmation after an
  // intervening location answer: «نعم» now answers that answer, not the earlier cancel card.
  const stopClarify = await call("POST", "/assistant", { message: "بدّل" });
  assert.equal(stopClarify.data.needsClarification, true);
  await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  await call("POST", "/assistant", { message: "وين دورة المياه؟" });
  const strayYes = await call("POST", "/assistant", { message: "نعم" });
  assert.notEqual(strayYes.data.plan?.changedBy, "visitor_command");
  assert.ok((await call("GET", "/itinerary")).data.itinerary?.stops?.length,
    "an intervening answer after stop clarification must consume the cancel question");
  // Compound durations and start delays are feasible requests: never the too-short refusal,
  // and the visitor keeps a viable plan (a proposal or a saved replan, never a destructive change).
  for (const message of [
    "سو لي جدول ساعة و 10 دقايق",
    "Build me a plan for an hour and 5 minutes",
    "سو لي جدول بعد 10 دقايق",
    "Build me a plan starting in 10 minutes",
  ]) {
    const reply = await call("POST", "/assistant", { message });
    assert.ok(!/ما تكفي|isn't enough|ne suffisent/i.test(reply.data.message), `compound or delayed request must not get the too-short refusal: ${message}`);
    const after = await call("GET", "/itinerary");
    assert.ok(after.data.itinerary?.stops?.length > 0, `a feasible request keeps a viable plan: ${message}`);
  }
  for (const message of [
    "شيل آخر محطة من الجدول",
    "احذف أول محطة من المسار",
    "ما أبي ألغي الجدول، بس بدّل أول محطة",
    "Please do not remove the whole plan",
    "Why did you cancel the whole plan?",
    "ما أبي أي محطة غالية",
    "شيل كل المحطات المزدحمة",
    "I don't want any stops near the entrance",
    "Can you cancel the whole plan if it rains",
    "Cancel the whole plan, if it rains",
    "شيل كل المحطات، إلا الأولى",
    "Cancel the whole plan, but keep the first stop",
    "شيل كل المحطات، بس خلي الأولى",
    "Cancel the whole plan, but not now",
    "Cancel the whole plan, provided that it rains",
    "Cancel the whole plan. Actually, don't cancel it",
    "I might cancel the whole plan",
  ]) {
    await call("POST", "/assistant", { message });
    const after = await call("GET", "/itinerary");
    assert.ok(after.data.itinerary?.stops?.length > 0,
      `single-stop, negation, question, or qualified request must not cancel the active plan: ${message}`);
  }
  const emergency = await call("POST", "/assistant", { message: "ضاع ولدي، سوّ لي جدول 5 دقايق" });
  assert.equal(emergency.data.intent, "help", "a lost child outranks the short-plan clarification");
  assert.ok(emergency.data.handoff, "a lost child needs a real staff handoff");
  const beforeCancelId = (await call("GET", "/itinerary")).data.itineraryId;
  assert.ok(beforeCancelId, "the active plan remains after the emergency handoff");

  // An unbound action can never archive the active plan.
  await call("POST", "/assistant", { action: cancelConfirmAction("forged_surface") }, [409]);
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, beforeCancelId,
    "an unbound confirmation button must not archive the plan");

  // V9.5: an affirmative free-text cancel never archives on its own — it asks for confirmation.
  const ask = await call("POST", "/assistant", { message: "خلاص ألغِ الجدول كله، ما أبي أي محطة" });
  assert.equal(ask.data.plan.status, "unchanged", "free text must not archive the plan without confirmation");
  assert.equal(ask.data.plan.changedBy, null);
  assert.equal(ask.data.needsClarification, true, "the cancel reply is a confirmation question");
  assert.ok(ask.data.ui?.some((item) => item.createSurface), "the confirmation question carries an A2UI card");
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, beforeCancelId,
    "the plan is still active while the confirmation is pending");
  // A qualified answer is not confirmation; it also closes the one-question window.
  await call("POST", "/assistant", { message: "نعم بس خله" });
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, beforeCancelId,
    "a qualified yes must not archive the plan");
  await call("POST", "/assistant", { message: "نعم" });
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, beforeCancelId,
    "a later bare yes after an unrelated answer must not archive the plan");
  await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  const shortInterruption = await call("POST", "/assistant", { message: "سو لي جدول 5 دقايق" });
  assert.equal(shortInterruption.data.plan.status, "unchanged");
  await call("POST", "/assistant", { message: "نعم" });
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, beforeCancelId,
    "an intervening too-short-plan reply must consume the cancel confirmation");
  await call("POST", "/assistant", { message: "ألغِ الجدول كله" });

  // A short «نعم» answering that fresh question confirms the cancellation.
  const yes = await call("POST", "/assistant", { message: "نعم" });
  assert.equal(yes.data.plan.status, "none", "a short yes confirms the pending cancellation");
  assert.equal(yes.data.plan.changedBy, "visitor_command");
  assert.equal((await call("GET", "/itinerary")).data.itinerary, null, "the confirmed cancel removes the active plan");
  await call("POST", "/itinerary", builtRequest, [409], { "idempotency-key": builtKey });
  assert.equal((await call("GET", "/itinerary")).data.itinerary, null,
    "an old idempotency key cannot replay a cancelled plan into the UI");

  // The realtime-call channel also confirms before archiving.
  const rebuilt = await call("POST", "/itinerary", { generatedReason: "short-cancel-call-smoke" }, [201]);
  assert.ok(rebuilt.data.itinerary?.stops?.length > 0);
  const replanKey = crypto.randomUUID();
  const replanRequest = { decision: "preview" };
  const firstPreview = await call("POST", "/itinerary/replan", replanRequest, [200], { "idempotency-key": replanKey });
  assert.equal(firstPreview.data.itineraryId, rebuilt.data.itineraryId);
  const callAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله", channel: "call" });
  assert.equal(callAsk.data.plan.status, "unchanged", "a spoken cancel also asks for confirmation");
  assert.equal(callAsk.data.needsClarification, true);
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, rebuilt.data.itineraryId);
  // The card's deterministic button confirms it (never free text).
  const callSurfaceId = callAsk.data.ui?.find((item) => item.createSurface)?.createSurface.surfaceId;
  assert.ok(callSurfaceId);
  const confirmed = await call("POST", "/assistant", { action: cancelConfirmAction(callSurfaceId) });
  assert.equal(confirmed.data.plan.status, "none", "the confirmation card's button archives the plan");
  assert.equal(confirmed.data.plan.changedBy, "visitor_command");
  assert.equal((await call("GET", "/itinerary")).data.itinerary, null, "the button-confirmed cancel removes the active plan");

  // A short «لا» answering the confirmation keeps the plan.
  const keptPlan = await call("POST", "/itinerary", { generatedReason: "short-cancel-keep-smoke" }, [201]);
  await call("POST", "/itinerary/replan", replanRequest, [409], { "idempotency-key": replanKey });
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, keptPlan.data.itineraryId,
    "an old replan replay cannot replace the new active route");
  await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, keptPlan.data.itineraryId, "the question alone keeps the plan");
  const no = await call("POST", "/assistant", { message: "لا" });
  assert.equal(no.data.plan.status, "unchanged", "a short no keeps the plan");
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, keptPlan.data.itineraryId);

  // A confirmation card is bound to the exact plan it asked about. If a later explicit build
  // replaces that plan, the old card must be rejected rather than cancelling the new route.
  const staleAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  const staleSurfaceId = staleAsk.data.ui?.find((item) => item.createSurface)?.createSurface.surfaceId;
  assert.ok(staleSurfaceId);
  const replaced = await call("POST", "/itinerary", { generatedReason: "short-cancel-replace-smoke" }, [201]);
  await call("POST", "/assistant", { action: cancelConfirmAction(staleSurfaceId) }, [409]);
  assert.equal((await call("GET", "/itinerary")).data.itineraryId, replaced.data.itineraryId,
    "an old card cannot cancel a newer plan");

  // V9.5 plan-epoch race: fire a starter plan, cancel while it is building, and prove the
  // late create cannot revive the visit — whatever order the two commits land in.
  const starter = call("POST", "/itinerary", { generatedReason: "short-cancel-race-smoke" }, [201, 409]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  let raceAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله" }, [200, 409]);
  if (raceAsk.status === 409) {
    // The starter claimed the plan epoch while this ask was resolving; re-ask after it settles.
    await starter;
    raceAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  }
  const raceSurfaceId = raceAsk.data.ui?.find((item) => item.createSurface)?.createSurface.surfaceId;
  assert.ok(raceSurfaceId);
  let raceConfirmed = await call("POST", "/assistant", { action: cancelConfirmAction(raceSurfaceId) }, [200, 409]);
  if (raceConfirmed.status === 409) {
    // The starter POST committed between the ask and the confirm: the old card is (correctly)
    // refused. Re-ask and confirm against the plan the race actually produced.
    const reAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
    const reSurfaceId = reAsk.data.ui?.find((item) => item.createSurface)?.createSurface.surfaceId;
    assert.ok(reSurfaceId, "a re-ask after a superseded card must offer a fresh confirmation");
    raceConfirmed = await call("POST", "/assistant", { action: cancelConfirmAction(reSurfaceId) });
  }
  assert.equal(raceConfirmed.data.plan.status, "none");
  const starterOutcome = await starter;
  const afterRace = await call("GET", "/itinerary");
  assert.equal(afterRace.data.itinerary, null,
    `a starter plan that ${starterOutcome.status === 409 ? "was correctly refused (PLAN_CHANGED)" : "committed before the cancel"} must not leave an active plan`);
  // The cancel invalidated the past, not the future: a deliberate later build still succeeds.
  const later = await call("POST", "/itinerary", { generatedReason: "short-cancel-after-race-smoke" }, [201]);
  assert.ok(later.data.itinerary?.stops?.length > 0, "a deliberate build after the cancel still succeeds");
  const laterAsk = await call("POST", "/assistant", { message: "ألغِ الجدول كله" });
  const laterSurfaceId = laterAsk.data.ui?.find((item) => item.createSurface)?.createSurface.surfaceId;
  assert.ok(laterSurfaceId);
  await call("POST", "/assistant", { action: cancelConfirmAction(laterSurfaceId) });

  console.log(`short/cancel assistant flow passed: ${slug}`);
} finally {
  if (cookie) await call("DELETE", "/session", undefined, [200, 204, 404]);
}
