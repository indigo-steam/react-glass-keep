// server/index.js
// Express + SQLite (better-sqlite3) + JWT auth API for Indigo Notes

const path = require("path");
const fs = require("fs");
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const cors = require("cors");
const crypto = require("crypto");

// Load local dev env vars from .env.local (never in production)
if (process.env.NODE_ENV !== "production") {
  try {
    require("dotenv").config({ path: path.join(__dirname, "..", ".env.local") });
  } catch (_) {
    /* dotenv is a devDependency; ignore if missing */
  }
}
const { rateLimit } = require("express-rate-limit");
const helmet = require("helmet");

const app = express();
app.set("trust proxy", 1); // behind nginx reverse proxy (notes.indigosteam.com)

const PORT = Number(process.env.API_PORT || process.env.PORT || 8080);
const NODE_ENV = process.env.NODE_ENV || "development";
const JWT_SECRET =
  process.env.JWT_SECRET || (NODE_ENV === "production" ? "" : "dev-secret-please-change");
if (!JWT_SECRET) {
  console.error("[FATAL] JWT_SECRET is required when NODE_ENV=production. Aborting.");
  process.exit(1);
}

// ---------- Secrets vault (AES-256-GCM) ----------
// SECRETS_MASTER_KEY must be a base64-encoded 32-byte key:
//   openssl rand -base64 32
const SECRETS_MASTER_KEY = process.env.SECRETS_MASTER_KEY
  ? Buffer.from(process.env.SECRETS_MASTER_KEY, "base64")
  : null;
const vaultReady = !!SECRETS_MASTER_KEY && SECRETS_MASTER_KEY.length === 32;
if (!vaultReady && NODE_ENV === "production") {
  console.warn(
    "[WARN] SECRETS_MASTER_KEY missing or invalid (need base64 32 bytes). " +
      "Assistant credentials endpoints will return 503."
  );
}

function encryptSecret(plain) {
  if (!vaultReady) throw new Error("SECRETS_MASTER_KEY not configured");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", SECRETS_MASTER_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}

function decryptSecret(payload) {
  if (!vaultReady) throw new Error("SECRETS_MASTER_KEY not configured");
  const [ivB64, tagB64, dataB64] = String(payload).split(".");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    SECRETS_MASTER_KEY,
    Buffer.from(ivB64, "base64")
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

// ---------- Body parsing ----------
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true, limit: "20mb" }));

// ---------- CORS (dev only) ----------
if (NODE_ENV !== "production") {
  app.use(
    cors({
      origin: ["http://localhost:5173", "http://127.0.0.1:5173"],
      credentials: false,
    })
  );
}

// ---------- Security headers ----------
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        "img-src": ["'self'", "data:", "blob:", "https:"],
      },
    },
  })
);

// ---------- SQLite ----------
const dbFile =
  process.env.DB_FILE ||
  process.env.SQLITE_FILE ||
  path.join(__dirname, "data.sqlite");

// Ensure the directory for the DB exists (helps on Windows/macOS + Docker bind mounts)
try {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
} catch (e) {
  console.error("Failed to ensure DB directory:", e);
}

const db = new Database(dbFile);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Fresh tables (safe if already exist)
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  secret_key_hash TEXT,
  secret_key_created_at TEXT
);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,          -- "text" | "checklist"
  title TEXT NOT NULL,
  content TEXT NOT NULL,       -- for text notes
  items_json TEXT NOT NULL,    -- JSON array for checklist items
  tags_json TEXT NOT NULL,     -- JSON string array
  images_json TEXT NOT NULL,   -- JSON image objects {id,src,name}
  color TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0, -- for ordering (higher first)
  timestamp TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT,             -- for tracking last edit time
  last_edited_by TEXT,         -- email/name of last editor
  last_edited_at TEXT,         -- timestamp of last edit
  trashed INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS note_collaborators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  added_by INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(added_by) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(note_id, user_id)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,        -- "gk_xxxxxxxx" for display/lookup
  key_hash TEXT NOT NULL,          -- bcrypt hash of the full key
  scopes TEXT NOT NULL DEFAULT 'read', -- "read" | "write"
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(key_prefix);

CREATE TABLE IF NOT EXISTS user_secrets (
  user_id INTEGER PRIMARY KEY,
  llm_provider TEXT,               -- "openrouter" | "opencode-go" | "custom"
  llm_base_url TEXT,               -- for custom OpenAI-compatible endpoints
  llm_model TEXT,
  llm_key_enc TEXT,                -- AES-256-GCM payload (iv.tag.data, base64)
  mcp_key_enc TEXT,                -- assistant MCP credential (encrypted, for provisioning)
  mcp_key_prefix TEXT,             -- display
  hermes_key_enc TEXT,             -- Hermes API server bearer key (encrypted)
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
`);

// Tiny migrations (safe to run repeatedly)
(function ensureColumns() {
  try {
    const cols = db.prepare(`PRAGMA table_info(users)`).all();
    const names = new Set(cols.map((c) => c.name));
    const tx = db.transaction(() => {
      if (!names.has("is_admin")) {
        db.exec(`ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0`);
      }
      if (!names.has("secret_key_hash")) {
        db.exec(`ALTER TABLE users ADD COLUMN secret_key_hash TEXT`);
      }
      if (!names.has("secret_key_created_at")) {
        db.exec(`ALTER TABLE users ADD COLUMN secret_key_created_at TEXT`);
      }
    });
    tx();
  } catch {
    // ignore if ALTER not supported or already applied
  }
})();

// Notes table migrations
(function ensureNoteColumns() {
  try {
    const cols = db.prepare(`PRAGMA table_info(notes)`).all();
    const names = new Set(cols.map((c) => c.name));
    const tx = db.transaction(() => {
      if (!names.has("updated_at")) {
        db.exec(`ALTER TABLE notes ADD COLUMN updated_at TEXT`);
      }
      if (!names.has("created_at")) {
        db.exec(`ALTER TABLE notes ADD COLUMN created_at TEXT`);
        db.exec(`UPDATE notes SET created_at = timestamp WHERE created_at IS NULL`);
      }
      if (!names.has("last_edited_by")) {
        db.exec(`ALTER TABLE notes ADD COLUMN last_edited_by TEXT`);
      }
      if (!names.has("last_edited_at")) {
        db.exec(`ALTER TABLE notes ADD COLUMN last_edited_at TEXT`);
      }
      if (!names.has("archived")) {
        db.exec(`ALTER TABLE notes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
      }
      if (!names.has("trashed")) {
        db.exec(`ALTER TABLE notes ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0`);
      }
    });
    tx();
  } catch {
    // ignore if ALTER not supported or already applied
  }
})();

