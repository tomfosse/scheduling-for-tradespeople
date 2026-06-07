require('dotenv').config();
const express    = require('express');
const session    = require('express-session');
const bcrypt     = require('bcryptjs');
const db         = require('./db');
const path       = require('path');
const crypto     = require('crypto');
const fs         = require('fs');
const cron       = require('node-cron');
const nodemailer = require('nodemailer');

const app  = express();
const PORT = process.env.PORT || 3000;

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

app.use(express.json());

app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' && process.env.HTTPS === 'true',
    maxAge: 8 * 60 * 60 * 1000,
  },
}));

// ── Helpers ───────────────────────────────────────────────────────

function uid() { return crypto.randomBytes(6).toString('hex'); }

const PALETTE = [
  '#e74c3c','#e67e22','#f1c40f','#2ecc71','#1abc9c',
  '#3498db','#2980b9','#9b59b6','#8e44ad','#16a085',
  '#27ae60','#d35400','#c0392b','#2c3e50','#7f8c8d',
];
function randomColor() { return PALETTE[Math.floor(Math.random() * PALETTE.length)]; }

function parseArr(v) {
  if (Array.isArray(v)) return v.filter(Boolean);
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter(Boolean) : []; } catch { return []; }
}

function serializeCompany(row) {
  return {
    ...row,
    phones: parseArr(row.phones),
    emails: parseArr(row.emails),
  };
}

function serializeClient(row) {
  return {
    ...row,
    phones:  parseArr(row.phones),
    emails:  parseArr(row.emails),
    revenue: row.revenue || 0,
  };
}

// ── Auth middleware ───────────────────────────────────────────────

function requireAuth(req, res, next) {
  if (req.session?.userId) return next();
  res.status(401).json({ error: 'Non authentifié.' });
}

function requireAdmin(req, res, next) {
  if (req.session?.role === 'admin') return next();
  res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
}

function requireModifier(req, res, next) {
  const role = req.session?.role;
  if (role === 'admin' || role === 'modifier') return next();
  res.status(403).json({ error: 'Accès en lecture seule.' });
}

// ── Auth routes (publiques) ───────────────────────────────────────

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: 'Identifiants requis.' });

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
  if (!user || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });

  req.session.userId   = user.id;
  req.session.username = user.username;
  req.session.role     = user.role || (user.is_admin ? 'admin' : 'modifier');
  res.json({ ok: true, username: user.username, role: req.session.role, isAdmin: req.session.role === 'admin' });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: 'Non authentifié.' });
  res.json({ username: req.session.username, role: req.session.role, isAdmin: req.session.role === 'admin' });
});

// ── Users (admin only) ───────────────────────────────────────────

app.get('/api/users', requireAuth, requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT id, username, is_admin, role FROM users ORDER BY username').all()
    .map(u => ({ ...u, role: u.role || (u.is_admin ? 'admin' : 'modifier'), isAdmin: u.role === 'admin' || !!u.is_admin })));
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
  const { username, password, role = 'modifier' } = req.body;
  if (!username?.trim() || !password)
    return res.status(400).json({ error: 'Nom d\'utilisateur et mot de passe requis.' });
  if (password.length < 6)
    return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères.' });
  if (!['admin','modifier','viewer'].includes(role))
    return res.status(400).json({ error: 'Rôle invalide.' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim()))
    return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });
  const id   = uid();
  const hash = bcrypt.hashSync(password, 10);
  const isAdmin = role === 'admin' ? 1 : 0;
  db.prepare('INSERT INTO users (id, username, password_hash, is_admin, role) VALUES (?, ?, ?, ?, ?)')
    .run(id, username.trim(), hash, isAdmin, role);
  res.status(201).json({ id, username: username.trim(), role, isAdmin: !!isAdmin });
});

app.put('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  const { username, password, role = 'modifier' } = req.body;
  if (!username?.trim()) return res.status(400).json({ error: 'Le nom d\'utilisateur est requis.' });
  if (!['admin','modifier','viewer'].includes(role))
    return res.status(400).json({ error: 'Rôle invalide.' });
  const existing = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username.trim(), req.params.id);
  if (existing) return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });
  const isAdmin = role === 'admin' ? 1 : 0;

  if (password) {
    if (password.length < 6) return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères.' });
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET username=?, password_hash=?, is_admin=?, role=? WHERE id=?')
      .run(username.trim(), hash, isAdmin, role, req.params.id);
  } else {
    db.prepare('UPDATE users SET username=?, is_admin=?, role=? WHERE id=?')
      .run(username.trim(), isAdmin, role, req.params.id);
  }
  res.json({ id: req.params.id, username: username.trim(), role, isAdmin: !!isAdmin });
});

app.delete('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  if (req.params.id === req.session.userId)
    return res.status(400).json({ error: 'Vous ne pouvez pas supprimer votre propre compte.' });
  const info = db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  res.json({ ok: true });
});

