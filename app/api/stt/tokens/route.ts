import { NextResponse } from "next/server";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { rateLimit, clientIp } from "../../../lib/rate-limit";
import { normalizeDashes, sanitizeMessages, sanitizeText } from "../../../lib/prompt-text";
// Shared with the browser interview so the two cannot disagree about what
// counts as chit-chat. They did: this path carried its own six-word regex.
import {
  isSmallTalk as isPleasantrySmallTalk,
  isGreetingPlusSmallTalk as isPleasantryGreetingPlusSmallTalk,
} from "../../../real-interview/_lib/promptBuilder";
import { CREDIT_ACTION_COSTS, PLAN_MONTHLY_CREDITS as PLAN_CAPS, creditsAfterMonthlyReset, nextMonthStartISO as nextResetISO } from "../../../../data/productFacts";
import { chargeCap, DAILY_TALK_WITHOUT_MAYA, hasMaya, mayaAccess, mockConversationAllowed, mockStepsFree, usedToday } from "../../../lib/paid-plan";
import { listeningPeriod } from "../../../lib/listening-period";
import { MINUTES_THROUGH_FIELD, minutesForAnswer } from "../../../../data/interviewMinutes";

export const dynamic = "force-dynamic";

/**
 * Short id shared between a server log line and the response body. It lets
 * someone match a user's report to the exact failure without the response ever
 * carrying the underlying cause.
 */
function correlationId(): string {
  return Math.random().toString(36).slice(2, 10);
}

// ============================================================================
// 1) FIREBASE ADMIN
// ============================================================================
const projectId = process.env.FIREBASE_PROJECT_ID;
const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
const privateKeyInput = process.env.FIREBASE_PRIVATE_KEY;

if (!getApps().length) {
  if (projectId && clientEmail && privateKeyInput) {
    try {
      let formattedKey = privateKeyInput;
      if (!formattedKey.startsWith("---")) {
        formattedKey = Buffer.from(formattedKey, "base64").toString("utf8");
      }
      formattedKey = formattedKey.replace(/\\n/g, "\n").replace(/^"|"$/g, "");
      initializeApp({
        credential: cert({ projectId, clientEmail, privateKey: formattedKey }),
      });
      console.log("✅ Firebase Admin Initialized Successfully");
    } catch (error) {
      console.error("Firebase Init Error:", error);
    }
  }
}

const db = getApps().length ? getFirestore() : null;

// ============================================================================
// 2) LOGGING
// ============================================================================
async function logUsageAndIncrement(email: string, service: string, details: any) {
  if (!db) return;
  try {
    // PRIVACY: usage logs store metadata only — never the transcript text.
    // Interview transcripts are personal data (the user's AND the interviewer's
    // words); billing/analytics only needs volume, not content.
    await db.collection("api_usage_logs").add({
      userEmail:       email || "Anonymous",
      service,
      transcriptChars: (details.transcript || "").length,
      durationSeconds: details.duration   || 0,
      timestamp:       FieldValue.serverTimestamp(),
      mode:            details.mode       || "chat",
    });
    if (email) {
      const userQuery = await db.collection("users").where("email", "==", email).limit(1).get();
      if (!userQuery.empty) {
        await userQuery.docs[0].ref.update({
          usageCount:           FieldValue.increment(1),
          totalDurationSeconds: FieldValue.increment(details.duration || 0),
          lastUsed:             FieldValue.serverTimestamp(),
        });
      }
    }
  } catch (err) {
    console.error("Log Error:", err);
  }
}

// ============================================================================
// 3) HELPERS
// ============================================================================
const MAX_REQUEST_BYTES = 256 * 1024;
const VALID_MODES = new Set([
  "verify_resume", "generate_script", "generate_feedback", "generate_questions", "realtime", "follow_up", "suggest_answer",
  "maya_turn", "rewrite_bullet", "generate_summary",
]);

function requestTooLarge(req: Request): boolean {
  const contentLength = Number(req.headers.get("content-length") || "0");
  return Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES;
}


function cleanJson(text: string) {
  try {
    const firstBrace = text.indexOf("{");
    if (firstBrace === -1) return "{}";
    // Walk forward to find the matching closing brace
    let depth = 0;
    for (let i = firstBrace; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) return text.substring(firstBrace, i + 1);
      }
    }
    return "{}";
  } catch { return "{}"; }
}

// ============================================================================
// 4) MODEL ROUTER
// ============================================================================
type ModelProvider = "cerebras" | "gemini";

// Groq is gone from the product. It was dropped because its capacity could not
// be bought above a hard free-tier ceiling, and the desktop backend moved to
// Cerebras and Gemini; this route kept a full Groq client and defaulted to it
// long after nothing called it.
//
// The retired ids stay as keys. A saved preference or an older client still
// sends "llama-3.3-70b", and a key that resolves is better than an error for a
// choice the product no longer offers. They now point at Gemini, which is what
// the Java backend does with the same strings.
// gpt-oss-120b on Cerebras is what the desktop app uses, and it is the fastest
// thing available: measured from the server at 129ms to the first visible word
// against 458-523ms for Gemini on the same prompt. The website offered the same
// model name while calling somebody else, so the picker said Cerebras and the
// request went to Google. Same model, same provider, both places now.
//
// reasoning_effort matters as much as the model here. gpt-oss streams hidden
// reasoning before any answer text; without "low" the measurement never reached
// a visible word at all. See callOpenAICompatible below.
const CEREBRAS_MODEL = "gpt-oss-120b";
const FAST_MODEL = "gemini-3.5-flash-lite";

