import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { Site } from "@/engine/site.ts";
import { buildRoute, moveStop } from "@/engine/route.ts";
import { prisma } from "@/lib/db";
import { clock12, clockRange12 } from "@/lib/clock-format";
import { loadSessionCatalog } from "@/lib/db-catalog";
import { assistantRequestSchema } from "@/lib/api-contracts";
import {
  applyAgentModification,
  chatReply,
  decide,
  findActivityTarget,
  isLostChild,
  isMedicalDistress,
  isCancelEntirePlanMessage,
  shortPlanClarificationMinutes,
  explicitPlanConstraintReply,
  normalizeArabicText,
  isProposalDecisionMessage,
  arabicYears,
  namedActivity,
  isRecommendationQuery,
  listAlternatives,
  detailActivityMatch,
  upcomingSchedule,
  venueFaqTopics,
  namedDirectionTargets,
  nextStop,
  searchActivities,
  sourceForLocation,
  redactConversationText,
  sourceForActivity,
  toEngineItinerary,
  impliedRequest,
  isOpportunityRequest,
  shortAnswer,
  type StoredItinerary,
} from "@/lib/assistant";
import { parseNavigation } from "@/lib/navigation-intent";
import { prototypeScenariosEnabled, scheduleForVisit } from "@/lib/prototype-mode";
import { compareOptions, comparisonFacts, findComparison, pickFromComparison, type Comparison } from "@/lib/compare";
import { findOpportunities, opportunityFacts, opportunityLine, opportunitySay, remainingResources, resourcesLine, type OpportunityAnalysis } from "@/lib/opportunities";
import { parseSaidWindow, resolveSaidWindow, windowNote } from "@/lib/visit-window";
import { composeReply } from "@/lib/llm";
import { guardrailReply, guardrailTopic } from "@/lib/agent-guardrails";
import { mergeVisitorPreferences, recordSessionPlan, visitorVisitCount } from "@/lib/visitor-store";
import { buildVisitorBrief, clockText, compactSources, minutesText } from "@/lib/agent-persona";
import { stationsCount } from "@/lib/ar-count";
import { actionToVisitorMessage, buildAssistantSurface, validateA2uiMessages, type A2uiMessage } from "@/lib/a2ui";
import { claimPlanEpoch, PlanChangedError } from "@/lib/plan-epoch";
import { resolveCancelConfirmation } from "@/lib/plan-cancel-confirmation";
import { getChatHistory, rememberChatTurn } from "@/lib/chat-history";
import { contextExpiresAt, mergeAssistantContext, readAssistantContext, reconcileConcurrentPendingCancel, type AssistantContext } from "@/lib/assistant-context";
import { getEventClock } from "@/lib/event-clock";
import { getVisitorToken, resolveVisitorSession } from "@/lib/visitor-auth";
import { resolveVisitWindow, visitNowMinute } from "@/lib/visitor-profile";
import { venueWeather } from "@/lib/live-weather";
import { enforceRateLimit } from "@/lib/rate-limit";
import { jsonError as contractError } from "@/lib/api-response";
import { jsonData } from "@/lib/api-response";
import { activeLiveEvents } from "@/lib/active-live-events";
import { isMeasuredCrowd, loadCurrentCrowdSnapshots } from "@/lib/live-updates";
import { describeWalkingBrief, fuzzyActivityTarget, likelyOrigin, walkingBrief, type WalkingBrief } from "@/lib/walking-brief";
import { applyUnderstanding, asksForPlan, asksForRecommendation, describesVisit, followUpQuestion, planAssumptions, understandMessage, type ReplyLanguage } from "@/lib/visitor-understanding";
import { conversationPlanIntent, instantPlanDraft, notedFacts, visitStarted } from "@/lib/conversation-plan";
import { categoryLabel, detectCategory, isRestRequest, nearestCalm, nearestInCategory, splitOriginTarget, zoneFromText, type PlaceCategory } from "@/lib/place-categories";
import { extractVisitorUnderstanding, useLlmBreakerFor } from "@/lib/llm";
import { fitReasons } from "@wanees/engine/matching";
import { originPhrase, resolvePosition, spokenPositionValid } from "@/lib/visitor-position";
import { kioskPosition } from "@/lib/kiosk";
import { linkGrantState } from "@/lib/visitor-link";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ eventSlug: string }> };

