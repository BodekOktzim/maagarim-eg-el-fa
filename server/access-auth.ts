import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { promisify } from "node:util";
import { parse as parseCookie } from "cookie";
import type { Pool, QueryResult } from "pg";

const scrypt = promisify(scryptCallback);
const ACCESS_COOKIE = "__Host-maagarim_access";
const ADMIN_COOKIE = "__Host-maagarim_admin";
const ACCESS_SESSION_TTL_SECONDS = 60 * 60 * 2;
const SESSION_TTL_SECONDS = 60 * 30;
const ADMIN_TTL_SECONDS = 60 * 60 * 8;

type AccessRecord = { id: string; code_hash: string; label: string | null; validity_kind: string; validity_seconds: string | number | null; status: string; expires_at?: Date | null; max_searches?: string | number | null; search_count?: string | number; bound_user_id?: string | null };
type SessionRecord = { id: string; access_code_id: string; expires_at: Date | null; revoked_at: Date | null; code_status: string };
type AdminRecord = { id: string; email: string; password_hash: string; status: string; user_id?: string | null };

export function hashToken(token: string) { return createHash("sha256").update(token).digest("hex"); }
export function hashSearchDetails(value: string) { return hashToken(value.trim()); }
function decodeSearchDetails(value: string) { try { return decodeURIComponent(value); } catch { return value; } }
export function createSearchTicket(input: { searchId: string; principalId: string; sessionId: string; queryHash: string; expiresAt: string }) {
  const payload = Buffer.from(JSON.stringify(input), "utf8").toString("base64url");
  const signature = createHmac("sha256", encryptionKey()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}
export function verifySearchTicket(ticket: string) {
  const [payload, signature] = ticket.split(".");
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", encryptionKey()).update(payload).digest("base64url");
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) return null;
  try { return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { searchId: string; principalId: string; sessionId: string; queryHash: string; expiresAt: string }; } catch { return null; }
}
export function requestIp(req: Request) { return String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim().slice(0, 200); }
export function userAgent(req: Request) { return String(req.headers["user-agent"] ?? "").slice(0, 1000); }
function cookieOptions(maxAgeSeconds?: number) { return { httpOnly: true, secure: true, sameSite: "none" as const, path: "/", ...(maxAgeSeconds == null ? {} : { maxAge: maxAgeSeconds * 1000 }) }; }
function clearCookie(res: Response, name: string) { res.clearCookie(name, cookieOptions(0)); }
function setCookie(res: Response, name: string, value: string, maxAge?: number) { res.cookie(name, value, cookieOptions(maxAge)); }

export async function hashSecret(value: string) {
  const salt = randomBytes(16);
  const digest = await scrypt(value, salt, 64) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}
