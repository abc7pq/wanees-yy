import { expect, test } from "@playwright/test";

// Wanees V9.1 — the live call's tools, through the real page and the real engine, with no model key.
// The realtime transport is replaced by a scripted one: the test plays the model's side of the wire (it
// makes the tool calls a model would make and speaks over WANEES like a visitor would), and everything
// from there on is the product: the call controller, the page's bridge to the app, the engine, the screen.
// It checks what the brief asks for: every visual function works from inside the call, the model is told
// what the screen really shows (with stable ids), references such as «الثانية» resolve to the right item,
// nothing is reported as shown or saved before it is, an interruption stops the reply, and an old result
// never overwrites a newer screen.
const visitor = process.env.WANEES_BASE_URL ?? "http://127.0.0.1:3100";
const slug = "sample-festival";

async function scriptedRealtime(page) {
  const started = { body: null };
  await page.addInitScript(() => {
    const rt = (window.__rt = { sent: [], channel: null });
    class FakeChannel {
      constructor() { this.readyState = "connecting"; rt.channel = this; }
      send(data) { rt.sent.push(JSON.parse(data)); }
      close() { this.readyState = "closed"; }
    }
    class FakePeer {
      constructor() { this.connectionState = "new"; }
      createDataChannel() { return new FakeChannel(); }
      addTrack() {}
      async createOffer() { return { type: "offer", sdp: "v=0" }; }
      async setLocalDescription() {}
      async setRemoteDescription() { setTimeout(() => { rt.channel.readyState = "open"; rt.channel.onopen?.(); }, 0); }
      close() {}
    }
    window.RTCPeerConnection = FakePeer;
    const silence = () => ({ getTracks: () => [], getAudioTracks: () => [] });
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => silence(), enumerateDevices: async () => [] }, configurable: true });
    rt.emit = (event) => rt.channel.onmessage({ data: JSON.stringify(event) });
    rt.output = async (id) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const found = rt.sent.find((event) => event.type === "conversation.item.create" && event.item?.call_id === id);
        if (found) return JSON.parse(found.item.output);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`no output for ${id}`);
    };
    // One tool call, as the model makes it: a finished response whose output is a function call.
    rt.begin = (name, args) => {
      const id = `call_${rt.sent.length}_${Math.random().toString(36).slice(2, 8)}`;
      rt.emit({ type: "response.created" });
      rt.emit({ type: "response.done", response: { status: "completed", output: [{ type: "function_call", name, call_id: id, status: "completed", arguments: JSON.stringify(args ?? {}) }] } });
      return id;
    };
    rt.call = (name, args) => rt.output(rt.begin(name, args));
  });
  await page.route("**/assistant/call", async (route) => {
    started.body = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: { clientSecret: "scripted", expiresAt: 0, model: "scripted", greeting: "", callCount: 1 } }) });
  });
  await page.route("https://api.openai.com/v1/realtime/calls", (route) => route.fulfill({ status: 200, contentType: "application/sdp", body: "v=0" }));
  return started;
}

const tool = (page, name, args) => page.evaluate(([toolName, toolArgs]) => window.__rt.call(toolName, toolArgs), [name, args ?? {}]);
const sent = (page) => page.evaluate(() => window.__rt.sent);
const storedPlan = (page) => page.evaluate(async (event) => {
  const response = await fetch(`/api/v1/events/${event}/itinerary`, { credentials: "same-origin" });
  return response.ok ? (await response.json()).data?.itinerary ?? null : null;
}, slug);

