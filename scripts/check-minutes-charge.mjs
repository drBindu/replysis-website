// Bought minutes are charged by the server itself (security audit 2026-12-07), on one timeline shared with the backend
// (FirestoreCreditsService.minutesForAnswer / minutesForReport). Same cases as the backend's BoughtMinutesTests.
import { readFileSync } from "node:fs";
import ts from "typescript";

const src = readFileSync(new URL("../data/interviewMinutes.ts", import.meta.url), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", js)(mod, mod.exports, () => ({}));
const { minutesForAnswer, minutesForReport, MINUTES_THROUGH_FIELD } = mod.exports;

const T = 1_800_000_000_000, MIN = 60_000;
const fail = (m) => { console.error("minutes charge: " + m); process.exit(1); };
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };

eq(minutesForAnswer(0, T), [1, T + MIN], "first answer of a session costs one minute");
eq(minutesForAnswer(T + MIN, T + 30_000), [0, T + MIN], "answers inside a paid minute cost nothing more");
eq(minutesForAnswer(T, T + 4 * MIN + 30_000), [5, T + 5 * MIN], "every minute since the last charge");
eq(minutesForAnswer(T, T + 60 * MIN), [1, T + 61 * MIN], "a long pause starts a new session");
eq(minutesForReport(T, T + MIN, 3), [1, T + MIN], "a report never charges time an answer paid");
eq(minutesForReport(T + 2 * MIN, T + MIN, 1), [0, T + 2 * MIN], "a fully paid report charges nothing");
eq(minutesForReport(0, T, 2), [2, T], "a report with no answers charges all of it");
eq(minutesForReport(0, T, 0), [0, 0], "a balance check charges nothing");
if (MINUTES_THROUGH_FIELD !== "minutesChargedThrough") fail("field name differs from the backend");

const tokens = readFileSync(new URL("../app/api/stt/tokens/route.ts", import.meta.url), "utf8");
if (!/minutesForAnswer\(/.test(tokens)) fail("live answers no longer charge minutes on the server");
const listening = readFileSync(new URL("../app/api/usage/listening/route.ts", import.meta.url), "utf8");
if (!/minutesForReport\(/.test(listening)) fail("listening reports no longer use the shared timeline");
console.log("bought minutes charged on the server ok");
