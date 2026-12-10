// ── Dates au format français ──────────────────────────────────────
// Accepte "2026-12-15" ou un ISO complet "2026-12-15T09:30:00.000Z".
// Une date seule n'est jamais décalée par le fuseau ; un ISO complet est affiché à l'heure de Paris.

function frDate(value) {
  if (!value) return '';
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
  const d = new Date(s);
  if (isNaN(d)) return s;
  return d.toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
}

function frDateTime(value) {
  if (!value) return '';
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return frDate(s);
  const d = new Date(s);
  if (isNaN(d)) return s;
  const time = d.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });
  return `${frDate(s)} à ${time}`;
}

function frDateRange(start, end) {
  if (!start && !end) return '';
  return `du ${frDate(start) || '?'} au ${frDate(end) || '?'}`;
}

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

// ── Phone field with name label ───────────────────────────────────

function buildPhonesField(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;

  function addRow(entry) {
    entry = entry || {};
    const val   = typeof entry === 'string' ? entry : (entry.value || '');
    const lbl   = typeof entry === 'string' ? '' : (entry.label || '');
    const row = document.createElement('div');
    row.className = 'contact-row';
    row.style.cssText = 'display:flex;gap:6px;margin-bottom:6px;align-items:center';

    const nameInp = document.createElement('input');
    nameInp.type = 'text';
    nameInp.value = lbl;
    nameInp.placeholder = 'Nom Prénom';
    nameInp.style.cssText = 'width:140px;flex-shrink:0;border:1px solid var(--border);border-radius:var(--radius);padding:7px 10px;font-size:.88rem';

    const telInp = document.createElement('input');
    telInp.type = 'tel';
    telInp.value = val;
    telInp.placeholder = '06 00 00 00 00';
    telInp.style.cssText = 'flex:1;min-width:0;border:1px solid var(--border);border-radius:var(--radius);padding:7px 10px;font-size:.88rem';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.title = 'Supprimer';
    btn.style.cssText = 'padding:0 10px;border:1px solid var(--border);border-radius:var(--radius);background:#fff;cursor:pointer;font-size:1.1rem;color:var(--muted)';
    btn.onclick = () => { if (container.querySelectorAll('.contact-row').length > 1) row.remove(); else { nameInp.value = ''; telInp.value = ''; } };

    row.appendChild(nameInp);
    row.appendChild(telInp);
    row.appendChild(btn);
    container.appendChild(row);
  }

  container._addRow = addRow;
  container._getValues = () => [...container.querySelectorAll('.contact-row')].map(row => {
    const inputs = row.querySelectorAll('input');
    const label = inputs[0] ? inputs[0].value.trim() : '';
    const value = inputs[1] ? inputs[1].value.trim() : '';
    return value ? { label, value } : null;
  }).filter(Boolean);
  container._setValues = (arr) => {
    container.innerHTML = '';
    const vals = (arr && arr.length) ? arr : [{}];
    vals.forEach(v => addRow(v));
  };
  // Helper to extract plain strings for backwards compat display
  container._getPhoneStrings = () => container._getValues().map(e => e.value);

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.textContent = '+ Ajouter un téléphone';
  addBtn.style.cssText = 'margin-top:4px;font-size:.8rem;color:var(--accent);background:none;border:none;cursor:pointer;padding:0';
  addBtn.onclick = () => addRow({});
  container.after(addBtn);

  addRow({});
}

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

// ── Global search ─────────────────────────────────────────────────

(function() {
  var TYPE_ICONS = { client: { icon: '👤', bg: '#dbeafe' }, company: { icon: '🏢', bg: '#fef9c3' }, quote: { icon: '📄', bg: '#dcfce7' }, rdv: { icon: '📅', bg: '#fde8c8' }, chantier: { icon: '🔨', bg: '#f3e8ff' } };
  var searchTimer = null;
  var activeIndex = -1;

  function initSearch() {
    var nav = document.querySelector('nav');
    if (!nav) return;

    var wrapper = document.createElement('div');
    wrapper.className = 'nav-search';
    wrapper.innerHTML = '<span class="nav-search-icon">🔍</span><input type="search" placeholder="Rechercher…" id="globalSearchInput" autocomplete="off"><div class="nav-search-results" id="globalSearchResults"></div>';

    // Always append last so auth.js items (Interactions, Admin) appear before search
    nav.appendChild(wrapper);

    var input = document.getElementById('globalSearchInput');
    var dropdown = document.getElementById('globalSearchResults');

    input.addEventListener('input', function() {
      clearTimeout(searchTimer);
      var q = input.value.trim();
      if (q.length < 2) { dropdown.innerHTML = ''; dropdown.classList.remove('open'); activeIndex = -1; return; }
      searchTimer = setTimeout(function() { doSearch(q); }, 200);
    });

    input.addEventListener('keydown', function(e) {
      var items = dropdown.querySelectorAll('.nav-search-result');
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIndex = Math.min(activeIndex + 1, items.length - 1); highlightItem(items); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); activeIndex = Math.max(activeIndex - 1, -1); highlightItem(items); }
      else if (e.key === 'Enter') { if (activeIndex >= 0 && items[activeIndex]) { items[activeIndex].click(); } }
      else if (e.key === 'Escape') { dropdown.classList.remove('open'); input.blur(); }
    });

    document.addEventListener('click', function(e) {
      if (!wrapper.contains(e.target)) { dropdown.classList.remove('open'); activeIndex = -1; }
    });
  }

  function highlightItem(items) {
    for (var i = 0; i < items.length; i++) items[i].style.background = i === activeIndex ? 'var(--bg)' : '';
  }

  function doSearch(q) {
    fetch('/api/search?q=' + encodeURIComponent(q))
      .then(function(r) { return r.json(); })
      .then(function(results) {
        var dropdown = document.getElementById('globalSearchResults');
        activeIndex = -1;
        if (!results.length) {
          dropdown.innerHTML = '<div class="nav-search-empty">Aucun résultat pour « ' + q.replace(/</g,'&lt;') + ' »</div>';
        } else {
          var html = '';
          for (var i = 0; i < results.length; i++) {
            var r = results[i];
            var ti = TYPE_ICONS[r.type] || { icon: '•', bg: '#eee' };
            html += '<a class="nav-search-result" href="' + r.url + '">'
              + '<div class="nav-search-result-icon" style="background:' + ti.bg + '">' + ti.icon + '</div>'
              + '<div class="nav-search-result-text"><strong>' + r.label.replace(/</g,'&lt;') + '</strong><span>' + r.sub.replace(/</g,'&lt;') + '</span></div>'
              + '</a>';
          }
          dropdown.innerHTML = html;
        }
        dropdown.classList.add('open');
      })
      .catch(function() {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSearch);
  else initSearch();
})();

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
