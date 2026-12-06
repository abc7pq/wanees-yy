# Changelog

All notable changes to WANEES. Dates are in Asia/Riyadh time.


## Wanees V9.5 — إلغاء الجدول بمرحلتين وحرَك الجيل (plan epoch) — 2026-12-05

- **إلغاء الجدول كاملًا لم يعد فوريًا من النص:** النص الحر («ألغِ الجدول كله») يعرض بطاقة تأكيد فقط
  (زر `confirm_cancel_plan`/`keep_plan`)، والأرشفة نفسها تحدث من زر البطاقة أو من «نعم» قصيرة بعدها
  خلال 90 ثانية — مرتبطة بالمحطة والبطاقة نفسها. رسالة مُلبَسة أو شرطية لا تُلغي شيئًا أبدًا.
- **جيل المسار (`visitor_sessions.plan_generation`):** كل إنشاء أو اعتماد أو رفض أو إلغاء مؤكَّد يرفع
  الجيل داخل معاملته؛ الطلب الذي بدأ قبل الإلغاء يُرفض بـ `409 PLAN_CHANGED` ولا يعيد إحياء الزيارة
  الملغاة — أثبتَ الاختبار العكسي أن الجولة المبدئية كانت تعود بعد الإلغاء في الإصدار السابق.
- **إعادة التشغيل (idempotency replay) لا تعيد جدولًا ملغى:** إعادة إرسال نفس المفتاح بعد الإلغاء ترجع
  `409` بدل إعادة عرض الجولة القديمة، والاقتراح المنتهي لا يُعاد عرضه.
- **الواجهة:** بعد الإلغاء المؤكَّد تُمسح بطاقات الجدول القديمة من المحادثة، والتوجيه الصوتي/المحاكى
  وإصدار الاتجاهات وشاشة الاتجاهات وسجل «رجوع» في المكالمة كلها تُبطل؛ الرد المتأخر لا يعتمد جولة
  ملغاة بل يتحقق من الخادم عبر `GET /itinerary`، والإجابات بلا جدول لا تُحجب أبدًا.
- فحص عكسي (RED) على الإنتاج القديم وإيجابي (GREEN) على الخادم المحدَّث + اختبارات وحدة لكل مسار
  جديد + تدقيق مستقل للخادم (ناجح) ثم للواجهة.

## Wanees V9.4.3 — ملاحظات تجربة المكالمة — 2026-11-30

- «اعرض جدولي» يعرضه داخل شاشة المكالمة؛ صفحة «مساري» فقط إذا طلبها الزائر صراحةً.
- جملة الاقتراح: «ترا باقي وقت كافي وعلى ميزانيتكم، إذا حابين أضيف لكم …؟»، وتُعاد مرة إذا انقطعت قبل ما تُسمع.
- «ورني بديل»: بديل واحد مرشَّح فقط، بعد تجربة التبديل فعليًا في المحرك، واختيار بطاقته يبدّل المحطة.
- شُغّلت اختبارات الوحدة وفحص حي للبدائل فقط؛ اختبارات المتصفح والخادم الكاملة لم تُشغَّل.

## Wanees V9.4.2 — تنظيف البرومت — 2026-11-30

- صيغة واحدة للاقتراح («ترا يمدي نضيف لكم…») بدل ثلاث، ويُقال مرة واحدة من النص الجاهز.
- شيلت «أبرز أهم ميزة في الجدول»، وصارت أمثلة المقصد حاسمة («عيالي طفشوا» = اعرض الآن).
- قسم لهجة بأمثلة «قل / لا تقل»، وحذف المكرر وسطر الشاشة العامة من برومت المكالمة.
- لم تُشغَّل اختبارات المتصفح والخادم لهذا التحديث (تعديل نص البرومت فقط)؛ اختبارات الوحدة فقط.

## Wanees V9.4.1 — تصحيحات بعد أول مكالمة حقيقية — 2026-11-30

- **الاقتراح يُقال نفسه:** الصوت كان ينطق وصف الشاشة («بيطلع قدامكم اقتراح»). الآن تصله الجملة جاهزة بسببها («ترا يمدي نضيف لكم…، الوقت يسمح والميزانية باقي منها. أضيفه؟») ولا يصله أي وصف للشاشة.
- **بطاقة الاقتراح صغيرة مع الجدول** بدل مشهد كامل يخفيه.
- **بدون استئذان:** الرغبة طلب يُنفَّذ («زوجتي ودها مسرحية» = بحث وعرض فورًا)؛ قسم «أهم القواعد» في أول البرومت ووصف الأداة.
- **برومت المكالمة أقصر** (من نحو 30 ألف حرف إلى نحو 25.5 ألف) بدمج المكرر.

## Wanees V9.4 — Natural Voice & Intelligent Interactive Experience — 2026-11-30

المرجع الكامل: `docs/WANEES_V9_4.md`. فوق V9.1 وV9.2 والمقارنة الذكية ويحافظ عليها.