export async function verifySecret(value: string, encoded: string) {
  const [, saltText, digestText] = encoded.split("$");
  if (!saltText || !digestText) return false;
  try {
    const actual = await scrypt(value, Buffer.from(saltText, "base64url"), 64) as Buffer;
    const expected = Buffer.from(digestText, "base64url");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}
function generateAccessCode() { return Array.from({ length: 3 }, () => randomBytes(3).toString("hex").toUpperCase()).join("-"); }
function getCookie(req: Request, name: string) { return parseCookie(req.headers.cookie ?? "")[name]; }
function isProduction() { return process.env.NODE_ENV === "production"; }
function encryptionKey() {
  const configured = process.env.ACCESS_SECRET_KEY?.trim() || process.env.JWT_SECRET?.trim();
  if (!configured) throw new Error("ACCESS_SECRET_KEY is not configured");
  return createHash("sha256").update(configured).digest();
}
export function encryptSecret(secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `v1$${iv.toString("base64url")}$${cipher.getAuthTag().toString("base64url")}$${encrypted.toString("base64url")}`;
}
export function decryptSecret(encoded: string) {
  const [, ivText, tagText, dataText] = encoded.split("$");
  if (!ivText || !tagText || !dataText) throw new Error("סיסמה מוצפנת אינה תקינה.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataText, "base64url")), decipher.final()]).toString("utf8");
}

async function logEvent(pool: Pool, eventType: string, fields: { accessCodeId?: string; accessSessionId?: string; adminId?: string; ip?: string; userAgent?: string; metadata?: unknown }) {
  await pool.query("INSERT INTO login_events(event_type, access_code_id, access_session_id, admin_id, ip, user_agent, metadata) VALUES($1,$2,$3,$4,$5,$6,$7)", [eventType, fields.accessCodeId ?? null, fields.accessSessionId ?? null, fields.adminId ?? null, fields.ip ?? null, fields.userAgent ?? null, fields.metadata ?? {}]);
}

export async function migrateAccessControl(pool: Pool) {
  const sql = await (await import("node:fs/promises")).readFile(new URL("../migrations/002_access_control.sql", import.meta.url), "utf8");
  await pool.query(sql);
}

export async function ensureLinkedAdmin(pool: Pool) {
  const user = await pool.query<{ id: string }>("SELECT id FROM user_accounts WHERE lower(username) = 'eliya' AND status = 'active' LIMIT 1");
  if (!user.rows[0]) return { linked: false };
  const existing = await pool.query<{ id: string }>("SELECT id FROM admin_accounts WHERE user_id = $1 LIMIT 1", [user.rows[0].id]);
  if (existing.rows[0]) return { linked: true, userId: user.rows[0].id };
  const email = `linked-${user.rows[0].id}@admin.local`;
  const randomAdminSecretHash = await hashSecret(randomBytes(32).toString("base64url"));
  await pool.query("INSERT INTO admin_accounts(email, password_hash, user_id) VALUES($1,$2,$3) ON CONFLICT (email) DO NOTHING", [email, randomAdminSecretHash, user.rows[0].id]);
  return { linked: true, userId: user.rows[0].id };
}

export async function loginLinkedAdmin(pool: Pool, req: Request, res: Response, userId: string) {
  const result = await pool.query<AdminRecord>("SELECT id, email, password_hash, status, user_id FROM admin_accounts WHERE user_id = $1 AND status = 'active' LIMIT 1", [userId]);
  const admin = result.rows[0];
  if (!admin) return false;
  const token = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO admin_sessions(admin_id, token_hash, expires_at, ip, user_agent) VALUES($1,$2,now() + interval '8 hours',$3,$4)", [admin.id, hashToken(token), requestIp(req), userAgent(req)]);
  await pool.query("UPDATE admin_accounts SET last_login_at = now(), updated_at = now() WHERE id = $1", [admin.id]);
  await logEvent(pool, "admin_login", { adminId: admin.id, ip: requestIp(req), userAgent: userAgent(req), metadata: { success: true, loginMethod: "linked_user" } });
  setCookie(res, ADMIN_COOKIE, token, ADMIN_TTL_SECONDS);
  return true;
}

export async function isLinkedAdmin(pool: Pool, userId: string) {
  const result = await pool.query<{ id: string }>("SELECT id FROM admin_accounts WHERE user_id = $1 AND status = 'active' LIMIT 1", [userId]);
  return Boolean(result.rows[0]);
}

export async function setLinkedAdmin(pool: Pool, userId: string, enabled: boolean) {
  const user = await pool.query<{ id: string; username: string }>("SELECT id, username FROM user_accounts WHERE id = $1 AND status <> 'deleted'", [userId]);
  if (!user.rows[0]) throw new Error("המשתמש לא נמצא.");
  if (enabled) {
    const email = `linked-${userId}@admin.local`;
    const secret = await hashSecret(randomBytes(32).toString("base64url"));
    const existing = await pool.query<{ id: string }>("SELECT id FROM admin_accounts WHERE user_id = $1 LIMIT 1", [userId]);
    if (existing.rows[0]) await pool.query("UPDATE admin_accounts SET status = 'active', updated_at = now() WHERE id = $1", [existing.rows[0].id]);
    else await pool.query("INSERT INTO admin_accounts(email, password_hash, user_id) VALUES($1,$2,$3)", [email, secret, userId]);
  } else {
    await pool.query("UPDATE admin_accounts SET status = 'revoked', updated_at = now() WHERE user_id = $1", [userId]);
    await pool.query("UPDATE admin_sessions SET revoked_at = now() WHERE admin_id IN (SELECT id FROM admin_accounts WHERE user_id = $1) AND revoked_at IS NULL", [userId]);
  }
  return { success: true, username: user.rows[0].username, isAdmin: enabled };
}

export async function loginWithAccessCode(pool: Pool, req: Request, res: Response, input: { password: string }) {
  const ip = requestIp(req);
  const candidates = await pool.query<AccessRecord>("SELECT id, code_hash, label, validity_kind, validity_seconds, status, expires_at, max_searches, search_count, bound_user_id FROM access_codes WHERE status = 'active' AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now())");
  let matched: AccessRecord | undefined;
  for (const candidate of candidates.rows) if (await verifySecret(input.password, candidate.code_hash)) { matched = candidate; break; }
  if (!matched) { await logEvent(pool, "login_failed", { ip, userAgent: userAgent(req), metadata: { reason: "invalid" } }); throw new Error("סיסמת הגישה שגויה."); }
  if (matched.bound_user_id) throw new Error("הקוד הזה מקושר למשתמש מסוים. יש להתחבר דרך מצב משתמש וסיסמה.");
  const expiresAt = matched.expires_at ?? (matched.validity_kind === "fixed" && matched.validity_seconds ? new Date(Date.now() + Number(matched.validity_seconds) * 1000) : new Date(Date.now() + ACCESS_SESSION_TTL_SECONDS * 1000));
  const sessionLifetimeSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
  const token = randomBytes(32).toString("base64url");
  const session = await pool.query<{ id: string }>("INSERT INTO access_sessions(access_code_id, token_hash, expires_at, ip, user_agent) VALUES($1,$2,$3,$4,$5) RETURNING id", [matched.id, hashToken(token), expiresAt, ip, userAgent(req)]);
  await pool.query("UPDATE access_codes SET use_count = use_count + 1, login_count = login_count + 1, first_used_at = COALESCE(first_used_at, now()), last_used_at = now(), updated_at = now() WHERE id = $1", [matched.id]);
  await logEvent(pool, "login_success", { accessCodeId: matched.id, accessSessionId: session.rows[0].id, ip, userAgent: userAgent(req) });
  setCookie(res, ACCESS_COOKIE, token, sessionLifetimeSeconds);
  return { expiresAt: expiresAt.toISOString(), label: matched.label, maxSearches: matched.max_searches == null ? null : Number(matched.max_searches), searchCount: Number(matched.search_count ?? 0), remaining: matched.max_searches == null ? null : Math.max(0, Number(matched.max_searches) - Number(matched.search_count ?? 0)) };
}

export async function consumeAccessSearch(pool: Pool, req: Request) {
  const session = await getAccessSession(pool, req);
  if (!session) throw new Error("נדרשת סיסמת גישה.");
  const searchId = String(req.headers["x-maagarim-search-id"] ?? "").trim();
  if (!searchId || searchId.length > 160) throw new Error("מזהה חיפוש אינו תקין.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const details = decodeSearchDetails(String(req.headers["x-maagarim-search-details"] ?? "").trim());
    if (!details || details.length > 1000) throw new Error("פרטי חיפוש אינם תקינים.");
    const queryHash = hashSearchDetails(details);
    const existing = (await client.query("SELECT access_code_id, session_id, query_hash, expires_at FROM search_consumptions WHERE search_id = $1 FOR UPDATE", [searchId])).rows[0];
    if (existing) {
      if (existing.access_code_id !== session.access_code_id || String(existing.session_id) !== String(session.id) || existing.query_hash !== queryHash || new Date(existing.expires_at).getTime() <= Date.now()) throw new Error("מזהה החיפוש אינו שייך ל־Session או לפרטי החיפוש.");
      await client.query("COMMIT"); return { counted: false, remaining: null, maxSearches: null, expiresAt: existing.expires_at, ticket: createSearchTicket({ searchId, principalId: session.access_code_id, sessionId: session.id, queryHash, expiresAt: new Date(existing.expires_at).toISOString() }) };
    }
    const code = (await client.query("SELECT max_searches, search_count, expires_at FROM access_codes WHERE id = $1 AND status = 'active' AND deleted_at IS NULL FOR UPDATE", [session.access_code_id])).rows[0];
    if (!code) throw new Error("קוד הגישה אינו פעיל.");
    if (code.expires_at && new Date(code.expires_at).getTime() <= Date.now()) throw new Error("קוד הגישה פג תוקף.");
    await client.query("INSERT INTO search_consumptions(search_id, access_code_id, session_id, query_hash) VALUES($1,$2,$3,$4)", [searchId, session.access_code_id, session.id, queryHash]);
    if (code.max_searches != null) {
      const updated = await client.query("UPDATE access_codes SET search_count = search_count + 1, updated_at = now() WHERE id = $1 AND search_count < max_searches RETURNING search_count", [session.access_code_id]);
      if (!updated.rowCount) throw new Error("מכסת החיפושים הסתיימה.");
    }
    await client.query("COMMIT");
    const count = Number(code.search_count) + (code.max_searches != null ? 1 : 0);
    return { counted: true, remaining: code.max_searches == null ? null : Math.max(0, Number(code.max_searches) - count), maxSearches: code.max_searches == null ? null : Number(code.max_searches), expiresAt: code.expires_at ? new Date(code.expires_at).toISOString() : null, ticket: createSearchTicket({ searchId, principalId: session.access_code_id, sessionId: session.id, queryHash, expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() }) };
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}

export async function getAccessSession(pool: Pool, req: Request): Promise<SessionRecord | null> {
  const token = getCookie(req, ACCESS_COOKIE);
  if (!token) return null;
  const result = await pool.query<SessionRecord>("SELECT s.id, s.access_code_id, s.expires_at, s.revoked_at, c.status AS code_status FROM access_sessions s JOIN access_codes c ON c.id = s.access_code_id WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND c.deleted_at IS NULL LIMIT 1", [hashToken(token)]);
  const session = result.rows[0];
  if (!session || session.code_status !== "active" || (session.expires_at && session.expires_at.getTime() <= Date.now())) {
    await pool.query("UPDATE access_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1", [hashToken(token)]);
    return null;
  }
  await pool.query("UPDATE access_sessions SET last_seen_at = now() WHERE id = $1", [session.id]);
  return session;
}

export function requireAccess(pool: Pool) { return async (req: Request, res: Response, next: NextFunction) => { try { const session = await getAccessSession(pool, req); if (!session) { res.status(401).json({ error: "נדרשת סיסמת גישה." }); return; } (req as Request & { accessSession?: SessionRecord }).accessSession = session; next(); } catch (error) { next(error); } }; }

export async function logoutAccess(pool: Pool, req: Request, res: Response) { const token = getCookie(req, ACCESS_COOKIE); if (token) await pool.query("UPDATE access_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", [hashToken(token)]); clearCookie(res, ACCESS_COOKIE); }

export async function createAccessCode(pool: Pool, input: { password?: string; label?: string; validitySeconds?: number | null; expiresAt?: string | null; maxUsers?: number | null; maxSearches?: number | null; boundUserId?: string | null }) { const password = input.password?.trim() || generateAccessCode(); if (password.length < 6 || password.length > 128) throw new Error("סיסמת הגישה חייבת להכיל 6 עד 128 תווים."); if (input.maxUsers != null && (!Number.isInteger(input.maxUsers) || input.maxUsers < 1)) throw new Error("מגבלת המשתמשים אינה תקינה."); if (input.maxSearches != null && (!Number.isInteger(input.maxSearches) || input.maxSearches < 1)) throw new Error("מכסת החיפושים אינה תקינה."); const expiry = input.expiresAt ? new Date(input.expiresAt) : input.validitySeconds != null ? new Date(Date.now() + input.validitySeconds * 1000) : null; if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) throw new Error("תאריך התוקף חייב להיות בעתיד."); const codeHash = await hashSecret(password); const secretCiphertext = encryptSecret(password); const kind = input.validitySeconds == null && !expiry ? "unlimited" : "fixed"; await pool.query("INSERT INTO access_codes(code_hash, secret_ciphertext, label, validity_kind, validity_seconds, expires_at, max_users, max_searches, bound_user_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [codeHash, secretCiphertext, input.label?.trim() || null, kind, input.validitySeconds, expiry, input.maxUsers ?? null, input.maxSearches ?? null, input.boundUserId ?? null]); return { password, validityKind: kind, validitySeconds: input.validitySeconds ?? null, expiresAt: expiry?.toISOString() ?? null, maxUsers: input.maxUsers ?? null, maxSearches: input.maxSearches ?? null, boundUserId: input.boundUserId ?? null }; }

async function getAdmin(pool: Pool, req: Request) { const token = getCookie(req, ADMIN_COOKIE); if (!token) return null; const result = await pool.query<AdminRecord>("SELECT a.id, a.email, a.password_hash, a.status, a.user_id FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_id WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.status = 'active' LIMIT 1", [hashToken(token)]); return result.rows[0] ?? null; }
export function requireAdmin(pool: Pool) { return async (req: Request, res: Response, next: NextFunction) => { try { const admin = await getAdmin(pool, req); if (!admin) { res.status(401).json({ error: "נדרשת התחברות מנהל." }); return; } (req as Request & { admin?: AdminRecord }).admin = admin; next(); } catch (error) { next(error); } }; }
export async function loginAdmin(pool: Pool, req: Request, res: Response, input: { email: string; password: string }) { const result = await pool.query<AdminRecord>("SELECT id, email, password_hash, status, user_id FROM admin_accounts WHERE lower(email) = lower($1) LIMIT 1", [input.email.trim()]); const admin = result.rows[0]; if (!admin || admin.status !== "active" || !(await verifySecret(input.password, admin.password_hash))) { await logEvent(pool, "admin_login", { ip: requestIp(req), userAgent: userAgent(req), metadata: { success: false } }); throw new Error("פרטי מנהל שגויים."); } const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO admin_sessions(admin_id, token_hash, expires_at, ip, user_agent) VALUES($1,$2,now() + interval '8 hours',$3,$4)", [admin.id, hashToken(token), requestIp(req), userAgent(req)]); await pool.query("UPDATE admin_accounts SET last_login_at = now(), updated_at = now() WHERE id = $1", [admin.id]); await logEvent(pool, "admin_login", { adminId: admin.id, ip: requestIp(req), userAgent: userAgent(req), metadata: { success: true } }); setCookie(res, ADMIN_COOKIE, token, ADMIN_TTL_SECONDS); return { email: admin.email }; }
export async function logoutAdmin(pool: Pool, req: Request, res: Response) { const token = getCookie(req, ADMIN_COOKIE); if (token) await pool.query("UPDATE admin_sessions SET revoked_at = now() WHERE token_hash = $1", [hashToken(token)]); clearCookie(res, ADMIN_COOKIE); }
export async function bootstrapAdmin(pool: Pool, input: { bootstrapSecret: string; email: string; password: string }) { const expected = process.env.ADMIN_BOOTSTRAP_SECRET?.trim(); if (!expected || input.bootstrapSecret !== expected) throw new Error("פרטי bootstrap שגויים."); const count = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM admin_accounts"); if (Number(count.rows[0]?.count ?? 0) > 0) throw new Error("Admin כבר הוגדר."); if (input.password.length < 12) throw new Error("סיסמת מנהל חייבת להכיל לפחות 12 תווים."); const result = await pool.query<{ id: string; email: string }>("INSERT INTO admin_accounts(email, password_hash) VALUES($1,$2) RETURNING id, email", [input.email.trim().toLowerCase(), await hashSecret(input.password)]); return result.rows[0]; }

export async function listAccessCodes(pool: Pool) { return (await pool.query("SELECT id, label, validity_kind, validity_seconds, expires_at, bound_user_id, max_users, max_searches, search_count, status, created_at, first_used_at, last_used_at, use_count, login_count, revoked_at, (secret_ciphertext IS NOT NULL) AS has_secret FROM access_codes WHERE deleted_at IS NULL ORDER BY created_at DESC")).rows; }
export async function revealAccessCode(pool: Pool, id: string) { const result = await pool.query<{ secret_ciphertext: string | null }>("SELECT secret_ciphertext FROM access_codes WHERE id = $1 AND deleted_at IS NULL LIMIT 1", [id]); const ciphertext = result.rows[0]?.secret_ciphertext; if (!ciphertext) throw new Error("לסיסמה הישנה אין עותק מוצפן להצגה. יש ליצור סיסמה חדשה."); return decryptSecret(ciphertext); }
export async function revokeAccessCode(pool: Pool, id: string, disconnect: boolean) { await pool.query("UPDATE access_codes SET status = 'revoked', revoked_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]); if (disconnect) await pool.query("UPDATE access_sessions SET revoked_at = now() WHERE access_code_id = $1 AND revoked_at IS NULL", [id]); }
export async function deleteAccessCode(pool: Pool, id: string) { await pool.query("UPDATE access_codes SET status = 'deleted', deleted_at = now(), updated_at = now() WHERE id = $1", [id]); }
export async function accessStats(pool: Pool) { const result = await pool.query("SELECT count(*) FILTER (WHERE status='active' AND deleted_at IS NULL)::int AS active_codes, count(*) FILTER (WHERE status='revoked')::int AS revoked_codes, count(*) FILTER (WHERE status='deleted')::int AS deleted_codes FROM access_codes"); const sessions = await pool.query("SELECT count(*)::int AS active_sessions FROM access_sessions WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())"); const events = await pool.query("SELECT count(*) FILTER (WHERE event_type='login_success')::int AS total_logins, count(*) FILTER (WHERE event_type='login_success' AND created_at >= current_date)::int AS today_logins, count(*) FILTER (WHERE event_type='login_failed')::int AS failed_logins FROM login_events"); return { ...result.rows[0], ...sessions.rows[0], ...events.rows[0] }; }
export async function resetOperationalData(pool: Pool) { const client = await pool.connect(); try { await client.query("BEGIN"); await client.query("DELETE FROM search_consumptions"); await client.query("DELETE FROM login_events"); await client.query("DELETE FROM admin_audit_logs"); await client.query("UPDATE access_sessions SET revoked_at = now() WHERE revoked_at IS NULL"); await client.query("UPDATE user_sessions SET revoked_at = now() WHERE revoked_at IS NULL"); await client.query("UPDATE admin_sessions SET revoked_at = now() WHERE revoked_at IS NULL"); await client.query("COMMIT"); return { success: true }; } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); } }
export async function resetAllData(pool: Pool) { const client = await pool.connect(); try { await client.query("BEGIN"); await client.query("DELETE FROM search_consumptions"); await client.query("DELETE FROM login_events"); await client.query("DELETE FROM admin_audit_logs"); await client.query("DELETE FROM admin_sessions"); await client.query("DELETE FROM access_sessions"); await client.query("DELETE FROM user_sessions"); await client.query("DELETE FROM access_code_user_grants"); await client.query("DELETE FROM access_codes"); await client.query("DELETE FROM admin_accounts"); await client.query("DELETE FROM user_accounts"); await client.query("DELETE FROM site_settings"); await client.query("INSERT INTO site_settings(setting_key, setting_value) VALUES ('access_mode','public'),('turnstile_enabled','false'),('remember_login_enabled','false'),('registration_enabled','false')"); await client.query("COMMIT"); return { success: true, bootstrapRequired: true }; } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); } }
export async function resetAccessStats(pool: Pool) { return resetOperationalData(pool); }
export { ACCESS_COOKIE, ADMIN_COOKIE };
