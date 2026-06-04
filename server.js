const express = require('express');
const db      = require('./db');
const path    = require('path');
const crypto  = require('crypto');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function uid() {
  return crypto.randomBytes(6).toString('hex');
}

// ── Companies ────────────────────────────────────────────────────

app.get('/api/companies', (req, res) => {
  res.json(db.prepare('SELECT * FROM companies ORDER BY name').all());
});

app.post('/api/companies', (req, res) => {
  const { name, address = '', color = '#3498db', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO companies (id, name, address, color, notes) VALUES (?, ?, ?, ?, ?)')
    .run(id, name.trim(), address.trim(), color, notes.trim());
  res.status(201).json(db.prepare('SELECT * FROM companies WHERE id = ?').get(id));
});

app.put('/api/companies/:id', (req, res) => {
  const { name, address = '', color = '#3498db', notes = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE companies SET name=?, address=?, color=?, notes=? WHERE id=?')
    .run(name.trim(), address.trim(), color, notes.trim(), req.params.id);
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
  const { name, color = '#3498db' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const id = uid();
  db.prepare('INSERT INTO clients (id, name, color) VALUES (?, ?, ?)').run(id, name.trim(), color);
  res.status(201).json(db.prepare('SELECT * FROM clients WHERE id = ?').get(id));
});

app.put('/api/clients/:id', (req, res) => {
  const { name, color = '#3498db' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Le nom est requis.' });
  const info = db.prepare('UPDATE clients SET name=?, color=? WHERE id=?')
    .run(name.trim(), color, req.params.id);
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
  const { companyId, clientId, start, end, notes = '' } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  const id = uid();
  db.prepare('INSERT INTO items (id, company_id, client_id, start, end, notes) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, companyId, clientId, start, end, notes.trim());
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  res.status(201).json({ ...row, companyId: row.company_id, clientId: row.client_id });
});

app.put('/api/items/:id', (req, res) => {
  const { companyId, clientId, start, end, notes = '' } = req.body;
  if (!companyId || !clientId || !start || !end)
    return res.status(400).json({ error: 'companyId, clientId, start et end sont requis.' });
  if (end < start)
    return res.status(400).json({ error: 'La date de fin doit être après la date de début.' });
  const info = db.prepare('UPDATE items SET company_id=?, client_id=?, start=?, end=?, notes=? WHERE id=?')
    .run(companyId, clientId, start, end, notes.trim(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  res.json({ ...row, companyId: row.company_id, clientId: row.client_id });
});

app.delete('/api/items/:id', (req, res) => {
  const info = db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Élément introuvable.' });
  res.json({ ok: true });
});

// ── Start ────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Assist Pros Planning démarré sur http://localhost:${PORT}`);
});