- **الصوت:** الافتراضي `marin` (المرشح الأول)، والمرشحون `marin`/`cedar`/`ash`/`verse`/`echo` يُجرَّبون على مكالمات حقيقية بـ`?voice=` في وضع النموذج الأولي. الشخصية وصيغة التعريف بالنفس تتبعان الصوت. صوت مخصص يُضبط بمعرّفه بدون تعديل كود. الأصوات لم تُقارن بالسمع (لا مفتاح OpenAI).
- **صيغة المتكلم** في البرومت وجمل المحرك وتسميات الشاشة.
- **ردود صوتية قصيرة جدًا:** حقل `say` من المحرك («جهزت لك الجدول، تقدر تطلع عليه.»، «تم، عدلتها.»، «أضفتها لك.»، «أبشر، هذا طريقك.»، «تم، حفظته لك.»)؛ الجدول لا يُقرأ صوتيًا.
- **خرائط وتوجيه مستقلان:** `app/lib/navigation-intent.ts`. بدون جدول، من نقطة يسميها الزائر («أنا عند KSA1، دلني على أفريقيا»)، ولا يضيف للجدول. `show_in_app` صار له `from_id`.
- **فهم السياق:** «من محطة لمحطة» = الحالية والجاية بدون سؤال؛ «المسار كامل» = كل المحطات على الخريطة بالترتيب؛ «أول/آخر محطة»، «اللي قبلها».
- **الوقت والميزانية:** في وضع النموذج الأولي يبقى وقت الزائر كما قاله (12–4) ويُزاح جدول الفعالية المحاكى ليغطيه؛ خارجه الساعات المنشورة هي المرجع.
- **المشاهد داخل المكالمة:** مسودة الجدول بملخصها ← بطاقة اقتراح مستقلة ← (موافقة: نفس الجدول محدّثًا والمحطة مميّزة) أو (رفض: نفس الجدول بلا إعادة توليد) ← اعتماد بالصوت أو اللمس. المكالمة ما ترجع لشاشة الروبوت بعد كل رد.
- **إصلاح:** «شيل أول محطة» كانت تُقرأ إضافة بدون نموذج التصنيف («محطة» تحتوي «حطه»).
- **البرومتات:** `wanees-agent-v9.4`، وأُزيلت التعليمات المتعارضة (الصوت الثابت Cedar، جملتان في الرد، الاقتراح مع الجدول، «أشيّك لك»).
- **الاختبارات:** `npm run test:v94`، `app/lib/v94-test.mjs`، اختبارات متصفح للمشاهد، وخطوة CI.

## Smart Live Comparison — 2026-11-30

المرجع: `docs/SMART_LIVE_COMPARISON.md`. فوق V9.2 ويحافظ عليه.

- **المقارنة داخل المكالمة:** نية `compare` جديدة (`app/lib/compare.ts`). تردد الزائر بين خيارين يكفي، بدون كلمة «قارن»؛ الخياران يُفهمان من كلامه أو من الشاشة أو مما عُرض للتو (نشاطان، منطقتان، مطعمان، منتجان، تجربتان).
- **الموازنة:** التكلفة، المدة، الأجواء، المسافة، والملاءمة، مع الميزانية والوقت الباقيين والعمر وما رُفض أو جُرّب. ترشيح واحد بسببه، أو لا ترشيح إذا لم يناسب أي منهما.
- **الشاشة:** بطاقتان متجاورتان بمكوّن المقارنة الموجود، شارة «ترشيح ونيس» وسطر السبب.
- **الاختيار:** بالصوت («الأولى»، «خلنا على X») أو باللمس؛ يُضاف للمسار أو يبدّل الخيار الآخر إذا كان محطة فيه.
- **الوعي:** `discover.compare` في سجل الإمكانيات، قسم «المقارنة الذكية» في البرومت، ووصف الأداة.
- **الاختبارات:** `npm run test:compare`، `compare-test.mjs`، واختبار متصفح جديد.

## Wanees V9.2 — Context-Aware Scenario Generation — 2026-11-30

المرجع الكامل: `docs/WANEES_V9_2.md`. مطبّق فوق V9.1 ويحافظ عليه.

- **وضع النموذج الأولي:** علم `WANEES_FEATURE_PROTOTYPE_SCENARIOS` (يعمل افتراضيًا، يُطفأ للتشغيل الحقيقي). عند إطفائه لا يُولَّد ولا يُقرأ أي شيء محاكى، والبرومتات ترجع لنص V9.1.
- **المحرك هو من يستكمل:** `packages/engine/src/prototype.ts` (حتمي) يستكمل سعرًا أو مدة ناقصة من التجارب المشابهة في نفس الكتالوج، ومحطة صغيرة واحدة مميزة لكل منطقة بلا بيانات محلات ومنتجات. لا شيء عن الزائر أو العمر أو السلامة.
- **الحفظ:** عمودا `Activity.simulated` و`Activity.prototype` (ترحيل `20261130090000_prototype_scenarios`)؛ يُولَّد مرة عند تحميل الكتالوج ويُعاد استخدامه بمعرّفات ثابتة، وأعمدة المنظّم لا تُمس. لوحة المنظّم لا تعرض الصفوف المولّدة ولا تنسخها إلى مسودة.
- **التكامل:** المحطة المولّدة صف حقيقي: بطاقة، إضافة وحذف، حساب وقت وميزانية، خريطة، وتوجيه من نقطة إلى نقطة. تدخل المسار بطلب الزائر أو موافقته فقط.
- **القيود السابقة:** ما شاله الزائر أو رفضه لا يرجع عند إعادة البناء؛ آخر كلام صريح يغلب في قيده فقط.
- **الاحتياطي:** الميزانية سقف لا هدف؛ المخطِّط يترك 15% منها وآخر الزيارة فاضيًا (بعد أول ثلاث محطات).
- **الفرص:** لا اقتراح لمجرد وقت أو مبلغ متبقٍ؛ سبب «مميز في المنطقة»؛ وبعد اقتراحين بلا رد يسكت ونيس.
- **البرومتات:** `wanees-agent-v9.2` بقسم الاستكمال الذكي مدموجًا مع V9.1، واستبدال السطرين اللذين يمنعان الاستكمال.
- **الوضوح:** سطر «نموذج أولي، بعض التفاصيل تجريبية» على مستوى التطبيق.
- **الاختبارات:** `npm run test:v92` (الحالات الـ11)، `app/lib/prototype-test.mjs`، `tests/ui/prototype-scenarios.spec.mjs`، وخادم رابع في CI بالعلم مطفأ.