// user_secrets migrations (assistant credentials + Google Calendar)
(function ensureUserSecretsColumns() {
  try {
    const cols = db.prepare(`PRAGMA table_info(user_secrets)`).all();
    const names = new Set(cols.map((c) => c.name));
    const tx = db.transaction(() => {
      if (!names.has("hermes_key_enc")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN hermes_key_enc TEXT`);
      }
      if (!names.has("google_refresh_token_enc")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN google_refresh_token_enc TEXT`);
      }
      if (!names.has("google_access_token_enc")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN google_access_token_enc TEXT`);
      }
      if (!names.has("google_token_expires_at")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN google_token_expires_at TEXT`);
      }
      if (!names.has("google_calendar_connected")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN google_calendar_connected INTEGER NOT NULL DEFAULT 0`);
      }
      if (!names.has("google_calendar_email")) {
        db.exec(`ALTER TABLE user_secrets ADD COLUMN google_calendar_email TEXT`);
      }
    });
    tx();
  } catch {
    // ignore if table not created yet or ALTER not supported
  }
})();

// Optionally promote admins from env (comma-separated)
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Function to promote user to admin if they're in the admin list
function promoteToAdminIfNeeded(email) {
  if (ADMIN_EMAILS.length && ADMIN_EMAILS.includes(email.toLowerCase())) {
    const mkAdmin = db.prepare("UPDATE users SET is_admin=1 WHERE lower(email)=?");
    mkAdmin.run(email.toLowerCase());
    console.log(`Promoted user ${email} to admin`);
    return true;
  }
  return false;
}

// Promote existing users to admin on startup
if (ADMIN_EMAILS.length) {
  console.log(`Admin emails configured: ${ADMIN_EMAILS.join(', ')}`);
  const mkAdmin = db.prepare("UPDATE users SET is_admin=1 WHERE lower(email)=?");
  for (const e of ADMIN_EMAILS) {
    const result = mkAdmin.run(e);
    if (result.changes > 0) {
      console.log(`Promoted existing user ${e} to admin`);
    }
  }
}

// ---------- Helpers ----------
const nowISO = () => new Date().toISOString();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function signToken(user) {
  return jwt.sign(
    {
      uid: user.id,
      email: user.email,
      name: user.name,
      is_admin: !!user.is_admin,
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

const API_KEY_PREFIX = "gk_";
const API_KEY_SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

function generateApiKey() {
  const key = `${API_KEY_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12) };
}

function authWithApiKey(req, res, key, next) {
  const row = db
    .prepare("SELECT * FROM api_keys WHERE key_prefix = ? AND revoked_at IS NULL")
    .get(key.slice(0, 12));
  if (!row || !bcrypt.compareSync(key, row.key_hash)) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  if (row.scopes !== "write" && !API_KEY_SAFE_METHODS.includes(req.method)) {
    return res.status(403).json({ error: "API key is read-only" });
  }
  const user = getUserById.get(row.user_id);
  if (!user) return res.status(401).json({ error: "Invalid API key" });
  db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(nowISO(), row.id);
  req.user = {
    id: user.id,
    email: user.email,
    name: user.name,
    is_admin: !!user.is_admin,
  };
  req.apiKey = { id: row.id, scopes: row.scopes };
  const rawEditor = req.headers["x-edited-by"];
  if (typeof rawEditor === "string" && rawEditor.trim()) {
    req.editedBy = rawEditor.trim().slice(0, 80).replace(/[\r\n]/g, "");
  }
  next();
}

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  if (token.startsWith(API_KEY_PREFIX)) return authWithApiKey(req, res, token, next);
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = {
      id: payload.uid,
      email: payload.email,
      name: payload.name,
      is_admin: !!payload.is_admin,
    };
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

// Name used for the "last edited by" audit field on note writes
function editorName(req) {
  return req.editedBy || req.user.name || req.user.email || "Usuario";
}

// Auth that also supports token in query string for EventSource
// TODO(S5): token in query string can leak via logs/proxies. Migrate to
// HttpOnly cookie or one-time ticket (plan fase 2, §4.4).
function authFromQueryOrHeader(req, res, next) {
  const h = req.headers.authorization || "";
  const headerToken = h.startsWith("Bearer ") ? h.slice(7) : null;
  const queryToken = req.query && typeof req.query.token === "string" ? req.query.token : null;
  const token = headerToken || queryToken;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = {
      id: payload.uid,
      email: payload.email,
      name: payload.name,
      is_admin: !!payload.is_admin,
    };
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

const insertUser = db.prepare(
  "INSERT INTO users (name,email,password_hash,created_at) VALUES (?,?,?,?)"
);

// Seed default admin user if none exist
// Dev only, opt-in: set SEED_DEFAULT_ADMIN=true (never in production) (S7)
(function seedDefaultAdmin() {
  if (process.env.SEED_DEFAULT_ADMIN !== "true") return;
  const userCount = db.prepare("SELECT COUNT(*) as count FROM users").get().count;
  if (userCount === 0) {
    const adminEmail = "admin";
    const adminPass = "admin";
    const hash = bcrypt.hashSync(adminPass, 10);
    const info = insertUser.run("Admin", adminEmail, hash, nowISO());
    const mkAdmin = db.prepare("UPDATE users SET is_admin=1 WHERE id=?");
    mkAdmin.run(info.lastInsertRowid);
    console.log(`Default admin user created: ${adminEmail} / ${adminPass}`);
  }
})();
const getUserById = db.prepare("SELECT * FROM users WHERE id = ?");
const getNoteById = db.prepare("SELECT * FROM notes WHERE id = ?");

// Notes statements
const listNotes = db.prepare(
  `SELECT * FROM notes WHERE user_id = ? AND archived = 0 AND trashed = 0 ORDER BY pinned DESC, COALESCE(created_at, timestamp) DESC`
);
const listArchivedNotes = db.prepare(
  `SELECT * FROM notes WHERE user_id = ? AND archived = 1 AND trashed = 0 ORDER BY COALESCE(created_at, timestamp) DESC`
);
const listTrashedNotes = db.prepare(
  `SELECT * FROM notes WHERE user_id = ? AND trashed = 1 ORDER BY COALESCE(created_at, timestamp) DESC`
);
const listNotesPage = db.prepare(
  `SELECT * FROM notes WHERE user_id = ? AND trashed = 0 ORDER BY pinned DESC, COALESCE(created_at, timestamp) DESC LIMIT ? OFFSET ?`
);
const getNote = db.prepare("SELECT * FROM notes WHERE id = ? AND user_id = ?");
const getNoteWithCollaboration = db.prepare(`
  SELECT n.* FROM notes n
  LEFT JOIN note_collaborators nc ON n.id = nc.note_id AND nc.user_id = ?
  WHERE n.id = ? AND (n.user_id = ? OR nc.user_id IS NOT NULL)
`);
const insertNote = db.prepare(`
  INSERT INTO notes (id,user_id,type,title,content,items_json,tags_json,images_json,color,pinned,position,timestamp,created_at,updated_at,archived)
  VALUES (@id,@user_id,@type,@title,@content,@items_json,@tags_json,@images_json,@color,@pinned,@position,@timestamp,@created_at,@updated_at,0)
`);
const updateNote = db.prepare(`
  UPDATE notes SET
    type=@type, title=@title, content=@content, items_json=@items_json, tags_json=@tags_json,
    images_json=@images_json, color=@color, pinned=@pinned, position=@position, timestamp=@timestamp
  WHERE id=@id AND user_id=@user_id
`);
const updateNoteWithCollaboration = db.prepare(`
  UPDATE notes SET
    type=@type, title=@title, content=@content, items_json=@items_json, tags_json=@tags_json,
    images_json=@images_json, color=@color, pinned=@pinned, position=@position, timestamp=@timestamp
  WHERE id=@id AND (user_id=@user_id OR EXISTS(
    SELECT 1 FROM note_collaborators nc 
    WHERE nc.note_id=@id AND nc.user_id=@user_id
  ))
`);
const patchPartial = db.prepare(`
  UPDATE notes SET title=COALESCE(@title,title),
                   content=COALESCE(@content,content),
                   items_json=COALESCE(@items_json,items_json),
                   tags_json=COALESCE(@tags_json,tags_json),
                   images_json=COALESCE(@images_json,images_json),
                   color=COALESCE(@color,color),
                   pinned=COALESCE(@pinned,pinned),
                   timestamp=COALESCE(@timestamp,timestamp)
  WHERE id=@id AND user_id=@user_id
`);
const patchPartialWithCollaboration = db.prepare(`
  UPDATE notes SET title=COALESCE(@title,title),
                   content=COALESCE(@content,content),
                   items_json=COALESCE(@items_json,items_json),
                   tags_json=COALESCE(@tags_json,tags_json),
                   images_json=COALESCE(@images_json,images_json),
                   color=COALESCE(@color,color),
                   pinned=COALESCE(@pinned,pinned),
                   timestamp=COALESCE(@timestamp,timestamp)
  WHERE id=@id AND (user_id=@user_id OR EXISTS(
    SELECT 1 FROM note_collaborators nc 
    WHERE nc.note_id=@id AND nc.user_id=@user_id
  ))
`);
const patchPosition = db.prepare(`
  UPDATE notes SET position=@position, pinned=@pinned WHERE id=@id AND user_id=@user_id
`);
const deleteNote = db.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?");
const moveToTrash = db.prepare("UPDATE notes SET trashed = 1, archived = 0 WHERE id = ? AND user_id = ?");
const restoreFromTrash = db.prepare("UPDATE notes SET trashed = 0 WHERE id = ? AND user_id = ?");

// Collaboration statements
const getUserByEmail = db.prepare("SELECT * FROM users WHERE lower(email)=lower(?)");
const getUserByName = db.prepare("SELECT * FROM users WHERE lower(name)=lower(?)");
const addCollaborator = db.prepare(`
  INSERT INTO note_collaborators (note_id, user_id, added_by, added_at)
  VALUES (?, ?, ?, ?)
`);
const getNoteCollaborators = db.prepare(`
  SELECT u.id, u.name, u.email, nc.added_at, nc.added_by
  FROM note_collaborators nc
  JOIN users u ON nc.user_id = u.id
  WHERE nc.note_id = ?
`);
const getCollaboratedNotes = db.prepare(`
  SELECT n.* FROM notes n
  JOIN note_collaborators nc ON n.id = nc.note_id
  WHERE nc.user_id = ?
  ORDER BY n.pinned DESC, n.position DESC, n.timestamp DESC
`);
const updateNoteWithEditor = db.prepare(`
  UPDATE notes SET 
    updated_at = ?, 
    last_edited_by = ?, 
    last_edited_at = ?
  WHERE id = ?
`);

// ---------- Realtime (SSE) ----------
// Map of userId -> Set of response streams
const sseClients = new Map();

function addSseClient(userId, res) {
  let set = sseClients.get(userId);
  if (!set) {
    set = new Set();
    sseClients.set(userId, set);
  }
  set.add(res);
}

function removeSseClient(userId, res) {
  const set = sseClients.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) sseClients.delete(userId);
}

function sendEventToUser(userId, event) {
  const set = sseClients.get(userId);
  if (!set || set.size === 0) return;
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  const toRemove = [];
  for (const res of set) {
    try {
      res.write(payload);
    } catch (error) {
      // Remove dead connections
      toRemove.push(res);
    }
  }
  // Clean up dead connections
  for (const res of toRemove) {
    removeSseClient(userId, res);
  }
}

function getCollaboratorUserIdsForNote(noteId) {
  try {
    const rows = getNoteCollaborators.all(noteId) || [];
    return rows.map((r) => r.id);
  } catch {
    return [];
  }
}

function broadcastNoteUpdated(noteId) {
  try {
    const note = getNoteById.get(noteId);
    if (!note) return;
    const recipientIds = new Set([note.user_id, ...getCollaboratorUserIdsForNote(noteId)]);
    const evt = { type: "note_updated", noteId };
    for (const uid of recipientIds) sendEventToUser(uid, evt);
  } catch { }
}

app.get("/api/events", authFromQueryOrHeader, (req, res) => {
  // SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  // Help Nginx/Proxies not to buffer SSE
  try { res.setHeader("X-Accel-Buffering", "no"); } catch { }
  // If served cross-origin (e.g. static site + separate API host), allow EventSource
  if (req.headers.origin) {
    try { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); } catch { }
  }
  res.flushHeaders?.();

  // Initial hello
  res.write(`event: hello\n`);
  res.write(`data: {"ok":true}\n\n`);

  addSseClient(req.user.id, res);

  // Keepalive ping
  const ping = setInterval(() => {
    try {
      res.write("event: ping\ndata: {}\n\n");
    } catch (error) {
      clearInterval(ping);
      removeSseClient(req.user.id, res);
      try { res.end(); } catch { }
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(ping);
    removeSseClient(req.user.id, res);
    try { res.end(); } catch { }
  });
});

// ---------- Auth ----------
app.post("/api/register", (req, res) => {
  // Check if new account creation is allowed
  if (!adminSettings.allowNewAccounts) {
    return res.status(403).json({ error: "New account creation is currently disabled." });
  }

  const { name, email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ error: "Email and password are required." });
  if (getUserByEmail.get(email))
    return res.status(409).json({ error: "Email already registered." });

  const hash = bcrypt.hashSync(password, 10);
  const info = insertUser.run(name?.trim() || "User", email.trim(), hash, nowISO());

  // Check if this user should be promoted to admin
  const promoted = promoteToAdminIfNeeded(email.trim());

  const user = getUserById.get(info.lastInsertRowid);
  const token = signToken(user);
  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, is_admin: !!user.is_admin },
  });
});