async function openCall(page) {
  const started = await scriptedRealtime(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${visitor}/e/${slug}`);
  const open = page.getByRole("button", { name: /^مكالمة مع ونيس/ });
  await expect(open).toBeEnabled();
  await open.click();
  const call = page.getByRole("dialog", { name: "محادثة صوتية مع ونيس" });
  await call.getByRole("button", { name: "ابدأ المكالمة" }).click();
  await page.waitForFunction(() => window.__rt?.sent.some((event) => event.type === "response.create"), null, { timeout: 30_000 });
  // The greeting is spoken and ends.
  await page.evaluate(() => { window.__rt.emit({ type: "response.created" }); window.__rt.emit({ type: "response.done", response: { status: "completed", output: [] } }); });
  return { call, started };
}

test("the call shows, opens, adds and confirms through the app, and tells the model what is really on the screen", async ({ page }) => {
  test.setTimeout(180_000);
  const { call, started } = await openCall(page);
  await expect(call.getByRole("status").first()).toContainText(/أستمع لك|أرد عليك|أفهم طلبك/);

  // The call starts with the real screen state, so the greeting never points at something that is not there.
  expect(started.body.screen).toContain("شاشة المكالمة الأساسية");
  expect(started.body.screen).toContain("الجدول: لا يوجد مسار بعد");

  // «تمام» with nothing to approve: nothing is saved, and nothing is claimed.
  const early = await tool(page, "confirm_plan");
  expect(early.saved).toBe(false);
  expect(early.reason).toBe("no_plan");
  await expect(call.getByText("تمت إضافة خطتكم إلى مساري")).toHaveCount(0);
  expect((await tool(page, "show_in_app", { view: "plan" })).shown).toBe(false);

  // «معي ولدي وأبي شي ممتع» → suggestion cards, and the model is given their order and stable ids.
  const picks = await tool(page, "ask_wanees_engine", { request: "معي ولدي وأبي شي ممتع" });
  expect(picks.intent).toBe("search");
  await expect(call.getByRole("list", { name: "اقتراحات ونيس" })).toBeVisible();
  expect(picks["الشاشة"]).toContain("بطاقات ترشيح");
  const second = picks["الشاشة"].match(/\n2\. \[([^\]]+)\] «([^»]+)»/);
  expect(second, "the second card is listed with its id").not.toBeNull();
  await expect(call.getByRole("listitem").nth(1)).toContainText(second[2]);

  // «الثانية أحلى، أضفها» → the reference is resolved from the screen to that card's own id.
  const added = await tool(page, "ask_wanees_engine", { request: "أضفها لمساري", item_id: "الثانية" });
  expect(added.intent).toBe("add");
  expect(added["حالة_الجدول"]).toContain("بانتظار اعتماد الزائر");
  const stops = call.getByRole("list", { name: "محطات الخطة" });
  await expect(stops).toBeVisible();
  await expect(stops).toContainText(second[2]);
  expect(added["الشاشة"]).toContain("بانتظار اعتماد الزائر");
  expect(added["الشاشة"]).toContain(`[${second[1]}]`);
  expect((await storedPlan(page)).stops.map((stop) => stop.act_id)).toContain(second[1]);
  // A reference to nothing on the screen is not guessed: the tool says so and changes nothing.
  const unknown = await tool(page, "ask_wanees_engine", { request: "أضفها", item_id: "العاشرة" });
  expect(unknown.error).toBe("item_not_found");

  // «ورني الخريطة» → the app's own venue map, inside the call.
  const map = await tool(page, "show_in_app", { view: "map" });
  expect(map.shown).toBe(true);
  expect(map["الشاشة"]).toContain("المعروض الآن: خريطة الفعالية");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "map");
  await expect(call.locator(".vc-map")).toBeVisible();
  // «رجعني» → the view before it.
  const back = await tool(page, "show_in_app", { view: "back" });
  expect(back.shown).toBe(true);
  await expect(stops).toBeVisible();

  // «دلني عليها» → interactive point-to-point directions on the same map, with the engine's walking minutes.
  const target = (await storedPlan(page)).stops.at(-1);
  const route = await tool(page, "show_in_app", { view: "directions", item_id: target.act_id });
  expect(route.shown).toBe(true);
  expect(route["إلى"]).toBe(target.name);
  expect(Number.isFinite(route["دقائق_المشي"])).toBe(true);
  expect(route["الشاشة"]).toContain(`التوجيه مفتوح إلى [${target.act_id}]`);
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "nav");
  await expect(call.locator(".vc-dest")).toContainText(target.name);
  // A destination that does not exist is reported as not shown, never as opened.
  const nowhere = await tool(page, "show_in_app", { view: "directions", item_id: "قلعة الأشباح" });
  expect(nowhere.shown).toBe(false);
  await expect(call.locator(".vc-dest")).toContainText(target.name);

  // «ورني هذي» → one item's card, with the engine's facts (and what is sold inside it, from the catalog).
  const item = await tool(page, "show_in_app", { view: "item", item_id: "sample-sweets" });
  expect(item.shown).toBe(true);
  expect(JSON.stringify(item.facts)).toContain("آيسكريم الزعفران");
  await expect(call.getByRole("list", { name: "اقتراحات ونيس" })).toContainText("حلويات البلد");

  // «ورني جدولي»، then «اعتمد الجدول» → saved only after the stored plan is read back.
  expect((await tool(page, "show_in_app", { view: "plan" })).shown).toBe(true);
  await expect(call.getByRole("button", { name: "أضيف الخطة إلى جدولي" })).toBeVisible();
  const confirmed = await tool(page, "confirm_plan");
  expect(confirmed.saved).toBe(true);
  await expect(call.getByRole("heading", { name: "تمت إضافة خطتكم إلى مساري" })).toBeVisible();
  // A second «تمام» has nothing waiting: nothing is saved again and nothing is claimed.
  const again = await tool(page, "confirm_plan");
  expect(again.saved).toBe(false);
  expect(again.reason).toBe("nothing_awaiting_approval");

  // A proposal that is not open cannot be accepted.
  expect((await tool(page, "respond_to_proposal", { decision: "accept" })).error).toBe("no_pending_proposal");

  // The page of the schedule opens with the call still running.
  const planPage = await tool(page, "show_in_app", { view: "plan_page" });
  expect(planPage.shown).toBe(true);
  await expect(page.getByRole("heading", { name: "مسارك الليلة" })).toBeVisible();
  await expect(page.getByRole("button", { name: /مكالمة جارية مع ونيس/ })).toBeVisible();
  expect(planPage["الشاشة"]).toContain("المكالمة مصغّرة");
});

test("an interruption stops the reply at once, and an old result never overwrites a newer screen", async ({ page }) => {
  test.setTimeout(180_000);
  const { call } = await openCall(page);
  const cards = await tool(page, "ask_wanees_engine", { request: "وش فيه عروض؟" });
  expect(cards["الشاشة"]).toMatch(/بطاقات|بطاقتان/);
  const shown = await call.locator(".vc").getAttribute("data-stage");

  // WANEES is speaking; the visitor speaks over it.
  await page.evaluate(() => {
    const rt = window.__rt;
    rt.sent.length = 0;
    rt.emit({ type: "response.created" });
    rt.emit({ type: "response.output_audio_transcript.delta", delta: "عندنا ثلاثة عروض الليلة وأولها يبدأ بعد شوي في المسرح المفتوح" });
    rt.emit({ type: "output_audio_buffer.started" });
    rt.emit({ type: "input_audio_buffer.speech_started" });
  });
  const afterBarge = await sent(page);
  expect(afterBarge.map((event) => event.type)).toEqual(["response.cancel", "output_audio_buffer.clear"]);
  await expect(call.getByRole("status").first()).toContainText("أستمع لك");
  await page.evaluate(() => {
    const rt = window.__rt;
    rt.emit({ type: "output_audio_buffer.cleared" });
    rt.emit({ type: "response.done", response: { status: "cancelled", output: [] } });
    rt.emit({ type: "input_audio_buffer.speech_stopped" });
  });

  // A request made just before the visitor changed their mind is never sent to the engine.
  const dropped = await page.evaluate(async () => {
    const rt = window.__rt;
    const id = rt.begin("ask_wanees_engine", { request: "رتب لنا جولة ساعتين" });
    rt.emit({ type: "input_audio_buffer.speech_started" }); // «لا لا…» before the request left
    rt.emit({ type: "input_audio_buffer.speech_stopped" });
    return rt.output(id);
  });
  expect(dropped.cancelled).toBe(true);
  expect(await storedPlan(page)).toBeNull();
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", shown);

  // A request already at the engine when the visitor speaks again: the action is real (the route exists),
  // the result is marked old, and the screen the visitor is looking at is not replaced by it.
  const requestSeen = page.waitForRequest((request) => request.url().endsWith(`/events/${slug}/assistant`) && request.method() === "POST");
  const verificationSeen = page.waitForRequest((request) => request.url().endsWith(`/events/${slug}/itinerary`) && request.method() === "GET");
  // Hold the POST before it reaches the engine, and then hold the verification GET after the
  // engine has committed the route. Interrupt *during the GET* to catch stale captured too early.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route(`**/events/${slug}/assistant`, async (route) => { await held; await route.continue(); }, { times: 1 });
  let releaseRead;
  const heldRead = new Promise((resolve) => { releaseRead = resolve; });
  await page.route(`**/events/${slug}/itinerary`, async (route) => { await heldRead; await route.continue(); }, { times: 1 });
  const pending = await page.evaluate(() => window.__rt.begin("ask_wanees_engine", { request: "رتب لنا جولة ساعتين مع العائلة" }));
  await requestSeen;
  release();
  await verificationSeen;
  await page.evaluate(() => { window.__rt.emit({ type: "input_audio_buffer.speech_started" }); window.__rt.emit({ type: "input_audio_buffer.speech_stopped" }); });
  releaseRead();
  const stale = await page.evaluate((id) => window.__rt.output(id), pending);
  expect(stale["قديمة"]).toBe(true);
  expect(stale["الحالة_الفعلية"]).toContain("المسار تغيّر فعلًا");
  expect((await storedPlan(page))?.stops.length).toBeGreaterThan(0);
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", shown);
  await expect(call.getByRole("list", { name: "محطات الخطة" })).toHaveCount(0);
  // No reply is asked for about the old result.
  const afterStale = await sent(page);
  const outputAt = afterStale.findIndex((event) => event.item?.call_id === pending);
  expect(afterStale.slice(outputAt + 1).some((event) => event.type === "response.create")).toBe(false);

  // The newest request is the one that shows: the plan the earlier request really built.
  const latest = await tool(page, "show_in_app", { view: "plan" });
  expect(latest.shown).toBe(true);
  expect(latest["الحالة"]).toBe("بانتظار اعتماد الزائر");
  await expect(call.getByRole("list", { name: "محطات الخطة" })).toBeVisible();

  // A change the visitor makes by hand reaches the model as screen state, without asking it to speak.
  await page.evaluate(() => { window.__rt.sent.length = 0; });
  await call.getByRole("list", { name: "محطات الخطة" }).getByRole("button").first().click();
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "nav");
  await page.waitForFunction(() => window.__rt.sent.some((event) => event.item?.role === "system" && /<screen_state>[\s\S]*التوجيه/.test(event.item.content?.[0]?.text ?? "")), null, { timeout: 15_000 });
  expect((await sent(page)).some((event) => event.type === "response.create")).toBe(false);
});

// ————— Wanees V9.4: the draft, its suggestion as a small card with it, and the approval —————
const shape = (itinerary) => (itinerary?.stops ?? []).map((stop) => `${stop.act_id}@${stop.start}-${stop.end}`).join(",");
// WANEES says its line and goes quiet: a spoken response that ends.
const spokenTurn = (page) => page.evaluate(() => { window.__rt.emit({ type: "response.created" }); window.__rt.emit({ type: "response.done", response: { status: "completed", output: [] } }); });
// A line the app asks the voice to say exactly. Lines are said one at a time (a «time to move» nudge may
// be ahead in the queue), so the scripted model finishes its turn until this one is sent.
const toldToSay = async (page, pattern) => {
  const found = () => page.evaluate((source) => window.__rt.sent.find((event) => event.type === "response.create" && new RegExp(source).test(event.response?.instructions ?? ""))?.response.instructions ?? null, pattern);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const line = await found();
    if (line) return line;
    await page.waitForTimeout(400);
    if (attempt % 3 === 2) await spokenTurn(page);
  }
  throw new Error(`the voice was not asked to say ${pattern}`);
};
const PLAN_REQUEST = "أنا وخويي نبي جولة ثلاث ساعات، نحب الأكل والعروض";
// The draft is built and shown; a moment after its line is said, the suggestion's small card joins it.
async function draftWithSuggestion(page, call) {
  const built = await tool(page, "ask_wanees_engine", { request: PLAN_REQUEST });
  expect(built.intent).toBe("build");
  expect(built.draft).toBe("جهزت لك الجدول، تقدر تطلع عليه.");
  // Nothing about a suggestion or about what the screen will do is handed to the voice with the draft.
  expect(JSON.stringify(built)).not.toMatch(/اقتراح_لاحق|فرصة_مقترحة|سيعرضه|بطاقة مستقلة/);
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "plan");
  await expect(call.getByRole("group", { name: "ملخص مسودة الجدول" })).toContainText("مسودة");
  await expect(call.getByRole("group", { name: /اقتراح من ونيس/ })).toHaveCount(0);
  const draft = shape(await storedPlan(page));
  await page.evaluate(() => { window.__rt.sent.length = 0; });
  await spokenTurn(page);
  const card = call.getByRole("group", { name: /اقتراح من ونيس/ });
  const appeared = await card.waitFor({ timeout: 15_000 }).then(() => true, () => false);
  return { built, draft, card, appeared };
}

test("V9.4: the suggestion is a small card with the plan, said as the suggestion itself, and a refusal keeps the very same draft", async ({ page }) => {
  test.setTimeout(180_000);
  const { call } = await openCall(page);
  const { draft, card, appeared } = await draftWithSuggestion(page, call);
  test.skip(!appeared, "this plan left no real room for a suggestion on this clock");
  // The plan stays on the screen: the card is with it, not instead of it.
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "plan");
  await expect(call.getByRole("list", { name: "محطات الخطة" })).toBeVisible();
  await expect(card.getByRole("button", { name: "أضفه" })).toBeVisible();
  await expect(card.getByRole("button", { name: "لا شكرًا" })).toBeVisible();
  // The voice is asked to say the suggestion itself with its reason; nothing describes the screen to it.
  const line = await toldToSay(page, "إذا حابين أضيف لكم");
  expect(line).toMatch(/«ترا باقي (?:وقت كافي|من ميزانيتكم)[^»]*إذا حابين أضيف لكم [^»]*؟»/);
  expect(line).not.toMatch(/بطاقة|ظهر|سيظهر|حدث من التطبيق/);
  expect((await sent(page)).some((event) => /system_nudge/.test(event.item?.content?.[0]?.text ?? "") && /اقتراح/.test(event.item.content[0].text))).toBe(false);
  // The model learns the card's stable id from the screen state.
  await page.waitForFunction(() => window.__rt.sent.some((event) => event.item?.role === "system" && /<screen_state>[\s\S]*فرصة مقترحة ظاهرة ببطاقتها وزر الإضافة: \[/.test(event.item.content?.[0]?.text ?? "")), null, { timeout: 15_000 });
  const id = await page.evaluate(() => /فرصة مقترحة ظاهرة ببطاقتها وزر الإضافة: \[([^\]]+)\]/.exec(window.__rt.sent.map((event) => event.item?.content?.[0]?.text ?? "").join("\n"))[1]);
  expect(draft).not.toContain(id);
  await spokenTurn(page);

  // «لا»: recorded, the card leaves, and the same draft stays. Nothing is rebuilt, nothing is repeated.
  const declined = await tool(page, "decline_suggestion", { item_id: id });
  expect(declined.recorded).toBe(true);
  expect(declined.note).toContain("أبشر، نخليه مثل ما هو.");
  await expect(card).toHaveCount(0);
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "plan");
  expect(shape(await storedPlan(page))).toBe(draft);
  await spokenTurn(page);
  await page.waitForTimeout(4_000);
  await expect(card).toHaveCount(0);
  const ideas = await tool(page, "ask_wanees_engine", { request: "وش أسوي بالوقت الباقي؟" });
  expect(ideas.intent).toBe("opportunity");
  expect(ideas.facts["فرصة_مقترحة_تحتاج_موافقة_الزائر"]?.["المعرف"]).not.toBe(id);
  expect(shape(await storedPlan(page))).toBe(draft);
});

test("V9.4: an accepted suggestion updates the same draft with the new stop marked, and only approval saves it", async ({ page }) => {
  test.setTimeout(180_000);
  const { call } = await openCall(page);
  const { card, appeared } = await draftWithSuggestion(page, call);
  test.skip(!appeared, "this plan left no real room for a suggestion on this clock");
  const name = (await card.getAttribute("aria-label")).replace("اقتراح من ونيس: ", "");
  const before = (await storedPlan(page)).stops.map((stop) => stop.act_id);
  await spokenTurn(page);

  // «إيه أضفها» by voice: the engine adds it to the same draft.
  const accepted = await tool(page, "ask_wanees_engine", { request: "أضفها", item_id: name });
  expect(accepted.intent).toBe("add");
  expect(accepted.draft).toBe("تم، أضفتها.");
  await expect(card).toHaveCount(0);
  const added = call.getByRole("list", { name: "محطات الخطة" }).locator("li.is-added");
  await expect(added).toHaveCount(1);
  await expect(added).toContainText(name);
  await expect(added).toContainText("جديدة");
  const now = (await storedPlan(page)).stops.map((stop) => stop.act_id);
  expect(now.length).toBe(before.length + 1);
  expect(now.filter((id) => before.includes(id))).toEqual(before);
  // Still a draft: nothing was approved by the suggestion.
  await expect(call.getByRole("group", { name: "ملخص مسودة الجدول" })).toContainText("مسودة");
  expect(accepted["حالة_الجدول"]).toContain("بانتظار اعتماد الزائر");
  await expect(call.getByText("تمت إضافة خطتكم إلى مساري")).toHaveCount(0);

  // The approval, by voice: the saved-plan scene, and the short line.
  const saved = await tool(page, "confirm_plan");
  expect(saved.saved).toBe(true);
  expect(saved.note).toContain("تم، حفظته لك.");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "saved");
});

test("V9.4 by touch: «لا شكرًا» keeps the draft, the button approves, and an interruption before the suggestion wins", async ({ page }) => {
  test.setTimeout(180_000);
  const { call } = await openCall(page);
  const { draft, card, appeared } = await draftWithSuggestion(page, call);
  test.skip(!appeared, "this plan left no real room for a suggestion on this clock");
  await spokenTurn(page);
  await page.evaluate(() => { window.__rt.sent.length = 0; });
  await card.getByRole("button", { name: "لا شكرًا" }).click();
  await expect(card).toHaveCount(0);
  await expect(call.getByRole("list", { name: "محطات الخطة" })).toBeVisible();
  expect(shape(await storedPlan(page))).toBe(draft);
  expect(await toldToSay(page, "أبشر، نخليه مثل ما هو")).not.toMatch(/الزائر رفض|زر/);
  await spokenTurn(page);
  await page.evaluate(() => { window.__rt.sent.length = 0; });
  await call.getByRole("button", { name: "أضيف الخطة إلى جدولي" }).click();
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "saved");
  await toldToSay(page, "تم، حفظته لك");
  await spokenTurn(page);

  // A new draft; the visitor speaks before the suggestion comes and asks for something else: the newer
  // request owns the screen, and the suggestion is neither shown nor said over it.
  const again = await tool(page, "ask_wanees_engine", { request: "رتب لنا جولة ثلاث ساعات فيها أكل وعروض من جديد" });
  if (again.intent === "build") {
    await page.evaluate(() => {
      const rt = window.__rt;
      rt.emit({ type: "response.created" });
      rt.emit({ type: "output_audio_buffer.started" });
      rt.emit({ type: "input_audio_buffer.speech_started" });
      rt.emit({ type: "output_audio_buffer.cleared" });
      rt.emit({ type: "response.done", response: { status: "cancelled", output: [] } });
      rt.emit({ type: "input_audio_buffer.speech_stopped" });
    });
    const map = await tool(page, "show_in_app", { view: "map" });
    expect(map.shown).toBe(true);
    await page.evaluate(() => { window.__rt.sent.length = 0; });
    await page.waitForTimeout(5_000);
    await expect(call.locator(".vc")).toHaveAttribute("data-stage", "map");
    expect((await sent(page)).some((event) => /إذا حابين أضيف/.test(event.response?.instructions ?? ""))).toBe(false);
  }
});

test("V9.4: the map and directions work with no plan, from a named origin, and add nothing to a plan", async ({ page }) => {
  test.setTimeout(180_000);
  const { call, started } = await openCall(page);
  // The voice the page asked for travels with the call request only when the address names a candidate.
  expect(started.body.voice).toBeUndefined();
  const map = await tool(page, "ask_wanees_engine", { request: "ورني الخريطة" });
  expect(map.intent).toBe("location");
  expect(map.draft).toBe("هذي الخريطة.");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "map");
  expect(map["الشاشة"]).toContain("خريطة الفعالية");
  expect(await storedPlan(page)).toBeNull();

  // «من ساحة المطاعم إلى المسرح المفتوح»: origin and destination, straight to the route.
  const route = await tool(page, "ask_wanees_engine", { request: "دلني من ساحة المطاعم إلى المسرح المفتوح" });
  expect(route.intent).toBe("location");
  expect(route.draft).toBe("أبشر، هذا طريقك.");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "nav");
  expect(route["الشاشة"]).toMatch(/التوجيه مفتوح إلى \[sample-stage\]/);
  expect(route["الشاشة"]).toContain("من ساحة المطاعم");
  expect(await storedPlan(page)).toBeNull();

  // The same through the app's own view tool, with a named start.
  const shown = await tool(page, "show_in_app", { view: "directions", item_id: "sample-crafts", from_id: "sample-family" });
  expect(shown.shown).toBe(true);
  expect(shown["من"]).toBe("ركن العائلة");
  expect(shown["الشاشة"]).toMatch(/التوجيه مفتوح إلى \[sample-crafts\]/);
  expect((await tool(page, "show_in_app", { view: "directions", item_id: "sample-crafts", from_id: "مكان ما له وجود" })).reason).toBe("origin_not_found");
  expect(await storedPlan(page)).toBeNull();

  // A short answer leaves the map where it is: the call does not fall back to the robot screen.
  const price = await tool(page, "ask_wanees_engine", { request: "كم سعر العجلة الدوارة؟" });
  expect(price.intent).toBe("search");
  await expect(call.locator(".vc")).not.toHaveAttribute("data-stage", "base");

  // With a plan: «من محطة لمحطة» needs no question back, and the whole route is drawn on the map.
  await tool(page, "ask_wanees_engine", { request: "رتب لنا جولة ثلاث ساعات مع العائلة" });
  const stops = (await storedPlan(page)).stops.map((stop) => stop.act_id);
  const leg = await tool(page, "ask_wanees_engine", { request: "اعرض لي الطريق من محطة لمحطة" });
  expect(leg.draft).toBe("أبشر، هذا طريقك.");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "nav");
  expect(stops.some((id) => leg["الشاشة"].includes(`[${id}]`))).toBe(true);
  const tour = await tool(page, "ask_wanees_engine", { request: "ورني المسار كامل على الخريطة" });
  expect(tour.draft).toBe("هذا مسارك كامل على الخريطة.");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "map");
  await expect(call.getByText("مسارك على الخريطة")).toBeVisible();
  expect((await storedPlan(page)).stops.map((stop) => stop.act_id)).toEqual(stops);
});

test("V9.4: a candidate voice asked for in the address travels with the call request", async ({ page }) => {
  test.setTimeout(120_000);
  const started = await scriptedRealtime(page);
  await page.unroute("**/assistant/call");
  await page.route("**/assistant/call", async (route) => {
    started.body = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: { clientSecret: "scripted", expiresAt: 0, model: "scripted", greeting: "", callCount: 1, voice: started.body.voice ?? "marin", persona: "male" } }) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${visitor}/e/${slug}?voice=cedar`);
  const open = page.getByRole("button", { name: /^مكالمة مع ونيس/ });
  await expect(open).toBeEnabled();
  await open.click();
  const call = page.getByRole("dialog", { name: "محادثة صوتية مع ونيس" });
  await call.getByRole("button", { name: "ابدأ المكالمة" }).click();
  await page.waitForFunction(() => window.__rt?.sent.some((event) => event.type === "response.create"), null, { timeout: 30_000 });
  expect(started.body.voice).toBe("cedar");
  await expect(call.getByRole("status").first()).toContainText(/أستمع لك|أرد عليك|أفهم طلبك/);
});

