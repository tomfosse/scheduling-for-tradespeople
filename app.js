// ── Storage helpers ──────────────────────────────────────────────
const KEY_COMPANIES = 'planner_companies';
const KEY_WORKERS   = 'planner_workers';
const KEY_ITEMS     = 'planner_items';

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)) || []; }
  catch { return []; }
}

function save(key, data) {
  localStorage.setItem(key, JSON.stringify(data));
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ── Public API ───────────────────────────────────────────────────
const DB = {
  // Companies
  getCompanies() { return load(KEY_COMPANIES); },
  saveCompany(c) {
    const list = load(KEY_COMPANIES);
    const idx  = list.findIndex(x => x.id === c.id);
    if (idx >= 0) list[idx] = c; else list.push(c);
    save(KEY_COMPANIES, list);
  },
  deleteCompany(id) {
    save(KEY_COMPANIES, load(KEY_COMPANIES).filter(c => c.id !== id));
    save(KEY_ITEMS, load(KEY_ITEMS).filter(i => i.companyId !== id));
  },

  // Workers
  getWorkers() { return load(KEY_WORKERS); },
  saveWorker(w) {
    const list = load(KEY_WORKERS);
    const idx  = list.findIndex(x => x.id === w.id);
    if (idx >= 0) list[idx] = w; else list.push(w);
    save(KEY_WORKERS, list);
  },
  deleteWorker(id) {
    save(KEY_WORKERS, load(KEY_WORKERS).filter(w => w.id !== id));
    save(KEY_ITEMS, load(KEY_ITEMS).filter(i => i.workerId !== id));
  },

  // Planning items
  getItems() { return load(KEY_ITEMS); },
  saveItem(item) {
    const list = load(KEY_ITEMS);
    const idx  = list.findIndex(x => x.id === item.id);
    if (idx >= 0) list[idx] = item; else list.push(item);
    save(KEY_ITEMS, list);
  },
  deleteItem(id) {
    save(KEY_ITEMS, load(KEY_ITEMS).filter(i => i.id !== id));
  },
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

// ── Seed demo data if empty ──────────────────────────────────────
(function seedDemo() {
  if (load(KEY_COMPANIES).length) return;

  const companies = [
    { id: uid(), name: 'XENO', address: '', color: '#2980b9', notes: '' },
    { id: uid(), name: 'Méta', address: '', color: '#8e44ad', notes: '' },
    { id: uid(), name: 'St Florina', address: '', color: '#16a085', notes: '' },
    { id: uid(), name: 'Bat QS', address: '', color: '#d35400', notes: '' },
  ];
  save(KEY_COMPANIES, companies);

  const workers = [
    { id: uid(), name: 'Tanguy', color: '#3498db' },
    { id: uid(), name: 'Tamimé', color: '#9b59b6' },
    { id: uid(), name: 'Nick', color: '#f1c40f' },
    { id: uid(), name: 'Ben', color: '#2ecc71' },
  ];
  save(KEY_WORKERS, workers);

  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-based

  function fmt(day) {
    return `${y}-${String(m+1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  }

  const items = [
    { id: uid(), companyId: companies[0].id, workerId: workers[0].id, start: fmt(1),  end: fmt(6),  notes: '' },
    { id: uid(), companyId: companies[0].id, workerId: workers[1].id, start: fmt(8),  end: fmt(12), notes: '' },
    { id: uid(), companyId: companies[1].id, workerId: workers[2].id, start: fmt(3),  end: fmt(7),  notes: '' },
    { id: uid(), companyId: companies[2].id, workerId: workers[3].id, start: fmt(5),  end: fmt(10), notes: '' },
    { id: uid(), companyId: companies[3].id, workerId: workers[0].id, start: fmt(9),  end: fmt(15), notes: '' },
  ];
  save(KEY_ITEMS, items);
})();
