const express  = require('express');
const session  = require('express-session');
const bcrypt   = require('bcryptjs');
const db       = require('./db');
const path     = require('path');
const crypto   = require('crypto');
const fs       = require('fs');
const cron     = require('node-cron');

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
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000, // 8 heures
  },
}));

// ── Auth middleware ───────────────────────────────────────────────

function requireAuth(req, res, next) {
  if (req.session?.userId) return next();
  res.status(401).json({ error: 'Non authentifié.' });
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
  req.session.isAdmin  = !!user.is_admin;
  res.json({ ok: true, username: user.username, isAdmin: !!user.is_admin });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: 'Non authentifié.' });
  res.json({ username: req.session.username, isAdmin: !!req.session.isAdmin });
});

function requireAdmin(req, res, next) {
  if (req.session?.isAdmin) return next();
  res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
}

// ── Users (admin only) ───────────────────────────────────────────

app.get('/api/users', requireAuth, requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT id, username, is_admin FROM users ORDER BY username').all()
    .map(u => ({ ...u, isAdmin: !!u.is_admin })));
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
  const { username, password, isAdmin = false } = req.body;
  if (!username?.trim() || !password)
    return res.status(400).json({ error: 'Nom d\'utilisateur et mot de passe requis.' });
  if (password.length < 6)
    return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères.' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim()))
    return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });
  const id   = uid();
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('INSERT INTO users (id, username, password_hash, is_admin) VALUES (?, ?, ?, ?)')
    .run(id, username.trim(), hash, isAdmin ? 1 : 0);
  res.status(201).json({ id, username: username.trim(), isAdmin: !!isAdmin });
});

app.put('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  const { username, password, isAdmin } = req.body;
  if (!username?.trim()) return res.status(400).json({ error: 'Le nom d\'utilisateur est requis.' });
  const existing = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username.trim(), req.params.id);
  if (existing) return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });

  if (password) {
    if (password.length < 6) return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères.' });
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET username=?, password_hash=?, is_admin=? WHERE id=?')
      .run(username.trim(), hash, isAdmin ? 1 : 0, req.params.id);
  } else {
    db.prepare('UPDATE users SET username=?, is_admin=? WHERE id=?')
      .run(username.trim(), isAdmin ? 1 : 0, req.params.id);
  }
  res.json({ id: req.params.id, username: username.trim(), isAdmin: !!isAdmin });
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

// ── Static sans extension .html ───────────────────────────────────

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

function uid() { return crypto.randomBytes(6).toString('hex'); }

const PALETTE = [
  '#e74c3c','#e67e22','#f1c40f','#2ecc71','#1abc9c',
  '#3498db','#2980b9','#9b59b6','#8e44ad','#16a085',
  '#27ae60','#d35400','#c0392b','#2c3e50','#7f8c8d',
];
function randomColor() { return PALETTE[Math.floor(Math.random() * PALETTE.length)]; }

// ── Companies ────────────────────────────────────────────────────

app.get('/api/companies', (req, res) => {
  res.json(db.prepare('SELECT * FROM companies ORDER BY name').all());
});

app.post('/api/companies', (req, res) => {
  const { name, address = '', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO companies (id, name, address, color, notes) VALUES (?, ?, ?, ?, ?)')
    .run(id, name.trim(), address.trim(), randomColor(), notes.trim());
  res.status(201).json(db.prepare('SELECT * FROM companies WHERE id = ?').get(id));
});

app.put('/api/companies/:id', (req, res) => {
  const { name, address = '', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE companies SET name=?, address=?, notes=? WHERE id=?')
    .run(name.trim(), address.trim(), notes.trim(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  res.json(db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id));
});

app.delete('/api/companies/:id', (req, res) => {
  const info = db.prepare('DELETE FROM companies WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  res.json({ ok: true });
});

// ── Clients ──────────────────────────────────────────────────────

app.get('/api/clients', (req, res) => {
  res.json(db.prepare('SELECT * FROM clients ORDER BY name').all());
});

app.post('/api/clients', (req, res) => {
  const { name, phone = '', email = '', address = '', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO clients (id, name, color, phone, email, address, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, name.trim(), randomColor(), phone.trim(), email.trim(), address.trim(), notes.trim());
  res.status(201).json(db.prepare('SELECT * FROM clients WHERE id = ?').get(id));
});

app.put('/api/clients/:id', (req, res) => {
  const { name, phone = '', email = '', address = '', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE clients SET name=?, phone=?, email=?, address=?, notes=? WHERE id=?')
    .run(name.trim(), phone.trim(), email.trim(), address.trim(), notes.trim(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  res.json(db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id));
});

app.delete('/api/clients/:id', (req, res) => {
  const info = db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  res.json({ ok: true });
});

// ── Items ────────────────────────────────────────────────────────

app.get('/api/items', (req, res) => {
  res.json(db.prepare('SELECT * FROM items ORDER BY start').all()
    .map(r => ({ ...r, companyId: r.company_id, clientId: r.client_id })));
});

app.post('/api/items', (req, res) => {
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

app.put('/api/items/:id', (req, res) => {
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

app.patch('/api/items/:id/status', (req, res) => {
  const { status } = req.body;
  const valid = ['devis_signe', 'chantier_en_cours', 'chantier_termine'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Statut invalide.' });
  const info = db.prepare('UPDATE items SET status=? WHERE id=?').run(status, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  res.json({ ok: true });
});

app.delete('/api/items/:id', (req, res) => {
  const info = db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  res.json({ ok: true });
});

// ── Backup automatique ───────────────────────────────────────────

const BACKUP_DIR  = path.join(__dirname, 'backups');
const DB_PATH     = path.join(__dirname, 'planner.db');
const BACKUP_KEEP = 30; // jours à conserver

function runBackup() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10);
    const dest  = path.join(BACKUP_DIR, `planner-${stamp}.db`);
    fs.copyFileSync(DB_PATH, dest);
    console.log(`[backup] ${dest}`);

    // Supprimer les backups plus anciens que BACKUP_KEEP jours
    const cutoff = Date.now() - BACKUP_KEEP * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(BACKUP_DIR)) {
      const fp = path.join(BACKUP_DIR, f);
      if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); console.log(`[backup] supprimé ${f}`); }
    }
  } catch (e) {
    console.error('[backup] erreur :', e.message);
  }
}

// Tous les jours à 03h00
cron.schedule('0 3 * * *', runBackup, { timezone: 'Europe/Paris' });

// API admin : liste + déclenchement manuel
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

// ── Start ────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Assist Renov Planning démarré sur http://localhost:${PORT}`);
});
