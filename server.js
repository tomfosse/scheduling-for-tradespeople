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
const { createInboxWatcher } = require('./mail-inbox');
const PDFDocument = require('pdfkit');
let PdfLib, rgb, StandardFonts;
try { ({ PDFDocument: PdfLib, rgb, StandardFonts } = require('pdf-lib')); } catch { console.warn('pdf-lib non disponible — tampon PDF désactivé'); }
const { execFileSync } = require('child_process');
const { google }  = require('googleapis');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Journal quotidien ─────────────────────────────────────────────

const LOGS_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

function writeLog(category, message, user = null) {
  try {
    const now    = new Date();
    const date   = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(now);
    const time   = now.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour12: false });
    const who    = user ? ` [${user}]` : '';
    const line   = `[${date} ${time}]${who} [${category}] ${message}\n`;
    fs.appendFileSync(path.join(LOGS_DIR, `${date}.log`), line, 'utf8');
  } catch (e) {
    console.error('[log] erreur écriture journal :', e.message);
  }
}

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const IS_PROD = process.env.NODE_ENV === 'production';

const DEVIS_PDF_DIR = path.join(__dirname, 'uploads', 'devis');
if (!fs.existsSync(DEVIS_PDF_DIR)) fs.mkdirSync(DEVIS_PDF_DIR, { recursive: true });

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

function getTodayParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
}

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

// Extrait les adresses email d'un champ JSON (strings ou objets {label,value})
function parseEmails(v) {
  return parseArr(v).map(e => typeof e === 'object' ? e.value : e).filter(Boolean);
}

function serializeCompany(row) {
  return {
    ...row,
    phones: parseArr(row.phones),
    emails: parseArr(row.emails),
  };
}

// Civilité du contact référent : uniquement pour les entreprises (civilité libre)
const PERSON_CIVILITIES = ['M.', 'Mme', 'M. et Mme'];
function normalizeContactCivility(civility, contactCivility) {
  if (PERSON_CIVILITIES.includes(civility || 'M.')) return '';
  return PERSON_CIVILITIES.includes(contactCivility) ? contactCivility : '';
}

function serializeClient(row) {
  return {
    ...row,
    phones:  parseArr(row.phones),
    emails:  parseArr(row.emails),
    revenue: row.revenue || 0,
  };
}

// ── Mode maintenance ──────────────────────────────────────────────
let maintenanceMode = false;

// ── Auth middleware ───────────────────────────────────────────────

function requireAuth(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: 'Non authentifié.' });
  if (maintenanceMode && req.session.role !== 'admin')
    return res.status(503).json({ error: 'maintenance' });
  next();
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

function requirePlannerOrAbove(req, res, next) {
  const role = req.session?.role;
  if (role === 'admin' || role === 'modifier' || role === 'planneur') return next();
  res.status(403).json({ error: 'Accès en lecture seule.' });
}

// ── Auth routes (publiques) ───────────────────────────────────────

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: 'Identifiants requis.' });

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    writeLog('AUTH', `Échec connexion — identifiant : "${username.trim()}"`);
    return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
  }

  const role = user.role || (user.is_admin ? 'admin' : 'modifier');
  if (maintenanceMode && role !== 'admin')
    return res.status(503).json({ error: 'maintenance' });

  req.session.userId     = user.id;
  req.session.username   = user.username;
  req.session.role       = user.role || (user.is_admin ? 'admin' : 'modifier');
  req.session.company_id = user.company_id || null;
  writeLog('AUTH', `Connexion réussie`, user.username);
  res.json({ ok: true, username: user.username, role: req.session.role, isAdmin: req.session.role === 'admin' });
});

app.post('/api/logout', (req, res) => {
  const who = req.session.username;
  req.session.destroy(() => {
    writeLog('AUTH', 'Déconnexion', who);
    res.json({ ok: true });
  });
});

app.get('/api/maintenance', requireAuth, requireAdmin, (req, res) => {
  res.json({ enabled: maintenanceMode });
});

app.post('/api/maintenance', requireAuth, requireAdmin, (req, res) => {
  maintenanceMode = !!req.body.enabled;
  writeLog('ADMIN', `Mode maintenance ${maintenanceMode ? 'activé' : 'désactivé'}`, req.session.username);
  res.json({ enabled: maintenanceMode });
});

app.get('/api/me', (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: 'Non authentifié.' });
  if (maintenanceMode && req.session.role !== 'admin')
    return res.status(503).json({ error: 'maintenance' });
  const row = db.prepare('SELECT initials FROM users WHERE id=?').get(req.session.userId);
  const initials = getUserInitials(req.session.username, row?.initials);
  res.json({ username: req.session.username, role: req.session.role, isAdmin: req.session.role === 'admin', company_id: req.session.company_id || null, initials });
});

// ── Users (admin only) ───────────────────────────────────────────

app.get('/api/users', requireAuth, requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT id, username, first_name, last_name, email, is_admin, role, company_id, initials FROM users ORDER BY username').all()
    .map(u => ({ ...u, role: u.role || (u.is_admin ? 'admin' : 'modifier'), isAdmin: u.role === 'admin' || !!u.is_admin })));
});

function generateTempPassword() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 10 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

async function sendWelcomeEmail(to, username, tempPassword) {
  const transport = getMailTransport();
  if (!transport) {
    writeLog('EMAIL-ERREUR', `Email de bienvenue non envoyé à "${to}" — SMTP non configuré`);
    return;
  }
  const fromEmail  = process.env.SMTP_USER || '';
  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  const attachments = fs.existsSync(faviconPath)
    ? [{ filename: 'favicon.png', path: faviconPath, cid: 'favicon_welcome' }]
    : [];
  const logoHtml = attachments.length
    ? `<img src="cid:favicon_welcome" alt="Tradespeople Manager" width="36" height="36" style="width:36px;height:36px;border-radius:7px;display:block">`
    : '';
  const siteUrl = 'https://planning.assist-renov.com';

  const html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr><td style="background:#3c6289;padding:20px 28px">
          <table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
            <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
            <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
          </tr></table>
        </td></tr>
        <tr><td style="background:#819f34;padding:10px 28px">
          <span style="color:#fff;font-size:.9rem;font-weight:600">Bienvenue sur le Tradespeople Manager !</span>
        </td></tr>
        <tr><td style="padding:28px 28px 8px">
          <p style="margin:0 0 20px;font-size:1rem;color:#2c3e50">Bonjour <strong>${esc(username)}</strong>,</p>
          <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
            Un compte a été créé pour vous sur le Tradespeople Manager.
            Voici vos identifiants de connexion :
          </p>
          <table width="100%" cellpadding="0" cellspacing="0"
                 style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
            <tr><td style="padding:20px 24px">
              <table width="100%" cellpadding="0" cellspacing="8">
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;width:140px;padding-bottom:12px">Adresse du site</td>
                  <td style="padding-bottom:12px"><a href="${siteUrl}" style="color:#3c6289;font-weight:600">${siteUrl}</a></td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:12px">Nom d'utilisateur</td>
                  <td style="padding-bottom:12px"><strong style="font-size:1rem;color:#2c3e50">${esc(username)}</strong></td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem">Mot de passe</td>
                  <td><strong style="font-size:1.1rem;color:#2c3e50;letter-spacing:1px;font-family:monospace">${esc(tempPassword)}</strong></td>
                </tr>
              </table>
            </td></tr>
          </table>
          <p style="margin:0 0 8px;font-size:.9rem;color:#e67e22;font-weight:600">
            ⚠️ Pensez à changer votre mot de passe après votre première connexion.
          </p>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">
            Pour cela, cliquez sur l'icône 🔑 dans le menu en haut de la page.
          </p>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">L'équipe Tradespeople Manager</strong></p>
        </td></tr>
        <tr><td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
          Ce message est envoyé automatiquement. Ne pas répondre à cet email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  try {
    await transport.sendMail({
      from: `"Tradespeople Manager" <${fromEmail}>`,
      to,
      subject: `Votre accès au Tradespeople Manager`,
      html, attachments,
    });
    writeLog('EMAIL', `Email de bienvenue envoyé à "${to}" pour l'utilisateur "${username}"`);
  } catch (e) {
    writeLog('EMAIL-ERREUR', `Échec email de bienvenue à "${to}" : ${e.message}`);
  }
}

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, first_name = '', last_name = '', email = '', role = 'modifier', company_id = null, initials = '' } = req.body;
  if (!username?.trim())
    return res.status(400).json({ error: 'Nom d\'utilisateur requis.' });
  if (!email?.trim())
    return res.status(400).json({ error: 'Adresse email requise.' });
  if (!['admin','modifier','viewer','planneur','artisan'].includes(role))
    return res.status(400).json({ error: 'Rôle invalide.' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim()))
    return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });

  const tempPassword = generateTempPassword();
  const id      = uid();
  const hash    = bcrypt.hashSync(tempPassword, 10);
  const isAdmin = role === 'admin' ? 1 : 0;
  const coId    = role === 'artisan' ? (company_id || null) : null;
  const inits   = String(initials || '').trim().toUpperCase().slice(0, 3);
  db.prepare('INSERT INTO users (id, username, first_name, last_name, password_hash, is_admin, role, email, company_id, initials) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, username.trim(), first_name.trim(), last_name.trim(), hash, isAdmin, role, email.trim(), coId, inits);
  writeLog('UTILISATEUR', `Créé : "${username.trim()}" (rôle : ${role}, email : ${email.trim()})`, req.session.username);

  await sendWelcomeEmail(email.trim(), username.trim(), tempPassword);
  res.status(201).json({ id, username: username.trim(), first_name: first_name.trim(), last_name: last_name.trim(), email: email.trim(), role, company_id: coId, initials: inits, isAdmin: !!isAdmin });
});

app.put('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  const { username, first_name = '', last_name = '', email = '', password, role = 'modifier', company_id = null, initials = '' } = req.body;
  if (!username?.trim()) return res.status(400).json({ error: 'Le nom d\'utilisateur est requis.' });
  if (!['admin','modifier','viewer','planneur','artisan'].includes(role))
    return res.status(400).json({ error: 'Rôle invalide.' });
  const existing = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username.trim(), req.params.id);
  if (existing) return res.status(409).json({ error: 'Ce nom d\'utilisateur existe déjà.' });
  const isAdmin = role === 'admin' ? 1 : 0;
  const coId    = role === 'artisan' ? (company_id || null) : null;
  const inits   = String(initials || '').trim().toUpperCase().slice(0, 3);

  if (password) {
    if (password.length < 6) return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères.' });
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET username=?, first_name=?, last_name=?, email=?, password_hash=?, is_admin=?, role=?, company_id=?, initials=? WHERE id=?')
      .run(username.trim(), first_name.trim(), last_name.trim(), email.trim(), hash, isAdmin, role, coId, inits, req.params.id);
    writeLog('UTILISATEUR', `Modifié (mdp inclus) : "${username.trim()}" (rôle : ${role})`, req.session.username);
  } else {
    db.prepare('UPDATE users SET username=?, first_name=?, last_name=?, email=?, is_admin=?, role=?, company_id=?, initials=? WHERE id=?')
      .run(username.trim(), first_name.trim(), last_name.trim(), email.trim(), isAdmin, role, coId, inits, req.params.id);
    writeLog('UTILISATEUR', `Modifié : "${username.trim()}" (rôle : ${role})`, req.session.username);
  }
  res.json({ id: req.params.id, username: username.trim(), first_name: first_name.trim(), last_name: last_name.trim(), email: email.trim(), role, company_id: coId, initials: inits, isAdmin: !!isAdmin });
});

app.delete('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  if (req.params.id === req.session.userId)
    return res.status(400).json({ error: 'Vous ne pouvez pas supprimer votre propre compte.' });
  const targetUser = db.prepare('SELECT username FROM users WHERE id=?').get(req.params.id);
  const info = db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  writeLog('UTILISATEUR', `Supprimé : "${targetUser?.username || req.params.id}"`, req.session.username);
  res.json({ ok: true });
});

app.post('/api/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword)
    return res.status(400).json({ error: 'Les deux mots de passe sont requis.' });
  if (newPassword.length < 6)
    return res.status(400).json({ error: 'Le nouveau mot de passe doit faire au moins 6 caractères.' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!bcrypt.compareSync(currentPassword, user.password_hash)) {
    writeLog('AUTH', `Changement de mot de passe refusé — mot de passe actuel incorrect`, req.session.username);
    return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
  writeLog('AUTH', `Mot de passe changé`, req.session.username);
  res.json({ ok: true });
});

// ── Servir login sans auth ────────────────────────────────────────

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/maintenance', (req, res) => {
  res.send(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Maintenance — Tradespeople Manager</title>
<link rel="stylesheet" href="/style.css">
<link rel="shortcut icon" href="/favicon.png">
</head><body style="display:flex;align-items:center;justify-content:center;min-height:100vh;background:var(--bg)">
<div class="card" style="max-width:420px;width:90%;text-align:center;padding:40px 32px">
  
  <h1 style="font-size:1.4rem;margin-bottom:12px">Site en maintenance</h1>
  <p style="color:var(--muted);font-size:.95rem">L'application est temporairement indisponible.<br>Réessayez dans quelques instants.</p>
</div></body></html>`);
});

// ── Route publique devis (sans auth — lien envoyé au client) ────────

app.get('/api/public/quotes/:clientId', (req, res) => {
  const client = db.prepare('SELECT id, name FROM clients WHERE id=?').get(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });
  const rawQuotes = db.prepare(`
    SELECT id, title, description, file_url, files, status, sent_at, signed_at, refused_at
    FROM quotes WHERE client_id = ? AND on_hold = 0 AND is_temporary = 0 ORDER BY created_at DESC
  `).all(req.params.clientId);
  const quotes = rawQuotes.map(q => ({ ...q, files: (() => { try { return JSON.parse(q.files || '[]'); } catch { return []; } })() }));
  res.json({ client, quotes });
});

// ── Toutes les routes API protégées ──────────────────────────────

app.use('/api', requireAuth);

// ── Static ────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ── Companies ─────────────────────────────────────────────────────

app.get('/api/companies', (req, res) => {
  res.json(db.prepare('SELECT * FROM companies ORDER BY name').all().map(serializeCompany));
});

app.get('/api/companies/:id/clients-revenue', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT c.name as client_name, c.id as client_id,
           COUNT(DISTINCT q.id) as nb_devis_signes,
           COALESCE(SUM(q.amount), 0) as revenue
    FROM quotes q
    JOIN clients c ON c.id = q.client_id
    WHERE q.status = 'devis_signe'
      AND q.company_name IN (
        SELECT name FROM companies WHERE id = ?
      )
    GROUP BY c.id, c.name
    ORDER BY revenue DESC
  `).all(req.params.id);
  res.json(rows);
});

app.post('/api/companies', requireModifier, (req, res) => {
  const { name, address = '', notes = '', website = '', phones = [], emails = [], siret = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO companies (id, name, address, color, notes, website, phones, emails, siret) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name.trim(), address.trim(), randomColor(), notes.trim(), website.trim(), JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), (siret || '').trim());
  writeLog('SOCIÉTÉ', `Créée : "${name.trim()}"`, req.session.username);
  res.status(201).json(serializeCompany(db.prepare('SELECT * FROM companies WHERE id = ?').get(id)));
});

app.put('/api/companies/:id', requireModifier, (req, res) => {
  const { name, address = '', notes = '', website = '', phones = [], emails = [], siret = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE companies SET name=?, address=?, notes=?, website=?, phones=?, emails=?, siret=? WHERE id=?')
    .run(name.trim(), address.trim(), notes.trim(), website.trim(), JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), (siret || '').trim(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  writeLog('SOCIÉTÉ', `Modifiée : "${name.trim()}"`, req.session.username);
  res.json(serializeCompany(db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id)));
});

app.delete('/api/companies/:id', requireModifier, (req, res) => {
  const co = db.prepare('SELECT name FROM companies WHERE id=?').get(req.params.id);
  const info = db.prepare('DELETE FROM companies WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Société introuvable.' });
  writeLog('SOCIÉTÉ', `Supprimée : "${co?.name || req.params.id}"`, req.session.username);
  res.json({ ok: true });
});

// ── Search ────────────────────────────────────────────────────────

app.get('/api/search', requireAuth, (req, res) => {
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const like = '%' + q + '%';
  const results = [];

  db.prepare(`SELECT id, name FROM clients WHERE name LIKE ? OR address LIKE ? ORDER BY name LIMIT 8`).all(like, like)
    .forEach(r => results.push({ type: 'client', id: r.id, label: r.name, sub: 'Client', url: '/clients?open=' + r.id }));

  db.prepare(`SELECT id, name FROM companies WHERE name LIKE ? OR address LIKE ? ORDER BY name LIMIT 8`).all(like, like)
    .forEach(r => results.push({ type: 'company', id: r.id, label: r.name, sub: 'Société', url: '/societes?open=' + r.id }));

  db.prepare(`SELECT q.id, q.title, q.status, c.name as client_name FROM quotes q JOIN clients c ON c.id = q.client_id WHERE q.title LIKE ? OR c.name LIKE ? ORDER BY q.created_at DESC LIMIT 8`).all(like, like)
    .forEach(r => results.push({ type: 'quote', id: r.id, label: r.title, sub: 'Devis · ' + r.client_name, url: '/devis?open=' + r.id }));

  db.prepare(`SELECT a.id, a.date, a.notes, a.title, c.name as client_name FROM appointments a LEFT JOIN clients c ON c.id = a.client_id WHERE c.name LIKE ? OR a.notes LIKE ? OR a.title LIKE ? ORDER BY a.date DESC LIMIT 8`).all(like, like, like)
    .forEach(r => results.push({ type: 'rdv', id: r.id, label: 'RDV — ' + (r.client_name || r.title || 'Interne'), sub: 'Rendez-vous · ' + (r.date ? r.date.slice(0,10) : '') + (r.notes ? ' · ' + r.notes.slice(0,40) : ''), url: '/rdv?open=' + r.id }));

  db.prepare(`SELECT i.id, i.label, i.description, i.notes, i.start, c.name as client_name, co.name as company_name FROM items i LEFT JOIN clients c ON c.id = i.client_id LEFT JOIN companies co ON co.id = i.company_id WHERE i.label LIKE ? OR i.description LIKE ? OR i.notes LIKE ? OR c.name LIKE ? ORDER BY i.start DESC LIMIT 8`).all(like, like, like, like)
    .forEach(r => results.push({ type: 'chantier', id: r.id, label: r.label || 'Chantier', sub: 'Chantier · ' + (r.client_name || '') + (r.company_name ? ' · ' + r.company_name : '') + (r.start ? ' · ' + r.start.slice(0,10) : ''), url: '/?open=' + r.id }));

  res.json(results.slice(0, 25));
});

// ── Clients ───────────────────────────────────────────────────────

app.get('/api/clients', (req, res) => {
  res.json(db.prepare('SELECT * FROM clients ORDER BY name').all().map(serializeClient));
});

app.post('/api/clients', requireModifier, (req, res) => {
  const { name, address = '', notes = '', revenue = 0, phones = [], emails = [], civility = 'M.', siret = '', contact_civility = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO clients (id, name, color, address, notes, revenue, phones, emails, civility, siret, contact_civility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name.trim(), randomColor(), address.trim(), notes.trim(), parseFloat(revenue) || 0, JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), civility || 'M.', (siret || '').trim(), normalizeContactCivility(civility, contact_civility));
  writeLog('CLIENT', `Créé : "${name.trim()}"`, req.session.username);
  setImmediate(() => createClientNasFolder(name.trim()));
  res.status(201).json(serializeClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(id)));
});

app.put('/api/clients/:id', requireModifier, (req, res) => {
  const { name, address = '', notes = '', revenue = 0, phones = [], emails = [], civility = 'M.', siret = '', contact_civility = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE clients SET name=?, address=?, notes=?, revenue=?, phones=?, emails=?, civility=?, siret=?, contact_civility=? WHERE id=?')
    .run(name.trim(), address.trim(), notes.trim(), parseFloat(revenue) || 0, JSON.stringify(parseArr(phones)), JSON.stringify(parseArr(emails)), civility || 'M.', (siret || '').trim(), normalizeContactCivility(civility, contact_civility), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  writeLog('CLIENT', `Modifié : "${name.trim()}"`, req.session.username);
  res.json(serializeClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id)));
});

app.put('/api/clients/:id/archive', requireModifier, (req, res) => {
  const archived = req.body.archived ? 1 : 0;
  const cl = db.prepare('SELECT name FROM clients WHERE id=?').get(req.params.id);
  if (!cl) return res.status(404).json({ error: 'Client introuvable.' });
  db.prepare('UPDATE clients SET archived=? WHERE id=?').run(archived, req.params.id);
  writeLog('CLIENT', `${archived ? 'Archivé' : 'Désarchivé'} : "${cl.name}"`, req.session.username);
  res.json(serializeClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id)));
});

app.delete('/api/clients/:id', requireModifier, (req, res) => {
  const cl = db.prepare('SELECT name FROM clients WHERE id=?').get(req.params.id);
  const info = db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Client introuvable.' });
  writeLog('CLIENT', `Supprimé : "${cl?.name || req.params.id}"`, req.session.username);
  res.json({ ok: true });
});

// ── Items ──────────────────────────────────────────────────────────

app.get('/api/items', (req, res) => {
  res.json(db.prepare('SELECT * FROM items ORDER BY start').all()
    .map(r => {
      let depends_on = [];
      try { depends_on = JSON.parse(r.depends_on || '[]'); } catch {}
      return { ...r, companyId: r.company_id, clientId: r.client_id, depends_on };
    }));
});

app.post('/api/items/:id/extend', requirePlannerOrAbove, async (req, res) => {
  const { newEnd } = req.body;
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Élément introuvable.' });
  const baseEnd = item.extension_end || item.end;
  if (!newEnd || newEnd <= baseEnd)
    return res.status(400).json({ error: 'La nouvelle date de fin doit être après la date de fin actuelle.' });

  db.prepare('UPDATE items SET extension_end=? WHERE id=?').run(newEnd, item.id);
  writeLog('EXTENSION', `"${item.label || item.id}" prolongé jusqu'au ${newEnd}`, req.session.username);

  // Trouver les chantiers en conflit (qui commencent pendant la période d'extension)
  const conflicting = db.prepare(`
    SELECT i.*, co.name AS company_name, co.emails AS company_emails,
           cl.name AS client_name
    FROM items i
    LEFT JOIN companies co ON co.id = i.company_id
    LEFT JOIN clients cl   ON cl.id = i.client_id
    WHERE i.start > ? AND i.start <= ? AND i.id != ? AND i.client_id = ?
  `).all(baseEnd, newEnd, item.id, item.client_id);

  const mainItem = db.prepare('SELECT i.*, co.name AS company_name FROM items i LEFT JOIN companies co ON co.id=i.company_id WHERE i.id=?').get(item.id);

  if (conflicting.length) {
    const newStart = addDays(newEnd, 1);
    const transport = getMailTransport();
    const fromEmail = process.env.SMTP_USER || '';
    const from      = `"Tradespeople Manager" <${fromEmail}>`;
    const faviconPath = path.join(__dirname, 'public', 'favicon.png');

    for (const ci of conflicting) {
      // Décaler le chantier : même durée, début = newEnd + 1
      const duration = Math.round((new Date(ci.end) - new Date(ci.start)) / 86400000);
      const ciNewStart = newStart;
      const ciNewEnd   = addDays(newStart, duration);
      db.prepare('UPDATE items SET start=?, end=? WHERE id=?').run(ciNewStart, ciNewEnd, ci.id);
      writeLog('DÉCALAGE', `"${ci.label || ci.id}" (${ci.company_name}) décalé : ${ci.start} → ${ciNewStart}`);

      // Envoyer un mail à la société du chantier décalé
      if (!transport) {
        writeLog('EMAIL-ERREUR', `Conflit "${ci.label}" : SMTP non configuré, mail non envoyé`);
        continue;
      }
      const emails = parseArr(ci.company_emails);
      const COPY_EMAIL2 = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
      const toList = COPY_EMAIL2 ? [...emails, COPY_EMAIL2].join(', ') : emails.join(', ');

      const logoHtml = fs.existsSync(faviconPath)
        ? `<img src="cid:favicon_ext" alt="Tradespeople Manager" width="40" height="40" style="width:40px;height:40px;border-radius:8px;display:block">`
        : '';
      const attachments = fs.existsSync(faviconPath)
        ? [{ filename: 'favicon.png', path: faviconPath, cid: 'favicon_ext' }]
        : [];

      const html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr>
          <td style="background:#2c3e50;padding:20px 28px">
            <table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
              <tr>
                <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
                <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="background:#e67e22;padding:10px 28px">
            <span style="color:#fff;font-size:.9rem;font-weight:600">Décalage de chantier — ${esc(ci.label || 'Sans nom')}</span>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px">
            <p style="margin:0 0 16px;font-size:1rem;color:#2c3e50">Bonjour,</p>
            <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
              Le chantier <strong>${esc(mainItem?.label || 'Sans nom')}</strong>
              (${esc(mainItem?.company_name || '—')})
              a été prolongé jusqu'au <strong>${formatDateFR(newEnd)}</strong>.<br>
              En conséquence, votre chantier <strong>${esc(ci.label || 'Sans nom')}</strong>
              pour le client <strong>${esc(ci.client_name || '—')}</strong>
              a été décalé et démarrera le <strong>${formatDateFR(ciNewStart)}</strong>.
            </p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
              <tr><td style="padding:16px 20px">
                <table width="100%" cellpadding="0" cellspacing="6">
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;width:130px;padding-bottom:8px">Chantier décalé</td>
                    <td style="font-size:.95rem;font-weight:700;color:#2c3e50;padding-bottom:8px">${esc(ci.label || 'Sans nom')}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Client</td>
                    <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${esc(ci.client_name || '—')}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Ancien début</td>
                    <td style="font-size:.95rem;color:#c0392b;text-decoration:line-through;padding-bottom:8px">${formatDateFR(ci.start)}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Nouveau début</td>
                    <td style="font-size:.95rem;color:#27ae60;font-weight:700;padding-bottom:8px">${formatDateFR(ciNewStart)}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem">Nouvelle fin</td>
                    <td style="font-size:.95rem;color:#27ae60;font-weight:700">${formatDateFR(ciNewEnd)}</td>
                  </tr>
                </table>
              </td></tr>
            </table>
            <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
          </td>
        </tr>
        <tr>
          <td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
            Ce message est envoyé automatiquement par le Tradespeople Manager. Ne pas répondre à cet email.
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

      transport.sendMail({
        from, to: toList,
        subject: `[Planning] Décalage de votre chantier : ${ci.label || 'Sans nom'} — nouveau départ le ${formatDateFR(ciNewStart)}`,
        html, attachments,
      }).then(() => {
        writeLog('EMAIL', `Notif conflit envoyée à ${toList} pour "${ci.label}"`);
      }).catch(e => {
        writeLog('EMAIL-ERREUR', `Échec notif conflit "${ci.label}" : ${e.message}`);
        console.error('[extend-conflict-notif]', e.message);
      });
    }
  }

  const row = db.prepare('SELECT * FROM items WHERE id=?').get(item.id);
  res.json({ ...row, companyId: row.company_id, clientId: row.client_id });
});

function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function isWeekendDate(ymd) {
  const d = new Date(ymd + 'T12:00:00').getDay();
  return d === 0 || d === 6;
}

function addDays(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(y, m - 1, d + days);
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
}

function itemsOverlap(a, b) {
  const aEnd = (a.extension_end && a.extension_end > a.end) ? a.extension_end : a.end;
  const bEnd = (b.extension_end && b.extension_end > b.end) ? b.extension_end : b.end;
  return a.start <= bEnd && aEnd >= b.start;
}

function durationDays(item) {
  const s = new Date(item.start + 'T12:00:00');
  const e = new Date(item.end   + 'T12:00:00');
  return Math.max(0, Math.round((e - s) / 86400000));
}

async function sendDependencyShiftEmail(shiftedItem, causeItem, oldStart, username) {
  const transport = getMailTransport();
  if (!transport) {
    writeLog('EMAIL-ERREUR', `Notif décalage-dépendance ignorée — SMTP non configuré ("${shiftedItem.label || shiftedItem.id}")`);
    return;
  }
  const co = db.prepare('SELECT * FROM companies WHERE id=?').get(shiftedItem.company_id);
  const cl = db.prepare('SELECT * FROM clients   WHERE id=?').get(shiftedItem.client_id);
  const causeCo = db.prepare('SELECT name FROM companies WHERE id=?').get(causeItem.company_id);

  const fromEmail  = process.env.SMTP_USER || '';
  const COPY_EMAIL = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
  const emails     = [...new Set(parseEmails(co?.emails || '[]'))];
  const toList     = emails.length ? emails.join(', ') : (COPY_EMAIL || fromEmail);
  const bcc        = emails.length ? COPY_EMAIL : undefined;

  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  const attachments = fs.existsSync(faviconPath)
    ? [{ filename: 'favicon.png', path: faviconPath, cid: 'favicon_dep' }] : [];
  const logoHtml = attachments.length
    ? `<img src="cid:favicon_dep" alt="Tradespeople Manager" width="40" height="40" style="width:40px;height:40px;border-radius:8px;display:block">` : '';

  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr><td style="background:#2c3e50;padding:20px 28px">
          <table cellpadding="0" cellspacing="0"><tr>
            <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
            <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
          </tr></table>
        </td></tr>
        <tr><td style="background:#e67e22;padding:10px 28px">
          <span style="color:#fff;font-size:.9rem;font-weight:600">Décalage automatique — ${esc(shiftedItem.label || 'Sans nom')}</span>
        </td></tr>
        <tr><td style="padding:28px 28px 8px">
          <p style="margin:0 0 16px;font-size:1rem;color:#2c3e50">Bonjour,</p>
          <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
            Votre chantier <strong>${esc(shiftedItem.label || 'Sans nom')}</strong>
            pour le client <strong>${esc(cl?.name || '—')}</strong>
            a été automatiquement décalé car il dépend du chantier
            <strong>${esc(causeItem.label || 'Sans nom')}</strong>
            (${esc(causeCo?.name || '—')}) dont la période chevauche la vôtre.
          </p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
            <tr><td style="padding:16px 20px">
              <table width="100%" cellpadding="0" cellspacing="6">
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;width:140px;padding-bottom:8px">Chantier décalé</td>
                  <td style="font-size:.95rem;font-weight:700;color:#2c3e50;padding-bottom:8px">${esc(shiftedItem.label || 'Sans nom')}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Client</td>
                  <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${esc(cl?.name || '—')}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Dépend de</td>
                  <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${esc(causeItem.label || 'Sans nom')} (${esc(causeCo?.name || '—')}) — fin le ${formatDateFR(causeItem.extension_end || causeItem.end)}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Ancien début</td>
                  <td style="font-size:.95rem;color:#c0392b;text-decoration:line-through;padding-bottom:8px">${formatDateFR(oldStart)}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Nouveau début</td>
                  <td style="font-size:.95rem;color:#27ae60;font-weight:700;padding-bottom:8px">${formatDateFR(shiftedItem.start)}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem">Nouvelle fin</td>
                  <td style="font-size:.95rem;color:#27ae60;font-weight:700">${formatDateFR(shiftedItem.end)}</td>
                </tr>
              </table>
            </td></tr>
          </table>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
        </td></tr>
        <tr><td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
          Ce message est envoyé automatiquement par le Tradespeople Manager. Ne pas répondre à cet email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  await transport.sendMail({
    from: `"Tradespeople Manager" <${fromEmail}>`,
    to: toList, bcc,
    subject: `[Planning] Décalage automatique : ${shiftedItem.label || 'Sans nom'} — nouveau départ le ${formatDateFR(shiftedItem.start)}`,
    html, attachments,
  });
  writeLog('EMAIL', `Notif décalage-dépendance envoyée à ${toList} pour "${shiftedItem.label}"`);
}

// Applique les décalages dus aux dépendances déclarées après création/modification d'un item.
// Règle : si A dépend de B (case cochée) et qu'ils se chevauchent → A est décalé après B.
//         Si C dépend de A (case cochée) et qu'ils se chevauchent → C est décalé après A.
// Sans dépendance déclarée, deux chantiers peuvent coexister sur la même période.
// Retourne la liste des décalages effectués.
async function applyDependencyShifts(savedItemId, username) {
  const shifts = [];

  // ── Étape 1 : l'item sauvegardé dépend de X qui se chevauche → décaler l'item sauvegardé ──
  let saved = db.prepare('SELECT * FROM items WHERE id=?').get(savedItemId);
  if (!saved) return shifts;

  let depends_on = [];
  try { depends_on = JSON.parse(saved.depends_on || '[]'); } catch {}

  for (const depId of depends_on) {
    saved = db.prepare('SELECT * FROM items WHERE id=?').get(savedItemId);
    const dep = db.prepare('SELECT * FROM items WHERE id=?').get(depId);
    if (!dep) continue;
    if (!itemsOverlap(saved, dep)) continue;

    const oldStart = saved.start;
    const dur      = durationDays(saved);
    const afterDep = addDays(dep.extension_end || dep.end, 1);
    const newEnd   = addDays(afterDep, dur);

    db.prepare('UPDATE items SET start=?, end=? WHERE id=?').run(afterDep, newEnd, savedItemId);
    saved = db.prepare('SELECT * FROM items WHERE id=?').get(savedItemId);

    writeLog('DÉCALAGE', `"${saved.label || savedItemId}" décalé (dépendance) : ${oldStart} → ${afterDep}`, username);
    shifts.push({ itemId: savedItemId, label: saved.label, oldStart, newStart: afterDep, causeId: depId, causeLabel: dep.label });

    sendDependencyShiftEmail(saved, dep, oldStart, username).catch(e =>
      writeLog('EMAIL-ERREUR', `Échec notif décalage "${saved.label}" : ${e.message}`)
    );
  }

  // ── Étape 2 : d'autres items déclarent dépendre de l'item sauvegardé → les décaler ──
  saved = db.prepare('SELECT * FROM items WHERE id=?').get(savedItemId);
  const allItems = db.prepare('SELECT * FROM items WHERE client_id=? AND id!=?').all(saved.client_id, savedItemId);

  for (const other of allItems) {
    let otherDeps = [];
    try { otherDeps = JSON.parse(other.depends_on || '[]'); } catch {}
    if (!otherDeps.includes(savedItemId)) continue;
    if (!itemsOverlap(other, saved)) continue;

    const oldStart   = other.start;
    const dur        = durationDays(other);
    const afterSaved = addDays(saved.extension_end || saved.end, 1);
    const newEnd     = addDays(afterSaved, dur);

    db.prepare('UPDATE items SET start=?, end=? WHERE id=?').run(afterSaved, newEnd, other.id);
    const shiftedOther = db.prepare('SELECT * FROM items WHERE id=?').get(other.id);

    writeLog('DÉCALAGE', `"${other.label || other.id}" décalé (dépendance inverse) : ${oldStart} → ${afterSaved}`, username);
    shifts.push({ itemId: other.id, label: other.label, oldStart, newStart: afterSaved, causeId: savedItemId, causeLabel: saved.label });

    sendDependencyShiftEmail(shiftedOther, saved, oldStart, username).catch(e =>
      writeLog('EMAIL-ERREUR', `Échec notif décalage "${other.label}" : ${e.message}`)
    );
  }

  return shifts;
}