// ---------- Auth rate limiting ----------
// 10 attempts per IP per 15 minutes on login endpoints (S6)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many attempts. Please try again later." },
});

app.post("/api/login", authLimiter, (req, res) => {
  const { email, password } = req.body || {};
  const user = email ? getUserByEmail.get(email) : null;
  if (!user) return res.status(401).json({ error: "No account found for that email." });
  if (!bcrypt.compareSync(password || "", user.password_hash)) {
    return res.status(401).json({ error: "Incorrect password." });
  }
  const token = signToken(user);
  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, is_admin: !!user.is_admin },
  });
});

// ---------- Secret Key (Recovery) ----------
function generateSecretKey(bytes = 32) {
  const buf = crypto.randomBytes(bytes);
  try {
    return buf.toString("base64url");
  } catch {
    return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
}

const updateSecretForUser = db.prepare(
  "UPDATE users SET secret_key_hash = ?, secret_key_created_at = ? WHERE id = ?"
);
const getUsersWithSecret = db.prepare(
  "SELECT id, name, email, is_admin, secret_key_hash FROM users WHERE secret_key_hash IS NOT NULL"
);

// Create/rotate a user's secret key
app.post("/api/secret-key", auth, (req, res) => {
  const key = generateSecretKey(32);
  const hash = bcrypt.hashSync(key, 10);
  updateSecretForUser.run(hash, nowISO(), req.user.id);
  res.json({ key });
});

// Login with secret key
app.post("/api/login/secret", authLimiter, (req, res) => {
  const { key } = req.body || {};
  if (!key || typeof key !== "string" || key.length < 16) {
    return res.status(400).json({ error: "Invalid key." });
  }
  const rows = getUsersWithSecret.all();
  for (const u of rows) {
    if (u.secret_key_hash && bcrypt.compareSync(key, u.secret_key_hash)) {
      const token = signToken(u);
      return res.json({
        token,
        user: { id: u.id, name: u.name, email: u.email, is_admin: !!u.is_admin },
      });
    }
  }
  return res.status(401).json({ error: "Secret key not recognized." });
});

// ---------- Notes ----------
app.get("/api/notes", auth, (req, res) => {
  const off = Number(req.query.offset ?? 0);
  const lim = Number(req.query.limit ?? 0);
  const usePaging = Number.isFinite(lim) && lim > 0 && Number.isFinite(off) && off >= 0;

  // Get all notes (own + collaborated) in a single query to avoid duplicates
  const allNotesQuery = db.prepare(`
    SELECT DISTINCT n.* FROM notes n
    WHERE (n.user_id = ? OR EXISTS(
      SELECT 1 FROM note_collaborators nc 
      WHERE nc.note_id = n.id AND nc.user_id = ?
    )) AND n.archived = 0 AND n.trashed = 0
    ORDER BY n.pinned DESC, COALESCE(n.created_at, n.timestamp) DESC
  `);

  const allNotesWithPagingQuery = db.prepare(`
    SELECT DISTINCT n.* FROM notes n
    WHERE (n.user_id = ? OR EXISTS(
      SELECT 1 FROM note_collaborators nc 
      WHERE nc.note_id = n.id AND nc.user_id = ?
    )) AND n.archived = 0 AND n.trashed = 0
    ORDER BY n.pinned DESC, COALESCE(n.created_at, n.timestamp) DESC
    LIMIT ? OFFSET ?
  `);

  const rows = usePaging
    ? allNotesWithPagingQuery.all(req.user.id, req.user.id, lim, off)
    : allNotesQuery.all(req.user.id, req.user.id);

  // Get collaborators for each note
  const getNoteCollaboratorsCount = db.prepare(`
    SELECT COUNT(*) as count FROM note_collaborators WHERE note_id = ?
  `);

  res.json(
    rows.map((r) => {
      const collabCount = getNoteCollaboratorsCount.get(r.id);
      const hasCollaborators = (collabCount?.count || 0) > 0;
      return {
        id: r.id,
        user_id: r.user_id,
        type: r.type,
        title: r.title,
        content: r.content,
        items: JSON.parse(r.items_json || "[]"),
        tags: JSON.parse(r.tags_json || "[]"),
        images: JSON.parse(r.images_json || "[]"),
        color: r.color,
        pinned: !!r.pinned,
        position: r.position,
        timestamp: r.timestamp,
        created_at: r.created_at || r.timestamp,
        updated_at: r.updated_at,
        lastEditedBy: r.last_edited_by,
        lastEditedAt: r.last_edited_at,
        archived: !!r.archived,
        collaborators: hasCollaborators ? [] : null, // Empty array to indicate has collaborators, null if none
      };
    })
  );
});

app.post("/api/notes", auth, (req, res) => {
  const body = req.body || {};
  const n = {
    id: body.id || uid(),
    user_id: req.user.id,
    type: body.type === "checklist" ? "checklist" : body.type === "draw" ? "draw" : "text",
    title: String(body.title || ""),
    content: body.type === "checklist" ? "" : String(body.content || ""),
    items_json: JSON.stringify(Array.isArray(body.items) ? body.items : []),
    tags_json: JSON.stringify(Array.isArray(body.tags) ? body.tags : []),
    images_json: JSON.stringify(Array.isArray(body.images) ? body.images : []),
    color: body.color && typeof body.color === "string" ? body.color : "default",
    pinned: body.pinned ? 1 : 0,
    position: typeof body.position === "number" ? body.position : Date.now(),
    timestamp: body.timestamp || nowISO(),
    created_at: nowISO(),
    updated_at: nowISO(),
  };
  insertNote.run(n);
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), n.id);
  res.status(201).json({
    id: n.id,
    type: n.type,
    title: n.title,
    content: n.content,
    items: JSON.parse(n.items_json),
    tags: JSON.parse(n.tags_json),
    images: JSON.parse(n.images_json),
    color: n.color,
    pinned: !!n.pinned,
    position: n.position,
    timestamp: n.timestamp,
    created_at: n.created_at,
    updated_at: n.updated_at,
  });
});

app.put("/api/notes/:id", auth, (req, res) => {
  const id = req.params.id;
  const existing = getNoteWithCollaboration.get(req.user.id, id, req.user.id);
  if (!existing) return res.status(404).json({ error: "Note not found" });

  const b = req.body || {};
  const updated = {
    id,
    user_id: req.user.id,
    type: b.type === "checklist" ? "checklist" : b.type === "draw" ? "draw" : "text",
    title: String(b.title || ""),
    content: b.type === "checklist" ? "" : String(b.content || ""),
    items_json: JSON.stringify(Array.isArray(b.items) ? b.items : []),
    tags_json: JSON.stringify(Array.isArray(b.tags) ? b.tags : []),
    images_json: JSON.stringify(Array.isArray(b.images) ? b.images : []),
    color: b.color && typeof b.color === "string" ? b.color : "default",
    pinned: b.pinned ? 1 : 0,
    position: typeof b.position === "number" ? b.position : existing.position,
    timestamp: b.timestamp || existing.timestamp,
  };
  // Use collaboration-aware update
  const result = updateNoteWithCollaboration.run(updated);

  if (result.changes === 0) {
    return res.status(404).json({ error: "Note not found or access denied" });
  }

  // Update editor tracking (store display name)
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), id);
  broadcastNoteUpdated(id);
  res.json({ ok: true });
});

app.patch("/api/notes/:id", auth, (req, res) => {
  const id = req.params.id;
  const existing = getNoteWithCollaboration.get(req.user.id, id, req.user.id);
  if (!existing) return res.status(404).json({ error: "Note not found" });
  const p = {
    id,
    user_id: req.user.id,
    title: typeof req.body.title === "string" ? String(req.body.title) : null,
    content: typeof req.body.content === "string" ? String(req.body.content) : null,
    items_json: Array.isArray(req.body.items) ? JSON.stringify(req.body.items) : null,
    tags_json: Array.isArray(req.body.tags) ? JSON.stringify(req.body.tags) : null,
    images_json: Array.isArray(req.body.images) ? JSON.stringify(req.body.images) : null,
    color: typeof req.body.color === "string" ? req.body.color : null,
    pinned: typeof req.body.pinned === "boolean" ? (req.body.pinned ? 1 : 0) : null,
    timestamp: req.body.timestamp || null,
  };
  // Use collaboration-aware patch
  const result = patchPartialWithCollaboration.run(p);

  if (result.changes === 0) {
    return res.status(404).json({ error: "Note not found or access denied" });
  }

  // Update editor tracking (store display name)
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), id);
  broadcastNoteUpdated(id);

  res.json({ ok: true });
});

app.delete("/api/notes/:id", auth, (req, res) => {
  const id = req.params.id;
  const permanent = String(req.query.permanent || "") === "1";
  const existing = getNote.get(id, req.user.id);
  if (!existing) return res.status(404).json({ error: "Note not found" });

  if (permanent || !!existing.trashed) {
    deleteNote.run(id, req.user.id);
  } else {
    moveToTrash.run(id, req.user.id);
    updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), id);
    broadcastNoteUpdated(id);
  }
  res.json({ ok: true });
});

