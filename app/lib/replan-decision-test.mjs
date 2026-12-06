// MOB-1: the visitor's accept/keep decision on a replan proposal.
import assert from "node:assert/strict";
import { applyReplanOutcome, sendReplanDecision, STALE_PROPOSAL_MESSAGE, reconcilePlanCompletion, applyServerPlan, invalidateDirectionsRequest } from "./replan-decision.ts";

const proposal = { id: "prop-1", baseItineraryId: "it-1", baseLiveRevision: "rev-1" };
const stalePlan = { stops: [{ id: "giraffes" }, { id: "meerkats" }], unfulfilled: [], explanations: [], total_cost: 45 };
const candidate = { stops: [{ id: "giraffes" }], unfulfilled: [], explanations: [], total_cost: 30 };
const serverPlan = { stops: [{ id: "giraffes" }, { id: "restaurant" }], unfulfilled: [], explanations: [], total_cost: 100 };

/** A fake server. `replan` decides what POST .../replan does; GET .../itinerary returns `itinerary`. */
function fakeServer({ replan, itinerary = { itineraryId: "it-2", itinerary: serverPlan } }) {
  const calls = [];
  const request = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? "GET", body: options.body ? JSON.parse(options.body) : null });
    await new Promise((resolve) => setTimeout(resolve, 5)); // the response arrives in a later frame
    if (path.endsWith("/itinerary/replan")) return replan();
    if (path.endsWith("/itinerary")) {
      if (itinerary instanceof Error) throw itinerary;
      return { data: itinerary };
    }
    throw new Error(`unexpected ${path}`);
  };
  return { calls, request, posts: () => calls.filter((c) => c.method === "POST") };
}
const refused = (code, status) => Object.assign(new Error(code), { code, status });

// 1. Two taps in the same frame send exactly one accept request.
{
  const server = fakeServer({ replan: () => ({ data: { itineraryId: "it-2", itinerary: candidate, clock: { nowMinute: 1170 } } }) });
  const inFlight = { current: false };
  // Both calls start before either awaits, which is what a same-frame double tap does: neither sees a re-render.
  const first = sendReplanDecision(inFlight, server.request, "demo-zoo", proposal, "accept");
  const second = sendReplanDecision(inFlight, server.request, "demo-zoo", proposal, "accept");
  const [a, b] = await Promise.all([first, second]);
  assert.equal(server.posts().length, 1, "same-frame double tap must send 1 accept request");
  assert.equal(a.kind, "applied");
  assert.equal(b.kind, "busy");
  assert.deepEqual(server.posts()[0].body, {
    decision: "accept", proposalId: "prop-1", baseItineraryId: "it-1", baseLiveRevision: "rev-1", reason: "visitor_accepted",
  });
  assert.equal(server.posts()[0].path, "/api/v1/events/demo-zoo/itinerary/replan");
  assert.equal(inFlight.current, false, "guard is released after the request settles");
  assert.deepEqual(applyReplanOutcome({ itineraryId: "it-1", itinerary: stalePlan }, a), { itineraryId: "it-2", itinerary: candidate });
  assert.equal(a.nowMinute, 1170);

  // A later, separate tap is not blocked.
  const third = await sendReplanDecision(inFlight, server.request, "demo-zoo", proposal, "keep_current");
  assert.equal(third.kind, "kept");
  assert.equal(server.posts().length, 2);
  assert.equal(server.posts()[1].body.reason, "visitor_kept_current");
}

// 2. After a stale refusal (404 PROPOSAL_NOT_FOUND or 409 PROPOSAL_STALE), the screen shows the server's itinerary.
for (const [code, status] of [["PROPOSAL_NOT_FOUND", 404], ["PROPOSAL_STALE", 409]]) {
  const server = fakeServer({ replan: () => { throw refused(code, status); } });
  const inFlight = { current: false };
  const screen = { sessionId: "s", itineraryId: "it-1", itinerary: stalePlan, now: 1160 };
  const outcome = await sendReplanDecision(inFlight, server.request, "demo-zoo", proposal, "accept");
  assert.equal(outcome.kind, "stale", code);
  assert.deepEqual(server.calls.map((c) => `${c.method} ${c.path}`), [
    "POST /api/v1/events/demo-zoo/itinerary/replan",
    "GET /api/v1/events/demo-zoo/itinerary",
  ], `${code}: reloads the itinerary after the refusal`);
  const after = applyReplanOutcome(screen, outcome);
  assert.deepEqual(after.itinerary, serverPlan, `${code}: itinerary on screen matches the server's`);
  assert.equal(after.itineraryId, "it-2");
  assert.equal(after.sessionId, "s", "other screen state is kept");
  assert.equal(inFlight.current, false);
}

