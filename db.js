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
    notes   TEXT NOT NULL DEFAULT '',
    siret   TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS clients (
    id    TEXT PRIMARY KEY,
    name  TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3498db',
    siret TEXT NOT NULL DEFAULT ''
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
try { db.prepare("ALTER TABLE users ADD COLUMN company_id TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE users ADD COLUMN first_name TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE users ADD COLUMN last_name TEXT NOT NULL DEFAULT ''").run(); } catch {}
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
try { db.prepare("ALTER TABLE clients ADD COLUMN civility TEXT NOT NULL DEFAULT 'M.'").run(); } catch {}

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
try { db.prepare("ALTER TABLE companies ADD COLUMN siret TEXT NOT NULL DEFAULT ''").run(); } catch {}

// ── Migrations items (custom_color) ───────────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN custom_color TEXT DEFAULT NULL").run(); } catch {}

// ── Migrations quotes ─────────────────────────────────────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN files TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN company_name TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN downloaded_at TEXT DEFAULT NULL").run(); } catch {}
// ── Migrations quotes (signature électronique) ────────────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_token TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_requested_at TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_signed_at TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_name TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_ip TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_ua TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_pdf_hash TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN signature_audit TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
// ── Migrations quotes (emplacement signature PDF) ─────────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN sig_file_url TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN sig_x REAL DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN sig_y REAL DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN sig_page INTEGER DEFAULT NULL").run(); } catch {}
// ── Migrations quotes (stand-by, non envoyé au client) ─────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN on_hold INTEGER NOT NULL DEFAULT 0").run(); } catch {}
// ── Migrations quotes (statut refusé) ──────────────────────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN refused_at TEXT NOT NULL DEFAULT ''").run(); } catch {}
// ── Migrations quotes (devis temporaire / estimation budgétaire) ──
try { db.prepare("ALTER TABLE quotes ADD COLUMN is_temporary INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN reference TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN temp_data TEXT NOT NULL DEFAULT ''").run(); } catch {}

// ── Migrations items (depends_on) ─────────────────────────────────
try { db.prepare("ALTER TABLE items ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'").run(); } catch {}

// ── Settings table ────────────────────────────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
)`);

// ── Migrations users (initials) ───────────────────────────────────
try { db.prepare("ALTER TABLE users ADD COLUMN initials TEXT NOT NULL DEFAULT ''").run(); } catch {}

// ── Migrations appointments ───────────────────────────────────────
try { db.prepare("ALTER TABLE appointments ADD COLUMN user_ids TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN google_event_id TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN company_ids TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN address TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN color_id TEXT DEFAULT NULL").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE appointments ADD COLUMN title TEXT NOT NULL DEFAULT ''").run(); } catch {}

// ── Migrations clients ─────────────────────────────────────────────
try { db.prepare("ALTER TABLE clients ADD COLUMN civility TEXT NOT NULL DEFAULT 'M.'").run(); } catch {}
try { db.prepare("ALTER TABLE clients ADD COLUMN siret TEXT NOT NULL DEFAULT ''").run(); } catch {}
// Civilité du contact référent quand le client est une entreprise (M. / Mme / M. et Mme)
try { db.prepare("ALTER TABLE clients ADD COLUMN contact_civility TEXT NOT NULL DEFAULT ''").run(); } catch {}
// Clients archivés : affichés à part, en bas de la page clients
try { db.prepare("ALTER TABLE clients ADD COLUMN archived INTEGER NOT NULL DEFAULT 0").run(); } catch {}

// ── History table ─────────────────────────────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
)`);
try { db.prepare("ALTER TABLE history ADD COLUMN type TEXT NOT NULL DEFAULT 'note'").run(); } catch {}
try { db.prepare("ALTER TABLE history ADD COLUMN appointment_id TEXT DEFAULT NULL").run(); } catch {}

// ── Appointments table ────────────────────────────────────────────
// client_id est nullable : un rendez-vous "interne" (is_internal=1) n'a pas de client.
db.exec(`CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  time TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL DEFAULT 60,
  notes TEXT NOT NULL DEFAULT '',
  visio_link TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_at TEXT NOT NULL,
  reminder_24h_sent INTEGER NOT NULL DEFAULT 0,
  followup_72h_sent INTEGER NOT NULL DEFAULT 0,
  is_internal INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT ''
)`);

// Migration : sur une base existante, client_id était NOT NULL — on reconstruit la table pour le rendre nullable
// (nécessaire pour permettre les rendez-vous internes sans client).
try {
  const clientIdCol = db.prepare("PRAGMA table_info(appointments)").all().find(c => c.name === 'client_id');
  if (clientIdCol && clientIdCol.notnull) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      ALTER TABLE appointments RENAME TO appointments_pre_internal_migration;
      CREATE TABLE appointments (
        id TEXT PRIMARY KEY,
        client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        time TEXT NOT NULL DEFAULT '',
        duration_minutes INTEGER NOT NULL DEFAULT 60,
        notes TEXT NOT NULL DEFAULT '',
        visio_link TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'scheduled',
        created_at TEXT NOT NULL,
        reminder_24h_sent INTEGER NOT NULL DEFAULT 0,
        followup_72h_sent INTEGER NOT NULL DEFAULT 0,
        user_ids TEXT NOT NULL DEFAULT '[]',
        google_event_id TEXT DEFAULT NULL,
        company_ids TEXT NOT NULL DEFAULT '[]',
        address TEXT NOT NULL DEFAULT '',
        color_id TEXT DEFAULT NULL,
        is_internal INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO appointments (id, client_id, date, time, duration_minutes, notes, visio_link, status, created_at, reminder_24h_sent, followup_72h_sent, user_ids, google_event_id, company_ids, address, color_id, is_internal, title)
      SELECT id, client_id, date, time, duration_minutes, notes, visio_link, status, created_at, reminder_24h_sent, followup_72h_sent, user_ids, google_event_id, company_ids, address, color_id, is_internal, title
      FROM appointments_pre_internal_migration;
      DROP TABLE appointments_pre_internal_migration;
    `);
    db.pragma('foreign_keys = ON');
  }
} catch (e) {
  console.error('Migration appointments (client_id nullable) échouée :', e.message);
}

// ── Quotes table ──────────────────────────────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL DEFAULT 0,
  file_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'devis_envoye',
  created_at TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT '',
  signed_at TEXT NOT NULL DEFAULT '',
  reminder_w1_sent INTEGER NOT NULL DEFAULT 0,
  reminder_w2_sent INTEGER NOT NULL DEFAULT 0,
  reminder_w3_sent INTEGER NOT NULL DEFAULT 0,
  reminder_w4_sent INTEGER NOT NULL DEFAULT 0,
  on_hold INTEGER NOT NULL DEFAULT 0,
  refused_at TEXT NOT NULL DEFAULT '',
  is_temporary INTEGER NOT NULL DEFAULT 0,
  reference TEXT NOT NULL DEFAULT '',
  temp_data TEXT NOT NULL DEFAULT ''
)`);

// ── Suivi de délivrabilité des mails de devis ─────────────────────
try { db.prepare("ALTER TABLE quotes ADD COLUMN email_status TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN email_error TEXT NOT NULL DEFAULT ''").run(); } catch {}
try { db.prepare("ALTER TABLE quotes ADD COLUMN email_failed_at TEXT NOT NULL DEFAULT ''").run(); } catch {}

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