## Wanees V9.1 — Proactive Intelligence & Application-Aware Realtime Voice — 2026-11-29

المرجع الكامل: `docs/WANEES_V9_1.md`.

- **البرومتات:** `wanees-agent-v9.1` بديلة عن v8 (الذكاء الأساسي، الوعي بإمكانيات التطبيق، المكالمة الصوتية، الأدوات، السياق الديناميكي، السلامة، وقنوات الشات والشاشة العامة والصوت البديل). حُذفت الشخصية الأنثوية وصيغة المؤنث وصوت Marin، و«جملتان في الدور»، وعبارة الانتظار قبل كل أداة، وسؤال التقييم بعد كل محطة، وسؤال عمر الطفل بعد كل جدول.
- **الصوت:** `cedar` بشخصية رجولية سعودية. النموذج `gpt-realtime-2.1` والتفكير `low` وVAD وتنقية الضجيج بلا تغيير (صار ضبط الأخيرين بمتغيري بيئة بعد اختبار حقيقي).
- **الوعي بالتطبيق:** سجل `app-capabilities.ts` (28 إمكانية موصولة فعليًا، باختبار يقرأ الكود)، وأداة `show_in_app` (الخريطة، التوجيه من نقطة إلى نقطة، الجدول، صفحة مساري، بطاقة عنصر، رجوع)، و`item_id` لعنصر الشاشة، و`decline_suggestion`.
- **حالة الشاشة:** `screen-state.ts` يصف المعروض بمعرّفات ثابتة ويحل «الثانية» و«اللي على اليمين» و«هذي»؛ يصل للنموذج مع كل نتيجة أداة وعند كل تغيير يدوي.
- **المقاطعة الفورية:** كتم محلي فوري، إلغاء الرد وتنظيف مخزن التشغيل، سجل بالجزء المسموع، نتائج قديمة لا تكتب فوق الأحدث، وطابور طلبات مرتب. ومقاطعة للصوت البديل بقدر ما يسمح المتصفح.
- **الذكاء الاستباقي:** `opportunities.ts` (الوقت والميزانية المتبقيان وفرصة واحدة بسبب من البيانات، ترجع مع نتيجة التخطيط؛ الوقت الفاضي وحده سبب ضعيف يُعرض مرة واحدة في الزيارة، وسؤال الزائر «وش أسوي بالوقت الباقي؟» يُجاب بأفضل ما يدخل في وقته؛ والمحطة اللي يشيلها ما تُقترح عليه ثانية)، `visit-window.ts` («من 12 إلى 4» مقابل ساعات العمل)، نية `move` («خلها قبل المطعم»)، نية `opportunity`، وقراءة الشكوى كطلب («المطعم غالي»، «عيالي طفشوا»، «بعيد»).
- **الكتالوج:** عمودا `Activity.offerings` و`Activity.trending` (ترحيل `20261129090000_activity_offerings`، مدقق `packages/engine/src/offerings.ts`). أمثلة في المهرجان التجريبي فقط؛ لم يُختلق شيء لبوليفارد وورلد.
- **الأمر المباشر:** في المكالمة يُنفَّذ أمر الزائر الصريح فورًا إذا كانت النتيجة هي المطلوب بالضبط؛ ما يختاره المحرك يبقى اقتراحًا. الشات يحافظ على اعتماد البطاقة.
- **الاختبارات:** `npm run test:v91` (جدول §12 على الفعاليتين)، `tests/ui/call-realtime-tools.spec.mjs` (أدوات المكالمة عبر الصفحة والمحرك بناقل مُحاكى)، واختبارات وحدات جديدة. لم يُختبر النموذج الحي ولا الأجهزة (لا مفتاح OpenAI هنا).

## redesign-ux (نسخة العمل «s») — 2026-11-27

