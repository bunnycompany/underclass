/**
 * The account-wide daily-cap cache is per-MACHINE (~/.underclass/free-models.json)
 * but the cap itself is per-KEY (an OpenRouter account, not a device) --
 * live-reproduced: swapping to a genuinely different, unlimited key still
 * got refused instantly, because the cached cap from the OLD key had no way
 * to be told apart from the new one. This suite pins the fingerprint-scoping
 * fix that closes it.
 *
 * It also pins the per-model cooldown split: 403/404 (a permanent capability
 * rejection) get a much longer cooldown than 429, so a structurally-dead
 * model does not get re-picked an hour later. And the retry-loop bound:
 * up to MAX_FREE_FALLBACK_SUBSTITUTIONS for hard rejections, exactly one for
 * transient failures. Both bugs were reproduced live tonight with
 * thinkingmachines/inkling-small:free and thinkingmachines/inkling:free --
 * the original one-shot retry tried one alternate, got the same 403, and
 * gave up; the 60-minute cooldown expired before the next run and let the
 * dead model get picked again.
 *
 * underDir() has no override hook, so $HOME is pointed at a fresh temp dir
 * BEFORE importing -- os.homedir() reads process.env.HOME at call time, not
 * import time, so this never touches the real ~/.underclass/free-models.json.
 *
 * Run: node packages/under/src/free-models.test.mjs   (needs a build)
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
if (!existsSync(join(dist, "free-models.js"))) {
  console.error("build first: npm run build");
  process.exit(2);
}

const fakeHome = mkdtempSync(join(tmpdir(), "under-free-models-"));
process.env.HOME = fakeHome;

const {
  recordModelResult,
  accountLimitActive,
  pickFreeModel,
  modelHealth,
  pickNextFreeFallback,
  isHardRejection,
  shouldRetryFreeFallback,
  MAX_FREE_FALLBACK_SUBSTITUTIONS,
} = await import(join(dist, "free-models.js"));

const ACCOUNT_CAP_ERROR = JSON.stringify({
  message: "Rate limit exceeded: free-models-per-day-stealth. ",
  code: 429,
  metadata: { headers: { "X-RateLimit-Reset": "1787702400000" } },
});

const MODEL = { id: "some/model:free", contextLength: 100_000, tools: true, reasoning: false };

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n       ${e.message.split("\n")[0]}`);
  }
};

await t("a cap recorded against key A is still active when checked with key A", () => {
  recordModelResult(MODEL.id, 429, ACCOUNT_CAP_ERROR, "key-A");
  assert.ok(accountLimitActive("key-A"), "key A should see its own recorded cap");
});

await t("the same cap does NOT apply to a different key B", () => {
  // Depends on the previous test's recorded state -- same cache file.
  const active = accountLimitActive("key-B");
  assert.equal(active, null, "a cap recorded for key A must not block key B");
});

await t("pickFreeModel is unblocked for key B even though key A is capped", () => {
  const chosen = pickFreeModel([MODEL], [], "key-B");
  assert.ok(chosen, "key B should be able to pick a model despite key A's cap");
});

await t("pickFreeModel is still blocked for key A", () => {
  const chosen = pickFreeModel([MODEL], [], "key-A");
  assert.equal(chosen, null, "key A should still see its own cap");
});

await t("no key given at all is treated conservatively -- still capped", () => {
  // Ambiguous (could be either key); erring toward "still capped" avoids a
  // pointless attempt rather than guessing it's safe.
  assert.ok(accountLimitActive(), "no key given should not silently clear the cap");
});

await t("recording a fresh cap against key B scopes to B, not A", () => {
  recordModelResult("other/model:free", 429, ACCOUNT_CAP_ERROR, "key-B");
  assert.ok(accountLimitActive("key-B"), "key B's own new cap should be active for key B");
});

// --- cooldown split: 403/404 must outlast 429 by a wide margin ----------
//
// Regression for the bug that killed the previous fix attempt. The dead
// model was 403'd, the 60-minute cooldown expired before the next run, the
// next run picked it again, 403'd again, gave up again. A 24-hour cooldown
// matches the catalogue TTL -- by then the next fetch will either have
// dropped the model from the list or have a working version of it.
//
// modelHealth() deliberately only returns {reason, kind} (the public shape
// used by `under providers --free`); the cooldown duration is read straight
// off the cache file the same way recordModelResult() wrote it.

const cooldownFile = join(fakeHome, ".underclass", "free-models.json");
const readUntil = (id) => JSON.parse(readFileSync(cooldownFile, "utf8")).health[id]?.until;

await t("403 cooldown is much longer than 429 cooldown", () => {
  recordModelResult("rl-model:free", 429);
  recordModelResult("hr-model:free", 403);
  const rlUntil = readUntil("rl-model:free");
  const hrUntil = readUntil("hr-model:free");
  assert.ok(rlUntil, "429 should leave a recorded cooldown");
  assert.ok(hrUntil, "403 should leave a recorded cooldown");
  const rlMinutes = (rlUntil - Date.now()) / 60_000;
  const hrHours = (hrUntil - Date.now()) / 3_600_000;
  assert.ok(rlMinutes < 6, `429 cooldown should be ~5 minutes, got ${rlMinutes.toFixed(2)}m`);
  assert.ok(hrHours > 23, `403 cooldown should be ~24 hours, got ${hrHours.toFixed(2)}h`);
});

await t("404 cooldown matches the 403 hard-rejection cooldown", () => {
  // 404 is the same family: a permanent 'this model does not exist' / 'this
  // route is not available' that will never recover on its own. Same hour-scale
  // cooldown, not the 60-minute 'probably broken' one.
  recordModelResult("nf-model:free", 404);
  const nfUntil = readUntil("nf-model:free");
  assert.ok(nfUntil, "404 should leave a recorded cooldown");
  const nfHours = (nfUntil - Date.now()) / 3_600_000;
  assert.ok(nfHours > 23, `404 cooldown should be ~24 hours, got ${nfHours.toFixed(2)}h`);
});

await t("a generic 500 takes the original 60-minute (not 24-hour) cooldown", () => {
  recordModelResult("dead-model:free", 500);
  const deadUntil = readUntil("dead-model:free");
  assert.ok(deadUntil, "500 should leave a recorded cooldown");
  const deadMinutes = (deadUntil - Date.now()) / 60_000;
  // The 403/404 hard-rejection cooldown is ~1440m. A 500 must NOT take that
  // path -- a 500 may well be a transient provider hiccup that clears in an
  // hour. The split exists precisely so these stay distinguishable.
  assert.ok(deadMinutes < 90, `500 cooldown should be ~60 minutes, got ${deadMinutes.toFixed(2)}m`);
  assert.ok(deadMinutes > 30, `500 cooldown should be ~60 minutes, got ${deadMinutes.toFixed(2)}m`);
});

await t("hard-rejected model is labelled as such, not as 'unavailable'", () => {
  // The reason text drives `under providers --free`. A user picking from that
  // list needs to be able to TELL that 'hard-rejected (403)' is structurally
  // different from 'unavailable (500)': the first will not recover, the
  // second might. Conflating them was a quiet regression waiting to happen.
  recordModelResult("clearly-hard:free", 403);
  recordModelResult("clearly-dead:free", 500);
  const hard = modelHealth("clearly-hard:free");
  const dead = modelHealth("clearly-dead:free");
  assert.match(hard.reason, /hard-rejected/);
  assert.match(dead.reason, /unavailable/);
  assert.doesNotMatch(dead.reason, /hard-rejected/);
});

await t("a successful run clears the model's cooldown (unchanged behaviour)", () => {
  recordModelResult("recovered-model:free", 403);
  assert.ok(modelHealth("recovered-model:free"), "should start on cooldown");
  recordModelResult("recovered-model:free", 200);
  assert.equal(modelHealth("recovered-model:free"), null, "200 should clear the cooldown");
});

// --- retry-loop bound: hard rejections get more headroom than 429 --------

await t("isHardRejection recognises 403 and 404, not 429 or network", () => {
  assert.equal(isHardRejection(403), true);
  assert.equal(isHardRejection(404), true);
  assert.equal(isHardRejection(429), false);
  assert.equal(isHardRejection(500), false);
  assert.equal(isHardRejection("network"), false);
});

await t("after a 403, the loop is allowed one more substitution", () => {
  // The bug: previous single-retry rule tried one alternate, got the same
  // 403, and gave up. With MAX substitutions, the second 403 (substitutionsDone=1)
  // must STILL allow another switch.
  assert.equal(shouldRetryFreeFallback(403, 0), true);
  assert.equal(shouldRetryFreeFallback(403, 1), true);
});

await t("two consecutive hard rejections still reach a third candidate", () => {
  // Walk the full sequence that killed the previous fix: inkling 403s,
  // retry inkling-small, also 403s, then inkling-2 (third in catalogue)
  // must still be tried.
  assert.equal(shouldRetryFreeFallback(403, 0), true, "first 403: should switch");
  assert.equal(shouldRetryFreeFallback(403, 1), true, "second 403: should still switch (this was the bug)");
  assert.equal(shouldRetryFreeFallback(403, 2), false, "third 403 attempt: stop (cap reached)");
  // The total distinct attempts is therefore 1 (initial) + 2 (substitutions) = 3.
  // That is exactly MAX_FREE_FALLBACK_SUBSTITUTIONS + 1.
  assert.equal(MAX_FREE_FALLBACK_SUBSTITUTIONS, 2);
});

await t("429 still gets exactly one substitution, never more", () => {
  // The original 'deliberately only once' rule for transient failures must
  // still hold -- hammering a rate-limited endpoint to find out when it
  // recovers is the exact behaviour the rule was written against.
  assert.equal(shouldRetryFreeFallback(429, 0), true, "first 429: should switch");
  assert.equal(shouldRetryFreeFallback(429, 1), false, "second 429 attempt: stop");
  assert.equal(shouldRetryFreeFallback(429, 2), false, "further 429 attempts: still stop");
});

await t("network failures get exactly one substitution, never more", () => {
  // Same reasoning as 429: a network blip is not fixed by trying a
  // different model, and the original design's single-retry applies.
  assert.equal(shouldRetryFreeFallback("network", 0), true);
  assert.equal(shouldRetryFreeFallback("network", 1), false);
  assert.equal(shouldRetryFreeFallback("network", 2), false);
});

await t("the retry cap is enforced regardless of failure class", () => {
  // Even if the model keeps 403'ing forever, the loop stops at the cap --
  // it is a hard bound, not a soft preference. This is what keeps the loop
  // from turning into a free-tier hammer.
  assert.equal(shouldRetryFreeFallback(403, MAX_FREE_FALLBACK_SUBSTITUTIONS), false);
  assert.equal(shouldRetryFreeFallback(429, MAX_FREE_FALLBACK_SUBSTITUTIONS), false);
  assert.equal(shouldRetryFreeFallback("network", MAX_FREE_FALLBACK_SUBSTITUTIONS), false);
});

// --- pickNextFreeFallback: never re-tries an id the loop already failed --

await t("pickNextFreeFallback excludes ids the loop has already failed against", () => {
  const models = [
    { id: "a:free", contextLength: 100, tools: true, reasoning: false },
    { id: "b:free", contextLength: 200, tools: true, reasoning: false },
    { id: "c:free", contextLength: 300, tools: true, reasoning: false },
  ];
  // With an empty failed list, the first eligible id is the first one in the
  // input array that is also not on cooldown (pickFreeModel's contract).
  const first = pickNextFreeFallback(models, [], "k");
  assert.ok(first, "should pick something");
  // Excluding the first and second leaves only the third one.
  const third = pickNextFreeFallback(models, [first.id, "b:free"], "k");
  assert.notEqual(third?.id, first.id, "must not re-pick a previously failed id");
  assert.notEqual(third?.id, "b:free", "must not re-pick a previously failed id");
  assert.ok(third, "should still have a candidate left");
  // Excluding every id leaves nothing.
  const none = pickNextFreeFallback(models, ["a:free", "b:free", "c:free"], "k");
  assert.equal(none, null);
});

await t("pickNextFreeFallback honours the account cap (returns null when capped)", () => {
  // Pin the existing pickFreeModel / accountLimitActive contract so the
  // loop helper does not silently bypass it. Without this guard, a single
  // cached cap would no longer refuse every free model -- the loop would
  // burn N requests against a wall that was never about any of them.
  recordModelResult("capped-1:free", 429, ACCOUNT_CAP_ERROR, "cap-key");
  assert.ok(accountLimitActive("cap-key"));
  const models = [
    { id: "x:free", contextLength: 100, tools: true, reasoning: false },
    { id: "y:free", contextLength: 100, tools: true, reasoning: false },
  ];
  assert.equal(pickNextFreeFallback(models, [], "cap-key"), null);
});

await t("the on-disk cache shape is preserved by 403/404 (no schema drift)", () => {
  // Defensive: a future change to recordModelResult must not silently break
  // the cache file the user already has. Read it back and confirm the
  // pre-existing shape (fetchedAt, models, health, optional accountLimit*)
  // is intact.
  const raw = JSON.parse(readFileSync(cooldownFile, "utf8"));
  assert.equal(typeof raw.fetchedAt, "number");
  assert.ok(Array.isArray(raw.models));
  assert.equal(typeof raw.health, "object");
  for (const v of Object.values(raw.health)) {
    assert.equal(typeof v.until, "number");
    assert.equal(typeof v.reason, "string");
    assert.ok(v.kind === "rate-limited" || v.kind === "dead");
  }
});

rmSync(fakeHome, { recursive: true, force: true });

console.log(`free-models: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