app.patch('/api/items/:id/color', requirePlannerOrAbove, (req, res) => {
  const { color } = req.body;
  const it = db.prepare('SELECT label FROM items WHERE id=?').get(req.params.id);
  const info = db.prepare('UPDATE items SET custom_color=? WHERE id=?').run(color || null, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  writeLog('CHANTIER', `Couleur modifiée : "${it?.label || req.params.id}" → ${color || 'défaut'}`, req.session.username);
  res.json({ ok: true });
});

app.post('/api/items', requirePlannerOrAbove, async (req, res) => {
  const { companyId, clientId, start, end, notes = '', label = '', description = '', status = 'devis_signe', depends_on = [] } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (!label.trim())
    return res.status(400).json({ error: 'Le nom du chantier est requis.' });
  if (!description.trim())
    return res.status(400).json({ error: 'La description est requise.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  if (isWeekendDate(start))
    return res.status(400).json({ error: 'La date de début ne peut pas être un week-end.' });
  if (isWeekendDate(end))
    return res.status(400).json({ error: 'La date de fin ne peut pas être un week-end.' });
  const dependsOnJson = JSON.stringify(Array.isArray(depends_on) ? depends_on : []);
  const id = uid();
  db.prepare('INSERT INTO items (id, company_id, client_id, start, end, notes, label, description, status, depends_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, companyId, clientId, start, end, notes.trim(), label.trim(), description.trim(), status, dependsOnJson);
  let row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  const coName = db.prepare('SELECT name FROM companies WHERE id=?').get(companyId)?.name || companyId;
  const clName = db.prepare('SELECT name FROM clients WHERE id=?').get(clientId)?.name || clientId;
  writeLog('CHANTIER', `Créé : "${label.trim()}" — ${coName} / ${clName} (${start} → ${end})`, req.session.username);
  // Décalages automatiques par dépendances
  const shifts = await applyDependencyShifts(id, req.session.username);
  row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  let depends_on_parsed = [];
  try { depends_on_parsed = JSON.parse(row.depends_on || '[]'); } catch {}
  res.status(201).json({ ...row, companyId: row.company_id, clientId: row.client_id, depends_on: depends_on_parsed, shifts });
});

app.put('/api/items/:id', requirePlannerOrAbove, async (req, res) => {
  const { companyId, clientId, start, end, notes = '', label = '', description = '', status = 'devis_signe', depends_on = [] } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (!label.trim())
    return res.status(400).json({ error: 'Le nom du chantier est requis.' });
  if (!description.trim())
    return res.status(400).json({ error: 'La description est requise.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  if (isWeekendDate(start))
    return res.status(400).json({ error: 'La date de début ne peut pas être un week-end.' });
  if (isWeekendDate(end))
    return res.status(400).json({ error: 'La date de fin ne peut pas être un week-end.' });

  const dependsOnJson = JSON.stringify(Array.isArray(depends_on) ? depends_on : []);
  const oldRow = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  const info = db.prepare('UPDATE items SET company_id=?, client_id=?, start=?, end=?, notes=?, label=?, description=?, status=?, depends_on=? WHERE id=?')
    .run(companyId, clientId, start, end, notes.trim(), label.trim(), description.trim(), status, dependsOnJson, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  let row = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);

  const diff = oldRow ? computeItemDiff(oldRow, row) : [];
  const diffStr = diff.length ? diff.map(d => `${d.label}: "${d.from}" → "${d.to}"`).join(', ') : 'aucun changement détecté';
  writeLog('CHANTIER', `Modifié : "${label.trim()}" (${diffStr})`, req.session.username);
  sendItemChangeNotification(row, 'modifié', { username: req.session.username, diff })
    .catch(e => {
      writeLog('EMAIL-ERREUR', `Échec notif modification "${row.label}" : ${e.message}`);
    });
  // Décalages automatiques par dépendances
  const shifts = await applyDependencyShifts(req.params.id, req.session.username);
  row = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  let depends_on_parsed = [];
  try { depends_on_parsed = JSON.parse(row.depends_on || '[]'); } catch {}
  res.json({ ...row, companyId: row.company_id, clientId: row.client_id, depends_on: depends_on_parsed, shifts });
});

app.patch('/api/items/:id/status', requirePlannerOrAbove, (req, res) => {
  const { status } = req.body;
  const valid = ['en_attente', 'devis_signe', 'chantier_en_cours', 'chantier_termine'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Statut invalide.' });
  const it = db.prepare('SELECT label FROM items WHERE id=?').get(req.params.id);
  const info = db.prepare('UPDATE items SET status=? WHERE id=?').run(status, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  const statusLabels = { en_attente: 'En attente de date', devis_signe: 'Devis signé', chantier_en_cours: 'Chantier en cours', chantier_termine: 'Chantier terminé' };
  writeLog('STATUT', `"${it?.label || req.params.id}" → ${statusLabels[status] || status}`, req.session.username);
  res.json({ ok: true });
});

app.delete('/api/items/:id', requirePlannerOrAbove, (req, res) => {
  const it = db.prepare('SELECT i.label, co.name AS co, cl.name AS cl FROM items i LEFT JOIN companies co ON co.id=i.company_id LEFT JOIN clients cl ON cl.id=i.client_id WHERE i.id=?').get(req.params.id);
  const info = db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  writeLog('CHANTIER', `Supprimé : "${it?.label || req.params.id}" — ${it?.co || '?'} / ${it?.cl || '?'}`, req.session.username);
  res.json({ ok: true });
});

// ── History ───────────────────────────────────────────────────────

app.get('/api/history/:clientId', requireAuth, (req, res) => {
  const entries = db.prepare(`
    SELECT h.*, a.date AS appointment_date
    FROM history h LEFT JOIN appointments a ON a.id = h.appointment_id
    WHERE h.client_id=? ORDER BY h.created_at DESC
  `).all(req.params.clientId);
  res.json(entries);
});

app.post('/api/history', requireModifier, (req, res) => {
  const { clientId, text, type = 'note', appointmentId = null } = req.body;
  if (!clientId || !text?.trim()) return res.status(400).json({ error: 'clientId et text sont requis.' });
  if (!['note', 'compte_rendu'].includes(type)) return res.status(400).json({ error: 'Type invalide.' });
  const id = uid();
  const created_at = new Date().toISOString();
  db.prepare('INSERT INTO history (id, client_id, text, created_at, type, appointment_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, clientId, text.trim(), created_at, type, appointmentId || null);
  const clName = db.prepare('SELECT name FROM clients WHERE id=?').get(clientId)?.name || clientId;
  writeLog('HISTORIQUE', `${type === 'compte_rendu' ? 'Compte rendu ajouté' : 'Note ajoutée'} pour "${clName}" : "${text.trim().slice(0, 80)}"`, req.session.username);
  res.status(201).json({ id, client_id: clientId, text: text.trim(), created_at, type, appointment_id: appointmentId || null });
});

app.delete('/api/history/:id', requireModifier, (req, res) => {
  const entry = db.prepare('SELECT h.text, c.name AS client FROM history h LEFT JOIN clients c ON c.id=h.client_id WHERE h.id=?').get(req.params.id);
  const info = db.prepare('DELETE FROM history WHERE id=?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Entrée introuvable.' });
  writeLog('HISTORIQUE', `Note supprimée pour "${entry?.client || '?'}" : "${entry?.text?.slice(0, 80) || '?'}"`, req.session.username);
  res.json({ ok: true });
});

// ── Statut automatique basé sur les dates ─────────────────────────

function autoUpdateStatuses() {
  const today = getTodayParis();
  const r1 = db.prepare("UPDATE items SET status='chantier_termine' WHERE end < ? AND status NOT IN ('chantier_termine','en_attente')").run(today);
  const r2 = db.prepare("UPDATE items SET status='chantier_en_cours' WHERE start <= ? AND end >= ? AND status NOT IN ('chantier_en_cours','en_attente')").run(today, today);
  const r3 = db.prepare("UPDATE items SET status='devis_signe' WHERE start > ? AND status NOT IN ('devis_signe','en_attente')").run(today);
  const total = r1.changes + r2.changes + r3.changes;
  if (total > 0) writeLog('STATUT-AUTO', `${total} statut(s) mis à jour (terminés:${r1.changes}, en cours:${r2.changes}, à venir:${r3.changes})`);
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

// L'adresse expéditeur doit correspondre au compte SMTP authentifié
function getMailFrom() {
  return process.env.SMTP_FROM || process.env.MAIL_FROM || process.env.SMTP_USER || '';
}

// ── Formatage date française ──────────────────────────────────────

const JOURS_FR  = ['Dimanche','Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi'];
const MOIS_FR   = ['Janvier','Février','Mars','Avril','Mai','Juin','Juillet','Août','Septembre','Octobre','Novembre','Décembre'];

function formatDateFR(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return `${JOURS_FR[date.getDay()]} ${d} ${MOIS_FR[m - 1]} ${y}`;
}

// ── Email HTML ─────────────────────────────────────────────────────

function buildReminderEmail(item, daysBefore) {
  const label      = item.label || 'Sans nom';
  const dateFR     = formatDateFR(item.start);
  const endDateFR  = item.end ? formatDateFR(item.end) : '';
  const clientPhones = parseArr(item.client_phones);
  const clientEmails = parseEmails(item.client_emails);
  const companyPhones = parseArr(item.company_phones);

  let clientContact = '';
  if (clientPhones.length) {
    clientContact += clientPhones.map(p => `<a href="tel:${p}" style="color:#3498db">${p}</a>`).join(' &nbsp;·&nbsp; ');
  }
  if (clientEmails.length) {
    if (clientContact) clientContact += '<br>';
    clientContact += clientEmails.map(e => `<a href="mailto:${e}" style="color:#3498db">${e}</a>`).join(' &nbsp;·&nbsp; ');
  }

  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  const hasFavicon  = fs.existsSync(faviconPath);

  const logoHtml = hasFavicon
    ? `<img src="cid:favicon" alt="Tradespeople Manager" width="40" height="40" style="width:40px;height:40px;max-width:40px;border-radius:8px;display:block">`
    : '';

  const html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">

        <!-- Header -->
        <tr>
          <td style="background:#2c3e50;padding:20px 28px">
            <table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
              <tr>
                <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
                <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700;line-height:1">Tradespeople Manager</td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Banner -->
        <tr>
          <td style="background:#3498db;padding:10px 28px">
            <span style="color:#fff;font-size:.9rem;font-weight:600">
              Rappel chantier — dans ${daysBefore} jour${daysBefore > 1 ? 's' : ''}
            </span>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="padding:28px 28px 8px">
            <p style="margin:0 0 20px;font-size:1rem;color:#2c3e50">Bonjour,</p>
            <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
              Le chantier <strong>${label}</strong> démarre dans
              <strong>${daysBefore} jour${daysBefore > 1 ? 's' : ''}</strong> :
            </p>

            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
              <tr>
                <td style="padding:16px 20px">
                  <table width="100%" cellpadding="0" cellspacing="6">
                    <tr>
                      <td style="color:#7f8c8d;font-size:.85rem;width:120px;padding-bottom:8px">Date</td>
                      <td style="font-size:1rem;font-weight:700;color:#2c3e50;padding-bottom:8px">${dateFR}</td>
                    </tr>
                    ${endDateFR ? `<tr>
                      <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Date de fin</td>
                      <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${endDateFR}</td>
                    </tr>` : ''}
                    <tr>
                      <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Société</td>
                      <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${item.company_name || '—'}</td>
                    </tr>
                    ${companyPhones.length ? `<tr>
                      <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Tél. société</td>
                      <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${companyPhones.map(p => `<a href="tel:${p}" style="color:#3498db">${p}</a>`).join(' &nbsp;·&nbsp; ')}</td>
                    </tr>` : ''}
                    <tr>
                      <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Urgences</td>
                      <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px"><a href="tel:0251106645" style="color:#3498db">02.51.10.66.45</a></td>
                    </tr>
                    <tr>
                      <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Client</td>
                      <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">
                        ${item.client_name || '—'}
                        ${clientContact ? `<br><span style="font-size:.85rem">${clientContact}</span>` : ''}
                      </td>
                    </tr>
                    ${item.description ? `<tr>
                      <td style="color:#7f8c8d;font-size:.85rem;vertical-align:top;padding-bottom:8px">Description</td>
                      <td style="font-size:.9rem;color:#2c3e50;padding-bottom:8px">${item.description}</td>
                    </tr>` : ''}
                    ${item.notes ? `<tr>
                      <td style="color:#7f8c8d;font-size:.85rem;vertical-align:top">Notes</td>
                      <td style="font-size:.9rem;color:#2c3e50">${item.notes}</td>
                    </tr>` : ''}
                  </table>
                </td>
              </tr>
            </table>

            <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
            Ce message est envoyé automatiquement par le Tradespeople Manager. Ne pas répondre à cet email.
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const attachments = [];
  if (hasFavicon) {
    attachments.push({
      filename: 'favicon.png',
      path: faviconPath,
      cid: 'favicon',
    });
  }

  return { html, attachments };
}

const STATUS_LABELS_SERVER = { devis_signe: 'Devis signé', chantier_en_cours: 'Chantier en cours', chantier_termine: 'Chantier terminé' };

function computeItemDiff(oldItem, newItem) {
  const changes = [];
  const fields = [
    { key: 'label',       label: 'Nom du chantier' },
    { key: 'start',       label: 'Date de début',   fmt: v => v ? formatDateFR(v) : v },
    { key: 'end',         label: 'Date de fin',     fmt: v => v ? formatDateFR(v) : v },
    { key: 'status',      label: 'État',            fmt: v => STATUS_LABELS_SERVER[v] || v },
    { key: 'description', label: 'Description' },
    { key: 'notes',       label: 'Notes' },
    { key: 'company_id',  label: 'Société', fmt: (v) => {
      const co = db.prepare('SELECT name FROM companies WHERE id=?').get(v);
      return co ? co.name : v;
    }},
    { key: 'client_id',   label: 'Client', fmt: (v) => {
      const cl = db.prepare('SELECT name FROM clients WHERE id=?').get(v);
      return cl ? cl.name : v;
    }},
  ];
  for (const f of fields) {
    const oldVal = oldItem[f.key] ?? '';
    const newVal = newItem[f.key] ?? '';
    if (String(oldVal) !== String(newVal)) {
      const fmt = f.fmt || (v => v);
      changes.push({ label: f.label, from: fmt(oldVal) || '—', to: fmt(newVal) || '—' });
    }
  }
  return changes;
}

function buildChangeNotifHtml(item, action, opts = {}) {
  const label       = item.label || 'Sans nom';
  const companyName = item.company_name || '—';
  const clientName  = item.client_name  || '—';
  const startFR     = item.start ? formatDateFR(item.start) : '—';
  const endFR       = item.end   ? formatDateFR(item.end)   : '—';

  const clientPhones = parseArr(item.client_phones);
  const clientEmails = parseEmails(item.client_emails);
  let clientContact = '';
  if (clientPhones.length) clientContact += clientPhones.map(p => `<a href="tel:${p}" style="color:#3498db">${p}</a>`).join(' &nbsp;·&nbsp; ');
  if (clientEmails.length) { if (clientContact) clientContact += '<br>'; clientContact += clientEmails.map(e => `<a href="mailto:${e}" style="color:#3498db">${e}</a>`).join(' &nbsp;·&nbsp; '); }

  const bannerColor = action === 'créé' ? '#27ae60' : '#e67e22';
  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  const hasFavicon  = fs.existsSync(faviconPath);
  const logoHtml    = hasFavicon
    ? `<img src="cid:favicon_notif" alt="Tradespeople Manager" width="40" height="40" style="width:40px;height:40px;max-width:40px;border-radius:8px;display:block">`
    : '';

  return `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr>
          <td style="background:#2c3e50;padding:20px 28px">
            <table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
              <tr>
                <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
                <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700;line-height:1">Tradespeople Manager</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="background:${bannerColor};padding:10px 28px">
            <span style="color:#fff;font-size:.9rem;font-weight:600">Chantier ${action} : ${label}</span>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px">
            <p style="margin:0 0 20px;font-size:1rem;color:#2c3e50">Bonjour,</p>
            <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
              Le chantier <strong>${label}</strong> a été <strong>${action}</strong>${opts.username ? ` par <strong>${esc(opts.username)}</strong>` : ''}.
            </p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:${opts.diff && opts.diff.length ? '16px' : '24px'}">
              <tr><td style="padding:16px 20px">
                <table width="100%" cellpadding="0" cellspacing="6">
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;width:120px;padding-bottom:8px">Chantier</td>
                    <td style="font-size:1rem;font-weight:700;color:#2c3e50;padding-bottom:8px">${label}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Société</td>
                    <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${companyName}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Client</td>
                    <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">
                      ${clientName}
                      ${clientContact ? `<br><span style="font-size:.85rem">${clientContact}</span>` : ''}
                    </td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Date de début</td>
                    <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${startFR}</td>
                  </tr>
                  <tr>
                    <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Date de fin</td>
                    <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${endFR}</td>
                  </tr>
                  ${item.description ? `<tr>
                    <td style="color:#7f8c8d;font-size:.85rem;vertical-align:top;padding-bottom:8px">Description</td>
                    <td style="font-size:.9rem;color:#2c3e50;padding-bottom:8px">${item.description}</td>
                  </tr>` : ''}
                  ${item.notes ? `<tr>
                    <td style="color:#7f8c8d;font-size:.85rem;vertical-align:top">Notes</td>
                    <td style="font-size:.9rem;color:#2c3e50">${item.notes}</td>
                  </tr>` : ''}
                </table>
              </td></tr>
            </table>
            ${opts.diff && opts.diff.length ? `
            <p style="margin:0 0 12px;font-size:.95rem;font-weight:600;color:#2c3e50">Modifications apportées :</p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="border-radius:8px;border:1px solid #f0c060;margin-bottom:24px;overflow:hidden">
              <thead>
                <tr style="background:#fff8e6">
                  <th style="padding:8px 14px;text-align:left;font-size:.8rem;color:#7f8c8d;font-weight:600;width:130px">Champ</th>
                  <th style="padding:8px 14px;text-align:left;font-size:.8rem;color:#c0392b;font-weight:600">Avant</th>
                  <th style="padding:8px 14px;text-align:left;font-size:.8rem;color:#27ae60;font-weight:600">Après</th>
                </tr>
              </thead>
              <tbody>
                ${opts.diff.map((ch, i) => `
                <tr style="background:${i % 2 === 0 ? '#fffdf5' : '#fff'}">
                  <td style="padding:8px 14px;font-size:.85rem;color:#7f8c8d;border-top:1px solid #f0e0c0">${esc(ch.label)}</td>
                  <td style="padding:8px 14px;font-size:.85rem;color:#c0392b;border-top:1px solid #f0e0c0;text-decoration:line-through">${esc(String(ch.from))}</td>
                  <td style="padding:8px 14px;font-size:.85rem;color:#27ae60;border-top:1px solid #f0e0c0;font-weight:600">${esc(String(ch.to))}</td>
                </tr>`).join('')}
              </tbody>
            </table>` : '<div style="margin-bottom:24px"></div>'}
            <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
          </td>
        </tr>
        <tr>
          <td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
            Ce message est envoyé automatiquement par le Tradespeople Manager. Ne pas répondre à cet email.
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

async function sendItemChangeNotification(item, action, opts = {}) {
  const transport = getMailTransport();
  if (!transport) {
    writeLog('EMAIL-ERREUR', `Notif "${action}" ignorée — SMTP non configuré ("${item.label || item.id}")`);
    return;
  }

  const co = db.prepare('SELECT * FROM companies WHERE id = ?').get(item.company_id || item.companyId);
  const cl = db.prepare('SELECT * FROM clients WHERE id = ?').get(item.client_id || item.clientId);

  const enriched = {
    ...item,
    company_name:  co?.name || '—',
    client_name:   cl?.name || '—',
    client_phones: cl?.phones || '[]',
    client_emails: cl?.emails || '[]',
  };

  const html        = buildChangeNotifHtml(enriched, action, opts);
  const label       = item.label || 'Sans nom';
  const companyName = enriched.company_name;

  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  const attachments = [];
  if (fs.existsSync(faviconPath)) attachments.push({ filename: 'favicon.png', path: faviconPath, cid: 'favicon_notif' });

  const COPY_EMAIL    = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
  const fromEmail     = process.env.SMTP_USER || '';
  const companyEmails = [...new Set(parseEmails(co?.emails || '[]'))];
  await transport.sendMail({
    from: `"Tradespeople Manager" <${fromEmail}>`,
    to:   companyEmails.length ? companyEmails.join(', ') : (COPY_EMAIL || fromEmail),
    bcc:  companyEmails.length ? COPY_EMAIL : undefined,
    subject: `[Planning] Chantier ${action} : ${label} — ${companyName}`,
    html,
    attachments,
  });
  writeLog('EMAIL', `Notif "${action}" envoyée — "${label}" (${companyName})`);
}

async function sendReminderForDays(transport, daysBefore, sentColumn) {
  const todayParis = getTodayParis();
  const [y, m, d] = todayParis.split('-').map(Number);
  const target = new Date(y, m - 1, d + daysBefore);
  const targetDate = `${target.getFullYear()}-${String(target.getMonth()+1).padStart(2,'0')}-${String(target.getDate()).padStart(2,'0')}`;


  const items = db.prepare(`
    SELECT i.*,
           c.name AS client_name, c.phones AS client_phones, c.emails AS client_emails,
           co.name AS company_name, co.emails AS company_emails, co.phones AS company_phones
    FROM items i
    LEFT JOIN clients c    ON c.id  = i.client_id
    LEFT JOIN companies co ON co.id = i.company_id
    WHERE i.start = ? AND i.${sentColumn} = 0 AND i.status != 'chantier_termine'
  `).all(targetDate);

  const COPY_EMAIL   = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
  const fromEmail    = process.env.SMTP_USER || '';
  const from         = `"Tradespeople Manager" <${fromEmail}>`;

  for (const item of items) {
    const companyEmails = [...new Set(parseEmails(item.company_emails))];
    if (companyEmails.length === 0 && IS_PROD) {
      console.log(`[relances] Aucun email société pour chantier ${item.id}, envoi uniquement à ${COPY_EMAIL}.`);
    }

    const label   = item.label || 'Sans nom';
    const subject = `Rappel chantier J-${daysBefore} : ${label} — ${item.company_name}`;
    const { html, attachments } = buildReminderEmail(item, daysBefore);

    const mailOptions = {
      from,
      to:      companyEmails.length ? companyEmails.join(', ') : (COPY_EMAIL || fromEmail),
      bcc:     companyEmails.length ? COPY_EMAIL : undefined,
      subject,
      html,
      attachments,
    };

    try {
      await transport.sendMail(mailOptions);
      db.prepare(`UPDATE items SET ${sentColumn}=1 WHERE id=?`).run(item.id);
      writeLog('EMAIL', `Rappel J-${daysBefore} envoyé à ${mailOptions.to} — "${label}" (${item.company_name})`);
      console.log(`[relances J-${daysBefore}] Envoyé à ${mailOptions.to}${companyEmails.length ? `, BCC: ${COPY_EMAIL}` : ''} (chantier ${item.id})`);
    } catch(e) {
      writeLog('EMAIL-ERREUR', `Rappel J-${daysBefore} échoué pour "${label}" : ${e.message}`);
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
const BACKUP_KEEP = 7;

function localStamp() {
  return new Date().toLocaleString('sv', { timeZone: 'Europe/Paris' })
    .replace(' ', '-').replace(/:/g, '-');
}

function runBackup() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/:/g, '-');
    const dest  = path.join(BACKUP_DIR, `planner-${stamp}.db`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(DB_PATH, dest);
    console.log(`[backup] ${dest}`);
    writeLog('BACKUP', `Backup local créé : planner-${stamp}.db`);

    const cutoff = Date.now() - BACKUP_KEEP * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(BACKUP_DIR)) {
      const fp = path.join(BACKUP_DIR, f);
      if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); console.log(`[backup] supprimé ${f}`); }
    }

    // ── Sync NAS Synology ──
    const nasHost = process.env.NAS_HOST || '80.13.167.101';
    const nasUser = process.env.NAS_USER || 'tomfosse';
    const nasPath = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING';
    const sshKey  = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;

    try {
      execFileSync('scp', [
        '-O', '-i', sshKey,
        '-o', 'StrictHostKeyChecking=no',
        dest,
        `${nasUser}@${nasHost}:${nasPath}/`,
      ], { timeout: 60000 });
      console.log('[backup] Sync NAS OK');
      writeLog('BACKUP', `Sync NAS ${nasHost}:${nasPath} OK`);

      // Nettoyage NAS : supprimer les backups de plus de 7 jours
      try {
        execFileSync('ssh', [
          '-i', sshKey,
          '-o', 'StrictHostKeyChecking=no',
          `${nasUser}@${nasHost}`,
          `find ${nasPath} -name "planner-*.db" -mtime +${BACKUP_KEEP - 1} -delete`,
        ], { timeout: 30000 });
        console.log('[backup] Nettoyage NAS OK');
        writeLog('BACKUP', `Nettoyage NAS : backups > ${BACKUP_KEEP}j supprimés`);
      } catch (e) {
        console.error('[backup] Erreur nettoyage NAS :', e.message);
        writeLog('BACKUP-ERREUR', `Échec nettoyage NAS : ${e.message}`);
      }
    } catch (e) {
      console.error('[backup] Erreur sync NAS :', e.message);
      writeLog('BACKUP-ERREUR', `Échec sync NAS : ${e.message}`);
    }

  } catch (e) {
    console.error('[backup] erreur :', e.message);
    writeLog('BACKUP-ERREUR', `Échec backup local : ${e.message}`);
  }
}

cron.schedule('0 2 * * *', runBackup, { timezone: 'Europe/Paris' });

function parseDateFromFilename(name) {
  const nums = name.replace(/\.db$/, '').match(/\d+/g);
  if (!nums) return null;
  const yi = nums.findIndex(n => n.length === 4 && parseInt(n) >= 2020);
  if (yi === -1) return null;
  const [year, month, day, hour, min] = nums.slice(yi);
  if (!year || !month || !day) return null;
  if (hour && min) return `${day}/${month}/${year} ${hour}h${min}`;
  return `${day}/${month}/${year}`;
}

function sortKeyFromFilename(name) {
  const nums = name.replace(/\.db$/, '').match(/\d+/g);
  if (!nums) return 0;
  const yi = nums.findIndex(n => n.length === 4 && parseInt(n) >= 2020);
  if (yi === -1) return 0;
  const [year, month, day, hour = '00', min = '00', sec = '00'] = nums.slice(yi);
  if (!year || !month || !day) return 0;
  return parseInt(`${year}${month.padStart(2,'0')}${day.padStart(2,'0')}${hour.padStart(2,'0')}${min.padStart(2,'0')}${sec.padStart(2,'0')}`);
}

app.get('/api/backups', requireAuth, requireAdmin, (req, res) => {
  if (!fs.existsSync(BACKUP_DIR)) return res.json([]);
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.endsWith('.db'))
    .map(f => { const s = fs.statSync(path.join(BACKUP_DIR, f)); return { name: f, size: s.size, mtime: s.mtimeMs, date: parseDateFromFilename(f) || '—' }; })
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ name, size, date }) => ({ name, size, date }));
  res.json(files);
});

app.post('/api/backups/run', requireAuth, requireAdmin, (req, res) => {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = localStamp();
    const dest  = path.join(BACKUP_DIR, `planner-${stamp}.db`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(DB_PATH, dest);
    writeLog('BACKUP', `Backup local créé : planner-${stamp}.db`);

    const nasHost = process.env.NAS_HOST || '80.13.167.101';
    const nasUser = process.env.NAS_USER || 'tomfosse';
    const nasPath = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING';
    const sshKey  = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;

    try {
      execFileSync('scp', [
        '-O', '-i', sshKey,
        '-o', 'StrictHostKeyChecking=no',
        dest,
        `${nasUser}@${nasHost}:${nasPath}/`,
      ], { timeout: 60000 });
      writeLog('BACKUP', `Sync NAS OK`);
      res.json({ ok: true, file: `planner-${stamp}.db`, nas: 'ok' });
    } catch (e) {
      writeLog('BACKUP-ERREUR', `Échec sync NAS : ${e.message}`);
      res.json({ ok: true, file: `planner-${stamp}.db`, nas: 'error', nasError: e.stderr?.toString() || e.message });
    }
  } catch (e) {
    writeLog('BACKUP-ERREUR', `Échec backup : ${e.message}`);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Backup NAS manuel (sans créer un nouveau fichier local) ──────
app.post('/api/backups/run-nas', requireAuth, requireAdmin, (req, res) => {
  const nasHost = process.env.NAS_HOST || '80.13.167.101';
  const nasUser = process.env.NAS_USER || 'tomfosse';
  const nasPath = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING';
  const sshKey  = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;

  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = localStamp();
    const filename = `planner-${stamp}.db`;
    const dest = path.join(BACKUP_DIR, filename);
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(DB_PATH, dest);

    execFileSync('scp', [
      '-O', '-i', sshKey,
      '-o', 'StrictHostKeyChecking=no',
      dest,
      `${nasUser}@${nasHost}:${nasPath}/`,
    ], { timeout: 60000 });

    writeLog('BACKUP', `Backup NAS manuel OK : ${filename}`);
    res.json({ ok: true, file: filename });
  } catch (e) {
    writeLog('BACKUP-ERREUR', `Échec backup NAS manuel : ${e.message}`);
    res.status(500).json({ ok: false, error: e.stderr?.toString() || e.message });
  }
});

// ── Lister les backups sur le NAS ────────────────────────────────
app.get('/api/backups/nas', requireAuth, requireAdmin, (req, res) => {
  const nasHost = process.env.NAS_HOST || '80.13.167.101';
  const nasUser = process.env.NAS_USER || 'tomfosse';
  const nasPath = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING';
  const sshKey  = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;

  try {
    const output = execFileSync('ssh', [
      '-i', sshKey, '-o', 'StrictHostKeyChecking=no',
      `${nasUser}@${nasHost}`,
      `ls -1 ${nasPath}/*.db 2>/dev/null | xargs -I{} sh -c 'echo {}|xargs -I@ sh -c "stat -c @,%s @"' 2>/dev/null || ls -1 ${nasPath}/ 2>/dev/null`,
    ], { timeout: 15000 }).toString().trim();

    const files = execFileSync('ssh', [
      '-i', sshKey, '-o', 'StrictHostKeyChecking=no',
      `${nasUser}@${nasHost}`,
      `ls -1 ${nasPath}/ 2>/dev/null`,
    ], { timeout: 15000 }).toString().trim()
      .split('\n')
      .filter(f => f.endsWith('.db'))
      .sort((a, b) => sortKeyFromFilename(b) - sortKeyFromFilename(a))
      .map(name => ({ name, date: parseDateFromFilename(name) || '—' }));

    res.json(files);
  } catch (e) {
    res.status(500).json({ error: e.stderr?.toString() || e.message });
  }
});

function restoreFromDb(restoreDb) {
  const DELETE_ORDER = ['history', 'items', 'clients', 'companies', 'users'];
  const INSERT_ORDER = ['users', 'companies', 'clients', 'items', 'history'];

  // Tables présentes dans le backup
  const backupTables = new Set(
    restoreDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
  );

  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    for (const table of DELETE_ORDER) {
      try { db.prepare(`DELETE FROM ${table}`).run(); } catch {}
    }
    for (const table of INSERT_ORDER) {
      if (!backupTables.has(table)) continue;
      const rows = restoreDb.prepare(`SELECT * FROM ${table}`).all();
      if (!rows.length) continue;

      // Colonnes disponibles dans la table live (schéma actuel)
      const liveCols = new Set(
        db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name)
      );
      // Colonnes présentes dans le backup ET dans la table live
      const cols = Object.keys(rows[0]).filter(c => liveCols.has(c));
      if (!cols.length) continue;

      const placeholders = cols.map(() => '?').join(', ');
      const insert = db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`);
      for (const row of rows) insert.run(cols.map(c => row[c]));
    }
  })();
  db.pragma('foreign_keys = ON');
}

// ── Restaurer depuis le NAS ───────────────────────────────────────
app.post('/api/backups/restore', requireAuth, requireAdmin, (req, res) => {
  const { filename } = req.body;
  if (!filename || !filename.endsWith('.db') || filename.includes('/'))
    return res.status(400).json({ error: 'Nom de fichier invalide.' });

  const nasHost  = process.env.NAS_HOST || '80.13.167.101';
  const nasUser  = process.env.NAS_USER || 'tomfosse';
  const nasPath  = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING';
  const sshKey   = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;
  const tmpPath  = path.join(BACKUP_DIR, `restore-tmp-${Date.now()}.db`);

  try {
    // Télécharger depuis le NAS
    execFileSync('scp', [
      '-O', '-i', sshKey, '-o', 'StrictHostKeyChecking=no',
      `${nasUser}@${nasHost}:${nasPath}/${filename}`,
      tmpPath,
    ], { timeout: 60000 });

    // Sauvegarder l'actuelle avant d'écraser
    const stamp = localStamp();
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, `pre-restore-${stamp}.db`));

    const Database = require('better-sqlite3');
    const restoreDb = new Database(tmpPath, { readonly: true });
    restoreFromDb(restoreDb);
    restoreDb.close();
    fs.unlinkSync(tmpPath);

    writeLog('RESTORE', `Base restaurée depuis NAS : ${filename}`, req.session.username);
    res.json({ ok: true, message: `Base restaurée depuis ${filename}. Rechargez la page.` });
  } catch (e) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    writeLog('RESTORE-ERREUR', `Échec restauration ${filename} : ${e.message}`, req.session.username);
    res.status(500).json({ error: e.stderr?.toString() || e.message });
  }
});

// ── Restaurer depuis un backup local ─────────────────────────────
app.post('/api/backups/restore-local', requireAuth, requireAdmin, (req, res) => {
  const { filename } = req.body;
  if (!filename || !filename.endsWith('.db') || filename.includes('/'))
    return res.status(400).json({ error: 'Nom de fichier invalide.' });

  const srcPath = path.join(BACKUP_DIR, filename);
  if (!fs.existsSync(srcPath))
    return res.status(404).json({ error: 'Fichier introuvable.' });

  try {
    const stamp = localStamp();
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, `pre-restore-${stamp}.db`));

    const Database = require('better-sqlite3');
    const restoreDb = new Database(srcPath, { readonly: true });
    restoreFromDb(restoreDb);
    restoreDb.close();

    writeLog('RESTORE', `Base restaurée depuis backup local : ${filename}`, req.session.username);
    res.json({ ok: true, message: `Base restaurée depuis ${filename}. Rechargez la page.` });
  } catch (e) {
    writeLog('RESTORE-ERREUR', `Échec restauration locale ${filename} : ${e.message}`, req.session.username);
    res.status(500).json({ error: e.message });
  }
});

// Forcer l'envoi J-1 : reset le flag puis envoie immédiatement
app.post('/api/reminders/force-1d', requireAuth, requireAdmin, async (req, res) => {
  const info = db.prepare("UPDATE items SET reminder_1d_sent=0 WHERE start = date('now', '+1 days') AND status != 'chantier_termine'").run();
  const transport = getMailTransport();
  if (!transport) return res.status(500).json({ error: 'SMTP non configuré.' });
  await sendReminderForDays(transport, 1, 'reminder_1d_sent');
  res.json({ ok: true, reset: info.changes });
});

// Déclencher les relances manuellement (test)
app.post('/api/reminders/run', requireAuth, requireAdmin, async (req, res) => {
  const logs = [];
  const _log = console.log.bind(console);
  // Capturer les logs pour les renvoyer dans la réponse
  console.log = (...args) => { _log(...args); logs.push(args.join(' ')); };

  try {
    const smtpHost = process.env.SMTP_HOST || '';
    const today    = new Date().toISOString().slice(0, 10);

    const items5d = db.prepare("SELECT id, label, start FROM items WHERE start = date(?, '+5 days') AND reminder_5d_sent = 0 AND status != 'chantier_termine'").all(today);
    const items1d = db.prepare("SELECT id, label, start FROM items WHERE start = date(?, '+1 days') AND reminder_1d_sent = 0 AND status != 'chantier_termine'").all(today);

    const diagnostic = {
      smtp_configuré: !!smtpHost,
      smtp_host: smtpHost || '(non défini)',
      date_aujourdhui: today,
      chantiers_J5: items5d.map(i => ({ id: i.id, label: i.label, start: i.start })),
      chantiers_J1: items1d.map(i => ({ id: i.id, label: i.label, start: i.start })),
    };

    await sendReminders();
    console.log = _log;
    res.json({ ok: true, diagnostic, logs });
  } catch(e) {
    console.log = _log;
    res.status(500).json({ error: e.message, logs });
  }
});

// ── Prévisualisation emails (admin) ───────────────────────────────

function getSampleItem() {
  return db.prepare(`
    SELECT i.*,
           c.name AS client_name, c.phones AS client_phones, c.emails AS client_emails,
           co.name AS company_name, co.emails AS company_emails, co.phones AS company_phones
    FROM items i
    LEFT JOIN clients c    ON c.id  = i.client_id
    LEFT JOIN companies co ON co.id = i.company_id
    ORDER BY i.start DESC LIMIT 1
  `).get();
}

app.get('/api/email-preview/:type', requireAuth, requireAdmin, (req, res) => {
  const item = getSampleItem();
  if (!item) return res.status(404).send('<p>Aucun chantier en base pour la prévisualisation.</p>');

  let html = '';
  const type = req.params.type;

  if (type === 'reminder-5d') {
    ({ html } = buildReminderEmail(item, 5));
  } else if (type === 'reminder-1d') {
    ({ html } = buildReminderEmail(item, 1));
  } else if (type === 'change-created') {
    const co = db.prepare('SELECT * FROM companies WHERE id=?').get(item.company_id);
    const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(item.client_id);
    html = buildChangeNotifHtml({ ...item, company_name: co?.name, client_name: cl?.name, client_phones: cl?.phones, client_emails: cl?.emails }, 'créé', { username: req.session.username });
  } else if (type === 'change-modified') {
    const co = db.prepare('SELECT * FROM companies WHERE id=?').get(item.company_id);
    const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(item.client_id);
    const sampleDiff = [
      { label: 'Date de fin',      from: item.end ? formatDateFR(item.end) : '—',   to: item.end ? formatDateFR(addDays(item.end, 3)) : '—' },
      { label: 'Notes',            from: item.notes || '—',                          to: (item.notes || '') + ' (mise à jour)' },
      { label: 'État',             from: 'Devis signé',                              to: 'Chantier en cours' },
    ];
    html = buildChangeNotifHtml({ ...item, company_name: co?.name, client_name: cl?.name, client_phones: cl?.phones, client_emails: cl?.emails }, 'modifié', { username: req.session.username, diff: sampleDiff });
  } else if (type === 'extend-conflict') {
    const co  = db.prepare('SELECT * FROM companies WHERE id=?').get(item.company_id);
    const cl  = db.prepare('SELECT * FROM clients WHERE id=?').get(item.client_id);
    const mainItem = { ...item, company_name: co?.name || '—', label: item.label || 'Chantier A' };
    const ciStart  = item.end;
    const ciEnd    = addDays(item.end, 4);
    const newStart = addDays(item.end, 3);
    const newEnd2  = addDays(item.end, 7);
    const logoHtml = `<img src="cid:favicon_ext" alt="Tradespeople Manager" width="40" height="40" style="width:40px;height:40px;border-radius:8px;display:block">`;
    html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr><td style="background:#2c3e50;padding:20px 28px">
          <table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
            <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
            <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
          </tr></table>
        </td></tr>
        <tr><td style="background:#e67e22;padding:10px 28px">
          <span style="color:#fff;font-size:.9rem;font-weight:600">Décalage de chantier — ${esc(item.label || 'Chantier B')}</span>
        </td></tr>
        <tr><td style="padding:28px 28px 8px">
          <p style="margin:0 0 16px;font-size:1rem;color:#2c3e50">Bonjour,</p>
          <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
            Le chantier <strong>${esc(mainItem.label)}</strong> (${esc(mainItem.company_name)})
            a été prolongé jusqu'au <strong>${formatDateFR(addDays(item.end, 2))}</strong>.<br>
            En conséquence, votre chantier <strong>${esc(item.label || 'Chantier B')}</strong>
            pour le client <strong>${esc(cl?.name || '—')}</strong>
            a été décalé et démarrera le <strong>${formatDateFR(newStart)}</strong>.
          </p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
            <tr><td style="padding:16px 20px">
              <table width="100%" cellpadding="0" cellspacing="6">
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;width:130px;padding-bottom:8px">Chantier décalé</td>
                  <td style="font-size:.95rem;font-weight:700;color:#2c3e50;padding-bottom:8px">${esc(item.label || 'Chantier B')}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Client</td>
                  <td style="font-size:.95rem;color:#2c3e50;padding-bottom:8px">${esc(cl?.name || '—')}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Ancien début</td>
                  <td style="font-size:.95rem;color:#c0392b;text-decoration:line-through;padding-bottom:8px">${formatDateFR(ciStart)}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:8px">Nouveau début</td>
                  <td style="font-size:.95rem;color:#27ae60;font-weight:700;padding-bottom:8px">${formatDateFR(newStart)}</td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem">Nouvelle fin</td>
                  <td style="font-size:.95rem;color:#27ae60;font-weight:700">${formatDateFR(newEnd2)}</td>
                </tr>
              </table>
            </td></tr>
          </table>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
        </td></tr>
        <tr><td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
          Ce message est envoyé automatiquement par le Tradespeople Manager. Ne pas répondre à cet email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  } else if (type === 'weekly-recap') {
    const items     = db.prepare('SELECT * FROM items ORDER BY start').all();
    const companies = db.prepare('SELECT * FROM companies').all();
    const clients   = db.prepare('SELECT * FROM clients').all();
    const today     = getTodayParis();
    const in7       = new Date(); in7.setDate(in7.getDate() + 7);
    const in7s      = in7.toISOString().slice(0, 10);
    const upcoming  = items
      .filter(it => (it.extension_end || it.end) >= today && it.start <= in7s)
      .sort((a, b) => a.start.localeCompare(b.start));

    const STATUS_FR = { devis_signe: 'Devis signé', chantier_en_cours: 'En cours', chantier_termine: 'Terminé' };
    const STATUS_COLOR = { devis_signe: '#27ae60', chantier_en_cours: '#3498db', chantier_termine: '#e74c3c' };

    const faviconB64 = fs.existsSync(path.join(__dirname, 'public', 'favicon.png'))
      ? `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'public', 'favicon.png')).toString('base64')}`
      : '';
    const logoHtml = faviconB64
      ? `<img src="${faviconB64}" alt="Tradespeople Manager" width="36" height="36" style="width:36px;height:36px;border-radius:7px;display:block">`
      : '';

    let rowsHtml = '';
    if (!upcoming.length) {
      rowsHtml = `<tr><td colspan="5" style="text-align:center;padding:20px;color:#7f8c8d;font-size:.9rem">Aucun chantier à venir dans les 7 prochains jours.</td></tr>`;
    } else {
      upcoming.forEach((it, idx) => {
        const co = companies.find(c => c.id === it.company_id || c.id === it.companyId);
        const cl = clients.find(c => c.id === it.client_id || c.id === it.clientId);
        const bg = idx % 2 === 0 ? '#f7f9fc' : '#ffffff';
        const sc = STATUS_COLOR[it.status] || '#999';
        const sl = STATUS_FR[it.status] || it.status;
        rowsHtml += `<tr style="background:${bg}">
          <td style="padding:10px 12px;font-size:.88rem;color:#2c3e50;font-weight:600">${esc(co?.name || '—')}</td>
          <td style="padding:10px 12px;font-size:.88rem;color:#2c3e50">${esc(cl?.name || '—')}</td>
          <td style="padding:10px 12px;font-size:.88rem;color:#2c3e50">${esc(it.label || '—')}</td>
          <td style="padding:10px 12px;font-size:.88rem;color:#7f8c8d;white-space:nowrap">${formatDateFR(it.start)} → ${formatDateFR(it.extension_end || it.end)}</td>
          <td style="padding:10px 12px;font-size:.82rem"><span style="display:inline-block;padding:2px 8px;border-radius:10px;background:${sc}22;color:${sc};font-weight:700">${sl}</span></td>
        </tr>`;
      });
    }

    html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="620" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr><td style="background:#3c6289;padding:20px 28px">
          <table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
            <td style="vertical-align:middle;padding-right:12px">${logoHtml}</td>
            <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
          </tr></table>
        </td></tr>
        <tr><td style="background:#819f34;padding:10px 28px">
          <span style="color:#fff;font-size:.9rem;font-weight:600">📅 Récap planning — semaine du ${formatDateFR(today)}</span>
        </td></tr>
        <tr><td style="padding:24px 28px 8px">
          <p style="margin:0 0 20px;font-size:1rem;color:#2c3e50">
            Bonjour,<br><br>
            Voici le récapitulatif des <strong>${upcoming.length} chantier(s)</strong> à venir dans les 7 prochains jours.
          </p>
          <table width="100%" cellpadding="0" cellspacing="0" style="border-radius:8px;border:1px solid #dde3ec;overflow:hidden;margin-bottom:24px">
            <thead>
              <tr style="background:#3c6289">
                <th style="padding:10px 12px;text-align:left;color:#fff;font-size:.82rem;font-weight:600">Société</th>
                <th style="padding:10px 12px;text-align:left;color:#fff;font-size:.82rem;font-weight:600">Client</th>
                <th style="padding:10px 12px;text-align:left;color:#fff;font-size:.82rem;font-weight:600">Chantier</th>
                <th style="padding:10px 12px;text-align:left;color:#fff;font-size:.82rem;font-weight:600">Période</th>
                <th style="padding:10px 12px;text-align:left;color:#fff;font-size:.82rem;font-weight:600">État</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">Tradespeople Manager</strong></p>
        </td></tr>
        <tr><td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
          Ce message est envoyé automatiquement chaque lundi matin. Ne pas répondre à cet email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } else if (type === 'quote-send' || type === 'quote-reminder') {
    const sampleQuote = db.prepare("SELECT * FROM quotes ORDER BY created_at DESC LIMIT 1").get()
      || { id: 'sample', title: 'Rénovation salle de bain', description: 'Devis complet travaux', amount: 12500, status: 'devis_envoye' };
    const sampleClient = sampleQuote.client_id
      ? db.prepare('SELECT * FROM clients WHERE id=?').get(sampleQuote.client_id)
      : null;
    const cl = sampleClient || { id: 'sample', name: 'Dupont Marie', emails: '[]', phones: '[]' };
    const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
    const dossierUrl = `${appUrl}/mes-devis/${cl.id}`;
    const isReminder = type === 'quote-reminder';
    const weekNum = isReminder ? (parseInt(req.query.week) || 1) : 0;
    const body = buildQuoteEmailBody(sampleQuote, cl, { isReminder, weekNum, dossierUrl });
    const { html: qHtml, attachments: qAtt } = buildPersonalEmail({
      title: isReminder ? `Un point sur vos devis — Tradespeople Manager` : `Vos devis sont prêts — Tradespeople Manager`,
      preheader: isReminder ? "Pascal d'Tradespeople Manager revient vers vous." : "Pascal d'Tradespeople Manager vous a préparé vos devis.",
      bodyHtml: body,
    });
    html = qHtml;
  } else if (type === 'rdv-reminder') {
    const sampleAppt = db.prepare("SELECT * FROM appointments ORDER BY created_at DESC LIMIT 1").get()
      || { id: 'x', date: getTodayParis(), time: '14:00', duration_minutes: 60, notes: 'Visite sur site pour évaluer les travaux de rénovation.', visio_link: '' };
    const cl2 = sampleAppt.client_id ? db.prepare('SELECT * FROM clients WHERE id=?').get(sampleAppt.client_id) : null;
    const fakeClient = cl2 || { name: 'Marie Dupont', emails: '[]' };
    const appUrl2 = (process.env.APP_URL || '').replace(/\/$/, '');
    const dateFR2 = formatDateTimeFR(sampleAppt.date, sampleAppt.time);
    html = buildEmailBase({ title: 'Rappel rendez-vous demain — Tradespeople Manager', preheader: `Votre rendez-vous a lieu demain, ${dateFR2}.`, accentColor: '#1a6b3c', bodyHtml: buildRdvReminderBody(sampleAppt, fakeClient, appUrl2) }).html;
  } else if (type === 'rdv-followup') {
    const sampleAppt = db.prepare("SELECT * FROM appointments ORDER BY created_at DESC LIMIT 1").get()
      || { id: 'x', date: getTodayParis(), time: '14:00', duration_minutes: 60, notes: '', visio_link: '', user_ids: '[]' };
    const cl3 = sampleAppt.client_id ? db.prepare('SELECT * FROM clients WHERE id=?').get(sampleAppt.client_id) : null;
    const fakeClient3 = cl3 || { name: 'Marie Dupont', emails: '[]', civility: 'M.' };
    const userIds3 = (() => { try { return JSON.parse(sampleAppt.user_ids || '[]'); } catch { return []; } })();
    let coordName3 = '';
    if (userIds3.length) { const u3 = db.prepare('SELECT first_name, last_name, username FROM users WHERE id=?').get(userIds3[0]); if (u3) coordName3 = [u3.first_name, u3.last_name].filter(Boolean).join(' ') || u3.username; }
    html = buildPersonalEmail({ title: 'Merci pour votre accueil — Tradespeople Manager', preheader: 'Merci pour le temps que vous nous avez accordé aujourd\'hui.', bodyHtml: buildFollowupEmailBody(sampleAppt, fakeClient3, coordName3) }).html;
  } else if (type === 'rdv-visio') {
    const sampleAppt = db.prepare("SELECT * FROM appointments WHERE visio_link != '' ORDER BY created_at DESC LIMIT 1").get()
      || { id: 'x', date: getTodayParis(), time: '14:00', duration_minutes: 60, notes: 'Visite de chantier et validation des travaux.', visio_link: 'https://meet.google.com/abc-defg-hij' };
    const cl4 = sampleAppt.client_id ? db.prepare('SELECT * FROM clients WHERE id=?').get(sampleAppt.client_id) : null;
    const fakeClient4 = cl4 || { name: 'Marie Dupont', emails: '[]' };
    html = buildEmailBase({ title: 'Votre lien de visioconférence — Tradespeople Manager', preheader: `Votre lien pour le RDV du ${formatDateTimeFR(sampleAppt.date, sampleAppt.time)}.`, accentColor: '#1a6b3c', bodyHtml: buildVisioEmailBody(sampleAppt, fakeClient4) }).html;
  } else if (type === 'welcome') {
    const faviconPath2 = path.join(__dirname, 'public', 'favicon.png');
    const b64w = fs.existsSync(faviconPath2) ? `data:image/png;base64,${fs.readFileSync(faviconPath2).toString('base64')}` : '';
    const logoW = b64w ? `<img src="${b64w}" alt="Tradespeople Manager" width="36" height="36" style="width:36px;height:36px;border-radius:7px;display:block">` : '';
    const sampleUser = 'pierre.dupont';
    const samplePwd  = 'Xm7kP3qNjR';
    const siteUrl    = 'https://planning.assist-renov.com';
    html = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <tr><td style="background:#3c6289;padding:20px 28px">
          <table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
            <td style="vertical-align:middle;padding-right:12px">${logoW}</td>
            <td style="vertical-align:middle;color:#fff;font-size:1.15rem;font-weight:700">Tradespeople Manager</td>
          </tr></table>
        </td></tr>
        <tr><td style="background:#819f34;padding:10px 28px">
          <span style="color:#fff;font-size:.9rem;font-weight:600">Bienvenue sur le Tradespeople Manager !</span>
        </td></tr>
        <tr><td style="padding:28px 28px 8px">
          <p style="margin:0 0 20px;font-size:1rem;color:#2c3e50">Bonjour <strong>${sampleUser}</strong>,</p>
          <p style="margin:0 0 24px;font-size:1rem;color:#2c3e50">
            Un compte a été créé pour vous sur le Tradespeople Manager.
            Voici vos identifiants de connexion :
          </p>
          <table width="100%" cellpadding="0" cellspacing="0"
                 style="background:#f8fafd;border-radius:8px;border:1px solid #dde3ec;margin-bottom:24px">
            <tr><td style="padding:20px 24px">
              <table width="100%" cellpadding="0" cellspacing="8">
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;width:140px;padding-bottom:12px">Adresse du site</td>
                  <td style="padding-bottom:12px"><a href="${siteUrl}" style="color:#3c6289;font-weight:600">${siteUrl}</a></td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem;padding-bottom:12px">Nom d'utilisateur</td>
                  <td style="padding-bottom:12px"><strong style="font-size:1rem;color:#2c3e50">${sampleUser}</strong></td>
                </tr>
                <tr>
                  <td style="color:#7f8c8d;font-size:.85rem">Mot de passe</td>
                  <td><strong style="font-size:1.1rem;color:#2c3e50;letter-spacing:1px;font-family:monospace">${samplePwd}</strong></td>
                </tr>
              </table>
            </td></tr>
          </table>
          <p style="margin:0 0 8px;font-size:.9rem;color:#e67e22;font-weight:600">
            ⚠️ Pensez à changer votre mot de passe après votre première connexion.
          </p>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">
            Pour cela, cliquez sur l'icône 🔑 dans le menu en haut de la page.
          </p>
          <p style="margin:0 0 28px;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">L'équipe Tradespeople Manager</strong></p>
        </td></tr>
        <tr><td style="background:#f8fafd;border-top:1px solid #dde3ec;padding:12px 28px;font-size:.78rem;color:#aaa">
          Ce message est envoyé automatiquement. Ne pas répondre à cet email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } else {
    return res.status(404).send('<p>Type inconnu.</p>');
  }

  // Remplacer les images CID par le logo en base64 pour la preview
  const faviconPath = path.join(__dirname, 'public', 'favicon.png');
  if (fs.existsSync(faviconPath)) {
    const b64 = fs.readFileSync(faviconPath).toString('base64');
    html = html.replace(/cid:favicon[a-z_]*/g, `data:image/png;base64,${b64}`);
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

const ADMIN_NAV = `<nav style="background:#2c3e50;padding:0 24px;display:flex;gap:4px;align-items:center;height:48px">
  <span style="color:#fff;font-weight:700;margin-right:12px;font-size:.95rem">Tradespeople Manager</span>
  <a href="/" style="color:#bdc3c7;text-decoration:none;padding:6px 12px;border-radius:4px;font-size:.9rem">Planning</a>
  <a href="/email-previews" style="color:#bdc3c7;text-decoration:none;padding:6px 12px;border-radius:4px;font-size:.9rem">Emails</a>
  <a href="/backups" style="color:#bdc3c7;text-decoration:none;padding:6px 12px;border-radius:4px;font-size:.9rem">Backups</a>
  <a href="/logs" style="color:#bdc3c7;text-decoration:none;padding:6px 12px;border-radius:4px;font-size:.9rem">Journal</a>
</nav>`;

app.get('/email-previews', requireAuth, requireAdmin, (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><title>Prévisualisation emails</title>
<style>body{font-family:sans-serif;background:#f0f2f5;margin:0}main{padding:32px}h1{color:#2c3e50;margin-bottom:24px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}.card{background:#fff;border-radius:10px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,.08);text-decoration:none;color:#2c3e50;display:block;transition:transform .15s}.card:hover{transform:translateY(-2px)}.card h3{margin:0 0 8px;font-size:1rem}.card p{margin:0;font-size:.85rem;color:#7f8c8d}.tag{display:inline-block;padding:2px 8px;border-radius:20px;font-size:.75rem;font-weight:600;margin-bottom:10px}.green{background:#d4edda;color:#155724}.orange{background:#ffecd2;color:#9a4e00}</style>
</head>
<body>
${ADMIN_NAV}
<main>
<h1>Prévisualisation des emails</h1>
<div class="grid">
  <a class="card" href="/api/email-preview/reminder-5d" target="_blank">
    <span class="tag green">Relance</span>
    <h3>Rappel J-5</h3>
    <p>Email envoyé 5 jours avant le début d'un chantier</p>
  </a>
  <a class="card" href="/api/email-preview/reminder-1d" target="_blank">
    <span class="tag green">Relance</span>
    <h3>Rappel J-1</h3>
    <p>Email envoyé la veille du début d'un chantier</p>
  </a>
  <a class="card" href="/api/email-preview/change-modified" target="_blank">
    <span class="tag orange">Notification</span>
    <h3>Chantier modifié</h3>
    <p>Email envoyé lors de la modification d'un chantier</p>
  </a>
  <a class="card" href="/api/email-preview/extend-conflict" target="_blank">
    <span class="tag orange">Extension</span>
    <h3>Décalage de chantier</h3>
    <p>Email envoyé à une société dont le chantier est décalé suite à une extension</p>
  </a>
  <a class="card" href="/api/email-preview/weekly-recap" target="_blank">
    <span class="tag" style="background:#e8f5e9;color:#2e7d32">Récap</span>
    <h3>Résumé hebdomadaire</h3>
    <p>Email envoyé chaque lundi avec les chantiers à venir dans les 7 prochains jours</p>
  </a>
  <a class="card" href="/api/email-preview/welcome" target="_blank">
    <span class="tag" style="background:#e8eaf6;color:#283593">Compte</span>
    <h3>Bienvenue nouvel utilisateur</h3>
    <p>Email envoyé lors de la création d'un compte avec les identifiants de connexion</p>
  </a>
  <a class="card" href="/api/email-preview/quote-send" target="_blank">
    <span class="tag" style="background:#d4edda;color:#155724">Devis</span>
    <h3>Envoi devis client</h3>
    <p>Email envoyé au client lors de la création d'un devis avec lien vers son dossier</p>
  </a>
  <a class="card" href="/api/email-preview/quote-reminder?week=1" target="_blank">
    <span class="tag orange">Relance</span>
    <h3>Relance devis (J+10)</h3>
    <p>Envoyée 10 jours après l'envoi si le devis n'est pas signé</p>
  </a>
  <a class="card" href="/api/email-preview/rdv-reminder" target="_blank">
    <span class="tag orange">RDV</span>
    <h3>Rappel RDV J-1</h3>
    <p>Email envoyé au client la veille d'un rendez-vous planifié</p>
  </a>
  <a class="card" href="/api/email-preview/rdv-followup" target="_blank">
    <span class="tag" style="background:#e3f2fd;color:#0d47a1">RDV</span>
    <h3>Remerciement (manuel)</h3>
    <p>Email déclenché manuellement via le bouton "Merci" dans la page Rendez-vous — envoyé dans 15 minutes</p>
  </a>
  <a class="card" href="/api/email-preview/rdv-visio" target="_blank">
    <span class="tag" style="background:#e8f5e9;color:#2e7d32">RDV</span>
    <h3>Lien visioconférence</h3>
    <p>Email envoyé manuellement pour transmettre le lien de visio au client</p>
  </a>
</div>
</main>
</body></html>`);
});

app.get('/backups', requireAuth, requireAdmin, (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><title>Backups — Tradespeople Manager</title>
<style>
  *{box-sizing:border-box}body{font-family:'Segoe UI',sans-serif;background:#f0f2f5;margin:0}
  main{padding:32px;max-width:900px}h1{color:#2c3e50;margin-bottom:8px}
  .subtitle{color:#7f8c8d;font-size:.9rem;margin-bottom:28px}
  .section{background:#fff;border-radius:10px;box-shadow:0 2px 8px rgba(0,0,0,.07);margin-bottom:24px;overflow:hidden}
  .section-header{padding:18px 24px;border-bottom:1px solid #eee;display:flex;align-items:center;justify-content:space-between}
  .section-header h2{margin:0;font-size:1rem;color:#2c3e50}
  table{width:100%;border-collapse:collapse}
  th,td{padding:10px 16px;text-align:left;font-size:.875rem;border-bottom:1px solid #f0f2f5}
  th{color:#7f8c8d;font-weight:600;font-size:.78rem;text-transform:uppercase;letter-spacing:.04em;background:#fafbfc}
  tr:last-child td{border-bottom:none}
  tr:hover td{background:#f8f9fa}
  .btn{display:inline-block;padding:5px 14px;border-radius:6px;border:none;cursor:pointer;font-size:.82rem;font-weight:600}
  .btn-primary{background:#3498db;color:#fff}.btn-primary:hover{background:#2980b9}
  .btn-ghost{background:#f0f2f5;color:#2c3e50;border:1px solid #dde3ec}.btn-ghost:hover{background:#e5e9ef}
  .btn:disabled{opacity:.5;cursor:not-allowed}
  .badge{display:inline-block;padding:2px 8px;border-radius:20px;font-size:.75rem;font-weight:600}
  .badge-local{background:#d4edda;color:#155724}.badge-nas{background:#cce5ff;color:#004085}
  .msg{padding:16px 24px;font-size:.875rem;color:#7f8c8d}
  .error{color:#c0392b}.success{color:#27ae60}
  #alert{padding:12px 20px;font-size:.875rem;display:none;border-radius:6px;margin-bottom:16px}
  .alert-ok{background:#d4edda;color:#155724}.alert-err{background:#f8d7da;color:#721c24}
</style>
</head>
<body>
${ADMIN_NAV}
<main>
<h1>Backups</h1>
<p class="subtitle">Sauvegardes locales (toutes les heures, 7 jours) et NAS. La base actuelle est sauvegardée avant toute restauration.</p>
<div id="alert"></div>

<div class="section">
  <div class="section-header">
    <h2>💾 Backups locaux</h2>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" id="runBackupBtn" onclick="runBackup()">+ Backup maintenant</button>
      <button class="btn btn-ghost" onclick="loadLocal()">↻ Actualiser</button>
    </div>
  </div>
  <div id="localList"><p class="msg">Chargement…</p></div>
</div>

<div class="section">
  <div class="section-header">
    <h2>&#128190; Backups NAS</h2>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" id="runNasBackupBtn" onclick="runNasBackup()">+ Backup NAS maintenant</button>
      <button class="btn btn-ghost" onclick="loadNas()">↻ Actualiser</button>
    </div>
  </div>
  <div id="nasList"><p class="msg">Cliquez sur "Actualiser" pour lister les backups du NAS.</p></div>
</div>
</main>

<script>
function parseDate(name) {
  // Extraire toutes les séquences de chiffres du nom de fichier
  const nums = name.replace(/\.db$/,'').match(/\d+/g);
  if (!nums) return '—';
  // Chercher l'index du bloc année (4 chiffres, >= 2020)
  const yi = nums.findIndex(n => n.length === 4 && parseInt(n) >= 2020);
  if (yi === -1) return '—';
  const year = nums[yi], month = nums[yi+1], day = nums[yi+2];
  const hour = nums[yi+3], min = nums[yi+4];
  if (!year || !month || !day) return '—';
  if (hour && min) return year + '-' + month + '-' + day + ' à ' + hour + 'h' + min;
  return year + '-' + month + '-' + day;
}

function showAlert(msg, ok) {
  const el = document.getElementById('alert');
  el.textContent = msg;
  el.className = ok ? 'alert-ok' : 'alert-err';
  el.style.display = 'block';
  setTimeout(() => el.style.display = 'none', 5000);
}

function buildTable(files, source) {
  if (!files.length) return '<p class="msg">Aucun backup trouvé.</p>';
  let h = '<table><thead><tr><th>Fichier</th><th>Date</th><th>Source</th><th></th></tr></thead><tbody>';
  for (const f of files) {
    const badge = source === 'nas'
      ? '<span class="badge badge-nas">NAS</span>'
      : '<span class="badge badge-local">Local</span>';
    h += \`<tr>
      <td style="font-family:monospace;font-size:.8rem">\${f.name}</td>
      <td>\${f.date || '—'}</td>
      <td>\${badge}</td>
      <td style="text-align:right"><button class="btn btn-primary" onclick="restore('\${f.name}', '\${source}', this)">Restaurer</button></td>
    </tr>\`;
  }
  return h + '</tbody></table>';
}

async function runNasBackup() {
  const btn = document.getElementById('runNasBackupBtn');
  btn.disabled = true; btn.textContent = 'En cours…';
  try {
    const res = await fetch('/api/backups/run-nas', { method: 'POST' }).then(r => r.json());
    if (!res.ok) throw new Error(res.error || 'Erreur inconnue');
    showAlert('Backup NAS créée : ' + res.file, true);
    await loadNas();
  } catch(e) { showAlert('Erreur : ' + e.message, false); }
  finally { btn.disabled = false; btn.textContent = '+ Backup NAS maintenant'; }
}

async function runBackup() {
  const btn = document.getElementById('runBackupBtn');
  btn.disabled = true; btn.textContent = 'En cours…';
  try {
    const res = await fetch('/api/backups/run', { method: 'POST' }).then(r => r.json());
    if (!res.ok) throw new Error(res.error || 'Erreur inconnue');
    showAlert('Backup créée : ' + res.file, true);
    await loadLocal();
  } catch(e) { showAlert('Erreur : ' + e.message, false); }
  finally { btn.disabled = false; btn.textContent = '+ Backup maintenant'; }
}

async function loadLocal() {
  const el = document.getElementById('localList');
  el.innerHTML = '<p class="msg">Chargement…</p>';
  try {
    const files = await fetch('/api/backups').then(r => r.json());
    el.innerHTML = buildTable(files, 'local');
  } catch(e) { el.innerHTML = '<p class="msg error">Erreur : ' + e.message + '</p>'; }
}

async function loadNas() {
  const el = document.getElementById('nasList');
  el.innerHTML = '<p class="msg">Connexion au NAS…</p>';
  try {
    const files = await fetch('/api/backups/nas').then(r => r.json());
    if (files.error) throw new Error(files.error);
    el.innerHTML = buildTable(files, 'nas');
  } catch(e) { el.innerHTML = '<p class="msg error">Erreur : ' + e.message + '</p>'; }
}

async function restore(filename, source, btn) {
  if (!confirm('Restaurer "' + filename + '" ?\\n\\nLa base actuelle sera sauvegardée avant l\\'opération.')) return;
  btn.disabled = true; btn.textContent = 'En cours…';
  try {
    const endpoint = source === 'nas' ? '/api/backups/restore' : '/api/backups/restore-local';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename })
    }).then(r => r.json());
    if (res.error) throw new Error(res.error);
    showAlert(res.message || 'Restauration effectuée.', true);
    setTimeout(() => location.reload(), 2000);
  } catch(e) {
    showAlert('Erreur : ' + e.message, false);
    btn.disabled = false; btn.textContent = 'Restaurer';
  }
}

loadLocal();
</script>
</body></html>`);
});

// ── Journal (admin) ───────────────────────────────────────────────

app.get('/api/logs', requireAuth, requireAdmin, (req, res) => {
  if (!fs.existsSync(LOGS_DIR)) return res.json([]);
  const files = fs.readdirSync(LOGS_DIR)
    .filter(f => f.endsWith('.log'))
    .sort().reverse()
    .map(f => ({ date: f.replace('.log', ''), size: fs.statSync(path.join(LOGS_DIR, f)).size }));
  res.json(files);
});

app.get('/api/logs/:date', requireAuth, requireAdmin, (req, res) => {
  const file = path.join(LOGS_DIR, `${req.params.date}.log`);
  if (!fs.existsSync(file)) return res.json({ lines: [] });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).reverse();
  res.json({ lines });
});

app.get('/logs', requireAuth, requireAdmin, (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Journal — Tradespeople Manager</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:'Segoe UI',sans-serif;background:#f0f2f5;color:#2c3e50}
  nav{background:#2c3e50;padding:0 24px;height:56px;display:flex;align-items:center;gap:16px}
  nav a{color:rgba(255,255,255,.75);text-decoration:none;font-size:.9rem;padding:6px 12px;border-radius:6px}
  nav a:hover{background:rgba(255,255,255,.15);color:#fff}
  nav .logo{color:#fff;font-weight:700;margin-right:auto}
  main{max-width:1100px;margin:0 auto;padding:24px}
  h1{font-size:1.4rem;margin-bottom:20px}
  .card{background:#fff;border-radius:8px;border:1px solid #dde3ec;box-shadow:0 1px 4px rgba(0,0,0,.06)}
  .controls{display:flex;gap:12px;align-items:center;margin-bottom:16px;flex-wrap:wrap}
  select,input{border:1px solid #dde3ec;border-radius:6px;padding:7px 12px;font-size:.9rem;background:#fff}
  .log-list{font-family:monospace;font-size:.82rem;line-height:1.7}
  .log-line{padding:5px 16px;border-bottom:1px solid #f0f2f5;display:flex;gap:12px;align-items:baseline}
  .log-line:last-child{border-bottom:none}
  .log-line:hover{background:#f8fafd}
  .ts{color:#7f8c8d;white-space:nowrap;flex-shrink:0}
  .user{color:#3498db;font-weight:600;white-space:nowrap;flex-shrink:0}
  .cat{display:inline-block;padding:1px 7px;border-radius:10px;font-size:.75rem;font-weight:700;white-space:nowrap;flex-shrink:0}
  .msg{color:#2c3e50}
  .empty{text-align:center;padding:40px;color:#7f8c8d}
  .cat-CHANTIER{background:#d4edda;color:#155724}
  .cat-SOCIÉTÉ{background:#d1ecf1;color:#0c5460}
  .cat-CLIENT{background:#e2d9f3;color:#4a2070}
  .cat-EMAIL{background:#fff3cd;color:#856404}
  .cat-EMAIL-ERREUR{background:#f8d7da;color:#721c24}
  .cat-STATUT,.cat-STATUT-AUTO{background:#e2e3e5;color:#383d41}
  .cat-EXTENSION,.cat-DÉCALAGE{background:#ffecd2;color:#9a4e00}
  .cat-HISTORIQUE{background:#d4edda;color:#155724}
  .cat-AUTH{background:#e8eaf6;color:#283593}
  .cat-UTILISATEUR{background:#f3e5f5;color:#6a1b9a}
</style>
</head>
<body>
<nav>
  <span class="logo">Tradespeople Manager</span>
  <a href="/">Planning</a>
  <a href="/email-previews">Emails</a>
  <a href="/backups">Backups</a>
  <a href="/logs">Journal</a>
</nav>
<main>
  <h1>Journal d'activité</h1>
  <div class="controls">
    <select id="dateSelect"><option value="">Chargement…</option></select>
    <input type="text" id="search" placeholder="Filtrer…" style="width:220px">
    <span id="count" style="font-size:.85rem;color:#7f8c8d;margin-left:auto"></span>
  </div>
  <div class="card">
    <div class="log-list" id="logList"><div class="empty">Sélectionnez une date.</div></div>
  </div>
</main>
<script>
  let allLines = [];

  async function loadDates() {
    const dates = await fetch('/api/logs').then(r => r.json());
    const sel = document.getElementById('dateSelect');
    sel.innerHTML = '';
    if (!dates.length) { sel.innerHTML = '<option>Aucun journal</option>'; return; }
    dates.forEach(d => {
      const opt = new Option(d.date + ' (' + (d.size / 1024).toFixed(1) + ' Ko)', d.date);
      sel.appendChild(opt);
    });
    await loadLog(dates[0].date);
    sel.addEventListener('change', () => loadLog(sel.value));
  }

  async function loadLog(date) {
    const data = await fetch('/api/logs/' + date).then(r => r.json());
    allLines = data.lines || [];
    renderLines();
  }

  function renderLines() {
    const q = document.getElementById('search').value.toLowerCase();
    const filtered = q ? allLines.filter(l => l.toLowerCase().includes(q)) : allLines;
    document.getElementById('count').textContent = filtered.length + ' entrée(s)';
    if (!filtered.length) {
      document.getElementById('logList').innerHTML = '<div class="empty">Aucune entrée.</div>';
      return;
    }
    document.getElementById('logList').innerHTML = filtered.map(line => {
      const m = line.match(/^\\[([\\d\\- :]+)\\](?:\\s*\\[([^\\]]+)\\])?\\s*\\[([^\\]]+)\\]\\s*(.*)$/);
      if (!m) return '<div class="log-line"><span class="msg">' + line + '</span></div>';
      const [, ts, user, cat, msg] = m;
      return '<div class="log-line">' +
        '<span class="ts">' + ts + '</span>' +
        (user ? '<span class="user">' + user + '</span>' : '') +
        '<span class="cat cat-' + cat + '">' + cat + '</span>' +
        '<span class="msg">' + msg + '</span>' +
        '</div>';
    }).join('');
  }

  document.getElementById('search').addEventListener('input', renderLines);
  loadDates();
</script>
</body>
</html>`);
});

// ── Récap hebdomadaire PDF ────────────────────────────────────────

function generateWeeklyPDF(items, companies, clients) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const today = getTodayParis();
    const in7   = new Date(); in7.setDate(in7.getDate() + 7);
    const in60s = in7.toISOString().slice(0, 10);

    const upcoming = items
      .filter(it => (it.extension_end || it.end) >= today && it.start <= in60s)
      .sort((a, b) => a.start.localeCompare(b.start));

    // En-tête
    doc.fontSize(20).fillColor('#3c6289').text('Tradespeople Manager — Récap Planning', { align: 'center' });
    doc.fontSize(10).fillColor('#666').text(`Généré le ${formatDateFR(today)} — ${upcoming.length} chantier(s) à venir (7 jours)`, { align: 'center' });
    doc.moveDown(1.5);

    if (!upcoming.length) {
      doc.fontSize(12).fillColor('#444').text('Aucun chantier à venir dans les 60 prochains jours.');
      doc.end(); return;
    }

    // En-têtes tableau
    const colX = [40, 170, 290, 370, 450];
    const colW = [125, 115, 75,  75,  90];
    const rowH = 22;

    function drawHeader(y) {
      doc.rect(40, y, 515, rowH).fill('#3c6289');
      doc.fontSize(9).fillColor('#fff');
      ['Société', 'Client', 'Début', 'Fin', 'État'].forEach((h, i) => {
        doc.text(h, colX[i] + 4, y + 6, { width: colW[i], lineBreak: false });
      });
    }

    const STATUS_FR = { devis_signe: 'Devis signé', chantier_en_cours: 'En cours', chantier_termine: 'Terminé' };

    let y = doc.y;
    drawHeader(y);
    y += rowH;

    upcoming.forEach((it, idx) => {
      if (y > 760) { doc.addPage(); y = 40; drawHeader(y); y += rowH; }
      const co = companies.find(c => c.id === it.company_id || c.id === it.companyId);
      const cl = clients.find(c => c.id === it.client_id || c.id === it.clientId);
      const bg = idx % 2 === 0 ? '#f7f9fc' : '#ffffff';
      doc.rect(40, y, 515, rowH).fill(bg);
      doc.fontSize(8).fillColor('#222');
      const cells = [
        co?.name || '—',
        cl?.name || '—',
        formatDateFR(it.start),
        formatDateFR(it.extension_end || it.end),
        STATUS_FR[it.status] || it.status,
      ];
      cells.forEach((val, i) => {
        doc.text(String(val), colX[i] + 4, y + 7, { width: colW[i] - 6, lineBreak: false, ellipsis: true });
      });
      // Ligne séparatrice
      doc.moveTo(40, y + rowH).lineTo(555, y + rowH).strokeColor('#dde3ec').lineWidth(0.5).stroke();
      y += rowH;
    });

    doc.end();
  });
}

async function sendWeeklyRecap() {
  const transport = getMailTransport();
  if (!transport) { console.log('[recap] SMTP non configuré, ignoré.'); return; }

  const items     = db.prepare('SELECT * FROM items ORDER BY start').all();
  const companies = db.prepare('SELECT * FROM companies').all();
  const clients   = db.prepare('SELECT * FROM clients').all();

  try {
    const pdfBuffer = await generateWeeklyPDF(items, companies, clients);
    const today = getTodayParis();
    const fromEmail = process.env.SMTP_USER || '';
    const RECAP_TO  = IS_PROD ? (process.env.RECAP_EMAIL || 'devis@assist-renov.com') : null;
    if (!RECAP_TO) return;

    await transport.sendMail({
      from:    `"Tradespeople Manager" <${fromEmail}>`,
      to:      RECAP_TO,
      subject: `📅 Récap planning hebdomadaire — ${formatDateFR(today)}`,
      html: `<div style="font-family:sans-serif;padding:16px">
        <h2 style="color:#3c6289">Récap planning hebdomadaire</h2>
        <p>Veuillez trouver en pièce jointe le récapitulatif des chantiers à venir (7 jours).</p>
        <p style="color:#888;font-size:.85rem">Tradespeople Manager — envoi automatique chaque lundi</p>
      </div>`,
      attachments: [{ filename: `planning-${today}.pdf`, content: pdfBuffer, contentType: 'application/pdf' }],
    });

    writeLog('RECAP', `Récap hebdomadaire PDF envoyé à ${RECAP_TO}`);
    console.log('[recap] Récap hebdomadaire envoyé.');
  } catch (e) {
    writeLog('RECAP-ERREUR', `Échec envoi récap : ${e.message}`);
    console.error('[recap] Erreur :', e.message);
  }
}

// Chaque lundi à 7h00 (Paris)
cron.schedule('0 7 * * 1', sendWeeklyRecap, { timezone: 'Europe/Paris' });

// Endpoint pour forcer l'envoi
app.post('/api/recap/run', requireAuth, requireAdmin, async (req, res) => {
  await sendWeeklyRecap();
  res.json({ ok: true });
});

// ── Export PDF du planning (Gantt paysage, mois ou année) ─────────

function computeGanttLanes(items) {
  const sorted = [...items].sort((a, b) => a.s - b.s);
  const lanes = [];
  for (const item of sorted) {
    let placed = false;
    for (const lane of lanes) {
      if (lane.every(it => it.e < item.s || it.s > item.e)) { lane.push(item); placed = true; break; }
    }
    if (!placed) lanes.push([item]);
  }
  return lanes;
}

function generateGanttPDF({ mode, year, month, entityType, entityIds, items, companies, clients }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const MONTHS_FR = ['Janvier','Février','Mars','Avril','Mai','Juin','Juillet','Août','Septembre','Octobre','Novembre','Décembre'];
    const STATUS_COLORS = { devis_signe: '#27ae60', chantier_en_cours: '#3498db', chantier_termine: '#e74c3c', en_attente: '#95a5a6' };
    const STATUS_LABELS = { devis_signe: 'Devis signé', chantier_en_cours: 'Chantier en cours', chantier_termine: 'Chantier terminé', en_attente: 'En attente' };
    const pool = entityType === 'company' ? companies : clients;
    const entities = entityIds.map(id => pool.find(e => e.id === id)).filter(Boolean);

    const pageW = doc.page.width, pageH = doc.page.height;
    const marginX = 30, marginY = 30, labelW = 150, headerH = 20;
    const colCount = mode === 'year' ? 12 : new Date(year, month, 0).getDate();
    const colLabel = i => mode === 'year' ? MONTHS_FR[i].slice(0, 3) : String(i + 1);
    const periodLabel = mode === 'year' ? String(year) : `${MONTHS_FR[month - 1]} ${year}`;
    const timelineW = pageW - marginX * 2 - labelW;
    const colW = timelineW / colCount;

    doc.fontSize(18).fillColor('#3c6289').text(`Tradespeople Manager — Planning (${entityType === 'company' ? 'Sociétés' : 'Clients'})`, marginX, marginY, { width: pageW - marginX * 2, align: 'center' });
    doc.fontSize(10).fillColor('#666').text(periodLabel, { align: 'center' });
    let y = doc.y + 12;

    function drawTimelineHeader(yy) {
      doc.rect(marginX, yy, labelW, headerH).fill('#2c4f70');
      doc.fontSize(8).fillColor('#fff').text(entityType === 'company' ? 'Société' : 'Client', marginX + 5, yy + 6);
      doc.rect(marginX + labelW, yy, timelineW, headerH).fill('#3c6289');
      doc.fontSize(7).fillColor('#fff');
      for (let i = 0; i < colCount; i++) {
        doc.text(colLabel(i), marginX + labelW + i * colW, yy + 6, { width: colW, align: 'center', lineBreak: false });
      }
    }

    if (!entities.length) {
      doc.fontSize(12).fillColor('#444').text('Aucun client/société sélectionné.', marginX, y);
      doc.end(); return;
    }

    drawTimelineHeader(y);
    y += headerH;

    for (const entity of entities) {
      let entityItems;
      if (mode === 'year') {
        const yearStart = `${year}-01-01`, yearEnd = `${year}-12-31`;
        entityItems = items.filter(it => {
          const matchEntity = entityType === 'company' ? it.company_id === entity.id : it.client_id === entity.id;
          const effEnd = (it.extension_end && it.extension_end > it.end) ? it.extension_end : it.end;
          return matchEntity && it.start <= yearEnd && effEnd >= yearStart;
        }).map(it => {
          const effEnd = (it.extension_end && it.extension_end > it.end) ? it.extension_end : it.end;
          const s = it.start < yearStart ? 1 : parseInt(it.start.slice(5, 7), 10);
          const e = effEnd > yearEnd ? 12 : parseInt(effEnd.slice(5, 7), 10);
          return { ...it, s, e };
        });
      } else {
        const mm = String(month).padStart(2, '0');
        const firstDay = `${year}-${mm}-01`;
        const lastDay = `${year}-${mm}-${String(colCount).padStart(2, '0')}`;
        entityItems = items.filter(it => {
          const matchEntity = entityType === 'company' ? it.company_id === entity.id : it.client_id === entity.id;
          const effEnd = (it.extension_end && it.extension_end > it.end) ? it.extension_end : it.end;
          return matchEntity && it.start <= lastDay && effEnd >= firstDay;
        }).map(it => {
          const effEnd = (it.extension_end && it.extension_end > it.end) ? it.extension_end : it.end;
          const s = it.start < firstDay ? 1 : parseInt(it.start.slice(8, 10), 10);
          const e = effEnd > lastDay ? colCount : parseInt(effEnd.slice(8, 10), 10);
          return { ...it, s, e };
        });
      }

      const lanes = computeGanttLanes(entityItems);
      if (!lanes.length) lanes.push([]);
      const rowH = 16;
      const groupH = lanes.length * rowH;

      if (y + groupH > pageH - marginY) { doc.addPage(); y = marginY; drawTimelineHeader(y); y += headerH; }

      doc.rect(marginX, y, labelW, groupH).fillAndStroke('#f7f9fc', '#dde3ec');
      doc.fontSize(8).fillColor('#222').text(entity.name, marginX + 5, y + 4, { width: labelW - 10, ellipsis: true });

      lanes.forEach((lane, li) => {
        const rowY = y + li * rowH;
        doc.rect(marginX + labelW, rowY, timelineW, rowH).strokeColor('#eee').lineWidth(0.5).stroke();
        for (const item of lane) {
          const x = marginX + labelW + (item.s - 1) * colW;
          const w = Math.max((item.e - item.s + 1) * colW - 1, 1);
          doc.rect(x + 0.5, rowY + 2, w, rowH - 4).fill(STATUS_COLORS[item.status] || '#999');
          const counterpart = entityType === 'company'
            ? clients.find(c => c.id === item.client_id)
            : companies.find(c => c.id === item.company_id);
          if (counterpart && w > 14) {
            doc.fontSize(6.5).fillColor('#fff')
              .text(counterpart.name, x + 3, rowY + 3.5, { width: w - 6, height: rowH - 6, ellipsis: true, lineBreak: false });
          }
        }
      });
      y += groupH;
    }

    y += 14;
    if (y > pageH - marginY - 20) { doc.addPage(); y = marginY; }
    doc.fontSize(8).fillColor('#444');
    let lx = marginX;
    for (const [key, label] of Object.entries(STATUS_LABELS)) {
      doc.rect(lx, y, 8, 8).fill(STATUS_COLORS[key]);
      doc.fillColor('#444').text(label, lx + 12, y - 1, { lineBreak: false });
      lx += 12 + doc.widthOfString(label) + 16;
    }

    doc.end();
  });
}

app.get('/api/planning/export-pdf', requireAuth, async (req, res) => {
  const mode = req.query.mode === 'year' ? 'year' : 'month';
  const year = parseInt(req.query.year, 10);
  const month = parseInt(req.query.month, 10); // 1-12, requis en mode 'month'
  const entityType = req.query.entityType === 'company' ? 'company' : 'client';
  const entityIds = String(req.query.entityIds || '').split(',').filter(Boolean);
  if (!year || (mode === 'month' && (!month || month < 1 || month > 12)))
    return res.status(400).json({ error: 'Paramètres invalides.' });
  if (!entityIds.length)
    return res.status(400).json({ error: 'Sélectionnez au moins un client ou une société.' });

  const items     = db.prepare('SELECT * FROM items').all();
  const companies = db.prepare('SELECT * FROM companies').all();
  const clients   = db.prepare('SELECT * FROM clients').all();

  try {
    const pdfBuffer = await generateGanttPDF({ mode, year, month, entityType, entityIds, items, companies, clients });
    res.setHeader('Content-Type', 'application/pdf');
    const stamp = mode === 'year' ? String(year) : `${year}-${String(month).padStart(2, '0')}`;
    res.setHeader('Content-Disposition', `attachment; filename="planning-gantt-${stamp}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) {
    res.status(500).json({ error: `Échec génération PDF : ${e.message}` });
  }
});

// ── Interactions : Rendez-vous ─────────────────────────────────────

const ASSIST_RENOV_CONTACT = {
  phone: process.env.ASSIST_PHONE || '02.51.10.66.45',
  email: process.env.ASSIST_EMAIL || 'devis@assist-renov.com',
  address: process.env.ASSIST_ADDRESS || '12 rue de l\'Exemple, 85000 La Roche-sur-Yon',
  website: process.env.ASSIST_WEBSITE || 'www.assist-renov.com',
};

function buildEmailBase({ title, preheader, accentColor = '#1a6b3c', bodyHtml }) {
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const logoHtml = appUrl
    ? `<img src="${appUrl}/favicon.png" alt="Tradespeople Manager" width="44" height="44" style="width:44px;height:44px;border-radius:10px;display:block;border:0">`
    : `<div style="width:44px;height:44px;border-radius:10px;background:#1a6b3c;display:inline-flex;align-items:center;justify-content:center;font-size:1rem;font-weight:800;color:#fff;letter-spacing:-.5px;line-height:1">TM</div>`;
  const attachments = [];

  const c = ASSIST_RENOV_CONTACT;

  const html = `<!DOCTYPE html>
<html lang="fr" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>${title}</title>
  <!--[if mso]>
  <noscript>
    <xml>
      <o:OfficeDocumentSettings>
        <o:PixelsPerInch>96</o:PixelsPerInch>
      </o:OfficeDocumentSettings>
    </xml>
  </noscript>
  <style type="text/css">
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; border-collapse: collapse; }
    body, table, td, a, span, p, div { font-family: Arial, Helvetica, sans-serif !important; mso-line-height-rule: exactly; }
  </style>
  <![endif]-->
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${preheader}&nbsp;‌&nbsp;‌&nbsp;‌&nbsp;‌</div>` : ''}
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f4f6f8;padding:40px 16px" bgcolor="#f4f6f8">
  <tr><td align="center">
    <!--[if mso]>
    <table role="presentation" width="580" align="center" cellpadding="0" cellspacing="0"><tr><td>
    <![endif]-->
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;max-width:580px;margin:0 auto">

      <!-- LOGO BAR -->
      <tr>
        <td style="padding-bottom:20px" align="center">
          <table cellpadding="0" cellspacing="0" role="presentation">
            <tr>
              <td style="padding-right:10px;vertical-align:middle">${logoHtml}</td>
              <td style="vertical-align:middle;font-size:1.3rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Tradespeople Manager</td>
            </tr>
          </table>
        </td>
      </tr>

      <!-- CARD -->
      <tr>
        <td style="background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08)" bgcolor="#ffffff">

          <!-- ACCENT TOP BORDER -->
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
            <tr><td style="background:${accentColor};height:4px;font-size:0;line-height:0" bgcolor="${accentColor}">&nbsp;</td></tr>
          </table>

          <!-- BODY -->
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
            <tr>
              <td style="padding:36px 40px 32px">
                ${bodyHtml}
              </td>
            </tr>
          </table>

          <!-- FOOTER -->
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
            <tr>
              <td style="background:#1a2733;padding:28px 40px" bgcolor="#1a2733">
                <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
                  <tr>
                    <td style="padding-bottom:16px">
                      <div style="font-size:.72rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#1a6b3c;margin-bottom:4px">Tradespeople Manager</div>
                      <div style="font-size:.8rem;color:#8899aa;line-height:1.4">Votre partenaire de confiance pour tous vos projets de rénovation</div>
                    </td>
                  </tr>
                  <tr>
                    <td style="border-top:1px solid #2e3d4a;padding-top:16px">
                      <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
                        <tr>
                          <td style="font-size:.78rem;color:#6b7f8e;line-height:1.8">
                            <a href="tel:${c.phone}" style="color:#aab8c2;text-decoration:none;font-weight:600">${c.phone}</a>
                            &nbsp;&nbsp;·&nbsp;&nbsp;
                            <a href="mailto:${c.email}" style="color:#aab8c2;text-decoration:none">${c.email}</a>
                            &nbsp;&nbsp;·&nbsp;&nbsp;
                            <a href="https://${c.website}" style="color:#aab8c2;text-decoration:none">${c.website}</a><br>
                            <span style="color:#4a5f6e">${c.address}</span>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>

        </td>
      </tr>

    </table>
    <!--[if mso]>
    </td></tr></table>
    <![endif]-->
  </td></tr>
</table>
</body>
</html>`;
  return { html, attachments };
}

// Deprecated wrapper kept for compatibility with reminder emails
function buildEmailWrapper(bannerColor, bannerText, bodyHtml) {
  return buildEmailBase({ title: bannerText, accentColor: bannerColor, bodyHtml });
}

// Template "lettre personnelle" pour les emails clients (devis, relances, remerciement)
function buildPersonalEmail({ title, preheader, bodyHtml }) {
  const appUrl   = (process.env.APP_URL || '').replace(/\/$/, '');
  const logoHtml = appUrl
    ? `<img src="${appUrl}/favicon.png" alt="Tradespeople Manager" width="36" height="36" style="width:36px;height:36px;border-radius:8px;display:block;border:0">`
    : '';
  const attachments = [];

  const c = ASSIST_RENOV_CONTACT;

  const html = `<!DOCTYPE html>
<html lang="fr" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>${title}</title>
  <!--[if mso]>
  <noscript>
    <xml>
      <o:OfficeDocumentSettings>
        <o:PixelsPerInch>96</o:PixelsPerInch>
      </o:OfficeDocumentSettings>
    </xml>
  </noscript>
  <style type="text/css">
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; border-collapse: collapse; }
    body, table, td, a, span, p, div { mso-line-height-rule: exactly; }
  </style>
  <![endif]-->
</head>
<body style="margin:0;padding:0;background:#f7f5f1;font-family:Georgia,'Times New Roman',serif;-webkit-font-smoothing:antialiased">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${preheader}&nbsp;‌&nbsp;‌</div>` : ''}
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f7f5f1;padding:40px 16px" bgcolor="#f7f5f1">
  <tr><td align="center">
    <!--[if mso]>
    <table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0"><tr><td>
    <![endif]-->
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;max-width:560px;margin:0 auto">

      <!-- HEADER -->
      <tr>
        <td style="padding-bottom:28px">
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
            <tr>
              <td align="left">
                <table cellpadding="0" cellspacing="0" role="presentation"><tr>
                  ${logoHtml ? `<td style="vertical-align:middle;padding-right:10px">${logoHtml}</td>` : ''}
                  <td style="vertical-align:middle;font-family:'Helvetica Neue',Arial,sans-serif;font-size:1rem;font-weight:700;color:#2a2a2a;letter-spacing:-.2px;line-height:16px;mso-line-height-rule:exactly">Tradespeople Manager</td>
                </tr></table>
              </td>
              <td align="right" style="vertical-align:middle;font-family:'Helvetica Neue',Arial,sans-serif;font-size:.75rem;color:#aaa;letter-spacing:.05em">${new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}</td>
            </tr>
          </table>
        </td>
      </tr>

      <!-- LETTER BODY -->
      <tr>
        <td style="background:#ffffff;border-radius:4px;padding:44px 48px 40px;box-shadow:0 1px 4px rgba(0,0,0,.06)" bgcolor="#ffffff">
          ${bodyHtml}
        </td>
      </tr>

      <!-- FOOTER -->
      <tr>
        <td style="padding-top:24px;font-family:'Helvetica Neue',Arial,sans-serif;font-size:.75rem;color:#bbb;text-align:center;line-height:1.8">
          <a href="tel:${c.phone}" style="color:#888;text-decoration:none">${c.phone}</a> &nbsp;·&nbsp;
          <a href="mailto:${c.email}" style="color:#888;text-decoration:none">${c.email}</a> &nbsp;·&nbsp;
          <a href="https://${c.website}" style="color:#888;text-decoration:none">${c.website}</a><br>
          ${c.address}
        </td>
      </tr>

    </table>
    <!--[if mso]>
    </td></tr></table>
    <![endif]-->
  </td></tr>
</table>
</body>
</html>`;
  return { html, attachments };
}

// Formule d'appel. Accepte un client ({ civility, contact_civility, name }) ou une civilité seule.
// Particulier : "Monsieur" / "Madame" / "Monsieur, Madame".
// Entreprise (civilité libre = nom de la société) : on s'adresse au contact référent,
// "Monsieur Nom Prénom" / "Madame Nom Prénom", selon sa civilité renseignée dans la fiche.
function civToTitle(clientOrCivility) {
  const cl = clientOrCivility && typeof clientOrCivility === 'object' ? clientOrCivility : { civility: clientOrCivility };
  const c = cl.civility || 'M.';
  if (c === 'Mme') return 'Madame';
  if (c === 'M. et Mme') return 'Monsieur, Madame';
  if (c === 'M.') return 'Monsieur';
  const name = (cl.name || '').trim();
  if (cl.contact_civility === 'Mme') return `Madame ${name}`.trim();
  if (cl.contact_civility === 'M. et Mme') return `Monsieur et Madame ${name}`.trim();
  if (cl.contact_civility === 'M.') return `Monsieur ${name}`.trim();
  return name ? `Bonjour ${name}` : 'Bonjour';
}

// Variante avec "Bonjour" devant, pour les templates qui préfixent la civilité.
function bonjourGreeting(clientOrCivility) {
  const title = civToTitle(clientOrCivility);
  return title.startsWith('Bonjour') ? title : `Bonjour ${title}`;
}

function formatDateTimeFR(date, time) {
  const dateFR = formatDateFR(date);
  return time ? `${dateFR} à ${time}` : dateFR;
}

function buildRdvReminderBody(appt, client, appUrl) {
  const firstName = bonjourGreeting(client);
  const dateFR    = formatDateTimeFR(appt.date, appt.time);
  const icsUrl    = `${(appUrl||'').replace(/\/$/,'')}/rdv-ics/${appt.id}.ics`;
  const gcalUrl   = buildGoogleCalendarLink(appt);
  return `
    <h2 style="margin:0 0 6px;font-size:1.4rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Votre rendez-vous est demain</h2>
    <p style="margin:0 0 28px;font-size:.95rem;color:#8899aa">Tradespeople Manager</p>

    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">${firstName},</p>
    <p style="margin:0 0 20px;font-size:1rem;color:#344;line-height:1.6">
      Je me permets de vous envoyer ce petit rappel : nous nous retrouvons <strong>demain</strong> pour échanger sur votre projet. Je suis impatient de vous rencontrer et d'avancer ensemble.
    </p>

    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:20px 24px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
          <tr><td style="padding-bottom:${(appt.visio_link || appt.notes || appt.address) ? '14px' : '0'}">
            <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:4px">📅 DATE ET HEURE</div>
            <div style="font-size:1.1rem;font-weight:700;color:#1a2733">${dateFR}</div>
          </td></tr>
          ${appt.address ? `<tr><td style="padding-top:14px;border-top:1px solid #d0e8d8">
            <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:4px">📍 ADRESSE</div>
            <div style="font-size:.95rem;font-weight:600;color:#1a2733">${esc(appt.address)}</div>
          </td></tr>` : ''}
          ${appt.visio_link ? `<tr><td style="padding-top:14px;border-top:1px solid #d0e8d8">
            <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:4px">🖥 LIEN VISIOCONFÉRENCE</div>
            <a href="${(/^https?:\/\//i.test(appt.visio_link)?appt.visio_link:'https://'+appt.visio_link)}" style="color:#1a6b3c;font-size:.95rem;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>
          </td></tr>` : ''}
          ${appt.notes ? `<tr><td style="padding-top:14px;border-top:1px solid #d0e8d8">
            <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:4px">📝 NOTES</div>
            <div style="font-size:.92rem;color:#344;line-height:1.5">${esc(appt.notes)}</div>
          </td></tr>` : ''}
        </table>
      </td></tr>
    </table>

    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 28px">
      <tr>
        ${appt.visio_link ? `<td style="padding-right:8px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#1a6b3c;border-radius:8px;padding:12px 24px" bgcolor="#1a6b3c">
            <a href="${(/^https?:\/\//i.test(appt.visio_link)?appt.visio_link:'https://'+appt.visio_link)}" style="display:block;color:#fff;font-size:.9rem;font-weight:700;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">Rejoindre la réunion →</a>
          </td></tr></table>
        </td>` : ''}
        <td style="padding-right:8px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:8px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${gcalUrl}" style="display:block;color:#1a6b3c;font-size:.88rem;font-weight:600;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">📅 Google Agenda</a>
          </td></tr></table>
        </td>
        <td>
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:8px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${icsUrl}" style="display:block;color:#1a6b3c;font-size:.88rem;font-weight:600;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">📥 Outlook / Apple</a>
          </td></tr></table>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 20px;font-size:.92rem;color:#556;line-height:1.6">
      Si vous avez la moindre question avant notre rencontre ou si vous souhaitez modifier ce rendez-vous, n'hésitez pas à me contacter directement — je reste disponible.
    </p>
    <p style="margin:0;font-size:.9rem;color:#344;line-height:1.6">À demain !<br><strong style="color:#1a2733">Pascal</strong><br><strong style="color:#1a2733">Tradespeople Manager</strong><br><em style="color:#8899aa">Votre partenaire de confiance pour tous vos projets de rénovation.</em></p>`;
}


async function sendAppointmentConfirmation(appt, client) {
  const transport = getMailTransport();
  if (!transport) return;
  const emails = parseEmails(client.emails);
  if (!emails.length) { writeLog('EMAIL', `RDV confirmation ignorée — client ${client.name} sans email`); return; }

  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const firstName = civToTitle(client);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const icsUrl = `${appUrl}/rdv-ics/${appt.id}.ics`;
  const gcalUrl = buildGoogleCalendarLink(appt);

  const visioUrl = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;

  let coordinatorIds = [];
  try { coordinatorIds = JSON.parse(appt.user_ids || '[]'); } catch {}
  const coordinatorNames = coordinatorIds.length
    ? db.prepare(`SELECT first_name, last_name, username FROM users WHERE id IN (${coordinatorIds.map(() => '?').join(',')})`)
        .all(...coordinatorIds)
        .map(u => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username)
    : [];

  const infoRow = (icon, label, content, first = false) =>
    `<tr><td style="padding:12px 0${first ? '' : ';border-top:1px solid #d0e8d8'}">
      <div style="font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:5px">${icon} ${label}</div>
      <div style="font-size:.97rem;color:#1a2733;line-height:1.45">${content}</div>
    </td></tr>`;

  const infoRows = [
    infoRow('📅', 'DATE ET HEURE', `<strong>${dateFR}</strong>`, true),
    appt.address ? infoRow('📍', 'ADRESSE', esc(appt.address)) : '',
    coordinatorNames.length ? infoRow('👤', coordinatorNames.length > 1 ? 'COORDINATEURS' : 'COORDINATEUR', esc(coordinatorNames.join(', '))) : '',
    appt.visio_link ? infoRow('🖥', 'VISIOCONFÉRENCE', `<a href="${visioUrl}" style="color:#1a6b3c;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>`) : '',
    appt.notes ? infoRow('📝', 'NOTES', `<span style="color:#445">${esc(appt.notes)}</span>`) : '',
  ].filter(Boolean).join('');

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">${firstName},</p>
    <p style="margin:0 0 20px;font-size:1rem;color:#344;line-height:1.6">Nous avons bien enregistré votre rendez-vous et nous nous réjouissons de vous retrouver prochainement. Vous trouverez ci-dessous le récapitulatif.</p>

    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:20px 24px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">${infoRows}</table>
      </td></tr>
    </table>

    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 24px">
      <tr>
        ${appt.visio_link ? `<td style="padding-right:10px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#1a6b3c;border-radius:7px;padding:11px 20px" bgcolor="#1a6b3c">
            <a href="${visioUrl}" style="display:block;color:#fff;font-size:.88rem;font-weight:700;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">Rejoindre la réunion →</a>
          </td></tr></table>
        </td>` : ''}
        <td style="padding-right:8px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:7px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${gcalUrl}" style="display:block;color:#1a6b3c;font-size:.85rem;font-weight:600;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">📅 Google Agenda</a>
          </td></tr></table>
        </td>
        <td>
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:7px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${icsUrl}" style="display:block;color:#1a6b3c;font-size:.85rem;font-weight:600;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">🗓 Outlook / Apple</a>
          </td></tr></table>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Si vous avez la moindre question ou souhaitez modifier ce rendez-vous, n'hésitez pas à nous contacter.</p>
    <p style="margin:0;font-size:1rem;color:#344;line-height:1.6">À très bientôt,<br><strong>Pascal</strong><br>Tradespeople Manager</p>`;

  const { html, attachments } = buildEmailBase({
    title: 'Confirmation de rendez-vous — Tradespeople Manager',
    preheader: `Votre rendez-vous du ${dateFR} est confirmé.`,
    bodyHtml,
  });
  const fromEmail = getMailFrom();
  try {
    await transport.sendMail({
      from: `"Tradespeople Manager" <${fromEmail}>`,
      to: emails.join(', '),
      subject: `✅ Rendez-vous confirmé — ${dateFR}`,
      html, attachments,
    });
    writeLog('EMAIL', `RDV confirmation envoyée à ${client.name} (${emails.join(', ')})`);
  } catch(e) { writeLog('EMAIL-ERREUR', `RDV confirmation échouée : ${e.message}`); }
}

async function sendRdvNotificationInternal(appt, client) {
  const transport = getMailTransport();
  if (!transport) return;
  const fromEmail = getMailFrom();
  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const rdvUrl = `${appUrl}/rdv?open=${appt.id}`;
  const subjectLabel = client ? client.name : (appt.title || 'Rendez-vous interne');

  const notifRow = (icon, label, content, first = false) =>
    `<tr><td style="padding:12px 0${first ? '' : ';border-top:1px solid #d0e8d8'}">
      <div style="font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:5px">${icon} ${label}</div>
      <div style="font-size:.97rem;color:#1a2733;line-height:1.45">${content}</div>
    </td></tr>`;

  const visioUrlN = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;

  const buildBody = () => `
    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Un nouveau rendez-vous a été programmé.</p>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:4px 20px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
          ${notifRow('👤', client ? 'CLIENT' : 'RDV INTERNE', `<strong>${esc(subjectLabel)}</strong>`, true)}
          ${notifRow('📅', 'DATE ET HEURE', `<strong>${dateFR}</strong>`)}
          ${appt.address ? notifRow('📍', 'ADRESSE', esc(appt.address)) : ''}
          ${appt.notes ? notifRow('📝', 'NOTES', `<span style="color:#445">${esc(appt.notes)}</span>`) : ''}
          ${appt.visio_link ? notifRow('🖥', 'VISIOCONFÉRENCE', `<a href="${visioUrlN}" style="color:#1a6b3c;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>`) : ''}
        </table>
      </td></tr>
    </table>
    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 16px">
      <tr><td style="background:#1a6b3c;border-radius:8px;padding:11px 22px" bgcolor="#1a6b3c">
        <a href="${rdvUrl}" style="display:block;color:#fff;font-size:.9rem;font-weight:700;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">Voir le rendez-vous →</a>
      </td></tr>
    </table>`;

  // Email aux coordinateurs assignés
  const userIds = parseArr(appt.user_ids);
  for (const uid of userIds) {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    if (!user || !user.email) continue;
    const { html } = buildEmailBase({
      title: `Nouveau RDV — ${subjectLabel}`,
      preheader: `RDV programmé avec ${subjectLabel} le ${dateFR}`,
      accentColor: '#1a6b3c',
      bodyHtml: buildBody(),
    });
    try {
      await transport.sendMail({
        from: `"Tradespeople Manager" <${fromEmail}>`,
        to: user.email,
        subject: `📅 Nouveau RDV — ${subjectLabel} le ${dateFR}`,
        html,
      });
      writeLog('EMAIL', `RDV notif coordinateur envoyée à ${user.email}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `RDV notif coordinateur échouée : ${e.message}`); }
  }

  // Email aux entreprises assignées + leurs artisans
  const companyIds = parseArr(appt.company_ids);
  for (const cid of companyIds) {
    const company = db.prepare('SELECT * FROM companies WHERE id=?').get(cid);
    if (!company) continue;

    // Artisans liés à cette entreprise
    const artisans = db.prepare("SELECT email FROM users WHERE role='artisan' AND company_id=? AND email!=''").all(cid);
    for (const artisan of artisans) {
      const { html } = buildEmailBase({
        title: `Nouveau RDV — ${subjectLabel}`,
        preheader: `RDV programmé avec ${subjectLabel} le ${dateFR}`,
        accentColor: '#1a6b3c',
        bodyHtml: buildBody(),
      });
      try {
        await transport.sendMail({
          from: `"Tradespeople Manager" <${fromEmail}>`,
          to: artisan.email,
          subject: `📅 Nouveau RDV — ${subjectLabel} le ${dateFR}`,
          html,
        });
        writeLog('EMAIL', `RDV notif artisan envoyée à ${artisan.email}`);
      } catch(e) { writeLog('EMAIL-ERREUR', `RDV notif artisan échouée : ${e.message}`); }
    }

    const companyEmails = parseEmails(company.emails);
    if (!companyEmails.length) continue;
    const { html } = buildEmailBase({
      title: `Nouveau RDV — ${subjectLabel}`,
      preheader: `RDV programmé avec ${subjectLabel} le ${dateFR}`,
      accentColor: '#1a6b3c',
      bodyHtml: buildBody(),
    });
    try {
      await transport.sendMail({
        from: `"Tradespeople Manager" <${fromEmail}>`,
        to: companyEmails.join(', '),
        subject: `📅 Nouveau RDV — ${subjectLabel} le ${dateFR}`,
        html,
      });
      writeLog('EMAIL', `RDV notif entreprise ${company.name} envoyée à ${companyEmails.join(', ')}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `RDV notif entreprise ${company.name} échouée : ${e.message}`); }
  }
}

async function sendAppointmentModificationConfirmation(appt, client, oldDate, oldTime) {
  const transport = getMailTransport();
  if (!transport) return;
  const emails = parseEmails(client.emails);
  if (!emails.length) { writeLog('EMAIL', `RDV modification ignorée — client ${client.name} sans email`); return; }

  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const oldDateFR = formatDateTimeFR(oldDate, oldTime);
  const firstName = civToTitle(client);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const icsUrl = `${appUrl}/rdv-ics/${appt.id}.ics`;
  const gcalUrl = buildGoogleCalendarLink(appt);

  const visioUrl = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;

  let coordinatorIds = [];
  try { coordinatorIds = JSON.parse(appt.user_ids || '[]'); } catch {}
  const coordinatorNames = coordinatorIds.length
    ? db.prepare(`SELECT first_name, last_name, username FROM users WHERE id IN (${coordinatorIds.map(() => '?').join(',')})`)
        .all(...coordinatorIds)
        .map(u => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username)
    : [];

  const infoRow = (icon, label, content, first = false) =>
    `<tr><td style="padding:12px 0${first ? '' : ';border-top:1px solid #d0e8d8'}">
      <div style="font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:5px">${icon} ${label}</div>
      <div style="font-size:.97rem;color:#1a2733;line-height:1.45">${content}</div>
    </td></tr>`;

  const infoRows = [
    infoRow('📅', 'NOUVELLE DATE ET HEURE', `<strong>${dateFR}</strong>`, true),
    appt.address ? infoRow('📍', 'ADRESSE', esc(appt.address)) : '',
    coordinatorNames.length ? infoRow('👤', coordinatorNames.length > 1 ? 'COORDINATEURS' : 'COORDINATEUR', esc(coordinatorNames.join(', '))) : '',
    appt.visio_link ? infoRow('🖥', 'VISIOCONFÉRENCE', `<a href="${visioUrl}" style="color:#1a6b3c;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>`) : '',
    appt.notes ? infoRow('📝', 'NOTES', `<span style="color:#445">${esc(appt.notes)}</span>`) : '',
  ].filter(Boolean).join('');

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">${firstName},</p>
    <p style="margin:0 0 20px;font-size:1rem;color:#344;line-height:1.6">La date de votre rendez-vous a été modifiée. Il était prévu le <strong>${oldDateFR}</strong> et se tiendra désormais aux coordonnées ci-dessous.</p>

    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:20px 24px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">${infoRows}</table>
      </td></tr>
    </table>

    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 24px">
      <tr>
        ${appt.visio_link ? `<td style="padding-right:10px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#1a6b3c;border-radius:7px;padding:11px 20px" bgcolor="#1a6b3c">
            <a href="${visioUrl}" style="display:block;color:#fff;font-size:.88rem;font-weight:700;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">Rejoindre la réunion →</a>
          </td></tr></table>
        </td>` : ''}
        <td style="padding-right:8px">
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:7px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${gcalUrl}" style="display:block;color:#1a6b3c;font-size:.85rem;font-weight:600;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">📅 Google Agenda</a>
          </td></tr></table>
        </td>
        <td>
          <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#f0faf4;border:1.5px solid #b8e8cc;border-radius:7px;padding:10px 18px" bgcolor="#f0faf4">
            <a href="${icsUrl}" style="display:block;color:#1a6b3c;font-size:.85rem;font-weight:600;text-decoration:none;font-family:Arial,sans-serif;line-height:14px;mso-line-height-rule:exactly">🗓 Outlook / Apple</a>
          </td></tr></table>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Si vous avez la moindre question, n'hésitez pas à nous contacter.</p>
    <p style="margin:0;font-size:1rem;color:#344;line-height:1.6">À très bientôt,<br><strong>Pascal</strong><br>Tradespeople Manager</p>`;

  const { html, attachments } = buildEmailBase({
    title: 'Modification de rendez-vous — Tradespeople Manager',
    preheader: `Votre rendez-vous a été déplacé au ${dateFR}.`,
    bodyHtml,
  });
  const fromEmail = getMailFrom();
  try {
    await transport.sendMail({
      from: `"Tradespeople Manager" <${fromEmail}>`,
      to: emails.join(', '),
      subject: `🔄 Rendez-vous modifié — ${dateFR}`,
      html, attachments,
    });
    writeLog('EMAIL', `RDV modification envoyée à ${client.name} (${emails.join(', ')})`);
  } catch(e) { writeLog('EMAIL-ERREUR', `RDV modification échouée : ${e.message}`); }
}

async function sendRdvModificationInternal(appt, client, oldDate, oldTime) {
  const transport = getMailTransport();
  if (!transport) return;
  const fromEmail = getMailFrom();
  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const oldDateFR = formatDateTimeFR(oldDate, oldTime);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const rdvUrl = `${appUrl}/rdv?open=${appt.id}`;
  const subjectLabel = client ? client.name : (appt.title || 'Rendez-vous interne');

  const notifRow = (icon, label, content, first = false) =>
    `<tr><td style="padding:12px 0${first ? '' : ';border-top:1px solid #d0e8d8'}">
      <div style="font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:5px">${icon} ${label}</div>
      <div style="font-size:.97rem;color:#1a2733;line-height:1.45">${content}</div>
    </td></tr>`;

  const visioUrlN = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;

  const buildBody = () => `
    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Un rendez-vous a été modifié.</p>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:4px 20px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
          ${notifRow('👤', client ? 'CLIENT' : 'RDV INTERNE', `<strong>${esc(subjectLabel)}</strong>`, true)}
          ${notifRow('🕓', 'ANCIENNE DATE', `<span style="text-decoration:line-through;color:#888">${oldDateFR}</span>`)}
          ${notifRow('📅', 'NOUVELLE DATE ET HEURE', `<strong>${dateFR}</strong>`)}
          ${appt.address ? notifRow('📍', 'ADRESSE', esc(appt.address)) : ''}
          ${appt.notes ? notifRow('📝', 'NOTES', `<span style="color:#445">${esc(appt.notes)}</span>`) : ''}
          ${appt.visio_link ? notifRow('🖥', 'VISIOCONFÉRENCE', `<a href="${visioUrlN}" style="color:#1a6b3c;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>`) : ''}
        </table>
      </td></tr>
    </table>
    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 16px">
      <tr><td style="background:#1a6b3c;border-radius:8px;padding:11px 22px" bgcolor="#1a6b3c">
        <a href="${rdvUrl}" style="display:block;color:#fff;font-size:.9rem;font-weight:700;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">Voir le rendez-vous →</a>
      </td></tr>
    </table>`;

  // Email aux coordinateurs assignés
  const userIds = parseArr(appt.user_ids);
  for (const uid of userIds) {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    if (!user || !user.email) continue;
    const { html } = buildEmailBase({
      title: `RDV modifié — ${subjectLabel}`,
      preheader: `RDV avec ${subjectLabel} déplacé au ${dateFR}`,
      accentColor: '#1a6b3c',
      bodyHtml: buildBody(),
    });
    try {
      await transport.sendMail({
        from: `"Tradespeople Manager" <${fromEmail}>`,
        to: user.email,
        subject: `🔄 RDV modifié — ${subjectLabel} le ${dateFR}`,
        html,
      });
      writeLog('EMAIL', `RDV modification coordinateur envoyée à ${user.email}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `RDV modification coordinateur échouée : ${e.message}`); }
  }

  // Email aux entreprises assignées + leurs artisans
  const companyIds = parseArr(appt.company_ids);
  for (const cid of companyIds) {
    const company = db.prepare('SELECT * FROM companies WHERE id=?').get(cid);
    if (!company) continue;

    const artisans = db.prepare("SELECT email FROM users WHERE role='artisan' AND company_id=? AND email!=''").all(cid);
    for (const artisan of artisans) {
      const { html } = buildEmailBase({
        title: `RDV modifié — ${subjectLabel}`,
        preheader: `RDV avec ${subjectLabel} déplacé au ${dateFR}`,
        accentColor: '#1a6b3c',
        bodyHtml: buildBody(),
      });
      try {
        await transport.sendMail({
          from: `"Tradespeople Manager" <${fromEmail}>`,
          to: artisan.email,
          subject: `🔄 RDV modifié — ${subjectLabel} le ${dateFR}`,
          html,
        });
        writeLog('EMAIL', `RDV modification artisan envoyée à ${artisan.email}`);
      } catch(e) { writeLog('EMAIL-ERREUR', `RDV modification artisan échouée : ${e.message}`); }
    }

    const companyEmails = parseEmails(company.emails);
    if (!companyEmails.length) continue;
    const { html } = buildEmailBase({
      title: `RDV modifié — ${subjectLabel}`,
      preheader: `RDV avec ${subjectLabel} déplacé au ${dateFR}`,
      accentColor: '#1a6b3c',
      bodyHtml: buildBody(),
    });
    try {
      await transport.sendMail({
        from: `"Tradespeople Manager" <${fromEmail}>`,
        to: companyEmails.join(', '),
        subject: `🔄 RDV modifié — ${subjectLabel} le ${dateFR}`,
        html,
      });
      writeLog('EMAIL', `RDV modification entreprise ${company.name} envoyée à ${companyEmails.join(', ')}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `RDV modification entreprise ${company.name} échouée : ${e.message}`); }
  }
}

async function sendAppointmentReminder24h(appt, client) {
  const transport = getMailTransport();
  if (!transport) return;
  const emails = parseEmails(client.emails);
  if (!emails.length) return;

  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const body = buildRdvReminderBody(appt, client, appUrl);
  const { html, attachments } = buildEmailBase({
    title: 'Rappel rendez-vous demain — Tradespeople Manager',
    preheader: `Votre rendez-vous avec Tradespeople Manager a lieu demain, ${dateFR}.`,
    accentColor: '#1a6b3c',
    bodyHtml: body,
  });
  const fromEmail = process.env.SMTP_USER || '';
  try {
    await transport.sendMail({
      from: `"Tradespeople Manager" <${fromEmail}>`,
      to: emails.join(', '),
      subject: `⏰ Rappel — votre rendez-vous est demain (${dateFR})`,
      html, attachments,
    });
    db.prepare('UPDATE appointments SET reminder_24h_sent=1 WHERE id=?').run(appt.id);
    writeLog('EMAIL', `RDV rappel 24h envoyé à ${client.name}`);
  } catch(e) { writeLog('EMAIL-ERREUR', `RDV rappel 24h échoué : ${e.message}`); }
}

async function sendRdvReminder24hInternal(appt) {
  const transport = getMailTransport();
  if (!transport) return;
  const fromEmail = getMailFrom();
  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const rdvUrl = `${appUrl}/rdv?open=${appt.id}`;
  const clientName = appt.client_name || appt.title || 'Rendez-vous interne';
  const visioUrl = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;

  const notifRow = (icon, label, content, first = false) =>
    `<tr><td style="padding:12px 0${first ? '' : ';border-top:1px solid #d0e8d8'}">
      <div style="font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:5px">${icon} ${label}</div>
      <div style="font-size:.97rem;color:#1a2733;line-height:1.45">${content}</div>
    </td></tr>`;

  const buildBody = () => `
    <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Rappel : vous avez un rendez-vous <strong>demain</strong>.</p>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
           style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
      <tr><td style="padding:4px 20px">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
          ${notifRow('👤', appt.client_name ? 'CLIENT' : 'RDV INTERNE', `<strong>${esc(clientName)}</strong>`, true)}
          ${notifRow('📅', 'DATE ET HEURE', `<strong>${dateFR}</strong>`)}
          ${appt.address ? notifRow('📍', 'ADRESSE', esc(appt.address)) : ''}
          ${appt.notes ? notifRow('📝', 'NOTES', `<span style="color:#445">${esc(appt.notes)}</span>`) : ''}
          ${appt.visio_link ? notifRow('🖥', 'VISIOCONFÉRENCE', `<a href="${visioUrl}" style="color:#1a6b3c;font-weight:600;word-break:break-all">${esc(appt.visio_link)}</a>`) : ''}
        </table>
      </td></tr>
    </table>
    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 16px">
      <tr><td style="background:#1a6b3c;border-radius:8px;padding:11px 22px" bgcolor="#1a6b3c">
        <a href="${rdvUrl}" style="display:block;color:#fff;font-size:.9rem;font-weight:700;text-decoration:none;line-height:14px;mso-line-height-rule:exactly">Voir le rendez-vous →</a>
      </td></tr>
    </table>`;

  const subject = `⏰ Rappel RDV demain — ${clientName} (${dateFR})`;

  // Coordinateurs
  const userIds = parseArr(appt.user_ids);
  for (const uid of userIds) {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    if (!user || !user.email) continue;
    const { html } = buildEmailBase({ title: `Rappel RDV demain — ${clientName}`, preheader: `RDV demain avec ${clientName} à ${appt.time || ''}`, accentColor: '#1a6b3c', bodyHtml: buildBody() });
    try {
      await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: user.email, subject, html });
      writeLog('EMAIL', `Rappel J-1 coordinateur envoyé à ${user.email}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `Rappel J-1 coordinateur échoué : ${e.message}`); }
  }

  // Entreprises + artisans
  const companyIds = parseArr(appt.company_ids);
  for (const cid of companyIds) {
    const co = db.prepare('SELECT * FROM companies WHERE id=?').get(cid);
    if (!co) continue;
    const { html } = buildEmailBase({ title: `Rappel RDV demain — ${clientName}`, preheader: `RDV demain avec ${clientName} à ${appt.time || ''}`, accentColor: '#1a6b3c', bodyHtml: buildBody() });
    const artisans = db.prepare("SELECT email FROM users WHERE role='artisan' AND company_id=? AND email!=''").all(cid);
    for (const a of artisans) {
      try {
        await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: a.email, subject, html });
        writeLog('EMAIL', `Rappel J-1 artisan envoyé à ${a.email}`);
      } catch(e) { writeLog('EMAIL-ERREUR', `Rappel J-1 artisan échoué : ${e.message}`); }
    }
    const coEmails = parseEmails(co.emails);
    if (!coEmails.length) continue;
    try {
      await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: coEmails.join(', '), subject, html });
      writeLog('EMAIL', `Rappel J-1 entreprise "${co.name}" envoyé à ${coEmails.join(', ')}`);
    } catch(e) { writeLog('EMAIL-ERREUR', `Rappel J-1 entreprise "${co.name}" échoué : ${e.message}`); }
  }
}

async function processAppointmentEmails() {
  const today = getTodayParis();
  const [y, m, d] = today.split('-').map(Number);
  const tomorrow = new Date(y, m - 1, d + 1);
  const tomorrowStr = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth()+1).padStart(2,'0')}-${String(tomorrow.getDate()).padStart(2,'0')}`;

  // Reminders 24h before
  const toRemind = db.prepare(`
    SELECT a.*, c.name AS client_name, c.emails AS client_emails, c.civility AS client_civility, c.contact_civility AS client_contact_civility
    FROM appointments a
    LEFT JOIN clients c ON c.id = a.client_id
    WHERE a.date = ? AND a.status = 'scheduled' AND a.reminder_24h_sent = 0
  `).all(tomorrowStr);
  for (const appt of toRemind) {
    const client = { name: appt.client_name, emails: appt.client_emails, civility: appt.client_civility, contact_civility: appt.client_contact_civility };
    await sendAppointmentReminder24h(appt, client);
    await sendRdvReminder24hInternal(appt);
  }

}

cron.schedule('0 9 * * *', processAppointmentEmails, { timezone: 'Europe/Paris' });

// ── CRUD Rendez-vous ──────────────────────────────────────────────

// ── Google Calendar ───────────────────────────────────────────────

function getOAuthClient() {
  const redirectUri = process.env.GOOGLE_REDIRECT_URI
    || `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/google/callback`;
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );
}

function getStoredGoogleTokens() {
  const row = db.prepare("SELECT value FROM settings WHERE key='google_tokens'").get();
  return row ? JSON.parse(row.value) : null;
}

function getGoogleCalendarId() {
  const row = db.prepare("SELECT value FROM settings WHERE key='google_calendar_id'").get();
  return row?.value || 'primary';
}

function getAuthenticatedGoogleClient() {
  const tokens = getStoredGoogleTokens();
  if (!tokens || !process.env.GOOGLE_CLIENT_ID) return null;
  const client = getOAuthClient();
  client.setCredentials(tokens);
  client.on('tokens', (newTokens) => {
    const merged = { ...tokens, ...newTokens };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('google_tokens', ?)").run(JSON.stringify(merged));
  });
  return client;
}

function getUserInitials(username, initials) {
  if (initials && initials.trim()) return initials.trim().toUpperCase();
  const parts = String(username || '').trim().split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (username[0] + username[username.length - 1]).toUpperCase();
}

async function syncCalendarEvent(appt, client, userIds) {
  const auth = getAuthenticatedGoogleClient();
  if (!auth) return null;

  const users = userIds && userIds.length
    ? db.prepare(`SELECT username, initials FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`)
        .all(...userIds)
    : [];
  const initials = users.map(u => getUserInitials(u.username, u.initials)).join(' / ');
  const label = client ? client.name : (appt.title || 'RDV interne');
  const title = initials ? `${initials} - ${label}` : `RDV Tradespeople Manager — ${label}`;

  const [y, m, d] = appt.date.split('-').map(Number);
  const [hh = 9, mm = 0] = (appt.time || '09:00').split(':').map(Number);
  const startDt = new Date(y, m - 1, d, hh, mm);
  const endDt   = new Date(startDt.getTime() + (appt.duration_minutes || 60) * 60000);

  const event = {
    summary: title,
    description: [
      appt.notes || '',
      appt.address ? `Adresse : ${appt.address}` : '',
      appt.visio_link ? `Lien visio : ${appt.visio_link}` : '',
    ].filter(Boolean).join('\n'),
    start: { dateTime: startDt.toISOString(), timeZone: 'Europe/Paris' },
    end:   { dateTime: endDt.toISOString(),   timeZone: 'Europe/Paris' },
    ...(appt.address ? { location: appt.address } : (appt.visio_link ? { location: appt.visio_link } : {})),
    ...(appt.color_id ? { colorId: String(appt.color_id) } : {}),
  };

  const cal = google.calendar({ version: 'v3', auth });
  const calendarId = getGoogleCalendarId();
  try {
    if (appt.google_event_id) {
      const r = await cal.events.update({ calendarId, eventId: appt.google_event_id, requestBody: event });
      return r.data.id;
    } else {
      const r = await cal.events.insert({ calendarId, requestBody: event });
      return r.data.id;
    }
  } catch(e) {
    console.error('Google Calendar error:', e.message);
    return null;
  }
}

async function deleteCalendarEvent(eventId) {
  if (!eventId) return;
  const auth = getAuthenticatedGoogleClient();
  if (!auth) return;
  const cal = google.calendar({ version: 'v3', auth });
  try { await cal.events.delete({ calendarId: getGoogleCalendarId(), eventId }); } catch(e) {
    console.error('Google Calendar delete error:', e.message);
  }
}

// ── Email visio ───────────────────────────────────────────────────

function buildVisioEmailBody(appt, client) {
  const dateFR = formatDateTimeFR(appt.date, appt.time);
  const greeting = esc(bonjourGreeting(client));
  const visioUrl = appt.visio_link && !/^https?:\/\//i.test(appt.visio_link) ? 'https://' + appt.visio_link : appt.visio_link;
  return `
<p style="margin:0 0 16px;font-size:1rem;color:#2c3e50">${greeting},</p>
<p style="margin:0 0 16px;font-size:1rem;color:#2c3e50;line-height:1.6">
  Nous avons le plaisir de vous confirmer votre rendez-vous avec notre équipe et vous adressons dès maintenant
  votre lien de visioconférence afin que vous puissiez le rejoindre facilement le <strong>${dateFR}</strong>.
</p>
<p style="margin:0 0 24px;font-size:1rem;color:#2c3e50;line-height:1.6">
  Un simple clic sur le bouton ci-dessous suffit pour accéder à la réunion, sans téléchargement requis.
</p>

<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 28px">
  <tr><td align="center">
    <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:#1a6b3c;border-radius:8px;padding:16px 40px" bgcolor="#1a6b3c">
      <a href="${visioUrl}" style="display:block;color:#fff;text-decoration:none;font-size:1.05rem;font-weight:700;letter-spacing:.3px;line-height:17px;mso-line-height-rule:exactly">Rejoindre la visioconférence</a>
    </td></tr></table>
  </td></tr>
</table>

<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 28px">
  <tr>
    <td style="background:#f4f8f4;border-radius:8px;border:1px solid #c8e0cc;padding:16px 20px">
      <div style="font-size:.78rem;color:#1a6b3c;text-transform:uppercase;font-weight:700;letter-spacing:.8px;margin-bottom:8px">Lien de connexion direct</div>
      <a href="${visioUrl}" style="color:#1a6b3c;font-size:.88rem;word-break:break-all;text-decoration:underline">${visioUrl}</a>
      <div style="margin-top:10px;padding-top:10px;border-top:1px solid #c8e0cc;display:flex;gap:24px">
        <div>
          <div style="font-size:.75rem;color:#5a7a5a;font-weight:600;text-transform:uppercase;letter-spacing:.5px">Date &amp; heure</div>
          <div style="font-size:.9rem;color:#2c3e50;font-weight:600;margin-top:2px">${dateFR}</div>
        </div>
        ${appt.duration_minutes ? `<div>
          <div style="font-size:.75rem;color:#5a7a5a;font-weight:600;text-transform:uppercase;letter-spacing:.5px">Durée prévue</div>
          <div style="font-size:.9rem;color:#2c3e50;font-weight:600;margin-top:2px">${appt.duration_minutes} min</div>
        </div>` : ''}
      </div>
    </td>
  </tr>
</table>

${appt.notes ? `
<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px">
  <tr><td style="background:#fff8f0;border-left:3px solid #e67e22;border-radius:0 6px 6px 0;padding:12px 16px">
    <div style="font-size:.78rem;color:#9a5a00;font-weight:700;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Objet du rendez-vous</div>
    <div style="font-size:.9rem;color:#2c3e50">${esc(appt.notes)}</div>
  </td></tr>
</table>` : ''}

<p style="margin:0 0 12px;font-size:.92rem;color:#2c3e50;line-height:1.6">
  Si vous rencontrez la moindre difficulté pour vous connecter, n'hésitez pas à nous appeler directement —
  nous serons ravis de vous accompagner.
</p>
<p style="margin:0 0 28px;font-size:.92rem;color:#2c3e50;line-height:1.6">
  Nous vous souhaitons une excellente journée et avons hâte de vous retrouver lors de cet échange.
</p>
<p style="margin:0;font-size:.9rem;color:#7f8c8d">Cordialement,<br><strong style="color:#2c3e50">L'équipe Tradespeople Manager</strong></p>`;
}

async function sendVisioLinkEmail(appt, client) {
  let emails = [];
  try { emails = JSON.parse(client.emails || '[]'); } catch {}
  if (!emails.length) return;
  const { html, attachments } = buildEmailBase({
    title: 'Votre lien de visioconférence — Tradespeople Manager',
    preheader: `Votre rendez-vous du ${formatDateTimeFR(appt.date, appt.time)} — lien visio joint.`,
    accentColor: '#1a6b3c',
    bodyHtml: buildVisioEmailBody(appt, client),
  });
  const transporter = getMailTransport();
  if (!transporter) return;
  await transporter.sendMail({
    from: `"Tradespeople Manager" <${getMailFrom()}>`,
    to: emails[0],
    subject: `Votre lien de visioconférence — RDV du ${formatDateTimeFR(appt.date, appt.time)}`,
    html,
    attachments,
  });
}

app.get('/api/appointments', requireAuth, (req, res) => {
  const { clientId } = req.query;
  let rows;
  if (clientId) {
    rows = db.prepare(`
      SELECT a.*, c.name AS client_name, c.emails AS client_emails, c.phones AS client_phones
      FROM appointments a LEFT JOIN clients c ON c.id = a.client_id
      WHERE a.client_id = ? ORDER BY a.date DESC, a.time DESC
    `).all(clientId);
  } else {
    rows = db.prepare(`
      SELECT a.*, c.name AS client_name, c.emails AS client_emails, c.phones AS client_phones
      FROM appointments a LEFT JOIN clients c ON c.id = a.client_id
      ORDER BY a.date DESC, a.time DESC
    `).all();
  }
  // Résoudre les noms des entreprises
  rows = rows.map(function(row) {
    var coIds = [];
    try { coIds = JSON.parse(row.company_ids || '[]'); } catch {}
    var coNames = coIds.map(function(cid) {
      var co = db.prepare('SELECT name FROM companies WHERE id=?').get(cid);
      return co ? co.name : null;
    }).filter(Boolean);
    return Object.assign({}, row, { company_names: coNames });
  });
  res.json(rows);
});

const GOOGLE_EVENT_COLOR_IDS = ['1','2','3','4','5','6','7','8','9','10','11'];

app.post('/api/appointments', requireAuth, requireModifier, async (req, res) => {
  const { client_id, date, time, duration_minutes, notes, visio_link, user_ids, company_ids, address, color_id, is_internal, title } = req.body;
  const isInternal = !!is_internal;
  if (!date) return res.status(400).json({ error: 'La date est requise.' });
  if (!isInternal && !client_id) return res.status(400).json({ error: 'client_id requis (ou cocher "Rendez-vous interne").' });
  if (isInternal && !title?.trim()) return res.status(400).json({ error: 'Un titre est requis pour un rendez-vous interne.' });
  if (color_id && !GOOGLE_EVENT_COLOR_IDS.includes(String(color_id))) return res.status(400).json({ error: 'Couleur invalide.' });

  let client = null;
  if (!isInternal) {
    client = db.prepare('SELECT * FROM clients WHERE id=?').get(client_id);
    if (!client) return res.status(404).json({ error: 'Client introuvable.' });
  }

  const id = uid();
  const created_at = new Date().toISOString();
  const userIdsJson = JSON.stringify(Array.isArray(user_ids) ? user_ids : []);
  const companyIdsJson = JSON.stringify(Array.isArray(company_ids) ? company_ids : []);
  const rdvAddress = address || (client && client.address) || '';
  db.prepare(`
    INSERT INTO appointments (id, client_id, date, time, duration_minutes, notes, visio_link, status, created_at, user_ids, company_ids, address, color_id, is_internal, title)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?)
  `).run(id, isInternal ? null : client_id, date, time || '', duration_minutes || 60, notes || '', visio_link || '', created_at, userIdsJson, companyIdsJson, rdvAddress, color_id || null, isInternal ? 1 : 0, (title || '').trim());

  let appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(id);
  writeLog('RDV', isInternal
    ? `Rendez-vous interne créé : "${appt.title}" le ${date}`
    : `Rendez-vous créé pour ${client.name} le ${date}`, req.session.username);

  // Sync Google Calendar
  const userIdsArr = Array.isArray(user_ids) ? user_ids : [];
  const googleEventId = await syncCalendarEvent(appt, client, userIdsArr).catch(() => null);
  if (googleEventId) {
    db.prepare('UPDATE appointments SET google_event_id=? WHERE id=?').run(googleEventId, id);
    appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(id);
  }

  // Envoyer confirmation au client (uniquement s'il y a un client)
  if (client) await sendAppointmentConfirmation(appt, client);
  // Notifier coordinateurs et entreprises (toujours, client ou non)
  await sendRdvNotificationInternal(appt, client);

  res.json(appt);
});

app.put('/api/appointments/:id', requireAuth, requireModifier, async (req, res) => {
  const { date, time, duration_minutes, notes, visio_link, status, user_ids, company_ids, address, color_id, title } = req.body;
  const appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id);
  if (!appt) return res.status(404).json({ error: 'Rendez-vous introuvable.' });
  if (color_id && !GOOGLE_EVENT_COLOR_IDS.includes(String(color_id))) return res.status(400).json({ error: 'Couleur invalide.' });
  if (appt.is_internal && title !== undefined && !title.trim()) return res.status(400).json({ error: 'Un titre est requis pour un rendez-vous interne.' });

  const userIdsJson = Array.isArray(user_ids) ? JSON.stringify(user_ids) : appt.user_ids;
  const companyIdsJson = Array.isArray(company_ids) ? JSON.stringify(company_ids) : (appt.company_ids || '[]');
  db.prepare(`
    UPDATE appointments SET date=?, time=?, duration_minutes=?, notes=?, visio_link=?, status=?, user_ids=?, company_ids=?, address=?, color_id=?, title=? WHERE id=?
  `).run(date ?? appt.date, time ?? appt.time, duration_minutes ?? appt.duration_minutes,
         notes ?? appt.notes, visio_link ?? appt.visio_link, status ?? appt.status,
         userIdsJson, companyIdsJson, address ?? appt.address ?? '', color_id !== undefined ? (color_id || null) : (appt.color_id ?? null),
         title !== undefined ? title.trim() : (appt.title || ''), req.params.id);

  const updated = db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id);
  writeLog('RDV', `Rendez-vous ${req.params.id} modifié`, req.session.username);

  // Sync Google Calendar (fonctionne aussi pour un RDV interne, sans client)
  const client = updated.client_id ? db.prepare('SELECT * FROM clients WHERE id=?').get(updated.client_id) : null;
  let userIdsArr;
  try { userIdsArr = JSON.parse(userIdsJson || '[]'); } catch { userIdsArr = []; }
  const gId = await syncCalendarEvent(updated, client, userIdsArr).catch(() => null);
  if (gId && !updated.google_event_id) db.prepare('UPDATE appointments SET google_event_id=? WHERE id=?').run(gId, req.params.id);

  // Notifier du changement de date/heure
  if (updated.date !== appt.date || updated.time !== appt.time) {
    if (client) await sendAppointmentModificationConfirmation(updated, client, appt.date, appt.time);
    await sendRdvModificationInternal(updated, client, appt.date, appt.time);
  }

  res.json(db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id));
});

app.delete('/api/appointments/:id', requireAuth, requireModifier, async (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id);
  if (!appt) return res.status(404).json({ error: 'Rendez-vous introuvable.' });
  db.prepare('DELETE FROM appointments WHERE id=?').run(req.params.id);
  if (appt.google_event_id) await deleteCalendarEvent(appt.google_event_id).catch(() => {});
  writeLog('RDV', `Rendez-vous ${req.params.id} supprimé`, req.session.username);
  res.json({ ok: true });
});

// ── Send visio link ───────────────────────────────────────────────
app.post('/api/appointments/:id/send-visio', requireAuth, requirePlannerOrAbove, async (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id);
  if (!appt) return res.status(404).json({ error: 'Rendez-vous introuvable.' });
  const { visio_link } = req.body;
  const link = visio_link || appt.visio_link;
  if (!link) return res.status(400).json({ error: 'Aucun lien visio renseigné.' });
  if (visio_link && visio_link !== appt.visio_link) {
    db.prepare('UPDATE appointments SET visio_link=? WHERE id=?').run(visio_link, req.params.id);
  }
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(appt.client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });
  await sendVisioLinkEmail({ ...appt, visio_link: link }, client);
  writeLog('RDV', `Lien visio envoyé pour RDV ${req.params.id}`, req.session.username);
  res.json({ ok: true });
});

// ── Email de remerciement manuel ──────────────────────────────────

function buildFollowupEmailBody(appt, client, coordinatorName) {
  const civTitle = civToTitle(client);
  
  const coord = coordinatorName || 'notre équipe';

  const p = (txt) => `<p style="margin:0 0 20px;font-size:1rem;color:#2a2a2a;line-height:1.8">${txt}</p>`;
  const sig = `
    <p style="margin:36px 0 0;font-size:1rem;color:#2a2a2a;line-height:1.8;font-style:italic">Bien à vous,</p>
    <p style="margin:8px 0 0;font-size:1rem;color:#2a2a2a;line-height:1.6">
      <strong style="font-style:normal">${esc(coord)}</strong><br>
      <span style="font-size:.88rem;color:#666;font-style:normal;font-family:'Helvetica Neue',Arial,sans-serif">Tradespeople Manager · <a href="tel:${ASSIST_RENOV_CONTACT.phone}" style="color:#2c5f2e;text-decoration:none">${ASSIST_RENOV_CONTACT.phone}</a></span>
    </p>`;

  return `
    ${p(`${civTitle},`)}
    ${p(`Je voulais vous écrire pour vous remercier du temps que vous m'avez accordé aujourd'hui. Ce n'est pas anodin d'ouvrir sa porte et de parler de son projet, je l'apprécie vraiment.`)}
    ${p(`Notre échange m'a permis de bien cerner ce que vous souhaitez, et je repars avec une idée claire de vos attentes. Je vais maintenant contacter les artisans de notre réseau qui correspondent le mieux à votre projet, en gardant en tête ce dont nous avons parlé&nbsp;: qualité, budget, délais.`)}
    ${p(`Dans les prochains jours, je vais organiser les visites de chiffrage. Dès que j'ai les retours, je reviens vers vous pour qu'on regarde ça ensemble.`)}
    ${p(`D'ici là, si quelque chose vous revient à l'esprit, une précision, une question, un détail que vous n'avez pas eu le temps de mentionner, n'hésitez pas à m'écrire ou à m'appeler directement.<br><br>À très bientôt.`)}
    ${sig}`;
}

app.post('/api/appointments/:id/send-followup', requireAuth, requireModifier, async (req, res) => {
  const appt = db.prepare('SELECT a.*, c.name as client_name, c.emails as client_emails, c.civility as client_civility, c.contact_civility as client_contact_civility FROM appointments a LEFT JOIN clients c ON c.id = a.client_id WHERE a.id=?').get(req.params.id);
  if (!appt) return res.status(404).json({ error: 'RDV introuvable.' });
  if (appt.followup_72h_sent) return res.status(409).json({ error: 'Remerciement déjà envoyé.' });
  const emails = parseEmails(appt.client_emails);
  if (!emails.length) return res.status(400).json({ error: 'Aucun email pour ce client.' });
  const client = { name: appt.client_name, civility: appt.client_civility, contact_civility: appt.client_contact_civility };
  const userIds = parseArr(appt.user_ids);
  let coordinatorName = '';
  if (userIds.length) {
    const u = db.prepare('SELECT first_name, last_name, username FROM users WHERE id=?').get(userIds[0]);
    if (u) coordinatorName = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username;
  }
  const subject = 'Merci pour votre confiance — Tradespeople Manager';
  const body = buildFollowupEmailBody(appt, client, coordinatorName);
  const { html, attachments } = buildPersonalEmail({
    title: 'Merci pour votre accueil — Tradespeople Manager',
    preheader: 'Merci pour le temps que vous nous avez accordé aujourd\'hui.',
    bodyHtml: body,
  });
  const fromEmail = getMailFrom();
  const transport = getMailTransport();
  if (!transport) return res.status(500).json({ error: 'SMTP non configuré.' });
  try {
    await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: emails[0], subject, html, attachments });
    db.prepare('UPDATE appointments SET followup_72h_sent=1 WHERE id=?').run(appt.id);
    writeLog('RDV', `Email remerciement envoyé à ${appt.client_name}`);
    res.json({ ok: true, message: 'Email de remerciement envoyé.' });
  } catch(e) {
    writeLog('RDV-ERREUR', e.message);
    res.status(500).json({ error: `Échec envoi : ${e.message}` });
  }
});

// ── Google OAuth ──────────────────────────────────────────────────
app.get('/api/google/status', requireAuth, requireAdmin, (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) return res.json({ connected: false, configured: false });
  const tokens = getStoredGoogleTokens();
  res.json({ connected: !!tokens, configured: true, email: tokens?.email || null, calendarId: getGoogleCalendarId() });
});

app.get('/api/google/calendars', requireAuth, requireAdmin, async (req, res) => {
  const auth = getAuthenticatedGoogleClient();
  if (!auth) return res.status(400).json({ error: 'Compte Google non connecté.' });
  try {
    const cal = google.calendar({ version: 'v3', auth });
    const r = await cal.calendarList.list();
    const calendars = (r.data.items || []).map(c => ({ id: c.id, summary: c.summary, primary: !!c.primary }));
    res.json(calendars);
  } catch (e) {
    res.status(500).json({ error: `Impossible de récupérer les agendas : ${e.message}` });
  }
});

app.post('/api/google/calendar', requireAuth, requireAdmin, (req, res) => {
  const { calendarId } = req.body;
  if (!calendarId?.trim()) return res.status(400).json({ error: 'calendarId requis.' });
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('google_calendar_id', ?)").run(calendarId.trim());
  writeLog('GOOGLE', `Agenda cible changé : ${calendarId.trim()}`, req.session.username);
  res.json({ ok: true, calendarId: calendarId.trim() });
});

app.get('/api/google/auth', requireAuth, requireAdmin, (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) return res.status(400).json({ error: 'GOOGLE_CLIENT_ID non configuré.' });
  const client = getOAuthClient();
  const url = client.generateAuthUrl({
    access_type: 'offline',
    scope: [
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/userinfo.email',
    ],
    prompt: 'consent',
  });
  res.redirect(url);
});

app.get('/api/google/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error || !code) return res.redirect('/google-settings?error=1');
  try {
    const client = getOAuthClient();
    const { tokens } = await client.getToken(code);
    const tempClient = getOAuthClient();
    tempClient.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: tempClient });
    const userInfo = await oauth2.userinfo.get();
    const tokenData = { ...tokens, email: userInfo.data.email };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('google_tokens', ?)").run(JSON.stringify(tokenData));
    writeLog('GOOGLE', `Compte Google connecté : ${userInfo.data.email}`, req.session?.username);
    res.redirect('/google-settings?success=1');
  } catch(e) {
    console.error('Google callback error:', e.message);
    res.redirect('/google-settings?error=1');
  }
});

app.post('/api/google/disconnect', requireAuth, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM settings WHERE key='google_tokens'").run();
  writeLog('GOOGLE', 'Compte Google déconnecté', req.session.username);
  res.json({ ok: true });
});

// ── Staff users list (for RDV assignation) ────────────────────────
app.get('/api/users/staff', requireAuth, (req, res) => {
  const rows = db.prepare("SELECT id, username, first_name, last_name FROM users WHERE role != 'viewer' ORDER BY username").all();
  res.json(rows);
});

// ── Emails Devis ──────────────────────────────────────────────────

function buildQuoteEmailBody(quote, client, { isReminder = false, weekNum = 0, dossierUrl = '' } = {}) {
  const civTitle = civToTitle(client);

  const ctaBtn = dossierUrl ? `
    <table cellpadding="0" cellspacing="0" role="presentation" style="margin:32px 0">
      <tr><td style="background:#2c5f2e;border-radius:3px;padding:13px 30px" bgcolor="#2c5f2e">
        <a href="${esc(dossierUrl)}" style="display:block;color:#fff;font-family:'Helvetica Neue',Arial,sans-serif;font-size:.9rem;font-weight:600;text-decoration:none;letter-spacing:.02em;line-height:14px;mso-line-height-rule:exactly">Consulter mes devis →</a>
      </td></tr>
    </table>` : '';

  const sig = `
    <p style="margin:36px 0 0;font-size:1rem;color:#2a2a2a;line-height:1.8;font-style:italic">
      Bien à vous,
    </p>
    <p style="margin:8px 0 0;font-size:1rem;color:#2a2a2a;line-height:1.6">
      <strong style="font-style:normal">Pascal</strong><br>
      <span style="font-size:.88rem;color:#666;font-style:normal;font-family:'Helvetica Neue',Arial,sans-serif">Tradespeople Manager · <a href="tel:${ASSIST_RENOV_CONTACT.phone}" style="color:#2c5f2e;text-decoration:none">${ASSIST_RENOV_CONTACT.phone}</a></span>
    </p>`;

  const p = (txt, extra = '') => `<p style="margin:0 0 20px;font-size:1rem;color:#2a2a2a;line-height:1.8${extra ? ';' + extra : ''}">${txt}</p>`;

  if (!isReminder) {
    return `
    ${p(`${civTitle},`, 'font-size:1.05rem')}
    ${p(`Un nouveau devis vient d'être ajouté à votre porte-document. Vous pouvez le consulter à tout moment en cliquant sur le bouton ci-dessous.`)}
    ${p(`L'artisan a été sélectionné personnellement, selon les critères que nous avons définis ensemble lors de notre rencontre&nbsp;: qualité, sérieux, savoir-faire et adéquation avec votre projet.`)}
    ${p(`Prenez le temps de le parcourir sans vous presser. Si quelque chose vous semble flou, si vous voulez qu'on en parle ensemble avant de décider, je suis là. C'est exactement pour ça que je suis votre interlocuteur.`)}
    ${ctaBtn}
    ${p(`Au plaisir d'échanger avec vous prochainement.`)}
    ${sig}`;
  }

  if (weekNum === 1) return `
    ${p(`${civTitle},`, 'font-size:1.05rem')}
    ${p(`J'espère que vous allez bien.`)}
    ${p(`Je me permets de revenir vers vous pour m'assurer que vous avez bien reçu les devis et eu l'occasion de les consulter. Parfois ces emails passent entre les mailles, je préfère vérifier.`)}
    ${p(`Si vous avez des questions sur une prestation, un matériau, un tarif, n'hésitez pas à me le faire savoir. Mon rôle est aussi d'être là pour vous aider à lire et comparer ces propositions, pas seulement de vous les transmettre.`)}
    ${ctaBtn}
    ${sig}`;

  if (weekNum === 2) return `
    ${p(`${civTitle},`, 'font-size:1.05rem')}
    ${p(`Je reviens vers vous quelques semaines après vous avoir transmis les devis, pour prendre de vos nouvelles et savoir si vous avez avancé dans votre réflexion.`)}
    ${p(`Si vous souhaitez qu'on en parle, que ce soit par téléphone ou en se retrouvant, dites-le moi, je m'adapte à vos disponibilités. Parfois un échange de quelques minutes permet de lever des doutes qu'on n'ose pas formuler par écrit.`)}
    ${p(`Je reste à votre disposition, sans aucune pression.`)}
    ${ctaBtn}
    ${sig}`;

  return `
    ${p(`${civTitle},`, 'font-size:1.05rem')}
    ${p(`Je me permets de reprendre contact une dernière fois concernant votre projet.`)}
    ${p(`Je ne sais pas où vous en êtes dans votre réflexion, et c'est tout à fait normal. Ce genre de décision prend du temps. Mais si votre projet est toujours d'actualité, sachez que les devis que nous vous avons transmis ont une durée de validité limitée, et que les artisans n'ont pas leurs plannings ouverts indéfiniment.`)}
    ${p(`Si vous avez besoin d'un coup de main pour avancer, ou simplement d'en rediscuter, je suis là.<br>Et si ce n'est finalement pas le bon moment pour vous, c'est tout à fait compréhensible, n'hésitez pas à revenir vers moi quand vous serez prêt.`)}
    ${ctaBtn}
    ${sig}`;
}

async function sendQuoteNotification(quote, client) {
  const transport = getMailTransport();
  if (!transport) return;
  const clientEmails = parseEmails(client.emails);
  const DEVIS_EMAIL = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
  const fromEmail = process.env.SMTP_USER || '';
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const dossierUrl = `${appUrl}/mes-devis/${client.id}`;

  const body = buildQuoteEmailBody(quote, client, { dossierUrl });
  const { html, attachments } = buildPersonalEmail({
    title: `Vos devis sont prêts — Tradespeople Manager`,
    preheader: `Pascal d'Tradespeople Manager vous a préparé vos devis.`,
    bodyHtml: body,
  });
  const subject = `📄 Votre devis — ${quote.title}`;

  if (!clientEmails.length) {
    setQuoteEmailStatus(quote.id, 'no_email', 'Aucune adresse mail dans la fiche client');
    if (DEVIS_EMAIL) {
      try { await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: DEVIS_EMAIL, subject: `[COPIE] ${subject} — ${client.name}`, html, attachments }); } catch {}
    }
    writeLog('EMAIL-ERREUR', `Devis "${quote.title}" non envoyé — client ${client.name} sans adresse mail`);
    return { status: 'no_email', error: 'Aucune adresse mail dans la fiche client.' };
  }

  try {
    const info = await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: clientEmails.join(', '), bcc: DEVIS_EMAIL || undefined, subject, html, attachments });
    const rejected = rejectedClientEmails(info, clientEmails);
    if (rejected.length) {
      const error = `Adresse(s) refusée(s) par le serveur : ${rejected.join(', ')}`;
      setQuoteEmailStatus(quote.id, 'failed', error);
      await sendQuoteFailureAlert(quote, client, error);
      writeLog('EMAIL-ERREUR', `Devis "${quote.title}" — ${client.name} : ${error}`);
      return { status: 'failed', error };
    }
    setQuoteEmailStatus(quote.id, 'sent', '');
    writeLog('EMAIL', `Devis envoyé à ${client.name} (${clientEmails.join(', ')})`);
    return { status: 'sent', to: clientEmails };
  } catch(e) {
    setQuoteEmailStatus(quote.id, 'failed', e.message);
    await sendQuoteFailureAlert(quote, client, e.message);
    writeLog('EMAIL-ERREUR', `Devis envoi échoué : ${e.message}`);
    return { status: 'failed', error: e.message };
  }
}

// ── Suivi de délivrabilité des mails de devis ─────────────────────
// email_status : '' (inconnu) | sent | no_email | failed (refus immédiat du serveur) | bounced (retour d'erreur reçu)
function setQuoteEmailStatus(quoteId, status, error) {
  const failed = status === 'failed' || status === 'bounced' || status === 'no_email';
  db.prepare('UPDATE quotes SET email_status=?, email_error=?, email_failed_at=? WHERE id=?')
    .run(status, error || '', failed ? new Date().toISOString() : '', quoteId);
}

function rejectedClientEmails(info, clientEmails) {
  const rejected = (info && info.rejected ? info.rejected : []).map(a => String(a.address || a).toLowerCase());
  return clientEmails.filter(e => rejected.includes(e.toLowerCase()));
}

async function sendQuoteFailureAlert(quote, client, error) {
  const transport = getMailTransport();
  const to = process.env.MAIL_ALERT_TO || process.env.RECAP_EMAIL || 'devis@assist-renov.com';
  if (!transport || !IS_PROD) return;
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  try {
    await transport.sendMail({
      from: `"Tradespeople Manager" <${getMailFrom()}>`,
      to,
      subject: `⚠️ Mail de devis non délivré — ${client.name}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;line-height:1.5">
        <p style="font-size:16px;color:#c0392b"><strong>⚠️ Le mail du devis « ${esc(quote.title)} » n'a pas pu être envoyé à ${esc(client.name)}.</strong></p>
        <p><strong>Adresse(s) :</strong> ${esc(parseEmails(client.emails).join(', ') || 'aucune')}</p>
        <p><strong>Motif :</strong> ${esc(error)}</p>
        <p>Vérifiez l'adresse mail dans la fiche client puis renvoyez le devis.${appUrl ? ` <a href="${appUrl}/devis.html">Ouvrir les devis</a>` : ''}</p>
      </div>`,
    });
  } catch (e) { writeLog('EMAIL-ERREUR', `Alerte de non-délivrance non envoyée : ${e.message}`); }
}

async function sendQuoteReminder(quote, client, weekNum) {
  const transport = getMailTransport();
  if (!transport) return;
  const clientEmails = parseEmails(client.emails);
  const DEVIS_EMAIL = IS_PROD ? (process.env.REMINDER_CC || 'devis@assist-renov.com') : null;
  const fromEmail = process.env.SMTP_USER || '';
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const dossierUrl = `${appUrl}/mes-devis/${client.id}`;

  const body = buildQuoteEmailBody(quote, client, { isReminder: true, weekNum, dossierUrl });
  const { html, attachments } = buildPersonalEmail({
    title: `Un point sur vos devis — Tradespeople Manager`,
    preheader: `Pascal d'Tradespeople Manager revient vers vous.`,
    bodyHtml: body,
  });
  const subject = `🔔 Relance devis — ${quote.title}`;
  const weekCol = `reminder_w${weekNum}_sent`;

  try {
    if (clientEmails.length) {
      await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: clientEmails.join(', '), bcc: DEVIS_EMAIL || undefined, subject, html, attachments });
    } else if (DEVIS_EMAIL) {
      await transport.sendMail({ from: `"Tradespeople Manager" <${fromEmail}>`, to: DEVIS_EMAIL, subject: `[COPIE] ${subject} — ${client.name}`, html, attachments });
    }
    db.prepare(`UPDATE quotes SET ${weekCol}=1 WHERE id=?`).run(quote.id);
    writeLog('EMAIL', `Devis relance J+10 envoyée — ${client.name} "${quote.title}"`);
  } catch(e) {
    writeLog('EMAIL-ERREUR', `Devis relance J+10 échouée : ${e.message}`);
    if (clientEmails.length) {
      setQuoteEmailStatus(quote.id, 'failed', `Relance J+10 : ${e.message}`);
      await sendQuoteFailureAlert(quote, client, `Relance J+10 : ${e.message}`);
    }
  }
}