// 3. If the reload fails as well, the screen keeps what it had (the next live refresh reconciles it).
{
  const server = fakeServer({ replan: () => { throw refused("PROPOSAL_STALE", 409); }, itinerary: new Error("offline") });
  const screen = { itineraryId: "it-1", itinerary: stalePlan };
  const outcome = await sendReplanDecision({ current: false }, server.request, "demo-zoo", proposal, "accept");
  assert.equal(outcome.kind, "stale");
  assert.equal(outcome.serverPlan, null);
  assert.equal(applyReplanOutcome(screen, outcome), screen);
}

// 4. Other errors are failures and do not reload or clear the plan; the guard is still released.
{
  const server = fakeServer({ replan: () => { throw refused("RATE_LIMITED", 429); } });
  const inFlight = { current: false };
  const outcome = await sendReplanDecision(inFlight, server.request, "demo-zoo", proposal, "accept");
  assert.equal(outcome.kind, "failed");
  assert.equal(server.calls.length, 1);
  assert.equal(inFlight.current, false);
}

assert.equal(STALE_PROPOSAL_MESSAGE, "ما عاد الاقتراح متاحًا. مسارك الحالي محفوظ.");
// The chat's cancel-all response must remove the old active route from the screen, not only the DB.
{
  const { applyAssistantPlanReply } = await import("./replan-decision.ts");
  const screen = { itineraryId: "it-old", itinerary: { stops: [{ act_id: "old" }] }, now: 100 };
  assert.deepEqual(applyAssistantPlanReply?.(screen, { plan: { status: "none", changedBy: "visitor_command" }, itineraryId: null, itinerary: null }),
    { itineraryId: undefined, itinerary: null, now: 100 });
  assert.deepEqual(applyAssistantPlanReply?.(screen, { plan: { status: "none" }, itineraryId: null, itinerary: null }), screen,
    "a plain plan-less reply must not clear the screen");
  assert.deepEqual(applyAssistantPlanReply?.(screen, { plan: { status: "unchanged" }, itineraryId: "it-old", itinerary: null }), screen);
}

// Canceling a realtime-call plan must discard back-stack directions and invalidate pending navigation.
{
  const { resetCallNavigationAfterCancel } = await import("./replan-decision.ts");
  const history = { current: [{ kind: "nav", targetId: "old-stop" }, { kind: "plan" }] };
  const goingBack = { current: false };
  const request = { current: 7 };
  resetCallNavigationAfterCancel?.(history, goingBack, request);
  assert.deepEqual(history.current, []);
  assert.equal(goingBack.current, true, "the next render must not push the canceled stage back into history");
  assert.equal(request.current, 8, "an in-flight nav request must become stale");
}

// Canceling a plan must remove historical chat plan cards and their old action buttons.
{
  const { stripCancelledPlanCards } = await import("./replan-decision.ts");
  const messages = [
    { role: "user", text: "سو لي جدول" },
    { role: "agent", text: "جهزته", plan: [{ act_id: "old" }], ui: [{ oldButton: true }] },
    { role: "agent", text: "المكان هنا", plan: null, ui: [{ map: true }] },
  ];
  assert.deepEqual(stripCancelledPlanCards?.(messages), [
    messages[0],
    { role: "agent", text: "جهزته", plan: null, ui: null },
    messages[2],
  ]);
}

