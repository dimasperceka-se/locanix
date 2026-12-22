/**
 * Runs once when the Next.js server starts, never during `next build`:
 * - the enterprise worker checks uploaded datasets and analyzes them in the
 *   background (lib/server/enterprise/worker.ts), with DATABASE_URL set;
 * - the QRIS sweeper checks unpaid QRIS codes, so payments count even without the
 *   payment page or a webhook (lib/server/qrisSweeper.ts), with QRIS configured.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startEnterpriseWorker } = await import("./lib/server/enterprise/worker");
    startEnterpriseWorker();
    const { startQrisSweeper } = await import("./lib/server/qrisSweeper");
    startQrisSweeper();
  }
}