async function processQuoteReminders() {
  const today = getTodayParis();
  const [y, m, d] = today.split('-').map(Number);
  const todayMs = new Date(y, m - 1, d).getTime();

  const quotes = db.prepare(`
    SELECT q.*, c.name AS client_name, c.emails AS client_emails, c.civility AS client_civility, c.contact_civility AS client_contact_civility
    FROM quotes q LEFT JOIN clients c ON c.id = q.client_id
    WHERE q.status = 'devis_envoye' AND q.sent_at != '' AND q.is_temporary = 0
  `).all();

  for (const quote of quotes) {
    const sentMs = new Date(quote.sent_at).getTime();
    const daysDiff = Math.floor((todayMs - sentMs) / 86400000);
    const client = { id: quote.client_id, name: quote.client_name, emails: quote.client_emails, civility: quote.client_civility, contact_civility: quote.client_contact_civility };

    // Une seule relance, 10 jours après le premier envoi
    if (daysDiff >= 10 && !quote.reminder_w1_sent) await sendQuoteReminder(quote, client, 1);
  }
}

cron.schedule('0 9 * * *', processQuoteReminders, { timezone: 'Europe/Paris' });

// ── Dossier devis public (accès client sans authentification) ────

app.get('/mes-devis/:clientId', (req, res) => {
  const client = db.prepare('SELECT id, name FROM clients WHERE id=?').get(req.params.clientId);
  if (!client) return res.status(404).send('Dossier introuvable.');
  const appName = 'Tradespeople Manager';
  const clientId = req.params.clientId;
  res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Mon dossier devis — ${appName}</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --green: #1a6b3c; --green-dark: #145530; --green-light: #e8f5ee;
      --amber: #b45309; --amber-bg: #fffbeb; --amber-border: #fde68a;
      --text: #111827; --muted: #6b7280; --border: #e5e7eb; --bg: #f9fafb;
    }
    body { font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; }

    /* ── Hero header ── */
    .hero {
      background: linear-gradient(135deg, #0f3d24 0%, #1a6b3c 60%, #2d9d5c 100%);
      padding: 48px 24px 80px;
      text-align: center;
      position: relative;
      overflow: hidden;
    }
    .hero::before {
      content: '';
      position: absolute; inset: 0;
      background: url("data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='none' fill-rule='evenodd'%3E%3Cg fill='%23ffffff' fill-opacity='0.03'%3E%3Cpath d='M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E");
    }
    .hero-logo {
      width: 64px; height: 64px; border-radius: 16px;
      background: rgba(255,255,255,.15); backdrop-filter: blur(8px);
      display: flex; align-items: center; justify-content: center;
      font-size: 2rem; margin: 0 auto 20px; border: 1.5px solid rgba(255,255,255,.2);
    }
    .hero h1 { color: #fff; font-size: 1.6rem; font-weight: 700; letter-spacing: -.02em; }
    .hero p  { color: rgba(255,255,255,.75); margin-top: 6px; font-size: 1rem; }
    .hero-badge {
      display: inline-flex; align-items: center; gap: 6px;
      background: rgba(255,255,255,.15); border: 1px solid rgba(255,255,255,.25);
      color: rgba(255,255,255,.9); border-radius: 20px;
      padding: 4px 14px; font-size: .82rem; margin-top: 14px;
    }

    /* ── Layout ── */
    .container { max-width: 700px; margin: -40px auto 48px; padding: 0 16px; position: relative; }

    /* ── Summary card ── */
    .summary {
      background: #fff; border-radius: 16px;
      box-shadow: 0 4px 24px rgba(0,0,0,.08), 0 1px 4px rgba(0,0,0,.04);
      padding: 24px 28px; margin-bottom: 20px;
      display: flex; gap: 24px; flex-wrap: wrap; align-items: center;
    }
    .summary-stat { flex: 1; min-width: 100px; }
    .summary-stat .val { font-size: 1.7rem; font-weight: 800; color: var(--green); line-height: 1; }
    .summary-stat .lbl { font-size: .78rem; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; margin-top: 4px; }
    .summary-divider { width: 1px; background: var(--border); align-self: stretch; }

    /* ── Devis cards ── */
    .devis-card {
      background: #fff; border-radius: 16px;
      box-shadow: 0 2px 12px rgba(0,0,0,.06), 0 1px 3px rgba(0,0,0,.04);
      margin-bottom: 14px; overflow: hidden;
      border: 1.5px solid var(--border);
      transition: box-shadow .2s, border-color .2s;
    }
    .devis-card:hover { box-shadow: 0 6px 24px rgba(0,0,0,.1); border-color: #d1d5db; }
    .devis-card.signed { border-color: #86efac; }

    .devis-top {
      padding: 20px 24px 16px;
      display: flex; gap: 16px; align-items: flex-start; justify-content: space-between;
    }
    .devis-title { font-size: 1.05rem; font-weight: 700; color: var(--text); line-height: 1.3; }

    .badge {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 5px 12px; border-radius: 20px; font-size: .78rem; font-weight: 600;
      white-space: nowrap; flex-shrink: 0;
    }
    .badge-pending { background: var(--amber-bg); color: var(--amber); border: 1px solid var(--amber-border); }
    .badge-signed  { background: var(--green-light); color: var(--green-dark); border: 1px solid #86efac; }
    .badge-refused { background: #fdecea; color: #c0392b; border: 1px solid #f5b7b1; }
    .badge-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

    .devis-body { padding: 0 24px 20px; }
    .devis-desc { font-size: .9rem; color: #374151; line-height: 1.6; margin-bottom: 14px; }
    .devis-meta { font-size: .78rem; color: var(--muted); margin-bottom: 14px; display: flex; gap: 16px; flex-wrap: wrap; }
    .devis-meta span { display: flex; align-items: center; gap: 4px; }

    .devis-separator { height: 1px; background: var(--border); margin: 0 24px 18px; }

    /* ── PDF buttons ── */
    .pdf-list { display: flex; gap: 10px; flex-wrap: wrap; }
    .pdf-btn {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 10px 20px; border-radius: 10px;
      background: var(--green); color: #fff;
      font-weight: 600; font-size: .9rem; text-decoration: none;
      transition: background .15s, transform .1s;
    }
    .pdf-btn:hover { background: var(--green-dark); transform: translateY(-1px); }
    .pdf-btn svg { flex-shrink: 0; }

    /* ── Empty state ── */
    .empty { text-align: center; padding: 60px 24px; color: var(--muted); }
    .empty svg { margin: 0 auto 16px; display: block; opacity: .4; }

    /* ── Footer ── */
    footer { text-align: center; padding: 32px 16px 48px; font-size: .82rem; color: var(--muted); }
    footer a { color: var(--green); text-decoration: none; }

    @media (max-width: 480px) {
      .hero { padding: 36px 16px 72px; }
      .hero h1 { font-size: 1.3rem; }
      .summary { padding: 18px; gap: 16px; }
      .devis-top { flex-direction: column; gap: 10px; }
      .devis-top .badge { align-self: flex-start; }
    }
  </style>
</head>
<body>

<div class="hero">
  <div class="hero-logo"><img src="/favicon.png" alt="${appName}" style="width:48px;height:48px;border-radius:12px;display:block"></div>
  <h1>${appName}</h1>
  <p>Votre espace devis personnalisé</p>
  <div class="hero-badge">👤 ${client.name}</div>
</div>

<div class="container" id="app">
  <p style="text-align:center;padding:48px;color:var(--muted)">Chargement…</p>
</div>

<footer>© ${appName} &nbsp;·&nbsp; Pour toute question, <a href="mailto:devis@assist-renov.com">contactez-nous</a>.</footer>

<script>
function fmtDate(s) {
  if (!s) return '';
  var parts = s.split('-');
  return parts[2] + '/' + parts[1] + '/' + parts[0];
}
function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/[<]/g,'&lt;').replace(/[>]/g,'&gt;').replace(/["]/g,'&quot;');
}
function buildCard(q) {
  var isSigned = q.status === 'devis_signe';
  var isRefused = q.status === 'devis_refuse';
  var badge = isSigned
    ? '<span class="badge badge-signed"><span class="badge-dot"><\/span>Signé<\/span>'
    : isRefused
      ? '<span class="badge badge-refused"><span class="badge-dot"><\/span>Refusé<\/span>'
      : '<span class="badge badge-pending"><span class="badge-dot"><\/span>En attente de signature<\/span>';
  var fileList = (q.files && q.files.length) ? q.files : (q.file_url ? [{url:q.file_url}] : []);
  var pdfHtml = '';
  if (fileList.length) {
    var links = '';
    for (var i = 0; i < fileList.length; i++) {
      var label = fileList[i].label || (fileList.length > 1 ? 'Document ' + (i+1) : 'Télécharger le PDF');
      var isSig = !!fileList[i].signed;
      var btnStyle = isSig
        ? 'display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:10px;background:#1a6b3c;color:#fff;text-decoration:none;font-weight:600;font-size:.9rem;border:2px solid #1a6b3c;transition:opacity .15s'
        : 'display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:10px;background:#fff;color:#2c3e50;text-decoration:none;font-weight:600;font-size:.9rem;border:2px solid #dde3ec;transition:background .15s';
      var icon = isSig
        ? '<span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:rgba(255,255,255,.25);font-size:.75rem">&#10003;<\/span>'
        : '<span style="font-size:1rem">&#128196;<\/span>';
      var sigLabel = isSig ? '<span style="font-size:.75rem;opacity:.8;font-weight:400;margin-left:4px">· Signé<\/span>' : '';
      links += '<a href="' + esc(fileList[i].url||'') + '" target="_blank" style="' + btnStyle + '">' + icon + esc(label) + sigLabel + '<\/a>';
    }
    pdfHtml = '<div class="devis-separator"><\/div><div class="devis-body" style="padding-top:0"><div class="pdf-list">' + links + '<\/div><\/div>';
  }
  var meta = '';
  if (q.sent_at)   meta += '<span>Envoyé le ' + fmtDate(q.sent_at) + '<\/span>';
  if (q.signed_at) meta += '<span style="color:#1a6b3c">Signé le ' + fmtDate(q.signed_at) + '<\/span>';
  if (q.refused_at) meta += '<span style="color:#c0392b">Refusé le ' + fmtDate(q.refused_at) + '<\/span>';
  return '<div class="devis-card' + (isSigned ? ' signed' : '') + '">'
    + '<div class="devis-top"><div>'
    + '<div class="devis-title">' + esc(q.title) + '<\/div>'
    + '<\/div>' + badge + '<\/div>'
    + '<div class="devis-body">'
    + (q.description ? '<div class="devis-desc">' + esc(q.description) + '<\/div>' : '')
    + '<div class="devis-meta">' + meta + '<\/div>'
    + '<\/div>'
    + pdfHtml
    + '<\/div>';
}
fetch('/api/public/quotes/${clientId}')
  .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
  .then(function(data) {
    var quotes = data.quotes;
    var app = document.getElementById('app');
    if (!quotes || !quotes.length) {
      app.innerHTML = '<div class="empty"><p style="font-size:1.1rem;font-weight:600;color:#374151">Aucun devis pour le moment<\/p><p style="margin-top:6px;font-size:.9rem">Votre conseiller vous enverra vos devis ici.<\/p><\/div>';
      return;
    }
    var signed = 0;
    for (var i = 0; i < quotes.length; i++) { if (quotes[i].status === 'devis_signe') signed++; }
    var summary = '<div class="summary">'
      + '<div class="summary-stat"><div class="val">' + quotes.length + '<\/div><div class="lbl">Devis reçu' + (quotes.length>1?'s':'') + '<\/div><\/div>'
      + '<div class="summary-divider"><\/div>'
      + '<div class="summary-stat"><div class="val">' + signed + '<\/div><div class="lbl">Signé' + (signed>1?'s':'') + '<\/div><\/div>'
      + '<\/div>';
    var cards = '';
    for (var j = 0; j < quotes.length; j++) { cards += buildCard(quotes[j]); }
    app.innerHTML = summary + cards;
  })
  .catch(function() { document.getElementById('app').innerHTML = '<div class="empty"><p>Erreur lors du chargement.<\/p><\/div>'; });
</script>
</body>
</html>`);
});

// ── CRUD Devis ────────────────────────────────────────────────────

app.get('/api/quotes', requireAuth, (req, res) => {
  const { clientId } = req.query;
  let rows;
  if (clientId) {
    rows = db.prepare(`
      SELECT q.*, c.name AS client_name
      FROM quotes q LEFT JOIN clients c ON c.id = q.client_id
      WHERE q.client_id = ? ORDER BY q.created_at DESC
    `).all(clientId);
  } else {
    rows = db.prepare(`
      SELECT q.*, c.name AS client_name
      FROM quotes q LEFT JOIN clients c ON c.id = q.client_id
      ORDER BY q.created_at DESC
    `).all();
  }
  rows = rows.map(r => ({ ...r, files: (() => { try { return JSON.parse(r.files || '[]'); } catch { return []; } })() }));
  res.json(rows);
});

function syncClientRevenue(clientId) {
  const row = db.prepare("SELECT COALESCE(SUM(amount),0) as total FROM quotes WHERE client_id=? AND status='devis_signe'").get(clientId);
  db.prepare('UPDATE clients SET revenue=? WHERE id=?').run(row.total, clientId);
}

// ── NAS Synology (dossiers clients & devis) ───────────────────────

function nasConfig() {
  return {
    nasHost:      process.env.NAS_HOST      || '80.13.167.101',
    nasUser:      process.env.NAS_USER      || 'tomfosse',
    nasDevisBase: process.env.NAS_DEVIS_PATH || process.env.NAS_PATH || '/volume1/DEVIS',
    sshKey:       process.env.NAS_SSH_KEY   || `${process.env.HOME}/.ssh/nas_backup`,
  };
}

function sanitizeNasName(name) {
  return String(name || '').toUpperCase().replace(/[^a-zA-Z0-9À-ɏ _\-]/g, '_').trim();
}

// Crée (si besoin) le dossier DOSSIERS CLIENTS/{Client}/DEVIS/{Entreprise} sur le NAS et y copie les PDFs.
function syncQuoteFilesToNas(clientName, companyName, files, fileUrl) {
  try {
    const { nasHost, nasUser, nasDevisBase, sshKey } = nasConfig();
    const safeClient  = sanitizeNasName(clientName);
    const safeCompany = sanitizeNasName(companyName || 'DIVERS');
    const folderPath  = `${nasDevisBase}/${safeClient}/DEVIS/${safeCompany}`;
    execFileSync('ssh', ['-i', sshKey, '-o', 'StrictHostKeyChecking=no', `${nasUser}@${nasHost}`, `mkdir -p "${folderPath}"`], { timeout: 15000 });
    writeLog('DEVIS', `Dossier NAS créé : ${folderPath}`);

    const allFiles = Array.isArray(files) ? files.slice() : [];
    if (!allFiles.length && fileUrl) allFiles.push({ url: fileUrl });
    for (const f of allFiles) {
      const match = f.url && f.url.match(/\/devis-pdf\/(devis-[a-f0-9]+\.pdf)$/);
      if (!match) continue;
      const localFile = path.join(DEVIS_PDF_DIR, match[1]);
      if (!fs.existsSync(localFile)) continue;
      execFileSync('scp', ['-O', '-i', sshKey, '-o', 'StrictHostKeyChecking=no', localFile, `${nasUser}@${nasHost}:"${folderPath}/"`], { timeout: 30000 });
      writeLog('DEVIS', `PDF ${match[1]} copié sur NAS → ${folderPath}`);
    }
  } catch(e) {
    writeLog('DEVIS-ERREUR', `NAS sync échoué : ${e.message}`);
  }
}

// Crée le dossier racine DOSSIERS CLIENTS/{Client} sur le NAS (à la création de la fiche client).
function createClientNasFolder(clientName) {
  try {
    const { nasHost, nasUser, nasDevisBase, sshKey } = nasConfig();
    const folderPath = `${nasDevisBase}/${sanitizeNasName(clientName)}`;
    execFileSync('ssh', ['-i', sshKey, '-o', 'StrictHostKeyChecking=no', `${nasUser}@${nasHost}`, `mkdir -p "${folderPath}"`], { timeout: 15000 });
    writeLog('CLIENT', `Dossier NAS créé : ${folderPath}`);
  } catch(e) {
    writeLog('CLIENT-ERREUR', `Dossier NAS échoué : ${e.message}`);
  }
}

// Copie le PDF d'une estimation budgétaire (devis temporaire) dans DOSSIERS CLIENTS/{Client}/Temporaire sur le NAS.
function syncTemporaryQuoteToNas(clientName, localFilePath, filename) {
  try {
    const { nasHost, nasUser, nasDevisBase, sshKey } = nasConfig();
    const folderPath = `${nasDevisBase}/${sanitizeNasName(clientName)}/Temporaire`;
    execFileSync('ssh', ['-i', sshKey, '-o', 'StrictHostKeyChecking=no', `${nasUser}@${nasHost}`, `mkdir -p "${folderPath}"`], { timeout: 15000 });
    execFileSync('scp', ['-O', '-i', sshKey, '-o', 'StrictHostKeyChecking=no', localFilePath, `${nasUser}@${nasHost}:"${folderPath}/"`], { timeout: 30000 });
    writeLog('DEVIS', `Estimation temporaire copiée sur NAS → ${folderPath}/${filename}`);
  } catch(e) {
    writeLog('DEVIS-ERREUR', `NAS sync estimation temporaire échoué : ${e.message}`);
  }
}

// ── Génération PDF "Estimation budgétaire des travaux" (devis temporaire) ──
// Formate un montant avec espace normal comme séparateur de milliers
// (toLocaleString('fr-FR') utilise une espace insécable que la police PDF de base n'affiche pas correctement).
function formatMoneyPdf(n) {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function generateTemporaryQuotePDF({ clientName, projectAddress, coordinatorName, rdvDate, reference, lines }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margins: { top: 40, bottom: 55, left: 34, right: 34 }, size: 'A4' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Palette mesurée pixel par pixel sur le PDF de référence "estimation budgétaire".
    const BLUE   = '#38566E'; // titres, bordures de tableau, texte de marque
    const GREEN  = '#66A82C'; // barre d'accent, téléphone, montants
    const AMBER  = '#F1B83F'; // filet sous l'en-tête, bordure de l'encart d'avertissement
    const AMBER_BG = '#FFF9EC';
    const BORDER = '#D5DEE5'; // filets légers (grille infos, tableau, séparateurs)
    const CARD_BG = '#F3F6F8'; // fond de l'en-tête et de la ligne de total
    const ROWALT = '#FAFBFC'; // alternance de fond des lignes du tableau
    const DOTS   = '#9AA5AB'; // pointillés des champs non renseignés
    const GRAY   = '#63758A'; // sous-titre, texte de pied de page (colonne droite)

    const LEFT = 34, WIDTH = 528, RIGHT = LEFT + WIDTH; // = 562

    function dotLeader(x, y, width, size = 9.5) {
      doc.font('Helvetica').fontSize(size).fillColor(DOTS);
      const unit = doc.widthOfString('.');
      const count = Math.max(0, Math.floor(width / unit));
      doc.text('.'.repeat(count), x, y, { width, lineBreak: false });
    }

    // ── En-tête ──
    doc.roundedRect(LEFT, 29, WIDTH, 103, 8).fill(CARD_BG);
    doc.roundedRect(LEFT, 29, 12, 103, 4).fill(GREEN);
    doc.rect(LEFT + 6, 29, 6, 103).fill(GREEN);

    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(12)
      .text('Tradespeople Manager', 53, 56, { width: 108, align: 'center' });

    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(18)
      .text('ESTIMATION BUDGÉTAIRE', 174, 41, { width: 290 })
      .text('DES TRAVAUX', 174, 64, { width: 290 });
    doc.fillColor(GRAY).font('Helvetica').fontSize(10)
      .text("Document d'estimation avant consultation des entreprises", 174, 90, { width: 290 });

    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(13)
      .text(ASSIST_RENOV_CONTACT.phone.replace(/\./g, ' '), 350, 44, { width: 199, align: 'right' });
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(10.5)
      .text(ASSIST_RENOV_CONTACT.email, 350, 66, { width: 199, align: 'right' });

    doc.moveTo(174, 116).lineTo(549, 116).strokeColor(AMBER).lineWidth(1.5).stroke();

    // ── Informations du projet ──
    let y = 146;
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(12).text('INFORMATIONS DU PROJET', LEFT, y);
    y = 168;

    const infoTop = y;
    const infoRowH = 24.67;
    const infoDivider = LEFT + 306; // 340
    const infoRows = [
      ['Client :', clientName, 'Coordinateur :', coordinatorName],
      ['Adresse du projet :', projectAddress, 'Date du rendez-vous :', rdvDate],
      ['Référence dossier :', reference, 'Type de mission :', 'Estimation / AAMO'],
    ];
    doc.roundedRect(LEFT, infoTop, WIDTH, infoRowH * 3, 6).strokeColor(BORDER).lineWidth(1).stroke();
    infoRows.forEach((row, i) => {
      const ry = infoTop + i * infoRowH;
      if (i > 0) doc.moveTo(LEFT, ry).lineTo(RIGHT, ry).strokeColor(BORDER).lineWidth(0.75).stroke();
      doc.moveTo(infoDivider, ry).lineTo(infoDivider, ry + infoRowH).strokeColor(BORDER).lineWidth(0.75).stroke();

      const ty = ry + 8;
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(BLUE).text(row[0], LEFT + 12, ty, { width: 90, lineBreak: false });
      const v1x = LEFT + 12 + doc.widthOfString(row[0]) + 5;
      if (row[1]) doc.font('Helvetica').fontSize(9.5).fillColor('#333').text(row[1], v1x, ty, { width: infoDivider - 12 - v1x, height: 12, ellipsis: true });
      else dotLeader(v1x, ty, infoDivider - 12 - v1x);

      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(BLUE).text(row[2], infoDivider + 12, ty, { width: 100, lineBreak: false });
      const v2x = infoDivider + 12 + doc.widthOfString(row[2]) + 5;
      if (row[3]) doc.font('Helvetica').fontSize(9.5).fillColor('#333').text(row[3], v2x, ty, { width: RIGHT - 12 - v2x, height: 12, ellipsis: true });
      else dotLeader(v2x, ty, RIGHT - 12 - v2x);
    });
    y = infoTop + infoRowH * 3 + 15;

    // ── Table des travaux ──
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(12).text('ESTIMATION DES TRAVAUX ENVISAGÉS', LEFT, y);
    y += 22;

    const col = { metier: LEFT, detail: LEFT + 99, prix: LEFT + 439 };
    const colW = { metier: 99, detail: 340, prix: 89 };

    function drawTableHeader(yy) {
      doc.rect(LEFT, yy, WIDTH, 26).fill(BLUE);
      doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9);
      doc.text('CORPS DE MÉTIER', col.metier + 8, yy + 9, { width: colW.metier - 10 });
      doc.text('NATURE / DESCRIPTION DES TRAVAUX', col.detail + 8, yy + 9, { width: colW.detail - 10 });
      doc.text('ESTIMATION TTC', col.prix, yy + 9, { width: colW.prix - 8, align: 'right' });
      return yy + 26;
    }

    function ensureSpace(yy, needed) {
      if (yy + needed > 725) {
        doc.addPage();
        return drawTableHeader(40);
      }
      return yy;
    }

    function ensureRoom(yy, needed) {
      if (yy + needed > 725) {
        doc.addPage();
        return 40;
      }
      return yy;
    }

    y = drawTableHeader(y);

    const allRows = lines.map(l => ({ metier: l.corpsMetier, detail: l.detail, prix: l.prixEstime }));

    let total = 0;
    allRows.forEach((row, i) => {
      const detailHeight = doc.font('Helvetica').fontSize(9.5).heightOfString(row.detail || '', { width: colW.detail - 16 });
      const metierHeight = doc.font('Helvetica-Bold').fontSize(9.5).heightOfString(row.metier || '', { width: colW.metier - 10 });
      const rowH = Math.max(23, detailHeight + 11, metierHeight + 11);
      y = ensureSpace(y, rowH);
      const bg = i % 2 === 0 ? '#ffffff' : ROWALT;
      doc.rect(LEFT, y, WIDTH, rowH).fill(bg);
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(BLUE)
        .text(row.metier || '—', col.metier + 8, y + 8, { width: colW.metier - 10 });
      doc.font('Helvetica').fontSize(9.5).fillColor('#333')
        .text(row.detail || '', col.detail + 8, y + 8, { width: colW.detail - 16 });
      if (row.prix != null && row.prix !== '') {
        const num = Number(row.prix) || 0;
        total += num;
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(GREEN)
          .text(`${formatMoneyPdf(num)} €`, col.prix, y + 8, { width: colW.prix - 8, align: 'right' });
      }
      y += rowH;
    });

    y = ensureRoom(y, 28);
    doc.rect(LEFT, y, WIDTH, 28).fill(CARD_BG);
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor(BLUE).lineWidth(1.5).stroke();
    doc.moveTo(LEFT, y + 28).lineTo(RIGHT, y + 28).strokeColor(BLUE).lineWidth(1.5).stroke();
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(BLUE)
      .text('ESTIMATION GLOBALE DES TRAVAUX', col.metier + 8, y + 9, { width: 380 });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(GREEN)
      .text(`${formatMoneyPdf(total)} € TTC`, col.prix, y + 8, { width: colW.prix - 8, align: 'right' });
    y += 28 + 11;

    // ── Observations + avertissement (gardés ensemble) ──
    y = ensureRoom(y, 16 + 60 + 19 + 80);
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(12).text('OBSERVATIONS / POINTS À PRÉCISER', LEFT, y);
    y += 16;
    doc.roundedRect(LEFT, y, WIDTH, 60, 6).strokeColor(BORDER).lineWidth(1).stroke();
    doc.moveTo(LEFT + 10, y + 20).lineTo(RIGHT - 10, y + 20).strokeColor(BORDER).lineWidth(0.75).stroke();
    doc.moveTo(LEFT + 10, y + 40).lineTo(RIGHT - 10, y + 40).strokeColor(BORDER).lineWidth(0.75).stroke();
    y += 60 + 19;

    // ── Avertissement ──
    doc.roundedRect(LEFT, y, WIDTH, 80, 6).fill(AMBER_BG);
    doc.roundedRect(LEFT, y, WIDTH, 80, 6).strokeColor(AMBER).lineWidth(1).stroke();
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(10)
      .text('ESTIMATION INDICATIVE ET NON CONTRACTUELLE', LEFT + 15, y + 14, { width: WIDTH - 30 });
    doc.fillColor('#333').font('Helvetica').fontSize(8.5)
      .text("Les montants sont communiqués à titre budgétaire, selon les éléments disponibles lors du rendez-vous. Ils ne constituent pas des devis. Les prix définitifs seront établis après étude technique, métrés et consultation des entreprises.", LEFT + 15, y + 32, { width: WIDTH - 30, lineGap: 2 });

    // ── Pied de page ──
    doc.moveTo(LEFT, 745).lineTo(RIGHT, 745).strokeColor(BORDER).lineWidth(0.75).stroke();
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(8.5)
      .text("ASSIST' RÉNOV — Estimation • organisation • coordination de travaux", LEFT, 753, { width: 300 });
    doc.fillColor(GRAY).font('Helvetica').fontSize(8.5)
      .text('Presqu\'île de Guérande - Saint-Nazaire', LEFT + 260, 753, { width: RIGHT - LEFT - 260, align: 'right' });

    doc.end();
  });
}

// Devis temporaire (estimation budgétaire) : génère un PDF à partir des lignes saisies, l'envoie au client
// et le classe dans un dossier "Temporaire" séparé sur le NAS.
app.post('/api/quotes/temporary', requireAuth, requireModifier, async (req, res) => {
  const { client_id, project_address = '', coordinator_name = '', rdv_date = '', lines = [] } = req.body;
  if (!client_id) return res.status(400).json({ error: 'client_id requis.' });
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });

  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map(l => ({
      corpsMetier: String(l.corpsMetier || l.corps_metier || '').trim(),
      detail: String(l.detail || '').trim(),
      prixEstime: l.prixEstime ?? l.prix_estime,
    }))
    .filter(l => l.corpsMetier || l.detail);
  if (!cleanLines.length) return res.status(400).json({ error: 'Au moins une ligne de travaux (corps de métier ou détail) est requise.' });

  const today = getTodayParis();
  const [yy, mm, dd] = today.split('-');
  const countToday = db.prepare("SELECT COUNT(*) n FROM quotes WHERE is_temporary=1 AND substr(created_at,1,10)=?").get(today).n;
  const reference = `AR-${dd}${mm}${yy}-${countToday + 1}`;

  let pdfBuffer;
  try {
    pdfBuffer = await generateTemporaryQuotePDF({
      clientName: client.name,
      projectAddress: project_address,
      coordinatorName: coordinator_name,
      rdvDate: rdv_date,
      reference,
      lines: cleanLines,
    });
  } catch (e) {
    return res.status(500).json({ error: `Échec génération du PDF : ${e.message}` });
  }

  const filename = `devis-${uid()}.pdf`;
  const localPath = path.join(DEVIS_PDF_DIR, filename);
  fs.writeFileSync(localPath, pdfBuffer);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const pdfUrl = `${appUrl}/devis-pdf/${filename}`;

  const total = cleanLines.reduce((s, l) => s + (Number(l.prixEstime) || 0), 0);
  const id = uid();
  const now = new Date().toISOString();
  const title = 'Estimation budgétaire des travaux';
  const filesJson = JSON.stringify([{ url: pdfUrl, name: 'Estimation budgétaire.pdf' }]);
  const tempData = JSON.stringify({ project_address, coordinator_name, rdv_date, lines: cleanLines });

  db.prepare(`
    INSERT INTO quotes (id, client_id, company_name, title, description, amount, file_url, files, status, created_at, sent_at, is_temporary, reference, temp_data)
    VALUES (?, ?, '', ?, '', ?, '', ?, 'devis_envoye', ?, ?, 1, ?, ?)
  `).run(id, client_id, title, total, filesJson, now, today, reference, tempData);

  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(id);
  writeLog('DEVIS', `Estimation budgétaire temporaire créée pour ${client.name} (usage interne, non envoyée au client)`, req.session.username);

  setImmediate(() => syncTemporaryQuoteToNas(client.name, localPath, filename));

  res.json({ ...quote, files: (() => { try { return JSON.parse(quote.files || '[]'); } catch { return []; } })() });
});

// Modifier un devis temporaire existant : régénère le PDF (même fichier, même référence)
// et le resynchronise sur le NAS.
app.put('/api/quotes/temporary/:id', requireAuth, requireModifier, async (req, res) => {
  const { project_address = '', coordinator_name = '', rdv_date = '', lines = [] } = req.body;
  const existing = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!existing || !existing.is_temporary) return res.status(404).json({ error: 'Devis temporaire introuvable.' });
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(existing.client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });

  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map(l => ({
      corpsMetier: String(l.corpsMetier || l.corps_metier || '').trim(),
      detail: String(l.detail || '').trim(),
      prixEstime: l.prixEstime ?? l.prix_estime,
    }))
    .filter(l => l.corpsMetier || l.detail);
  if (!cleanLines.length) return res.status(400).json({ error: 'Au moins une ligne de travaux (corps de métier ou détail) est requise.' });

  let pdfBuffer;
  try {
    pdfBuffer = await generateTemporaryQuotePDF({
      clientName: client.name,
      projectAddress: project_address,
      coordinatorName: coordinator_name,
      rdvDate: rdv_date,
      reference: existing.reference,
      lines: cleanLines,
    });
  } catch (e) {
    return res.status(500).json({ error: `Échec génération du PDF : ${e.message}` });
  }

  const existingFiles = (() => { try { return JSON.parse(existing.files || '[]'); } catch { return []; } })();
  const match = existingFiles[0]?.url && existingFiles[0].url.match(/\/devis-pdf\/(devis-[a-f0-9]+\.pdf)$/);
  const filename = match ? match[1] : `devis-${uid()}.pdf`;
  const localPath = path.join(DEVIS_PDF_DIR, filename);
  fs.writeFileSync(localPath, pdfBuffer);
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const pdfUrl = `${appUrl}/devis-pdf/${filename}`;

  const total = cleanLines.reduce((s, l) => s + (Number(l.prixEstime) || 0), 0);
  const filesJson = JSON.stringify([{ url: pdfUrl, name: 'Estimation budgétaire.pdf' }]);
  const tempData = JSON.stringify({ project_address, coordinator_name, rdv_date, lines: cleanLines });

  db.prepare('UPDATE quotes SET amount=?, files=?, temp_data=? WHERE id=?')
    .run(total, filesJson, tempData, req.params.id);

  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  writeLog('DEVIS', `Estimation budgétaire temporaire modifiée pour ${client.name}`, req.session.username);

  setImmediate(() => syncTemporaryQuoteToNas(client.name, localPath, filename));

  res.json({ ...quote, files: (() => { try { return JSON.parse(quote.files || '[]'); } catch { return []; } })() });
});

app.post('/api/quotes', requireAuth, requireModifier, async (req, res) => {
  const { client_id, company_name = '', title, description, amount, file_url, files = [], on_hold = false } = req.body;
  if (!client_id || !title) return res.status(400).json({ error: 'client_id et title requis.' });
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });

  const standby = !!on_hold;
  const id = uid();
  const now = new Date().toISOString();
  const today = getTodayParis();
  const filesJson = JSON.stringify(Array.isArray(files) ? files : []);
  db.prepare(`
    INSERT INTO quotes (id, client_id, company_name, title, description, amount, file_url, files, status, created_at, sent_at, on_hold)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'devis_envoye', ?, ?, ?)
  `).run(id, client_id, company_name, title, description || '', amount || 0, file_url || '', filesJson, now, standby ? '' : today, standby ? 1 : 0);

  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(id);
  syncClientRevenue(client_id);
  writeLog('DEVIS', `Devis "${title}" créé pour ${client.name}${standby ? ' (stand-by)' : ''}`, req.session.username);

  const emailResult = standby ? null : await sendQuoteNotification(quote, client);

  // Créer le dossier DOSSIERS CLIENTS/{Client}/{Entreprise} sur le NAS et y copier les PDFs (async, y compris en stand-by)
  setImmediate(() => {
    const allFiles = (() => { try { return JSON.parse(filesJson || '[]'); } catch { return []; } })();
    syncQuoteFilesToNas(client.name, company_name, allFiles, file_url);
  });

  res.json({ ...db.prepare('SELECT * FROM quotes WHERE id=?').get(id), email_result: emailResult });
});

app.put('/api/quotes/:id', requireAuth, requireModifier, (req, res) => {
  const { title, description, amount, file_url, files, status, company_name } = req.body;
  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!quote) return res.status(404).json({ error: 'Devis introuvable.' });

  let parsedFiles = null;
  let filesJson = quote.files;
  if (files !== undefined) {
    parsedFiles = Array.isArray(files) ? files : [];
    filesJson = JSON.stringify(parsedFiles);
  }

  // Si files est fourni, recalculer le statut automatiquement à partir des PDF signés —
  // mais sans jamais écraser silencieusement un statut "refusé" (ex: simple modification du titre/montant).
  let effectiveStatus;
  if (parsedFiles !== null) {
    if (parsedFiles.some(f => f.signed)) {
      effectiveStatus = 'devis_signe';
    } else if (status !== undefined) {
      effectiveStatus = status;
    } else {
      effectiveStatus = quote.status === 'devis_signe' ? 'devis_envoye' : quote.status;
    }
  } else {
    effectiveStatus = status ?? quote.status;
  }

  let signed_at = quote.signed_at;
  if (effectiveStatus === 'devis_signe' && !signed_at) signed_at = getTodayParis();
  if (effectiveStatus !== 'devis_signe') signed_at = '';

  let refused_at = quote.refused_at || '';
  if (effectiveStatus === 'devis_refuse' && !refused_at) refused_at = getTodayParis();
  if (effectiveStatus !== 'devis_refuse') refused_at = '';

  db.prepare(`
    UPDATE quotes SET title=?, description=?, amount=?, file_url=?, files=?, status=?, signed_at=?, refused_at=?, company_name=? WHERE id=?
  `).run(
    title ?? quote.title, description ?? quote.description,
    amount ?? quote.amount, file_url ?? quote.file_url,
    filesJson, effectiveStatus, signed_at, refused_at,
    company_name ?? quote.company_name ?? '', req.params.id
  );
  syncClientRevenue(quote.client_id);
  writeLog('DEVIS', `Devis ${req.params.id} modifié (statut: ${status ?? quote.status})`, req.session.username);
  const updated = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);

  // Si des fichiers ont été (re)fournis, synchroniser le dossier NAS (y compris pour un devis en stand-by)
  if (parsedFiles !== null) {
    const client = db.prepare('SELECT name FROM clients WHERE id=?').get(updated.client_id);
    if (client) {
      setImmediate(() => syncQuoteFilesToNas(client.name, updated.company_name, parsedFiles, updated.file_url));
    }
  }

  res.json({ ...updated, files: (() => { try { return JSON.parse(updated.files || '[]'); } catch { return []; } })() });
});

app.post('/api/quotes/:id/send', requireAuth, requireModifier, async (req, res) => {
  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!quote) return res.status(404).json({ error: 'Devis introuvable.' });
  if (!quote.on_hold) return res.status(400).json({ error: 'Ce devis a déjà été envoyé.' });
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(quote.client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });

  const today = getTodayParis();
  db.prepare('UPDATE quotes SET on_hold=0, sent_at=? WHERE id=?').run(today, req.params.id);
  const updated = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  writeLog('DEVIS', `Devis "${quote.title}" envoyé depuis le stand-by à ${client.name}`, req.session.username);

  // Filet de sécurité : s'assurer que les PDF sont bien sur le NAS avant l'envoi
  setImmediate(() => {
    const files = (() => { try { return JSON.parse(updated.files || '[]'); } catch { return []; } })();
    syncQuoteFilesToNas(client.name, updated.company_name, files, updated.file_url);
  });

  const emailResult = await sendQuoteNotification(updated, client);
  const final = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);

  res.json({ ...final, files: (() => { try { return JSON.parse(final.files || '[]'); } catch { return []; } })(), email_result: emailResult });
});

app.post('/api/quotes/:id/resend', requireAuth, requireModifier, async (req, res) => {
  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!quote) return res.status(404).json({ error: 'Devis introuvable.' });
  if (quote.on_hold || quote.is_temporary) return res.status(400).json({ error: "Ce devis n'est pas envoyé au client." });
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(quote.client_id);
  if (!client) return res.status(404).json({ error: 'Client introuvable.' });
  if (!parseEmails(client.emails).length) return res.status(400).json({ error: "Aucune adresse mail dans la fiche client. Ajoutez-en une avant de renvoyer le devis." });
  const emailResult = await sendQuoteNotification(quote, client);
  writeLog('DEVIS', `Mail du devis "${quote.title}" renvoyé à ${client.name}`, req.session.username);
  const updated = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  res.json({ ...updated, files: (() => { try { return JSON.parse(updated.files || '[]'); } catch { return []; } })(), email_result: emailResult });
});

app.delete('/api/quotes/:id', requireAuth, requireModifier, (req, res) => {
  const quote = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!quote) return res.status(404).json({ error: 'Devis introuvable.' });
  db.prepare('DELETE FROM quotes WHERE id=?').run(req.params.id);
  syncClientRevenue(quote.client_id);
  writeLog('DEVIS', `Devis ${req.params.id} supprimé`, req.session.username);
  res.json({ ok: true });
});

// ── Upload PDF devis ──────────────────────────────────────────────

app.post('/api/quotes/pdf', requireAuth, requireModifier,
  express.raw({ type: 'application/pdf', limit: '30mb' }),
  (req, res) => {
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Aucun fichier reçu.' });
    const filename = `devis-${uid()}.pdf`;
    const localPath = path.join(DEVIS_PDF_DIR, filename);
    try {
      fs.writeFileSync(localPath, req.body);
    } catch(e) {
      return res.status(500).json({ error: 'Erreur lors de la sauvegarde du fichier.' });
    }


    const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
    const url = `${appUrl}/devis-pdf/${filename}`;
    writeLog('DEVIS-PDF', `PDF ${filename} uploadé par ${req.session.username}`);
    res.json({ url, filename });
  }
);

// Servir les PDFs devis (lien public pour le client)
app.get('/devis-pdf/:filename', (req, res) => {
  const filename = path.basename(req.params.filename); // sécurité : pas de path traversal
  if (!/^devis-[a-f0-9]+(-signe)?\.pdf$/.test(filename)) return res.status(400).send('Nom de fichier invalide.');
  const filePath = path.join(DEVIS_PDF_DIR, filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('Fichier introuvable.');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.sendFile(filePath);
});


// ── Signature électronique ────────────────────────────────────────

// Page admin : liste des devis pour envoi de demande de signature
app.get('/signature', requireAuth, requireAdmin, (req, res) => {
  const quotes = db.prepare(`
    SELECT q.*, c.name as client_name, c.emails as client_emails, c.civility, c.contact_civility
    FROM quotes q
    JOIN clients c ON c.id = q.client_id
    WHERE q.is_temporary = 0
    ORDER BY q.created_at DESC
  `).all().map(q => ({
    ...q,
    files: (() => { try { return JSON.parse(q.files || '[]'); } catch { return []; } })(),
    client_emails: (() => { try { return JSON.parse(q.client_emails || '[]'); } catch { return []; } })(),
    signature_audit: (() => { try { return JSON.parse(q.signature_audit || '[]'); } catch { return []; } })(),
    signed_pdf_url: (() => { try { const f = JSON.parse(q.files || '[]').find(f => f.signed && f.url); return f ? f.url : null; } catch { return null; } })(),
  }));

  const navLinks = `
    <a href="/users">Utilisateurs</a>
    <a href="/logs">Journaux</a>
    <a href="/email-previews">Prévisus mail</a>
    <a href="/backups">Backups</a>
    <a href="/google-settings">Google Agenda</a>
    <a href="/signature" style="background:rgba(255,255,255,.18);color:#fff;font-weight:600">Signature</a>`;

  const rows = quotes.map(q => {
    const email = q.client_emails[0] || '';
    const statusLabel = q.signature_signed_at ? '✅ Signé' : q.signature_requested_at ? '⏳ En attente' : '—';
    const statusColor = q.signature_signed_at ? '#166534' : q.signature_requested_at ? '#854d0e' : '#64748b';
    const sigDate = q.signature_signed_at ? new Date(q.signature_signed_at).toLocaleString('fr-FR') : '';
    const reqDate = q.signature_requested_at ? new Date(q.signature_requested_at).toLocaleString('fr-FR') : '';
    const firstFileUrl = q.files.length ? q.files[0].url : (q.file_url || '');
    return `
      <tr>
        <td><strong>${esc(q.title)}</strong><br><span style="font-size:.8rem;color:#64748b">${esc(q.client_name)}</span></td>
        <td style="font-size:.85rem;color:#64748b">${esc(email)}</td>
        <td><span style="font-weight:600;color:${statusColor}">${statusLabel}</span>${reqDate ? `<br><span style="font-size:.75rem;color:#94a3b8">Demandé le ${esc(reqDate)}</span>` : ''}${sigDate ? `<br><span style="font-size:.75rem;color:#166534">Signé le ${esc(sigDate)}</span>` : ''}</td>
        <td style="font-size:.82rem;color:#475569">${q.signature_name ? `Par <strong>${esc(q.signature_name)}</strong><br>IP : ${esc(q.signature_ip || '—')}<br>Hash : <code style="font-size:.7rem">${(q.signature_pdf_hash||'').slice(0,16)}…</code>${q.signed_pdf_url ? `<br><a href="${esc(q.signed_pdf_url)}" target="_blank" style="color:#1a6b3c;font-weight:600">📄 PDF signé</a>` : ''}` : '—'}</td>
        <td style="white-space:nowrap">
          ${!q.signature_signed_at && email ? `<button class="btn btn-success btn-sm" onclick="openPlacementModal('${q.id}','${esc(email)}','${esc(q.client_name)}','${esc(firstFileUrl)}')">📨 Envoyer</button>` : ''}
          ${q.signature_requested_at && !q.signature_signed_at ? `<button class="btn btn-success btn-sm" onclick="openPlacementModal('${q.id}','${esc(email)}','${esc(q.client_name)}','${esc(firstFileUrl)}')">🔁 Relancer</button>` : ''}
          ${q.signature_signed_at ? `<button class="btn btn-ghost btn-sm" onclick="viewAudit('${q.id}')">📋 Audit</button>` : ''}
        </td>
      </tr>`;
  }).join('');

  res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Signature électronique — Tradespeople Manager</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="shortcut icon" href="/favicon.png" type="image/x-icon">
</head>
<body>
<nav>
  <span class="logo"><img src="/favicon.png" alt="logo" class="nav-favicon"> Tradespeople Manager</span>
  <a href="/">Planning</a>
  <a href="/societes">Sociétés</a>
  <a href="/clients">Clients</a>
  <a href="/add-item" style="display:none">+ Élément</a>
</nav>
<main>
  <h1>✍️ Signature électronique</h1>
  <div class="alert" id="alert" style="margin-bottom:16px"></div>
  <div class="card" style="padding:0">
    <div style="padding:20px 20px 0;display:flex;align-items:center;justify-content:space-between">
      <h2>Devis — demandes de signature</h2>
      <span style="font-size:.82rem;color:#64748b">Signature électronique — horodatée, tracée, auditée</span>
    </div>
    <table class="list-table">
      <thead><tr><th>Devis</th><th>Email client</th><th>Statut</th><th>Preuve</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" style="text-align:center;color:#94a3b8;padding:24px">Aucun devis trouvé.</td></tr>'}</tbody>
    </table>
  </div>

  <!-- Audit modal -->
  <div class="modal-overlay" id="auditModal">
    <div class="modal" style="max-width:560px">
      <h3>📋 Journal d'audit</h3>
      <div id="auditBody" style="margin-top:12px;font-size:.88rem"></div>
      <div class="modal-actions"><button class="btn btn-ghost" onclick="document.getElementById('auditModal').classList.remove('open')">Fermer</button></div>
    </div>
  </div>

  <!-- Placement modal -->
  <div class="modal-overlay" id="placementModal" style="align-items:flex-start;padding:24px;overflow-y:auto">
    <div class="modal" style="max-width:820px;width:100%;margin:auto">
      <h3>📌 Emplacement de la signature</h3>
      <p style="color:#64748b;font-size:.88rem;margin:8px 0 16px">Cliquez sur le PDF à l'endroit où apposer le cachet de signature. Vous pouvez cliquer autant de fois que nécessaire pour affiner.</p>
      <div style="margin-bottom:10px;display:flex;align-items:center;gap:12px">
        <button id="togglePlaceBtn" class="btn btn-ghost btn-sm" onclick="togglePlacement()">📌 Activer le mode placement</button>
        <span id="placeHint" style="font-size:.8rem;color:#94a3b8">Faites défiler le PDF pour trouver la bonne page, puis activez le mode placement et cliquez.</span>
      </div>
      <div style="position:relative;border:2px dashed #e2e8f0;border-radius:8px;overflow:hidden;background:#f8fafc;min-height:400px">
        <embed id="pdfEmbed" src="" type="application/pdf" style="width:100%;height:600px;display:block;border:none">
        <div id="pdfOverlay" style="display:none;position:absolute;top:0;left:0;width:100%;height:100%;cursor:crosshair;z-index:10;background:rgba(26,107,60,.04)"></div>
        <div id="sigMarker" style="display:none;position:absolute;z-index:20;pointer-events:none">
          <div style="width:200px;padding:8px 12px;background:#1a6b3c;color:#fff;border-radius:6px;font-size:.78rem;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.3);white-space:nowrap">
            ✍️ Zone de signature
          </div>
          <div style="position:absolute;bottom:-8px;left:12px;width:0;height:0;border-left:8px solid transparent;border-right:8px solid transparent;border-top:8px solid #1a6b3c"></div>
        </div>
        <div id="noPreviewMsg" style="display:none;position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);text-align:center;color:#94a3b8">
          <div style="font-size:2rem">📄</div>
          <p style="margin:8px 0 0">Aucun PDF disponible<br><small>Vous pouvez quand même envoyer la demande.</small></p>
        </div>
      </div>
      <div id="coordLabel" style="margin-top:10px;font-size:.82rem;color:#64748b;min-height:20px"></div>
      <div class="modal-actions" style="margin-top:16px">
        <button class="btn btn-success" id="confirmSendBtn" onclick="confirmSendRequest()">📨 Envoyer la demande de signature</button>
        <button class="btn btn-ghost" onclick="document.getElementById('placementModal').classList.remove('open')">Annuler</button>
      </div>
    </div>
  </div>
</main>
<script src="/app.js"></script>
<script src="/auth.js"></script>
<script>
  const _audits = ${JSON.stringify(Object.fromEntries(quotes.map(q => [q.id, q.signature_audit])))};
  var _currentQuote = null; // { id, email, clientName, fileUrl, sigX, sigY }
  var _placementActive = false;

  function togglePlacement() {
    _placementActive = !_placementActive;
    var overlay = document.getElementById('pdfOverlay');
    var btn = document.getElementById('togglePlaceBtn');
    var hint = document.getElementById('placeHint');
    if (_placementActive) {
      overlay.style.display = 'block';
      btn.textContent = '🔒 Désactiver le placement';
      btn.style.background = '#1a6b3c'; btn.style.color = '#fff'; btn.style.borderColor = '#1a6b3c';
      hint.textContent = 'Cliquez sur le PDF pour placer la zone de signature. Cliquez à nouveau pour affiner.';
    } else {
      overlay.style.display = 'none';
      btn.textContent = '📌 Activer le mode placement';
      btn.style.background = ''; btn.style.color = ''; btn.style.borderColor = '';
      hint.textContent = 'Faites défiler le PDF pour trouver la bonne page, puis activez le mode placement et cliquez.';
    }
  }

  function showAlert(msg, type) {
    type = type || 'success';
    const el = document.getElementById('alert');
    el.textContent = msg; el.className = 'alert alert-' + type + ' show';
    setTimeout(function() { el.classList.remove('show'); }, 5000);
  }

  function openPlacementModal(quoteId, email, clientName, fileUrl) {
    _currentQuote = { id: quoteId, email: email, clientName: clientName, fileUrl: fileUrl, sigX: null, sigY: null };
    const embed = document.getElementById('pdfEmbed');
    const noMsg = document.getElementById('noPreviewMsg');
    const overlay = document.getElementById('pdfOverlay');
    document.getElementById('sigMarker').style.display = 'none';
    document.getElementById('coordLabel').textContent = '';
    // Reset placement mode (désactivé par défaut)
    _placementActive = false;
    document.getElementById('pdfOverlay').style.display = 'none';
    var btn = document.getElementById('togglePlaceBtn');
    btn.textContent = '📌 Activer le mode placement';
    btn.style.background = ''; btn.style.color = ''; btn.style.borderColor = '';
    document.getElementById('placeHint').textContent = 'Faites défiler le PDF pour trouver la bonne page, puis activez le mode placement et cliquez.';
    if (fileUrl) {
      embed.src = fileUrl;
      embed.style.display = 'block';
      noMsg.style.display = 'none';
    } else {
      embed.style.display = 'none';
      noMsg.style.display = 'block';
    }
    document.getElementById('placementModal').classList.add('open');
  }

  document.getElementById('pdfOverlay').addEventListener('click', function(e) {
    if (!_currentQuote) return;
    var rect = e.currentTarget.getBoundingClientRect();
    var xPct = (e.clientX - rect.left) / rect.width;
    var yPct = (e.clientY - rect.top) / rect.height;
    _currentQuote.sigX = xPct;
    _currentQuote.sigY = yPct;
    // Show marker
    var marker = document.getElementById('sigMarker');
    marker.style.display = 'block';
    marker.style.left = Math.max(0, (xPct * 100)) + '%';
    marker.style.top = (yPct * 100 - 2) + '%';
    marker.style.transform = 'translate(-12px, -100%)';
    document.getElementById('coordLabel').textContent = 'Position sélectionnée : X=' + Math.round(xPct*100) + '%, Y=' + Math.round(yPct*100) + '% (depuis le haut)';
  });

  async function confirmSendRequest() {
    if (!_currentQuote) return;
    var q = _currentQuote;
    if (!confirm('Envoyer la demande de signature à ' + q.clientName + ' (' + q.email + ') ?')) return;
    document.getElementById('confirmSendBtn').disabled = true;
    document.getElementById('confirmSendBtn').textContent = 'Envoi…';
    var body = { sig_file_url: q.fileUrl };
    if (q.sigX !== null) { body.sig_x = q.sigX; body.sig_y = q.sigY; }
    const r = await fetch('/api/quotes/' + q.id + '/send-signature-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const d = await r.json();
    document.getElementById('confirmSendBtn').disabled = false;
    document.getElementById('confirmSendBtn').textContent = '📨 Envoyer la demande de signature';
    document.getElementById('placementModal').classList.remove('open');
    if (!r.ok) return showAlert(d.error || 'Erreur', 'error');
    showAlert('Demande de signature envoyée à ' + q.email + '.', 'success');
    setTimeout(function() { location.reload(); }, 1500);
  }

  function viewAudit(quoteId) {
    var entries = _audits[quoteId] || [];
    var html = '';
    entries.forEach(function(e) {
      var detail = e.ip ? '<br><span style="color:#94a3b8;font-size:.78rem">IP : ' + e.ip + (e.ua ? ' — ' + e.ua : '') + '</span>' : '';
      html += '<div style="padding:10px 0;border-bottom:1px solid #f0f2f5">'
        + '<div style="color:#64748b;font-size:.78rem;margin-bottom:3px">' + e.at + '</div>'
        + '<div style="color:#1e293b;font-size:.88rem;word-break:break-word">' + e.event + detail + '</div>'
        + '</div>';
    });
    if (!entries.length) html = '<p style="color:#94a3b8">Aucun événement enregistré.</p>';
    document.getElementById('auditBody').innerHTML = html;
    document.getElementById('auditModal').classList.add('open');
  }

  document.getElementById('auditModal').addEventListener('click', function(e) {
    if (e.target === e.currentTarget) e.currentTarget.classList.remove('open');
  });
  document.getElementById('placementModal').addEventListener('click', function(e) {
    if (e.target === e.currentTarget) e.currentTarget.classList.remove('open');
  });
</script>
</body>
</html>`);
});

// API : envoyer une demande de signature
app.post('/api/quotes/:id/send-signature-request', requireAuth, requireAdmin, async (req, res) => {
  const quote = db.prepare('SELECT q.*, c.name as client_name, c.emails as client_emails, c.civility, c.contact_civility FROM quotes q JOIN clients c ON c.id = q.client_id WHERE q.id=?').get(req.params.id);
  if (!quote) return res.status(404).json({ error: 'Devis introuvable.' });

  const emails = (() => { try { return JSON.parse(quote.client_emails || '[]'); } catch { return []; } })();
  const email = emails[0];
  if (!email) return res.status(400).json({ error: 'Le client n\'a pas d\'adresse email.' });

  const files = (() => { try { return JSON.parse(quote.files || '[]'); } catch { return []; } })();
  if (!files.length && !quote.file_url) return res.status(400).json({ error: 'Aucun PDF attaché à ce devis.' });

  // Générer token unique (32 bytes hex = 64 chars)
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const sigUrl = `${appUrl}/signer/${token}`;

  // Emplacement de signature sélectionné par l'admin
  const { sig_x, sig_y, sig_file_url } = req.body || {};

  // Audit log
  const audit = (() => { try { return JSON.parse(quote.signature_audit || '[]'); } catch { return []; } })();
  const posInfo = (sig_x != null) ? ` (position X=${Math.round(sig_x*100)}%, Y=${Math.round(sig_y*100)}%)` : '';
  audit.push({ at: new Date().toLocaleString('fr-FR'), event: `Demande envoyée à ${email} par ${req.session.username}${posInfo}` });

  db.prepare('UPDATE quotes SET signature_token=?, signature_requested_at=?, signature_audit=?, sig_x=?, sig_y=?, sig_file_url=? WHERE id=?')
    .run(token, now, JSON.stringify(audit), sig_x ?? null, sig_y ?? null, sig_file_url || null, quote.id);

  const civility = bonjourGreeting({ civility: quote.civility, contact_civility: quote.contact_civility, name: quote.client_name });
  const transport = getMailTransport();
  try {
    if (transport) {
      const sigBodyHtml = `
        <h2 style="margin:0 0 6px;font-size:1.4rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Votre devis à signer</h2>
        <p style="margin:0 0 28px;font-size:.95rem;color:#8899aa">Tradespeople Manager — ${esc(quote.title)}</p>

        <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">${esc(civility)},</p>
        <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">
          Nous avons le plaisir de vous soumettre votre devis <strong>${esc(quote.title)}</strong> pour validation.
        </p>
        <p style="margin:0 0 24px;font-size:1rem;color:#344;line-height:1.6">
          Cliquez sur le bouton ci-dessous pour consulter votre devis et apposer votre signature électronique :
        </p>

        <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 28px">
          <tr><td style="background:#1a6b3c;border-radius:8px;padding:14px 32px" bgcolor="#1a6b3c">
            <a href="${sigUrl}" style="display:block;color:#fff;font-size:1rem;font-weight:700;text-decoration:none;line-height:16px;mso-line-height-rule:exactly">✍️ Signer mon devis</a>
          </td></tr>
        </table>

        <p style="margin:0 0 28px;font-size:.85rem;color:#8899aa;line-height:1.5">
          Ce lien est personnel et sécurisé. Il est valable 30 jours.<br>
          Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.
        </p>

        <p style="margin:0;font-size:.9rem;color:#344;line-height:1.6">Bien cordialement,<br><strong style="color:#1a2733">Pascal</strong><br><strong style="color:#1a2733">Tradespeople Manager</strong><br><em style="color:#8899aa">Votre partenaire de confiance pour tous vos projets de rénovation.</em></p>
      `;
      const { html, attachments } = buildEmailBase({
        title: `Votre devis à signer — ${esc(quote.title)}`,
        preheader: `Signez électroniquement votre devis Tradespeople Manager.`,
        accentColor: '#8e44ad',
        bodyHtml: sigBodyHtml,
      });
      await transport.sendMail({
        from: `"Tradespeople Manager" <${getMailFrom()}>`,
        to: email,
        subject: `✍️ Signez votre devis — ${quote.title}`,
        html, attachments,
      });
    }
  } catch (e) { console.error('Mail send-signature-request error:', e.message); }

  writeLog('SIGNATURE', `Demande envoyée pour devis ${quote.id} → ${email}`, req.session.username);
  res.json({ ok: true });
});

// Page publique de signature (pas d'auth requise)
app.get('/signer/:token', (req, res) => {
  const quote = db.prepare(`
    SELECT q.*, c.name as client_name, c.civility, c.contact_civility, c.emails as client_emails
    FROM quotes q JOIN clients c ON c.id = q.client_id
    WHERE q.signature_token = ?
  `).get(req.params.token);

  if (!quote) return res.status(404).send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Lien invalide</title><link rel="stylesheet" href="/style.css"></head><body><main style="max-width:480px;padding-top:60px"><div class="card" style="text-align:center"><h2>Lien invalide ou expiré</h2><p style="color:#64748b;margin-top:12px">Ce lien de signature n'est pas valide ou a déjà été utilisé.</p></div></main></body></html>`);

  if (quote.signature_signed_at) {
    const sigDate = new Date(quote.signature_signed_at).toLocaleString('fr-FR');
    return res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Devis signé</title><link rel="stylesheet" href="/style.css"></head><body><main style="max-width:480px;padding-top:60px"><div class="card" style="text-align:center"><div style="font-size:3rem">✅</div><h2 style="margin-top:12px">Devis déjà signé</h2><p style="color:#64748b;margin-top:8px">Ce devis a été signé le <strong>${esc(sigDate)}</strong> par <strong>${esc(quote.signature_name || '—')}</strong>.</p></div></main></body></html>`);
  }

  const files = (() => { try { return JSON.parse(quote.files || '[]'); } catch { return []; } })();
  const fileList = files.length ? files : (quote.file_url ? [{ url: quote.file_url, label: 'Devis PDF' }] : []);
  const previewPdfUrl = (fileList[0] && fileList[0].url) ? fileList[0].url : '';
  const civility = civToTitle({ civility: quote.civility, contact_civility: quote.contact_civility, name: quote.client_name });
  const hasSigPos = quote.sig_x != null && quote.sig_y != null;

  res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Signature du devis — ${esc(quote.title)}</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="stylesheet" href="/style.css">
  <style>
    body { background:#f0f2f5; }
    .sig-card { max-width:780px; margin:40px auto; background:#fff; border-radius:16px; border:1px solid #e2e8f0; box-shadow:0 4px 24px rgba(0,0,0,.08); overflow:hidden; }
    .sig-header { background:linear-gradient(135deg,#1a4a2e,#1a6b3c); color:#fff; padding:28px 32px; }
    .sig-header h1 { font-size:1.2rem; margin:0 0 4px; color:#fff; }
    .sig-header p { margin:0; opacity:.8; font-size:.9rem; }
    .sig-body { padding:28px 32px; }
    .sig-section { margin-bottom:24px; }
    .sig-section label { display:block; font-size:.78rem; font-weight:700; text-transform:uppercase; letter-spacing:.06em; color:#64748b; margin-bottom:8px; }
    .sig-input { width:100%; border:1.5px solid #e2e8f0; border-radius:8px; padding:12px 14px; font-size:.95rem; outline:none; transition:border-color .15s; box-sizing:border-box; }
    .sig-input:focus { border-color:#1a6b3c; }
    .sig-consent { background:#f0fdf4; border:1.5px solid #bbf7d0; border-radius:10px; padding:16px; margin-bottom:24px; }
    .sig-consent label { display:flex; align-items:flex-start; gap:12px; cursor:pointer; font-size:.88rem; color:#15803d; font-weight:500; line-height:1.5; }
    .sig-consent input[type=checkbox] { margin-top:2px; width:18px; height:18px; accent-color:#1a6b3c; flex-shrink:0; cursor:pointer; }
    .sig-btn { width:100%; padding:14px; background:#1a6b3c; color:#fff; border:none; border-radius:10px; font-size:1rem; font-weight:700; cursor:pointer; transition:background .15s; }
    .sig-btn:hover { background:#155d33; }
    .sig-btn:disabled { background:#94a3b8; cursor:not-allowed; }
    .sig-legal { font-size:.75rem; color:#94a3b8; margin-top:16px; text-align:center; line-height:1.6; }
    .sig-success { text-align:center; padding:40px 32px; }
    .sig-success .check { font-size:4rem; margin-bottom:16px; }
    .sig-error { color:#dc2626; font-size:.85rem; margin-top:8px; display:none; }
    .pdf-preview-wrap { position:relative; border:1.5px solid #e2e8f0; border-radius:8px; overflow:hidden; background:#f8fafc; margin-bottom:24px; }
    /* Le cadre a les proportions d'une page A4 et le lecteur affiche la page entière, sans barre ni miniatures :
       les positions du tampon (en % de la page) tombent ainsi au bon endroit. */
    .pdf-preview-wrap embed { width:100%; aspect-ratio:210 / 297; height:auto; display:block; border:none; pointer-events:none; }
    .sig-stamp-preview { position:absolute; pointer-events:none; background:rgba(240,253,244,.92); border:1.5px solid #1a6b3c; border-radius:5px; padding:7px 10px; font-family:Arial,sans-serif; min-width:200px; box-shadow:0 2px 8px rgba(0,0,0,.12); }
    .sig-stamp-preview .s-title { font-size:8px; font-weight:700; color:#166534; text-transform:uppercase; letter-spacing:.04em; margin-bottom:3px; }
    .sig-stamp-preview .s-name { font-size:10px; font-weight:700; color:#14532d; margin-bottom:2px; }
    .sig-stamp-preview .s-meta { font-size:7px; color:#4b7a5a; line-height:1.5; }
  </style>
</head>
<body>
<div class="sig-card">
  <div class="sig-header">
    <h1>✍️ Signature électronique</h1>
    <p>${esc(quote.title)} — ${esc(quote.client_name)}</p>
  </div>
  <div class="sig-body" id="sigBody">
    <div class="sig-section">
      <label>Votre nom complet *</label>
      <input type="text" id="sigName" class="sig-input" placeholder="Prénom Nom" autocomplete="name" required>
      <div class="sig-error" id="nameError">Veuillez saisir votre nom complet.</div>
    </div>

    ${previewPdfUrl ? `
    <div class="sig-section">
      <label>Aperçu du document avec votre signature</label>
      <div class="pdf-preview-wrap" id="pdfWrap">
        <embed src="${esc(previewPdfUrl)}#toolbar=0&navpanes=0&view=Fit" type="application/pdf">
        ${hasSigPos ? `<div class="sig-stamp-preview" id="stampPreview" style="left:${(quote.sig_x*100).toFixed(1)}%;top:${(quote.sig_y*100).toFixed(1)}%;transform:translate(0,-100%)">
          <div class="s-title">Signé électroniquement</div>
          <div class="s-name" id="previewName">___________</div>
          <div class="s-meta" id="previewMeta">En attente de signature…</div>
        </div>` : ''}
      </div>
    </div>` : ''}

    <div class="sig-consent">
      <label>
        <input type="checkbox" id="sigConsent">
        <span>Je soussigné(e) <strong id="sigNameDisplay">___________</strong>, déclare avoir pris connaissance du devis <strong>${esc(quote.title)}</strong> et l'accepte sans réserve dans son intégralité.</span>
      </label>
    </div>
    <button class="sig-btn" id="sigBtn" disabled onclick="submitSignature()">✍️ Signer le devis</button>
    <p class="sig-legal">
      Signature horodatée et tracée — IP, date, heure et identifiant conservés.<br>
      Un email de confirmation vous sera envoyé.
    </p>
  </div>
</div>
<script>
  var token = '${req.params.token}';
  var nameInp = document.getElementById('sigName');
  var consent = document.getElementById('sigConsent');
  var btn = document.getElementById('sigBtn');
  var display = document.getElementById('sigNameDisplay');
  var previewName = document.getElementById('previewName');
  var previewMeta = document.getElementById('previewMeta');

  nameInp.addEventListener('input', function() {
    var n = nameInp.value.trim() || '___________';
    display.textContent = n;
    if (previewName) previewName.textContent = n.toUpperCase();
    if (previewMeta) {
      var now = new Date().toLocaleString('fr-FR');
      previewMeta.textContent = nameInp.value.trim().length >= 3 ? now + '\\nTradespeople Manager' : 'En attente de signature…';
    }
    updateBtn();
  });
  consent.addEventListener('change', updateBtn);
  function updateBtn() {
    btn.disabled = !(nameInp.value.trim().length >= 3 && consent.checked);
  }

  async function submitSignature() {
    var name = nameInp.value.trim();
    if (name.length < 3) { document.getElementById('nameError').style.display='block'; return; }
    btn.disabled = true;
    btn.textContent = 'Signature en cours…';
    var r = await fetch('/api/sign/' + token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name })
    });
    var d = await r.json();
    if (!r.ok) { btn.disabled=false; btn.textContent='✍️ Signer le devis'; alert(d.error||'Erreur'); return; }
    document.getElementById('sigBody').innerHTML = '<div class="sig-success"><div class="check">✅</div><h2 style="margin:0 0 12px;color:#166534">Devis signé avec succès</h2><p style="color:#374151;margin:0 0 8px">Merci <strong>' + name + '</strong>, votre signature a été enregistrée.</p><p style="color:#64748b;font-size:.85rem">Un email de confirmation vous a été envoyé.<br>Date et heure : ' + new Date().toLocaleString("fr-FR") + '</p></div>';
  }
</script>
</body>
</html>`);
});

// API : soumettre la signature
app.post('/api/sign/:token', async (req, res) => {
  const quote = db.prepare(`
    SELECT q.*, c.name as client_name, c.emails as client_emails, c.phones as client_phones, c.civility, c.contact_civility
    FROM quotes q JOIN clients c ON c.id = q.client_id
    WHERE q.signature_token = ?
  `).get(req.params.token);

  if (!quote) return res.status(404).json({ error: 'Lien invalide ou expiré.' });
  if (quote.signature_signed_at) return res.status(409).json({ error: 'Ce devis a déjà été signé.' });

  const { name } = req.body;
  if (!name || name.trim().length < 3) return res.status(400).json({ error: 'Nom complet requis.' });

  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || '—';
  const ua = req.headers['user-agent'] || '—';
  const now = new Date().toISOString();
  const nowFr = new Date().toLocaleString('fr-FR');

  // Hash du PDF principal pour preuve d'intégrité + tampon de signature
  let pdfHash = null;
  let stampedFileUrl = null;
  try {
    const files = JSON.parse(quote.files || '[]');
    // Priorité : le fichier sélectionné pour la signature, sinon le premier fichier
    const targetUrl = quote.sig_file_url || (files[0] ? files[0].url : quote.file_url) || null;
    if (targetUrl) {
      const filename = path.basename(new URL(targetUrl, 'http://localhost').pathname);
      const filePath = path.join(DEVIS_PDF_DIR, filename);
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath);
        pdfHash = crypto.createHash('sha256').update(content).digest('hex');

        // Apposer le tampon de signature si des coordonnées ont été définies
        if (quote.sig_x != null && quote.sig_y != null) {
          try {
            const pdfDoc = await PdfLib.load(content);
            const pages = pdfDoc.getPages();
            const page = pages[Math.max(0, (quote.sig_page || 1) - 1)];
            const { width, height } = page.getSize();
            const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
            const fontSmall = await pdfDoc.embedFont(StandardFonts.Helvetica);

            // Infos client pour le tampon
            const clientEmails2 = (() => { try { return JSON.parse(quote.client_emails || '[]'); } catch { return []; } })();
            const clientPhones2 = (() => { try { return JSON.parse(quote.client_phones || '[]'); } catch { return []; } })();
            const clientEmail2 = clientEmails2[0] || '';
            const clientPhone2 = (typeof clientPhones2[0] === 'object' ? clientPhones2[0].value : clientPhones2[0]) || '';
            const displayIp2 = (ip === '::1' || ip === '127.0.0.1') ? 'localhost' : ip;

            // Lignes du tampon
            const lines = [
              { text: 'Signé électroniquement', bold: true, size: 8, color: rgb(0.1, 0.42, 0.24) },
              { text: name.trim().toUpperCase(), bold: true, size: 9, color: rgb(0.06, 0.26, 0.15) },
              { text: nowFr, bold: false, size: 7, color: rgb(0.3, 0.4, 0.35) },
              { text: `IP : ${displayIp2}`, bold: false, size: 7, color: rgb(0.3, 0.4, 0.35) },
              ...(clientEmail2 ? [{ text: clientEmail2, bold: false, size: 7, color: rgb(0.3, 0.4, 0.35) }] : []),
              ...(clientPhone2 ? [{ text: clientPhone2, bold: false, size: 7, color: rgb(0.3, 0.4, 0.35) }] : []),
              { text: 'Tradespeople Manager', bold: false, size: 7, color: rgb(0.5, 0.6, 0.55) },
            ];

            const lineH = 11;
            const padV = 8;
            const padH = 10;
            const boxW = 240;
            const boxH = lines.length * lineH + padV * 2;

            // sig_x/sig_y : fraction depuis le coin supérieur gauche du rendu navigateur
            // L'overlay fait la même taille que l'embed (100% × 600px).
            // On positionne le coin supérieur gauche du tampon au point cliqué.
            // En PDF : Y=0 est en bas, donc on flip.
            const px = Math.min(quote.sig_x * width, width - boxW);
            const pyTop = (1 - quote.sig_y) * height; // Y du haut du tampon en coordonnées PDF
            const py = Math.max(pyTop - boxH, 0);

            // Fond vert clair + bordure
            page.drawRectangle({ x: px, y: py, width: boxW, height: boxH, color: rgb(0.94, 1, 0.95), borderColor: rgb(0.1, 0.42, 0.24), borderWidth: 1 });

            // Texte ligne par ligne (de haut en bas → de boxH en bas en coords PDF)
            lines.forEach((l, i) => {
              const f = l.bold ? font : fontSmall;
              const ty = py + boxH - padV - (i + 1) * lineH + 2;
              page.drawText(l.text, { x: px + padH, y: ty, size: l.size, font: f, color: l.color, maxWidth: boxW - padH * 2 });
            });

            const stampedBytes = await pdfDoc.save();
            // Remplace le fichier original (même nom, même URL)
            fs.writeFileSync(filePath, stampedBytes);
            stampedFileUrl = targetUrl; // URL inchangée

            // Marquer les fichiers comme signés (URL identique, pas de renommage)
            const updatedFiles = files.map(f => {
              const fName = path.basename(new URL(f.url || '', 'http://localhost').pathname);
              return fName === filename ? { ...f, signed: true } : f;
            });
            if (!updatedFiles.length && quote.file_url) updatedFiles.push({ url: quote.file_url, label: 'Devis', signed: true });
            db.prepare('UPDATE quotes SET files=? WHERE id=?').run(JSON.stringify(updatedFiles), quote.id);

            // Copier le PDF signé sur le NAS
            setImmediate(() => {
              try {
                const nasHost = process.env.NAS_HOST || '80.13.167.101';
                const nasUser = process.env.NAS_USER || 'tomfosse';
                const nasDevisBase = process.env.NAS_DEVIS_PATH || process.env.NAS_PATH || '/volume1/DEVIS';
                const sshKey = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;
                const client2 = db.prepare('SELECT name FROM clients WHERE id=?').get(quote.client_id);
                const safeClient = (client2 ? client2.name : 'CLIENT').toUpperCase().replace(/[^a-zA-Z0-9À-ɏ _\-]/g, '_').trim();
                const safeCompany = (quote.company_name || 'DIVERS').replace(/[^a-zA-Z0-9À-ɏ _\-]/g, '_').trim();
                const folderPath = `${nasDevisBase}/${safeClient}/DEVIS/${safeCompany}`;
                execFileSync('ssh', ['-i', sshKey, '-o', 'StrictHostKeyChecking=no', `${nasUser}@${nasHost}`, `mkdir -p "${folderPath}"`], { timeout: 15000 });
                execFileSync('scp', ['-O', '-i', sshKey, '-o', 'StrictHostKeyChecking=no', filePath, `${nasUser}@${nasHost}:"${folderPath}/"`], { timeout: 30000 });
                writeLog('SIGNATURE', `PDF signé copié sur NAS → ${folderPath}/${filename}`);
              } catch (e) { writeLog('SIGNATURE-ERREUR', `NAS sync PDF signé échoué : ${e.message}`); }
            });
          } catch (e) { console.error('PDF stamp error:', e); }
        }
      }
    }
  } catch {}

  // Audit log
  const audit = (() => { try { return JSON.parse(quote.signature_audit || '[]'); } catch { return []; } })();
  const displayIp = (ip === '::1' || ip === '127.0.0.1') ? 'localhost' : ip;
  const browser = ua.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  audit.push({ at: nowFr, event: `Signé par "${name.trim()}"`, ip: displayIp, ua: browser });

  // Mettre à jour statut
  db.prepare(`UPDATE quotes SET
    signature_signed_at=?, signature_name=?, signature_ip=?, signature_ua=?,
    signature_pdf_hash=?, signature_audit=?, signature_token=NULL,
    status='devis_signe', signed_at=?
    WHERE id=?`
  ).run(now, name.trim(), ip, ua, pdfHash, JSON.stringify(audit), nowFr, quote.id);

  // Si pas de tamponnage (pas de coordonnées), marquer tous les fichiers comme signés
  if (!stampedFileUrl) {
    const files = (() => { try { return JSON.parse(quote.files || '[]'); } catch { return []; } })();
    if (files.length) {
      const updatedFiles = files.map(f => ({ ...f, signed: true }));
      db.prepare('UPDATE quotes SET files=? WHERE id=?').run(JSON.stringify(updatedFiles), quote.id);
    }
  }

  syncClientRevenue(quote.client_id);

  // Emails de confirmation
  const clientEmails = (() => { try { return JSON.parse(quote.client_emails || '[]'); } catch { return []; } })();
  const clientEmail = clientEmails[0];
  const civility = bonjourGreeting({ civility: quote.civility, contact_civility: quote.contact_civility, name: quote.client_name });
  const transport = getMailTransport();

  try {
    if (transport && clientEmail) {
      const confirmBodyHtml = `
        <h2 style="margin:0 0 6px;font-size:1.4rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Votre signature a bien été enregistrée</h2>
        <p style="margin:0 0 28px;font-size:.95rem;color:#8899aa">Tradespeople Manager — ${esc(quote.title)}</p>

        <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">${esc(civility)},</p>
        <p style="margin:0 0 20px;font-size:1rem;color:#344;line-height:1.6">
          Nous vous confirmons que votre signature électronique pour le devis <strong>${esc(quote.title)}</strong> a bien été enregistrée. Nous vous remercions pour votre confiance.
        </p>

        <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
               style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
          <tr><td style="padding:20px 24px">
            <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:12px">✅ RÉCAPITULATIF</div>
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Signataire :</strong> ${esc(name.trim())}</td></tr>
              <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Date et heure :</strong> ${nowFr}</td></tr>
              <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Devis :</strong> ${esc(quote.title)}</td></tr>
              ${pdfHash ? `<tr><td style="font-size:.78rem;color:#8899aa;padding-top:8px;border-top:1px solid #d0e8d8;word-break:break-all">Empreinte SHA-256 : ${pdfHash.slice(0,32)}…</td></tr>` : ''}
            </table>
          </td></tr>
        </table>

        <p style="margin:0 0 28px;font-size:1rem;color:#344;line-height:1.6">
          Nous reviendrons vers vous très prochainement pour organiser la suite. N'hésitez pas à nous contacter si vous avez des questions d'ici là.
        </p>
        <p style="margin:0;font-size:.9rem;color:#344;line-height:1.6">
          Bien cordialement,<br><strong style="color:#1a2733">Pascal</strong><br><strong style="color:#1a2733">Tradespeople Manager</strong><br><em style="color:#8899aa">Votre partenaire de confiance pour tous vos projets de rénovation.</em>
        </p>
      `;
      const { html: sigHtml, attachments: sigAttachments } = buildEmailBase({
        title: `Signature confirmée — ${esc(quote.title)}`,
        preheader: 'Votre signature électronique a bien été enregistrée.',
        accentColor: '#1a6b3c',
        bodyHtml: confirmBodyHtml,
      });
      await transport.sendMail({
        from: `"Tradespeople Manager" <${getMailFrom()}>`,
        to: clientEmail,
        subject: `✅ Signature confirmée — ${quote.title}`,
        html: sigHtml,
        attachments: sigAttachments,
      });
    }
  } catch (e) { console.error('Mail client signature error:', e.message); }

  // Notifier l'admin
  try {
    const adminEmail = getMailFrom();
    if (transport && adminEmail) {
      await transport.sendMail({
        from: adminEmail,
        to: adminEmail,
        subject: `[Signature] ${quote.client_name} a signé "${quote.title}"`,
        html: `<p>Le devis <strong>${esc(quote.title)}</strong> a été signé par <strong>${esc(name.trim())}</strong> (${esc(quote.client_name)}).</p>
        <p>Date : ${nowFr}<br>IP : ${ip}<br>${pdfHash ? `Hash SHA-256 : <code>${pdfHash}</code>` : ''}</p>`
      });
    }
  } catch (e) { console.error('Mail admin signature error:', e.message); }

  writeLog('SIGNATURE', `Devis ${quote.id} signé par "${name.trim()}" (IP: ${ip})`, 'client');
  res.json({ ok: true });
});

// ── ICS (iCalendar) pour ajout au calendrier ─────────────────────

function buildICS(appt) {
  const [y, m, d] = appt.date.split('-').map(Number);
  const [hh = 9, mm = 0] = (appt.time || '09:00').split(':').map(Number);
  const pad = n => String(n).padStart(2, '0');
  const dtStart = `${y}${pad(m)}${pad(d)}T${pad(hh)}${pad(mm)}00`;
  const endDate = new Date(y, m - 1, d, hh + 1, mm);
  const dtEnd = `${endDate.getFullYear()}${pad(endDate.getMonth()+1)}${pad(endDate.getDate())}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;
  const now = new Date().toISOString().replace(/[-:]/g,'').split('.')[0] + 'Z';
  const desc = [
    appt.notes ? `Notes : ${appt.notes}` : '',
    appt.visio_link ? `Visio : ${appt.visio_link}` : '',
    `Contact : ${ASSIST_RENOV_CONTACT.phone} — ${ASSIST_RENOV_CONTACT.email}`,
  ].filter(Boolean).join('\\n');
  return [
    'BEGIN:VCALENDAR','VERSION:2.0',
    'PRODID:-//Tradespeople Manager//Planning//FR',
    'CALSCALE:GREGORIAN','METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:rdv-${appt.id}@assist-renov.com`,
    `DTSTAMP:${now}`,`DTSTART:${dtStart}`,`DTEND:${dtEnd}`,
    'SUMMARY:Rendez-vous Tradespeople Manager',
    `DESCRIPTION:${desc}`,
    `LOCATION:${appt.visio_link || ASSIST_RENOV_CONTACT.address}`,
    `ORGANIZER;CN=Tradespeople Manager:mailto:${ASSIST_RENOV_CONTACT.email}`,
    appt.visio_link ? `URL:${appt.visio_link}` : '',
    'END:VEVENT','END:VCALENDAR',
  ].filter(Boolean).join('\r\n');
}

function buildGoogleCalendarLink(appt) {
  const [y, m, d] = appt.date.split('-').map(Number);
  const [hh = 9, mm = 0] = (appt.time || '09:00').split(':').map(Number);
  const pad = n => String(n).padStart(2, '0');
  const start = `${y}${pad(m)}${pad(d)}T${pad(hh)}${pad(mm)}00`;
  const endDate = new Date(y, m - 1, d, hh + 1, mm);
  const end = `${endDate.getFullYear()}${pad(endDate.getMonth()+1)}${pad(endDate.getDate())}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;
  const details = [
    appt.notes || '',
    appt.visio_link ? `Lien visio : ${appt.visio_link}` : '',
    `Contact : ${ASSIST_RENOV_CONTACT.phone}`,
  ].filter(Boolean).join('\n');
  const params = new URLSearchParams({
    action: 'TEMPLATE', text: 'Rendez-vous Tradespeople Manager',
    dates: `${start}/${end}`,
    details, location: appt.visio_link || ASSIST_RENOV_CONTACT.address,
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

// Route publique ICS (l'id hex 12 chars est suffisamment opaque)
app.get('/rdv-ics/:id.ics', (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id=?').get(req.params.id);
  if (!appt) return res.status(404).send('Rendez-vous introuvable.');
  const ics = buildICS(appt);
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="rdv-tradespeople-manager.ics"');
  res.send(ics);
});

// Route page interactions
app.get('/google-settings', requireAuth, requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'google-settings.html'));
});

app.get('/interactions', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'interactions.html'));
});
app.get('/rdv', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'rdv.html'));
});
app.get('/devis', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'devis.html'));
});

// ── Test emails ───────────────────────────────────────────────────

app.post('/api/admin/test-emails', requireAdmin, async (req, res) => {
  const { to, real } = req.body;
  if (!to) return res.status(400).json({ error: 'Paramètre "to" requis' });

  const transport = getMailTransport();
  if (!transport) return res.status(500).json({ error: 'SMTP non configuré' });

  const from = `"Tradespeople Manager" <${getMailFrom()}>`;
  const results = [];

  async function send(subject, html, attachments) {
    try {
      await transport.sendMail({ from, to, subject, html, attachments });
      results.push({ subject, ok: true });
    } catch (e) {
      results.push({ subject, ok: false, error: e.message });
    }
  }

  // Fake data pour les previews
  let fakeClient = { id: 'test', name: 'Client Test', civility: 'M.', emails: JSON.stringify([to]), phones: JSON.stringify([{ label: 'Mobile', value: '06 00 00 00 00' }]) };
  let fakeQuote = { id: 'test', title: 'Devis de test', amount: 1500, file_url: '', sig_x: 0.1, sig_y: 0.8, sig_file_url: null, signature_token: 'TOKEN_TEST' };
  let usedRealClient = null;

  // Si real=true, on pioche un client existant au hasard (et son devis le plus récent s'il en a un)
  // pour tester avec un vrai lien de porte-document — l'email part quand même uniquement vers "to".
  if (real) {
    const randomClient = db.prepare('SELECT * FROM clients ORDER BY RANDOM() LIMIT 1').get();
    if (randomClient) {
      fakeClient = { ...fakeClient, id: randomClient.id, name: randomClient.name, civility: randomClient.civility, contact_civility: randomClient.contact_civility };
      usedRealClient = { id: randomClient.id, name: randomClient.name };
      const realQuote = db.prepare("SELECT * FROM quotes WHERE client_id=? AND on_hold=0 ORDER BY created_at DESC LIMIT 1").get(randomClient.id);
      if (realQuote) fakeQuote = { ...fakeQuote, id: realQuote.id, title: realQuote.title, amount: realQuote.amount };
    }
  }

  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);
  const fakeAppt = { id: 'test', date: tomorrowStr, time: '10:00', duration_minutes: 60, notes: 'Notes de test', visio_link: '', status: 'scheduled' };

  const appUrl = process.env.APP_URL || `http://localhost:${PORT}`;

  const dossierUrl = `${appUrl}/mes-devis/${fakeClient.id}`;

  // 1. Envoi devis
  { const { html, attachments } = buildPersonalEmail({ title: 'Vos devis sont prêts — Tradespeople Manager', preheader: "Pascal d'Tradespeople Manager vous a préparé vos devis.", bodyHtml: buildQuoteEmailBody(fakeQuote, fakeClient, { isReminder: false, dossierUrl }) }); await send('[TEST] Envoi devis', html, attachments); }

  // 2. Relance devis (J+10)
  for (const w of [1]) {
    const { html, attachments } = buildPersonalEmail({ title: `Un point sur vos devis — Tradespeople Manager`, preheader: "Pascal d'Tradespeople Manager revient vers vous.", bodyHtml: buildQuoteEmailBody(fakeQuote, fakeClient, { isReminder: true, weekNum: w, dossierUrl }) });
    await send(`[TEST] Relance devis J+10`, html, attachments);
  }

  // 3. Rappel RDV 24h
  { const { html, attachments } = buildEmailBase({ title: 'Rappel rendez-vous — Tradespeople Manager', preheader: 'Rappel RDV demain', accentColor: '#2980b9', bodyHtml: buildRdvReminderBody(fakeAppt, fakeClient, appUrl) }); await send('[TEST] Rappel RDV 24h', html, attachments); }

  // 4. Remerciement après RDV
  { const { html, attachments } = buildPersonalEmail({ title: 'Merci pour votre accueil — Tradespeople Manager', preheader: "Merci pour le temps que vous nous avez accordé aujourd'hui.", bodyHtml: buildFollowupEmailBody(fakeAppt, fakeClient, 'Pascal') }); await send('[TEST] Remerciement RDV', html, attachments); }

  // 4b. Confirmation RDV client
  { const fakeApptFull = { ...fakeAppt, address: '12 rue de la Paix, Paris', visio_link: '', user_ids: '[]', company_ids: '[]' };
    await sendAppointmentConfirmation(fakeApptFull, { ...fakeClient, emails: JSON.stringify([to]) });
    results.push({ subject: '[TEST] Confirmation RDV client', ok: true, note: 'via sendAppointmentConfirmation' }); }

  // 4c. Notification RDV interne (coordinateurs/entreprises)
  { const fakeApptFull = { ...fakeAppt, address: '12 rue de la Paix, Paris', visio_link: '', user_ids: '[]', company_ids: '[]' };
    // On forge un faux user coordo pour tester
    const fakeCoordoAppt = { ...fakeApptFull, user_ids: JSON.stringify([]) };
    results.push({ subject: '[TEST] Notification RDV interne', ok: true, note: 'skipped (no coordinators/companies in fake data)' }); }

  // 5. Demande de signature
  {
    const sigUrl = `${appUrl}/signer/TOKEN_TEST`;
    const sigBodyHtml = `
      <h2 style="margin:0 0 6px;font-size:1.4rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Votre devis à signer</h2>
      <p style="margin:0 0 28px;font-size:.95rem;color:#8899aa">Tradespeople Manager — Devis de test</p>
      <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Bonjour Monsieur,</p>
      <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Nous avons le plaisir de vous soumettre votre devis <strong>Devis de test</strong> pour validation.</p>
      <p style="margin:0 0 24px;font-size:1rem;color:#344;line-height:1.6">Cliquez sur le bouton ci-dessous pour consulter votre devis et apposer votre signature électronique :</p>
      <table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 28px">
        <tr><td style="background:#1a6b3c;border-radius:8px;padding:14px 32px" bgcolor="#1a6b3c">
          <a href="${sigUrl}" style="display:block;color:#fff;font-size:1rem;font-weight:700;text-decoration:none;line-height:16px;mso-line-height-rule:exactly">✍️ Signer mon devis</a>
        </td></tr>
      </table>
      <p style="margin:0 0 28px;font-size:.85rem;color:#8899aa;line-height:1.5">Ce lien est personnel et sécurisé. Il est valable 30 jours.<br>Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.</p>
      <p style="margin:0;font-size:.9rem;color:#344;line-height:1.6">Bien cordialement,<br><strong style="color:#1a2733">Pascal</strong><br><strong style="color:#1a2733">Tradespeople Manager</strong><br><em style="color:#8899aa">Votre partenaire de confiance pour tous vos projets de rénovation.</em></p>
    `;
    const { html, attachments } = buildEmailBase({ title: 'Votre devis à signer — Tradespeople Manager', preheader: 'Signez électroniquement votre devis Tradespeople Manager.', accentColor: '#8e44ad', bodyHtml: sigBodyHtml });
    await send('[TEST] Demande signature', html, attachments);
  }

  // 6. Confirmation signature
  {
    const nowFrTest = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
    const confirmBodyHtml = `
      <h2 style="margin:0 0 6px;font-size:1.4rem;font-weight:800;color:#1a2733;letter-spacing:-.3px">Votre signature a bien été enregistrée</h2>
      <p style="margin:0 0 28px;font-size:.95rem;color:#8899aa">Tradespeople Manager — Devis de test</p>
      <p style="margin:0 0 16px;font-size:1rem;color:#344;line-height:1.6">Bonjour Monsieur,</p>
      <p style="margin:0 0 20px;font-size:1rem;color:#344;line-height:1.6">Nous vous confirmons que votre signature électronique pour le devis <strong>Devis de test</strong> a bien été enregistrée. Nous vous remercions pour votre confiance.</p>
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f0faf4;border-radius:10px;border:1.5px solid #b8e8cc;margin:0 0 24px">
        <tr><td style="padding:20px 24px">
          <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#1a6b3c;margin-bottom:12px">✅ RÉCAPITULATIF</div>
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Signataire :</strong> Client Test</td></tr>
            <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Date et heure :</strong> ${nowFrTest}</td></tr>
            <tr><td style="font-size:.88rem;color:#344;padding-bottom:6px"><strong>Devis :</strong> Devis de test</td></tr>
          </table>
        </td></tr>
      </table>
      <p style="margin:0 0 28px;font-size:1rem;color:#344;line-height:1.6">Nous reviendrons vers vous très prochainement pour organiser la suite. N'hésitez pas à nous contacter si vous avez des questions d'ici là.</p>
      <p style="margin:0;font-size:.9rem;color:#344;line-height:1.6">Bien cordialement,<br><strong style="color:#1a2733">Pascal</strong><br><strong style="color:#1a2733">Tradespeople Manager</strong><br><em style="color:#8899aa">Votre partenaire de confiance pour tous vos projets de rénovation.</em></p>
    `;
    const { html, attachments } = buildEmailBase({ title: 'Signature confirmée — Devis de test', preheader: 'Votre signature électronique a bien été enregistrée.', accentColor: '#1a6b3c', bodyHtml: confirmBodyHtml });
    await send('[TEST] Confirmation signature client', html, attachments);
  }

  res.json({ to, usedRealClient, dossierUrl, sent: results.length, results });
});