app.get("/api/notes/trash", auth, (req, res) => {
  const rows = listTrashedNotes.all(req.user.id);
  res.json(
    rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      content: r.content,
      items: JSON.parse(r.items_json || "[]"),
      tags: JSON.parse(r.tags_json || "[]"),
      images: JSON.parse(r.images_json || "[]"),
      color: r.color,
      pinned: !!r.pinned,
      position: r.position,
      timestamp: r.timestamp,
      created_at: r.created_at || r.timestamp,
      updated_at: r.updated_at,
      lastEditedBy: r.last_edited_by,
      lastEditedAt: r.last_edited_at,
      archived: !!r.archived,
      trashed: !!r.trashed,
    }))
  );
});

app.post("/api/notes/:id/restore", auth, (req, res) => {
  const id = req.params.id;
  const existing = getNote.get(id, req.user.id);
  if (!existing) return res.status(404).json({ error: "Note not found" });
  restoreFromTrash.run(id, req.user.id);
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), id);
  broadcastNoteUpdated(id);
  res.json({ ok: true });
});

// Reorder within sections
app.post("/api/notes/reorder", auth, (req, res) => {
  const { pinnedIds = [], otherIds = [] } = req.body || {};
  const base = Date.now();
  const step = 1;
  const reorder = db.transaction(() => {
    for (let i = 0; i < pinnedIds.length; i++) {
      patchPosition.run({
        id: pinnedIds[i],
        user_id: req.user.id,
        position: base + step * (pinnedIds.length - i),
        pinned: 1,
      });
    }
    for (let i = 0; i < otherIds.length; i++) {
      patchPosition.run({
        id: otherIds[i],
        user_id: req.user.id,
        position: base - step * (i + 1),
        pinned: 0,
      });
    }
  });
  reorder();
  res.json({ ok: true });
});

// ---------- Collaboration ----------
app.post("/api/notes/:id/collaborate", auth, (req, res) => {
  const noteId = req.params.id;
  const { username } = req.body || {};

  if (!username || typeof username !== "string") {
    return res.status(400).json({ error: "Username is required" });
  }

  // Check if note exists and user owns it
  const note = getNote.get(noteId, req.user.id);
  if (!note) {
    return res.status(404).json({ error: "Note not found" });
  }

  // Find user to collaborate with (by email or name)
  const collaborator = getUserByEmail.get(username) || getUserByName.get(username);
  if (!collaborator) {
    return res.status(404).json({ error: "User not found" });
  }

  // Don't allow self-collaboration
  if (collaborator.id === req.user.id) {
    return res.status(400).json({ error: "Cannot collaborate with yourself" });
  }

  try {
    // Add collaborator
    addCollaborator.run(noteId, collaborator.id, req.user.id, nowISO());

    // Update note with editor info
    updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), noteId);
    broadcastNoteUpdated(noteId);

    res.json({
      ok: true,
      message: `Added ${collaborator.name} as collaborator`,
      collaborator: {
        id: collaborator.id,
        name: collaborator.name,
        email: collaborator.email
      }
    });
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: "User is already a collaborator" });
    }
    return res.status(500).json({ error: "Failed to add collaborator" });
  }
});

app.get("/api/notes/:id/collaborators", auth, (req, res) => {
  const noteId = req.params.id;

  // Check if note exists and user owns it or is a collaborator
  const note = getNoteWithCollaboration.get(req.user.id, noteId, req.user.id);
  if (!note) {
    return res.status(404).json({ error: "Note not found" });
  }

  const collaborators = getNoteCollaborators.all(noteId);
  res.json(collaborators.map(c => ({
    id: c.id,
    name: c.name,
    email: c.email,
    added_at: c.added_at,
    added_by: c.added_by
  })));
});

app.delete("/api/notes/:id/collaborate/:userId", auth, (req, res) => {
  const noteId = req.params.id;
  const userIdToRemove = req.params.userId;

  // Check if note exists
  const note = getNoteWithCollaboration.get(req.user.id, noteId, req.user.id);
  if (!note) {
    return res.status(404).json({ error: "Note not found" });
  }

  // Check if user is the owner (can remove anyone) or is removing themselves
  const isOwner = note.user_id === req.user.id;
  const isRemovingSelf = String(userIdToRemove) === String(req.user.id);

  if (!isOwner && !isRemovingSelf) {
    return res.status(403).json({ error: "Only note owner can remove other collaborators" });
  }

  // Remove collaborator
  const removeCollaborator = db.prepare(`
    DELETE FROM note_collaborators 
    WHERE note_id = ? AND user_id = ?
  `);

  const result = removeCollaborator.run(noteId, userIdToRemove);

  if (result.changes === 0) {
    return res.status(404).json({ error: "Collaborator not found" });
  }

  // Update note with editor info
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), noteId);
  broadcastNoteUpdated(noteId);

  res.json({ ok: true, message: "Collaborator removed" });
});

app.get("/api/notes/collaborated", auth, (req, res) => {
  const rows = getCollaboratedNotes.all(req.user.id);
  res.json(
    rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      content: r.content,
      items: JSON.parse(r.items_json || "[]"),
      tags: JSON.parse(r.tags_json || "[]"),
      images: JSON.parse(r.images_json || "[]"),
      color: r.color,
      pinned: !!r.pinned,
      position: r.position,
      timestamp: r.timestamp,
      created_at: r.created_at || r.timestamp,
      updated_at: r.updated_at,
      lastEditedBy: r.last_edited_by,
      lastEditedAt: r.last_edited_at,
    }))
  );
});

// Archive/Unarchive notes
app.post("/api/notes/:id/archive", auth, (req, res) => {
  const id = req.params.id;
  const { archived } = req.body || {};

  // Check if note exists and user owns it
  const existing = getNote.get(id, req.user.id);
  if (!existing) {
    return res.status(404).json({ error: "Note not found" });
  }

  // Update archived status
  const updateArchived = db.prepare(`
    UPDATE notes SET archived = ? WHERE id = ? AND user_id = ?
  `);

  const result = updateArchived.run(archived ? 1 : 0, id, req.user.id);

  if (result.changes === 0) {
    return res.status(404).json({ error: "Note not found or access denied" });
  }

  // Update editor tracking
  updateNoteWithEditor.run(nowISO(), editorName(req), nowISO(), id);
  broadcastNoteUpdated(id);

  res.json({ ok: true });
});

// Get archived notes
app.get("/api/notes/archived", auth, (req, res) => {
  const rows = listArchivedNotes.all(req.user.id);
  res.json(
    rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      content: r.content,
      items: JSON.parse(r.items_json || "[]"),
      tags: JSON.parse(r.tags_json || "[]"),
      images: JSON.parse(r.images_json || "[]"),
      color: r.color,
      pinned: !!r.pinned,
      position: r.position,
      timestamp: r.timestamp,
      created_at: r.created_at || r.timestamp,
      updated_at: r.updated_at,
      lastEditedBy: r.last_edited_by,
      lastEditedAt: r.last_edited_at,
      archived: !!r.archived,
    }))
  );
});

// Export/Import
app.get("/api/notes/export", auth, (req, res) => {
  const rows = listNotes.all(req.user.id);
  res.json({
    app: "indigo-notes",
    version: 1,
    user: req.user.email,
    exportedAt: nowISO(),
    notes: rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      content: r.content,
      items: JSON.parse(r.items_json || "[]"),
      tags: JSON.parse(r.tags_json || "[]"),
      images: JSON.parse(r.images_json || "[]"),
      color: r.color,
      pinned: !!r.pinned,
      position: r.position,
      timestamp: r.timestamp,
      created_at: r.created_at || r.timestamp,
    })),
  });
});

app.post("/api/notes/import", auth, (req, res) => {
  const payload = req.body || {};
  const src = Array.isArray(payload.notes)
    ? payload.notes
    : Array.isArray(payload)
      ? payload
      : [];
  if (!src.length) return res.status(400).json({ error: "No notes to import." });

  const rows = listNotes.all(req.user.id);
  const existing = new Set(rows.map((r) => r.id));

  const tx = db.transaction((arr) => {
    for (const n of arr) {
      const id = existing.has(String(n.id)) ? uid() : String(n.id);
      existing.add(id);
      insertNote.run({
        id,
        user_id: req.user.id,
        type: n.type === "checklist" ? "checklist" : n.type === "draw" ? "draw" : "text",
        title: String(n.title || ""),
        content: n.type === "checklist" ? "" : String(n.content || ""),
        items_json: JSON.stringify(Array.isArray(n.items) ? n.items : []),
        tags_json: JSON.stringify(Array.isArray(n.tags) ? n.tags : []),
        images_json: JSON.stringify(Array.isArray(n.images) ? n.images : []),
        color: typeof n.color === "string" ? n.color : "default",
        pinned: n.pinned ? 1 : 0,
        position: typeof n.position === "number" ? n.position : Date.now(),
        timestamp: n.timestamp || nowISO(),
        created_at: n.created_at || n.timestamp || nowISO(),
        updated_at: n.updated_at || nowISO(),
      });
    }
  });
  tx(src);
  res.json({ ok: true, imported: src.length });
});

