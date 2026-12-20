import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { registerStorageProxy } from "./storageProxy";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { rateLimit } from "../rate-limit";
import { completeUpload, getUpload, initUpload, removeUpload, writeChunk } from "../upload";
import { isPCloudConfigured, uploadFileToPCloud } from "../pcloud";
import { enqueueImport, importJobStatus } from "../../workers/queues";
import { requireUploadAccessCode } from "../upload-access";
import { searchPublicPhone } from "../web-phone-search";
import { accessStats, bootstrapAdmin, createAccessCode, decryptSecret, getAccessSession, hashSecret, loginAdmin, loginWithAccessCode, logoutAccess, logoutAdmin, listAccessCodes, migrateAccessControl, requireAccess, requireAdmin, revokeAccessCode, deleteAccessCode, revealAccessCode, resetAccessStats, resetOperationalData, resetAllData, setLinkedAdmin, consumeAccessSearch, hashSearchDetails, verifySearchTicket } from "../access-auth";
import { activateAccessCode, consumeSearch, getUserAccess, loginUser, logoutUser, registerUser, createManagedUser, listUsers, setUserStatus, deleteUser, revokeUserSessions, resetUserPassword, revealUserPassword } from "../user-auth";
import { requireUser, requireUserSearch } from "../linked-account-auth";
import { getSiteSettings, updateSiteSettings, type AccessMode } from "../site-settings";
import { askAdminAssistant, type AssistantMessage } from "../admin-assistant";
import { isLinkedAdmin } from "../access-auth";
import { allowedWebOrigin, clampByteRange, rangeTotalBytes, setRangeResponseHeaders, setWebCors } from "./web-cors";

