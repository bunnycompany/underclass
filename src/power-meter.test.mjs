// Power-meter regression: ioreg parsing (including the unsigned-64-bit
// amperage trap), trapezoid Wh integration, and — the load-bearing property —
// that an AC-powered or unreadable run reports NOTHING rather than an
// estimate. No sudo, no real ioreg, no model.
//   node packages/under/src/power-meter.test.mjs   (needs `npm run build` first)
import { strict as assert } from "node:assert";
import { parseIoregSample, summarizePower, renderPowerLine, startPowerMeter } from "../dist/power-meter.js";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ok   ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`  FAIL ${name}\n       ${err && err.message}`);
  }
}

const ioreg = ({ external, voltage, amperage }) =>
  `  |   "ExternalConnected" = ${external ? "Yes" : "No"}\n` +
  `  |   "Voltage" = ${voltage}\n` +
  `  |   "InstantAmperage" = ${amperage}\n` +
  `  |   "IsCharging" = ${external ? "Yes" : "No"}\n`;

await test("discharging on battery parses to real watts (V*A)", () => {
  // 11.5 V, drawing 2 A -> 23 W. ioreg reports mV / mA, discharge negative.
  const s = parseIoregSample(ioreg({ external: false, voltage: 11500, amperage: -2000 }), 1000);
  assert.equal(s.watts, 23);
});

await test("the unsigned-64-bit amperage encoding still reads as discharge", () => {
  // Some macOS versions print InstantAmperage as unsigned 64-bit: -2000 shows
  // as 2^64 - 2000. Misreading that as positive would silently classify every
  // discharge sample as 'charging' and the meter would never report anything.
  const wrapped = (2n ** 64n - 2000n).toString();
  const s = parseIoregSample(ioreg({ external: false, voltage: 11500, amperage: wrapped }), 1000);
  assert.equal(s.watts, 23);
});

await test("plugged in -> unmeasurable, NOT a number", () => {
  const s = parseIoregSample(ioreg({ external: true, voltage: 3915, amperage: 4739 }), 1000);
  assert.equal(s.watts, null);
});

await test("garbage/empty ioreg output -> unmeasurable, not a crash", () => {
  assert.equal(parseIoregSample("", 1000).watts, null);
  assert.equal(parseIoregSample("no battery here", 1000).watts, null);
});

await test("summarize: all-AC run yields null avg and null Wh", () => {
  const s = summarizePower([
    { ts: 0, watts: null },
    { ts: 30000, watts: null },
  ]);
  assert.equal(s.avgWatts, null);
  assert.equal(s.wattHours, null);
  assert.equal(s.unmeasurableSamples, 2);
});

await test("summarize: trapezoid Wh over discharge samples", () => {
  // 20 W steady for exactly one hour -> 20 Wh; avg 20 W.
  const hour = 3_600_000;
  const s = summarizePower([
    { ts: 0, watts: 20 },
    { ts: hour / 2, watts: 20 },
    { ts: hour, watts: 20 },
  ]);
  assert.equal(s.avgWatts, 20);
  assert.ok(Math.abs(s.wattHours - 20) < 1e-9, `expected 20 Wh, got ${s.wattHours}`);
});

await test("summarize: a single discharge sample reports avg but refuses Wh", () => {
  const s = summarizePower([{ ts: 0, watts: 15 }]);
  assert.equal(s.avgWatts, 15);
  assert.equal(s.wattHours, null, "one instant has no span to integrate");
});

await test("renderPowerLine: no discharge samples -> null (print nothing, never estimate)", () => {
  assert.equal(renderPowerLine(summarizePower([{ ts: 0, watts: null }])), null);
  assert.equal(renderPowerLine(summarizePower([])), null);
});

await test("renderPowerLine: mixed AC/battery run says the number is partial", () => {
  const line = renderPowerLine(
    summarizePower([
      { ts: 0, watts: 18 },
      { ts: 60000, watts: 22 },
      { ts: 120000, watts: null },
    ]),
  );
  assert.ok(/20\.0 W avg/.test(line), line);
  assert.ok(/battery-powered portion only/.test(line), "a partial measurement must say so");
});

await test("startPowerMeter with an injected sampler produces a summary and stops cleanly", async () => {
  // Only meaningful on darwin (the meter is a deliberate no-op elsewhere).
  if (process.platform !== "darwin") return;
  const meter = startPowerMeter(1_000_000, async () => ioreg({ external: false, voltage: 10000, amperage: -1500 }));
  await new Promise((r) => setTimeout(r, 50)); // let the immediate first sample land
  const summary = await meter.stop();
  assert.ok(summary.dischargeSamples >= 1, `expected at least the initial sample, got ${summary.dischargeSamples}`);
  assert.equal(summary.avgWatts, 15);
});

console.log(`\n${results.filter(([ok]) => ok).length}/${results.length} passed`);
process.exit(results.some(([ok]) => !ok) ? 1 : 0);