// ---------- API keys (for external agents / MCP) ----------
const insertApiKey = db.prepare(`
  INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scopes, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const listApiKeys = db.prepare(`
  SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
  FROM api_keys WHERE user_id = ? ORDER BY created_at DESC
`);

app.get("/api/api-keys", auth, (req, res) => {
  res.json(
    listApiKeys.all(req.user.id).map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.key_prefix,
      scopes: r.scopes,
      created_at: r.created_at,
      last_used_at: r.last_used_at,
      revoked: !!r.revoked_at,
    }))
  );
});

app.post("/api/api-keys", auth, (req, res) => {
  if (req.apiKey) {
    return res.status(403).json({ error: "Use a session token to manage API keys." });
  }
  const name = String(req.body?.name || "API key").trim().slice(0, 60) || "API key";
  const scopes = req.body?.scopes === "write" ? "write" : "read";
  const { key, prefix } = generateApiKey();
  const created = nowISO();
  const info = insertApiKey.run(
    req.user.id,
    name,
    prefix,
    bcrypt.hashSync(key, 10),
    scopes,
    created
  );
  res.status(201).json({
    id: info.lastInsertRowid,
    name,
    scopes,
    prefix,
    key,
    created_at: created,
    note: "Guardá esta clave: no se vuelve a mostrar.",
  });
});

app.delete("/api/api-keys/:id", auth, (req, res) => {
  const id = Number(req.params.id);
  const result = db
    .prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL"
    )
    .run(nowISO(), id, req.user.id);
  if (result.changes === 0) {
    return res.status(404).json({ error: "API key not found or already revoked" });
  }
  res.json({ ok: true });
});

// ---------- Assistant credentials (BYOK vault) ----------
const getUserSecrets = db.prepare("SELECT * FROM user_secrets WHERE user_id = ?");
const upsertUserSecrets = db.prepare(`
  INSERT INTO user_secrets
    (user_id, llm_provider, llm_base_url, llm_model, llm_key_enc, mcp_key_enc, mcp_key_prefix, created_at, updated_at)
  VALUES
    (@user_id, @llm_provider, @llm_base_url, @llm_model, @llm_key_enc, @mcp_key_enc, @mcp_key_prefix, @created_at, @updated_at)
  ON CONFLICT(user_id) DO UPDATE SET
    llm_provider = COALESCE(excluded.llm_provider, user_secrets.llm_provider),
    llm_base_url = COALESCE(excluded.llm_base_url, user_secrets.llm_base_url),
    llm_model = COALESCE(excluded.llm_model, user_secrets.llm_model),
    llm_key_enc = COALESCE(excluded.llm_key_enc, user_secrets.llm_key_enc),
    mcp_key_enc = COALESCE(excluded.mcp_key_enc, user_secrets.mcp_key_enc),
    mcp_key_prefix = COALESCE(excluded.mcp_key_prefix, user_secrets.mcp_key_prefix),
    updated_at = excluded.updated_at
`);

function publicCredentials(row) {
  let last4 = null;
  if (row?.llm_key_enc) {
    try {
      const value = decryptSecret(row.llm_key_enc);
      last4 = value ? value.slice(-4) : null;
    } catch {
      last4 = null;
    }
  }
  return {
    provider: row?.llm_provider || null,
    base_url: row?.llm_base_url || null,
    model: row?.llm_model || null,
    llm_key_last4: last4,
    mcp_key_prefix: row?.mcp_key_prefix || null,
    updated_at: row?.updated_at || null,
    vault_ready: vaultReady,
  };
}

function ensureAssistantMcpKey(userId) {
  const row = getUserSecrets.get(userId);
  if (row?.mcp_key_enc) return row.mcp_key_prefix;
  const { key, prefix } = generateApiKey();
  insertApiKey.run(userId, "Asistente", prefix, bcrypt.hashSync(key, 10), "write", nowISO());
  const now = nowISO();
  upsertUserSecrets.run({
    user_id: userId,
    llm_provider: null,
    llm_base_url: null,
    llm_model: null,
    llm_key_enc: null,
    mcp_key_enc: encryptSecret(key),
    mcp_key_prefix: prefix,
    created_at: now,
    updated_at: now,
  });
  return prefix;
}

async function validateLlmKey({ provider, apiKey, baseUrl }) {
  const modelsUrl =
    provider === "openrouter"
      ? "https://openrouter.ai/api/v1/models"
      : provider === "opencode-go"
        ? "https://opencode.ai/inference/go/v1/models"
        : `${String(baseUrl).replace(/\/+$/, "")}/models`;
  try {
    const res = await fetch(modelsUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

app.get("/api/assistant/credentials", auth, (req, res) => {
  res.json(publicCredentials(getUserSecrets.get(req.user.id)));
});

app.put("/api/assistant/credentials", auth, async (req, res) => {
  if (!vaultReady) {
    return res.status(503).json({ error: "Vault no configurado (SECRETS_MASTER_KEY)." });
  }
  if (req.apiKey) {
    return res.status(403).json({ error: "Use a session token to manage credentials." });
  }
  const provider = ["openrouter", "opencode-go", "custom"].includes(req.body?.provider)
    ? req.body.provider
    : null;
  let apiKey = typeof req.body?.api_key === "string" ? req.body.api_key.trim() : "";
  if (!apiKey) {
    // Allow model/provider changes without re-entering the key
    const existingRow = getUserSecrets.get(req.user.id);
    if (existingRow?.llm_key_enc) {
      try {
        apiKey = decryptSecret(existingRow.llm_key_enc);
      } catch {
        apiKey = "";
      }
    }
  }
  const baseUrl = typeof req.body?.base_url === "string" ? req.body.base_url.trim() : "";
  const model =
    typeof req.body?.model === "string" ? req.body.model.trim().slice(0, 120) : "";
  if (!provider) {
    return res.status(400).json({ error: "provider debe ser 'openrouter', 'opencode-go' o 'custom'." });
  }
  if (!apiKey || apiKey.length < 8) return res.status(400).json({ error: "API key inválida." });
  if (provider === "custom" && !/^https?:\/\//i.test(baseUrl)) {
    return res.status(400).json({ error: "base_url requerida para provider 'custom'." });
  }
  const check = await validateLlmKey({ provider, apiKey, baseUrl });
  if (!check.ok) {
    return res.status(400).json({
      error: `No se pudo validar la API key (HTTP ${check.status}${check.error ? `: ${check.error}` : ""}).`,
    });
  }
  const now = nowISO();
  upsertUserSecrets.run({
    user_id: req.user.id,
    llm_provider: provider,
    llm_base_url: provider === "custom" ? baseUrl : null,
    llm_model: model || null,
    llm_key_enc: encryptSecret(apiKey),
    mcp_key_enc: null,
    mcp_key_prefix: null,
    created_at: now,
    updated_at: now,
  });
  ensureAssistantMcpKey(req.user.id);
  let applied = false;
  try {
    await wakerRequest(`/instances/${req.user.id}/llm`, "POST", {
      provider,
      api_key: apiKey,
      model: model || "",
      base_url: provider === "custom" ? baseUrl : "",
    });
    applied = true;
  } catch (err) {
    console.error("assistant apply llm error:", err.message);
  }
  res.json({ ...publicCredentials(getUserSecrets.get(req.user.id)), applied });
});

app.delete("/api/assistant/credentials", auth, (req, res) => {
  if (req.apiKey) {
    return res.status(403).json({ error: "Use a session token to manage credentials." });
  }
  db.prepare(
    `UPDATE user_secrets
     SET llm_provider = NULL, llm_base_url = NULL, llm_model = NULL, llm_key_enc = NULL, updated_at = ?
     WHERE user_id = ?`
  ).run(nowISO(), req.user.id);
  res.json(publicCredentials(getUserSecrets.get(req.user.id)));
});

// ---------- Admin ----------
function adminOnly(req, res, next) {
  const row = getUserById.get(req.user.id);
  if (!row || !row.is_admin) return res.status(403).json({ error: "Admin only" });
  next();
}

// Admin settings storage: persisted as JSON next to the DB so the
// registration toggle survives restarts (no schema changes required).
const adminSettingsFile = path.join(path.dirname(dbFile), "admin-settings.json");

function loadAdminSettings() {
  try {
    if (fs.existsSync(adminSettingsFile)) {
      const parsed = JSON.parse(fs.readFileSync(adminSettingsFile, "utf8"));
      return { allowNewAccounts: parsed.allowNewAccounts === true };
    }
  } catch (e) {
    console.error("Failed to load admin settings:", e.message);
  }
  return { allowNewAccounts: process.env.ALLOW_REGISTRATION === "true" || false };
}

let adminSettings = loadAdminSettings();

function saveAdminSettings() {
  try {
    fs.writeFileSync(adminSettingsFile, JSON.stringify(adminSettings, null, 2));
  } catch (e) {
    console.error("Failed to save admin settings:", e.message);
  }
}

// Get admin settings
app.get("/api/admin/settings", auth, adminOnly, (_req, res) => {
  res.json(adminSettings);
});

// Update admin settings
app.patch("/api/admin/settings", auth, adminOnly, (req, res) => {
  const { allowNewAccounts } = req.body || {};

  if (typeof allowNewAccounts === 'boolean') {
    adminSettings.allowNewAccounts = allowNewAccounts;
    saveAdminSettings();
  }

  res.json(adminSettings);
});

// Check if new account creation is allowed (public endpoint)
app.get("/api/admin/allow-registration", (_req, res) => {
  res.json({ allowNewAccounts: adminSettings.allowNewAccounts });
});

// Include a rough storage usage estimate (bytes) for each user
// This sums the LENGTH() of relevant TEXT columns across a user's notes.
// It’s an approximation (UTF-8 chars ≈ bytes, and data-URL images are strings).
const listAllUsers = db.prepare(`
  SELECT
    u.id,
    u.name,
    u.email,
    u.created_at,
    u.is_admin,
    COUNT(n.id) AS notes,
    COALESCE(SUM(
      COALESCE(LENGTH(n.title),0) +
      COALESCE(LENGTH(n.content),0) +
      COALESCE(LENGTH(n.items_json),0) +
      COALESCE(LENGTH(n.tags_json),0) +
      COALESCE(LENGTH(n.images_json),0)
    ), 0) AS storage_bytes
  FROM users u
  LEFT JOIN notes n ON n.user_id = u.id
  GROUP BY u.id
  ORDER BY u.created_at DESC
`);

app.get("/api/admin/users", auth, adminOnly, (_req, res) => {
  const rows = listAllUsers.all();
  res.json(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      is_admin: !!r.is_admin,
      notes: Number(r.notes || 0),
      storage_bytes: Number(r.storage_bytes || 0),
      created_at: r.created_at,
    }))
  );
});

// Search users endpoint for collaboration
const searchUsersStmt = db.prepare(`
  SELECT id, name, email 
  FROM users 
  WHERE (name LIKE ? OR email LIKE ?)
  ORDER BY name ASC
  LIMIT 50
`);
app.get("/api/users/search", auth, (req, res) => {
  const query = String(req.query.q || "").trim();
  // Require at least 3 characters: never list all users with an empty query (S4)
  if (query.length < 3) return res.json([]);
  const searchTerm = `%${query}%`;
  const rows = searchUsersStmt.all(searchTerm, searchTerm);
  res.json(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
    }))
  );
});

const deleteUserStmt = db.prepare("DELETE FROM users WHERE id = ?");
app.delete("/api/admin/users/:id", auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    return res.status(400).json({ error: "You cannot delete yourself." });
  }
  const target = getUserById.get(id);
  if (!target) return res.status(404).json({ error: "User not found" });

  const adminCount = db.prepare("SELECT COUNT(*) AS c FROM users WHERE is_admin=1").get().c;
  if (target.is_admin && adminCount <= 1) {
    return res.status(400).json({ error: "Cannot delete the last admin." });
  }

  deleteUserStmt.run(id);
  res.json({ ok: true });
});

// Create user from admin panel
app.post("/api/admin/users", auth, adminOnly, (req, res) => {
  const { name, email, password, is_admin } = req.body || {};

  if (!name || !email || !password) {
    return res.status(400).json({ error: "Name, email, and password are required." });
  }

  if (getUserByEmail.get(email)) {
    return res.status(409).json({ error: "Email already registered." });
  }

  const hash = bcrypt.hashSync(password, 10);
  const info = insertUser.run(name.trim(), email.trim(), hash, nowISO());

  // Set admin status if specified
  if (is_admin) {
    const mkAdmin = db.prepare("UPDATE users SET is_admin=1 WHERE id=?");
    mkAdmin.run(info.lastInsertRowid);
  }

  const user = getUserById.get(info.lastInsertRowid);
  res.status(201).json({
    id: user.id,
    name: user.name,
    email: user.email,
    is_admin: !!user.is_admin,
    created_at: user.created_at,
  });
});

// Update user from admin panel
app.patch("/api/admin/users/:id", auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const { name, email, password, is_admin } = req.body || {};

  // Cannot update yourself to non-admin if you're the only admin
  if (id === req.user.id && is_admin === false) {
    const adminCount = db.prepare("SELECT COUNT(*) AS c FROM users WHERE is_admin=1").get().c;
    if (adminCount <= 1) {
      return res.status(400).json({ error: "Cannot remove admin status from the last admin." });
    }
  }

  // Check if user exists
  const existing = getUserById.get(id);
  if (!existing) {
    return res.status(404).json({ error: "User not found" });
  }

  // Check if email is already taken by another user
  if (email && email !== existing.email) {
    const emailCheck = getUserByEmail.get(email);
    if (emailCheck && emailCheck.id !== id) {
      return res.status(409).json({ error: "Email already in use by another user." });
    }
  }

  // Prepare update query
  const updates = [];
  const params = [];

  if (name !== undefined) {
    updates.push("name = ?");
    params.push(name.trim());
  }

  if (email !== undefined) {
    updates.push("email = ?");
    params.push(email.trim());
  }

  if (password) {
    updates.push("password_hash = ?");
    params.push(bcrypt.hashSync(password, 10));
  }

  if (is_admin !== undefined) {
    updates.push("is_admin = ?");
    params.push(is_admin ? 1 : 0);
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: "No valid fields to update." });
  }

  // Execute update
  const updateStmt = db.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`);
  params.push(id);
  const result = updateStmt.run(...params);

  if (result.changes === 0) {
    return res.status(404).json({ error: "User not found" });
  }

  // Return updated user data
  const updatedUser = getUserById.get(id);
  res.json({
    id: updatedUser.id,
    name: updatedUser.name,
    email: updatedUser.email,
    is_admin: !!updatedUser.is_admin,
    created_at: updatedUser.created_at,
  });
});