// A successful mutation can arrive after cancellation (or after a newer call). Its POST body is
// historical; GET /itinerary, not the delayed response, is the source of truth.
const deferred = () => { let resolve; let reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
{
  const epoch = { current: 0 };
  const get = deferred();
  const requests = [];
  const request = (path) => { requests.push(path); return get.promise; };
  const oldReply = { itineraryId: "it-old", itinerary: stalePlan };
  const work = reconcilePlanCompletion(epoch, 0, () => true, request, "demo-zoo", oldReply);
  epoch.current += 1; // a confirmed cancel while GET is in flight
  get.resolve({ data: { itineraryId: null, itinerary: null } });
  assert.equal((await work).kind, "superseded", "an older GET cannot overwrite a later cancellation");
  assert.deepEqual(requests, ["/api/v1/events/demo-zoo/itinerary"]);

  const delayed = reconcilePlanCompletion(epoch, 0, () => false, async (path) => {
    requests.push(path);
    return { data: { itineraryId: null, itinerary: null } };
  }, "demo-zoo", oldReply);
  const cancelled = await delayed;
  assert.equal(cancelled.kind, "server");
  assert.equal(cancelled.plan.itinerary, null);
  assert.deepEqual(applyServerPlan({ itineraryId: "it-old", itinerary: stalePlan, now: 1 }, cancelled.plan),
    { itineraryId: undefined, itinerary: null, now: 1 });
  assert.deepEqual(requests, ["/api/v1/events/demo-zoo/itinerary", "/api/v1/events/demo-zoo/itinerary"]);

  // A later explicit build belongs to the new epoch, and is not blocked by the earlier cancellation.
  const rebuilt = await reconcilePlanCompletion(epoch, epoch.current, () => false,
    async () => ({ data: { itineraryId: "it-new", itinerary: candidate } }), "demo-zoo", { itineraryId: "it-new", itinerary: candidate });
  assert.equal(rebuilt.kind, "reply");
  assert.equal(rebuilt.plan.itineraryId, "it-new");
}
{
  const epoch = { current: 4 };
  const get = deferred();
  const calls = [];
  const old = reconcilePlanCompletion(epoch, 3, () => true, (path) => { calls.push(path); return get.promise; }, "demo-zoo", { itineraryId: "old", itinerary: stalePlan });
  epoch.current = 5; // a newer build starts while the authoritative read is pending
  get.resolve({ data: { itineraryId: null, itinerary: null } });
  assert.equal((await old).kind, "superseded");
  assert.equal(calls.length, 1);
  const latest = await reconcilePlanCompletion(epoch, 5, () => false,
    async () => ({ data: { itineraryId: "new", itinerary: candidate } }), "demo-zoo", { itineraryId: "new", itinerary: candidate });
  assert.equal(latest.kind, "reply");
  const overlap = await reconcilePlanCompletion(epoch, 5, () => true, async () => ({ data: { itineraryId: "server", itinerary: serverPlan } }), "demo-zoo", { itineraryId: "old", itinerary: stalePlan });
  assert.deepEqual(overlap.plan, { itineraryId: "server", itinerary: serverPlan }, "a stale call adopts the server's actual later plan");
  const offline = await reconcilePlanCompletion(epoch, 3, () => false, async () => { throw Error("offline"); }, "demo-zoo", { itineraryId: "old", itinerary: stalePlan });
  assert.equal(offline.kind, "unavailable", "a failed GET must never adopt the stale POST");
}
{
  // Another tab can cancel the session without changing this tab's local response epoch.
  // A plan-bearing reply must still verify the server's active route before it is adopted.
  const epoch = { current: 9 };
  const checked = await reconcilePlanCompletion(epoch, 9, () => false,
    async () => ({ data: { itineraryId: null, itinerary: null } }), "demo-zoo",
    { itineraryId: "old", itinerary: stalePlan });
  assert.equal(checked.kind, "server", "a cross-tab cancel beats a delayed plan reply");
  assert.equal(checked.plan.itinerary, null);
}

// A GET that says there is no active plan is an unconditional clear, even if a newer request
// bumps the local epoch before React flushes the updater. A stale adoption is still blocked.
{
  const { applyServerPlanAtEpoch } = await import("./replan-decision.ts");
  const old = { itineraryId: "it-old", itinerary: stalePlan, now: 1 };
  assert.deepEqual(applyServerPlanAtEpoch?.(old, { itineraryId: null, itinerary: null }, 6, 5),
    { itineraryId: undefined, itinerary: null, now: 1 });
  assert.deepEqual(applyServerPlanAtEpoch?.(old, { itineraryId: "it-new", itinerary: candidate }, 6, 5), old);
  assert.deepEqual(applyServerPlanAtEpoch?.(old, { itineraryId: "it-new", itinerary: candidate }, 5, 5),
    { itineraryId: "it-new", itinerary: candidate, now: 1 });
}

// Cancel closes the sheet and invalidates a delayed directions/GPS result, without touching
// an unrelated venue facility card in the conversation.
{
  const pending = deferred();
  const seq = { current: 0 };
  const currentRequest = ++seq.current;
  let visible = null;
  const route = pending.promise.then((result) => { if (seq.current === currentRequest) visible = result; });
  invalidateDirectionsRequest(seq);
  pending.resolve({ targetId: "old-stop" });
  await route;
  assert.equal(visible, null, "a route resolved after cancellation cannot restart guidance");
  const newer = ++seq.current;
  assert.equal(newer, seq.current, "the visitor can request new directions after cancellation");
  const { stripCancelledPlanCards } = await import("./replan-decision.ts");
  const messages = [
    { role: "agent", text: "old route", plan: null, directions: { targetId: "old-stop" }, ui: [{ oldButton: true }] },
    { role: "agent", text: "facility", plan: null, directions: { targetId: "toilets" }, ui: [{ facility: true }] },
    { role: "agent", text: "plan", plan: [{ act_id: "old-stop" }], directions: null, ui: [{ plan: true }] },
  ];
  assert.deepEqual(stripCancelledPlanCards(messages, ["old-stop"]), [
    { role: "agent", text: "old route", plan: null, directions: null, ui: null }, messages[1],
    { role: "agent", text: "plan", plan: null, directions: null, ui: null },
  ]);
}

// Adverse order: the accept commits, its verification starts, then cancellation retires
// that read. No response body or snapshot from this request may repaint the route.
{
  const { verifiedReplanOutcome } = await import("./replan-decision.ts");
  const epoch = { current: 3 };
  const pending = deferred();
  const outcome = { kind: "applied", plan: { itineraryId: "accepted", itinerary: candidate }, nowMinute: 1170 };
  const verification = reconcilePlanCompletion(epoch, 3, () => true, () => pending.promise, "demo-zoo", outcome.plan);
  epoch.current = 4; // confirmed cancel while GET is in flight
  pending.resolve({ data: { itineraryId: null, itinerary: null } });
  assert.deepEqual(verifiedReplanOutcome?.(outcome, await verification, "it-1"), { kind: "superseded" });
}

// A non-plan tool reply can outlive a cancellation. Its directions must not restart call navigation.
{
  const { mayDisplayCallReply } = await import("./replan-decision.ts");
  const pending = deferred();
  let navigation = null;
  const turn = pending.promise.then((reply) => { if (mayDisplayCallReply?.(true)) navigation = reply.directions; });
  pending.resolve({ intent: "location", directions: { targetId: "old-stop" } });
  await turn;
  assert.equal(navigation, null);
  assert.equal(mayDisplayCallReply?.(false), true);
}

// The cancel POST committed; an unrelated request bumped the epoch, and GET failed.
// This must still clear the old itinerary and action cards, without repeating unverified
// completion text or plan actions. Informational replies remain visible.
{
  const { planReplyAfterFailedVerification, applyAssistantPlanReply, stripCancelledPlanCards } = await import("./replan-decision.ts");
  const epoch = { current: 8 };
  const cancelled = { itineraryId: null, itinerary: null, plan: { status: "none", changedBy: "visitor_command" }, message: "ألغيت الجدول كاملًا", say: "ألغيت الجدول" };
  const pending = deferred();
  const verification = reconcilePlanCompletion(epoch, 8, () => true, () => pending.promise, "demo-zoo", cancelled);
  epoch.current = 9; // unrelated answer started before verification failed
  pending.reject(Error("offline"));
  const result = await verification;
  assert.equal(result.kind, "unavailable");
  const handling = planReplyAfterFailedVerification?.(cancelled);
  assert.equal(handling.clearConfirmedCancel, true);
  assert.equal(handling.text.includes("ألغيت"), false, "completion wording is withheld until verified");
  assert.equal(handling.ui, null);
  assert.deepEqual(applyAssistantPlanReply({ itineraryId: "it-old", itinerary: stalePlan }, cancelled), { itineraryId: undefined, itinerary: null });
  const informational = planReplyAfterFailedVerification?.({ message: "المكان عند البوابة", say: "المكان عند البوابة", itinerary: candidate, ui: [{ oldButton: true }] });
  assert.match(informational.text, /المكان عند البوابة/);
  assert.equal(informational.ui, null);
  assert.equal(informational.clearConfirmedCancel, false);
  assert.equal(stripCancelledPlanCards([{ text: "plan", plan: [{ act_id: "old" }], ui: [{ oldButton: true }] }])[0].ui, null);
}

// Confirmation surface has no plan/directions fields; retire its confirm/keep
// buttons, but preserve an unrelated card in the same surface and another message.
{
  const { stripCancelledPlanCards } = await import("./replan-decision.ts");
  const surface = [
    { version: "1.0", createSurface: { surfaceId: "s", dataModel: {} } },
    { version: "1.0", updateComponents: { surfaceId: "s", components: [
      { id: "root", component: "Column", children: ["cancel_confirm", "place"] },
      { id: "cancel_confirm", component: "Card", child: "cancel_actions" },
      { id: "cancel_actions", component: "Row", children: ["cancel_yes", "cancel_no"] },
      { id: "cancel_yes", component: "Button", action: { event: { name: "confirm_cancel_plan" } } },
      { id: "cancel_no", component: "Button", action: { event: { name: "keep_plan" } } },
      { id: "place", component: "Card", child: "place_dir" },
      { id: "place_dir", component: "Button", action: { event: { name: "get_directions" } } },
    ] } },
  ];
  const unrelated = { text: "facilities", ui: [{ facility: true }] };
  const [retired, retained] = stripCancelledPlanCards([{ text: "confirm", plan: null, ui: surface }, unrelated]);
  assert.equal(retained, unrelated);
  assert.deepEqual(retired.ui[1].updateComponents.components.find((c) => c.id === "root").children, ["place"]);
  assert.equal(retired.ui[1].updateComponents.components.find((c) => c.id === "place_dir").action.event.name, "get_directions");
}

// An unrelated chat/call bumps the local epoch after the POST, but a completed GET
// still confirms the accepted itinerary or the kept base plan: neither is stale.
{
  const { verifiedReplanOutcome } = await import("./replan-decision.ts");
  for (const [outcome, verifiedId, expectedKind] of [
    [{ kind: "applied", plan: { itineraryId: "accepted", itinerary: candidate }, nowMinute: null }, "accepted", "applied"],
    [{ kind: "kept", nowMinute: null }, "it-1", "kept"],
  ]) {
    const epoch = { current: 2 };
    const pending = deferred();
    const read = reconcilePlanCompletion(epoch, 2, () => true, () => pending.promise, "demo-zoo", outcome.plan ?? {});
    epoch.current = 3; // unrelated request precedes the authoritative read
    // Start the read under the new epoch, just as a delayed POST completion does.
    const lateRead = reconcilePlanCompletion(epoch, 2, () => true, async () => ({ data: { itineraryId: verifiedId, itinerary: candidate } }), "demo-zoo", outcome.plan ?? {});
    pending.resolve({ data: { itineraryId: verifiedId, itinerary: candidate } });
    assert.equal((await read).kind, "superseded");
    const verified = verifiedReplanOutcome?.(outcome, await lateRead, "it-1");
    assert.equal(verified.kind, expectedKind);
    assert.equal(verified.plan.itineraryId, verifiedId);
  }
  // If an unrelated request starts during GET, retry under its epoch. The first
  // superseded snapshot must never be applied; the fresh GET can confirm success.
  const epoch = { current: 11 };
  const pending = deferred();
  const accepted = { kind: "applied", plan: { itineraryId: "accepted", itinerary: candidate }, nowMinute: null };
  const first = reconcilePlanCompletion(epoch, 11, () => true, () => pending.promise, "demo-zoo", accepted.plan);
  epoch.current = 12;
  pending.resolve({ data: { itineraryId: "accepted", itinerary: candidate } });
  assert.equal((await first).kind, "superseded");
  const fresh = await reconcilePlanCompletion(epoch, 12, () => true, async () => ({ data: { itineraryId: "accepted", itinerary: candidate } }), "demo-zoo", accepted.plan);
  assert.equal(verifiedReplanOutcome?.(accepted, fresh, "it-1").kind, "applied");
  const cancelled = await reconcilePlanCompletion(epoch, 12, () => true, async () => ({ data: { itineraryId: null, itinerary: null } }), "demo-zoo", accepted.plan);
  assert.equal(verifiedReplanOutcome?.(accepted, cancelled, "it-1").kind, "stale");
}

// Directions to an old plan stop are not a plan-less FAQ: an overlapping cancel or
// another tab can retire the stop before the assistant's POST response arrives.
{
  const { mayDisplayPlanBoundDirections } = await import("./replan-decision.ts");
  const epoch = { current: 4 };
  const get = deferred();
  const read = mayDisplayPlanBoundDirections(epoch, 4, "old-stop", ["old-stop"],
    () => get.promise, "demo-zoo", "it-old");
  epoch.current = 5; // a concurrent confirmed cancel
  get.resolve({ data: { itineraryId: null, itinerary: null } });
  assert.equal(await read, false, "old directions must not offer guidance after cancel");
  const crossTab = await mayDisplayPlanBoundDirections(epoch, 5, "old-stop", ["old-stop"],
    async () => ({ data: { itineraryId: null, itinerary: null } }), "demo-zoo", "it-old");
  assert.equal(crossTab, false, "a cross-tab cancel does not bump this tab's epoch");
  const faq = await mayDisplayPlanBoundDirections(epoch, 4, undefined, ["old-stop"],
    async () => { throw Error("FAQ must not fetch itinerary"); }, "demo-zoo", "it-old");
  assert.equal(faq, true, "ordinary plan-less FAQ remains visible");
  const independent = await mayDisplayPlanBoundDirections(epoch, 4, "toilets", ["old-stop"],
    async () => { throw Error("independent facilities must not fetch itinerary"); }, "demo-zoo", "it-old");
  assert.equal(independent, true);
}

// A historical plan-building answer can contain a separate opportunity option.
{
  const { stripCancelledPlanCards } = await import("./replan-decision.ts");
  const facility = { id: "toilets", kind: "location" };
  const messages = [
    { text: "built", plan: [{ act_id: "old-stop" }], options: [{ id: "offer", opportunity: { kind: "activity" } }], ui: [{ plan: true }] },
    { text: "facilities", options: [facility], ui: [{ facility: true }] },
  ];
  const [retired, retained] = stripCancelledPlanCards(messages, ["old-stop"]);
  assert.equal(retired.options, undefined, "old add-to-plan option must be retired");
  assert.equal(retired.ui, null);
  assert.equal(retained, messages[1], "unrelated facility card stays usable");
}

// React may run a queued setter after a new unrelated chat increments epoch. A
// verified plan must land; a confirmed cancellation before the setter must win.
{
  const { applyVerifiedServerPlan } = await import("./replan-decision.ts");
  const old = { itineraryId: "it-old", itinerary: stalePlan };
  const verified = { itineraryId: "accepted", itinerary: candidate };
  let queued = () => applyVerifiedServerPlan(old, verified, false);
  const epoch = { current: 4 };
  epoch.current++; // unrelated FAQ, after verification but before React flush
  assert.deepEqual(queued(), verified, "unrelated epoch cannot drop an accepted server plan");
  queued = () => applyVerifiedServerPlan(old, verified, true);
  assert.equal(queued(), old, "confirmed cancel cannot resurrect the verified old plan");
}

// The POST committed, but GET verification was offline. The outcome is unknown,
// never a claim that the visitor's choice failed to save.
{
  const { verifiedReplanOutcome } = await import("./replan-decision.ts");
  for (const outcome of [
    { kind: "applied", plan: { itineraryId: "accepted", itinerary: candidate }, nowMinute: null },
    { kind: "kept", nowMinute: null },
  ]) {
    assert.equal(verifiedReplanOutcome(outcome, { kind: "unavailable" }, "it-1").kind, "unknown");
  }
  assert.equal(verifiedReplanOutcome({ kind: "failed", error: Error("POST failed") }, { kind: "unavailable" }, "it-1").kind, "failed");
}

// The deterministic helpers must be wired into both assistant channels and the
// confirmed replan path (not just independently correct).
{
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("../app/demo/page.tsx", import.meta.url), "utf8");
  assert.match(page, /mayDisplayPlanBoundDirections\(planResponseEpochRef, requestEpoch, data\.directions\?\.targetId, requestStopIds/g);
  assert.equal((page.match(/mayDisplayPlanBoundDirections\(planResponseEpochRef, requestEpoch, data\.directions\?\.targetId, requestStopIds/g) ?? []).length, 2);
  assert.match(page, /flushSync\(\(\) => syncServerPlan\(verified\.plan!\)\)/);
  assert.match(page, /verified\.kind === "unknown"/);
  assert.match(page, /outcome === "unknown"/);
  assert.match(page, /outcome === "unknown" \? "ما قدرت أتأكد من نتيجة اختيارك/,
    "browser speech must not say a committed choice failed");
}

console.log("replan-decision tests passed");