- تجربة الزائر الجديدة: «ابدأ مع ونيس» (شات / مكالمة)، شات ببطاقات مصوّرة وبطاقة خطة، مكالمة ملء الشاشة بواجهة تتغير حسب رد المحرك (بطاقات، مقارنة، محطات، خريطة ومسار، تأكيد الحفظ، اقتراح التعديل)، وتوجيه داخل المكالمة على خريطة الموقع. التفاصيل: `docs/REDESIGN_UX.md`.
- شريط التنقل: «الرئيسية، مساري، الخريطة، حولي، أنا».
- شخصية ونيس `wanees-agent-v8`: الاقتراح أولًا، أقل أسئلة ممكنة، مبادرة من بيانات المحرك، وصوت أنثوي سعودي (الافتراضي المؤقت `marin`).
- الدفعة الثانية: مطابقة البداية ومساري وقائمة المحطة ودلّني والخريطة وحولي وأنا والتقييم للمرجع؛ نية المقارنة «قارن بين X و Y» في المحرك؛ اختيار مخرج الصوت في المكالمة الحية؛ تباين أسماء المحطات على الخريطة 4.5:1.
- موجات المكالمة من الصوت الفعلي (`audio-meter.ts`)، وقياس زمن البدء والرد (`createCallTimer`). خطة التقييم: `docs/VOICE_EVALUATION.md`.
- الدفعة الثالثة (التصميم المعتمد بعشر حالات): شاشة مكالمة جديدة (`CallScreen.tsx`، `call.css`) بحالات الاستماع والتخطيط واقتراح الخطة وعرض الفعالية والمقارنة والتوجيه وتأكيد الحفظ والتعديل، شريط تحكم موحّد، تصغير المكالمة مع شريط رجوع، موافقة صوتية، أداة `confirm_plan`، و«مساري» بخط زمني. التأكيد يظهر بعد قراءة الخطة من قاعدة البيانات فقط.
- وصف الزيارة («معي عائلتي ونبي ألعاب ومسرحية وعشاء لثلاث ساعات») يبني الخطة قبل وجود مسار بدل البحث عن مطاعم (`describesVisit`).
- اختبار متصفح جديد للمكالمة الكاملة: `tests/ui/call-flow.spec.mjs`.
- نسخة تجربة على GitHub Codespaces (`.devcontainer/`): تُفتح من الجوال بقاعدة بيانات تجريبية خاصة، وتسحب آخر `main` عند كل فتح. الخطوات في `.devcontainer/README.md`.
- الوقت للزائر بنظام 12 ساعة («7:00 م») في كل مكان يقرؤه أو يسمعه: مساري، المكالمة، ردود ونيس، التنبيهات، الخريطة واللوحة العامة (`app/lib/clock-format.ts`). الحساب الداخلي يبقى بالدقائق، ولوحة المنظّم تبقى 24 ساعة.

## Unreleased

### Call Wanees from the first screen

- The welcome screen has «اتصل بونيس وكلّمه بصوتك». One tap prepares a starter plan (from what the visitor
  already typed, or safe defaults), opens the ونيس tab and the voice call, which waits for «ابدأ المكالمة»
  because the browser needs that tap before it may play sound. The visitor then says who is with them and what
  they like, and the plan changes as in a typed chat. It is hidden on the pitch screen and while registration is
  required. Browser test in `tests/ui/app-shell.spec.mjs`.

### Light is the default look

- The visitor app opens light (the white background) for everyone, also on a phone set to dark. Dark mode is
  now the visitor's choice in «أنا ← المظهر», which offers «فاتح» (default), «داكن» and «مثل الجوال» (follow
  the phone, the old automatic behaviour). The device cookie stores only a choice that differs from light, so
  picking «فاتح» removes it. The browser bar colour comes from the same choice on the server, so it no longer
  turns purple over a white page.
- Western digits in the last few places that still used Arabic-Indic ones: the crowd percentages on the map,
  the operator panels and the organizer dashboard («72%», not «٧٢٪»), «تنحذف بعد 5 دقائق» in the location
  consent, «رمز من 6 أرقام» in visitor registration, and «حرفين إلى 60 حرف» in its name check. Visitors can
  still type Arabic-Indic digits; they are read as before.
- Tests: a dark phone with no choice gets the white page; the dark accessibility sweep runs with «مثل الجوال»;
  «داكن» survives a reload and «فاتح» clears the cookie.

### A2UI conformance

- New unit test `app/lib/a2ui-conformance-test.mjs` (in `npm test`) checks every card Wanees can send against the
  official A2UI v1.0 JSON schemas: activity, swap, place, proposal, clarify, handoff and crowd cards, and all three
  nudges, found by walking the event clock through real plans. Every button is tapped, and the action it sends
  must pass both the official renderer-to-agent schema and our own `/assistant` schema. The test also checks that
  the schemas reject a wrong version, a component outside the catalog, a button with no action and an unknown event
  field. Every card passed as built; nothing in the builder had to change.
- The schemas are copied unchanged from a2ui-project/a2ui (Apache 2.0, pinned commit) into
  `packages/contracts/a2ui/v1_0/`, with a README on how to update them. `ajv` (already in the lockfile) is now a
  root dev dependency.
- The React renderer and the test share one function, `buttonAction()` in `app/lib/a2ui.ts`, that turns a tapped
  button into its A2UI action, so the test checks what the app really sends.
- Browser test in `tests/ui/app-shell.spec.mjs` taps real chat cards on Chromium, Firefox and WebKit: «على الخريطة»
  on a toilet card opens the map, and «أضف لمساري» sends the visitor's words, shows the proposal card, and
  «اعتمد الاقتراح» on that card puts the activity in «مساري».

### Phone-app experience: talk instead of a questionnaire

- The five-question picker is gone from the visitor app. Every way into a plan is a sentence: the opening chat,
  one tap on «إيه، نفس الجو» or «ابدأ بذوقك السابق» for a returning visitor (built straight from the saved
  preferences), and a visit that has to register first, which keeps the sentence and builds the plan as soon as
  registration completes. Without PostgreSQL, the legacy `/demo` reads the same sentence with the deterministic
  `understandMessage` on the device and builds the in-memory demo plan from it. The optional start point moved
  next to the message box. The home page now shows a chat, not «سؤال 1 من 5».
- Every stop in «مساري» has a ⋯ menu in a bottom sheet: walking directions, show on the map, «ليش هذي المحطة؟»,
  swap, remove and share. Swap, remove and «why» go through the assistant, so a change is still proposed and the
  visitor decides; share sends the event link and the stop time, never a session or plan id. The phone's Back
  button closes the sheet.
