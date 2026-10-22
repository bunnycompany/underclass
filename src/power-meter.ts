/**
 * Measured (never estimated) power draw over a long run.
 *
 * The honest measurement surface on macOS without sudo is the battery:
 * `ioreg -rn AppleSmartBattery` exposes Voltage (mV) and InstantAmperage
 * (mA, negative while discharging), so watts drawn FROM THE BATTERY are
 * directly computable while unplugged. On AC power the same registers
 * describe the charger topping the battery up — they say nothing about
 * wall draw — and the tool that does know (`powermetrics`) is sudo-gated.
 *
 * So the contract here is the one the root CLAUDE.md's measurement section
 * demands: report a number only when the operation measured is the
 * operation claimed. Discharging samples → real average watts and Wh over
 * the sampled span. Plugged in (or non-macOS, or ioreg failing) → say so
 * and print nothing that looks like a measurement.
 */
import { execFile } from "node:child_process";

export interface PowerSample {
  /** Milliseconds since epoch when the sample was taken. */
  ts: number;
  /** Instantaneous watts drawn from the battery; null when not discharging. */
  watts: number | null;
}

export interface PowerSummary {
  /** Samples that were real battery-discharge measurements. */
  dischargeSamples: number;
  /** Samples where the machine was on AC (or unreadable) — not measurable. */
  unmeasurableSamples: number;
  /** Mean measured watts across discharge samples; null when there were none. */
  avgWatts: number | null;
  /**
   * Energy in watt-hours, integrated over the discharge samples only
   * (trapezoid over their timestamps). A run that was plugged in for half
   * its span reports the battery half only, and says so.
   */
  wattHours: number | null;
}

/** Parse one `ioreg -rn AppleSmartBattery` dump into an instantaneous sample. */
export function parseIoregSample(text: string, ts: number): PowerSample {
  const raw = (key: string): string | undefined => new RegExp(`"${key}" = (-?\\d+)`).exec(text)?.[1];
  const external = /"ExternalConnected" = Yes/.test(text);
  const voltageMv = raw("Voltage") !== undefined ? Number(raw("Voltage")) : undefined;
  // InstantAmperage is a 64-bit register that ioreg prints unsigned on some
  // OS versions; values near 2^64 are small negative numbers (discharge).
  // The wrap MUST happen in BigInt: 2^64 − 2000 is not representable as a
  // double, so Number-then-subtract lands on the wrong milliamps (caught by
  // this module's own test — 23.552 W where 23 W was true).
  const amperageStr = raw("InstantAmperage") ?? raw("Amperage");
  let amperageMa: number | undefined;
  if (amperageStr !== undefined) {
    let big = BigInt(amperageStr);
    if (big > 2n ** 62n) big -= 2n ** 64n;
    amperageMa = Number(big);
  }
  if (external || voltageMv === undefined || amperageMa === undefined || amperageMa >= 0) {
    return { ts, watts: null };
  }
  return { ts, watts: (voltageMv / 1000) * (Math.abs(amperageMa) / 1000) };
}

export function summarizePower(samples: PowerSample[]): PowerSummary {
  const discharge = samples.filter((s) => s.watts !== null) as Array<{ ts: number; watts: number }>;
  const unmeasurable = samples.length - discharge.length;
  if (discharge.length === 0) {
    return { dischargeSamples: 0, unmeasurableSamples: unmeasurable, avgWatts: null, wattHours: null };
  }
  const avg = discharge.reduce((a, s) => a + s.watts, 0) / discharge.length;
  let wh = 0;
  for (let i = 1; i < discharge.length; i++) {
    const dtHours = (discharge[i]!.ts - discharge[i - 1]!.ts) / 3_600_000;
    wh += ((discharge[i]!.watts + discharge[i - 1]!.watts) / 2) * dtHours;
  }
  return {
    dischargeSamples: discharge.length,
    unmeasurableSamples: unmeasurable,
    avgWatts: avg,
    // A single discharge sample has no span to integrate — Wh stays null
    // rather than pretending one instant was the whole run.
    wattHours: discharge.length >= 2 ? wh : null,
  };
}

/** One human line for the end-of-run report, or null when nothing prints honestly. */
export function renderPowerLine(s: PowerSummary): string | null {
  if (s.dischargeSamples === 0) {
    // No measurement happened; saying nothing beats a fabricated estimate.
    // (AC wall-draw needs sudo powermetrics, which a CLI must not demand.)
    return null;
  }
  const avg = s.avgWatts!.toFixed(1);
  const wh = s.wattHours !== null ? `, ~${s.wattHours.toFixed(1)} Wh from battery` : "";
  const partial = s.unmeasurableSamples > 0 ? " (battery-powered portion only — AC draw is not measurable without sudo)" : "";
  return `power: ~${avg} W avg over ${s.dischargeSamples} samples${wh}${partial}`;
}

function ioregSample(): Promise<string> {
  return new Promise((resolve) => {
    execFile("ioreg", ["-rn", "AppleSmartBattery"], { timeout: 5_000 }, (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
}

/**
 * Start sampling; returns a stop() that yields the summary. Never throws, never
 * keeps the process alive (timer is unref'd), costs one short-lived ioreg
 * process per interval. Non-macOS → every sample is unmeasurable, the report
 * line stays silent, and nothing else changes.
 */
export function startPowerMeter(intervalMs = 30_000, sample: () => Promise<string> = ioregSample): {
  stop(): Promise<PowerSummary>;
} {
  const samples: PowerSample[] = [];
  let stopped = false;
  const take = async () => {
    if (stopped || process.platform !== "darwin") return;
    const text = await sample();
    if (!stopped) samples.push(parseIoregSample(text, Date.now()));
  };
  void take();
  const timer = setInterval(() => void take(), intervalMs);
  timer.unref();
  return {
    async stop(): Promise<PowerSummary> {
      stopped = true;
      clearInterval(timer);
      return summarizePower(samples);
    },
  };
}