// ---------- Assistant (chat via per-user Hermes) ----------
// Each user has their own Hermes container (single-tenant). A host-side waker
// service starts/stops containers on demand; idle instances are stopped after
// ASSISTANT_IDLE_MINUTES to keep VPS memory usage low.
const HERMES_BASE_TEMPLATE = process.env.HERMES_BASE_TEMPLATE || "http://hermes-u{id}:8642";
const HERMES_WAKER_URL = (process.env.HERMES_WAKER_URL || "").replace(/\/+$/, "");
const HERMES_WAKER_TOKEN = process.env.HERMES_WAKER_TOKEN || "";
const ASSISTANT_IDLE_MS = Math.max(0, Number(process.env.ASSISTANT_IDLE_MINUTES || 15)) * 60 * 1000;
const ASSISTANT_MAX_MESSAGES = 60;
const ASSISTANT_MAX_CHARS = 40000;

// Google Calendar OAuth
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "";
const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_CALENDAR_API_URL = "https://www.googleapis.com/calendar/v3";
const DEFAULT_TIMEZONE = "America/Bogota";

function generateOAuthState(userId) {
  const payload = { uid: userId, nonce: crypto.randomBytes(16).toString("hex") };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "10m" });
}

function verifyOAuthState(state) {
  try {
    return jwt.verify(state, JWT_SECRET);
  } catch {
    return null;
  }
}

async function exchangeGoogleCode(code) {
  const params = new URLSearchParams({
    code,
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    redirect_uri: GOOGLE_REDIRECT_URI,
    grant_type: "authorization_code",
  });
  const res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Google token exchange failed: ${res.status} ${text}`);
  }
  return res.json();
}

async function refreshGoogleAccessToken(refreshToken) {
  const params = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    grant_type: "refresh_token",
  });
  const res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Google refresh failed: ${res.status} ${text}`);
  }
  return res.json();
}

async function fetchGoogleUserInfo(accessToken) {
  const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Google userinfo failed: ${res.status}`);
  }
  return res.json();
}

const getCalendarSecrets = db.prepare(
  `SELECT google_refresh_token_enc, google_access_token_enc, google_token_expires_at,
          google_calendar_connected, google_calendar_email
   FROM user_secrets WHERE user_id = ?`
);

const setGoogleTokens = db.prepare(
  `UPDATE user_secrets
   SET google_refresh_token_enc = @refresh_enc,
       google_access_token_enc = @access_enc,
       google_token_expires_at = @expires_at,
       google_calendar_connected = @connected,
       google_calendar_email = @email,
       updated_at = @updated_at
   WHERE user_id = @user_id`
);

const clearGoogleTokens = db.prepare(
  `UPDATE user_secrets
   SET google_refresh_token_enc = NULL,
       google_access_token_enc = NULL,
       google_token_expires_at = NULL,
       google_calendar_connected = 0,
       google_calendar_email = NULL,
       updated_at = @updated_at
   WHERE user_id = @user_id`
);

async function getValidAccessToken(userId) {
  const row = getCalendarSecrets.get(userId);
  if (!row || !row.google_calendar_connected) {
    throw new Error("Google Calendar not connected");
  }
  const accessToken = decryptSecret(row.google_access_token_enc);
  const expiresAt = row.google_token_expires_at ? new Date(row.google_token_expires_at) : null;
  const now = new Date();
  if (expiresAt && expiresAt > new Date(now.getTime() + 60000)) {
    return accessToken;
  }
  const refreshToken = decryptSecret(row.google_refresh_token_enc);
  const refreshed = await refreshGoogleAccessToken(refreshToken);
  const newAccessToken = refreshed.access_token;
  const newExpiresAt = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();
  setGoogleTokens.run({
    refresh_enc: row.google_refresh_token_enc, // keep existing
    access_enc: encryptSecret(newAccessToken),
    expires_at: newExpiresAt,
    connected: 1,
    email: row.google_calendar_email,
    updated_at: nowISO(),
    user_id: userId,
  });
  return newAccessToken;
}

async function googleCalendarFetch(userId, path, options = {}) {
  const accessToken = await getValidAccessToken(userId);
  const url = `${GOOGLE_CALENDAR_API_URL}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    signal: options.signal || AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Google Calendar API ${options.method || "GET"} ${path} → ${res.status}: ${text}`);
  }
  return res.status === 204 ? null : res.json();
}

function toBogotaISO(date = new Date()) {
  return date.toLocaleString("sv-SE", { timeZone: DEFAULT_TIMEZONE }).replace(" ", "T") + "-05:00";
}

function startOfDayInBogota(date = new Date()) {
  const d = new Date(date.toLocaleString("en-US", { timeZone: DEFAULT_TIMEZONE }));
  d.setHours(0, 0, 0, 0);
  return toBogotaISO(d);
}

function endOfDayInBogota(date = new Date()) {
  const d = new Date(date.toLocaleString("en-US", { timeZone: DEFAULT_TIMEZONE }));
  d.setHours(23, 59, 59, 999);
  return toBogotaISO(d);
}

function hermesBase(userId) {
  return HERMES_BASE_TEMPLATE.replace("{id}", String(userId));
}

async function wakerRequest(pathname, method = "POST", body = null) {
  if (!HERMES_WAKER_URL) throw new Error("HERMES_WAKER_URL no configurada");
  const headers = { Authorization: `Bearer ${HERMES_WAKER_TOKEN}` };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${HERMES_WAKER_URL}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`waker HTTP ${res.status}${data?.error ? `: ${data.error}` : ""}`);
  }
  return data;
}

async function hermesHealthy(userId, timeoutMs = 2000) {
  try {
    const res = await fetch(`${hermesBase(userId)}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureHermesRunning(userId) {
  if (await hermesHealthy(userId)) return true;
  try {
    await wakerRequest(`/instances/${userId}/start`);
  } catch (err) {
    console.error("assistant waker start error:", err.message);
  }
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (await hermesHealthy(userId)) return true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return false;
}

const assistantLastActivity = new Map();
if (ASSISTANT_IDLE_MS > 0 && HERMES_WAKER_URL) {
  const checkInterval = Math.min(ASSISTANT_IDLE_MS, 60000);
  const idleTimer = setInterval(() => {
    const cutoff = Date.now() - ASSISTANT_IDLE_MS;
    for (const [userId, lastAt] of assistantLastActivity.entries()) {
      if (lastAt < cutoff) {
        assistantLastActivity.delete(userId);
        wakerRequest(`/instances/${userId}/stop`).catch(() => {});
      }
    }
  }, checkInterval);
  if (idleTimer.unref) idleTimer.unref();
}

const assistantChatLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => `u${req.user?.id ?? "anon"}`,
  message: { error: "Demasiadas solicitudes al asistente. Probá de nuevo en unos minutos." },
});