- On a phone up to 860 px tall the welcome screen is compact (smaller logo, no second mascot), so the message box,
  the send button and the examples are above the fold.
- Live walking guidance no longer closes on a single GPS error (audit 3.3): a timeout or lost signal keeps the
  guide on the last good position with one notice; only a revoked location permission ends it.
- Browser test `tests/ui/mobile-app.spec.mjs`: no questionnaire, the send button above the fold at 360 × 740, the
  stop menu and Back, and no sideways scrolling on any tab.
- App shell. On phones the first screen is a chat: Wanees greets in a bubble and the message box is docked at
  the bottom like a messaging app, with the start point and the examples in one sideways-scrolling row above it.
  On phones and tablets the top bar stays put (sticky, blurred) over a soft app background, controls get a small
  press-down and no tap flash, and switching tabs cross-fades with View Transitions (Chrome, Safari 18) while the
  top bar and the tab bar stay still; reduced motion turns it off.
  Prices (`--gold`) are a shade darker in the visitor app (`#8c5714`) so they keep 4.5:1 on the new background.
  The responsive test treats a control inside a sideways-scrolling strip as reachable, not clipped.
- `npm run start:local` applies pending database migrations before it builds. After a `git pull` the apps
  used to start against the old schema and the catalog failed to load (Prisma P2022).
- Found by checking every page by hand and on all three browsers:
  - Western digits on the live board, the crowd theater and the organizer's dates, as the identity guide
    says («18:30»، «40%»، «27/11/2026، 04:36» in 24-hour time). They still used Arabic-Indic digits.
  - «أنا ← وقتك» said «3 ساعة»; visit hours now agree in Arabic («ساعة ونص»، «ساعتين»، «3 ساعات»), and the
    organizer's delays say «تأخير 5 دقائق», not «5 دقيقة».
  - In dark mode «جارٍ تجهيز الخريطة…» was light text on the light map card (1.1:1). The light map islands
    set their text colour again, since `color` is inherited already resolved.
  - `/events/{slug}` answers with a real 307 to `/e/{slug}` (query kept). The redirect inside the page
    reached the browser mid-render, so it showed a page and jumped a moment later.
  - A link to an event that does not exist says «ما لقينا هذي الفعالية» and offers the home page, instead of a
    retry that cannot help; `visitor/me` and the SMS sign-in answer 404 `EVENT_NOT_FOUND` there, like `/live`,
    not 503 (OpenAPI updated).
  - On a 320 px phone the crowd theater no longer scrolls sideways (its page grid could not shrink), and the
    organizer's «الزوار» list no longer does on any phone: the table's screen-reader caption escaped the
    table's own sideways scroll.
  - The accessibility sweep bounds its wait for an idle network to 10 s; on Firefox an unbounded wait used
    up the whole test on a page that had already rendered.
- `npm run verify:local` no longer fails with a bare 401 when visitor registration is on locally: the three
  anonymous-visit flows are marked skipped, with the command that runs them with registration off.
- Identity guide and emoji sheet, applied to the visitor app:
  - Dark mode in the guide's night purple (not black), with the brand teal, yellow and orange as text accents. It
    follows the phone; «أنا ← المظهر» pins it to light or dark with a device cookie the server reads, so the first
    paint is already right. Only the visitor app changes; the kiosk, board and home page keep their look, and
    browsers without `light-dark()` stay light. Every hard-coded colour on the visitor screens became a token
    whose light value is the old colour, so light mode is unchanged. The map stays a light illustration and the
    mascot sits on a white sticker at night.
  - «كيف كانت ليلتك مع ونيس؟» uses Wanees's five faces from the emoji sheet instead of phone emoji, in light
    rounded tiles like the sheet.
  - The guide says no emoji in interface controls: «حولي», the compass guide, the voice call and the chat
    buttons use thin outline icons (`app/components/UiIcon.tsx`). Chat messages keep their emoji.
  - «إيه، تذكّرني» was a plain browser button; it is now the brand's primary button.
  - Tests: the accessibility sweep (contrast included) runs on every visitor screen in dark mode, the «المظهر»
    choice survives a reload and clears its cookie on «تلقائي», and the rating card shows the five drawn faces.
- The browser suite waits up to 15 s (not 5 s) for an assertion, because building the first plan on a cold CI
  runner with two browsers at once sometimes took longer.
- UX pass on the phone screens:
  - After «يلا» the visitor sees their sentence go out as a chat bubble and Wanees typing, instead of only the
    button label changing.
  - The «now / next» card has one main action («دلّني عليها» / «دلّني داخل المحطة»), the time left («باقي 12 د»,
    «تبدأ بعد 6 د», «الموقع يفتح 18:00»), the zone and the walk, then three small tiles: on the map, find a place,
    ask for help. Its notes are one line. The banner under it that repeated the same stop is gone.
  - On the opening screen «اعثر على مكان» says what it finds (حمام، بوابة، إسعاف) and, like the operator link, no
    longer competes with the chat.
- The visitor app turns off the Next.js development badge (`devIndicators: false`): on a phone it covered the
  bottom navigation's «أنا» tab. Build and runtime errors still open the development overlay.

### Accessibility sweep and contrast

