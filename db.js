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

// Migration : ajouter is_admin si la colonne n'existe pas encore (DB existante sans cette colonne)
try {
  db.prepare('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0').run();
} catch {}

// Migrations items : label, description, status
try { db.prepare("ALTER TABLE items ADD COLUMN label TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN description TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'devis_signe'").run(); } catch {}

// Migrations clients : phone, email, address, notes
try { db.prepare("ALTER TABLE clients ADD COLUMN phone TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN email TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN address TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN notes TEXT NOT NULL DEFAULT ''").run(); } catch {}

// Seed default admin user if no users exist
const userCount = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
if (!userCount) {
  const defaultPassword = 'admin123';
  const hash = bcrypt.hashSync(defaultPassword, 10);
  db.prepare('INSERT INTO users (id, username, password_hash, is_admin) VALUES (?, ?, ?, 1)')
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

// Migration : s'assurer qu'il existe toujours au moins un admin
const adminCount = db.prepare("SELECT COUNT(*) as n FROM users WHERE is_admin = 1").get().n;
if (!adminCount) {
  db.prepare("UPDATE users SET is_admin = 1 WHERE username = 'admin'").run();
}

module.exports = db;
