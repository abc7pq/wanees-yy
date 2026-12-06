// Client side of "accept / keep my plan" on a replan proposal (MOB-1).
// Kept free of React and Next imports so node can test it directly (lib/replan-decision-test.mjs).

export type ReplanDecision = "accept" | "keep_current";

export type ReplanProposalRef = {
  id: string;
  baseItineraryId?: string;
  baseLiveRevision?: string;
};

/** Same shape as a React ref: `useRef(false)` passes straight in. */
export type InFlightFlag = { current: boolean };

/** Like the page's durableRequest: resolves with the JSON body, throws an Error with `code` on non-2xx. */
export type ReplanRequest = (path: string, options?: { method?: string; body?: string }) => Promise<any>;

export type ServerPlan<I> = { itineraryId: string; itinerary: I };

export type ReplanOutcome<I> =
  | { kind: "busy" }
  | { kind: "applied"; plan: ServerPlan<I>; nowMinute: number | null }
  | { kind: "kept"; nowMinute: number | null }
  /** The proposal was refused as stale; `serverPlan` is what the server holds now, or null if that reload failed too. */
  | { kind: "stale"; serverPlan: ServerPlan<I> | null }
  | { kind: "failed"; error: unknown };

export const STALE_PROPOSAL_CODES = new Set(["PROPOSAL_STALE", "PROPOSAL_NOT_FOUND"]);
export const STALE_PROPOSAL_MESSAGE = "ما عاد الاقتراح متاحًا. مسارك الحالي محفوظ.";

/**
 * Sends one replan decision. `inFlight` is checked and set before the first await, so a second tap in the
 * same frame (when React state such as `replanBusy` has not re-rendered yet) returns "busy" and sends nothing.
 * On a stale refusal it reloads the itinerary, so the screen can show the server's plan rather than its own guess.
 */
export async function sendReplanDecision<I>(
  inFlight: InFlightFlag,
  request: ReplanRequest,
  eventSlug: string,
  proposal: ReplanProposalRef,
  decision: ReplanDecision,
): Promise<ReplanOutcome<I>> {
  if (inFlight.current) return { kind: "busy" };
  inFlight.current = true;
  const base = `/api/v1/events/${encodeURIComponent(eventSlug)}/itinerary`;
  try {
    const response = await request(`${base}/replan`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        proposalId: proposal.id,
        baseItineraryId: proposal.baseItineraryId,
        baseLiveRevision: proposal.baseLiveRevision,
        reason: decision === "accept" ? "visitor_accepted" : "visitor_kept_current",
      }),
    });
    const nowMinute = typeof response?.data?.clock?.nowMinute === "number" ? response.data.clock.nowMinute : null;
    if (decision === "accept" && response?.data?.itinerary) {
      return { kind: "applied", plan: { itineraryId: response.data.itineraryId, itinerary: response.data.itinerary }, nowMinute };
    }
    return { kind: "kept", nowMinute };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (!code || !STALE_PROPOSAL_CODES.has(code)) return { kind: "failed", error };
    // The proposal may already be applied elsewhere (another tab, a retry): ask the server what the plan is now.
    let serverPlan: ServerPlan<I> | null = null;
    try {
      const plan = await request(base);
      if (plan?.data?.itinerary) serverPlan = { itineraryId: plan.data.itineraryId, itinerary: plan.data.itinerary };
    } catch { /* keep what is on screen; the next live refresh reconciles it */ }
    return { kind: "stale", serverPlan };
  } finally {
    inFlight.current = false;
  }
}

/** The itinerary fields of screen state after an outcome: the server's plan wins whenever we have it. */
export function applyReplanOutcome<S extends { itineraryId?: string; itinerary: I | null }, I>(state: S, outcome: ReplanOutcome<I>): S {
  if (outcome.kind === "applied") return { ...state, itineraryId: outcome.plan.itineraryId, itinerary: outcome.plan.itinerary };
  if (outcome.kind === "stale" && outcome.serverPlan) {
    return { ...state, itineraryId: outcome.serverPlan.itineraryId, itinerary: outcome.serverPlan.itinerary };
  }
  return state;
}

/** Only a visitor-command cancel is authoritative when the assistant returns no itinerary object. */
export function applyAssistantPlanReply<S extends { itineraryId?: string; itinerary: I | null }, I>(
  state: S,
  reply: { plan?: { status?: string; changedBy?: string | null } | null; itineraryId?: string | null; itinerary?: I | null },
): S {
  if (reply.plan?.status === "none" && reply.plan?.changedBy === "visitor_command") return { ...state, itineraryId: undefined, itinerary: null };
  if (reply.itinerary) return { ...state, itineraryId: reply.itineraryId ?? state.itineraryId, itinerary: reply.itinerary };
  return state;
}

/** A cancelled route cannot be resurrected by the call's Back button or a late nav response. */
export function resetCallNavigationAfterCancel<T>(
  history: { current: T[] },
  goingBack: { current: boolean },
  requestSeq: { current: number },
) {
  history.current = [];
  goingBack.current = true; // the next render must not push the old scene into history
  requestSeq.current += 1; // in-flight nav requests become stale
}

