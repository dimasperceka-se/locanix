import { sweepQrisPayments } from "./billing";
import { qrisConfigured, qrisMock } from "./qris";

declare global {
  var _locanixQrisSweeper: { startedAt: number } | undefined;
}

/**
 * Checks QRIS payments in the background, so a payment counts even when nobody keeps
 * the payment page open and no webhook arrives. billing.ts decides which checks are
 * due (about once a minute per code that can be paid); this only wakes it up.
 */
export function startQrisSweeper() {
  if (globalThis._locanixQrisSweeper || !qrisConfigured() || process.env.NEXT_PHASE === "phase-production-build") return;
  globalThis._locanixQrisSweeper = { startedAt: Date.now() };
  const test = Number(process.env.QRIS_TEST_SWEEP_MS);
  const every = qrisMock() && Number.isFinite(test) && test >= 500 ? test : 30_000;
  let running = false;
  let lastError = "";
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sweepQrisPayments();
      lastError = "";
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      // Say it once, not every 30 seconds (e.g. payments not configured).
      if (message !== lastError) console.error("[qris] background checks failed:", message);
      lastError = message;
    } finally {
      running = false;
    }
  }, every);
  timer.unref?.();
}
