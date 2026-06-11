const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const db = new Database(path.join(__dirname, 'planner.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS companies (
    id      TEXT PRIMARY KEY,
    name    TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    color   TEXT NOT NULL DEFAULT '#3498db',
    notes   TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS clients (
    id    TEXT PRIMARY KEY,
    name  TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3498db'
  );

  CREATE TABLE IF NOT EXISTS items (
    id         TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    client_id  TEXT NOT NULL REFERENCES clients(id)  ON DELETE CASCADE,
    start      TEXT NOT NULL,
    end        TEXT NOT NULL,
    notes      TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0
  );
`);

// ── Migrations users ──────────────────────────────────────────────
try { db.prepare('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0').run(); } catch {}
try { db.prepare("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'modifier'").run(); } catch {}
try { db.prepare("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''").run(); } catch {}
// Migrate is_admin → role
try { db.prepare("UPDATE users SET role='admin' WHERE is_admin=1 AND role='modifier'").run(); } catch {}

// ── Migrations items ──────────────────────────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN label TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN description TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'devis_signe'").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN reminder_sent INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN reminder_5d_sent INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN reminder_1d_sent INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN extension_end TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN custom_color TEXT DEFAULT NULL").run(); } catch {}

// ── Migrations clients ────────────────────────────────────────────
try { db.prepare("ALTER TABLE clients ADD COLUMN phone TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN email TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN address TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN notes TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN revenue REAL NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN phones TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN emails TEXT NOT NULL DEFAULT '[]'").run(); } catch {}

// Migrer phone/email existants vers phones/emails JSON
try {
  const toMigrate = db.prepare("SELECT id, phone, email, phones, emails FROM clients").all();
  for (const cl of toMigrate) {
    let phones = [];
    let emails = [];
    try { phones = JSON.parse(cl.phones); } catch {}
    try { emails = JSON.parse(cl.emails); } catch {}
    if (!phones.length && cl.phone) {
      db.prepare("UPDATE clients SET phones=? WHERE id=?").run(JSON.stringify([cl.phone]), cl.id);
    }
    if (!emails.length && cl.email) {
      db.prepare("UPDATE clients SET emails=? WHERE id=?").run(JSON.stringify([cl.email]), cl.id);
    }
  }
} catch {}

// ── Migrations companies ──────────────────────────────────────────
try { db.prepare("ALTER TABLE companies ADD COLUMN website TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE companies ADD COLUMN phones TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
try { db.prepare("ALTER TABLE companies ADD COLUMN emails TEXT NOT NULL DEFAULT '[]'").run(); } catch {}

// ── Migrations items (custom_color) ───────────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN custom_color TEXT DEFAULT NULL").run(); } catch {}

// ── Migrations items (depends_on) ─────────────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'").run(); } catch {}

// ── Migrations items (création différée) ──────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN created_at TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN notif_creation_sent INTEGER NOT NULL DEFAULT 0").run(); } catch {}
// Les items déjà existants avant cette migration sont considérés comme déjà notifiés
try { db.prepare("UPDATE items SET notif_creation_sent=1 WHERE notif_creation_sent=0 AND created_at IS NULL").run(); } catch {}

// ── History table ─────────────────────────────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
)`);

// ── Seed default admin ────────────────────────────────────────────
const userCount = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
if (!userCount) {
  const defaultPassword = 'admin123';
  const hash = bcrypt.hashSync(defaultPassword, 10);
  db.prepare("INSERT INTO users (id, username, password_hash, is_admin, role) VALUES (?, ?, ?, 1, 'admin')")
    .run(crypto.randomBytes(6).toString('hex'), 'admin', hash);
  console.log('');
  console.log('========================================');
  console.log('  Utilisateur créé :');
  console.log('  Login    : admin');
  console.log('  Mot de passe : admin123');
  console.log('  ⚠️  Changez ce mot de passe !');
  console.log('========================================');
  console.log('');
}

// S'assurer qu'il existe toujours au moins un admin
const adminCount = db.prepare("SELECT COUNT(*) as n FROM users WHERE role='admin'").get().n;
if (!adminCount) {
  db.prepare("UPDATE users SET role='admin', is_admin=1 WHERE username='admin'").run();
}

module.exports = db;