app.post('/api/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword)
    return res.status(400).json({ error: 'Les deux mots de passe sont requis.' });
  if (newPassword.length < 6)
    return res.status(400).json({ error: 'Le nouveau mot de passe doit faire au moins 6 caractères.' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!bcrypt.compareSync(currentPassword, user.password_hash))
    return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
  res.json({ ok: true });
});

// ── Servir login sans auth ────────────────────────────────────────

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// ── Toutes les routes API protégées ──────────────────────────────

app.use('/api', requireAuth);

// ── Static ────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ── Companies ─────────────────────────────────────────────────────

app.get('/api/companies', (req, res) => {
  res.json(db.prepare('SELECT * FROM companies ORDER BY name').all().map(serializeCompany));
});

app.post('/api/companies', requireModifier, (req, res) => {
  const { name, address = '', notes = '', website = '', phones = [], emails = [] } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO companies (id, name, address, color, notes, website, phones, emails) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name.trim(), address.trim(), randomColor(), notes.trim(), website.trim(), JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)));
  res.status(201).json(serializeCompany(db.prepare('SELECT * FROM companies WHERE id = ?').get(id)));
});

app.put('/api/companies/:id', requireModifier, (req, res) => {
  const { name, address = '', notes = '', website = '', phones = [], emails = [] } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE companies SET name=?, address=?, notes=?, website=?, phones=?, emails=? WHERE id=?')
    .run(name.trim(), address.trim(), notes.trim(), website.trim(), JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  res.json(serializeCompany(db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id)));
});

app.delete('/api/companies/:id', requireModifier, (req, res) => {
  const info = db.prepare('DELETE FROM companies WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  res.json({ ok: true });
});

// ── Clients ───────────────────────────────────────────────────────

app.get('/api/clients', (req, res) => {
  res.json(db.prepare('SELECT * FROM clients ORDER BY name').all().map(serializeClient));
});

app.post('/api/clients', requireModifier, (req, res) => {
  const { name, address = '', notes = '', revenue = 0, phones = [], emails = [] } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO clients (id, name, color, address, notes, revenue, phones, emails) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name.trim(), randomColor(), address.trim(), notes.trim(), parseFloat(revenue) || 0, JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)));
  res.status(201).json(serializeClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(id)));
});

app.put('/api/clients/:id', requireModifier, (req, res) => {
  const { name, address = '', notes = '', revenue = 0, phones = [], emails = [] } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE clients SET name=?, address=?, notes=?, revenue=?, phones=?, emails=? WHERE id=?')
    .run(name.trim(), address.trim(), notes.trim(), parseFloat(revenue) || 0, JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  res.json(serializeClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id)));
});

app.delete('/api/clients/:id', requireModifier, (req, res) => {
  const info = db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  res.json({ ok: true });
});

// ── Items ──────────────────────────────────────────────────────────

app.get('/api/items', (req, res) => {
  res.json(db.prepare('SELECT * FROM items ORDER BY start').all()
    .map(r => ({ ...r, companyId: r.company_id, clientId: r.client_id })));
});