function jsonError(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

function dateForPlanMinute(base: Date, startMinute: number, minute: number) {
  return new Date(base.getTime() + (minute - startMinute) * 60_000);
}

function describeNextStop(plan: ReturnType<typeof toEngineItinerary> | null, nowMin: number) {
  const stop = nextStop(plan, nowMin);
  return stop ? { activityId: stop.act_id, name: stop.name, start: stop.start, end: stop.end, zone: stop.zone } : null;
}

function crowdSourceRows(
  snapshots: Array<{ level: number; source: string; confidence: number; observedAt: Date; zone: { stableKey: string; nameAr: string } }>,
  site: Site,
  plan: ReturnType<typeof toEngineItinerary> | null,
  nowMin: number,
  allowSimulation: boolean,
) {
  if (snapshots.length) {
    return snapshots.map((snapshot) => ({
      zone: snapshot.zone.stableKey,
      zoneName: snapshot.zone.nameAr,
      level: snapshot.level,
      source: snapshot.source.toLowerCase(),
      confidence: snapshot.confidence,
      observedAt: snapshot.observedAt.toISOString(),
    }));
  }
  if (!allowSimulation) return [];
  const zones = [...new Set((plan?.stops ?? []).filter((stop) => stop.end > nowMin).map((stop) => stop.zone))];
  return zones.map((zoneId) => ({
    zone: zoneId,
    zoneName: site.zones.get(zoneId)?.name ?? zoneId,
    level: site.crowd(zoneId, nowMin),
    source: "simulated",
    confidence: 0.35,
    observedAt: new Date().toISOString(),
  }));
}

function sourceRowsForPlan(plan: ReturnType<typeof toEngineItinerary> | null, site: Site, catalogVersionId: string) {
  return (plan?.stops ?? []).map((stop) => {
    const activity = site.activities.get(stop.act_id);
    return activity ? { ...sourceForActivity(activity, catalogVersionId), zoneName: site.zones.get(activity.zone)?.name ?? activity.zone } : null;
  }).filter((source): source is NonNullable<typeof source> => Boolean(source));
}

function diffPlans(before: ReturnType<typeof toEngineItinerary>, after: ReturnType<typeof toEngineItinerary>) {
  const beforeById = new Map(before.stops.map((stop) => [stop.act_id, stop]));
  const afterById = new Map(after.stops.map((stop) => [stop.act_id, stop]));
  const removed = before.stops.filter((stop) => !afterById.has(stop.act_id)).map((stop) => ({ id: stop.act_id, name: stop.name }));
  const added = after.stops.filter((stop) => !beforeById.has(stop.act_id)).map((stop) => ({ id: stop.act_id, name: stop.name }));
  const moved = after.stops.filter((stop) => {
    const previous = beforeById.get(stop.act_id);
    return previous && (previous.start !== stop.start || previous.end !== stop.end);
  }).map((stop) => ({ id: stop.act_id, name: stop.name }));
  return { changed: removed.length > 0 || added.length > 0 || moved.length > 0, removed, added, moved };
}

function formatSchedule(schedule: { type: "slots"; slots: number[] } | { type: "continuous"; from: number; to: number }) {
  return schedule.type === "slots" ? schedule.slots.map((slot) => clock12(slot)).join("، ") : clockRange12(schedule.from, schedule.to);
}

// A kiosk reading a linked phone visit may answer about that plan; anything that would change it stays on the phone.
const LINKED_READ_ONLY_REFUSED = new Set(["build", "add", "shorten", "remove", "swap", "alternatives", "profile"]);

/** The phone visit behind a kiosk's redeemed link grant (audit 4.3/5.1), when the link is still live. */
async function linkedVisit(grantId: string, kioskSessionId: string, eventId: string, catalogVersionId: string, now: Date) {
  const grant = await prisma.visitorLinkGrant.findFirst({
    where: { id: grantId, eventId, redeemedBySessionId: kioskSessionId },
    select: { id: true, expiresAt: true, redeemedAt: true, lastUsedAt: true, revokedAt: true, session: { select: { id: true, deletedAt: true, expiresAt: true, catalogVersionId: true, preferences: true } } },
  });
  if (!grant || linkGrantState(grant, now) !== "active") return null;
  const owner = grant.session;
  if (owner.deletedAt || owner.expiresAt.getTime() <= now.getTime() || owner.catalogVersionId !== catalogVersionId) return null;
  await prisma.visitorLinkGrant.updateMany({ where: { id: grant.id, revokedAt: null }, data: { lastUsedAt: now } });
  return owner;
}

async function loadLatestItinerary(sessionId: string, eventId: string, catalogVersionId: string) {
  return prisma.itinerary.findFirst({
    where: { sessionId, eventId, catalogVersionId, status: "active" },
    orderBy: { generatedAt: "desc" },
    include: {
      items: {
        orderBy: { sequence: "asc" },
        include: { activity: { include: { zone: true } } },
      },
    },
  });
}

export async function POST(request: Request, context: Context) {
  const startedAt = Date.now();
  const { eventSlug } = await context.params;
  if (!getVisitorToken(request)) return jsonError("SESSION_TOKEN_REQUIRED", "يلزم رمز جلسة الزيارة.", 401);

  const session = await resolveVisitorSession(eventSlug, request);
  if (!session) return jsonError("SESSION_NOT_FOUND", "جلسة الزيارة غير موجودة أو انتهت.", 404);
  useLlmBreakerFor(session.id);

  const rate = await enforceRateLimit(request, { scope: `assistant:${eventSlug}:${session.id}`, limit: 30 });
  if (!rate.allowed) {
    const response = contractError(request, "RATE_LIMITED", "تم تجاوز عدد رسائل المرشد. حاول بعد قليل.", 429);
    response.headers.set("retry-after", String(rate.retryAfterSeconds));
    return response;
  }

  const parsed = assistantRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "INVALID_REQUEST", message: "رسالة المرشد غير صالحة.", details: parsed.error.flatten() } },
      { status: 400 },
    );
  }

  const catalogResult = await loadSessionCatalog(eventSlug, session.catalogVersionId);
  if (!catalogResult || catalogResult.catalogVersionId !== session.catalogVersionId) {
    return jsonError("CATALOG_VERSION_UNAVAILABLE", "نسخة الكتالوج المرتبطة بالجلسة غير متاحة.", 409);
  }

  const clock = getEventClock({
    eventSlug,
    startsAt: catalogResult.eventStartsAt,
    endsAt: catalogResult.eventEndsAt,
    timezone: catalogResult.venueTimezone,
    openingFrom: catalogResult.catalog.site.opening.from,
    openingTo: catalogResult.catalog.site.opening.to,
  });
  const visit = resolveVisitWindow(catalogResult.catalog, session.preferences, clock.nowMinute);
  const profile = visit.profile;
  // V9.4: a visit said for before the opening keeps its hours; the scenario's schedule is placed on them.
  let site = new Site(scheduleForVisit(catalogResult.catalog, session.preferences?.startMinute));
  const latest = await loadLatestItinerary(session.id, session.eventId, session.catalogVersionId);
  const currentPlan = latest
    ? toEngineItinerary(latest as unknown as StoredItinerary, catalogResult.catalog, profile)
    : null;
  let nowMin = visitNowMinute(visit, clock.nowMinute);
  const persistedContext = readAssistantContext(session.assistantContext, session.assistantContextExpiresAt);
  // V9.1: the item the visitor means on their screen («الثانية», «هذي», «كيف أروح له؟»). The client sends
  // its catalog id; here it becomes what «it» refers to, exactly like the last suggestion in a chat.
  const focusItem = parsed.data.focus?.itemId ?? null;
  const focusActivityId = focusItem && site.activities.has(focusItem) ? focusItem : null;
  const focusLocationId = focusItem && !focusActivityId && site.locations.has(focusItem) ? focusItem : null;
  const focusZoneId = focusItem && !focusActivityId && !focusLocationId && site.zones.has(focusItem) ? focusItem : null;
  const storedContext = focusActivityId
    ? mergeAssistantContext(persistedContext, { lastSuggestedActivityId: focusActivityId, lastSearchIds: [focusActivityId, ...(persistedContext?.lastSearchIds ?? []).filter((id) => id !== focusActivityId)] })
    : focusLocationId ? mergeAssistantContext(persistedContext, { lastLocationIds: [focusLocationId] }) : persistedContext;
  let contextToPersist: AssistantContext | null = storedContext;
  let contextChanged = Boolean(session.assistantContext && !persistedContext);
  const pendingChange = storedContext?.pendingStopChange;
  const activePendingChange = pendingChange?.itineraryId === latest?.id ? pendingChange : undefined;
  // A2UI: a tapped card button arrives as an A2UI action and becomes a deterministic visitor message.
  const saidMessage = parsed.data.message ?? (parsed.data.action
    ? actionToVisitorMessage(parsed.data.action.action, (activityId) => site.activities.get(activityId)?.name)
    : null);
  if (!saidMessage) return jsonError("A2UI_ACTION_UNSUPPORTED", "هذا الإجراء يُنفّذ في التطبيق نفسه أو يشير لنشاط غير موجود.", 400);
  const medicalDistress = isMedicalDistress(saidMessage);
  // V9.5: destructive cancel-all is two-phase. The classifier (fail-closed, corpus-tested)
  // only routes to a confirmation card; the archive itself commits from the card's
  // deterministic button action or from a short «نعم» answering that card. A misread
  // free-text message can therefore never destroy the visitor's plan.
  // A kiosk holding a live link grant is read-only: let the main path refuse the change instead.
  const cancelAction = parsed.data.action?.action;
  const pendingCancel = storedContext?.pendingCancelChange;
  const preCancelGuards = !medicalDistress && !isLostChild(saidMessage) && !guardrailTopic(saidMessage) && parsed.data.linkGrantId == null;
  const cancelDecision = preCancelGuards ? resolveCancelConfirmation(pendingCancel, latest?.id,
    cancelAction ?? null, parsed.data.message ?? null) : null;
  // An unbound or expired button is not a visitor command; never turn it into a fresh ask.
  if ((cancelAction?.name === "confirm_cancel_plan" || cancelAction?.name === "keep_plan") && !cancelDecision) {
    return jsonError("CANCEL_CONFIRMATION_STALE", "انتهى تأكيد الإلغاء أو تغيّر الجدول. اطلب الإلغاء من جديد.", 409);
  }
  const confirmedCancel = cancelDecision === "confirm";
  const keptCancel = cancelDecision === "keep";
  const cancelAsk = !confirmedCancel && !keptCancel && preCancelGuards && isCancelEntirePlanMessage(saidMessage);
  const tooShort = !confirmedCancel && !keptCancel && !cancelAsk && parsed.data.message ? shortPlanClarificationMinutes(saidMessage) : null;
  if (confirmedCancel || keptCancel || cancelAsk || tooShort != null) {
    const storedLanguage = (session.preferences?.replyLanguage ?? null) as ReplyLanguage | null;
    const language = parsed.data.language ?? understandMessage(saidMessage, storedLanguage).language;
    let answer = "";
    const redacted = redactConversationText(saidMessage);
    const retentionExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    // The confirmation card for a cancel routed from free text (V9.5); null when we are not asking.
    let cancelSurface: A2uiMessage[] | null = null;
    const cancelSurfaceId = cancelAsk && latest ? `wanees_${crypto.randomUUID().replace(/-/g, "")}` : null;
    const planStatus = latest ? "unchanged" : "none";
    const staleConfirmation = new Error("cancel confirmation was consumed before commit");
    try {
      await prisma.$transaction(async (tx) => {
      // Every special reply serializes on the session row before reading/writing the pending
      // confirmation. A late keep/short reply may not erase a newer question it never saw.
      if (confirmedCancel) {
        if (!await claimPlanEpoch(tx, session.id, session.planGeneration)) throw new PlanChangedError();
      } else {
        await tx.visitorSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
      }
      const currentSession = await tx.visitorSession.findUnique({
        where: { id: session.id },
        select: { assistantContext: true, assistantContextExpiresAt: true, planGeneration: true },
      });
      const liveContext = readAssistantContext(currentSession?.assistantContext, currentSession?.assistantContextExpiresAt);
      if (cancelAsk && currentSession?.planGeneration !== session.planGeneration) throw new PlanChangedError();
      if (keptCancel && resolveCancelConfirmation(liveContext?.pendingCancelChange, latest?.id, cancelAction ?? null, parsed.data.message ?? null) !== "keep") {
        throw staleConfirmation;
      }
      // The reply reflects what was actually archived, including a withdrawn proposal.
      let archived = 0;
      if (confirmedCancel) {
        // Re-check the issued card after acquiring the session lock; a concurrent intervening
        // reply may have consumed it while this request was waiting to commit.
        if (resolveCancelConfirmation(liveContext?.pendingCancelChange, latest?.id, cancelAction ?? null, parsed.data.message ?? null) !== "confirm") {
          throw staleConfirmation;
        }
        archived = (await tx.itinerary.updateMany({
          where: { sessionId: session.id, eventId: session.eventId, status: { in: ["active", "proposed"] } },
          data: { status: "cancelled", decisionAt: new Date() },
        })).count;
      }
      if (confirmedCancel) {
        answer = explicitPlanConstraintReply(language, { cancelAll: true, hasActivePlan: archived > 0 });
      } else if (keptCancel) {
        answer = explicitPlanConstraintReply(language, { cancelKept: true });
      } else if (cancelAsk) {
        answer = explicitPlanConstraintReply(language, { cancelConfirm: true, hasActivePlan: Boolean(latest) });
        if (latest && cancelSurfaceId) cancelSurface = buildAssistantSurface({
          surfaceId: cancelSurfaceId,
          intent: "modify", sources: [], cancelConfirm: true,
        }) ?? null;
        if (cancelSurface && validateA2uiMessages(cancelSurface).length > 0) cancelSurface = null;
      } else {
        answer = explicitPlanConstraintReply(language, { minutes: tooShort! });
      }
      await tx.conversationTurn.createMany({ data: [
        { sessionId: session.id, role: "user", redactedContent: redacted, retentionExpiresAt },
        { sessionId: session.id, role: "assistant", redactedContent: answer, retentionExpiresAt },
      ] });
      await tx.assistantEvent.create({ data: {
        sessionId: session.id, eventId: session.eventId,
        intent: confirmedCancel || cancelAsk ? "remove" : "build",
        toolName: confirmedCancel || cancelAsk ? "modify_itinerary" : null,
        resultType: confirmedCancel ? "ANSWER" : "CLARIFICATION",
        sourceCount: 0, latencyMs: Date.now() - startedAt,
      } });
      await tx.visitorSession.update({
        where: { id: session.id },
        data: {
          lastSeenAt: new Date(),
          // A confirmed cancel wipes the assistant context (a fresh start); the confirmation question
          // itself is remembered so the next short «نعم»/«لا» resolves it, and any other message clears it.
          ...(confirmedCancel ? { assistantContext: Prisma.JsonNull, assistantContextExpiresAt: null } : {}),
          ...(cancelAsk || keptCancel ? {
            assistantContext: mergeAssistantContext(liveContext, { pendingCancelChange: cancelAsk && latest && cancelSurface && cancelSurfaceId
              ? { itineraryId: latest.id, surfaceId: cancelSurfaceId, askedAt: new Date().toISOString() } : null }),
            assistantContextExpiresAt: contextExpiresAt(),
          } : {}),
          // Even a too-short-plan clarification is an intervening reply: it consumes the
          // pending cancellation question so a later unrelated «نعم» cannot archive the plan.
          ...(tooShort != null ? {
            assistantContext: mergeAssistantContext(liveContext, { pendingCancelChange: null }),
            assistantContextExpiresAt: contextExpiresAt(),
          } : {}),
        },
      });
      });
    } catch (error) {
      if (error === staleConfirmation) {
        return jsonError("CANCEL_CONFIRMATION_STALE", "انتهى تأكيد الإلغاء أو تغيّر السؤال. اطلب الإلغاء من جديد.", 409);
      }
      if (error instanceof PlanChangedError) {
        return jsonError("PLAN_CHANGED", "تغيّر جدولك أثناء التأكيد. اطلب إلغاءه من جديد.", 409);
      }
      throw error;
    }
    rememberChatTurn(session.id, redacted, answer);
    return jsonData(request, {
      message: answer, say: answer, offerSay: null, ui: cancelSurface,
      intent: confirmedCancel || cancelAsk ? "remove" : "build", tool: confirmedCancel || cancelAsk ? "modify_itinerary" : null,
      confidence: "high", needsClarification: !confirmedCancel,
      itineraryId: confirmedCancel ? null : latest?.id ?? null,
      itinerary: null, proposal: null,
      next: confirmedCancel ? null : describeNextStop(currentPlan, nowMin),
      sources: [], warnings: [], directions: null, map: null, handoff: null, clock,
      position: null, understanding: { language, assumptions: [], question: null },
      plan: { status: confirmedCancel ? "none" : planStatus, changedBy: confirmedCancel ? "visitor_command" : null },
      resources: null, comparison: null, opportunity: null,
    }, { persistence: "postgresql", catalogVersionId: session.catalogVersionId, generatedAt: new Date().toISOString(), retention: "conversation_turns_expire_after_24h" });
  }
  // V9.1 (the meaning before the words): «المطعم غالي» is a request for a cheaper one, «عيالي طفشوا» for
  // something livelier, «بعيد» for something closer. The engine works on the plain request; the visitor's
  // own words are what the conversation log keeps.
  // The confirmation question is asked once (V9.5): a message that neither answers it nor asks again
  // closes it, so a later unrelated «نعم» — answering a suggestion, say — can never archive the plan.
  if (persistedContext?.pendingCancelChange && !confirmedCancel && !keptCancel && !cancelAsk) {
    contextToPersist = mergeAssistantContext(contextToPersist, { pendingCancelChange: null });
    contextChanged = true;
  }
  // Symptoms are classified from the visitor's actual words, before an implied complaint
  // («بعيد» → «أبي شي أقرب») can replace them with a harmless search request.
  const implied = parsed.data.message && !medicalDistress ? impliedRequest(saidMessage, site, currentPlan, nowMin, focusActivityId ?? persistedContext?.lastSuggestedActivityId) : null;
  const visitorMessage = implied?.message ?? saidMessage;
  // A suggestion WANEES made is waiting for an answer: a short yes adds it, a short no is remembered.
  const pendingOpportunityId = persistedContext?.lastOpportunityId && site.activities.has(persistedContext.lastOpportunityId) ? persistedContext.lastOpportunityId : null;
  // V9.4: the map and directions are understood on their own, before anything else is read into the
  // sentence: an origin and a destination, the next stop of the plan, the whole route, or just the map.
  const navRequest = parsed.data.message && !medicalDistress ? parseNavigation(saidMessage, site, { plan: currentPlan, nowMin, focusId: focusItem }) : null;
  const opportunityAnswer = !medicalDistress && pendingOpportunityId && parsed.data.message && !activePendingChange && !navRequest ? shortAnswer(saidMessage) : null;
  if (persistedContext?.lastOpportunityId) {
    // Answered or not, the question is asked once: the next message closes it. «لا لا، أبي شي أرخص»
    // refuses it and asks for something else: the refusal is remembered, and the rest is a new request.
    const refusedInPassing = pendingOpportunityId && !opportunityAnswer && /^(?:لا|لأ|no)(?:[\s،,.!]|$)/i.test(saidMessage.trim());
    contextToPersist = mergeAssistantContext(contextToPersist, {
      lastOpportunityId: null,
      ...(refusedInPassing ? { declinedOpportunityIds: [...(persistedContext.declinedOpportunityIds ?? []), pendingOpportunityId] } : {}),
    });
    contextChanged = true;
  }
  const channel = parsed.data.channel ?? "text";
  // The live call and the browser-voice fallback: the visitor speaks, and there is no card button to tap.
  const spoken = channel === "call" || channel === "voice";
  const history = getChatHistory(session.id);
  const previousAssistantTurn = [...history].reverse().find((turn) => turn.role === "assistant")?.text;
  // «اعتمده» typed in the chat: a proposal is accepted only from its card (the replan route checks it
  // is still open). Answer deterministically from the stored state, and never search for «اقتراح».
  const typedProposalDecision = !medicalDistress && channel !== "call" && !activePendingChange && !opportunityAnswer && isProposalDecisionMessage(visitorMessage);
  const openProposal = typedProposalDecision
    ? await prisma.itinerary.findFirst({
      where: { sessionId: session.id, eventId: session.eventId, status: "proposed", OR: [{ proposalExpiresAt: null }, { proposalExpiresAt: { gt: new Date() } }] },
      select: { id: true },
    })
    : null;
  let decision: Awaited<ReturnType<typeof decide>> = typedProposalDecision
    ? { intent: "chat", tool: null, confidence: "high", needsClarification: false }
    : opportunityAnswer === "yes" && pendingOpportunityId
      ? { intent: "add", tool: "modify_itinerary", targetId: pendingOpportunityId, confidence: "high", needsClarification: false }
      : opportunityAnswer === "no"
        ? { intent: "opportunity", tool: "find_opportunities", confidence: "high", needsClarification: false }
        : await decide(visitorMessage, site, currentPlan, profile, nowMin, storedContext, activePendingChange, previousAssistantTurn);
  // The item on the screen is the target when the visitor named no other activity («أضفها», «بدّلها»).
  if (focusActivityId && !opportunityAnswer && !namedActivity(visitorMessage, site)) {
    const upcomingFocus = Boolean(currentPlan?.stops.some((stop) => stop.act_id === focusActivityId && stop.start > nowMin));
    if (decision.intent === "add" || decision.intent === "explain" || (["remove", "swap", "alternatives"].includes(decision.intent) && upcomingFocus)) {
      decision = { ...decision, targetId: focusActivityId, ambiguousTargetIds: undefined, needsClarification: false };
    }
  }

  // ————— Audit 1.1/1.2/1.7: understand the visitor from their own words, on every message —————
  // The reply language follows the visitor (Saudi Arabic by default); facts change the stored
  // preferences only for conversational messages, never for commands such as «بدّل… بشي أرخص».
  const storedLanguage = (session.preferences?.replyLanguage ?? null) as ReplyLanguage | null;
  const isTypedMessage = Boolean(parsed.data.message);
  let understood = understandMessage(visitorMessage, storedLanguage);
  // A language the visitor picked on the screen (a kiosk button) wins; else the words decide.
  const language: ReplyLanguage = parsed.data.language ?? (isTypedMessage ? understood.language : storedLanguage ?? "ar");
  const english = language !== "ar";
  // Place categories (audit 1.5): «ابي مطعم», «انا عند جناح افريقيا، دلني على المطاعم».
  const originSplit = isTypedMessage ? splitOriginTarget(visitorMessage) : null;
  // A kiosk never moves: its own node is the origin, whatever is said or sent (audit 5.2).
  const atKiosk = kioskPosition(session);
  // «أنا عند KSA1، دلني على…»: the gate or zone the visitor named is where they are (a stop of the plan
  // used as the origin of a leg is not a statement about where they stand).
  const navOriginZone = navRequest?.kind === "route" && navRequest.from?.zone && !navRequest.fromStop && site.zones.has(navRequest.from.zone) ? navRequest.from.zone : null;
  const spokenOriginZone = atKiosk ? null : navOriginZone ?? (originSplit ? zoneFromText(site, originSplit.originText) : null);
  // Audit 3.1: where the visitor is. A place said in this message wins, then a fresh GPS or kiosk node
  // (validated against this event's walkway graph), then a place said in the last 20 minutes.
  const positionAt = new Date();
  const requestedPosition = atKiosk ?? parsed.data.position;
  const devicePosition = requestedPosition ? resolvePosition(site, requestedPosition, positionAt) : null;
  const rememberedZone = atKiosk ? null : spokenPositionValid(storedContext?.spokenPosition, positionAt, site);
  const here: { zone: string; source: "gps" | "kiosk" | "spoken"; name: string } | null = spokenOriginZone
    ? { zone: spokenOriginZone, source: "spoken", name: site.zones.get(spokenOriginZone)?.name ?? spokenOriginZone }
    : devicePosition?.ok ? { zone: devicePosition.position.zone, source: devicePosition.position.source, name: devicePosition.position.label }
    : rememberedZone ? { zone: rememberedZone, source: "spoken", name: site.zones.get(rememberedZone)?.name ?? rememberedZone }
    : null;
  if (spokenOriginZone) {
    contextToPersist = mergeAssistantContext(contextToPersist, { spokenPosition: { zone: spokenOriginZone, at: positionAt.toISOString() } });
    contextChanged = true;
  }
  /** The origin for walking answers: the visitor's position, else their stop, start point or the gate. */
  const visitorOrigin = () => {
    if (here) return here;
    const fallback = likelyOrigin(site, currentPlan?.stops ?? [], nowMin, session.preferences?.startPointId);
    return fallback ? { zone: fallback.zone, source: fallback.source, name: site.zones.get(fallback.zone)?.name ?? fallback.zone } : null;
  };
  // «تعبت ابي اقعد» (audit 1.6): somewhere to sit or a calm spot nearby, and an offer to shorten.
  // An explicit change («تعبت، قلّل الجولة») stays a change: rest only answers «where can I sit».
  const resting = isTypedMessage && !typedProposalDecision && !isLostChild(visitorMessage) && isRestRequest(visitorMessage)
    && !["shorten", "remove", "swap", "add", "move", "opportunity", "build", "help"].includes(decision.intent);
  // Before the first plan, a sentence that describes the visit (who, and how long or what they want) is a
  // request to plan it: «عشاء» in it is one of the wishes, not a search for restaurants.
  const visitBrief = isTypedMessage && !latest && (describesVisit(understood) || (asksForPlan(visitorMessage) && understood.wantsPlan));
  const category: PlaceCategory | null = resting ? "seating" : isTypedMessage && !typedProposalDecision && !isLostChild(visitorMessage) && !visitBrief
    && !["faq", "help", "schedule", "alternatives", "add", "remove", "swap", "shorten", "move", "opportunity", "explain"].includes(decision.intent)
    && !(decision.intent === "location" && decision.locationId && !detectCategory(originSplit?.targetText ?? visitorMessage))
    && !(decision.intent === "search" && detailActivityMatch(visitorMessage, site).subject)
    && !namedActivity(visitorMessage, site)
    ? detectCategory(originSplit?.targetText ?? visitorMessage)
    : null;
  // An inferred request («عيالي طفشوا» → something livelier) is the engine's paraphrase, not the visitor's
  // words: it is acted on, and never stored as a fact about them («لا تخترع اهتمامًا لم يذكره»).
  const conversational = isTypedMessage && !implied && !typedProposalDecision && !category && !isLostChild(visitorMessage) && !guardrailTopic(visitorMessage)
    && !namedActivity(visitorMessage, site) && !/سعر|بكم|كم مد|متى|how much|price|cost|when/i.test(visitorMessage)
    && ["chat", "unknown", "build", "profile", "search", "status"].includes(decision.intent);
  if (conversational && !latest && !understood.wantsPlan && visitorMessage.trim().split(/\s+/).length >= 3) {
    // The model may add what the words support (validated; never an invented interest). Bounded at 3 s.
    understood = await extractVisitorUnderstanding(visitorMessage, understood).catch(() => understood);
  }
  if (parsed.data.linkGrantId) {
    const owner = await linkedVisit(parsed.data.linkGrantId, session.id, session.eventId, session.catalogVersionId, positionAt);
    if (!owner) return jsonError("LINK_ENDED", "انتهى الربط مع الجوال. اطلب رمز جديد من جوالك.", 410);
    if (LINKED_READ_ONLY_REFUSED.has(decision.intent) || decision.intent === "status" || decision.intent === "explain") {
      const ownerProfile = resolveVisitWindow(catalogResult.catalog, owner.preferences, clock.nowMinute).profile;
      const ownerLatest = await loadLatestItinerary(owner.id, session.eventId, session.catalogVersionId);
      const linkedPlan = ownerLatest ? toEngineItinerary(ownerLatest as unknown as StoredItinerary, catalogResult.catalog, ownerProfile) : null;
      const next = describeNextStop(linkedPlan, nowMin);
      const english = language !== "ar";
      const upcoming = (linkedPlan?.stops ?? []).filter((stop) => stop.end > nowMin);
      const message = LINKED_READ_ONLY_REFUSED.has(decision.intent)
        ? english ? "This screen shows your plan read-only. Change it from your phone." : "هذي الشاشة تعرض مسارك للقراءة فقط. عدّله من جوالك."
        : !next
          ? english ? "Your phone has no plan yet." : "ما فيه مسار في جوالك للحين."
          : decision.intent === "explain" && upcoming.length
            ? `${english ? "Your plan" : "مسارك"}: ${upcoming.map((stop) => `«${stop.name}» ${clockText(stop.start, english ? "en" : "ar")}`).join("، ")}.`
            : english
              ? `Your next stop is «${next.name}» at ${clockText(next.start, "en")}.`
              : `محطتك الجاية «${next.name}» الساعة ${clockText(next.start)}.`;
      return jsonData(request, {
        message,
        ui: null,
        intent: decision.intent,
        tool: LINKED_READ_ONLY_REFUSED.has(decision.intent) ? null : "get_itinerary_status",
        confidence: "high",
        needsClarification: false,
        itineraryId: null,
        itinerary: null,
        proposal: null,
        next,
        sources: LINKED_READ_ONLY_REFUSED.has(decision.intent) ? [] : sourceRowsForPlan(linkedPlan, site, session.catalogVersionId),
        warnings: [],
        directions: null,
        handoff: null,
        clock,
        position: here ? { zone: here.zone, source: here.source } : null,
        understanding: { language, assumptions: [], question: null },
        linked: { scope: "read" },
      }, { persistence: "postgresql", catalogVersionId: session.catalogVersionId, generatedAt: new Date().toISOString() });
    }
  }
  const closingMinute = ((value: number) => (value < 100 ? value * 60 : value))(catalogResult.catalog.site.opening.to);
  const openingMinute = ((value: number) => (value < 100 ? value * 60 : value))(catalogResult.catalog.site.opening.from);
  const applied = conversational ? applyUnderstanding(session.preferences, understood, Math.max(0, closingMinute - clock.nowMinute)) : null;
  // V9.1: «بجي من الساعة 12 إلى 4» is an arrival and a departure time. The length always applies; the
  // start applies while the visit has not begun (a plan under way keeps its start and gets the new end).
  const startedVisit = visitStarted(currentPlan, nowMin);
  const saidWindow = conversational ? parseSaidWindow(visitorMessage) : null;
  const resolvedWindow = saidWindow ? resolveSaidWindow(saidWindow, { from: openingMinute, to: closingMinute }, clock.nowMinute, prototypeScenariosEnabled()) : null;
  const windowStart = resolvedWindow && applied && (!latest || !startedVisit) ? resolvedWindow.startMinute : null;
  if (applied && resolvedWindow) {
    const minutes = windowStart != null ? resolvedWindow.durationMin : Math.max(30, resolvedWindow.endMinute - profile.start_min);
    if (applied.preferences.availableMinutes !== minutes && !applied.changed.includes("availableMinutes")) applied.changed.push("availableMinutes");
    applied.preferences.availableMinutes = minutes;
  }
  const learned = applied?.changed ?? [];
  const preferencesNow = applied ? { ...session.preferences, ...applied.preferences, ...(windowStart != null ? { startMinute: windowStart } : {}) } : session.preferences;
  if (learned.length || windowStart != null || (isTypedMessage && language !== storedLanguage)) {
    const data = applied
      ? {
        companions: applied.preferences.companions, partySize: applied.preferences.partySize, youngestChildAge: applied.preferences.youngestChildAge,
        childAges: applied.preferences.childAges, likes: applied.preferences.likes, unmatchedInterests: applied.preferences.unmatchedInterests,
        avoidTags: applied.preferences.avoidTags, interests: applied.preferences.interests, mood: applied.preferences.mood,
        budgetMaxCents: applied.preferences.budgetMaxCents, availableMinutes: applied.preferences.availableMinutes,
        mobility: applied.preferences.mobility, replyLanguage: language,
        ...(windowStart != null ? { startMinute: windowStart } : {}),
      }
      : { replyLanguage: language };
    await prisma.visitorPreference.upsert({
      where: { sessionId: session.id },
      update: data,
      create: { sessionId: session.id, interests: [], ...data },
    });
    // A registered visitor's next visit starts from what they told the assistant today.
    if (session.visitor?.id && applied && (learned.includes("partySize") || learned.includes("youngestChildAge"))) {
      await mergeVisitorPreferences(session.visitor.id, { partySize: applied.preferences.partySize, youngestChildAge: applied.preferences.youngestChildAge }).catch(() => {});
    }
  }
  // V9.1: «معي ولدي وأبي شي ممتع» asks for something to do. It is answered with suggestions and their age
  // limits (what was said about the party is kept), not with a whole schedule and not with a question.
  const wantsSuggestion = conversational && isTypedMessage && asksForRecommendation(visitorMessage, understood, Boolean(saidWindow));
  const planIntent = conversational
    ? conversationPlanIntent({ intent: decision.intent, understood, changed: learned, hasPlan: Boolean(latest), categoryRequest: Boolean(category), recommendation: wantsSuggestion })
    : null;
  if (wantsSuggestion && !category && ["chat", "unknown", "build", "profile", "status"].includes(decision.intent)) {
    decision = { ...decision, intent: "search", tool: "search_event_content", needsClarification: false };
  }
  if (planIntent) decision = { ...decision, intent: planIntent, tool: planIntent === "build" ? "build_itinerary" : "update_visit_details", needsClarification: false };
  if (resting) decision = { ...decision, intent: "rest", tool: null, needsClarification: false };
  else if (category) decision = { ...decision, intent: ["food", "shopping", "shows"].includes(category) && !/وين|اين|اقرب|قريب|دلني|where|nearest|closest|near/i.test(visitorMessage) ? "search" : "location", needsClarification: false };
  // The profile every plan built from this message uses: what is stored plus what was just understood.
  const understoodVisit = applied ? resolveVisitWindow(catalogResult.catalog, preferencesNow, clock.nowMinute) : visit;
  if (windowStart != null) {
    // The hours just said decide the schedule the planner sees and where «now» stands in the visit.
    site = new Site(scheduleForVisit(catalogResult.catalog, windowStart));
    nowMin = visitNowMinute(understoodVisit, clock.nowMinute);
  }
  // «وش أسوي بالوقت الباقي؟»، «كم باقي من ميزانيتي؟»: the remaining time and budget, and one real opportunity.
  if (!opportunityAnswer && !planIntent && !category && !resting && latest && ["search", "chat", "unknown", "status", "explain"].includes(decision.intent) && isOpportunityRequest(visitorMessage)) {
    decision = { ...decision, intent: "opportunity", tool: "find_opportunities", needsClarification: false };
  }
  const visitHistory = session.visitor ?? session.guestProfile;
  const guestSignal = visitHistory ? { visitedKeys: visitHistory.visitedKeys } : null;
  const guardTopic = decision.intent === "chat" ? guardrailTopic(visitorMessage) : null;
  if (pendingChange) {
    // Preserve any pending cancellation already cleared by this intervening reply.
    // Rebuilding from storedContext would resurrect the old card before a later «نعم».
    contextToPersist = mergeAssistantContext(contextToPersist, { pendingStopChange: null });
    contextChanged = true;
  }

  // «قارن بين X و Y»: two named activities side by side, from the catalog only. It is a search (nothing changes).
  // Smart Live Comparison: «قارن» is one way to ask; hesitating between two things («X ولا Y؟»، «محتار
  // بينهم») is another. The two are found in the sentence, on the screen, or in what was just shown.
  const compareContext = contextToPersist ?? storedContext;
  // «الأولى» / «خلنا على X» right after a comparison: the visitor picked one of the two. It joins the route,
  // or takes the place of the other one when that one is already a stop.
  const comparedBefore = compareContext?.lastCompareIds ?? [];
  const pickedId = !typedProposalDecision && !navRequest && ["search", "unknown", "chat", "explain", "add"].includes(decision.intent) && comparedBefore.length === 2
    ? pickFromComparison(visitorMessage, site, comparedBefore) : null;
  if (pickedId && site.activities.has(pickedId)) {
    const otherId = comparedBefore.find((id) => id !== pickedId)!;
    const otherAhead = currentPlan?.stops.some((stop) => stop.act_id === otherId && stop.start >= nowMin) && !currentPlan.stops.some((stop) => stop.act_id === pickedId);
    decision = otherAhead
      ? { ...decision, intent: "swap", tool: "modify_itinerary", targetId: otherId, replacementId: pickedId, needsClarification: false, confidence: "high" }
      : { ...decision, intent: "add", tool: "modify_itinerary", targetId: pickedId, needsClarification: false, confidence: "high" };
  }
  // A name inside the question can look like a new detail about the visit («…ولا مزرعة الحيوانات؟»): being
  // torn between two named things is still a comparison, never a rebuild.
  const comparePair = !pickedId && !navRequest && ["search", "unknown", "chat", "explain", "location", "alternatives", "profile", "build", "add", "status", "schedule"].includes(decision.intent) && !typedProposalDecision
    ? findComparison(visitorMessage, site, { recentIds: [...(compareContext?.lastCompareIds ?? []), ...(compareContext?.lastSearchIds ?? [])], focusId: focusItem })
    : null;
  if (comparePair) decision = { ...decision, intent: "compare", tool: "compare_options", needsClarification: false };
  let comparison: Comparison | null = null;
  let answer = "أقدر أبحث لك عن نشاط، أو أشرح مسارك، أو أعدّله حسب وقتك ومزاجك.";
  let sources: Array<Record<string, unknown>> = [];
  let warnings: Array<Record<string, unknown>> = [];
  let updatedPlan: ReturnType<typeof toEngineItinerary> | null = null;
  // A re-plan from a new fact before the visit starts replaces the plan without a proposal (audit 1.2).
  let applyDirectly = false;
  let assistantResultType = "ANSWER";
  let itineraryId = latest?.id ?? null;
  let handoffId: string | null = null;
  // V9.4: the visitor said no to the suggestion in this turn (the plan stays exactly as it was).
  let declinedNow = false;
  let clarifyOptions: Array<{ id: string; name: string }> = [];
  // Names the rewritten reply must keep (the stops dropped because the youngest child is too young).
  let profileMentions: string[] = [];
  let directionsBrief: WalkingBrief | null = null;
  // V9.4: where the route starts when the visitor named it, and what the map should open on.
  let navOriginId: string | null = null;
  let mapView: { view: "map" | "tour"; focusId: string | null } | null = null;
  // "alternatives" changes nothing, but must skip cancelled or delayed activities like a real swap.
  const canChangePlan = ["build", "shorten", "remove", "swap", "add", "move", "profile", "alternatives"].includes(decision.intent);
  const live = canChangePlan
    ? await activeLiveEvents(session.eventId, session.catalogVersionId, new Date(), nowMin)
    : null;
  const blockedActivities = live?.events.flatMap((event) => event.type === "cancel" || event.type === "delay" ? [event.activity] : []) ?? [];
  const planningBase = understoodVisit.profile;
  // V9.1 (proactive intelligence): what the visitor refused is never offered again, what was offered once
  // is not pushed again, and something already tried or of a kind they rated badly is left out.
  const declinedOpportunities = new Set((contextToPersist ?? storedContext)?.declinedOpportunityIds ?? []);
  // V9.2: asking for something by name takes back an earlier «no» to it (the last explicit word wins,
  // and only for that one thing).
  if (decision.intent === "add" && decision.targetId && declinedOpportunities.delete(decision.targetId)) {
    contextToPersist = mergeAssistantContext(contextToPersist, { declinedOpportunityIds: [...declinedOpportunities] });
    contextChanged = true;
  }
  // V9.2 (earlier constraints stay binding): a stop the visitor removed, or a suggestion they refused, does
  // not come back when the route is rebuilt or refilled after a later change.
  const planningProfile = { ...planningBase, avoid: [...new Set([...planningBase.avoid, ...blockedActivities, ...declinedOpportunities])] };
  const offeredOpportunities = new Set(storedContext?.offeredOpportunityIds ?? []);
  const triedBefore = new Set([...(session.previouslyVisited ?? []), ...(session.visitor?.visitedKeys ?? session.guestProfile?.visitedKeys ?? [])]);
  const dislikedTypes = new Set((storedContext?.stopFeedback ?? []).filter((item) => item.rating <= 2)
    .map((item) => site.activities.get(item.activityKey)?.type).filter((type): type is string => Boolean(type)));
  let opportunityAnalysis: OpportunityAnalysis | null = null;
  const analyseOpportunities = (plan: ReturnType<typeof toEngineItinerary>, asked = false) =>
    findOpportunities(site, planningProfile, plan, nowMin, { declined: declinedOpportunities, offered: offeredOpportunities, visited: triedBefore, dislikedTypes, asked });
  let proposalPayload: {
    id: string;
    candidate: ReturnType<typeof toEngineItinerary>;
    baseItineraryId: string;
    baseLiveRevision: string;
    proposalExpiresAt: string | null;
    diff: ReturnType<typeof diffPlans>;
  } | null = null;

  if (typedProposalDecision) {
    answer = openProposal
      ? english
        ? "The proposal is still waiting on its card. Tap accept there to apply it; I can't apply it from the chat."
        : "الاقتراح ما زال بانتظارك في بطاقته. اضغط زر الاعتماد في البطاقة عشان يتطبّق، أنا ما أطبّقه من المحادثة."
      : english
        ? "That proposal is no longer available, so nothing was changed. Tell me what you'd like and I'll prepare a new one."
        : "ما عاد هذا الاقتراح متاحًا، وما تغيّر شيء في مسارك. قل لي وش تبي وأجهز لك اقتراحًا جديدًا.";
    assistantResultType = "ANSWER";
  } else if (navRequest) {
    // V9.4: the map and directions work without a plan, and never add the place to one.
    decision = { ...decision, intent: "location", tool: "get_route", needsClarification: false };
    assistantResultType = "TOOL_RESULT";
    const sourceFor = (target: { kind: string; id: string; name: string }) => {
      const activity = target.kind === "activity" ? site.activities.get(target.id) : undefined;
      const location = target.kind === "location" ? site.locations.get(target.id) : undefined;
      return activity ? { ...sourceForActivity(activity, session.catalogVersionId), zoneName: site.zones.get(activity.zone)?.name ?? activity.zone }
        : location ? sourceForLocation(location, site, session.catalogVersionId)
        : { kind: "zone" as const, id: target.id, name: target.name, zoneName: target.name, sourceRef: `catalog:${session.catalogVersionId}/zone:${target.id}` };
    };
    if (navRequest.kind === "no_plan") {
      answer = english ? "You have no plan yet. Shall I build one?" : "ما عندك جدول للحين. أرتب لك واحد؟";
      assistantResultType = "CLARIFICATION";
    } else if (navRequest.kind === "tour") {
      mapView = { view: "tour", focusId: null };
      sources = sourceRowsForPlan(currentPlan, site, session.catalogVersionId);
      answer = english ? "Here is your whole route on the map." : "هذا مسارك كامل على الخريطة.";
    } else if (navRequest.kind === "map") {
      mapView = { view: "map", focusId: navRequest.focus?.id ?? null };
      sources = navRequest.focus ? [sourceFor(navRequest.focus)] : [];
      answer = navRequest.focus ? (english ? `Here is «${navRequest.focus.name}» on the map.` : `هذي «${navRequest.focus.name}» على الخريطة.`) : (english ? "Here is the map." : "هذي الخريطة.");
    } else {
      const from = navRequest.from;
      const to = navRequest.to;
      const origin = from ? null : visitorOrigin();
      const originZone = from?.zone ?? origin?.zone ?? null;
      sources = [sourceFor(to)];
      if (originZone && to.zone) {
        const snapshots = await loadCurrentCrowdSnapshots(prisma, session.eventId, session.catalogVersionId, new Date()).catch(() => []);
        const levels = new Map(snapshots.filter((snapshot) => snapshot.source !== "SIMULATED" || snapshot.eventUpdate).map((snapshot) => [snapshot.zone.stableKey, snapshot.level]));
        const brief = walkingBrief(site, {
          originZone,
          originSource: from ? "stop" : origin?.source === "gps" || origin?.source === "kiosk" || origin?.source === "spoken" ? "stop" : origin?.source,
          targetId: to.id, targetName: to.name, targetNodeId: to.kind === "location" && site.routeGraphNodes.has(to.id) ? to.id : null, targetZone: to.zone,
        }, levels);
        // The origin is said as the visitor said it («بوابة KSA 1»), not as the zone it stands in.
        directionsBrief = brief && from ? { ...brief, originName: from.name } : brief;
        if (from) navOriginId = from.kind === "location" && site.routeGraphNodes.has(from.id) ? from.id : from.zone;
      }
      answer = directionsBrief ? describeWalkingBrief(directionsBrief) : (english ? `I found «${to.name}». Open directions to pick where you start.` : `لقيت «${to.name}». افتح الاتجاهات واختر نقطة الانطلاق.`);
    }
  } else if (category && decision.intent !== "compare" && !pickedId) {
    // Audit 1.5/3.2: the category is a hard filter; the nearest members by real walking minutes from
    // where the visitor is (said in this message, else the best known origin). Never another category.
    const origin = visitorOrigin();
    const originZone = origin?.zone ?? null;
    const originSource = origin?.source ?? null;
    const seats = nearestInCategory(site, category, originZone, 3);
    // No published seating: rest at the nearest calm activities instead, said as such.
    const calmInstead = resting && !seats.length;
    const nearby = calmInstead ? nearestCalm(site, originZone, 3) : seats;
    const zoneName = (zone: string) => site.zones.get(zone)?.name ?? zone;
    sources = nearby.map((place) => place.member.kind === "activity"
      ? { ...sourceForActivity(place.member.activity, session.catalogVersionId), zoneName: zoneName(place.zone), walkMin: place.walkMin, reasons: [english ? `${place.walkMin} min walk` : `${minutesText(place.walkMin)} مشي`] }
      : { ...sourceForLocation(place.member.location, site, session.catalogVersionId), walkMin: place.walkMin });
    const originText = origin ? ` ${originPhrase(origin.source, origin.name, english)}` : "";
    const listed = nearby.map((place) => english
      ? `«${place.member.kind === "activity" ? place.member.activity.name_en ?? place.name : place.name}» (${place.walkMin} min)`
      : `«${place.name}» (${place.walkMin ? minutesText(place.walkMin) : "في نفس المنطقة"})`);
    answer = !nearby.length
      ? english
        ? `This event has no ${categoryLabel(category, "en")} in its published listings. The information desk can help.`
        : `ما فيه ${categoryLabel(category)} في قائمة هذي الفعالية. نقطة المعلومات تقدر تساعدك.`
      : english
        ? `Nearest ${categoryLabel(category, "en")}${originText}: ${listed.join(", ")}. Tap «Guide me» on a card to walk there.`
        : `أقرب ${categoryLabel(category)}${originText}: ${listed.join("، ")}. اضغط «دلّني» على البطاقة وأوديك.`;
    if (resting && nearby.length) {
      answer = english
        ? `${calmInstead ? "Calmest spots nearby" : "Nearest seating"}${originText}: ${listed.join(", ")}.${currentPlan?.stops.length ? " Want me to shorten your plan? Say «shorten my plan»." : ""}`
        : `سلامتك! ${calmInstead ? "أهدى أماكن قريبة ترتاح فيها" : "أقرب أماكن جلوس"}${originText}: ${listed.join("، ")}.${currentPlan?.stops.length ? " وإذا تبي أخفف الجولة قل «قصّر الجولة»." : ""}`;
    }
    if (!here && originSource !== "stop") answer += english ? " Turn on location for exact walking times." : " فعّل الموقع عشان أحسبها من مكانك بالضبط.";
    const nearest = nearby[0];
    if (nearest && originZone) {
      const snapshots = await loadCurrentCrowdSnapshots(prisma, session.eventId, session.catalogVersionId, new Date()).catch(() => []);
      const levels = new Map(snapshots.filter((snapshot) => snapshot.source !== "SIMULATED" || snapshot.eventUpdate).map((snapshot) => [snapshot.zone.stableKey, snapshot.level]));
      directionsBrief = walkingBrief(site, { originZone, originSource: originSource === "gps" || originSource === "kiosk" || originSource === "spoken" ? "stop" : originSource ?? undefined, targetId: nearest.id, targetName: nearest.name, targetNodeId: nearest.member.nodeId, targetZone: nearest.zone }, levels);
    }
    assistantResultType = nearby.length ? "TOOL_RESULT" : "ANSWER";
    contextToPersist = mergeAssistantContext(contextToPersist, {
      lastSearchIds: nearby.filter((place) => place.member.kind === "activity").map((place) => place.id),
      lastSuggestedActivityId: nearby.find((place) => place.member.kind === "activity")?.id,
      lastLocationIds: nearby.filter((place) => place.member.kind === "location").map((place) => place.id),
    });
    contextChanged = true;
  } else if (decision.intent === "build") {
    if (live) site.applyEvents(live.events.filter((event) => event.type === "crowd_spike" && site.zones.has(event.zone)), nowMin);
    updatedPlan = buildRoute(site, planningProfile);
    sources = sourceRowsForPlan(updatedPlan, site, session.catalogVersionId);
    // A new arrival time before the visit starts replaces the plan directly, like any new fact (audit 1.2).
    if (latest && windowStart != null) applyDirectly = true;
    // V9.1: the opportunities come back with the plan itself. One question at most: when there is a real
    // opportunity to offer, the follow-up question waits.
    if ((!latest || applyDirectly) && updatedPlan.stops.length) opportunityAnalysis = analyseOpportunities(updatedPlan);
    // Audit 1.2: the instant plan says its assumptions in one line and asks at most one question.
    answer = planIntent === "build" || !latest
      ? instantPlanDraft({ plan: updatedPlan, site, profile: planningProfile, assumptions: planAssumptions(preferencesNow, language), question: opportunityAnalysis?.best ? null : followUpQuestion(preferencesNow, language), language, replanned: Boolean(latest) })
      : updatedPlan.stops.length
        ? `بنيت لك مسارًا جديدًا من ${stationsCount(updatedPlan.stops.length)} حسب تفضيلاتك، وتقدر تطلب مني أهدأ أو أرخص أو أقصر.`
        : "ما قدرت أبني مسارًا صالحًا من الكتالوج المنشور ضمن الوقت والقيود الحالية.";
    assistantResultType = "TOOL_RESULT";
  } else if (decision.intent === "profile") {
    // A new fact («معي طفل 5 سنين», «ولدي يحب الطيران», «بدون رعب») re-plans: directly before the
    // visit starts, as a proposal the visitor approves after it starts (audit 1.2).
    const partySize = preferencesNow?.partySize ?? null;
    const youngestChildAge = preferencesNow?.youngestChildAge ?? null;
    const groupProfile = { ...planningProfile };
    const wanted = namedActivity(visitorMessage, site);
    if (wanted) groupProfile.must_include = [...new Set([...groupProfile.must_include, wanted])];
    const tooYoungFor = youngestChildAge == null ? [] : (currentPlan?.stops ?? [])
      .filter((stop) => stop.start > nowMin && (site.activities.get(stop.act_id)?.min_age ?? 0) > youngestChildAge)
      .map((stop) => stop.name);
    profileMentions = tooYoungFor;
    if (live) site.applyEvents(live.events.filter((event) => event.type === "crowd_spike" && site.zones.has(event.zone)), nowMin);
    const rebuilt = buildRoute(site, groupProfile);
    const upcomingIds = (plan: { stops: { act_id: string; start: number }[] } | null) =>
      (plan?.stops ?? []).filter((stop) => stop.start > nowMin).map((stop) => stop.act_id).join(",");
    // Nothing to propose when the current plan already suits the group.
    const unchanged = Boolean(currentPlan) && upcomingIds(rebuilt) === upcomingIds(currentPlan) && planningProfile.start_min === profile.start_min;
    updatedPlan = unchanged ? null : rebuilt;
    sources = sourceRowsForPlan(updatedPlan ?? currentPlan, site, session.catalogVersionId);
    // Party details read back as before («أصغر طفل عمره 5 سنين وعددكم 4»); likes and limits in one clause.
    const partyChanged = learned.includes("youngestChildAge") || learned.includes("partySize");
    const noted = partyChanged
      ? [youngestChildAge != null ? `أصغر طفل عمره ${arabicYears(youngestChildAge)}` : null, partySize ? `عددكم ${partySize}` : null].filter(Boolean).join(" و")
      : "";
    const otherFacts = notedFacts(learned.filter((field) => field !== "youngestChildAge"), understood, { youngestChildAge, partySize }, language);
    const wantedName = wanted ? site.activities.get(wanted)?.name : undefined;
    const wantedNote = wantedName
      ? rebuilt.stops.some((stop) => stop.act_id === wanted)
        ? unchanged ? ` و«${wantedName}» موجود في مسارك.` : ` وضمّنت «${wantedName}».`
        : ` وما قدرت أدخل «${wantedName}» ضمن الوقت أو الميزانية أو عمر الأطفال.`
      : "";
    // Before the visit starts the new plan applies at once; after, it waits for the visitor's approval.
    applyDirectly = !startedVisit;
    if (updatedPlan && (!latest || applyDirectly) && updatedPlan.stops.length) opportunityAnalysis = analyseOpportunities(updatedPlan);
    const askMore = opportunityAnalysis?.best ? null : followUpQuestion(preferencesNow, language);
    answer = english
      ? [otherFacts || "Noted.", unchanged ? "Your current plan already suits you." : applyDirectly ? "I've updated your plan." : "I've prepared an updated plan; it's your call.",
        askMore].filter(Boolean).join(" ")
      : (noted ? `سجّلت إن ${noted}، وأحسب الأسعار على الكل.` : otherFacts || "تمام.")
        + (noted && otherFacts ? ` ${otherFacts.replace(/^سجّلت /, "وسجّلت ")}` : "")
        + (tooYoungFor.length ? ` «${tooYoungFor.join("» و«")}» ما تناسب عمر أصغر طفل، فشلتها.` : "")
        + (unchanged ? " مسارك الحالي يناسبكم كما هو." : !latest ? " وبنيت لك مسارًا يناسبكم." : applyDirectly ? " وحدّثت جولتك على هذا." : " جهزت لك اقتراح مسار يناسبكم، والقرار لك.")
        + wantedNote
        + (askMore ? ` ${askMore}` : "");
    assistantResultType = "TOOL_RESULT";
  } else if (decision.intent === "compare" && comparePair) {
    // Weighed for this visitor: where they are, what is left of their budget and time, who is with them,
    // and what they refused or already tried. The recommendation and its reason come with the two cards.
    const origin = visitorOrigin();
    const left = currentPlan ? remainingResources(site, planningProfile, currentPlan, nowMin).budgetLeftSar : planningProfile.budget ?? null;
    comparison = compareOptions(site, planningProfile, currentPlan, comparePair, {
      fromZone: origin?.zone ?? planningProfile.start_zone, nowMin, budgetLeftSar: left, declined: declinedOpportunities, visited: triedBefore,
    });
    sources = comparison.sides.map((side) => side.kind === "zone"
      ? { kind: "zone" as const, id: side.id, name: side.name, zoneName: side.name, sourceRef: `catalog:${session.catalogVersionId}/zone:${side.id}` }
      : { ...sourceForActivity(site.activities.get(side.id)!, session.catalogVersionId), zoneName: side.zoneName, reasons: side.fits.length ? side.fits.slice(0, 2) : [...side.blockers, ...side.limits].slice(0, 1) });
    answer = comparison.line;
    assistantResultType = "TOOL_RESULT";
    contextToPersist = mergeAssistantContext(contextToPersist, {
      lastCompareIds: comparison.sides.map((side) => side.id),
      lastSearchIds: comparison.sides.map((side) => side.id),
      ...(comparison.recommendedId && site.activities.has(comparison.recommendedId) ? { lastSuggestedActivityId: comparison.recommendedId } : {}),
    });
    contextChanged = true;
  } else if (decision.intent === "search") {
    // The profile with what this message said (who is with them, their likes): the suggestions fit them.
    // «قريب» is measured from where the visitor is (their position, else their stop or the gate).
    const searchProfile = { ...planningProfile, start_zone: visitorOrigin()?.zone ?? planningProfile.start_zone };
    const ranked = searchActivities(visitorMessage, site, searchProfile, session.catalogVersionId, guestSignal);
    // متابعة مثل «وكم سعرها؟» بعد ترشيح: النشاط المرشح سابقًا يتصدر النتائج.
    const asksDetail = /سعر|بكم|كم|متى|موعد|مواعيد|مد[ته]|عمر|يفتح|يبدا|يبدأ|price|when|how much|cost/i.test(visitorMessage);
    // «متى يفتح عرض الدلافين؟» is the dolphinarium: the same approximate match the directions tool uses.
    const detail = asksDetail ? detailActivityMatch(visitorMessage, site) : null;
    const namesActivity = detail?.subject
      ? detail.id
      : findActivityTarget(visitorMessage, site, null, nowMin, null, new Set(site.activities.keys()));
    const missingSubject = detail?.subject && !namesActivity ? detail.subject : null;
    const followUpId = asksDetail && !missingSubject ? namesActivity ?? storedContext?.lastSuggestedActivityId : undefined;
    const focus = followUpId ? site.activities.get(followUpId) : undefined;
    const searchResults = focus
      ? [
        { ...sourceForActivity(focus, session.catalogVersionId), zoneName: site.zones.get(focus.zone)?.name ?? focus.zone, reasons: [namesActivity ? "النشاط اللي سألت عنه" : "النشاط اللي كنا نتكلم عنه"] },
        ...ranked.filter((source) => source.id !== focus.id).slice(0, 3),
      ]
      : (() => {
        // A recommendation offers something new; stops already in the route only show when nothing else is left.
        if (!isRecommendationQuery(visitorMessage) || /متى|مواعيد|وقت|يفتح|يبدأ|schedule/i.test(visitorMessage)) return ranked;
        // Rank without the planned stops, not filter the top five: a full plan can hold all five.
        const inRoute = new Set(currentPlan?.stops.map((stop) => stop.act_id) ?? []);
        const fresh = inRoute.size ? searchActivities(visitorMessage, site, searchProfile, session.catalogVersionId, guestSignal, inRoute) : ranked;
        return fresh.length ? fresh : ranked;
      })();
    sources = searchResults;
    const asksSchedule = /متى|مواعيد|وقت|يفتح|يبدأ|schedule/i.test(visitorMessage);
    const focusSource = focus ? searchResults[0] : null;
    answer = missingSubject
      ? english
        ? `«${missingSubject}» isn't in this event's published listings, so I have no price or time for it. Here are some options that are; ask the info desk if you saw it somewhere.`
        : `ما لقيت «${missingSubject}» في قائمة أنشطة هذي الفعالية، فما عندي له سعر ولا موعد. هذي خيارات موجودة فعلًا، ولو شفته في مكان اسأل نقطة المعلومات.`
      : focusSource
      ? `«${focusSource.name}» في ${focusSource.zoneName}: ${focusSource.priceSar == null ? "السعر غير مذكور في الكتالوج" : focusSource.priceSar === 0 ? "مجانية" : `حوالي ${focusSource.priceSar} ريال للشخص`}، مدتها ${minutesText(focusSource.durationMin)}، ومواعيدها ${formatSchedule(focusSource.schedule)}.`
      : sources.length
      ? !asksSchedule && isRecommendationQuery(visitorMessage)
        ? english
          // The fallback draft must already be in the visitor's language if a rewrite is rejected.
          ? `I'd suggest «${searchResults[0].name}» in ${searchResults[0].zoneName ?? searchResults[0].zone}. The reasons and other options are on the cards.`
          : `أرشّح لك «${searchResults[0].name}» في ${searchResults[0].zoneName ?? searchResults[0].zone}. بتلقى سبب الترشيح وباقي الخيارات في البطاقات.`
        : english
        ? `I found ${sources.length} options, including ${searchResults.slice(0, 2).map((source) => `«${source.name}» in ${source.zoneName ?? source.zone}${asksSchedule ? ` (${formatSchedule(source.schedule)})` : ""}`).join(" and ")}.`
        : `لقيت لك ${sources.length} من الخيارات: ${searchResults.slice(0, 2).map((source) => `${source.name} في ${source.zoneName ?? source.zone}${asksSchedule ? ` (${formatSchedule(source.schedule)})` : ""}`).join("، ")}.`
      : "ما لقيت لك خيار يطابق طلبك في الكتالوج الحالي.";
    // V9.1: children whose age was not said are not asked about. The age limit of what is shown is stated,
    // so the suggestion is conditional on it and never assumed to fit.
    if (!missingSubject && !focusSource && !english && planningProfile.companions_kids && planningProfile.youngest_child_age == null) {
      const limited = searchResults.slice(0, 3).filter((source) => source.minAge != null && source.minAge > 0);
      if (limited.length) answer = `${answer} ${limited.slice(0, 2).map((source) => `«${source.name}» من عمر ${source.minAge} وفوق`).join("، و")}.`;
    }
    assistantResultType = "TOOL_RESULT";
    contextToPersist = mergeAssistantContext(contextToPersist, {
      lastSearchIds: searchResults.map((source) => source.id),
      lastSuggestedActivityId: searchResults[0]?.id,
    });
    contextChanged = true;
  } else if (decision.intent === "location") {
    let location = decision.locationId ? site.locations.get(decision.locationId) : null;
    // «وين أقرب دورة مياه؟» means the nearest one of that kind, not the best name match: among open
    // services sharing the matched one's aliases (toilets, prayer rooms…), pick the shortest walk.
    if (location?.type === "SERVICE") {
      const origin = visitorOrigin();
      const kind = new Set(location.aliases);
      const sameKind = [...site.locations.values()].filter((candidate) => candidate.type === "SERVICE" && candidate.status === "open"
        && candidate.zone && candidate.aliases.some((alias) => kind.has(alias)));
      if (origin && sameKind.length > 1) {
        location = sameKind.sort((a, b) => site.travelMin(origin.zone, a.zone!) - site.travelMin(origin.zone, b.zone!))[0];
      }
    }
    // الأداة: مسار مشي محسوب من رسم الممرات + الزحام الحي (المساعد يصيغ فقط)
    const briefFor = async (target: { id: string; name: string; zone?: string | null; nodeId: string | null }) => {
      const origin = visitorOrigin();
      if (!origin || !target.zone) return null;
      const snapshots = await loadCurrentCrowdSnapshots(prisma, session.eventId, session.catalogVersionId, new Date()).catch(() => []);
      const levels = new Map(snapshots.filter((snapshot) => snapshot.source !== "SIMULATED" || snapshot.eventUpdate).map((snapshot) => [snapshot.zone.stableKey, snapshot.level]));
      return walkingBrief(site, { originZone: origin.zone, originSource: origin.source === "gps" || origin.source === "kiosk" || origin.source === "spoken" ? "stop" : origin.source, targetId: target.id, targetName: target.name, targetNodeId: target.nodeId, targetZone: target.zone }, levels);
    };
    if (location) {
      sources = [sourceForLocation(location, site, session.catalogVersionId)];
      directionsBrief = location.status === "open"
        ? await briefFor({ id: location.id, name: location.label, zone: location.zone, nodeId: site.routeGraphNodes.has(location.id) ? location.id : null })
        : null;
      answer = location.status !== "open"
        ? `موقع «${location.label}»${location.zone ? ` في ${site.zones.get(location.zone)?.name ?? location.zone}` : ""}، لكن الكتالوج يشير إلى أنه غير مفتوح حاليًا.`
        : directionsBrief
          ? `«${location.label}»${location.zone ? ` في ${site.zones.get(location.zone)?.name ?? location.zone}` : ""}. ${describeWalkingBrief(directionsBrief)}`
          : `موقع «${location.label}»${location.zone ? ` في ${site.zones.get(location.zone)?.name ?? location.zone}` : " ظاهر على الخريطة"}. اضغط «اتجاهات» عشان أدلّك عليه.`;
      assistantResultType = "TOOL_RESULT";
      contextToPersist = mergeAssistantContext(contextToPersist, { lastLocationIds: [location.id] });
      contextChanged = true;
    } else {
      sources = namedDirectionTargets(visitorMessage, site, session.catalogVersionId);
      // V9.1 «كيف أروح له؟»، «دلني عليها»: no place is named, so the destination is the item the visitor
      // is looking at (sent by the client), else the one WANEES last suggested. Never a guess beyond that.
      const pointsAtIt = /^(?:وين(?:ه|ها)?|وين مكان(?:ه|ها)|كيف (?:اروح|اوصل|نروح|نوصل)(?: ل(?:ه|ها)|ه|ها)?|دلني(?: علي(?:ه|ها))?|ودني(?: ل(?:ه|ها)| علي(?:ه|ها))?|وديني(?: ل(?:ه|ها))?|خذني(?: ل(?:ه|ها))?|take me there|where is it|how do i get there)$/.test(visitorMessage.replace(/[؟?!.،]/g, " ").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/\s+/g, " ").trim().toLowerCase());
      const pointedId = !sources.length && (focusItem || pointsAtIt) ? focusActivityId ?? focusLocationId ?? focusZoneId ?? (pointsAtIt ? storedContext?.lastSuggestedActivityId ?? null : null) : null;
      if (pointedId) {
        const activity = site.activities.get(pointedId);
        const place = site.locations.get(pointedId);
        const zone = site.zones.get(pointedId);
        if (activity) sources = [{ ...sourceForActivity(activity, session.catalogVersionId), zoneName: site.zones.get(activity.zone)?.name ?? activity.zone }];
        else if (place) sources = [sourceForLocation(place, site, session.catalogVersionId)];
        else if (zone) sources = [{ kind: "zone" as const, id: zone.id, name: zone.name, zoneName: zone.name, sourceRef: `catalog:${session.catalogVersionId}/zone:${zone.id}` }];
      }
      if (!sources.length) {
        // اسم نشاط تقريبي («عرض الدلافين») → نفس مطابقة الأنشطة المستخدمة في التعديل
        const activityId = findActivityTarget(visitorMessage, site, null, nowMin, null, new Set(site.activities.keys()))
          ?? fuzzyActivityTarget(visitorMessage, site);
        const activity = activityId ? site.activities.get(activityId) : undefined;
        if (activity) sources = [{ ...sourceForActivity(activity, session.catalogVersionId), zoneName: site.zones.get(activity.zone)?.name ?? activity.zone }];
      }
      if (sources.length === 1) {
        const only = sources[0] as { kind?: string; id: string; name: string; zone?: string };
        const zone = only.kind === "zone" ? only.id : only.kind === "activity" ? site.activities.get(only.id)?.zone : site.routeGraphNodes.get(only.id)?.zone;
        directionsBrief = await briefFor({ id: only.id, name: only.name, zone, nodeId: only.kind === "location" && site.routeGraphNodes.has(only.id) ? only.id : null });
      }
      answer = sources.length === 1
        ? directionsBrief ? describeWalkingBrief(directionsBrief) : `لقيت «${sources[0].name}» في الكتالوج. اضغط «اتجاهات» لاختيار نقطة الانطلاق.`
        : sources.length ? "لقيت أكثر من وجهة مطابقة. اختر الوجهة من البطاقات."
        : "ما قدرت أحدد الوجهة. اكتب اسم النشاط أو المنطقة أو الخدمة، أو اخترها من قائمة الاتجاهات.";
      assistantResultType = sources.length ? "TOOL_RESULT" : "CLARIFICATION";
    }
  } else if (decision.intent === "schedule") {
    // get_schedule: timed sessions from the published catalog, soonest first; nothing is guessed.
    const soon = upcomingSchedule(site, profile, nowMin, 120);
    const entries = soon.length ? soon : upcomingSchedule(site, profile, nowMin, 360);
    sources = entries.map(({ activity, start }) => ({
      ...sourceForActivity(activity, session.catalogVersionId),
      zoneName: site.zones.get(activity.zone)?.name ?? activity.zone,
      nextStartsAt: clockText(start),
      reasons: [`يبدأ ${clockText(start)}`],
    }));
    const listed = entries.slice(0, 3).map(({ activity, start }) => `${clockText(start, english ? "en" : "ar")} «${activity.name}» ${english ? "in" : "في"} ${site.zones.get(activity.zone)?.name ?? activity.zone}`);
    answer = entries.length
      ? english
        ? `${soon.length ? "Starting in the next two hours" : "The next timed sessions"}: ${listed.join(", ")}.`
        : `${soon.length ? "اللي يبدأ خلال الساعتين الجاية" : "أقرب العروض بمواعيد"}: ${listed.join("، ")}.`
      : english
        ? "No timed sessions are left in your visit. Open activities run the whole time, and I can suggest one."
        : "ما فيه عروض بمواعيد محددة باقي وقت زيارتك. الأنشطة المفتوحة متاحة طول الوقت، وأقدر أرشّح لك منها.";
    assistantResultType = "TOOL_RESULT";
    if (entries.length) {
      contextToPersist = mergeAssistantContext(contextToPersist, { lastSearchIds: entries.map(({ activity }) => activity.id), lastSuggestedActivityId: entries[0].activity.id });
      contextChanged = true;
    }
  } else if (decision.intent === "alternatives") {
    // list_alternatives: options only. Picking one sends a named swap, which is still a proposal.
    const target = decision.targetId ? site.activities.get(decision.targetId) : undefined;
    if (!currentPlan || !target) {
      answer = currentPlan ? "ما عندك محطات جاية أعرض لها بدائل." : "نبني لك المسار أولًا، وبعدها أعرض لك بدائل أي محطة.";
      assistantResultType = "CLARIFICATION";
    } else {
      // One alternative, and only one that really goes in: each candidate is tried as the swap itself, and
      // kept only when the engine places it in that stop's place with every other stop still there.
      const others = currentPlan.stops.filter((stop) => stop.act_id !== target.id).map((stop) => stop.act_id);
      const options = listAlternatives(site, planningProfile, currentPlan, target.id, nowMin, decision.preferenceHint, decision.moodHint, 8).filter(({ activity }) => {
        const tried = applyAgentModification({ ...decision, intent: "swap", tool: "modify_itinerary", targetId: target.id, replacementId: activity.id, needsClarification: false }, site, planningProfile, structuredClone(currentPlan), nowMin, live?.events, { keepFree: spoken }).plan;
        const now = new Set((tried?.stops ?? []).map((stop) => stop.act_id));
        return now.has(activity.id) && !now.has(target.id) && others.every((id) => now.has(id));
      }).slice(0, 1);
      sources = options.map(({ activity, reasons }) => ({
        ...sourceForActivity(activity, session.catalogVersionId),
        zoneName: site.zones.get(activity.zone)?.name ?? activity.zone,
        reasons,
        swapFor: target.id,
        swapForName: target.name,
      }));
      const pick = options[0];
      answer = english
        ? pick
          ? `Instead of «${target.name}» I recommend «${pick.activity.name_en ?? pick.activity.name}»: it fits your time and budget. Shall I swap it?`
          : `Nothing else fits in place of «${target.name}» with the same time and budget. I can remove it and reorder the rest if you like.`
        : pick
          ? `أرشح لكم «${pick.activity.name}» بدل «${target.name}»، ${pick.reasons[0]} وتدخل في وقتكم وميزانيتكم. أبدّلها؟`
          : `ما لقيت بديل يدخل مكان «${target.name}» بنفس الوقت والميزانية. أقدر أشيلها وأعيد ترتيب الباقي إذا تبي.`;
      assistantResultType = "TOOL_RESULT";
      if (options.length) {
        contextToPersist = mergeAssistantContext(contextToPersist, { lastSearchIds: options.map(({ activity }) => activity.id), lastSuggestedActivityId: options[0].activity.id });
        contextChanged = true;
      }
    }
  } else if (decision.intent === "status") {
    const next = describeNextStop(currentPlan, nowMin);
    sources = sourceRowsForPlan(currentPlan, site, session.catalogVersionId);
    answer = next
      ? `محطتك التالية «${next.name}» الساعة ${clock12(next.start)}. عندك ${stationsCount(currentPlan?.stops.length ?? 0)} في المسار.`
      : "ما عندك مسار محفوظ حتى الآن. جاوبني عن وقتك واهتماماتك لأبنيه لك.";
    assistantResultType = "TOOL_RESULT";
  } else if (decision.intent === "crowd") {
    const snapshots = await loadCurrentCrowdSnapshots(prisma, session.eventId, session.catalogVersionId, new Date());
    const measured = snapshots.filter(isMeasuredCrowd);
    sources = crowdSourceRows(measured, site, currentPlan, nowMin, catalogResult.demoNavigation);
    const crowded = sources.filter((source) => Number(source.level) >= site.crowdThreshold);
    const status = !measured.length
      ? sources.length ? "هذه تقديرات من العرض التجريبي." : "ما عندي قياسات زحام مباشرة الحين."
      : crowded.length
        ? `القياسات الحالية تشير إلى إشغال مرتفع في ${crowded.map((source) => source.zoneName).join("، ")}.`
        : "القياسات الحالية أقل من حد الإشغال المرتفع في المناطق المقاسة.";
    // Always end with something the visitor can do: two quieter options that fit them, ranked by the
    // planner's crowd forecast for this hour (labelled as a forecast), shown as cards they can add or swap in.
    const planned = new Set(currentPlan?.stops.map((stop) => stop.act_id) ?? []);
    const busyZones = new Set(crowded.map((source) => source.zone));
    const quieter = searchActivities("أهدى أقل زحام", site, profile, session.catalogVersionId, guestSignal)
      .filter((row) => !planned.has(row.id) && !busyZones.has(row.zone))
      .slice(0, 2);
    if (quieter.length) {
      sources = [...sources, ...quieter];
      const names = quieter.map((row) => `«${row.name}» في ${row.zoneName ?? row.zone}`).join(" و");
      answer = `${status} حسب توقع الزحام لهذا الوقت، أهدى خيارات تناسبك: ${names}. تبيني أضيف واحد منها أو أبدّل فيه محطتك الجاية؟`;
    } else {
      answer = `${status} أقدر أساعدك تلقى نقطة خدمة الزوار.`;
    }
    warnings = sources.filter((source) => source.source === "simulated").map((source) => ({ code: "SIMULATED_LIVE_DATA", zone: source.zone }));
    assistantResultType = "TOOL_RESULT";
  } else if (decision.intent === "explain") {
    const target = decision.targetId ? site.activities.get(decision.targetId) : undefined;
    const targetStop = target && currentPlan?.stops.find((stop) => stop.act_id === target.id);
    const constraints = [
      profile.duration_min ? `${minutesText(profile.duration_min)} متاحة` : null,
      profile.budget != null ? `ميزانية ${profile.budget} ريال` : "بدون حد ميزانية محدد",
      profile.mood ? `مزاج ${profile.mood}` : null,
      profile.interests.length ? `اهتماماتك (${profile.interests.join("، ")})` : null,
    ].filter((value): value is string => Boolean(value));
    sources = target ? [sourceForActivity(target, session.catalogVersionId)] : sourceRowsForPlan(currentPlan, site, session.catalogVersionId);
    sources = [...sources, { kind: "visit", name: "قيود زيارتك", availableMinutes: profile.duration_min, budgetSar: profile.budget ?? null, sourceRef: "session:preferences" }];
    if (target && targetStop) {
      const matches = target.interests.filter((interest) => profile.interests.includes(interest));
      const moodMatch = profile.mood && target.moods.includes(profile.mood);
      answer = `اخترت «${target.name}» لأنها ضمن مسارك بعد حساب ${constraints.join("، ")}${matches.length ? `، وتطابق اهتمامك بـ${matches.join(" و")}` : ""}${moodMatch ? "، ومناسبة لمزاجك" : ""}.`;
    } else if (currentPlan?.stops.length) {
      const next = describeNextStop(currentPlan, nowMin);
      answer = `بنيت المسار على ${constraints.join("، ")}، مع حساب وقت المشي والانتظار والزحام من الكتالوج المنشور. محطتك التالية «${next?.name ?? currentPlan.stops[0].name}».`;
    } else {
      answer = "أقدر أشرح الاختيار بعد بناء المسار. جاوبني عن وقتك وميزانيتك واهتماماتك أولًا.";
    }
  } else if (guardTopic) {
    // الهوية وكشف التعليمات: رد ثابت لا يمر على النموذج أبدًا.
    answer = guardrailReply(guardTopic, english);
    assistantResultType = "ANSWER";
  } else if (decision.intent === "chat") {
    // سوالف: رد حتمي احتياطي، وترشيحات شخصية من الكتالوج كحقائق وحيدة مسموح بها للنموذج.
    answer = chatReply(redactConversationText(visitorMessage));
    sources = searchActivities("", site, profile, session.catalogVersionId, guestSignal).slice(0, 3);
    assistantResultType = "ANSWER";
    const asksAdvice = /تنصح|ترشح|رشح|وش احسن|وش أحسن|what do you recommend|what should/i.test(visitorMessage);
    const pick = sources[0] as { id?: string; name?: string; reasons?: string[] } | undefined;
    if (asksAdvice && pick?.id && pick.name) {
      const pickActivity = site.activities.get(pick.id);
      const reason = pickActivity ? fitReasons(pickActivity, planningProfile, english ? "en" : "ar")[0] : undefined;
      answer = english
        ? `I'd start with «${pickActivity?.name_en ?? pick.name}»${reason ? ` ${reason}` : ""}. Ask me about its price or time, or say «add it».`
        : `أنصحك تبدأ بـ«${pick.name}»${reason ? ` ${reason}` : ""}. تبي أقول لك سعرها ووقتها، أو أضيفها لمسارك؟`;
      contextToPersist = mergeAssistantContext(contextToPersist, { lastSuggestedActivityId: pick.id, lastSearchIds: sources.map((source) => String(source.id)) });
      contextChanged = true;
    }
  } else if (decision.intent === "faq") {
    // Venue facts come from the published catalog; anything it doesn't hold is said plainly, never guessed.
    const hhmm = (value: number) => clock12(value < 100 ? value * 60 : value, english ? "en" : "ar");
    const opening = catalogResult.catalog.site.opening;
    const lines: string[] = [];
    for (const topic of venueFaqTopics(visitorMessage)) {
      if (topic === "hours") lines.push(english ? `According to the published event data, it is open from ${hhmm(opening.from)} to ${hhmm(opening.to)}.` : `حسب بيانات الفعالية المنشورة، المواعيد من ${hhmm(opening.from)} إلى ${hhmm(opening.to)}.`);
      if (topic === "tickets") {
        lines.push(english
          ? "The entry ticket price isn't in the event data I have, and I won't guess a number. Please check the event's official booking channel."
          : "سعر تذكرة الدخول مو موجود في بيانات الفعالية اللي عندي، وما أبي أعطيك رقم غير مؤكد. شوف قناة الحجز الرسمية للفعالية.");
      }
      if (topic === "weather") {
        const anchor = catalogResult.navigation.calibration;
        const weather = await venueWeather(eventSlug, anchor ? { lat: anchor.anchorLat, lng: anchor.anchorLng } : null, nowMin);
        lines.push(weather
          ? weather.live ? `الجو في الموقع الحين: ${weather.summaryAr}` : `ما وصلتني قراءة طقس حية الحين. ${weather.summaryAr}`
          : "ما عندي بيانات طقس لهذه الفعالية.");
        if (weather?.live) sources = [...sources, { kind: "weather", name: "Open-Meteo", temperatureCelsius: weather.temperatureCelsius, condition: weather.condition, observedAt: weather.at, sourceRef: "weather:open-meteo" }];
      }
    }
    const infoDesk = venueFaqTopics(visitorMessage).some((topic) => topic !== "weather")
      ? [...site.locations.values()].find((location) => location.status === "open" && location.aliases?.some((alias) => alias.includes("معلومات")))
      : undefined;
    if (infoDesk) {
      sources = [sourceForLocation(infoDesk, site, session.catalogVersionId)];
      lines.push(english ? `For confirmation, «${infoDesk.label}» can help.` : `ولأي تأكيد، «${infoDesk.label}» تساعدك.`);
    }
    // The hours in the answer get a source row too, so every number in the reply is traceable.
    if (venueFaqTopics(visitorMessage).includes("hours")) {
      sources = [...sources, { kind: "venue", name: site.venueName, openingFrom: hhmm(opening.from), openingTo: hhmm(opening.to), sourceRef: `catalog:${session.catalogVersionId}/site:opening` }];
    }
    answer = lines.join(" ");
    assistantResultType = "ANSWER";
  } else if (decision.intent === "help") {
    // Medical distress names a published first-aid point, without inventing a nearest distance;
    // the visitor reads the deterministic reply on a phone while the handoff is saved.
    const firstAid = [...site.locations.values()].find((location) => location.status === "open"
      && location.aliases?.some((alias) => /اسعاف|عياده|طواري|ممرض|first aid|clinic|medical/i.test(normalizeArabicText(alias))));
    if (isMedicalDistress(visitorMessage) && firstAid) sources = [sourceForLocation(firstAid, site, session.catalogVersionId)];
    const aidLabel = firstAid ? `«${firstAid.label}»` : null;
    answer = isLostChild(visitorMessage)
      ? "توجّه الآن لأقرب موظف أمن أو نقطة معلومات وأعطهم وصف الطفل ولبسه. رفعت بلاغك لغرفة العمليات كأولوية."
      : isMedicalDistress(visitorMessage)
        ? language === "fr"
          ? `Demandez une aide médicale maintenant. En cas de douleur thoracique ou de difficulté à respirer, appelez les secours immédiatement et contactez un agent de sécurité. ${aidLabel ? `Point de premiers secours répertorié : ${aidLabel}. ` : ""}Une demande d'aide a été enregistrée; n'attendez pas sa réponse pour appeler les secours.`
          : language === "ur"
            ? `فوراً طبی مدد طلب کریں۔ سینے میں درد یا سانس لینے میں دشواری ہو تو فوراً ایمرجنسی سروسز کو کال کریں اور سکیورٹی اہلکار سے مدد مانگیں۔ ${aidLabel ? `درج شدہ طبی امداد کا مقام: ${aidLabel}۔ ` : ""}عملے کو مدد کی درخواست درج کر دی گئی ہے؛ اس کے جواب کا انتظار نہ کریں۔`
            : language === "en"
              ? `Get medical help now. For chest pain or trouble breathing, call emergency services immediately and ask a nearby security officer. ${aidLabel ? `Listed first-aid point: ${aidLabel}. ` : ""}A request for staff help was recorded; don't wait for their reply before calling for help.`
              : `اطلب مساعدة طبية الآن. إذا فيه ألم صدر أو صعوبة تنفس، اتصل بالطوارئ فورًا واطلب أقرب موظف أمن. ${aidLabel ? `نقطة الإسعاف المسجّلة عندي ${aidLabel}. ` : ""}سجّلت طلب مساعدة للمشغّل، ولا تنتظر رده قبل طلب الإسعاف.`
        : "أفهم أن عندك مشكلة. رفعت طلبك للمشغّل مع إخفاء بيانات الاتصال الحساسة، وبيتابعونه من غرفة العمليات.";
    assistantResultType = "HANDOFF";
  } else if (decision.intent === "opportunity") {
    const refused = opportunityAnswer === "no" && pendingOpportunityId ? site.activities.get(pendingOpportunityId) : null;
    if (refused) {
      // «لا شكرًا»: remembered for the rest of the visit, and nothing in the route changes.
      declinedOpportunities.add(refused.id);
      contextToPersist = mergeAssistantContext(contextToPersist, { declinedOpportunityIds: [...declinedOpportunities] });
      contextChanged = true;
      declinedNow = true;
      answer = english ? `No problem, I left «${refused.name_en ?? refused.name}» out. Your plan is unchanged.` : `تمام، ما أضفت «${refused.name}»، ومسارك مثل ما هو.`;
      assistantResultType = "ANSWER";
    } else if (!currentPlan) {
      answer = english ? "You have no plan yet. Tell me who's with you and how long you have, and I'll build one." : "ما عندك مسار للحين. قل لي مين معك وكم عندكم وقت وأرتبها لك.";
      assistantResultType = "CLARIFICATION";
    } else {
      opportunityAnalysis = analyseOpportunities(currentPlan, true);
      const left = resourcesLine(opportunityAnalysis.resources);
      answer = opportunityAnalysis.best
        ? opportunityLine(opportunityAnalysis)
        : `${left ? `${left}. ` : ""}ما لقيت شي يستاهل تضيفونه الحين، ومساركم مرتب مثل ما هو.`;
      assistantResultType = "TOOL_RESULT";
    }
  } else if (decision.intent === "move") {
    // V9.1 «خلها قبل المطعم»: the same route in a new order. Nothing is added or dropped.
    const moved = decision.targetId ? site.activities.get(decision.targetId) : undefined;
    const anchor = decision.anchorId ? site.activities.get(decision.anchorId) : undefined;
    const where = decision.movePosition === "after" ? "بعد" : "قبل";
    if (!currentPlan) {
      answer = "نبني لك المسار أولًا، وبعدها أرتب محطاته مثل ما تبي.";
      assistantResultType = "CLARIFICATION";
    } else if (!moved || !anchor) {
      const options = decision.ambiguousTargetIds?.slice(0, 3).flatMap((id) => {
        const activity = site.activities.get(id);
        return activity ? [sourceForActivity(activity, session.catalogVersionId)] : [];
      }) ?? [];
      answer = options.length ? `تقصد «${options.map((option) => option.name).join("» أو «")}»؟` : !moved ? "أي محطة تبي أنقلها؟" : `تبي «${moved.name}» قبل أو بعد أي محطة؟`;
      assistantResultType = "CLARIFICATION";
    } else {
      const result = moveStop(site, planningProfile, structuredClone(currentPlan), nowMin, moved.id, anchor.id, decision.movePosition ?? "before");
      if (result.plan) {
        updatedPlan = result.plan;
        sources = sourceRowsForPlan(updatedPlan, site, session.catalogVersionId);
        answer = `جهزت اقتراحًا يرتب «${moved.name}» ${where} «${anchor.name}» مع تحديث المواعيد. ما راح يتغيّر مسارك إلا بموافقتك.`;
      } else {
        answer = result.reason === "already_there" ? `«${moved.name}» أصلًا ${where} «${anchor.name}» في مسارك.`
          : result.reason === "not_upcoming" ? "أقدر أرتب المحطات الجاية فقط؛ اللي بدأت أو خلصت تبقى مكانها."
          : `ما يمشي هالترتيب: «${result.blockedBy ?? moved.name}» موعدها ثابت أو تطلع عن وقت زيارتكم. مسارك مثل ما هو.`;
        assistantResultType = "ANSWER";
      }
    }
  } else if (decision.intent === "shorten" || decision.intent === "remove" || decision.intent === "swap" || decision.intent === "add") {
    const firstStop = !currentPlan && decision.intent === "add" && decision.targetId ? site.activities.get(decision.targetId) : undefined;
    if (firstStop) {
      // V9.1 «الثانية أحلى، أضفها» before any route exists: the route starts from that choice. It is the
      // visitor's first plan (shown and stored, then theirs to approve), built around what they picked.
      const around = buildRoute(site, { ...planningProfile, must_include: [...new Set([...planningProfile.must_include, firstStop.id])] });
      if (around.stops.some((stop) => stop.act_id === firstStop.id)) {
        updatedPlan = around;
        sources = sourceRowsForPlan(updatedPlan, site, session.catalogVersionId);
        const others = around.stops.length - 1;
        answer = others > 0
          ? `أضفت «${firstStop.name}» وبنيت حولها جولة من ${stationsCount(around.stops.length)} تناسبكم. عدّلها مثل ما تبي.`
          : `أضفت «${firstStop.name}» وصارت أول محطة في مسارك.`;
        assistantResultType = "TOOL_RESULT";
      } else {
        answer = `ما قدرت أدخل «${firstStop.name}» ضمن وقتكم أو ميزانيتكم أو عمر الأطفال.`;
        assistantResultType = "CLARIFICATION";
      }
    } else if (!currentPlan) {
      answer = decision.intent === "add"
        ? "نبني لك المسار أولًا، وبعدها أقدر أضيف نشاطًا بعد التحقق من الوقت والميزانية."
        : "نبني لك المسار أولًا، وبعدها أقدر أشيل أو أبدّل أي محطة.";
      assistantResultType = "CLARIFICATION";
    } else if (decision.needsClarification) {
      const options = decision.ambiguousTargetIds?.slice(0, 3).flatMap((id) => {
        const activity = site.activities.get(id);
        return activity ? [sourceForActivity(activity, session.catalogVersionId)] : [];
      }) ?? [];
      clarifyOptions = options.map((option) => ({ id: option.id, name: option.name }));
      answer = options.length
        ? `تقصد «${options.map((option) => option.name).join("» أو «")}»؟`
        : decision.intent === "add" ? "وش النشاط اللي تبي أضيفه؟"
          : decision.intent === "remove" ? "وش المحطة اللي تبي أشيلها؟"
          : "وش المحطة اللي تبي أبدّلها؟";
      if (latest && (decision.intent === "swap" || decision.intent === "remove")) {
        contextToPersist = mergeAssistantContext(contextToPersist, { pendingStopChange: {
          itineraryId: latest.id,
          intent: decision.intent,
          moodHint: decision.moodHint,
          preferenceHint: decision.preferenceHint,
        } });
        contextChanged = true;
      }
      assistantResultType = "CLARIFICATION";
    } else {
      const modification = applyAgentModification(decision, site, planningProfile, structuredClone(currentPlan), nowMin, live?.events, { keepFree: spoken });
      updatedPlan = modification.plan;
      const addSucceeded = decision.intent !== "add" || Boolean(decision.targetId && updatedPlan?.stops.some((stop) => stop.act_id === decision.targetId));
      // V9.1: a complaint read as a request («المطعم غالي») becomes a swap only when the engine really
      // replaces that very stop. Otherwise nothing about the route is proposed: the visitor sees the
      // cheaper or closer options that fit in its place, and decides.
      const impliedChange = implied && decision.intent === "swap" && updatedPlan ? diffPlans(currentPlan, updatedPlan) : null;
      const impliedSwapMissed = Boolean(implied && decision.intent === "swap" && decision.targetId
        && (!impliedChange || !("replacementId" in modification && modification.replacementId)
          || impliedChange.removed.length !== 1 || impliedChange.removed[0].id !== decision.targetId || impliedChange.added.length !== 1));
      if (impliedSwapMissed) {
        updatedPlan = null;
        const target = site.activities.get(decision.targetId!)!;
        const options = listAlternatives(site, planningProfile, currentPlan, target.id, nowMin, decision.preferenceHint, decision.moodHint);
        sources = options.map(({ activity, reasons }) => ({
          ...sourceForActivity(activity, session.catalogVersionId),
          zoneName: site.zones.get(activity.zone)?.name ?? activity.zone,
          reasons,
          swapFor: target.id,
          swapForName: target.name,
        }));
        const kind = implied!.need === "cheaper" ? "أوفر" : "أقرب";
        answer = options.length
          ? `هذي خيارات ${kind} تدخل مكان «${target.name}»: ${options.map(({ activity }) => `«${activity.name}»`).join(" أو ")}. اختر وحدة وأبدّلها لك.`
          : `ما لقيت خيارًا ${kind} يدخل مكان «${target.name}» ضمن وقتكم وميزانيتكم.`;
        assistantResultType = "TOOL_RESULT";
        if (options.length) {
          contextToPersist = mergeAssistantContext(contextToPersist, { lastSearchIds: options.map(({ activity }) => activity.id), lastSuggestedActivityId: options[0].activity.id });
          contextChanged = true;
        }
      } else if (!updatedPlan || !addSucceeded) {
        updatedPlan = null;
        const addRefusal = ("reason" in modification ? modification.reason : undefined)
          ?? modification.plan?.explanations.slice(currentPlan?.explanations.length ?? 0).find((line) => line.startsWith("ما قدرت أضيف «"));
        answer = decision.intent === "add"
          ? addRefusal ?? "ما قدرت أضيف النشاط ضمن الوقت أو الميزانية. اذكر اسم نشاط من الخيارات المعروضة أو اطلب تقصير الجولة أولًا."
          : ("reason" in modification ? modification.reason : undefined) ?? "ما قدرت أحدد النشاط المطلوب. اذكر اسمه أو قل لي مثلًا: «بدّل أول محطة».";
        assistantResultType = "CLARIFICATION";
      } else if (decision.intent === "shorten") {
        answer = "جهزت لك اقتراح لجولة أخف، وخليت المحطات اللي بدأت أو قرب وقتها. راجعه وطبّقه إذا ناسبك.";
      } else if (decision.intent === "remove") {
        const targetName = decision.targetId ? site.activities.get(decision.targetId)?.name : undefined;
        answer = targetName ? `جهزت اقتراحًا يشيل «${targetName}» ويعيد ترتيب ما بعدها. القرار لك.` : "جهزت اقتراحًا يشيل المحطة المطلوبة ويعيد ترتيب ما بعدها. القرار لك.";
      } else if (decision.intent === "add") {
        const targetName = decision.targetId ? site.activities.get(decision.targetId)?.name : undefined;
        const droppedNames = ("droppedIds" in modification ? modification.droppedIds ?? [] : []).map((id) => site.activities.get(id)?.name ?? id);
        answer = targetName && droppedNames.length
          ? `مسارك مليان، فجهزت اقتراحًا يضيف «${targetName}» مكان «${droppedNames.join("» و«")}» عشان يدخل في وقتك وميزانيتك. القرار لك.`
          : targetName ? `جهزت اقتراحًا يضيف «${targetName}» بعد التحقق من الوقت والميزانية. طبّقه إذا ناسبك.` : "جهزت اقتراحًا يضيف النشاط بعد التحقق من الوقت والميزانية. طبّقه إذا ناسبك.";
      } else if (modification.replacementId) {
        const oldName = decision.targetId ? site.activities.get(decision.targetId)?.name : "المحطة";
        const replacementName = site.activities.get(modification.replacementId)?.name ?? "بديل مناسب";
        answer = `أقترح تبديل «${oldName}» بـ«${replacementName}» مع الحفاظ على وقت الجولة قدر الإمكان. ما راح أغيّر مسارك إلا بموافقتك.`;
      } else {
        answer = "ما لقيت بديلًا مناسبًا بنفس القيود، فجهزت اقتراحًا يستبعد المحطة ويعيد ترتيب المسار. القرار لك.";
      }
      if (updatedPlan) sources = sourceRowsForPlan(updatedPlan, site, session.catalogVersionId);
    }
  } else {
    answer = "وضح لي وش في بالك شوي. تبي ترشيح، اتجاهات، أو تغيير في مسارك؟";
    assistantResultType = "CLARIFICATION";
  }

  // V9.1: on a spoken channel (the live call and the browser-voice fallback), a direct command
  // («أضف الزرافات», «شيل العرض», «خلها قبل المطعم») is the visitor's
  // own decision and is applied at once, with no second approval, when the engine's result is exactly what
  // was asked. A change the engine had to choose (which replacement, which stop to drop to make room) stays
  // a proposal, and so does every change made from the chat, where the card's button approves it.
  let appliedDirectChange = false;
  if (updatedPlan && latest && currentPlan && !applyDirectly && spoken && ["add", "remove", "swap", "move"].includes(decision.intent)) {
    const change = diffPlans(currentPlan, updatedPlan);
    const only = (items: Array<{ id: string }>, id: string | undefined) => items.length === 1 && items[0].id === id;
    const exact = decision.intent === "move" ? !change.added.length && !change.removed.length
      : decision.intent === "add" ? only(change.added, decision.targetId) && !change.removed.length
      : decision.intent === "remove" ? only(change.removed, decision.targetId) && !change.added.length
      : Boolean(decision.replacementId) && only(change.removed, decision.targetId) && only(change.added, decision.replacementId);
    if (exact) {
      applyDirectly = true;
      appliedDirectChange = true;
      const targetName = decision.targetId ? site.activities.get(decision.targetId)?.name ?? "" : "";
      const placed = updatedPlan.stops.find((stop) => stop.act_id === (decision.intent === "swap" ? decision.replacementId : decision.targetId));
      answer = decision.intent === "add" ? `أضفت «${targetName}» لمسارك الساعة ${clock12(placed?.start ?? nowMin)}.`
        : decision.intent === "remove" ? `شلت «${targetName}» من مسارك ورتبت الباقي.`
        : decision.intent === "swap" ? `بدلت «${targetName}» بـ«${placed?.name ?? ""}» في مسارك.`
        : `رتبت «${targetName}» ${decision.movePosition === "after" ? "بعد" : "قبل"} «${decision.anchorId ? site.activities.get(decision.anchorId)?.name ?? "" : ""}» وحدّثت المواعيد.`;
      // Removing a stop is a «no» to it for the rest of the visit: it is never suggested back, and its
      // like is not offered on free time alone. The freed time is worth one look for something that fits.
      if (decision.intent === "remove") {
        if (decision.targetId) {
          declinedOpportunities.add(decision.targetId);
          contextToPersist = mergeAssistantContext(contextToPersist, { declinedOpportunityIds: [...declinedOpportunities] });
          contextChanged = true;
        }
        opportunityAnalysis = analyseOpportunities(updatedPlan);
      }
    }
  }
  if (updatedPlan && latest && decision.intent === "build" && !applyDirectly) {
    answer = `جهزت لك اقتراح مسار جديد من ${stationsCount(updatedPlan.stops.length)} حسب تفضيلاتك. راجعه وطبّقه إذا ناسبك؛ مسارك الحالي ما تغيّر.`;
  }
  // The said hours and the opening hours differ: one honest sentence, never a silent change.
  if (resolvedWindow && updatedPlan && (decision.intent === "build" || decision.intent === "profile")) {
    const note = windowNote(resolvedWindow, { from: openingMinute, to: closingMinute }, english ? "en" : "ar");
    if (note) answer = `${answer} ${note}`;
  }
  // One opportunity, offered once, with the reason from the data; the visitor decides.
  const offeredNow = opportunityAnalysis?.best ?? null;
  if (offeredNow) {
    if (decision.intent !== "opportunity" && !english) answer = `${answer} ${opportunityLine(opportunityAnalysis!)}`;
    offeredOpportunities.add(offeredNow.id);
    contextToPersist = mergeAssistantContext(contextToPersist, { lastOpportunityId: offeredNow.id, offeredOpportunityIds: [...offeredOpportunities], lastSuggestedActivityId: offeredNow.id });
    contextChanged = true;
  }
  // Remaining time and budget for any reply about the route (the engine's numbers; estimates say so).
  const resourcePlan = updatedPlan && (!latest || applyDirectly) ? updatedPlan : currentPlan;
  const resources = opportunityAnalysis?.resources
    ?? (resourcePlan && ["build", "profile", "add", "remove", "swap", "shorten", "move", "status", "explain", "opportunity"].includes(decision.intent)
      ? remainingResources(site, planningProfile, resourcePlan, nowMin) : null);

  // ————— الصياغة الشخصية: المحرك قرّر، والنموذج يصيغ لهذا الزائر تحديدًا ثم يُفحص الإسناد —————
  const proposalPending = Boolean(updatedPlan && latest && !applyDirectly);
  const pendingDiff = proposalPending && currentPlan && updatedPlan ? diffPlans(currentPlan, updatedPlan) : null;
  // The sentence must describe the engine's actual change. If the named stop is not the one that
  // leaves the plan (it already started, or the replan reshuffled), describe the diff itself.
  if (pendingDiff && (decision.intent === "swap" || decision.intent === "remove")) {
    const targetLeaves = Boolean(decision.targetId && pendingDiff.removed.some((item) => item.id === decision.targetId));
    const alsoRemoves = pendingDiff.removed.some((item) => item.id !== decision.targetId);
    const expectedAdds = decision.intent === "swap" ? 1 : 0;
    // Every activity the draft names must really be in the diff (or a stop that stays).
    const inDiff = new Set([...pendingDiff.added, ...pendingDiff.removed].map((item) => item.name));
    const draftNamesOk = [...answer.matchAll(/«([^»]+)»/g)].every((match) => inDiff.has(match[1]));
    if (!targetLeaves || alsoRemoves || pendingDiff.added.length !== expectedAdds || !draftNamesOk) {
      const quote = (items: Array<{ name: string }>) => items.map((item) => `«${item.name}»`).join(" و");
      const keptName = !targetLeaves && decision.targetId ? site.activities.get(decision.targetId)?.name : undefined;
      answer = [
        keptName && currentPlan?.stops.some((stop) => stop.act_id === decision.targetId) ? `«${keptName}» باقية لأن وقتها بدأ أو قرب.` : null,
        pendingDiff.added.length || pendingDiff.removed.length
          ? `جهزت اقتراحًا${pendingDiff.added.length ? ` يضيف ${quote(pendingDiff.added)}` : ""}${pendingDiff.added.length && pendingDiff.removed.length ? "،" : ""}${pendingDiff.removed.length ? ` ويشيل ${quote(pendingDiff.removed)}` : ""}.`
          : "جهزت اقتراحًا يعيد ترتيب المواعيد.",
        "ما راح يتغيّر مسارك إلا بموافقتك.",
      ].filter(Boolean).join(" ");
    }
  }
  if (pendingDiff && decision.intent !== "build" && decision.intent !== "profile" && pendingDiff.added.length + pendingDiff.removed.length > 2 && !answer.includes("يشيل «")) {
    answer = `${answer} الاقتراح يغيّر محطات ثانية بعد، وكل التغييرات في البطاقة تحت.`;
  }
  const visitorBrief = buildVisitorBrief({
    site,
    profile,
    preferences: session.preferences,
    plan: currentPlan,
    nowMin,
    // Earlier visits only (copied when this visit started); this visit's own stops are in the plan.
    visitedKeys: session.previouslyVisited.length ? session.previouslyVisited : session.visitor?.visitedKeys ?? session.guestProfile?.visitedKeys,
    visitCount: session.visitor?.id ? await visitorVisitCount(session.visitor.id).catch(() => 0) : session.guestProfile?.visitCount ?? 0,
  });
  const nextAfter = describeNextStop(updatedPlan ?? currentPlan, nowMin);
  const facts = {
    النتيجة: assistantResultType,
    البيانات: compactSources(sources),
    ...(warnings.length ? { تنبيهات: "بيانات الزحام تقديرية من العرض التجريبي" } : {}),
    ...(pendingDiff ? { اقتراح_بانتظار_موافقة_الزائر: { يضيف: pendingDiff.added.map((item) => item.name), يشيل: pendingDiff.removed.map((item) => item.name), يغير_موعد: pendingDiff.moved.map((item) => item.name) } } : {}),
    ...(updatedPlan && (!latest || applyDirectly) ? { مسار_جديد_محفوظ: updatedPlan.stops.map((stop) => `${String(Math.floor(stop.start / 60)).padStart(2, "0")}:${String(stop.start % 60).padStart(2, "0")} ${stop.name}`) } : {}),
    ...(nextAfter ? { المحطة_التالية: nextAfter.name } : {}),
    ...(appliedDirectChange ? { تعديل_نُفّذ_بأمر_الزائر: true } : {}),
    ...(implied ? { مقصد_الزائر: implied.need === "cheaper" ? "يبي خيار أوفر" : implied.need === "closer" ? "يبي خيار أقرب" : "يبي نشاط أكثر تفاعلًا" } : {}),
    ...(resolvedWindow && updatedPlan ? { نافذة_الزيارة: { من: clock12(planningProfile.start_min), إلى: clock12(planningProfile.start_min + planningProfile.duration_min), ...(resolvedWindow.fit !== "inside" ? { ملاحظة: windowNote(resolvedWindow, { from: openingMinute, to: closingMinute }) } : {}) } } : {}),
    ...(comparison ? comparisonFacts(comparison) : {}),
    ...(opportunityAnalysis ? opportunityFacts(opportunityAnalysis) : resources ? { الموارد_المتبقية: opportunityFacts({ resources, best: null, others: [] }).الموارد_المتبقية } : {}),
    ...(directionsBrief ? { اتجاهات_المشي: { من: directionsBrief.originName, إلى: directionsBrief.targetName, دقائق_المشي: directionsBrief.totalWalkMin, مرورًا_بـ: directionsBrief.via, تجنبنا_زحمة: directionsBrief.avoided, زحمة_على_الطريق: directionsBrief.crowdedOnRoute } } : {}),
    ...(decision.intent === "help" ? { تحويل_للمشغل: "تم فتح بلاغ لفريق العمليات" } : {}),
  };
  const redactedMessage = redactConversationText(saidMessage);
  // البلاغات والطوارئ تبقى بنصها الحتمي حرفيًا؛ ما نترك صياغتها للنموذج.
  if (channel !== "call" && decision.intent !== "help" && !typedProposalDecision && !guardTopic) {
    const composed = await composeReply({
      message: redactedMessage,
      draft: answer,
      // unknown = nothing ran; reply in persona (refuse extraction, redirect off-topic) under the same fact rules.
      kind: decision.intent === "chat" || decision.intent === "unknown" ? "chat" : "tool",
      intent: decision.intent,
      visitorBrief,
      facts,
      history,
      channel: atKiosk ? "kiosk" : channel === "voice" ? "voice" : "text",
      // What the app shows with this reply, so the words point at it instead of repeating it.
      screen: [
        proposalPending ? "بطاقة اقتراح التعديل بزرّي الاعتماد وإبقاء المسار" : null,
        updatedPlan && !proposalPending ? "بطاقة الجدول بمحطاته ومواعيدها" : null,
        offeredNow ? `بطاقة الفرصة «${offeredNow.name}» بزر «أضف لمساري»` : null,
        !updatedPlan && sources.length && ["search", "location", "alternatives", "schedule", "crowd", "rest"].includes(decision.intent) ? `بطاقات (${Math.min(5, sources.length)}) بأزرارها` : null,
        directionsBrief ? "زر «دلّني» يفتح التوجيه التفاعلي على الخريطة" : null,
      ].filter(Boolean).join("؛ ") || "نص الرد فقط",
      proposalPending,
      // Every stop a pending proposal removes must be named in the reply, not only in the card.
      mustMention: decision.intent === "profile" ? profileMentions
        : pendingDiff && decision.intent !== "build" ? [...pendingDiff.removed, ...pendingDiff.added].map((item) => item.name) : [],
      keptNames: pendingDiff && currentPlan ? currentPlan.stops.filter((stop) => !pendingDiff.removed.some((item) => item.id === stop.act_id)).map((stop) => stop.name) : [],
      language,
      position: here ? originPhrase(here.source, here.name, english) : directionsBrief?.originName,
      nameAliases: new Map([...site.activities.values()].flatMap((activity) => activity.name_en ? [[activity.name, activity.name_en] as [string, string]] : [])),
    });
    answer = composed.text;
  }
  rememberChatTurn(session.id, redactedMessage, answer);

  const retentionExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  // The assistant may have spent seconds composing. Re-read the context under the session-row lock
  // before persisting a context change: a newer confirmation card must survive an older slow reply.
  const contextDataFor = async (tx: Prisma.TransactionClient) => {
    if (!contextChanged) return {};
    const currentSession = await tx.visitorSession.findUnique({
      where: { id: session.id }, select: { assistantContext: true, assistantContextExpiresAt: true },
    });
    const committed = readAssistantContext(currentSession?.assistantContext, currentSession?.assistantContextExpiresAt);
    const merged = reconcileConcurrentPendingCancel(contextToPersist, persistedContext, committed);
    return { assistantContext: merged ?? Prisma.JsonNull, assistantContextExpiresAt: merged ? contextExpiresAt() : null };
  };
  if (updatedPlan) {
    const stableKeys = updatedPlan.stops.map((stop) => stop.act_id);
    const dbActivities = await prisma.activity.findMany({
      where: { catalogVersionId: session.catalogVersionId, stableKey: { in: stableKeys } },
      select: { id: true, stableKey: true },
    });
    const dbActivityIds = new Map(dbActivities.map((activity) => [activity.stableKey, activity.id]));
    if (dbActivities.length !== stableKeys.length) return jsonError("CATALOG_INCOMPLETE", "بعض محطات المسار غير متاحة في الكتالوج المنشور.", 409);

    const base = new Date();
    const shouldPropose = Boolean(latest) && !applyDirectly;
    if (shouldPropose) assistantResultType = "TOOL_RESULT";
    const proposalExpiresAt = shouldPropose ? new Date(Date.now() + 15 * 60_000) : null;
    let stored;
    try {
      stored = await prisma.$transaction(async (tx) => {
        // V9.5: this create is conditional on the plan epoch observed when the request started,
        // so a cancellation that committed meanwhile aborts the build instead of being revived.
        const claimed = await claimPlanEpoch(tx, session.id, session.planGeneration);
        if (!claimed) throw new PlanChangedError();
        await tx.itinerary.updateMany({
        where: { sessionId: session.id, eventId: session.eventId, catalogVersionId: session.catalogVersionId, status: "proposed" },
        data: { status: "dismissed", decisionAt: new Date() },
      });
      const nextItinerary = await tx.itinerary.create({
        data: {
          sessionId: session.id,
          eventId: session.eventId,
          catalogVersionId: session.catalogVersionId,
          status: shouldPropose ? "proposed" : "active",
          generatedReason: `assistant_${decision.intent}`,
          baseItineraryId: shouldPropose ? latest!.id : null,
          baseLiveRevision: shouldPropose ? live!.liveRevision : null,
          proposalExpiresAt,
          totalCostCents: Math.round(updatedPlan!.total_cost * 100),
          totalWalkMin: updatedPlan!.stops.reduce((sum, stop) => sum + stop.walk_min, 0),
          totalWaitMin: updatedPlan!.stops.reduce((sum, stop) => sum + stop.wait_min, 0),
          items: {
            create: updatedPlan!.stops.map((stop, index) => ({
              activityId: dbActivityIds.get(stop.act_id)!,
              sequence: index,
              startsAt: dateForPlanMinute(base, planningProfile.start_min, stop.start),
              endsAt: dateForPlanMinute(base, planningProfile.start_min, stop.end),
              walkMin: stop.walk_min,
              waitMin: stop.wait_min,
              score: updatedPlan!.score,
              reasonCodes: stop.note ? [stop.note] : [],
              sourceRefs: [`catalog:${session.catalogVersionId}`, `assistant:${decision.intent}`],
            })),
          },
        },
      });
      // The plan applied directly supersedes the previous active plan.
      if (!shouldPropose) {
        await tx.itinerary.updateMany({
          where: { sessionId: session.id, eventId: session.eventId, status: "active", id: { not: nextItinerary.id } },
          data: { status: "superseded" },
        });
      }
      await tx.conversationTurn.createMany({
        data: [
          { sessionId: session.id, role: "user", redactedContent: redactedMessage, retentionExpiresAt },
          { sessionId: session.id, role: "assistant", redactedContent: answer, retentionExpiresAt },
        ],
      });
      await tx.assistantEvent.create({
        data: {
          sessionId: session.id,
          eventId: session.eventId,
          intent: decision.intent,
          toolName: decision.tool,
          resultType: assistantResultType as any,
          sourceCount: sources.length,
          latencyMs: Date.now() - startedAt,
        },
      });
      if (decision.intent === "help") {
        const handoff = await tx.visitorHandoff.create({
          data: {
            sessionId: session.id,
            eventId: session.eventId,
            category: "visitor_problem",
            redactedMessage,
          },
        });
        handoffId = handoff.id;
      }
      await tx.visitorSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date(), ...(await contextDataFor(tx)) } });
      return nextItinerary;
      });
    } catch (error) {
      // V9.5: the plan epoch moved (the visitor cancelled) while this build was computing.
      if (error instanceof PlanChangedError) {
        return contractError(request, "PLAN_CHANGED", "تغيّرت حالة خطتك أثناء الطلب؛ ما حفظت شيئًا. اطلبها من جديد بعد قليل.", 409);
      }
      throw error;
    }
    // A plan the assistant built directly is active now; a proposal is recorded when the visitor accepts it.
    if (!shouldPropose) await recordSessionPlan(session, stableKeys);
    if (shouldPropose && latest) {
      proposalPayload = {
        id: stored.id,
        candidate: updatedPlan,
        baseItineraryId: latest.id,
        baseLiveRevision: live!.liveRevision,
        proposalExpiresAt: proposalExpiresAt?.toISOString() ?? null,
        diff: diffPlans(currentPlan!, updatedPlan),
      };
      itineraryId = latest.id;
    } else {
      itineraryId = stored.id;
    }
  } else {
    await prisma.$transaction(async (tx) => {
      // A plan-less answer also writes context. Lock the session first so the commit-time
      // merge below sees any confirmation card issued while this answer was composing.
      await tx.visitorSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
      await tx.conversationTurn.createMany({
        data: [
          { sessionId: session.id, role: "user", redactedContent: redactedMessage, retentionExpiresAt },
          { sessionId: session.id, role: "assistant", redactedContent: answer, retentionExpiresAt },
        ],
      });
      await tx.assistantEvent.create({
        data: {
          sessionId: session.id,
          eventId: session.eventId,
          intent: decision.intent,
          toolName: decision.tool,
          resultType: assistantResultType as any,
          sourceCount: sources.length,
          latencyMs: Date.now() - startedAt,
        },
      });
      if (decision.intent === "help") {
        const handoff = await tx.visitorHandoff.create({
          data: {
            sessionId: session.id,
            eventId: session.eventId,
            category: "visitor_problem",
            redactedMessage,
          },
        });
        handoffId = handoff.id;
      }
      await tx.visitorSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date(), ...(await contextDataFor(tx)) } });
    });
  }

  // A2UI v1.0 surface built from the engine result (never from model text), validated before it leaves.
  const surface = buildAssistantSurface({
    surfaceId: `wanees_${crypto.randomUUID().replace(/-/g, "")}`,
    intent: decision.intent,
    sources,
    planIds: new Set((currentPlan?.stops ?? []).map((stop) => stop.act_id)),
    proposal: proposalPayload ? {
      id: proposalPayload.id,
      added: proposalPayload.diff.added.map((item) => item.name),
      removed: proposalPayload.diff.removed.map((item) => item.name),
      moved: proposalPayload.diff.moved.map((item) => item.name),
    } : null,
    clarifyOptions,
    clarifyIntent: decision.intent,
    handoff: Boolean(handoffId),
  });
  const ui = surface && validateA2uiMessages(surface).length === 0 ? surface : null;

  // V9.4 — what is said aloud: a few words. The screen carries the details (the plan, the cards, the map),
  // so the voice does not read them. A question, a safety answer or a failure keeps its full sentence.
  const offerSay = offeredNow && opportunityAnalysis ? opportunitySay(opportunityAnalysis) : "";
  const planShown = Boolean(updatedPlan && (!latest || applyDirectly));
  const windowSaid = resolvedWindow && updatedPlan ? windowNote(resolvedWindow, { from: openingMinute, to: closingMinute }, "ar") : "";
  // Scene 3: «إيه» to the suggestion on the screen — the same draft with that stop added.
  const acceptedOffer = Boolean(pendingOpportunityId && updatedPlan?.stops.some((stop) => stop.act_id === pendingOpportunityId) && !currentPlan?.stops.some((stop) => stop.act_id === pendingOpportunityId));
  const say = english || assistantResultType === "CLARIFICATION" || decision.needsClarification || handoffId ? answer
    : declinedNow ? "أبشر، نخليه مثل ما هو."
    : decision.intent === "compare" ? answer
    : proposalPayload ? "جهزت لك التعديل، تعتمده؟"
    : appliedDirectChange ? (decision.intent === "add" ? (acceptedOffer ? "تم، أضفتها." : "أضفتها لك.") : decision.intent === "remove" ? "تم، شلتها." : "تم، عدلتها.")
    : (decision.intent === "build" || decision.intent === "profile") && planShown ? `جهزت لك الجدول، تقدر تطلع عليه.${windowSaid ? ` ${windowSaid}` : ""}`
    : decision.intent === "add" && planShown ? "أضفتها لك."
    : decision.intent === "opportunity" ? (offerSay || (opportunityAnalysis ? "ما فيه شي يستاهل تضيفونه الحين." : answer))
    : decision.intent === "location" && mapView ? answer
    : decision.intent === "location" && directionsBrief ? "أبشر، هذا طريقك."
    : decision.intent === "location" && sources.length > 1 ? "هذي الأقرب لك."
    : decision.intent === "search" && sources.length > 1 ? "حطيت لك أفضل الخيارات."
    : decision.intent === "search" && sources.length === 1 ? `أرشح لك «${sources[0].name}»!`
    : decision.intent === "schedule" && sources.length ? "هذي العروض الجاية."
    : decision.intent === "alternatives" && sources.length ? `أرشح لكم «${sources[0].name}» بدالها، أبدّلها؟`
    : answer;

  return jsonData(request, {
      message: answer,
      // V9.4: the short spoken line for the call and the browser voice; `message` stays the written reply.
      say,
      offerSay: offerSay || null,
      ui,
      intent: decision.intent,
      tool: decision.tool,
      confidence: decision.confidence,
      needsClarification: decision.needsClarification,
      itineraryId,
      itinerary: proposalPayload ? null : updatedPlan,
      proposal: proposalPayload,
      next: describeNextStop(proposalPayload ? currentPlan : updatedPlan ?? currentPlan, nowMin),
      sources,
      warnings,
      directions: directionsBrief ? { ...directionsBrief, originId: navOriginId } : null,
      // V9.4: the map to open (by itself, on a place, or with the whole plan); independent of any plan.
      map: mapView,
      handoff: handoffId ? { id: handoffId, status: "OPEN" } : null,
      clock,
      // Audit 1.1/1.2: the reply language, the defaults a fresh plan used (tappable chips that type a
      // correcting sentence) and the one question worth asking. Never the stored profile itself.
      // Audit 3.1: which position the answer used, and why a device position was not used.
      position: here ? { zone: here.zone, source: here.source } : null,
      ...(devicePosition && !devicePosition.ok ? { positionRejected: devicePosition.reason } : {}),
      understanding: {
        language,
        assumptions: updatedPlan && !proposalPayload ? planAssumptions(preferencesNow, language) : [],
        question: updatedPlan && !proposalPayload && !offeredNow ? followUpQuestion(preferencesNow, language) : null,
        ...(implied ? { implied: implied.need } : {}),
      },
      // V9.1: the state of the route after this reply, so the client never has to guess it from the text.
      // «saved» = the visitor's active route in the database; a proposal is separate and waits for them.
      plan: {
        status: proposalPayload ? "proposal_pending" : updatedPlan ? "saved" : latest ? "unchanged" : "none",
        changedBy: updatedPlan && !proposalPayload ? (appliedDirectChange ? "visitor_command" : "engine") : null,
      },
      resources,
      // Smart Live Comparison: the two sides with the facts their cards show, and the one WANEES recommends.
      comparison: comparison ? {
        recommendedId: comparison.recommendedId,
        reason: comparison.reason,
        criteria: comparison.criteria,
        sides: comparison.sides.map((side) => ({ id: side.id, kind: side.kind, name: side.name, facts: side.facts, fits: side.fits, blockers: side.blockers, limits: side.limits, inPlan: side.inPlan, offering: side.offering ?? null, priceSar: side.priceSar, groupCostSar: side.groupCostSar, durationMin: side.durationMin, walkMin: side.walkMin })),
      } : null,
      opportunity: offeredNow ? {
        ...sourceForActivity(site.activities.get(offeredNow.id)!, session.catalogVersionId),
        zoneName: offeredNow.zoneName,
        reasons: offeredNow.reasons,
        kind: "activity" as const,
        opportunity: { kind: offeredNow.kind, offering: offeredNow.offering ?? null, groupCostSar: offeredNow.groupCostSar, extraWalkMin: offeredNow.extraWalkMin, startsAt: clock12(offeredNow.startsAtMinute), beforeStopName: offeredNow.beforeStopName, trending: offeredNow.trending },
      } : null,
      // للمكالمة الحية فقط: الحقائق المختصرة التي يُسمح للصوت أن ينطقها.
      ...(channel === "call" ? { facts } : {}),
    }, {
      persistence: "postgresql",
      catalogVersionId: session.catalogVersionId,
      generatedAt: new Date().toISOString(),
      retention: "conversation_turns_expire_after_24h",
    });
}

export async function GET(request: Request, context: Context) {
  const { eventSlug } = await context.params;
  if (!getVisitorToken(request)) return jsonError("SESSION_TOKEN_REQUIRED", "يلزم رمز جلسة الزيارة.", 401);
  const session = await resolveVisitorSession(eventSlug, request);
  if (!session) return jsonError("SESSION_NOT_FOUND", "جلسة الزيارة غير موجودة أو انتهت.", 404);
  const turns = await prisma.conversationTurn.findMany({
    where: { sessionId: session.id, retentionExpiresAt: { gt: new Date() } },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { id: true, role: true, redactedContent: true, createdAt: true },
  });
  return jsonData(request, turns.map((turn) => ({ ...turn, createdAt: turn.createdAt.toISOString() })), { persistence: "postgresql", retention: "conversation_turns_expire_after_24h" });
}