- `tests/ui/accessibility.spec.mjs` checks WCAG 2.2 basics without a new dependency, on the visitor home, both
  events, a built plan, the live board, the kiosk page, organizer sign-in, the dashboard and the event workspace,
  in Chromium, Firefox and WebKit. It checks the Arabic RTL document, landmarks, an accessible name on every
  control, labelled fields, alt text, unique ids, 24 × 24 px buttons and text contrast (4.5:1, 3:1 large). A
  self-check plants one fault of each kind and requires the sweep to report it. Text over gradients or images is
  skipped and still needs a visual check.
- Contrast fixes it found. Muted labels (`--ink-3`, `--dim`) went from `#857c9e` (3.9:1 on white) to `#6a6286`
  (5.7:1), the value the visitor flow already used. Prices (`--gold`) are now `#9c6118`, success green (`--ok`)
  `#137a4f`, and the brand teal for text (`--teal`) `#007766`, so the organizer's badges reach 4.5:1 on their
  tinted backgrounds.

### Kiosk screens in the organizer app

- The event page has a «شاشات الاستعلام» panel (`admin/app/events/[eventSlug]/kiosk-screens.tsx`). Owners and
  admins add a screen by name at an open walkway node of the published catalog and get its link once, with a QR
  code to scan from the screen; the token stays in the link's fragment and only its hash is stored. Revoking asks
  first, ends the screen's open visit, and folds the screen under «الموقوفة». Operators see the list. It uses the
  existing kiosk API; there is no schema change.
- Browser test: an organizer adds a kiosk on a phone, opens it from the link on another device, and revokes it.
- A database error while loading a published catalog is now logged in production (`wanees.catalog`
  `catalog_load_failed`) instead of silently becoming «الفعالية غير متاحة». CI prints the servers' logs when the HTTP
  integration job fails.

### Engineering audit — phase 6 (proof)

- Nightly agent eval with the real model (`.github/workflows/agent-eval-nightly.yml`,
  `scripts/nightly-agent-eval.mjs`): 3 runs on Boulevard World and the sample festival, failing on any guardrail
  or grounding failure or a pass rate under 95%. It needs the `OPENAI_API_KEY` repository secret and builds
  the apps on the runner (or evaluates `vars.WANEES_EVAL_BASE_URL`, a staging server). New personas: no survey,
  a plane-loving child, categories, a located visitor, a returning visitor, a kiosk, Saudi slang, French and
  Urdu (French and Urdu run only with `--model`). `agent-eval` gains `--model`, `--min-pass`, a GitHub step
  summary, and waits out the session rate limit instead of failing.
- Per-visitor AI fallback (`app/lib/circuit-breaker.ts`): one visitor's timeouts no longer switch the model
  off for everyone. Each visit has a breaker (5 failures in 60 s open it for 30 s, then one trial), plus a
  shared breaker at 25 failures for a provider outage. Classification timeouts are 3 s.
- Request hardening: state-changing API requests from another site's page get 403 `ORIGIN_FORBIDDEN`
  (native apps, kiosks and webhooks send no Origin; `WANEES_ALLOWED_ORIGINS` trusts more), and pages in both
  apps carry a per-response nonce `script-src` with `'strict-dynamic'` (`packages/contracts/src/web-security.ts`).
  Every page now renders per request.
- The second event end to end: `sample-festival` is a whole event (`app/data/sample_festival.json`) with its own
  GPS calibration, gates, services, walkways, 16 described and tagged activities and schedules, seeded through the
  same helpers as Boulevard World. `npm run test:any-event` runs the visitor flow on any event from its catalog
  alone; CI runs it, the agent contract and the agent eval on the sample festival too.
- «وش أول شي نسويه؟» now asks for the next stop instead of falling to «وضح لي».
- Unticking «تذكّرني» in «أنا» could flip back on a slow connection, when the tab's own reading of the visit
  arrived after the change. Readings that started before a change, or while it is saving, are now ignored.

### Engineering audit — phase 5 (any screen)

- One agent contract for every screen (`packages/contracts/src/agent.ts`): the request (message or action, reply
  mode, position, language, link grant) and the response (text, A2UI, sources, proposal, directions). The
  assistant takes `language` (a language picked on the screen) and `linkGrantId`.
- Kiosk screens (`KioskDevice`, migration `20261128090000_kiosk_devices`): organizers register a screen at a walkway
  node and get its token once (`/api/v1/events/{slug}/kiosks` in the organizer app, with revoke). A kiosk visit
  is anonymous, has no memory, ends after 60 seconds idle, and counts every walking answer from the kiosk.
  With a phone's link code it reads that plan and refuses to change it.
- A plain kiosk test page at `/kiosk/{slug}` (large targets, Arabic and English, link code, «انتهيت»).
- `npm run test:agent-contract`: one scripted conversation through the phone, a live call and a kiosk at the same
  node returns the same facts; plus the kiosk's origin, no memory, read-only link and revoke. Unit tests in
  `app/lib/kiosk-test.mjs` and a browser test in `tests/ui/kiosk.spec.mjs`.

### Engineering audit — phase 4 (remember me, without a name)

- «تذكّرني للزيارة الجاية (بدون اسم أو جوال)» in «أنا», unticked by default, and asked once in the chat after
  the first plan (`PATCH /session { rememberMe }`). Unticking it deletes the anonymous profile and its cookie.
- A returning guest sees «هلا فيك من جديد! نفس جوّ المرة الماضية؟» and starts the same mood in one tap. The visit is
  counted (`GuestProfile.visitCount`, `lastVisitAt`), the new plan skips earlier visits' activities
  (`VisitorSession.previouslyVisited`) and the agent brief says «زائر عائد». A registered visitor gets the same.