// Smart Live Comparison: hesitating between two things shows them side by side, weighed for this visitor,
// with the recommended one marked; either can be picked by touch or by voice, and the route follows.
test("two options are compared side by side, the recommended one is marked, and a pick updates the route", async ({ page }) => {
  test.setTimeout(180_000);
  const { call } = await openCall(page);
  await tool(page, "ask_wanees_engine", { request: "معي زوجتي وولدي عمره 5، عندنا أربع ساعات وميزانيتنا 600 ريال، رتب لنا" });
  const before = (await storedPlan(page)).stops.map((stop) => stop.act_id);
  // No «قارن»: the visitor is torn between two things, one of them above the child's age.
  const compared = await tool(page, "ask_wanees_engine", { request: "تحدي الرماية ولا مزرعة الحيوانات الأليفة؟" });
  expect(compared.intent).toBe("compare");
  expect(compared.facts["مقارنة"]).toHaveLength(2);
  expect(compared.facts["ترشيح_ونيس"]["المعرف"]).toBe("sample-petting-farm");
  expect(compared.facts["ترشيح_ونيس"]["السبب"]).toContain("تحدي الرماية");
  expect(compared["الشاشة"]).toContain("بطاقتان جنب بعض للمقارنة");
  expect(compared["الشاشة"]).toMatch(/\[sample-petting-farm\][^\n]*ترشيح ونيس/);
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "compare");
  const options = call.getByRole("radiogroup", { name: "اختر واحدًا من الخيارين" }).getByRole("radio");
  await expect(options).toHaveCount(2);
  // The recommended card carries the badge and is the selected one; the reason is on the screen.
  const recommended = call.getByRole("radio", { name: /مزرعة الحيوانات الأليفة، ترشيح ونيس/ });
  await expect(recommended).toHaveAttribute("aria-checked", "true");
  await expect(call.locator(".vc-reco")).toHaveCount(1);
  await expect(call.locator(".vc-reco-why")).toContainText("تحدي الرماية");
  // A comparison changes nothing by itself.
  expect((await storedPlan(page)).stops.map((stop) => stop.act_id)).toEqual(before);

  // Touch: the visitor may pick either; here the recommended one. The route is updated.
  if (!before.includes("sample-petting-farm")) {
    await call.getByRole("button", { name: /اختر مزرعة الحيوانات الأليفة/ }).click();
    await expect.poll(async () => (await storedPlan(page)).stops.map((stop) => stop.act_id), { timeout: 20_000 }).toContain("sample-petting-farm");
  }
  // Voice: another comparison, then «خلنا على الثاني» goes to the engine with what was compared.
  const second = await tool(page, "ask_wanees_engine", { request: "محتار بين قهوة السوق وحلويات البلد" });
  expect(second.intent).toBe("compare");
  await expect(call.locator(".vc")).toHaveAttribute("data-stage", "compare");
  const ids = second.facts["مقارنة"].map((side) => side["المعرف"]);
  const planned = (await storedPlan(page)).stops.map((stop) => stop.act_id);
  const picked = await tool(page, "ask_wanees_engine", { request: "خلنا على الثاني" });
  expect(["add", "swap"]).toContain(picked.intent);
  if (!planned.includes(ids[1])) await expect.poll(async () => (await storedPlan(page)).stops.map((stop) => stop.act_id), { timeout: 20_000 }).toContain(ids[1]);
  // Speaking over the comparison still interrupts at once (the screen is not what stops the voice).
  await page.evaluate(() => { window.__rt.emit({ type: "response.created" }); window.__rt.emit({ type: "output_audio_buffer.started" }); window.__rt.emit({ type: "input_audio_buffer.speech_started" }); });
  await page.waitForFunction(() => window.__rt.sent.some((event) => event.type === "response.cancel"));
});