/** Reconcile a delayed/overlapping mutation with the active server plan, never the old POST body. */
export async function reconcilePlanCompletion<I>(
  epoch: { current: number },
  issuedAt: number,
  isOverlapping: () => boolean,
  request: ReplanRequest,
  eventSlug: string,
  reply: { itineraryId?: string | null; itinerary?: I | null },
): Promise<
  | { kind: "reply"; plan: { itineraryId?: string | null; itinerary?: I | null } }
  | { kind: "server"; plan: { itineraryId: string | null; itinerary: I | null } }
  | { kind: "superseded" | "unavailable" }
> {
  if (epoch.current === issuedAt && !isOverlapping() && !reply.itinerary) return { kind: "reply", plan: reply };
  const readAt = epoch.current;
  try {
    const response = await request(`/api/v1/events/${encodeURIComponent(eventSlug)}/itinerary`);
    if (epoch.current !== readAt) return { kind: "superseded" };
    if (!response?.data || !Object.hasOwn(response.data, "itinerary")) return { kind: "unavailable" };
    const serverPlan = { itineraryId: response.data.itineraryId ?? null, itinerary: response.data.itinerary ?? null };
    // Even without a local overlap, another tab can cancel between a plan POST committing
    // and its response arriving. A plan-bearing reply is adopted only if GET confirms it.
    if (epoch.current === issuedAt && !isOverlapping() && reply.itinerary && serverPlan.itineraryId === reply.itineraryId) {
      return { kind: "reply", plan: reply };
    }
    return { kind: "server", plan: serverPlan };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Decide only from a verification read; a later local request is not itself a server plan change. */
export function verifiedReplanOutcome<I>(
  outcome: ReplanOutcome<I>,
  checked: Awaited<ReturnType<typeof reconcilePlanCompletion<I>>>,
  keptItineraryId?: string,
): { kind: "applied" | "kept" | "stale" | "failed" | "unknown" | "unavailable" | "superseded"; plan?: ServerPlan<I> } {
  if (checked.kind === "superseded") return { kind: "superseded" };
  if (outcome.kind === "failed" || outcome.kind === "busy") return { kind: "failed" };
  if (checked.kind === "unavailable") return { kind: "unknown" };
  if (outcome.kind === "stale") return { kind: "stale", ...(checked.kind === "server" && checked.plan.itinerary && checked.plan.itineraryId ? { plan: { itineraryId: checked.plan.itineraryId, itinerary: checked.plan.itinerary } } : {}) };
  if (!("plan" in checked)) return { kind: "unavailable" };
  const plan = checked.plan;
  if (!plan.itinerary || !plan.itineraryId) return { kind: "stale" };
  if (outcome.kind === "applied" && plan.itineraryId === outcome.plan.itineraryId) return { kind: "applied", plan: { itineraryId: plan.itineraryId, itinerary: plan.itinerary } };
  if (outcome.kind === "kept" && keptItineraryId && plan.itineraryId === keptItineraryId) return { kind: "kept", plan: { itineraryId: plan.itineraryId, itinerary: plan.itinerary } };
  return { kind: "stale", plan: { itineraryId: plan.itineraryId, itinerary: plan.itinerary } };
}

/** Only directions to a stop from the initiating plan need a fresh authority read.
 * FAQ and independent facility directions remain visible regardless of the local epoch.
 */
export async function mayDisplayPlanBoundDirections(
  epoch: { current: number },
  issuedAt: number,
  targetId: string | undefined,
  originalStopIds: string[],
  request: ReplanRequest,
  eventSlug: string,
  originalItineraryId: string | undefined,
): Promise<boolean> {
  if (!targetId || !originalItineraryId || !originalStopIds.includes(targetId)) return true;
  const readAt = epoch.current;
  try {
    const response = await request(`/api/v1/events/${encodeURIComponent(eventSlug)}/itinerary`);
    // Any local change during the read could have cancelled this route. Never use an older snapshot.
    if (epoch.current !== readAt || epoch.current !== issuedAt) return false;
    return response?.data?.itineraryId === originalItineraryId
      && Boolean(response.data.itinerary?.stops?.some((stop: { act_id: string }) => stop.act_id === targetId));
  } catch {
    return false;
  }
}

/** A stale plan-less tool result must not reopen an old call scene or directions. */
export function mayDisplayCallReply(stale: boolean): boolean { return !stale; }

/** Preserve independent information, not an unverified claim that a plan action completed. */
export function planReplyAfterFailedVerification(reply: {
  message?: string; plan?: { status?: string; changedBy?: string | null } | null; itinerary?: unknown; ui?: unknown;
}) {
  const clearConfirmedCancel = reply.plan?.status === "none" && reply.plan?.changedBy === "visitor_command";
  const warning = "ما قدرت أتأكد من المسار الحالي الآن. اطلب آخر تحديث للمسار.";
  const message = reply.message ?? "";
  const informational = message.split(/(?<=[.!؟؛،\n])/u).map((part) => part.trim()).filter((part) =>
    part && !/(?:ألغيت|ألغينا|ألغي|لغيت|جهزت|بنيت|أنشأت|رتبت|عدلت|بدلت|شلت|أضفت|حفظت|أبقيت|تم (?:تطبيق|إلغاء|تحديث|حفظ|تعديل)|صار (?:مسارك|جدولك)|\b(?:cancelled|canceled|removed|added|updated|changed|saved|built|applied)\b)/iu.test(part));
  return { clearConfirmedCancel, text: reply.itinerary || clearConfirmedCancel ? `${informational.join(" ")} ${warning}`.trim() : message, ui: null };
}

/** A GET /itinerary can authoritatively clear a plan; unlike a non-cancel assistant reply. */
export function applyServerPlan<S extends { itineraryId?: string; itinerary: I | null }, I>(
  state: S,
  plan: { itineraryId: string | null; itinerary: I | null },
): S {
  return { ...state, itineraryId: plan.itineraryId ?? undefined, itinerary: plan.itinerary };
}

/** An authoritative GET is owned by the server, not by an unrelated chat epoch.
 * A confirmed local cancellation still wins if React applies the queued update later.
 */
export function applyVerifiedServerPlan<S extends { itineraryId?: string; itinerary: I | null }, I>(
  state: S,
  plan: { itineraryId: string | null; itinerary: I | null },
  cancelled: boolean,
): S {
  return cancelled && plan.itinerary ? state : applyServerPlan(state, plan);
}

/** A cancelled route cannot be re-adopted by a dropped React update when a newer request starts. */
export function applyServerPlanAtEpoch<S extends { itineraryId?: string; itinerary: I | null }, I>(
  state: S,
  plan: { itineraryId: string | null; itinerary: I | null },
  currentEpoch: number,
  expectedEpoch: number,
): S {
  return !plan.itinerary || currentEpoch === expectedEpoch ? applyServerPlan(state, plan) : state;
}

/** Closing the directions sheet retires the request id used by both GPS and directions fetches. */
export function invalidateDirectionsRequest(requestSeq: { current: number }) {
  requestSeq.current += 1;
}

/** Keep conversation text, but retire old route cards and their actions after cancellation. */
export function stripCancelledPlanCards<M extends { plan?: Array<{ act_id?: string }> | null; directions?: { targetId?: string } | null; ui?: unknown; options?: Array<{ id?: string; opportunity?: unknown }> }>(
  messages: M[],
  cancelledStopIds: string[] = [],
): M[] {
  const stops = new Set(cancelledStopIds);
  return messages.map((message) => {
    const oldPlan = Boolean(message.plan?.length);
    const oldDirections = Boolean(message.directions?.targetId && stops.has(message.directions.targetId));
    const ui = Array.isArray(message.ui) && !oldPlan && !oldDirections ? retireCancelActions(message.ui) : message.ui;
    return oldPlan || oldDirections
      ? { ...message, ...(oldPlan ? { plan: null } : {}), ...(oldDirections ? { directions: null } : {}),
          ...(message.options && (oldPlan || oldDirections) ? { options: oldPlan ? undefined : message.options.filter((option) => !stops.has(option.id ?? "") && !option.opportunity) } : {}), ui: null }
      : ui !== message.ui ? { ...message, ui } : message;
  });
}

type SurfaceNode = { id: string; component: string; children?: string[]; child?: string; action?: { event?: { name?: string } } };
type SurfaceUpdate = { updateComponents: { components: SurfaceNode[] } };

/** Remove only the expired cancellation card; other A2UI cards on the surface stay usable. */
function retireCancelActions(ui: unknown[]): unknown[] {
  let changed = false;
  const result = ui.map((entry) => {
    if (!entry || typeof entry !== "object" || !("updateComponents" in entry)) return entry;
    const update = entry as SurfaceUpdate;
    if (!Array.isArray(update.updateComponents?.components)) return entry;
    const components = update.updateComponents.components;
    const byId = new Map(components.map((component) => [component.id, component]));
    const containsCancelAction = (id: string, seen = new Set<string>()): boolean => {
      if (seen.has(id)) return false;
      seen.add(id);
      const node = byId.get(id);
      return Boolean(node && (
        (node.component === "Button" && ["confirm_cancel_plan", "keep_plan"].includes(node.action?.event?.name ?? ""))
        || [...(node.children ?? []), ...(node.child ? [node.child] : [])].some((child) => containsCancelAction(child, seen))
      ));
    };
    const cancelCards = new Set(components.filter((node) => node.component === "Card" && containsCancelAction(node.id)).map((node) => node.id));
    if (!cancelCards.size) return entry;
    changed = true;
    const pruned = components.map((node) => ({
      ...node,
      ...(node.children ? { children: node.children.filter((id) => !cancelCards.has(id)) } : {}),
    }));
    const reachable = new Set<string>();
    const visit = (id: string) => {
      if (reachable.has(id)) return;
      reachable.add(id);
      const node = pruned.find((part) => part.id === id);
      if (node) for (const child of [...(node.children ?? []), ...(node.child ? [node.child] : [])]) visit(child);
    };
    visit("root");
    return { ...entry, updateComponents: { ...update.updateComponents, components: pruned.filter((node) => reachable.has(node.id)) } };
  });
  return changed ? result : ui;
}
