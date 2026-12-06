export type PendingCancelConfirmation = { itineraryId: string; surfaceId: string; askedAt: string };
export type CancelAction = { name: string; surfaceId: string; sourceComponentId: string };

/** A cancel is valid only for the current route, the issued card, and a short-lived question. */
export function resolveCancelConfirmation(
  pending: PendingCancelConfirmation | null | undefined,
  activeItineraryId: string | null | undefined,
  action: CancelAction | null,
  message: string | null,
  now = new Date(),
): "confirm" | "keep" | null {
  if (!pending || !activeItineraryId || pending.itineraryId !== activeItineraryId) return null;
  const askedAt = Date.parse(pending.askedAt);
  if (!Number.isFinite(askedAt) || now.getTime() < askedAt || now.getTime() - askedAt > 90_000) return null;
  if (action) {
    if (action.surfaceId !== pending.surfaceId) return null;
    if (action.name === "confirm_cancel_plan" && action.sourceComponentId === "cancel_yes") return "confirm";
    if (action.name === "keep_plan" && action.sourceComponentId === "cancel_no") return "keep";
    return null;
  }
  if (!message) return null;
  const answer = message.trim().toLowerCase().replace(/[.!؟?,،]+$/u, "").trim();
  if (/^(?:نعم|اي|إيه|ايه|ايوه|أيوه|yes|oui|ہاں)$/u.test(answer)) return "confirm";
  if (/^(?:لا|لأ|no|non|نہیں)$/u.test(answer)) return "keep";
  return null;
}