const MODEL_MAP: Record<string, { provider: ModelProvider; apiModel: string }> = {
  // Retired Groq ids. A saved preference still resolves rather than erroring,
  // and it lands on the model that replaced them.
  "llama-3.1-8b":         { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "llama-3.3-70b":        { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "mixtral-8x7b":         { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "llama-3.1-8b-instant": { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "gpt-oss-20b":          { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "gpt-oss-120b":         { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  // OpenAI is gone as well; its account has no billing. These ids stay as
  // aliases so a saved preference resolves instead of failing.
  "gpt-4o":               { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  "gpt-4o-mini":          { provider: "cerebras", apiModel: CEREBRAS_MODEL           },
  // Google retired every 1.5 model: both answered 404 "not found for API
  // version v1beta" on 2026-09-14. Kept as aliases onto the current model so a
  // saved preference works instead of failing.
  "gemini-1.5-pro":       { provider: "gemini", apiModel: FAST_MODEL                 },
  "gemini-1.5-flash":     { provider: "gemini", apiModel: FAST_MODEL                 },
};

function resolveModel(modelId: string): { provider: ModelProvider; apiModel: string } {
  if (!modelId) return { provider: "cerebras", apiModel: CEREBRAS_MODEL };
  if (MODEL_MAP[modelId]) return MODEL_MAP[modelId];
  const lower = modelId.toLowerCase();
  if (MODEL_MAP[lower]) return MODEL_MAP[lower];
  for (const key of Object.keys(MODEL_MAP)) {
    if (lower.includes(key) || key.includes(lower)) return MODEL_MAP[key];
  }
  console.warn(`Unknown model "${modelId}", defaulting to Cerebras`);
  return { provider: "cerebras", apiModel: CEREBRAS_MODEL };
}

// ── OpenAI-compatible caller, the request shape Cerebras speaks ──
async function callOpenAICompatible(
  baseUrl:  string,
  apiKey:   string,
  apiModel: string,
  messages: any[],
  opts: { temperature?: number; max_tokens?: number; json?: boolean } = {}
): Promise<string> {
  const body: any = {
    model:       apiModel,
    messages,
    temperature: opts.temperature ?? 0.3,
    max_tokens:  opts.max_tokens  ?? 1000,
  };
  // Without this, gpt-oss spends the whole token budget on hidden reasoning and
  // returns little or no answer. The Java backend sends the same thing for the
  // same reason; "none" is rejected outright with a 400, "low" is as far down as
  // it goes.
  if (apiModel.includes("gpt-oss")) body.reasoning_effort = "low";
  if (opts.json) body.response_format = { type: "json_object" };

  const res  = await fetch(`${baseUrl}/chat/completions`, {
    method:  "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body:    JSON.stringify(body),
  });
  const data = await res.json();
  console.log(`📡 ${baseUrl} status: ${res.status}`);
  if (!res.ok || data.error) {
    // Type and status only. The provider echoes the prompt on some errors, and
    // the prompt holds the resume and transcript.
    console.error(`[stt] model API error status=${res.status} type=${data?.error?.type ?? "unknown"}`);
    throw new Error(`API error: ${JSON.stringify(data.error?.message || data)}`);
  }
  return data.choices?.[0]?.message?.content || "";
}

// ── Gemini caller ──
async function callGemini(
  apiKey:       string,
  apiModel:     string,
  systemPrompt: string,
  userPrompt:   string,
  opts: { temperature?: number; max_tokens?: number } = {}
): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${apiModel}:generateContent?key=${apiKey}`,
    {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature:      opts.temperature ?? 0.3,
          maxOutputTokens:  opts.max_tokens  ?? 1000,
          responseMimeType: "application/json",
        },
      }),
    }
  );
  const data = await res.json();
  if (data.error) throw new Error(`Gemini error: ${JSON.stringify(data.error)}`);
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

// ── Main unified LLM caller ──
async function callLLM(
  modelId:      string,
  systemPrompt: string,
  userPrompt:   string,
  opts: { temperature?: number; max_tokens?: number; json?: boolean } = {}
): Promise<string> {
  const { provider, apiModel } = resolveModel(modelId);
  console.log(`🤖 Calling ${provider} → ${apiModel}`);

  try {
    if (provider === "gemini") {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) throw new Error("GEMINI_API_KEY missing");
      return await callGemini(apiKey, apiModel, systemPrompt, userPrompt, opts);
    }
    // Everything that is not Gemini is Cerebras. OpenAI used to be the
    // fallthrough here, on an account with no billing, so the mock interview,
    // whose default model was gpt-4o, failed with a 429 on its first request.
    const apiKey = process.env.CEREBRAS_API_KEY;
    if (!apiKey) throw new Error("CEREBRAS_API_KEY missing");
    return await callOpenAICompatible("https://api.cerebras.ai/v1", apiKey, apiModel, [
      { role: "system", content: systemPrompt },
      { role: "user",   content: userPrompt   },
    ], opts);
  } catch (err: any) {
    // Tag which model failed, but do not carry the upstream text: it can echo
    // the prompt, and the prompt contains the resume and transcript.
    throw Object.assign(new Error(`llm_call_failed:${provider}/${apiModel}`), {
      cause: err?.name ?? "Error",
    });
  }
}

// ── NEW: caller that accepts pre-built messages array ──
// Used by promptBuilder.ts which sends full conversation history
async function callLLMWithMessages(
  modelId:  string,
  messages: any[],
  opts: { temperature?: number; max_tokens?: number } = {}
): Promise<string> {
  const { provider, apiModel } = resolveModel(modelId);
  console.log(`🤖 callLLMWithMessages → ${provider} ${apiModel} | ${messages.length} messages`);

  if (provider === "gemini") {
    // Gemini needs system + user separated
    const systemMsg = messages.find(m => m.role === "system")?.content || "";
    const userMsg   = messages.filter(m => m.role !== "system")
      .map(m => `${m.role === "user" ? "Interviewer" : "You"}: ${m.content}`)
      .join("\n\n");
    const apiKey    = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY missing");
    return callGemini(apiKey, apiModel, systemMsg, userMsg, opts);
  }

  // Everything that is not Gemini is Cerebras; see callLLM above.
  const apiKey = process.env.CEREBRAS_API_KEY;
  if (!apiKey) throw new Error("CEREBRAS_API_KEY missing");
  return callOpenAICompatible(
    "https://api.cerebras.ai/v1", apiKey, apiModel, messages, opts
  );
}

// ============================================================================
// 5) CREDIT CHECK
// ============================================================================
const CREDIT_COSTS: Record<string, number> = {
  verify_resume:      0,
  generate_script:    CREDIT_ACTION_COSTS.mock_script,
  generate_feedback:  CREDIT_ACTION_COSTS.mock_feedback,
  generate_questions: CREDIT_ACTION_COSTS.question_generation,
  follow_up:          0,   // the interviewer's short follow-up in a mock interview: part of the conversation, not charged
  suggest_answer:     0,   // the suggested answer a candidate can reveal with the eye button in a mock interview
  maya_turn:          0,   // what Maya says back after each answer: the conversation itself, not charged
  rewrite_bullet:     CREDIT_ACTION_COSTS.mock_script,   // resume builder: one bullet rewritten
  generate_summary:   CREDIT_ACTION_COSTS.mock_script,   // resume builder: the summary written
  realtime:           CREDIT_ACTION_COSTS.realtime_per_minute,
  stt_token:          CREDIT_ACTION_COSTS.live_transcription_start,
};
const PLAN_MONTHLY_CREDITS: Record<string, number> = PLAN_CAPS;
// The one mode bought interview minutes pay for: an answer during a live interview (owner, 2026-10-18).
const LIVE_MODE = "realtime";

// Listening time, the cost credits never saw.
//
// Credits meter questions. Speechmatics bills by the hour of audio, so a
// microphone left open costs money whether or not anything is asked. These
// must match PLAN_MONTHLY_AUDIO_MINUTES in the Java backend's
// FirestoreCreditsService: both write the same `audioMinutesUsed` field on
// the same user document, and a user moving between the website and the
// desktop apps has one allowance, not two.
const PLAN_MONTHLY_AUDIO_MINUTES: Record<string, number> = {
  free:       10,   //  10 minutes
  pro:       900,   // 15 hours
  max:      1800,   // 30 hours
  lifetime: 1800,
  teams:    6000,   // 100 hours, shared
};

/**
 * The allowance for one user, which is not always their plan's.
 *
 * A rupee subscription carries a smaller number of hours for a much smaller
 * price, written onto the user when the subscription was created. Anything
 * absent or nonsensical falls back to the plan default, so a document written
 * before this existed behaves exactly as it did.
 */
function audioAllowance(plan: string, data: Record<string, unknown> = {}): number {
  const own = Number(data.audioMinutesAllowance);
  if (Number.isFinite(own) && own > 0 && own <= 100_000) return own;
  return PLAN_MONTHLY_AUDIO_MINUTES[plan] ?? PLAN_MONTHLY_AUDIO_MINUTES.free;
}

/**
 * True when this user still has listening time left this month.
 *
 * Read-only: the minutes themselves are added by the client reporting as it
 * listens. This is only the door check, and it is here because no token means
 * no audio, which means no bill.
 */
async function hasAudioTimeLeft(uid: string, email: string): Promise<boolean> {
  if (!db || !uid) return true;                       // never block on a store fault
  if (UNLIMITED_EMAILS.has(email.toLowerCase())) return true;

  try {
    const snap = await db.collection("users").doc(uid).get();
    if (!snap.exists) return true;
    const data = snap.data() ?? {};
    const plan = typeof data.plan === "string" ? data.plan : "free";

    // Shares the credits reset date, so one month means one month everywhere.
    // A passed reset date zeroes the counter once (listeningPeriod, the same rule the reports and the backend use); after
    // that the month's minutes count again, so only listening keeps no one past the allowance.
    const resetAt = data.creditsResetDate ? Date.parse(data.creditsResetDate) : 0;
    const zeroNow = listeningPeriod(resetAt, data.audioMinutesPeriodMs, Date.now()) !== null;

    if (Number(data.minutesBalance ?? 0) > 0) return true;   // bought interview minutes left
    const used = zeroNow ? 0 : Math.max(0, Number(data.audioMinutesUsed ?? 0));
    return used < audioAllowance(plan, data);
  } catch (err) {
    console.error("Audio allowance check error:", err);
    return true;   // a Firestore hiccup must not end someone's interview
  }
}

// Owner/internal accounts are never charged (so testing isn't capped).
const UNLIMITED_EMAILS = new Set(
  (process.env.UNLIMITED_EMAILS || process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);

/**
 * The door check for listening: is there enough left for at least one answer?
 *
 * It used to spend a credit each time a session started or reconnected, which meant a free
 * account's 25 credits were not five answers on the website. Starting is free now, but
 * nobody with less than an answer's worth gets a speech token, because they could listen
 * and never be able to ask (listening is what costs us money).
 */
async function hasCreditsToListen(
  uid: string,
  email: string,
): Promise<{ allowed: boolean; unavailable?: boolean }> {
  if (UNLIMITED_EMAILS.has(email.toLowerCase())) return { allowed: true };
  if (!db)  return { allowed: false, unavailable: true };   // fail closed, as everywhere here
  if (!uid) return { allowed: false };
  try {
    const snap = await db.collection("users").doc(uid).get();
    if (!snap.exists) return { allowed: false };
    const data = snap.data() ?? {};
    if (Number(data.minutesBalance ?? 0) > 0) return { allowed: true };   // bought interview minutes left
    const plan = typeof data.plan === "string" ? data.plan : "free";
    let credits = typeof data.credits === "number" ? data.credits : (PLAN_MONTHLY_CREDITS[plan] ?? PLAN_MONTHLY_CREDITS.free);
    const resetAt = data.creditsResetDate ? Date.parse(data.creditsResetDate) : 0;
    // Not written here: the next charge performs the reset. This only asks what it would be.
    if (resetAt && Date.now() >= resetAt) {
      credits = creditsAfterMonthlyReset(plan, credits, Math.max(0, Number(data.purchasedCredits ?? 0)));
    }
    return { allowed: credits >= CREDIT_ACTION_COSTS.realtime_per_minute };
  } catch (err) {
    console.error("Listening credit check error:", err);
    return { allowed: false, unavailable: true };
  }
}

// The admin reads usage_events. This page charged credits without writing one, so a person who asked four questions
// in the browser showed "nothing recorded" (2026-10-21). Same row shape as the Java backend's UsageEventService.
const USAGE_ACTION: Record<string, string> = {
  realtime: "answer", generate_script: "mock_script", generate_feedback: "mock_feedback",
  rewrite_bullet: "resume_bullet", generate_summary: "resume_summary",
  generate_questions: "question_generation", stt_token: "live_listen",
};
async function recordUsage(uid: string, email: string, mode: string, credits: number) {
  if (!db || !uid || !credits) return;
  try {
    await db.collection("usage_events").add({
      identityId: uid, email: email ? email.toLowerCase() : null, guest: false,
      action: USAGE_ACTION[mode] ?? mode, provider: null, model: null,
      credits, refund: credits < 0, platform: "web", day: new Date().toISOString().slice(0, 10),
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error("[usage] record failed:", (err as Error)?.name ?? "Error");
  }
}

async function checkAndDeductCredits(
  uid: string,
  email: string,
  mode:  string
): Promise<{ allowed: boolean; remaining: number; unavailable?: boolean; waived?: boolean }> {
  // The interview's conversation costs no answers, but it does cost us a model call, so it needs a mock interview to be
  // part of: a free interview or Maya on the plan, or answers left. Nothing here may stop an interview on a store fault.
  // With Maya on the plan a yes holds for a minute, so each of her turns does not wait on a store read (same rule as the
  // voice route). Without Maya it is counted each time against a day's ceiling (round 59: an account with 5 answers left
  // could otherwise ask for suggested answers for ever, uncharged).
  if (MOCK_CONVERSATION.has(mode) && db && uid && !UNLIMITED_EMAILS.has(email.toLowerCase())
      && (conversationAllowedUntil.get(uid) ?? 0) <= Date.now()) {
    const ref = db.collection("users").doc(uid);
    const snap = await ref.get().catch(() => null);   // null: a store fault, which must not stop an interview
    const data = snap?.data();
    if (snap && !snap.exists) return { allowed: false, remaining: 0 };
    if (data && hasMaya(data)) {
      if (conversationAllowedUntil.size > 5000) conversationAllowedUntil.clear();
      conversationAllowedUntil.set(uid, Date.now() + 60_000);
    } else if (data) {
      if (!mockConversationAllowed(data)) return { allowed: false, remaining: 0 };
      const today = new Date().toISOString().slice(0, 10);
      const used = usedToday(data.mayaTalkDay, data.mayaTalkCount, today);
      if (used >= DAILY_TALK_WITHOUT_MAYA) return { allowed: false, remaining: 0 };
      await ref.set(data.mayaTalkDay === today ? { mayaTalkCount: FieldValue.increment(1) } : { mayaTalkDay: today, mayaTalkCount: 1 },
                    { merge: true }).catch(() => {});
    }
  }
  // The mock interview uses no answers with the Practice plan or the Maya add-on, and its one free interview is free
  // (owner, 2026-10-26): its own steps use no answers then. A step the free interview pays for is counted, so the free
  // interview has a size (round 59, TASTE_STEPS_MAX, the same count the backend keeps).
  if (MOCK_MODES.has(mode) && db && uid) {
    const ref = db.collection("users").doc(uid);
    const data = await ref.get().then((d) => d.data()).catch(() => undefined);
    if (data && mockStepsFree(data)) {
      if (mayaAccess(data).state !== "ok") await ref.set({ mayaTasteSteps: FieldValue.increment(1) }, { merge: true }).catch(() => {});
      return { allowed: true, remaining: -1, waived: true };
    }
  }
  const result = await checkAndDeductCreditsCore(uid, email, mode);
  if (result.allowed) await recordUsage(uid, email, mode, CREDIT_COSTS[mode] ?? 0);
  return result;
}

const MOCK_CONVERSATION = new Set(["maya_turn", "follow_up", "suggest_answer"]);
const conversationAllowedUntil = new Map<string, number>();

/** The mock interview's own steps (shared with nothing else that costs money). */
const MOCK_MODES = new Set(["generate_questions", "generate_feedback", "generate_script"]);

async function checkAndDeductCreditsCore(
  uid: string,
  email: string,
  mode:  string
): Promise<{ allowed: boolean; remaining: number; unavailable?: boolean }> {
  // An unknown mode used to fall back to charging 2 credits, which quietly
  // invented a price for something with no price. Modes are validated against an
  // allow-list before reaching here, so this can only fire if that list and this
  // table drift apart; refusing makes that visible instead of silently billing.
  const cost = CREDIT_COSTS[mode];
  if (typeof cost !== "number") {
    console.error(`[credits] no price defined for mode "${mode}" — refusing to charge`);
    return { allowed: false, remaining: 0, unavailable: true };
  }
  if (cost === 0) return { allowed: true, remaining: -1 };

  // FAIL CLOSED: if the credit store is unreachable, paid features pause rather
  // than silently becoming free for everyone. `unavailable` lets the caller
  // return 503 (temporary outage) instead of 402 (out of credits).
  if (!db)    return { allowed: false, remaining: 0, unavailable: true };
  if (!uid) return { allowed: false, remaining: 0 };

  // Owner/internal accounts: unlimited, just track usage.
  if (UNLIMITED_EMAILS.has(email.toLowerCase())) {
    try {
      await db.collection("users").doc(uid).update({ creditsUsed: FieldValue.increment(cost) });
    } catch {}
    return { allowed: true, remaining: -1 };
  }

  try {
    // The token's immutable uid is the billing identity. Email lookups can be
    // ambiguous after an address change and must never decide who is charged.
    const userRef = db.collection("users").doc(uid);

    // Read + reset + charge inside ONE transaction so parallel requests can
    // never both pass the balance check and double-spend the same credits.
    return await db.runTransaction(async (tx) => {
      const snap     = await tx.get(userRef);
      if (!snap.exists) return { allowed: false, remaining: 0 };
      const userData = snap.data() ?? {};
      // Bought interview minutes (India) pay for live interview answers only; mock interview modes are charged. The
      // minutes since the last charge come off the balance here, whatever the app reports.
      const minutesBalance = Number(userData.minutesBalance ?? 0);
      if (mode === LIVE_MODE && minutesBalance > 0) {
        const [due, through] = minutesForAnswer(Number(userData[MINUTES_THROUGH_FIELD] ?? 0), Date.now());
        if (due > 0) tx.update(userRef, {
          minutesBalance: Math.max(0, minutesBalance - due),
          [MINUTES_THROUGH_FIELD]: through,
          lastListeningAt: FieldValue.serverTimestamp(),
        });
        return { allowed: true, remaining: -1 };
      }
      const plan     = userData.plan || "free";
      const cap      = PLAN_MONTHLY_CREDITS[plan] ?? PLAN_MONTHLY_CREDITS.free;
      let   credits  = typeof userData.credits === "number" ? userData.credits : cap;
      let   used     = typeof userData.creditsUsed === "number" ? userData.creditsUsed : 0;
      let   purchasedCredits = Math.max(0, Number(userData.purchasedCredits ?? 0));

      const updates: Record<string, unknown> = {};

      // ── Lazy monthly reset ──────────────────────────────────────
      // If the reset date has passed, refill to this plan's cap before
      // charging. This is what makes capped plans sustainable — without
      // it a user who hit 0 would be stuck forever.
      const resetAt = userData.creditsResetDate ? Date.parse(userData.creditsResetDate) : 0;
      if (resetAt && Date.now() >= resetAt) {
        // Free is a one-time trial and is not refilled; a paid plan is topped up.
        credits = creditsAfterMonthlyReset(plan, credits, purchasedCredits);
        used    = 0;
        updates.creditsUsed      = 0;
        updates.audioMinutesUsed = 0;   // the listening month ends with the credits month
        updates.creditsResetDate = nextResetISO();
      } else if (!userData.creditsResetDate) {
        // Backfill a reset date for older docs that never had one.
        updates.creditsResetDate = nextResetISO();
      }

      if (credits < cost) {
        if (Object.keys(updates).length) tx.update(userRef, updates);
        return { allowed: false, remaining: credits };
      }

      updates.credits     = credits - cost;
      updates.creditsUsed = used + cost;
      const purchasedSpend = Math.min(cost, Math.max(0, used + cost - chargeCap(userData)));
      updates.purchasedCredits = Math.max(0, purchasedCredits - purchasedSpend);
      tx.update(userRef, updates);
      return { allowed: true, remaining: credits - cost };
    });
  } catch (err) {
    console.error("Credit check error:", err);
    // FAIL CLOSED on store errors too — same rationale as the !db case.
    return { allowed: false, remaining: 0, unavailable: true };
  }
}

async function refundCredits(uid: string, email: string, mode: string): Promise<void> {
  const cost = CREDIT_COSTS[mode] ?? 2;
  if (!db || !uid || cost === 0) return;
  await recordUsage(uid, email, mode, -cost);
  if (UNLIMITED_EMAILS.has(email.toLowerCase())) return;

  try {
    const userRef = db.collection("users").doc(uid);
    await db.runTransaction(async (tx) => {
      const snapshot = await tx.get(userRef);
      if (!snapshot.exists) return;
      const data = snapshot.data() ?? {};
      if (mode === LIVE_MODE && Number(data.minutesBalance ?? 0) > 0) return;   // nothing was charged inside bought minutes
      // The same cap the charge used: with the free plan's 25, a refund cut a Practice month down to 25 credits.
      const cap = chargeCap(data);
      const credits = typeof data.credits === "number" ? data.credits : cap;
      const used = typeof data.creditsUsed === "number" ? data.creditsUsed : 0;
      const purchasedCredits = Math.max(0, Number(data.purchasedCredits ?? 0));
      const purchasedRefund = Math.min(cost, Math.max(0, used - cap));
      tx.update(userRef, {
        credits: Math.min(cap + purchasedCredits + purchasedRefund, Math.max(0, credits) + cost),
        creditsUsed: Math.max(0, used - cost),
        purchasedCredits: purchasedCredits + purchasedRefund,
      });
    });
  } catch (error) {
    console.error("Credit refund error:", error);
  }
}

// ── Question sets are written by the Replysis backend ──
// The backend holds the model keys and owns the credit balance the Windows app shares, so this site, local or
// deployed, needs no provider key of its own for the mock interview and cannot charge twice. It charges once,
// and gives the charge back itself when it cannot deliver. Nothing here ever sees or forwards a provider key.
const QUESTION_BACKEND_BASE = (
  process.env.BACKEND_INTERNAL_URL || process.env.NEXT_PUBLIC_BACKEND_URL || "https://replysis.com"
).replace(/\/$/, "");

type BackendQuestionResult =
  | { kind: "ok"; data: Record<string, any> }
  // The backend answered and said no. It has already refunded when it charged.
  | { kind: "refused"; status: number; error: string; message: string; creditsRefunded: boolean }
  // Not deployed there yet, not configured, or not reachable. Nothing was charged.
  | { kind: "unavailable" }
  // We stopped waiting. The backend settles inside this wait, so this is rare; no promise is made about the charge.
  | { kind: "timeout" };

// `action` is the endpoint under /api/v1/questions: generate, feedback or script. Each is charged and refunded by the backend.
async function callQuestionBackend(
  action: "generate" | "feedback" | "script",
  idToken: string,
  payload: Record<string, unknown>,
): Promise<BackendQuestionResult> {
  let res: Response;
  try {
    res = await fetch(`${QUESTION_BACKEND_BASE}/api/v1/questions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(32_000),
    });
  } catch (err: any) {
    console.error(`[questions] backend not reachable type=${err?.name ?? "Error"}`);
    return err?.name === "TimeoutError" || err?.name === "AbortError" ? { kind: "timeout" } : { kind: "unavailable" };
  }

  let data: any = null;
  try { data = await res.json(); } catch { data = null; }

  if (res.ok) {
    return data && typeof data === "object" && !Array.isArray(data)
      ? { kind: "ok", data }
      : { kind: "refused", status: 502, error: "bad_output", creditsRefunded: false,
          message: "The service returned an empty result. Please try again." };
  }

  // Only the endpoint's own answers carry this shape. Anything else (a proxy page, a 404 from an older backend,
  // a 502 while it restarts) never reached the charging code, so the person has not been charged.
  const ours = data && typeof data.error === "string" && Array.isArray(data.questions);
  if (!ours || data.error === "question_service_not_configured") return { kind: "unavailable" };

  return {
    kind: "refused",
    status: res.status,
    error: data.error,
    message: typeof data.message === "string" && data.message ? data.message : "Could not prepare your questions. Please try again.",
    creditsRefunded: data.creditsRefunded === true,
  };
}

function siteHasOwnQuestionModel(modelId: string): boolean {
  const { provider } = resolveModel(modelId);
  return provider === "gemini" ? Boolean(process.env.GEMINI_API_KEY) : Boolean(process.env.CEREBRAS_API_KEY);
}

// ============================================================================
// 6) DETERMINISTIC RESUME PARSER  (works with any common resume format)
// ============================================================================
const NOW_YEAR      = new Date().getFullYear();
const NOW_MONTH     = new Date().getMonth() + 1;
const MERGE_ADJACENT = false;

const monthMap: Record<string, number> = {
  jan:1, january:1, feb:2, february:2, mar:3, march:3, apr:4, april:4, may:5,
  jun:6, june:6, jul:7, july:7, aug:8, august:8, sep:9, sept:9, september:9,
  oct:10, october:10, nov:11, november:11, dec:12, december:12,
};

function toMonthNum(s: string)            { return monthMap[s.trim().toLowerCase()] ?? null; }
function monthIndex(y: number, m: number) { return y * 12 + (m - 1); }
function monthsInclusive(s: number, e: number) {
  if (e < s) return 0;
  return e - s + 1;
}
function formatYearsMonths(t: number) { return `${Math.floor(t / 12)} yrs ${t % 12} mos`; }

// ── Slice the experience section (any common header name) ──
function sliceExperienceSection(resume: string): string {
  const lower = resume.toLowerCase();
  const EXP_HEADERS = [
    "professional experience", "work experience", "employment history",
    "career history", "work history", "relevant experience", "experience",
  ];
  const END_HEADERS = [
    "\neducation", "\nskills", "\ncertification", "\nprojects",
    "\ntraining", "\naccomplishment", "\nachievement", "\nreferences",
    "\nadditional", "\nlanguage", "\npublication", "\nvolunteer",
    "\naward", "\nhonor",
  ];
  let start = -1;
  for (const h of EXP_HEADERS) {
    const idx = lower.indexOf(h);
    if (idx !== -1) { start = idx; break; }
  }
  if (start === -1) return resume; // no experience section  -  scan everything
  let end = -1;
  for (const e of END_HEADERS) {
    const idx = lower.indexOf(e, start + 20);
    if (idx !== -1 && (end === -1 || idx < end)) end = idx;
  }
  return end !== -1 ? resume.slice(start, end) : resume.slice(start);
}

// ── Parse a single date range string into {sm,sy,em,ey} ──
// Handles: "Jan 2020 - Mar 2022",  "2020 - 2023",  "01/2020 - 03/2022",
//          "Jan 2020 to Present",  "2020 - current", "May 2021 - Till Date"
function parseDateRange(text: string): {
  sm: number; sy: number; em: number; ey: number; durationText: string;
} | null {
  const s = normalizeDashes(text);
  const isPresent = (t: string) =>
    /^(present|current|now|till\s*date|ongoing|date)$/i.test(t.trim().replace(/\s+/g, " "));

  // ─ Pattern 1: "MonthName YYYY - MonthName YYYY" or "MonthName YYYY - Present"
  const re1 = /([A-Za-z]{3,9})\s+(\d{4})\s*(?:-|to)\s*([A-Za-z][A-Za-z\s]*?)(\d{4})?(?=\s|$|[,;|])/i;
  const m1  = s.match(re1);
  if (m1) {
    const sm = toMonthNum(m1[1]), sy = parseInt(m1[2]);
    if (sm && sy && sy >= 1990 && sy <= NOW_YEAR + 1) {
      const endStr = (m1[3] || "").trim();
      let em: number | null = null, ey: number | null = null;
      if (isPresent(endStr)) {
        em = NOW_MONTH; ey = NOW_YEAR;
      } else {
        const endM = toMonthNum(endStr);
        const endY = m1[4] ? parseInt(m1[4]) : NaN;
        if (endM && endY && endY >= 1990) { em = endM; ey = endY; }
      }
      if (em !== null && ey !== null) {
        return { sm, sy, em, ey, durationText: m1[0].trim() };
      }
    }
  }

  // ─ Pattern 2: "YYYY - YYYY" or "YYYY - Present"
  const re2 = /\b((?:19|20)\d{2})\s*[--]\s*(present|current|now|till\s*date|ongoing|(?:19|20)\d{2})\b/i;
  const m2  = s.match(re2);
  if (m2) {
    const sy = parseInt(m2[1]);
    let em: number, ey: number;
    if (isPresent(m2[2])) { em = NOW_MONTH; ey = NOW_YEAR; }
    else {
      ey = parseInt(m2[2]);
      if (ey < 1990 || ey > NOW_YEAR + 1) return null;
      em = 12;
    }
    return { sm: 1, sy, em, ey, durationText: m2[0].trim() };
  }

  // ─ Pattern 3: "MM/YYYY - MM/YYYY" or "MM/YYYY - Present"
  const re3 = /(\d{1,2})\/(\d{4})\s*[--]\s*(present|current|now|\d{1,2}\/\d{4})/i;
  const m3  = s.match(re3);
  if (m3) {
    const sm = parseInt(m3[1]), sy = parseInt(m3[2]);
    if (sm < 1 || sm > 12 || sy < 1990) return null;
    let em: number, ey: number;
    if (isPresent(m3[3])) { em = NOW_MONTH; ey = NOW_YEAR; }
    else {
      const ep = m3[3].split("/");
      em = parseInt(ep[0]); ey = parseInt(ep[1]);
      if (em < 1 || em > 12 || ey < 1990) return null;
    }
    return { sm, sy, em, ey, durationText: m3[0].trim() };
  }

  return null;
}

// ── Extract jobs from any resume text ──
function extractJobs(text: string) {
  const lines  = text.split("\n").map(l => l.trim()).filter(Boolean);
  const jobs: any[] = [];
  const usedLines = new Set<number>();

  // ── Pass 1: legacy "Client:/Company:/Duration:" format ──
  let lastHeader = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(client:|company:)/i.test(line)) {
      lastHeader = line;
      const p = parseDateRange(line);
      if (p) {
        const sIdx = monthIndex(p.sy, p.sm), eIdx = monthIndex(p.ey, p.em);
        jobs.push({
          label: normalizeDashes(lastHeader).replace(p.durationText, "").replace(/[|:]+/g, " ").replace(/\s+/g, " ").trim() || lastHeader,
          durationText: p.durationText, startIdx: sIdx, endIdx: eIdx,
          months: monthsInclusive(sIdx, eIdx),
        });
        usedLines.add(i); continue;
      }
      const p2 = parseDateRange(lines[i + 1] || "");
      if (p2) {
        const sIdx = monthIndex(p2.sy, p2.sm), eIdx = monthIndex(p2.ey, p2.em);
        jobs.push({
          label: lastHeader.replace(/\s+/g, " ").trim(),
          durationText: p2.durationText, startIdx: sIdx, endIdx: eIdx,
          months: monthsInclusive(sIdx, eIdx),
        });
        usedLines.add(i); usedLines.add(i + 1); continue;
      }
      continue;
    }
    if (/^duration\s*:/i.test(line) && lastHeader) {
      const p = parseDateRange(line);
      if (!p) continue;
      const sIdx = monthIndex(p.sy, p.sm), eIdx = monthIndex(p.ey, p.em);
      jobs.push({
        label: lastHeader.replace(/\s+/g, " ").trim(),
        durationText: p.durationText, startIdx: sIdx, endIdx: eIdx,
        months: monthsInclusive(sIdx, eIdx),
      });
      usedLines.add(i); continue;
    }
  }

  // ── Pass 2: broad scan  -  any line (or adjacent line) with a date range ──
  // Only runs if pass 1 found nothing
  if (jobs.length === 0) {
    for (let i = 0; i < lines.length; i++) {
      if (usedLines.has(i)) continue;
      const line = lines[i];

      // Date range IS in this line
      const p = parseDateRange(line);
      if (p) {
        // Label: everything in this line minus the date part, or fall back to prev line
        const stripped = line.replace(p.durationText, "").replace(/[|·•\--]+/g, " ").replace(/\s+/g, " ").trim();
        const label    = stripped.length >= 3 ? stripped : (i > 0 ? lines[i - 1].slice(0, 80) : "Position");
        const sIdx = monthIndex(p.sy, p.sm), eIdx = monthIndex(p.ey, p.em);
        jobs.push({ label, durationText: p.durationText, startIdx: sIdx, endIdx: eIdx, months: monthsInclusive(sIdx, eIdx) });
        usedLines.add(i); continue;
      }

      // Date range is on the NEXT line (standard resume: title line, then date line)
      if (i + 1 < lines.length && !usedLines.has(i + 1)) {
        const p2 = parseDateRange(lines[i + 1]);
        if (p2) {
          const sIdx = monthIndex(p2.sy, p2.sm), eIdx = monthIndex(p2.ey, p2.em);
          jobs.push({ label: line.slice(0, 80), durationText: p2.durationText, startIdx: sIdx, endIdx: eIdx, months: monthsInclusive(sIdx, eIdx) });
          usedLines.add(i); usedLines.add(i + 1); i++; continue;
        }
      }
    }
  }

  // Deduplicate by startIdx (keep first occurrence)
  const seen = new Set<number>();
  return jobs.filter(j => {
    if (seen.has(j.startIdx)) return false;
    seen.add(j.startIdx); return true;
  });
}

function mergeIntervals(intervals: any[]) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a.startIdx - b.startIdx);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = merged[merged.length - 1], next = sorted[i];
    if (MERGE_ADJACENT ? next.startIdx <= cur.endIdx + 1 : next.startIdx <= cur.endIdx)
      cur.endIdx = Math.max(cur.endIdx, next.endIdx);
    else merged.push({ ...next });
  }
  return merged;
}

