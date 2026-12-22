/** Number formatting for the messages of validate() and fix(). */

/** Up to 6 decimals, trailing zeros dropped: 101.45, -0.553101. */
export function fmt(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const s = (Math.round(v * 1e6) / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

/** "101.4512, 0.5531" (longitude, latitude). */
export const at = (x: number, y: number) => `${fmt(x)}, ${fmt(y)}`;

/** 12,345 */
export const count = (n: number) => n.toLocaleString("en-US");

/** "1 point", "3 points" */
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

/** "23.72 ha", "0.0525 ha" */
export const ha = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 4 : 2 })} ha`;

/** "polygon 2" → "Polygon 2" */
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
