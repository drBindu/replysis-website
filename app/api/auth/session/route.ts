import { NextResponse } from "next/server";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { countryOf } from "../../../lib/buyer-country";
import { PLAN_MONTHLY_CREDITS, TRIAL_AUDIO_MINUTES, TRIAL_CREDITS, TRIAL_DAYS } from "../../../../data/productFacts";

export const runtime = "nodejs";

function initializeAdmin() {
  if (getApps().length) return true;

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKeyInput = process.env.FIREBASE_PRIVATE_KEY;
  if (!projectId || !clientEmail || !privateKeyInput) return false;

  try {
    let privateKey = privateKeyInput;
    if (!privateKey.startsWith("---")) {
      privateKey = Buffer.from(privateKey, "base64").toString("utf8");
    }
    privateKey = privateKey.replace(/\\n/g, "\n").replace(/^"|"$/g, "");
    initializeApp({
      credential: cert({ projectId, clientEmail, privateKey }),
    });
    return true;
  } catch (error) {
    console.error("[auth-session] Firebase Admin initialization failed", error);
    return false;
  }
}

const cookieOptions = {
  httpOnly: true,
  sameSite: "strict" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 60 * 60,
};

// The two-letter country of this sign-in (owner, 2026-11-26): emails to India can then speak of rupees and minutes, and
// everyone else gets the normal one. Only the code from the address lookup is kept, never the address itself.
function countryFields(country: string | null): Record<string, unknown> {
  return country ? { country, countrySeenAt: FieldValue.serverTimestamp() } : {};
}

// The Pro trial (productFacts TRIAL_*). creditsResetDate sits a day past the end so a monthly refill can never extend it;
// the server's PassExpiryService ends it.
function trialFields(): Record<string, unknown> {
  const trialEnd = new Date(Date.now() + TRIAL_DAYS * 86_400_000);
  return {
    plan: "pro",
    planSource: "trial",
    passExpiresAt: trialEnd.toISOString(),
    trialStartedAt: FieldValue.serverTimestamp(),
    audioMinutesAllowance: TRIAL_AUDIO_MINUTES,
    credits: TRIAL_CREDITS,
    creditsUsed: 0,
    creditsResetDate: new Date(trialEnd.getTime() + 86_400_000).toISOString(),
  };
}

// Security audit 2026-12-07: an email and password sign-up got the whole trial before the address was proved, so a script
// could make throwaway accounts for free answers. Such an account starts on Free and gets the trial once the email is
// verified (Google sign-ins are verified already). The record says "trial-pending" until then.
const TRIAL_PENDING = "trial-pending";

async function ensureUserProfile(uid: string, email: string, displayName: string, country: string | null, emailVerified: boolean) {
  const db = getFirestore();
  const ref = db.collection("users").doc(uid);

  // A token made before the person clicked the link still says unverified, so a waiting account asks Firebase itself.
  const before = await ref.get();
  const verified = emailVerified
    || (before.exists && before.data()?.planSource === TRIAL_PENDING
        && await getAuth().getUser(uid).then((u) => u.emailVerified).catch(() => false));

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.exists) {
      // The backend can make this record first, when a new account's first speech key request arrives
      // before this route does. It does not know the email or name, so fill them in here.
      const data = snapshot.data() ?? {};
      const update: Record<string, unknown> = { lastLogin: FieldValue.serverTimestamp(), ...countryFields(country) };
      if (!data.email && email) update.email = email;
      // "User" is only the placeholder: sign-up sets the real name a moment after the first profile write.
      if (!data.displayName || (data.displayName === "User" && displayName)) update.displayName = displayName || "User";
      if (data.planSource === TRIAL_PENDING && verified) Object.assign(update, trialFields());
      transaction.update(ref, update);
      return;
    }

    transaction.create(ref, {
      uid,
      email,
      displayName: displayName || "User",
      ...(verified ? trialFields() : {
        plan: "free",
        planSource: TRIAL_PENDING,
        credits: PLAN_MONTHLY_CREDITS.free,
        creditsUsed: 0,
        creditsResetDate: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      }),
      purchasedCredits: 0,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      stripeSubscriptionStatus: null,
      stripeCancelAtPeriodEnd: false,
      stripeCurrentPeriodEnd: null,
      stripeBillingInterval: null,
      createdAt: FieldValue.serverTimestamp(),
      lastLogin: FieldValue.serverTimestamp(),
      ...countryFields(country),
    });
  });
}

export async function POST(req: Request) {
  if (!initializeAdmin()) {
    return NextResponse.json({ error: "Authentication service unavailable" }, { status: 503 });
  }

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 12_000) {
    return NextResponse.json({ error: "Request too large" }, { status: 413 });
  }

  let idToken: string;
  try {
    const body = await req.json();
    idToken = body?.idToken;
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  if (typeof idToken !== "string" || idToken.length < 100 || idToken.length > 8_000) {
    return NextResponse.json({ error: "Invalid session token" }, { status: 400 });
  }

  let decodedToken;
  try {
    decodedToken = await getAuth().verifyIdToken(idToken, true);
  } catch {
    return NextResponse.json({ error: "Invalid or expired session" }, { status: 401 });
  }

  try {
    await ensureUserProfile(
      decodedToken.uid,
      typeof decodedToken.email === "string" ? decodedToken.email : "",
      typeof decodedToken.name === "string" ? decodedToken.name : "User",
      await countryOf(req.headers).catch(() => null),
      decodedToken.email_verified === true,
    );
  } catch (error) {
    console.error("[auth-session] User profile initialization failed", (error as Error)?.name ?? "Error");
    return NextResponse.json({ error: "Account setup is temporarily unavailable" }, { status: 503 });
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set("replysis_session", idToken, cookieOptions);
  return response;
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  response.cookies.set("replysis_session", "", { ...cookieOptions, maxAge: 0 });
  return response;
}