function verifyResumeDeterministic(resumeRaw: string): {
  totalExperience: string; summary: string; hasJobs: boolean;
} {
  const resume = sanitizeText(resumeRaw ?? "");
  if (!resume || resume.length < 50)
    return { totalExperience: "0 years 0 months", summary: "Resume text missing or too short.", hasJobs: false };
  const jobs = extractJobs(sliceExperienceSection(resume));
  if (!jobs.length) return {
    totalExperience: "0 years 0 months",
    summary: "Could not parse date ranges automatically.",
    hasJobs: false,
  };
  const grossMonths = jobs.reduce((s, j) => s + j.months, 0);
  const merged      = mergeIntervals(jobs.map(j => ({ startIdx: j.startIdx, endIdx: j.endIdx })));
  const netMonths   = merged.reduce((s, it) => s + monthsInclusive(it.startIdx, it.endIdx), 0);
  const lines       = [`Resume Verification:`];
  jobs.forEach((j, idx) => lines.push(`  ${idx + 1}. ${j.label} | ${j.durationText} = ${j.months} mos`));
  lines.push(`Gross total : ${formatYearsMonths(grossMonths)}`);
  lines.push(merged.length !== jobs.length ? `(overlapping roles merged)` : ``);
  lines.push(`Net total   : ${formatYearsMonths(netMonths)}`);
  return { totalExperience: formatYearsMonths(netMonths), summary: lines.filter(Boolean).join("\n"), hasJobs: true };
}

