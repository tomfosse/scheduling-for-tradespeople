// ── API client ───────────────────────────────────────────────────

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
  async del(path) {
    const r = await fetch(path, { method: 'DELETE' });
    if (!r.ok) { const e = await r.json(); throw new Error(e.error || 'Erreur serveur'); }
    return r.json();
  },
};

const DB = {
  getCompanies: () => API.get('/api/companies'),
  saveCompany:  (c) => c.id ? API.put(`/api/companies/${c.id}`, c) : API.post('/api/companies', c),
  deleteCompany:(id) => API.del(`/api/companies/${id}`),

  getClients:   () => API.get('/api/clients'),
  saveClient:   (c) => c.id ? API.put(`/api/clients/${c.id}`, c) : API.post('/api/clients', c),
  deleteClient: (id) => API.del(`/api/clients/${id}`),

  getItems:       () => API.get('/api/items'),
  saveItem:       (i) => i.id ? API.put(`/api/items/${i.id}`, i) : API.post('/api/items', i),
  updateItemStatus:(id, status) => {
    return fetch(`/api/items/${id}/status`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) })
      .then(r => r.json());
  },
  deleteItem:     (id) => API.del(`/api/items/${id}`),

  getUsers:     () => API.get('/api/users'),
  createUser:   (u) => API.post('/api/users', u),
  updateUser:   (id, u) => API.put(`/api/users/${id}`, u),
  deleteUser:   (id) => API.del(`/api/users/${id}`),
};

// ── Date helpers ─────────────────────────────────────────────────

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

// ── Nav active state ─────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  const page = location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('nav a').forEach(a => {
    const href = a.getAttribute('href').split('/').pop();
    if (href === page) a.classList.add('active');
  });
});
