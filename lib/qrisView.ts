/** The QRIS payment page's data (lib/server/billing.ts → qrisPaymentView). Safe for the browser. */
export type QrisView = {
  id: string;
  plan: "payg" | "regular" | "pro" | "enterprise";
  /** What the payment is for, e.g. "Regular plan · one month · 100 ha". */
  title: string;
  status: "creating" | "pending" | "paid" | "expired";
  /** Enterprise: whether the paid offer has been applied to the plan yet. */
  activated: boolean;
  amount: number;
  invoiceId: string | null;
  /** The merchant name inside the QR code. */
  merchant: string;
  nmid: string;
  expiresAt: number | null;
  /** The server's clock, so the countdown doesn't depend on the device's clock. */
  serverNow: number;
  /** When "I have paid, check now" can ask QRIS again. */
  checkAgainAt: number;
  /** The QR code as a PNG data URL (only when asked for, while it can be paid). */
  image?: string;
  paidAt: number | null;
  /** Where to go once paid. */
  next: string;
  sandbox: boolean;
  /** The local mock's payment page (development and tests only). */
  testPayUrl: string | null;
};