// ============================================================================
// 7) GET: SPEECHMATICS TOKEN
// ============================================================================
export async function GET(req: Request) {
  let tokenCreditCharged = false;
  let tokenCreditUid = "";
  let tokenCreditEmail = "";
  try {
    // FAIL CLOSED: if Firebase Admin never initialized we cannot verify anyone,
    // so no real Speechmatics tokens get minted for unverifiable callers.
    if (!getApps().length) {
      console.error("[stt GET] Firebase Admin not initialized — refusing token mint");
      return NextResponse.json({ error: "Auth service unavailable" }, { status: 503 });
    }

    // Verify Firebase ID token
    const authHeader = req.headers.get("authorization") ?? "";
    const idToken    = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    let verifiedEmail = "Unknown User";
    let verifiedUid = "";
    try {
      const decoded = await getAuth().verifyIdToken(idToken);
      verifiedUid = decoded.uid;
      verifiedEmail = decoded.email ?? "Unknown User";
    } catch {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Rate limit token minting: each call mints a real Speechmatics token,
    // so cap per-user (or per-IP) to stop token farming. 30/min is far above
    // a real interview's ~1-per-100s refresh rate.
    const rlKey = verifiedEmail !== "Unknown User" ? `sttmint:${verifiedEmail}` : `sttmint:${clientIp(req)}`;
    const rl = rateLimit(rlKey, 30, 60_000);
    if (!rl.ok) {
      return NextResponse.json(
        { error: "Too many token requests. Please wait a moment." },
        { status: 429, headers: { "Retry-After": String(rl.retryAfter) } }
      );
    }

    // Listening time is checked before credits, because it is the cost that
    // credits cannot see: a microphone held open bills by the hour whether or
    // not a question is ever asked. Checked here since no token means no audio.
    if (!(await hasAudioTimeLeft(verifiedUid, verifiedEmail))) {
      return NextResponse.json(
        { error: "You have reached this month's fair use limit for listening.", reason: "audio-limit" },
        { status: 402 },
      );
    }

    // A check, not a charge: starting a session spends nothing (see hasCreditsToListen).
    const creditResult = await hasCreditsToListen(verifiedUid, verifiedEmail);
    if (!creditResult.allowed) {
      return NextResponse.json(
        { error: creditResult.unavailable ? "Credit service unavailable" : "Insufficient credits" },
        { status: creditResult.unavailable ? 503 : 402 },
      );
    }
    // Nothing was taken, so nothing needs giving back if the token cannot be issued.
    tokenCreditCharged = false;
    tokenCreditUid = verifiedUid;
    tokenCreditEmail = verifiedEmail;

    const apiKey = process.env.SPEECHMATICS_API_KEY;
    if (!apiKey) {
      await refundCredits(tokenCreditUid, tokenCreditEmail, "stt_token");
      tokenCreditCharged = false;
      return NextResponse.json({ error: "Key missing" }, { status: 500 });
    }
    const response = await fetch("https://mp.speechmatics.com/v1/api_keys?type=rt", {
      method:  "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body:    JSON.stringify({ ttl: 120 }),   // 120s gives more headroom before expiry
    });
    if (!response.ok) {
      await refundCredits(tokenCreditUid, tokenCreditEmail, "stt_token");
      tokenCreditCharged = false;

      // Status only. The upstream body can echo the request (including the
      // Authorization header on some providers), so it is never logged.
      const ref = correlationId();
      console.error(`[stt GET] transcription token mint failed ref=${ref} status=${response.status}`);

      // A key or permission problem is ours, not the caller's, so it is reported
      // as a service outage rather than handing back the provider's diagnosis.
      const isQuota = response.status === 429;
      return NextResponse.json(
        {
          error: isQuota
            ? "Listening is busy right now. Please wait a moment and try again."
            : "Listening is temporarily unavailable. Please try again shortly.",
          ref,
        },
        { status: isQuota ? 429 : 503 },
      );
    }
    const data = await response.json();
    await logUsageAndIncrement(verifiedEmail, "Speechmatics", { action: "Token Requested" });
    return NextResponse.json({ token: data.key_value });
  } catch (error: any) {
    if (tokenCreditCharged) await refundCredits(tokenCreditUid, tokenCreditEmail, "stt_token");
    const ref = correlationId();
    console.error(`[stt GET] unexpected failure ref=${ref} type=${error?.name ?? "Error"}`);
    return NextResponse.json(
      { error: "Listening is temporarily unavailable. Please try again shortly.", ref },
      { status: 503 },
    );
  }
}

// ============================================================================
// 8) POST
// ============================================================================
export async function POST(req: Request) {
  let creditCharged = false;
  let chargedUid = "";
  let chargedEmail = "";
  let chargedMode = "";
  try {
    // ── VERIFY FIREBASE ID TOKEN ──────────────────────────────────
    // FAIL CLOSED: no verification infrastructure = no service, never
    // "skip the check and proceed".
    if (!getApps().length) {
      console.error("[stt POST] Firebase Admin not initialized — refusing request");
      return NextResponse.json({ error: "Auth service unavailable" }, { status: 503 });
    }
    const authHeader = req.headers.get("authorization") ?? "";
    const idToken    = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    let verifiedEmail: string | undefined;
    let verifiedUid = "";
    try {
      const decoded = await getAuth().verifyIdToken(idToken);
      verifiedUid = decoded.uid;
      verifiedEmail = decoded.email ?? undefined;
    } catch {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const requestLimit = rateLimit(`stt:${verifiedEmail ?? clientIp(req)}`, 30, 60_000);
    if (!requestLimit.ok) {
      return NextResponse.json(
        { error: "Too many requests. Please wait before trying again." },
        { status: 429, headers: { "Retry-After": String(requestLimit.retryAfter) } },
      );
    }

    if (requestTooLarge(req)) {
      return NextResponse.json({ error: "Request is too large." }, { status: 413 });
    }

    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    const {
      transcript, resume, jd,
      duration,
      mode, question, answer,
      model, messages, context,
    } = body;

    // Always use the server-verified email, never trust the body
    const userEmail = verifiedEmail ?? "";
    if (typeof mode !== "string" || !VALID_MODES.has(mode)) {
      return NextResponse.json({ error: "Unsupported request mode." }, { status: 400 });
    }
    const safeMessages = sanitizeMessages(messages);

    // ── MODEL RESTRICTION BY PLAN ────────────────────────────────
    // Free users may only use the fast model.
    // Pro, Lifetime, Teams users have no restriction.
    const FREE_MODELS = ["openai/gpt-oss-20b", "gpt-oss-20b", "llama-3.1-8b-instant", "llama-3.1-8b"];

    let selectedModel = typeof model === "string" && MODEL_MAP[model]
      ? model
      : "openai/gpt-oss-20b";

    if (db && userEmail) {
      try {
        const userSnapshot = await db.collection("users").doc(verifiedUid).get();
        if (userSnapshot.exists) {
          const plan = userSnapshot.data()?.plan || "free";
          if (plan === "free" && !FREE_MODELS.includes(selectedModel)) {
            console.warn(`[model-guard] free user "${userEmail}" tried "${selectedModel}" → clamped to the fast model`);
            selectedModel = "openai/gpt-oss-20b";
          }
          // pro, lifetime, teams: no restriction
        }
      } catch (err) {
        console.warn("[model-guard] plan lookup failed; using the free model:", err);
        selectedModel = "openai/gpt-oss-20b";
      }
    }

    const { provider }     = resolveModel(selectedModel);
    console.log(`🤖 Model: "${selectedModel}" → ${provider}`);

    // ── VERIFY RESUME ──
    if (mode === "verify_resume") {
      const result = verifyResumeDeterministic(resume);

      await logUsageAndIncrement(
        userEmail || "Unknown", "Resume-Verify",
        { mode: "verify_resume", transcript: "", duration: duration || 0 }
      );
      return NextResponse.json({ totalExperience: result.totalExperience, summary: result.summary });
    }

    // ── MOCK INTERVIEW AI: the backend does the work and the charging ──
    // The question set, the coaching on an answer, and a better-answer script are written by the backend, which holds the
    // model keys and owns the credit balance, and which charges once and refunds itself. Handled before the website's own
    // credit check so nothing is charged twice. The branch after this one stays only for a deployment that has its own model
    // key and a backend that does not have the endpoint yet.
    const MOCK_BACKEND_ACTIONS: Record<string, "generate" | "feedback" | "script"> = {
      generate_questions: "generate",
      generate_feedback:  "feedback",
      generate_script:    "script",
    };
    const mockAction = MOCK_BACKEND_ACTIONS[mode];
    if (mockAction) {
      const b = body as Record<string, unknown>;
      const payload: Record<string, unknown> = mockAction === "generate"
        ? { resume: sanitizeText(resume), jd: sanitizeText(jd), count: b.count ?? b.num_questions, difficulty: b.difficulty }
        : { resume: sanitizeText(resume), jd: sanitizeText(jd), question: sanitizeText(question), answer: sanitizeText(answer) };
      const viaBackend = await callQuestionBackend(mockAction, idToken, payload);
      const what = mockAction === "generate" ? "your questions" : "your feedback";
      if (viaBackend.kind === "ok") {
        await logUsageAndIncrement(userEmail || "Unknown", `Mock-${mockAction}-backend`, { mode, transcript: "", duration: duration || 0 });
        if (mockAction === "generate") {
          const qs = Array.isArray(viaBackend.data.questions) ? viaBackend.data.questions : [];
          if (qs.length === 0) {
            return NextResponse.json({
              error: "bad_output",
              message: "The service returned an empty set. Please try again.",
              questions: [],
              creditsRefunded: false,
            }, { status: 502 });
          }
          return NextResponse.json({ questions: qs });
        }
        return NextResponse.json(viaBackend.data);
      }
      if (viaBackend.kind === "refused") {
        return NextResponse.json({
          error: viaBackend.error,
          message: viaBackend.message,
          questions: [],
          creditsRefunded: viaBackend.creditsRefunded,
        }, { status: viaBackend.status });
      }
      if (viaBackend.kind === "timeout") {
        return NextResponse.json({
          error: "question_service_timeout",
          message: `Preparing ${what} took too long. Please try again in a moment.`,
          questions: [],
          creditsRefunded: false,
        }, { status: 504 });
      }
      if (!siteHasOwnQuestionModel(selectedModel)) {
        return NextResponse.json({
          error: "question_service_unavailable",
          message: `The service could not be reached, so ${what} could not be prepared. You were not charged. Please try again in a minute.`,
          questions: [],
          creditsRefunded: false,
        }, { status: 503 });
      }
    }

    // ── CREDIT CHECK ──
    const creditResult = await checkAndDeductCredits(verifiedUid, userEmail, mode || "realtime");
    if (!creditResult.allowed) {
      // Store outage ≠ out of credits: surface a retryable 503 instead of
      // telling a paying user to upgrade.
      if (creditResult.unavailable) {
        return NextResponse.json({
          error:   "credit_service_unavailable",
          message: "Service temporarily unavailable. Please try again in a moment.",
        }, { status: 503 });
      }
      return NextResponse.json({
        error:     "insufficient_credits",
        message:   "You've used all your credits. Upgrade to continue.",
        remaining: creditResult.remaining,
      }, { status: 402 });
    }

    creditCharged = (CREDIT_COSTS[mode] ?? 2) > 0 && !creditResult.waived;
    chargedUid = verifiedUid;
    chargedEmail = userEmail;
    chargedMode = mode;
    const refundAndRespond = async (payload: Record<string, unknown>, status = 503) => {
      // Report whether the charge was actually returned. The client uses this to
      // decide if it may tell the user no credits were spent, instead of
      // promising a refund it cannot see.
      let creditsRefunded = false;
      if (creditCharged) {
        await refundCredits(chargedUid, chargedEmail, chargedMode);
        creditCharged = false;
        creditsRefunded = true;
      }
      return NextResponse.json({ ...payload, creditsRefunded }, { status });
    };

    // ════════════════════════════════════════════════════
    // MODE: GENERATE QUESTIONS
    // ════════════════════════════════════════════════════
    if (mode === "generate_questions") {
      const safeResume = sanitizeText(resume);
      const safeJd     = sanitizeText(jd);
      try {
        const systemPrompt = `You are an interview question generator. Return ONLY valid JSON.\nFormat: {"questions":["question 1",...,"question 50"]}`;
        const userPrompt   = `Generate exactly 50 interview questions.\n\nRESUME:\n${safeResume.slice(0, 2500)}\n\nJOB DESCRIPTION:\n${(safeJd || "Software Engineer role").slice(0, 800)}\n\nRules:\n- Mix technical, behavioral, situational\n- No "Tell me about yourself"\n- No numbering inside strings\n- Return exactly 50 questions`;
        const rawContent   = await callLLM(selectedModel, systemPrompt, userPrompt, { temperature: 0.3, max_tokens: 2500, json: true });
        let parsed: any    = {};
        try { parsed = JSON.parse(rawContent); }
        catch { try { parsed = JSON.parse(cleanJson(rawContent)); } catch { return await refundAndRespond({ questions: [], error: "Failed to parse AI response. Please try again." }); } }
        const questions = Array.isArray(parsed?.questions)
          ? parsed.questions.map((x: any) => String(x || "").trim()).filter(Boolean)
          : [];
        if (questions.length < 10) {
          console.warn(`generate_questions: only ${questions.length} questions returned, expected 50`);
          return await refundAndRespond({ questions: [], error: "Not enough questions generated. Please try again." });
        }
        await logUsageAndIncrement(userEmail || "Unknown", `Questions-${provider}`, { mode: "generate_questions", transcript: "", duration: duration || 0 });
        return NextResponse.json({ questions });
      } catch (err: any) {
        console.error(`[stt] generate_questions failed type=${err?.name ?? "Error"}`);
        return await refundAndRespond({ questions: [], error: "Failed to generate questions. Please try again." });
      }
    }

    // ════════════════════════════════════════════════════
    // MODE: GENERATE SCRIPT
    // ════════════════════════════════════════════════════
    if (mode === "generate_script" || mode === "suggest_answer") {
      const safeResume = sanitizeText(resume);
      const safeJd     = sanitizeText(jd);
      const safeQ      = sanitizeText(question);
      const safeA      = sanitizeText(answer);
      try {
        const systemPrompt =
          `You're helping someone practice their interview. Write a natural, conversational answer.\n` +
          `Return ONLY this JSON: {"betterAnswerExample":"...","resume_proof":"..."}\n` +
          `- 3-5 sentences max, SHORT and SPECIFIC\n` +
          `- Use REAL facts from the resume. Never placeholders like XYZ, Acme Corp, [Company] or [X]: without a resume, ` +
          `write a natural, believable answer a real person in this role could give, in the first person\n` +
          `- Start: "Yeah so...", "So for that..."\n` +
          `- resume_proof: specific resume detail used`;
        const userPrompt = `RESUME:\n${safeResume}\n\nJD:\n${safeJd || "N/A"}\n\nQ:\n${safeQ}\n\nANSWER:\n${safeA}`;
        const rawContent = await callLLM(selectedModel, systemPrompt, userPrompt, { temperature: 0.3, max_tokens: 300, json: true });
        let out: any = {};
        try { out = JSON.parse(cleanJson(rawContent)); } catch { out = {}; }
        await logUsageAndIncrement(userEmail || "Unknown", `Script-${provider}`, { mode: "generate_script", transcript: safeQ, duration: duration || 0 });
        return NextResponse.json({ betterAnswerExample: out?.betterAnswerExample || "", resume_proof: out?.resume_proof || "" });
      } catch (err: any) {
        console.error(`[stt] generate_script failed type=${err?.name ?? "Error"}`);
        return await refundAndRespond({ betterAnswerExample: "", resume_proof: "", error: "Failed to generate script" });
      }
    }

    // ════════════════════════════════════════════════════
    // RESUME BUILDER: ONE BULLET, OR THE SUMMARY
    // ════════════════════════════════════════════════════
    if (mode === "rewrite_bullet" || mode === "generate_summary") {
      const safeResume = sanitizeText(resume).slice(0, 8000);
      const safeJd     = sanitizeText(jd).slice(0, 3000);
      const bullet     = sanitizeText(typeof (body as any).bullet === "string" ? (body as any).bullet : "").slice(0, 1000);
      if (mode === "rewrite_bullet" && !bullet.trim()) return await refundAndRespond({ error: "Nothing to rewrite" }, 400);
      try {
        const rules = "Use only facts already in the resume. Never invent numbers, employers or tools. No placeholders. Plain words, no dashes.";
        const systemPrompt = mode === "rewrite_bullet"
          ? `You improve one resume bullet: start with a strong verb, one line, specific. ${rules}\nReturn ONLY this JSON: {"rewritten":"..."}`
          : `You write a resume summary: 2 or 3 sentences in the first person with no "I", matched to the job when one is given. ${rules}\nReturn ONLY this JSON: {"summary":"..."}`;
        const userPrompt = `RESUME:\n${safeResume}\n\nJOB DESCRIPTION:\n${safeJd || "N/A"}${mode === "rewrite_bullet" ? `\n\nBULLET:\n${bullet}` : ""}`;
        const rawContent = await callLLM(selectedModel, systemPrompt, userPrompt, { temperature: 0.4, max_tokens: 400, json: true });
        let out: any = {};
        try { out = JSON.parse(cleanJson(rawContent)); } catch { out = {}; }
        const text = String((mode === "rewrite_bullet" ? out?.rewritten : out?.summary) ?? "").trim();
        if (!text) return await refundAndRespond({ error: "Could not write that. Please try again." });
        await logUsageAndIncrement(userEmail || "Unknown", `Resume-${provider}`, { mode, transcript: "", duration: duration || 0 });
        return NextResponse.json(mode === "rewrite_bullet" ? { rewritten: text } : { summary: text });
      } catch (err: any) {
        console.error(`[stt] ${mode} failed type=${err?.name ?? "Error"}`);
        return await refundAndRespond({ error: "Could not write that. Please try again." });
      }
    }

    // ════════════════════════════════════════════════════
    // MODE: GENERATE FEEDBACK
    // ════════════════════════════════════════════════════
    if (mode === "generate_feedback") {
      const safeResume = sanitizeText(resume);
      const safeJd     = sanitizeText(jd);
      const safeQ      = sanitizeText(question);
      const safeA      = sanitizeText(answer);
      try {
        const systemPrompt =
          `You're a practical interview coach.\n` +
          `Return ONLY this JSON: {"score":0-10,"strengths":[...],"improvements":[...],"betterAnswerExample":"...","resume_proof":"..."}\n` +
          `- Score 0-10: clarity, confidence, relevance\n` +
          `- strengths: 2-3 specific things that worked\n` +
          `- improvements: exact wording tips\n` +
          `- betterAnswerExample: SHORT (3-5 sentences), REAL resume facts, in the first person as the candidate. Use the ` +
          `candidate's own name and facts from the answer and the resume. Never use placeholders or brackets like [Your Name] ` +
          `or [X]; where a fact is unknown, write a natural, believable example a real person could say.\n` +
          `- resume_proof: resume details used`;
        const userPrompt = `RESUME:\n${safeResume}\n\nJD:\n${safeJd || "N/A"}\n\nQ:\n${safeQ}\n\nANSWER:\n${safeA}`;
        const rawContent = await callLLM(selectedModel, systemPrompt, userPrompt, { temperature: 0.3, max_tokens: 400, json: true });
        const parsed = JSON.parse(cleanJson(rawContent));
        await logUsageAndIncrement(userEmail || "Unknown", `Feedback-${provider}`, { mode: "generate_feedback", transcript: safeQ, duration: duration || 0 });
        return NextResponse.json({
          score:               typeof parsed.score === "number" ? Math.min(10, Math.max(0, parsed.score)) : 0,
          strengths:           Array.isArray(parsed.strengths)    ? parsed.strengths    : [],
          improvements:        Array.isArray(parsed.improvements) ? parsed.improvements : [],
          betterAnswerExample: typeof parsed.betterAnswerExample === "string" ? parsed.betterAnswerExample : "",
          resume_proof:        typeof parsed.resume_proof        === "string" ? parsed.resume_proof        : "",
        });
      } catch {
        return await refundAndRespond({ score: 0, strengths: [], improvements: ["Error generating feedback. Please try again."], betterAnswerExample: "", resume_proof: "" });
      }
    }

    // ════════════════════════════════════════════════════
    // MODE: FOLLOW UP (mock interview): one short natural follow-up question, or none
    // ════════════════════════════════════════════════════
    // ── MAYA'S TURN: what the interviewer says back, as one consistent person ──
    // Owner, 2026-10-24: Maya should talk like a real human with one character and real emotions, laugh at a joke, and
    // say "this is an interview, you can't talk like that" when a candidate is not taking it seriously. So instead of a
    // fixed "Thanks, that's helpful" she reads what was actually said and decides what a real interviewer would say and do.
    if (mode === "maya_turn") {
      const b = body as Record<string, unknown>;
      const safeQ = sanitizeText(question).slice(0, 1000);
      const safeA = sanitizeText(answer).slice(0, 3000);
      const role = sanitizeText(String(b.role ?? "")).slice(0, 120);
      const company = sanitizeText(String(b.company ?? "")).slice(0, 120);
      const name = sanitizeText(String(b.candidateName ?? "")).slice(0, 60);
      const nextQ = sanitizeText(String(b.nextQuestion ?? "")).slice(0, 600);
      const warnings = Math.max(0, Math.min(3, Number(b.warnings) || 0));
      const canFollowUp = b.canFollowUp === true;
      // Her own earlier lines come too (2026-10-27), so she can refer back like a person and never reuses her own phrases.
      const earlier = (Array.isArray(b.history) ? b.history : []).slice(-6)
        .map((h: any) => `Q: ${sanitizeText(String(h?.q ?? "")).slice(0, 300)}\nA: ${sanitizeText(String(h?.a ?? "")).slice(0, 500)}` +
          (h?.said ? `\nYOU SAID: ${sanitizeText(String(h.said)).slice(0, 320)}` : ""))
        .join("\n\n");
      const TONES = ["warm", "amused", "impressed", "curious", "thoughtful", "serious", "firm"];
      const ACTIONS = ["next", "follow_up", "repeat", "end"];
      const systemPrompt =
        `You are Maya, an experienced hiring manager${company ? ` at ${company}` : ""}${role ? `, interviewing a candidate for ${role}` : ""}. ` +
        `This is a live spoken video interview. You are a real person: warm, sharp, a dry sense of humour, genuinely curious, ` +
        `and you take the interview seriously. You have hired for fifteen years and run both the technical and the HR rounds, so you know what a strong answer sounds like and notice when one is vague. Never say or hint that you ` +
        `are an AI, a model or a program, and never break character.\n\n` +
        `Read the question you asked and what the candidate just said, then decide what you say back and what happens next.\n` +
        `Never mention your own experience, years or background. ` +
        `How you talk: short spoken sentences of at most 14 words each, with contractions, the way people talk on a call; ` +
        `no dashes and no semicolons, end each thought with a full stop or a question mark. React to something specific ` +
        `they actually said; never generic praise, never "great answer". Vary how you start; do not begin with "Thanks".\n` +
        `Emotions are real but understated, like a calm professional (owner: no overacting): quietly pleased by a strong ` +
        `concrete example, a little amused by a genuinely funny line, interested when something is interesting, gently ` +
        `skeptical of a vague or inflated claim. No gushing, no exclamation marks, no big praise words like amazing, ` +
        `fantastic or impressive.\n` +
        `If they make a light joke, acknowledge it briefly and lightly in a few words, then carry on.\n` +
        // Owner, 2026-10-27: "more human, pure human talk and reply, conversation and communication like a human".
        `Talk like a real person in a real conversation, not like someone reading from a script:\n` +
        `- Show you listened: pick up one detail or a few of their own words and respond to it, the way people do.\n` +
        `- Remember the whole interview. When it fits, connect to something they said earlier.\n` +
        `- Use their first name now and then, not every time.\n` +
        `- Small natural acknowledgements are fine (Right. Okay. Got it. Mm, makes sense.), but never start the same way ` +
        `as any of YOUR earlier lines, and never reuse your own phrases.\n` +
        `- Move between topics the way people do, in a few plain words, each time differently.\n` +
        `- If they say they are nervous, reassure them briefly and kindly, then gently ask the SAME question again in ` +
        `easier words so they can answer it. Do not move on (action "repeat").\n` +
        `- If they say they do not know or go blank, be kind and give a small hint or a simpler angle on the SAME ` +
        `question, then let them try (action "repeat"). Move on only if they ask to skip it or have already had a hint.\n` +
        `- If they ask to skip it, say that is fine and move on (action "next").\n` +
        `- Small talk gets a human reply: if they ask how you are or thank you, answer briefly and naturally, then continue.\n` +
        `- Never sound like a teacher: no summaries of their answer, no lists, no grading.\n` +
        // Owner, 2026-10-25: on a phone in a room, background voices reached the transcript as jumbled words and she told the
        // candidate off every turn with the one example sentence this prompt gave her. Noise is now noise, and her words are her own.
        `What the candidate said is a live speech transcript from a phone. It can contain background voices, a TV, other ` +
        `people, half sentences and misheard words. Only text that is clearly jumbled or unrelated is noise: then say ` +
        `naturally that you did not quite catch it and ask again (action "repeat").\n` +
        // Owner, 2026-10-27: "My name is Pawan" got "I didn't catch that". A short answer that makes sense is a person talking.
        `A short answer that makes sense is NOT noise. Respond to it exactly as a person would in a real conversation. ` +
        `If they only told you their name, greet them by it warmly (for example: Nice to meet you, Pawan.) and invite them, ` +
        `in your own words, to tell you a bit more, like their background or what they do now (action "follow_up" when a follow-up is allowed, ` +
        `otherwise "repeat"). If any ` +
        `short answer is too thin, react to what they did say, then ask for the missing part naturally (action "follow_up" ` +
        `when allowed, otherwise "repeat"). Never use action "next" while asking them for more.\n` +
        `Only if the candidate is clearly and directly rude, insulting or crude toward you or the interview, react like a real ` +
        `interviewer would, calm and firm, in your own words (never the same sentence twice). You have already had to do this ` +
        `${warnings} time(s); after two, you may end the interview politely (action "end"). Otherwise never mention professionalism.\n` +
        `If they ask you to repeat or explain the question, or clearly misheard it, say it again in different, simpler words ` +
        `(action "repeat").\n` +
        `If they ask you something (about you, the team, the role), answer in one or two sentences as Maya, without inventing ` +
        `specific facts about the company, then continue.\n` +
        `If they said nothing useful or went silent, encourage them kindly and repeat the question (action "repeat").\n` +
        (canFollowUp
          ? `If one natural follow-up would really help (a concrete example, the result, a number, their own part), ask it at the ` +
            `end of what you say (action "follow_up"). It must dig into what they just said, never into the next question's topic, ` +
            `and then stop: do not also ask your next question in the same turn. ` +
            `Otherwise action "next".\n`
          : `Do not ask a follow-up; action "next" unless repeating or ending.\n`) +
        // Owner, 2026-10-25: no fixed lines anywhere. Every word Maya says, the way into each question and the goodbye
        // included, is hers, written for this moment.
        (nextQ
          ? `For action "next" say two things in one flowing spoken turn: first a short reaction to something specific they said, ` +
            `then move on and ask your next question in your own words, keeping exactly what it asks.\n`
          : `That was their last answer. For action "next" say both: a short reaction to something specific they said, then a ` +
            `warm goodbye in your own words that ends the interview and tells them their feedback is ready on the screen.\n`) +
        `Never give a score or coaching; that comes at the end. At most 60 words. No emojis, no stage directions, no quotation marks.\n` +
        `Reply with JSON only: {"say": string, "tone": one of ${TONES.join("|")}, "action": one of ${ACTIONS.join("|")}}`;
      const userPrompt =
        (earlier ? `EARLIER IN THIS INTERVIEW:\n${earlier}\n\n` : "") +
        (name ? `CANDIDATE'S NAME: ${name}\n` : "") +
        `QUESTION YOU ASKED:\n${safeQ}\n\nWHAT THE CANDIDATE SAID:\n${safeA || "(nothing)"}` +
        (nextQ ? `\n\nYOUR NEXT QUESTION: ${nextQ}` : "");

      // The very start of the interview: her hello and the first question, also in her own words.
      const opening = b.opening === true;
      const openSystem =
        `You are Maya, an experienced hiring manager${company ? ` at ${company}` : ""}${role ? `, interviewing a candidate for ${role}` : ""}. ` +
        `A live spoken video interview is starting now. You are a real person: warm, sharp, a dry sense of humour. Never say ` +
        `or hint that you are an AI. Greet the candidate${name ? " by first name" : ""}, introduce yourself in a few words, ` +
        `one short, natural, friendly line to put them at ease the way a real person would (vary it, never a stock phrase), ` +
        `then ask the first question in your own words, keeping exactly what it ` +
        `asks. Never mention your own experience, years or background. Spoken style, contractions, short sentences of at ` +
        `most 14 words, no dashes, at most 45 words, no emojis, no quotation marks. ` +
        `Reply with JSON only: {"say": string, "tone": "warm", "action": "next"}`;
      const openUser = (name ? `CANDIDATE'S NAME: ${name}\n` : "") + `FIRST QUESTION: ${safeQ}`;

      try {
        const raw = String(await callLLM(selectedModel, opening ? openSystem : systemPrompt, opening ? openUser : userPrompt,
          { temperature: 0.8, max_tokens: 400, json: true }));
        const m = raw.match(/\{[\s\S]*\}/);
        const j = m ? JSON.parse(m[0]) : {};
        let say = typeof j.say === "string" ? j.say.replace(/["“”]/g, "").replace(/\s+/g, " ").trim().slice(0, 320) : "";
        const tone = TONES.includes(j.tone) ? j.tone : "warm";
        let action = ACTIONS.includes(j.action) ? j.action : "next";
        // Asking for more when no follow-up is allowed is a repeat of this question, not "next": "next" moved the interview
        // on while she was still waiting for more (2026-10-27).
        if (action === "follow_up" && !canFollowUp) action = "repeat";
        // Nervous or blank, in a short answer, is never a reason to move on (2026-10-27: she said "take a breath" and
        // then asked the next question). Without a repeat, ask for the turn again with the rule spelled out.
        const stuck = safeA.split(/\s+/).length <= 25 && /\b(nervous|anxious|scared|blank|don'?t know|do not know|not sure|can'?t think|no idea)\b/i.test(safeA)
          && !/\bskip\b/i.test(safeA);
        // Only the first time on a question: after one hint, moving on is right.
        const lastQ = Array.isArray(b.history) && b.history.length ? String((b.history[b.history.length - 1] as any)?.q ?? "") : "";
        let stuckHandled = false;
        if (stuck && action !== "end" && !opening && sanitizeText(lastQ).slice(0, 1000) !== safeQ) {
          let said2Used = false;
          try {
            // Without the next question in view, so she cannot drift to it (she did, every time it was there).
            const sameOnly = userPrompt.split("\n\nYOUR NEXT QUESTION:")[0];
            const again = String(await callLLM(selectedModel, systemPrompt, sameOnly +
              `\n\nThe candidate is nervous or stuck on THIS question. In your own warm, natural words, reassure them or ` +
              `give a small hint, then ask this same question again, more simply. Action must be "repeat".`,
              { temperature: 0.8, max_tokens: 300, json: true }));
            const m2 = again.match(/\{[\s\S]*\}/);
            const j2 = m2 ? JSON.parse(m2[0]) : {};
            const said2 = typeof j2.say === "string" ? j2.say.replace(/["“”]/g, "").replace(/\s+/g, " ").trim().slice(0, 320) : "";
            if (said2) { say = said2; action = "repeat"; said2Used = true; }
          } catch { /* the fallback below */ }
          // Still moving on (or the retry failed): a calm line and the same question again, so she never leaves them stuck.
          if (!said2Used) {
            say = `${/nervous|anxious|scared/i.test(safeA) ? "That's completely normal, take your time." : "No problem, take a moment."} ${safeQ}`;
            action = "repeat";
          }
          stuckHandled = true;
        }
        // The praise words she must not use (no overacting) slipped through anyway: swapped for calm ones.
        say = say.replace(/\b(impressive|amazing|fantastic|incredible|awesome)\b/gi, (w) => (w[0] === w[0].toUpperCase() ? "Solid" : "solid"));
        // The label must match her words (the model mixes them up): "next" must actually ask the next question, and a
        // follow-up that is really the next question is "next".
        const content = (t: string) => new Set((t.toLowerCase().match(/[a-z']+/g) ?? ([] as string[])).filter((w: string) => w.length > 3));
        if (nextQ && action === "next" && !stuckHandled) {
          const target = content(nextQ);
          const shared = [...content(say)].filter((w) => target.has(w)).length;
          if (target.size && shared === 0 && say.includes("?")) action = canFollowUp ? "follow_up" : "repeat";
        }
        // One question at a time (2026-10-27): she asked a follow-up and then the next question in the same breath. A
        // follow-up or a repeat keeps only what comes before the next question, if she slipped it in.
        let sayOut = say;
        if ((action === "follow_up" || action === "repeat") && nextQ && !stuckHandled) {
          // A sentence is the next question when it carries most of that question's own words (words longer than three
          // letters, so "is", "you" and "of" do not count), measured against the question, not the sentence: a reworded
          // next question with extra words ("what impact did it have") was kept as a follow-up and asked twice.
          const target = content(nextQ);
          const parts = say.split(/(?<=[.!?])\s+/);
          while (parts.length > 1) {
            const last = content(parts[parts.length - 1]);
            const shared = [...last].filter((w) => target.has(w)).length;
            if (target.size && shared / target.size >= 0.6) parts.pop(); else break;
          }
          sayOut = parts.join(" ");
          // Nothing of her own question was left: she had simply moved on to the next question.
          if (!sayOut.includes("?")) { sayOut = say; action = "next"; }
        }
        if (!say) return NextResponse.json({ say: null, tone: "warm", action: "next" });
        return NextResponse.json({ say: sayOut, tone, action });
      } catch {
        return NextResponse.json({ say: null, tone: "warm", action: "next" });
      }
    }

    if (mode === "follow_up") {
      const safeQ = sanitizeText(question).slice(0, 1000);
      const safeA = sanitizeText(answer).slice(0, 3000);
      try {
        const systemPrompt =
          `You are Maya, a warm, professional interviewer on a live video call.\n` +
          `Read the question and the candidate's spoken answer. If one natural follow-up would help, for example to get a ` +
          `specific example, the result, a number, their own part in a team effort, or to clarify something vague, reply with ` +
          `that ONE follow-up question, at most 18 words, in a spoken, friendly style that refers to something they actually said. ` +
          `If the answer is already complete and specific, reply with exactly NONE.\n` +
          `Start directly with the question: an acknowledgement has already been said, so no thanks or praise. ` +
          `Never give feedback or scores, never repeat the original question, no quotation marks.`;
        const userPrompt = `QUESTION:\n${safeQ}\n\nANSWER:\n${safeA}`;
        const raw = String(await callLLM(selectedModel, systemPrompt, userPrompt, { temperature: 0.5, max_tokens: 60 })).trim();
        const firstLine = raw.replace(/^["'\s]+|["'\s]+$/g, "").split("\n")[0].trim();
        // Keep only the question itself if a short remark came before it ("That's impressive. How did...?").
        const line = (firstLine.split(/(?<=[.!])\s+/).find((part) => part.includes("?")) ?? firstLine).trim();
        const followUp = !line || /^none\b/i.test(line) || line.length > 200 || !line.includes("?") ? null : line;
        return NextResponse.json({ followUp });
      } catch {
        return NextResponse.json({ followUp: null });
      }
    }

    // ════════════════════════════════════════════════════
    // MODE: REAL-TIME INTERVIEW
    // ── KEY CHANGE: accepts pre-built messages array
    //    from promptBuilder.ts which includes full
    //    conversation history for per-session memory
    // ════════════════════════════════════════════════════
    await logUsageAndIncrement(
      userEmail, `RealTime-${provider}`, { transcript, duration }
    );

    let rawAnswer = "";

    if (safeMessages.length > 0) {
      // ── NEW PATH: use pre-built messages from promptBuilder ──
      // Full conversation history + system prompt + format reminder
      // already assembled on the frontend  -  just pass through
      console.log(`📨 Using promptBuilder messages (${safeMessages.length} turns)`);
      try {
        rawAnswer = await callLLMWithMessages(
          selectedModel,
          safeMessages,
          { temperature: 0.3, max_tokens: 600 }
        );
      } catch (err: any) {
        console.error(`[stt] model call failed type=${err?.name ?? "Error"}`);
        return await refundAndRespond({ error: "AI service unavailable. Please try again." });
      }

    } else {
      // ── LEGACY PATH: old single-turn logic ──
      // Kept for backward compatibility with any
      // other parts of the app still using old format
      console.log(`📨 Using legacy single-turn logic`);
      const safeTranscript = sanitizeText(typeof transcript === "string" ? transcript : "").slice(0, 6_000);
      const safeContext = sanitizeText(typeof context === "string" ? context : "").slice(0, 4_000);
      const lowerQ    = safeTranscript.toLowerCase().trim();
      const wordCount = safeTranscript.split(/\s+/).length;

      const isGreeting = /^(hi|hello|hey|good morning|good afternoon|good evening|greetings)[\.,]?\s*$/i.test(lowerQ);
      const isSmallTalk = isPleasantrySmallTalk(safeTranscript);
      const isGreetingPlusSmallTalk = isPleasantryGreetingPlusSmallTalk(safeTranscript);

      const logisticalKeywords = ["relocate","relocation","start date","notice period","salary","compensation","ctc","travel","visa","sponsorship","citizenship","work authorization","hybrid","remote","onsite"];
      const behavioralKeywords = ["challenge","conflict","difficult","weakness","strength","describe a time","tell me about a time","mistake","failure","team","pressure","deadline","leadership"];

      const isIntroduction = /tell (me|us) about yourself|introduce yourself|walk (me|us) through/i.test(safeTranscript);
      const isCompanyPitch = wordCount > 80;
      const isLogistical   = logisticalKeywords.some(kw => lowerQ.includes(kw));
      const isBehavioral   = behavioralKeywords.some(kw => lowerQ.includes(kw));

      let systemInstruction = "";
      if (isGreeting && !isSmallTalk && !isGreetingPlusSmallTalk) {
        systemInstruction = `Simple greeting. Reply with ONE word only.`;
      } else if (isSmallTalk || isGreetingPlusSmallTalk) {
        systemInstruction = `Professional small talk. ONE short professional sentence.`;
      } else if (isCompanyPitch) {
        systemInstruction = `Interviewer gave a long intro. Acknowledge in 10-15 words max.`;
      } else if (isIntroduction) {
        systemInstruction = `Introduce yourself. Start with your most recent/current role from the resume. 5-6 bullets using •. Never start with education.`;
      } else if (isLogistical) {
        systemInstruction = `Simple HR question. Answer in 1 sentence only. Be direct.`;
      } else if (isBehavioral) {
        systemInstruction = `Real example from CURRENT job first. 3-5 sentences: situation, tools, result. Start: "Yeah, so..."`;
      } else {
        systemInstruction = `Answer the question. Simple=1-2 sentences, complex=4-5 bullets using •. Use REAL resume details from the provided resume. Lead with the most recent experience.`;
      }

      rawAnswer = await callLLM(
        selectedModel,
        systemInstruction,
        `RESUME:\n${sanitizeText(typeof resume === "string" ? resume : "").slice(0, 12_000)}\n\nContext: ${safeContext}\n\nINTERVIEWER: "${safeTranscript}"\n\nAnswer naturally using real resume details.`,
        { temperature: 0.3, max_tokens: 400 }
      );
    }

    // ── Clean up AI response ──
    const aiAns = rawAnswer
      .replace(/^(Based on the resume|As the candidate|According to|The resume mentions|Looking at your resume|As mentioned in|My background|As per)/i, "")
      .replace(/^(I have extensive experience|I primarily use|With my experience|In my experience)/i, "")
      .replace(/^(Thank you for|Thanks for the|I appreciate)/i, "")
      .replace(/```[a-z]*|```/g, "")
      .trim();

    return NextResponse.json({ answer: aiAns });

  } catch (error: any) {
    console.error("API Error", error);
    if (creditCharged) await refundCredits(chargedUid, chargedEmail, chargedMode);
    return NextResponse.json({ error: "Request could not be completed. Please try again." }, { status: 503 });
  }
}
