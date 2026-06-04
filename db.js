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
    id           TEXT PRIMARY KEY,
    username     TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  );
`);

// Seed default admin user if no users exist
const userCount = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
if (!userCount) {
  const defaultPassword = 'admin123';
  const hash = bcrypt.hashSync(defaultPassword, 10);
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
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

module.exports = db;