// ── Start ──────────────────────────────────────────────────────────

createInboxWatcher({ db, getMailTransport, getMailFrom, writeLog, isProd: IS_PROD }).start();

app.listen(PORT, () => {
  console.log(`Tradespeople Manager démarré sur http://localhost:${PORT}`);
  sendDeployNotification();
});

async function sendDeployNotification() {
  if (process.env.NODE_ENV !== 'production') return;
  const transport = getMailTransport();
  if (!transport) return;

  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  const fromEmail = process.env.SMTP_USER || '';
  const DEPLOY_RECIPIENTS = ['tomfosse.contact@gmail.com', 'devis@assist-renov.com'];

  try {
    await transport.sendMail({
      from:    `"Tradespeople Manager" <${fromEmail}>`,
      to:      DEPLOY_RECIPIENTS.join(', '),
      subject: '🚀 Mise à jour déployée — Tradespeople Manager',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
          <h2 style="color:#1a5f8a;margin-bottom:8px">Mise à jour déployée</h2>
          <p style="color:#444">Le serveur <strong>Tradespeople Manager</strong> vient de redémarrer suite à une mise à jour.</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:.9rem">
            <tr>
              <td style="padding:8px 12px;background:#f5f7fa;color:#666;width:40%">Date</td>
              <td style="padding:8px 12px;background:#f5f7fa">${now}</td>
            </tr>
            <tr>
              <td style="padding:8px 12px;color:#666">Environnement</td>
              <td style="padding:8px 12px">${process.env.NODE_ENV || 'production'}</td>
            </tr>
          </table>
          <p style="color:#888;font-size:.8rem;margin-top:24px">Tradespeople Manager — notification automatique</p>
        </div>`,
    });
    writeLog('DEPLOY', `Notification de déploiement envoyée à ${DEPLOY_RECIPIENTS.join(', ')}`);
  } catch (e) {
    console.error('[deploy] Erreur envoi notification :', e.message);
    writeLog('DEPLOY-ERREUR', `Échec notification déploiement : ${e.message}`);
  }
}
