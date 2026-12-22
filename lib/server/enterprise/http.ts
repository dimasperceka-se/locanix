import { getSession, type SessionData } from "../session";
import { sameOrigin } from "../http";
import { findById } from "../userStore";
import { isAdmin } from "./plans";
import { EnterpriseError, errorText, hasDatabase } from "./store";

/** JSON error for the enterprise routes: known errors keep their message and status. */
export function failure(e: unknown): Response {
  if (e instanceof EnterpriseError) return Response.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status });
  console.error("[enterprise]", errorText(e));
  return Response.json({ error: "Something went wrong on our side. Please try again." }, { status: 500 });
}

/** The signed-in user; state-changing requests must also come from this site. */
export async function requireSession(req: Request, changes = false): Promise<SessionData> {
  if (changes && !sameOrigin(req)) throw new EnterpriseError("Invalid origin.", 403);
  const session = await getSession();
  if (!session) throw new EnterpriseError("Please sign in.", 401);
  return session;
}

/** Administrators only (ADMIN_EMAILS), with the database that holds plans and offers. */
export async function requireAdmin(req: Request, changes = false) {
  const session = await requireSession(req, changes);
  const user = await findById(session.uid);
  if (!user || !isAdmin(user.email)) throw new EnterpriseError("Administrators only.", 403);
  if (!hasDatabase()) throw new EnterpriseError("Enterprise plans need the database (DATABASE_URL).", 503, "no_database");
  return user;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > 64 * 1024) throw new EnterpriseError("Request too large.", 413);
  try {
    const body = text ? JSON.parse(text) : {};
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    throw new EnterpriseError("Invalid request body.");
  }
}

/** Reads a raw body, refusing more than `max` bytes without buffering them. */
export async function readLimited(req: Request, max: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new EnterpriseError("This piece of the upload is too large.", 413);
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new EnterpriseError("This piece of the upload is too large.", 413);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
