// ── API client ────────────────────────────────────────────────────

const API = {
  async get(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
  async post(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const e = await r.json(); throw new Error(e.error || 'Erreur serveur'); }
    return r.json();
  },
  async put(path, body) {
    const r = await fetch(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const e = await r.json(); throw new Error(e.error || 'Erreur serveur'); }
    return r.json();
  },
  async patch(path, body) {
    const r = await fetch(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const e = await r.json(); throw new Error(e.error || 'Erreur serveur'); }
    return r.json();
  },
  async del(path) {
    const r = await fetch(path, { method: 'DELETE' });
    if (!r.ok) { const e = await r.json(); throw new Error(e.error || 'Erreur serveur'); }
    return r.json();
  },
};

const DB = {
  getCompanies:  () => API.get('/api/companies'),
  saveCompany:   (c) => c.id ? API.put(`/api/companies/${c.id}`, c) : API.post('/api/companies', c),
  deleteCompany: (id) => API.del(`/api/companies/${id}`),

  getClients:   () => API.get('/api/clients'),
  saveClient:   (c) => c.id ? API.put(`/api/clients/${c.id}`, c) : API.post('/api/clients', c),
  deleteClient: (id) => API.del(`/api/clients/${id}`),

  getItems:        () => API.get('/api/items'),
  saveItem:        (i) => i.id ? API.put(`/api/items/${i.id}`, i) : API.post('/api/items', i),
  updateItemStatus:(id, status) => API.patch(`/api/items/${id}/status`, { status }),
  deleteItem:      (id) => API.del(`/api/items/${id}`),

  getUsers:   () => API.get('/api/users'),
  createUser: (u) => API.post('/api/users', u),
  updateUser: (id, u) => API.put(`/api/users/${id}`, u),
  deleteUser: (id) => API.del(`/api/users/${id}`),

  getMe: () => API.get('/api/me'),

  getHistory:  (clientId) => API.get(`/api/history/${clientId}`),
  addHistory:  (entry) => API.post('/api/history', entry),
  deleteHistory: (id) => API.del(`/api/history/${id}`),
  extendItem:  (id, data) => API.post(`/api/items/${id}/extend`, data),
  updateItemColor: (id, color) => API.patch(`/api/items/${id}/color`, { color }),
};

// ── Rôle courant (chargé par auth.js) ────────────────────────────
window._userRole = null;

// ── Multi-contacts helper ─────────────────────────────────────────

function buildContactsField(containerId, label, type = 'text') {
  const container = document.getElementById(containerId);
  if (!container) return;

  function addRow(value = '') {
    const row = document.createElement('div');
    row.className = 'contact-row';
    row.style.cssText = 'display:flex;gap:6px;margin-bottom:6px';
    const inp = document.createElement('input');
    inp.type = type === 'email' ? 'email' : (type === 'tel' ? 'tel' : 'text');
    inp.value = value;
    inp.placeholder = type === 'email' ? 'email@exemple.com' : '06 00 00 00 00';
    inp.style.cssText = 'flex:1;min-width:0;border:1px solid var(--border);border-radius:var(--radius);padding:8px 10px;font-size:.9rem';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.title = 'Supprimer';
    btn.style.cssText = 'padding:0 10px;border:1px solid var(--border);border-radius:var(--radius);background:#fff;cursor:pointer;font-size:1.1rem;color:var(--muted)';
    btn.onclick = () => { if (container.querySelectorAll('.contact-row').length > 1) row.remove(); else inp.value = ''; };
    row.appendChild(inp);
    row.appendChild(btn);
    container.appendChild(row);
    return inp;
  }

  container._addRow = addRow;
  container._getValues = () =>
    [...container.querySelectorAll('.contact-row input')].map(i => i.value.trim()).filter(Boolean);
  container._setValues = (arr) => {
    container.innerHTML = '';
    const vals = (arr && arr.length) ? arr : [''];
    vals.forEach(v => addRow(v));
  };

  // Bouton "ajouter"
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.textContent = `+ Ajouter ${label}`;
  addBtn.style.cssText = 'margin-top:4px;font-size:.8rem;color:var(--accent);background:none;border:none;cursor:pointer;padding:0';
  addBtn.onclick = () => { addRow(); };
  container.after(addBtn);

  addRow();
}

// ── Date helpers ──────────────────────────────────────────────────

function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

function isWeekend(year, month, day) {
  const d = new Date(year, month, day).getDay();
  return d === 0 || d === 6;
}

function toYMD(date) {
  return date.toISOString().slice(0, 10);
}

function parseYMD(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatRevenue(n) {
  if (!n) return '';
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n);
}

// ── Nav active state ──────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  const page = location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('nav a').forEach(a => {
    const href = a.getAttribute('href').split('/').pop();
    if (href === page) a.classList.add('active');
  });
});