app.get("/api/assistant/status", auth, (req, res) => {
  const row = getUserSecrets.get(req.user.id);
  res.json({
    enabled: vaultReady,
    configured: !!(row && row.llm_key_enc && row.hermes_key_enc),
    provider: row?.llm_provider || null,
    model: row?.llm_model || null,
  });
});

app.post("/api/assistant/chat", auth, assistantChatLimiter, async (req, res) => {
  if (req.apiKey) {
    return res.status(403).json({ error: "Usá una sesión de la app para el asistente." });
  }
  if (!vaultReady) {
    return res.status(503).json({ error: "El asistente no está configurado en el servidor." });
  }
  const row = getUserSecrets.get(req.user.id);
  if (!row?.llm_key_enc) {
    return res.status(409).json({
      error: "Configurá tu API key del asistente para empezar a usarlo.",
      code: "llm_key_missing",
    });
  }
  if (!row?.hermes_key_enc) {
    return res.status(409).json({
      error: "El asistente todavía no está habilitado para tu cuenta.",
      code: "assistant_not_provisioned",
    });
  }
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : null;
  if (!messages || messages.length === 0) {
    return res.status(400).json({ error: "Faltan mensajes." });
  }
  if (messages.length > ASSISTANT_MAX_MESSAGES) {
    return res.status(400).json({ error: "La conversación es demasiado larga." });
  }
  let totalChars = 0;
  const clean = messages.map((m) => {
    const role = m?.role === "assistant" ? "assistant" : m?.role === "system" ? "system" : "user";
    const content = typeof m?.content === "string" ? m.content : "";
    totalChars += content.length;
    return { role, content };
  });

  const systemMessage = {
    role: "system",
    content:
      `Eres el asistente personal de Glass Keep. La hora actual del usuario es ${toBogotaISO(new Date())} (zona horaria America/Bogota).\n\n` +
      `Pautas:\n` +
      `- Antes de crear o consultar eventos en Google Calendar, usá las herramientas disponibles.\n` +
      `- Cuando el usuario diga "inicio jornada laboral", usá la herramienta \`start_workday\` para registrar el inicio.\n` +
      `- Cuando diga "fin jornada laboral", usá la herramienta \`end_workday\` para cerrar la jornada abierta de hoy.\n` +
      `- Siempre confirmá los detalles (título, hora, descripción) antes de crear un evento que no sea de jornada.\n` +
      `- Para cumpleaños, aniversarios y fechas especiales que se repiten cada año, usá la herramienta \`create_birthday_event\` (crea el evento a las 09:00 con avisos el día anterior y el día del evento).\n` +
      `- Si el usuario no tiene Google Calendar conectado, explicale cómo hacerlo desde Configuración.`,
  };
  const cleanWithSystem = [systemMessage, ...clean];
  totalChars += systemMessage.content.length;

  if (totalChars > ASSISTANT_MAX_CHARS) {
    return res.status(400).json({ error: "El contexto enviado es demasiado grande." });
  }
  if (cleanWithSystem[cleanWithSystem.length - 1].role !== "user") {
    return res.status(400).json({ error: "El último mensaje debe ser del usuario." });
  }

  const running = await ensureHermesRunning(req.user.id);
  if (!running) {
    return res.status(503).json({ error: "El asistente no está disponible en este momento." });
  }

  let hermesKey;
  try {
    hermesKey = decryptSecret(row.hermes_key_enc);
  } catch {
    return res.status(503).json({ error: "La credencial del asistente es inválida." });
  }

  assistantLastActivity.set(req.user.id, Date.now());

  const controller = new AbortController();
  req.on("close", () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(`${hermesBase(req.user.id)}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hermesKey}`,
      },
      body: JSON.stringify({ model: "hermes-agent", stream: true, messages: cleanWithSystem }),
      signal: controller.signal,
    });
  } catch (err) {
    if (!controller.signal.aborted) {
      console.error("assistant upstream error:", err.message);
    }
    return res.status(502).json({ error: "No se pudo contactar al asistente." });
  }
  if (!upstream.ok || !upstream.body) {
    return res.status(502).json({ error: "El asistente devolvió un error." });
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  try {
    res.setHeader("X-Accel-Buffering", "no");
  } catch {
    /* headers already flushed */
  }
  if (res.flushHeaders) res.flushHeaders();

  try {
    for await (const chunk of upstream.body) {
      if (controller.signal.aborted) break;
      res.write(chunk);
    }
  } catch {
    /* upstream ended or client aborted */
  }
  res.end();
});

// ---------- Google Calendar OAuth endpoints ----------
app.get("/api/calendar/status", auth, (req, res) => {
  const row = getCalendarSecrets.get(req.user.id);
  res.json({
    connected: !!(row && row.google_calendar_connected),
    email: row?.google_calendar_email || null,
  });
});

app.get("/api/calendar/auth-url", auth, (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_REDIRECT_URI) {
    console.error("[calendar auth-url] missing env vars");
    return res.status(503).json({ error: "Google OAuth not configured on server." });
  }
  const state = generateOAuthState(req.user.id);
  const url =
    `${GOOGLE_OAUTH_AUTH_URL}?` +
    new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: GOOGLE_REDIRECT_URI,
      response_type: "code",
      scope: GOOGLE_CALENDAR_SCOPE,
      access_type: "offline",
      prompt: "consent",
      state,
    }).toString();
  res.json({ url });
});

app.get("/api/calendar/callback", async (req, res) => {
  const { code, state } = req.query;
  if (!code || !state) {
    console.error("[calendar callback] missing code or state");
    return res.status(400).send("Missing code or state.");
  }
  const payload = verifyOAuthState(state);
  if (!payload || !payload.uid) {
    console.error("[calendar callback] invalid state");
    return res.status(400).send("Invalid or expired state.");
  }
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) {
    return res.status(503).send("Google OAuth not configured.");
  }
  try {
    const tokenData = await exchangeGoogleCode(code);
    if (!tokenData.refresh_token) {
      console.error("[calendar callback] missing refresh_token");
      return res.status(400).send("Google did not return a refresh token. Please revoke access and try again.");
    }
    setGoogleTokens.run({
      refresh_enc: encryptSecret(tokenData.refresh_token),
      access_enc: encryptSecret(tokenData.access_token),
      expires_at: new Date(Date.now() + tokenData.expires_in * 1000).toISOString(),
      connected: 1,
      email: null,
      updated_at: nowISO(),
      user_id: payload.uid,
    });
    const redirectBase = GOOGLE_REDIRECT_URI.replace("/api/calendar/callback", "");
    res.redirect(`${redirectBase}/#/settings?calendar=connected`);
  } catch (err) {
    console.error("[calendar callback] error:", err.message);
    res.status(500).send(`Failed to connect Google Calendar: ${err.message}`);
  }
});

app.post("/api/calendar/disconnect", auth, async (req, res) => {
  const row = getCalendarSecrets.get(req.user.id);
  if (row?.google_refresh_token_enc) {
    try {
      const refreshToken = decryptSecret(row.google_refresh_token_enc);
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }).toString(),
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      console.error("revoke token error:", err.message);
    }
  }
  clearGoogleTokens.run({ updated_at: nowISO(), user_id: req.user.id });
  res.json({ disconnected: true });
});

// ---------- Calendar REST endpoints ----------
function normalizeCalendarRangeParam(value, endOfDay) {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim();
  // "YYYY-MM-DD" → RFC3339 en hora de Bogotá
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return `${v}T${endOfDay ? "23:59:59" : "00:00:00"}-05:00`;
  }
  // ISO sin zona horaria → agregar offset de Bogotá
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v)) {
    return `${v.length === 16 ? `${v}:00` : v}-05:00`;
  }
  return v;
}