- «اعرض مسارك على شاشة»: the phone shows a 6-character code and a QR (10 minutes, one use). A screen that enters it
  reads the plan only, until a minute without use, «انتهيت», or «أوقف الربط» on the phone
  (`/api/v1/events/{slug}/link`, `/link/redeem`, `/link/{grantId}`; `VisitorLinkGrant`).
- Registering merges a remembered guest into the visitor in one transaction (history, and taste when the visitor
  had none); the guest profile and cookie go.
- Migration `20261127130000_guest_memory_link_codes` (additive, with CHECK constraints and a rollback note).
- Tests: returning guest and link codes in `test:http` (single use, read-only scope, revoke, «انتهيت», another
  event), the merge in `test:visitors`, `app/lib/visitor-link-test.mjs`, and «تذكّرني» end to end in
  `tests/ui/app-shell.spec.mjs`.

### Engineering audit — phases 2 and 3 (an app, and where the visitor is)

- Real screens with their own URLs: `/e/{slug}` is «ونيس», and `/plan`, `/map`, `/nearby`, `/me` are the
  other tabs. Back moves between them instead of leaving the app; a deep link opens the right tab.
  `/events/{slug}` redirects to `/e/{slug}` with its query, `/demo` stays as the rehearsal alias, and the
  installed app starts at `/e/boulevard-world-demo`. Push nudges may reopen any `/e/…` tab.
- A bottom navigation with five tabs (ونيس، مساري، الخريطة، حولي، أنا) on phones, with `aria-current`, a badge
  on «مساري» while a proposal waits, hidden while the keyboard is up or the compass guide or a call is open.
  On a laptop it is a side rail beside the plan and the open panel. After the first message the visitor
  lands on «مساري».
- Sheets: Back closes an open sheet, the grab handle drags it down or switches it to full height, and the
  page behind does not scroll. Escape, the focus trap and focus return stay as before.
- Toasts with «تراجع», loading skeletons, a light haptic on tab change, and an install hint in «أنا»
  (Android prompt, or the two taps on iPhone).
- «حولي»: one tap to the nearest toilets, food, prayer room, first aid, information or seating, three results
  by real walking minutes, each with «دلّني» and «على الخريطة» (`GET /api/v1/events/{slug}/nearby`).