app.post('/api/items', requireModifier, (req, res) => {
  const { companyId, clientId, start, end, notes = '', label = '', description = '', status = 'devis_signe' } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  const id = uid();
  db.prepare('INSERT INTO items (id, company_id, client_id, start, end, notes, label, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, companyId, clientId, start, end, notes.trim(), label.trim(), description.trim(), status);
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  res.status(201).json({ ...row, companyId: row.company_id, clientId: row.client_id });
});

app.put('/api/items/:id', requireModifier, (req, res) => {
  const { companyId, clientId, start, end, notes = '', label = '', description = '', status = 'devis_signe' } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  const info = db.prepare('UPDATE items SET company_id=?, client_id=?, start=?, end=?, notes=?, label=?, description=?, status=? WHERE id=?')
    .run(companyId, clientId, start, end, notes.trim(), label.trim(), description.trim(), status, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  res.json({ ...row, companyId: row.company_id, clientId: row.client_id });
});

app.patch('/api/items/:id/status', requireModifier, (req, res) => {
  const { status } = req.body;
  const valid = ['devis_signe', 'chantier_en_cours', 'chantier_termine'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Statut invalide.' });
  const info = db.prepare('UPDATE items SET status=? WHERE id=?').run(status, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  res.json({ ok: true });
});

app.delete('/api/items/:id', requireModifier, (req, res) => {
  const info = db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  res.json({ ok: true });
});

// ── Statut automatique basé sur les dates ─────────────────────────

function autoUpdateStatuses() {
  const today = new Date().toISOString().slice(0, 10);
  db.prepare("UPDATE items SET status='chantier_termine' WHERE end < ?").run(today);
  db.prepare("UPDATE items SET status='chantier_en_cours' WHERE start <= ? AND end >= ?").run(today, today);
  db.prepare("UPDATE items SET status='devis_signe' WHERE start > ?").run(today);
  console.log('[statut-auto] Statuts mis à jour pour', today);
}

autoUpdateStatuses();
cron.schedule('0 0 * * *', autoUpdateStatuses, { timezone: 'Europe/Paris' });

// ── Relances mail ─────────────────────────────────────────────────

function getMailTransport() {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  return nodemailer.createTransport({
    host,
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

async function sendReminderForDays(transport, daysBefore, sentColumn) {
  const target = new Date();
  target.setDate(target.getDate() + daysBefore);
  const targetDate = target.toISOString().slice(0, 10);

  const items = db.prepare(`
    SELECT i.*, c.name AS client_name,
           co.name AS company_name, co.emails AS company_emails
    FROM items i
    LEFT JOIN clients c    ON c.id  = i.client_id
    LEFT JOIN companies co ON co.id = i.company_id
    WHERE i.start = ? AND i.${sentColumn} = 0 AND i.status != 'chantier_termine'
  `).all(targetDate);

  const from = process.env.SMTP_FROM || process.env.SMTP_USER;

  for (const item of items) {
    const emails = parseArr(item.company_emails);
    if (!emails.length) {
      // Marquer comme envoyé quand même pour ne pas réessayer inutilement
      db.prepare(`UPDATE items SET ${sentColumn}=1 WHERE id=?`).run(item.id);
      console.log(`[relances] Aucun email renseigné pour la société du chantier ${item.id}, ignoré.`);
      continue;
    }

    const label   = item.label || 'Sans nom';
    const subject = `Rappel chantier J-${daysBefore} : ${label} — ${item.company_name}`;
    const text    = [
      `Bonjour,`,
      ``,
      `Rappel : le chantier "${label}" démarre dans ${daysBefore} jour${daysBefore > 1 ? 's' : ''}, le ${item.start}.`,
      ``,
      `Client : ${item.client_name || '?'}`,
      item.description ? `Description : ${item.description}` : null,
      item.notes       ? `Notes : ${item.notes}` : null,
      ``,
      `Cordialement,`,
      `Assist Pros`,
    ].filter(l => l !== null).join('\n');

    try {
      await transport.sendMail({ from, to: emails.join(', '), subject, text });
      db.prepare(`UPDATE items SET ${sentColumn}=1 WHERE id=?`).run(item.id);
      console.log(`[relances J-${daysBefore}] Envoyé à ${emails.join(', ')} (chantier ${item.id})`);
    } catch(e) {
      console.error(`[relances J-${daysBefore}] Erreur pour chantier ${item.id}:`, e.message);
    }
  }
}

async function sendReminders() {
  const transport = getMailTransport();
  if (!transport) {
    console.log('[relances] SMTP non configuré, ignoré. Définir SMTP_HOST, SMTP_USER, SMTP_PASS.');
    return;
  }
  await sendReminderForDays(transport, 5, 'reminder_5d_sent');
  await sendReminderForDays(transport, 1, 'reminder_1d_sent');
}

// Tous les jours à 08h00
cron.schedule('0 8 * * *', sendReminders, { timezone: 'Europe/Paris' });

// ── Backup ─────────────────────────────────────────────────────────

const BACKUP_DIR  = path.join(__dirname, 'backups');
const DB_PATH     = path.join(__dirname, 'planner.db');
const BACKUP_KEEP = 30;

function runBackup() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10);
    const dest  = path.join(BACKUP_DIR, `planner-${stamp}.db`);
    fs.copyFileSync(DB_PATH, dest);
    console.log(`[backup] ${dest}`);

    const cutoff = Date.now() - BACKUP_KEEP * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(BACKUP_DIR)) {
      const fp = path.join(BACKUP_DIR, f);
      if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); console.log(`[backup] supprimé ${f}`); }
    }
  } catch (e) {
    console.error('[backup] erreur :', e.message);
  }
}

cron.schedule('0 3 * * *', runBackup, { timezone: 'Europe/Paris' });

app.get('/api/backups', requireAuth, requireAdmin, (req, res) => {
  if (!fs.existsSync(BACKUP_DIR)) return res.json([]);
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.endsWith('.db'))
    .sort().reverse()
    .map(f => ({ name: f, size: fs.statSync(path.join(BACKUP_DIR, f)).size }));
  res.json(files);
});

app.post('/api/backups/run', requireAuth, requireAdmin, (req, res) => {
  runBackup();
  res.json({ ok: true });
});

// Déclencher les relances manuellement (test)
app.post('/api/reminders/run', requireAuth, requireAdmin, async (req, res) => {
  try {
    await sendReminders();
    res.json({ ok: true, message: 'Relances traitées (voir logs serveur).' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Start ──────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Assist Renov Planning démarré sur http://localhost:${PORT}`);
});