app.get("/api/calendar/events", auth, async (req, res) => {
  try {
    const timeMin = normalizeCalendarRangeParam(req.query.timeMin, false) || startOfDayInBogota();
    const timeMax = normalizeCalendarRangeParam(req.query.timeMax, true) || endOfDayInBogota();
    const maxResults = Math.min(250, Math.max(1, Number(req.query.maxResults) || 50));
    const data = await googleCalendarFetch(
      req.user.id,
      `/calendars/primary/events?${new URLSearchParams({
        timeMin,
        timeMax,
        maxResults: String(maxResults),
        singleEvents: "true",
        orderBy: "startTime",
      }).toString()}`
    );
    res.json({
      items: (data.items || []).map((ev) => ({
        id: ev.id,
        summary: ev.summary,
        start: ev.start,
        end: ev.end,
        status: ev.status,
        reminders: ev.reminders,
        extendedProperties: ev.extendedProperties,
      })),
    });
  } catch (err) {
    console.error("list events error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

function parseCalendarStart(start) {
  if (!start) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return { type: "date", value: start };
  }
  const d = new Date(start);
  if (isNaN(d.getTime())) return null;
  return { type: "dateTime", value: toBogotaISO(d) };
}

function buildCalendarEnd(startParsed, end) {
  if (startParsed.type === "date") {
    if (end && /^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return { type: "date", value: end };
    }
    const next = new Date(`${startParsed.value}T00:00:00`);
    next.setDate(next.getDate() + 1);
    return { type: "date", value: next.toISOString().slice(0, 10) };
  }
  const d = end ? new Date(end) : new Date(new Date(startParsed.value).getTime() + 60 * 60 * 1000);
  if (isNaN(d.getTime())) return null;
  return { type: "dateTime", value: toBogotaISO(d) };
}

function sanitizeReminders(reminders) {
  if (!Array.isArray(reminders) || reminders.length === 0) return null;
  const valid = reminders
    .filter((r) => r && typeof r.minutes === "number" && r.minutes >= 0 && r.minutes <= 40320)
    .map((r) => ({
      method: r.method === "email" ? "email" : "popup",
      minutes: Math.floor(r.minutes),
    }))
    .slice(0, 5);
  return valid.length ? valid : null;
}

function buildCalendarEvent(summary, start, end, description, reminders) {
  const startParsed = parseCalendarStart(start);
  if (!startParsed) throw new Error("Invalid start date");
  const endParsed = buildCalendarEnd(startParsed, end);
  if (!endParsed) throw new Error("Invalid end date");
  const isAllDay = startParsed.type === "date";
  const custom = sanitizeReminders(reminders);
  const event = {
    summary,
    description: description || "",
    reminders: {
      useDefault: false,
      overrides: custom || [{ method: "popup", minutes: isAllDay ? 900 : 60 }],
    },
  };
  if (isAllDay) {
    event.start = { date: startParsed.value };
    event.end = { date: endParsed.value };
  } else {
    event.start = { dateTime: startParsed.value, timeZone: DEFAULT_TIMEZONE };
    event.end = { dateTime: endParsed.value, timeZone: DEFAULT_TIMEZONE };
  }
  return event;
}

app.post("/api/calendar/events", auth, async (req, res) => {
  try {
    const { summary, start, end, description, reminders } = req.body || {};
    if (!summary || !start) {
      return res.status(400).json({ error: "summary and start are required" });
    }
    const event = buildCalendarEvent(summary, start, end, description, reminders);
    const data = await googleCalendarFetch(req.user.id, "/calendars/primary/events", {
      method: "POST",
      body: JSON.stringify(event),
    });
    res.json({
      id: data.id,
      summary: data.summary,
      start: data.start,
      end: data.end,
      status: data.status,
      reminders: data.reminders,
    });
  } catch (err) {
    console.error("create event error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/calendar/time", auth, (req, res) => {
  const timezone = req.query.timezone || DEFAULT_TIMEZONE;
  try {
    const now = new Date();
    const iso = now.toLocaleString("sv-SE", { timeZone: timezone }).replace(" ", "T") + "-05:00";
    res.json({ timezone, now: iso });
  } catch (err) {
    res.status(400).json({ error: `Invalid timezone: ${err.message}` });
  }
});

app.get("/api/calendar/workday", auth, async (req, res) => {
  try {
    const timeMin = startOfDayInBogota();
    const timeMax = endOfDayInBogota();
    const data = await googleCalendarFetch(
      req.user.id,
      `/calendars/primary/events?${new URLSearchParams({
        timeMin,
        timeMax,
        q: "Jornada laboral",
        singleEvents: "true",
        orderBy: "startTime",
      }).toString()}`
    );
    const events = data.items || [];
    const open = events.find(
      (ev) =>
        ev.extendedProperties?.private?.glassKeepWorkday === "true" &&
        ev.end?.dateTime &&
        new Date(ev.end.dateTime).getTime() - new Date(ev.start.dateTime).getTime() <= 2 * 60 * 1000
    );
    res.json({
      open: !!open,
      event: open
        ? { id: open.id, summary: open.summary, start: open.start.dateTime, end: open.end.dateTime }
        : null,
    });
  } catch (err) {
    console.error("workday status error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post("/api/calendar/workday/start", auth, async (req, res) => {
  try {
    const existing = await googleCalendarFetch(
      req.user.id,
      `/calendars/primary/events?${new URLSearchParams({
        timeMin: startOfDayInBogota(),
        timeMax: endOfDayInBogota(),
        q: "Jornada laboral",
        singleEvents: "true",
      }).toString()}`
    );
    const events = existing.items || [];
    const alreadyOpen = events.find(
      (ev) =>
        ev.extendedProperties?.private?.glassKeepWorkday === "true" &&
        ev.end?.dateTime &&
        new Date(ev.end.dateTime).getTime() - new Date(ev.start.dateTime).getTime() <= 2 * 60 * 1000
    );
    if (alreadyOpen) {
      return res.status(409).json({ error: "Ya hay una jornada abierta hoy.", event: alreadyOpen });
    }
    const start = new Date();
    const end = new Date(start.getTime() + 60 * 1000);
    const data = await googleCalendarFetch(req.user.id, "/calendars/primary/events", {
      method: "POST",
      body: JSON.stringify({
        summary: "Jornada laboral",
        description: "Inicio de jornada laboral registrado por Glass Keep",
        start: { dateTime: toBogotaISO(start), timeZone: DEFAULT_TIMEZONE },
        end: { dateTime: toBogotaISO(end), timeZone: DEFAULT_TIMEZONE },
        extendedProperties: { private: { glassKeepWorkday: "true" } },
      }),
    });
    res.json({ id: data.id, summary: data.summary, start: data.start, end: data.end });
  } catch (err) {
    console.error("start workday error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post("/api/calendar/workday/end", auth, async (req, res) => {
  try {
    const endTime = req.body?.end ? new Date(req.body.end) : new Date();
    const data = await googleCalendarFetch(
      req.user.id,
      `/calendars/primary/events?${new URLSearchParams({
        timeMin: startOfDayInBogota(),
        timeMax: endOfDayInBogota(),
        q: "Jornada laboral",
        singleEvents: "true",
      }).toString()}`
    );
    const events = data.items || [];
    const open = events.find(
      (ev) =>
        ev.extendedProperties?.private?.glassKeepWorkday === "true" &&
        ev.end?.dateTime &&
        new Date(ev.end.dateTime).getTime() - new Date(ev.start.dateTime).getTime() <= 2 * 60 * 1000
    );
    if (!open) {
      return res.status(404).json({ error: "No hay una jornada abierta para hoy." });
    }
    const updated = await googleCalendarFetch(
      req.user.id,
      `/calendars/primary/events/${encodeURIComponent(open.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          end: { dateTime: toBogotaISO(endTime), timeZone: DEFAULT_TIMEZONE },
        }),
      }
    );
    res.json({ id: updated.id, summary: updated.summary, start: updated.start, end: updated.end });
  } catch (err) {
    console.error("end workday error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

app.patch("/api/calendar/events/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { summary, start, end, description, reminders } = req.body || {};
    const payload = {};
    if (summary !== undefined) payload.summary = summary;
    if (description !== undefined) payload.description = description;
    if (start !== undefined || end !== undefined) {
      let existing = null;
      if (start === undefined || end === undefined) {
        existing = await googleCalendarFetch(
          req.user.id,
          `/calendars/primary/events/${encodeURIComponent(id)}`
        );
      }
      const effectiveStart =
        start !== undefined ? start : existing.start?.dateTime || existing.start?.date;
      const effectiveEnd =
        end !== undefined ? end : existing.end?.dateTime || existing.end?.date;
      const event = buildCalendarEvent(
        summary || "(sin título)",
        effectiveStart,
        effectiveEnd,
        description || "",
        reminders
      );
      payload.start = event.start;
      payload.end = event.end;
      if (reminders !== undefined || !existing || !existing.reminders) {
        payload.reminders = event.reminders;
      }
      if (summary === undefined) delete payload.summary;
      if (description === undefined) delete payload.description;
    } else if (reminders !== undefined) {
      const custom = sanitizeReminders(reminders);
      if (!custom) {
        return res.status(400).json({ error: "Invalid reminders" });
      }
      payload.reminders = { useDefault: false, overrides: custom };
    }
    if (Object.keys(payload).length === 0) {
      return res.status(400).json({ error: "No fields to update" });
    }
    const data = await googleCalendarFetch(req.user.id, `/calendars/primary/events/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    res.json({
      id: data.id,
      summary: data.summary,
      start: data.start,
      end: data.end,
      reminders: data.reminders,
    });
  } catch (err) {
    console.error("patch event error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

app.delete("/api/calendar/events/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    await googleCalendarFetch(req.user.id, `/calendars/primary/events/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    res.json({ deleted: true, id });
  } catch (err) {
    console.error("delete event error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// ---------- Health ----------
app.get("/api/health", (_req, res) => res.json({ ok: true, env: NODE_ENV }));

// ---------- Static (production) ----------
if (NODE_ENV === "production") {
  const dist = path.join(__dirname, "..", "dist");
  app.use(express.static(dist));
  // Express 5 / path-to-regexp v8: named wildcard replaces bare "*"
  app.get("/{*splat}", (_req, res) => {
    res.sendFile(path.join(dist, "index.html"));
  });
}

// ---------- Listen ----------
app.listen(PORT, "0.0.0.0", () => {
  console.log(`API listening on http://0.0.0.0:${PORT}  (env=${NODE_ENV})`);
});