- «أنا»: what Wanees understood about this visit (all from the visitor's own words), the reply language
  (`PATCH /session`), privacy, and deleting the visit.
- Where the visitor is (`app/lib/visitor-position.ts`): the phone snaps GPS to the walkway graph and sends
  only the node id. The server accepts it when the node is on this event's open graph, GPS is under two
  minutes old and within 150 m; a spoken «انا عند …» lasts 20 minutes; a kiosk never moves. A refused
  position is reported (`positionRejected`), never used. Replies and «حولي» say where minutes are counted from.
- GPS in a crowd: fixes up to 150 m count as approximate, a jump faster than walking is ignored, and a timed-out
  fix is retried once. Staff and demo mode: `?gps=simulate&at=<nodeId>`.
- Activities can name their entrance node (`Activity.entranceNodeKey`, migration `20261127120000_activity_entrance`);
  directions end at the door. Organizers pick it per activity; the real entrances need the on-site survey.
- Step-free routing: a visitor who said wheelchair or stroller gets accessible walkways only, or a clear
  «ما لقيت طريق بدون درج» with a pointer to visitor services, never a guessed route.
- Tests: `tests/ui/app-shell.spec.mjs` (375 px nav, URLs, Back, sheets, «حولي» from a simulated position,
  language undo), `app/lib/visitor-position-test.mjs`, step-free routing in the walkway graph test, and HTTP
  checks for «حولي», GPS, foreign and stale nodes, spoken position and the reply language.

### Engineering audit — phase 1 (talk to Wanees, no surveys)

- The first screen is a conversation: «هلا والله! قل لي وش بالك الليلة», a message box with a mic
  button and example chips («معي عيالي»، «طلعة شباب»، «عندي ساعتين بس»، «أبي شي هادي») that only
  type a sentence. No quiz on the first visit. The first message starts the visit and a plan appears
  at once, with its defaults as tappable chips («3 ساعات · بدون رعب · ميزانية متوسطة»).
- Every message is understood (`app/lib/visitor-understanding.ts`): party, each child's age, likes per
  person mapped to controlled tags, unmatched interests, things to avoid, budget, time, mood,
  mobility and reply language. A deterministic Saudi-dialect parser covers it without a key; with a
  key the model may add facts only when it quotes the visitor's own words (zod-validated, 3 s).
- New facts re-plan: directly before the visit starts, as a proposal after. At most one question, only
  when it changes safety or the plan (the youngest child's age).
- Activities carry descriptions, controlled tags (طيران، حيوانات، سيارات، أنمي، كورة، رعب…) and
  highlights. Organizers edit them; suggested tags wait for approval. The catalog build fails for an
  active activity without a description or with fewer than 3 tags.
- Matching ranks by each person's likes and gives the engine's reason («لأن ولدك يحب الطيران»). Nothing
  above the youngest child's age limit is offered as a fit; horror only when asked for; with ages
  unknown, no age-limited or horror items. With no match it says so and offers the closest option.
- Categories are a hard filter: «ابي مطعم», «وين المطاعم», «انا عند جناح افريقيا، دلني على المطاعم»
  return only restaurants, nearest first by walking minutes from the place the visitor named.
- Follow-ups: «وكم سعرها؟» answers about the last suggestion, «كم الزحمة الحين؟» is a crowd question,
  and «تعبت ابي اقعد» is a new `rest` intent (nearest seating or calm spots, and an offer to shorten).
- Replies follow the visitor's language (Arabic by default; English, French and Urdu on a full
  message), facts carry `name_en`, and the grounding guard accepts either name.
- Persona v5 (`wanees-agent-v5`) with `<reply_language>`, `<visitor_position>` and `<channel>`.
- The agent eval passes 43/43 without the AI key (37 before).

### Engineering audit — phase 0 (live walking)

- One database pool per server process. The visitor app opened two pools of up to 30 connections (its own
  client and the engine's), outside a process-wide singleton in production, and warmed 24 connections at boot.
  Four servers on one database ran PostgreSQL out of connections ("too many clients already"), which reached
  visitors as «الفعالية غير متاحة» and empty 500s. Every Prisma module now reuses one client per process, sized
  by `WANEES_DB_POOL_MAX` (default 20); the boot warm-up opens at most 8.
- `generateVapidKeys` dropped a leading zero byte, so one private key in 256 came out 31 bytes and was rejected. It is now
  always 32 bytes.
- Live GPS guidance is now a venue setting with a GPS calibration (anchor, metres per unit,
  rotation), map accuracy and a staff simulation switch. Organizers edit it in «التوجيه وGPS»;
  every change is audited (`venue.navigation_change`). Boulevard World is seeded calibrated
  with live guidance on and `APPROXIMATE` accuracy.
- The phone's GPS snaps to the walkway graph with the venue's calibration (rotation included);
  fixes up to 150 m are used and approximate ones are flagged. Guides on an approximate map tell
  the visitor to follow site signs too.
- The illustrated park art, weather and presence sensing no longer assume Boulevard World; any
  calibrated venue gets a satellite map, weather and crowd sensing.
- Arabic counted nouns agree with the number everywhere (دقيقة، دقيقتين، 3 دقائق، 11 دقيقة،
  محطة، شخص), from one helper (`app/lib/ar-count.ts`).
- CI checks that `schema.prisma` matches the migrations (`npm run db:drift`).
- `GuestProfile.updatedAt` gets a default and `IdempotencyRecord` an event index.

- Closed the twelve open items of the [2026-11-26 audit](docs/AUDIT_2026-11-26.md) (section 6):
  organizer users and audit-log pages, event lifecycle (draft → published → live → completed → archived),
  analytics by zone, hour and party type with small-count suppression, a globally unique event slug,
  organization-scoped guest profiles, race-free visit history, per-person price labels, phone map zoom,
  an on-demand map and assistant bundle, an organizer section on the landing page, a catalog
  duplicate guard, and a visitor copy guide.
- Archived events are read-only for organizers (409 `EVENT_ARCHIVED`) until restored to draft.
- An invited member's one-time password no longer opens a session; the first sign-in sets a new
  password (12+ characters, not the one-time one, not containing the email).
- Analytics breakdowns hide the smallest other buckets alongside any bucket under 5 and label all
  of them «مخفي», so totals minus visible buckets can no longer reveal a small count.
- `/api/v1/guest` takes `?eventSlug=`; `POST` now requires it, and requests without it fail with
  409 `GUEST_PROFILE_AMBIGUOUS` when a browser has profiles at more than one organization.
- Landing page and metadata no longer describe WANEES as a hackathon entry; the phone mockups
  use real 2026 activities, the real first question and proposal buttons, and Western digits.
- Assistant walking directions say «من البوابة» before the visit starts instead of naming the
  entrance zone as if the visitor were standing in it.
- Seed data records the 2026-27 season catalog (`boulevard_world_2026.json`) as its source.
- Documentation index, contributing guide, this changelog, and the
  [2026-11-26 audit](docs/AUDIT_2026-11-26.md). Hackathon-era documents moved to `docs/archive/`.

## 2026-11-26

### Removed
- Third-party ticket-seller prices, their price note and the verified-price markers (PR #7).
  The published catalog now has 90 activities.

### Added
- Optional registered visitors behind `WANEES_FEATURE_VISITOR_REGISTRATION` (off by default):
  name and Saudi mobile verified by SMS (Twilio Verify), versioned consent, HttpOnly device
  cookie, «لست أنا» and «احذف بياناتي», organizer visitor list with masked phones and audited
  reveal, CSV export, retention in `db:cleanup` (PR #6).
- Per-phone SMS budget in the database, login-CSRF guard on OTP routes, test SMS provider limited
  to loopback and refused in production unless explicitly allowed.

### Changed
- Visitor app: party totals survive reloads, confirmation dialogs, service worker purges old
  caches, Arabic count grammar, operator link only on `/demo`, minimum 12px text.
- Organizer app: same-origin checks and rate limits on writes, global event slug check, help
  queue sorts lost-child reports first, session expiry redirects to login, Arabic labels.
- The public login page shows demo credentials only when `WANEES_PUBLIC_DEMO_*` is configured and
  the account is read-only (VIEWER in every organization); otherwise the panel is hidden.
- Legacy `/api/session` and `/api/admin/broadcast` are rate-limited and validated.
- Removed unused admin routes, components and about 5 MB of unreferenced media.

### Earlier
- WANEES visual identity applied across both apps; Hetzner production deployment documented;
  initial release of the visitor guide, organizer dashboard, deterministic planner and grounded
  assistant.