let settingsPool: import("pg").Pool | null = null;
async function fetchRangeWithRetry(target: URL, start: number, end: number) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(target, { headers: { Range: `bytes=${start}-${end}` } });
      if (![502, 503, 504].includes(response.status) || attempt === 2) return response;
    } catch (error) {
      lastError = error;
      if (attempt === 2) throw lastError;
    }
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error("בקשת טווח upstream נכשלה.");
}
const requireSearchAuthorization = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  try {
    if (!settingsPool) return next();
    const mode = (await getSiteSettings(settingsPool)).accessMode;
    if (mode === "public") return next();
    if (mode === "access_code") return requireAccess(settingsPool)(req, res, next);
    return requireUser(settingsPool)(req, res, next);
  } catch (error) { next(error); }
};

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.get("/", (_req, res) => { res.status(200).json({ ok: true, service: "maagarim-web-search-api" }); });
  app.get("/healthz", (_req, res) => { res.status(200).json({ ok: true, commit: process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || "unknown" }); });
  app.get("/api/public-config", async (req, res) => {
    setWebCors(req, res);
    res.setHeader("Cache-Control", "no-store");
    const settings = settingsPool ? await getSiteSettings(settingsPool) : { accessMode: "public" as const, registrationEnabled: false };
    res.json(settings);
  });
  const accessPool = process.env.POSTGRES_URL || process.env.DATABASE_URL ? (await import("../postgres")).PostgresRepository : null;
  const persisted = accessPool ? new accessPool() : null;
  settingsPool = persisted?.pool ?? null;
  if (persisted) { await persisted.migrate(); await migrateAccessControl(persisted.pool); const fs = await import("node:fs/promises"); for (const migration of ["003_user_accounts.sql", "004_site_settings.sql", "005_cleanup_obsolete_site_setting.sql", "005_search_consumptions.sql", "006_shared_code_quota_and_binding.sql", "007_admin_roles_and_legacy_compat.sql"]) { await persisted.pool.query(await fs.readFile(new URL(`../migrations/${migration}`, import.meta.url), "utf8")); } }
	  // Search ranges are already protected by the session and signed search
	  // ticket below. They can legitimately arrive in large parallel batches,
	  // so do not let the general API limiter turn them into browser CORS errors.
	  app.use("/api", rateLimit({ windowMs: 60_000, max: 120, skip: (req) => req.method === "OPTIONS" || req.path === "/protected-range" || req.path.startsWith("/uploads/") }));
  if (persisted) {
    const pool = persisted.pool;
    const siteSettings = () => getSiteSettings(pool);
    app.use(["/api/access", "/api/account", "/api/admin", "/api/protected-range"], (req, res, next) => {
      setWebCors(req, res);
      if (req.method === "OPTIONS") { res.status(204).end(); return; }
      next();
    });
    app.post("/api/account/register", async (req, res) => { try { const settings = await siteSettings(); if (!settings.registrationEnabled) throw new Error("הרשמה עצמאית אינה זמינה. בקש מהמנהל ליצור לך משתמש."); res.status(201).json(await registerUser(pool, req, res, { username: String(req.body?.username ?? ""), password: String(req.body?.password ?? "") })); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "ההרשמה נכשלה." }); } });
    app.post("/api/account/login", async (req, res) => { try { const settings = await siteSettings(); res.json(await loginUser(pool, req, res, { username: String(req.body?.username ?? ""), password: String(req.body?.password ?? "") })); } catch (error) { res.status(401).json({ error: error instanceof Error ? error.message : "ההתחברות נכשלה." }); } });
    app.post("/api/account/logout", async (req, res) => { await logoutUser(pool, req, res); res.json({ success: true }); });
    app.get("/api/account/me", async (req, res) => { const state = await getUserAccess(pool, req); res.json({ authenticated: Boolean(state.session), user: state.session ? { id: state.session.user_id, username: state.session.username, isAdmin: await isLinkedAdmin(pool, state.session.user_id) } : null, session: state.session ? { expiresAt: state.session.expires_at } : null, access: state.access ? { label: state.access.label, expiresAt: state.access.expires_at, maxSearches: state.access.max_searches == null ? null : Number(state.access.max_searches), searchCount: Number(state.access.search_count ?? 0) } : null }); });
    app.post("/api/account/access-code", async (req, res) => { try { res.json(await activateAccessCode(pool, req, res, { code: String(req.body?.code ?? "") })); } catch (error) { res.status(401).json({ error: error instanceof Error ? error.message : "הפעלת הקוד נכשלה." }); } });
    app.post("/api/account/consume-search", async (req, res) => { try { res.json(await consumeSearch(pool, req)); } catch (error) { res.status(403).json({ error: error instanceof Error ? error.message : "אין הרשאת חיפוש." }); } });
    app.post("/api/access/login", async (req, res) => { try { res.json(await loginWithAccessCode(pool, req, res, { password: String(req.body?.password ?? "") })); } catch (error) { res.status(401).json({ error: error instanceof Error ? error.message : "הכניסה נכשלה." }); } });
    app.post("/api/access/logout", async (req, res) => { await logoutAccess(pool, req, res); res.json({ success: true }); });
    app.post("/api/access/consume-search", async (req, res) => { try { res.json(await consumeAccessSearch(pool, req)); } catch (error) { res.status(403).json({ error: error instanceof Error ? error.message : "אין הרשאת חיפוש." }); } });
    app.get("/api/access/me", async (req, res) => { const session = await getAccessSession(pool, req); if (!session) return res.json({ authenticated: false, expiresAt: null }); const code = (await pool.query("SELECT expires_at, max_searches, search_count FROM access_codes WHERE id = $1", [session.access_code_id])).rows[0]; res.json({ authenticated: true, expiresAt: session.expires_at?.toISOString() ?? null, codeExpiresAt: code?.expires_at?.toISOString?.() ?? code?.expires_at ?? null, maxSearches: code?.max_searches == null ? null : Number(code.max_searches), searchCount: Number(code?.search_count ?? 0), remaining: code?.max_searches == null ? null : Math.max(0, Number(code.max_searches) - Number(code.search_count ?? 0)) }); });
    app.post("/api/admin/bootstrap", async (req, res) => { try { res.status(201).json(await bootstrapAdmin(pool, { bootstrapSecret: String(req.headers["x-admin-bootstrap-secret"] ?? req.body?.bootstrapSecret ?? ""), email: String(req.body?.email ?? ""), password: String(req.body?.password ?? "") })); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "יצירת מנהל נכשלה." }); } });
    app.post("/api/admin/login", async (req, res) => { try { res.json(await loginAdmin(pool, req, res, { email: String(req.body?.email ?? ""), password: String(req.body?.password ?? "") })); } catch (error) { res.status(401).json({ error: error instanceof Error ? error.message : "התחברות מנהל נכשלה." }); } });
    app.post("/api/admin/logout", async (req, res) => { await logoutAdmin(pool, req, res); res.json({ success: true }); });
    app.get("/api/admin/site-settings", requireAdmin(pool), async (_req, res) => { res.json(await siteSettings()); });
    app.put("/api/admin/site-settings", requireAdmin(pool), async (req, res) => { try { const settings = await updateSiteSettings(pool, { accessMode: req.body?.accessMode as AccessMode, registrationEnabled: Boolean(req.body?.registrationEnabled) }); res.json(settings); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "שמירת הגדרות האתר נכשלה." }); } });
    app.post("/api/admin/assistant", requireAdmin(pool), async (req, res) => { try { const message = String(req.body?.message ?? "").trim(); if (!message || message.length > 8000) return res.status(400).json({ error: "יש להזין הודעה באורך תקין." }); const history = Array.isArray(req.body?.history) ? req.body.history.filter((item: any) => (item?.role === "user" || item?.role === "assistant") && typeof item?.content === "string").slice(-12) as AssistantMessage[] : []; res.json(await askAdminAssistant(message, history)); } catch (error) { res.status(503).json({ error: error instanceof Error ? error.message : "העוזר אינו זמין כרגע." }); } });
    app.post("/api/admin/users", requireAdmin(pool), async (req, res) => { try { res.status(201).json(await createManagedUser(pool, { username: String(req.body?.username ?? ""), password: String(req.body?.password ?? "") })); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "יצירת המשתמש נכשלה." }); } });
    app.get("/api/admin/stats", requireAdmin(pool), async (_req, res) => { res.json(await accessStats(pool)); });
    app.post("/api/admin/stats/reset", requireAdmin(pool), async (_req, res) => { res.json(await resetOperationalData(pool)); });
    app.post("/api/admin/reset-all", requireAdmin(pool), async (_req, res) => { res.json(await resetAllData(pool)); });
    app.get("/api/admin/access-codes", requireAdmin(pool), async (_req, res) => { res.json({ items: await listAccessCodes(pool) }); });
    app.get("/api/admin/users", requireAdmin(pool), async (_req, res) => { res.json({ items: await listUsers(pool) }); });
    app.post("/api/admin/users/:id/sessions/revoke", requireAdmin(pool), async (req, res) => { await revokeUserSessions(pool, req.params.id); res.json({ success: true }); });
    app.post("/api/admin/users/:id/admin", requireAdmin(pool), async (req, res) => { try { res.json(await setLinkedAdmin(pool, req.params.id, Boolean(req.body?.enabled))); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "עדכון הרשאת המנהל נכשל." }); } });
    app.post("/api/admin/users/:id/status", requireAdmin(pool), async (req, res) => { try { const status = String(req.body?.status ?? ""); if (!["active", "blocked", "deleted"].includes(status)) throw new Error("סטטוס לא תקין."); await setUserStatus(pool, req.params.id, status as "active" | "blocked" | "deleted"); res.json({ success: true }); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "עדכון המשתמש נכשל." }); } });
    app.delete("/api/admin/users/:id/delete", requireAdmin(pool), async (req, res) => { try { await deleteUser(pool, req.params.id); res.status(204).end(); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "מחיקת המשתמש נכשלה." }); } });
    app.post("/api/admin/users/:id/password", requireAdmin(pool), async (req, res) => { try { await resetUserPassword(pool, req.params.id, String(req.body?.password ?? "")); res.json({ success: true }); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "איפוס הסיסמה נכשל." }); } });
    app.get("/api/admin/users/:id/password", requireAdmin(pool), async (req, res) => { try { res.json({ password: await revealUserPassword(pool, req.params.id) }); } catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : "הסיסמה אינה זמינה." }); } });
    app.get("/api/admin/access-codes/:id/secret", requireAdmin(pool), async (req, res) => { try { res.json({ password: await revealAccessCode(pool, req.params.id) }); } catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : "הסיסמה אינה זמינה." }); } });
    app.post("/api/admin/access-codes", requireAdmin(pool), async (req, res) => { try { res.status(201).json(await createAccessCode(pool, { password: req.body?.password, label: req.body?.label, validitySeconds: req.body?.validitySeconds == null || req.body.validitySeconds === "" ? null : Number(req.body.validitySeconds), expiresAt: req.body?.expiresAt || null, maxUsers: req.body?.maxUsers == null || req.body.maxUsers === "" ? null : Number(req.body.maxUsers), maxSearches: req.body?.maxSearches == null || req.body.maxSearches === "" ? null : Number(req.body.maxSearches), boundUserId: req.body?.boundUserId ? String(req.body.boundUserId) : null })); } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "יצירת סיסמה נכשלה." }); } });
    app.post("/api/admin/access-codes/:id/revoke", requireAdmin(pool), async (req, res) => { await revokeAccessCode(pool, req.params.id, Boolean(req.body?.disconnect)); res.json({ success: true }); });
    app.delete("/api/admin/access-codes/:id", requireAdmin(pool), async (req, res) => { await deleteAccessCode(pool, req.params.id); res.status(204).end(); });
    app.get("/api/protected-range", requireSearchAuthorization, async (req, res) => {
      const mode = (await siteSettings()).accessMode;
      if (mode !== "public") {
        const ticket = verifySearchTicket(String(req.headers["x-maagarim-search-ticket"] ?? ""));
        const principal = mode === "access_code" ? (req as any).accessSession : (req as any).accountUser;
        const principalColumn = mode === "access_code" ? "access_code_id" : "user_id";
        const principalId = mode === "access_code" ? principal?.access_code_id : principal?.id;
        const sessionId = mode === "access_code" ? principal?.id : principal?.session_id;
        if (!ticket || !principalId || !sessionId || ticket.principalId !== principalId || ticket.sessionId !== sessionId || new Date(ticket.expiresAt).getTime() <= Date.now()) { res.status(403).json({ error: "נדרש חיפוש מאושר." }); return; }
        const approved = await pool.query(`SELECT 1 FROM search_consumptions WHERE search_id = $1 AND ${principalColumn} = $2 AND session_id = $3 AND query_hash = $4 AND expires_at > now() LIMIT 1`, [ticket.searchId, principalId, sessionId, ticket.queryHash]);
        if (!approved.rowCount) { res.status(403).json({ error: "החיפוש אינו מאושר עבור ה־Session הנוכחי." }); return; }
      }
      let target: URL;
      try { target = new URL(String(req.query.url ?? "")); } catch { res.status(400).json({ error: "כתובת נתונים לא תקינה." }); return; }
      if (target.protocol !== "https:" || !["media.githubusercontent.com", "raw.githubusercontent.com"].includes(target.hostname)) { res.status(403).json({ error: "מקור נתונים לא מורשה." }); return; }
      const start = Number(req.query.start); const end = Number(req.query.end);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start > 8_388_608) { res.status(416).json({ error: "טווח נתונים לא תקין." }); return; }
      let requestedStart = start;
      let requestedEnd = end;
      let response = await fetchRangeWithRetry(target, requestedStart, requestedEnd);
      if (response.status === 416) {
        const totalBytes = rangeTotalBytes(response.headers.get("content-range"));
        const safeRange = totalBytes === undefined ? null : clampByteRange(start, end, totalBytes);
        if (safeRange) {
          requestedStart = safeRange.start;
          requestedEnd = safeRange.end;
          response = await fetchRangeWithRetry(target, requestedStart, requestedEnd);
        }
      }
      if (!response.ok) {
        setRangeResponseHeaders(res, response.headers, 0);
        res.status(response.status).end();
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      res.status(response.status === 206 ? 206 : 200).setHeader("Content-Type", response.headers.get("content-type") ?? "application/octet-stream");
      setRangeResponseHeaders(res, response.headers, body.byteLength);
      res.setHeader("Cache-Control", "private, max-age=300");
      res.send(body);
    });
  } else {
    app.all(["/api/access/*", "/api/admin/*", "/api/protected-range"], (_req, res) => res.status(503).json({ error: "מערכת ההרשאות אינה מחוברת למסד נתונים." }));
    app.use(["/index-seek", "/search-index-full", "/datasets"], (_req, res) => res.status(503).json({ error: "נתוני החיפוש נעולים עד לחיבור מסד הנתונים." }));
  }
  app.use("/api/uploads", requireUploadAccessCode);
  app.use("/api/import-jobs", requireUploadAccessCode);
  app.use("/api/web-phone-search", (req, res, next) => {
    const allowedOrigin = process.env.WEB_SEARCH_ALLOWED_ORIGIN || "*";
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      if (req.method === "OPTIONS") { res.status(204).end(); return; }
    next();
  });
  app.post("/api/web-phone-search", requireSearchAuthorization, async (req, res) => {
    try {
      const phone = typeof req.body?.phone === "string" ? req.body.phone : "";
      if (!phone.trim()) { res.status(400).json({ error: "יש להזין מספר טלפון." }); return; }
      res.json(await searchPublicPhone(phone));
    } catch (error) {
      const message = error instanceof Error ? error.message : "web_phone_search_failed";
      res.status(message.includes("אינו מוגדר") ? 503 : 502).json({ error: message });
    }
  });
  app.post("/api/uploads/init", express.json({ limit: "32kb" }), async (req, res) => {
    try { const { fileName, size } = req.body as { fileName?: string; size?: number }; if (!fileName || size == null) { res.status(400).json({ error: "fileName and size are required" }); return; } res.status(201).json(await initUpload(fileName, size)); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "upload_init_failed" }); }
  });
  app.get("/api/uploads/:id", async (req, res) => {
    try { res.json(await getUpload(req.params.id)); }
    catch { res.status(404).json({ error: "upload_not_found" }); }
  });
  app.put("/api/uploads/:id/chunks/:index", express.raw({ type: "application/octet-stream", limit: "9mb" }), async (req, res) => {
    try { const result = await writeChunk(req.params.id, Number(req.params.index), req.body as Buffer); res.json(result); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "chunk_upload_failed" }); }
  });
  app.post("/api/uploads/:id/complete", async (req, res) => {
    try {
      if (!isPCloudConfigured()) throw new Error("pCloud storage is not configured on the server");
      const upload = await completeUpload(req.params.id);
      const remote = await uploadFileToPCloud(upload.path, upload.fileName);
      const job = await enqueueImport({ sourceId: upload.id, format: upload.format, innerFormat: upload.innerFormat, storage: { provider: "pcloud", fileId: remote.fileid, fileName: remote.name, size: remote.size }, batchSize: 1000 });
      await removeUpload(upload.id);
      res.status(201).json({ id: upload.id, fileName: upload.fileName, size: upload.size, format: upload.format, storage: "pcloud", jobId: job.id, importStatusUrl: `/api/import-jobs/${job.id}` });
    }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "upload_incomplete" }); }
  });
  app.get("/api/import-jobs/:id", async (req, res) => { const status = await importJobStatus(req.params.id); if (!status) { res.status(404).json({ error: "job_not_found" }); return; } res.json(status); });
  app.delete("/api/uploads/:id", async (req, res) => { await removeUpload(req.params.id); res.status(204).end(); });
  registerStorageProxy(app);
  registerOAuthRoutes(app);
  // tRPC API
  app.use("/api/trpc", (req, res, next) => {
    setWebCors(req, res);
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    next();
  });
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    if (persisted) app.use(["/index-seek", "/search-index-full", "/datasets"], (req, res, next) => { void requireSearchAuthorization(req, res, next); });
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${port}/`);
  });
}

startServer().catch((error) => {
  console.error("Server startup failed", error);
  process.exitCode = 1;
});
