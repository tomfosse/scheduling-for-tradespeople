// Vérifie la session au chargement de chaque page protégée
(async function checkAuth() {
  const r = await fetch('/api/me');
  if (r.status === 503) { location.replace('/maintenance'); return; }
  if (!r.ok) { location.replace('/login'); return; }
  const { username, isAdmin, role, company_id } = await r.json();

  window._userRole         = role || (isAdmin ? 'admin' : 'modifier');
  window._artisanCompanyId = company_id || null;

  // Rediriger les lecteurs, artisans et planneurs hors des pages non autorisées
  const VIEWER_ALLOWED   = ['', 'index.html'];
  const ARTISAN_ALLOWED  = ['', 'index.html'];
  const PLANNEUR_ALLOWED = ['', 'index.html', 'add-item', 'interactions', 'rdv', 'devis'];
  if (window._userRole === 'viewer') {
    const page = location.pathname.replace(/^\//, '') || 'index.html';
    if (!VIEWER_ALLOWED.includes(page)) { location.replace('/'); return; }
  }
  if (window._userRole === 'artisan') {
    const page = location.pathname.replace(/^\//, '') || 'index.html';
    if (!ARTISAN_ALLOWED.includes(page)) { location.replace('/'); return; }
  }
  if (window._userRole === 'planneur') {
    const page = location.pathname.replace(/^\//, '') || 'index.html';
    if (!PLANNEUR_ALLOWED.includes(page)) { location.replace('/'); return; }
  }

  function injectNav() {
    const nav = document.querySelector('nav');
    if (!nav) return;

    // ── Active link highlight ──
    const curPath = location.pathname;
    nav.querySelectorAll('a[href]').forEach(a => {
      if (a.getAttribute('href') === curPath || (curPath === '/' && a.getAttribute('href') === '/')) {
        a.classList.add('active');
      }
    });

    // ── Burger mobile ──
    const burger = document.createElement('button');
    burger.className = 'nav-burger';
    burger.setAttribute('aria-label', 'Menu');
    burger.innerHTML = '<span></span><span></span><span></span>';
    burger.onclick = () => nav.classList.toggle('nav-open');
    nav.appendChild(burger);

    const isViewer   = window._userRole === 'viewer';
    const isArtisan  = window._userRole === 'artisan';
    const isPlanneur = window._userRole === 'planneur';

    // Masquer les liens non autorisés
    // Dropdown Interactions
    const isInteractionsPage = location.pathname === '/interactions';
    const interactionsWrapper = document.createElement('div');
    interactionsWrapper.className = 'nav-dropdown-wrapper';

    const interactionsToggle = document.createElement('button');
    interactionsToggle.className = 'nav-dropdown-toggle btn btn-ghost btn-sm';
    interactionsToggle.style.cssText = 'border-color:rgba(255,255,255,.25);color:rgba(255,255,255,.85);padding:6px 10px;gap:4px;display:inline-flex;align-items:center' + (isInteractionsPage ? ';background:rgba(255,255,255,.15)' : '');
    interactionsToggle.innerHTML = `Interactions <span style="font-size:.7rem;opacity:.7">▾</span>`;

    const interactionsDropdown = document.createElement('div');
    interactionsDropdown.className = 'nav-submenu';
    interactionsDropdown.style.cssText = 'display:none;position:absolute;top:calc(100% + 6px);left:0;background:#fff;border:1px solid #e0e0e0;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12);min-width:150px;z-index:999;overflow:hidden';

    [{ href: '/rdv', label: '📅 Rendez-vous' }, { href: '/devis', label: '📄 Devis' }].forEach(({ href, label }) => {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = label;
      a.style.cssText = 'display:block;padding:10px 16px;color:#333;text-decoration:none;font-size:.88rem;border-bottom:1px solid #f0f0f0';
      a.onmouseenter = () => { a.style.background = '#f8f8f8'; };
      a.onmouseleave = () => { a.style.background = ''; };
      interactionsDropdown.appendChild(a);
    });

    interactionsToggle.onclick = (e) => {
      e.stopPropagation();
      const open = interactionsDropdown.style.display === 'block';
      interactionsDropdown.style.display = open ? 'none' : 'block';
    };
    document.addEventListener('click', () => { interactionsDropdown.style.display = 'none'; });

    interactionsWrapper.appendChild(interactionsToggle);
    interactionsWrapper.appendChild(interactionsDropdown);

    const addItemLink = nav.querySelector('a[href="/add-item"]');
    if (addItemLink) addItemLink.remove();

    // Insert before search bar if present, otherwise append
    const searchEl = nav.querySelector('.nav-search');
    if (searchEl) nav.insertBefore(interactionsWrapper, searchEl);
    else nav.appendChild(interactionsWrapper);

    if (isViewer || isArtisan) {
      nav.querySelectorAll('a[href="/societes"], a[href="/clients"], a[href="/add-item"], a[href="/interactions"]').forEach(a => a.remove());
      interactionsWrapper.remove();
    }
    if (isPlanneur) {
      nav.querySelectorAll('a[href="/societes"], a[href="/clients"]').forEach(a => a.remove());
    }

    if (isAdmin) {
      const curPath = location.pathname;
      const adminPages = ['/users', '/logs', '/email-previews', '/backups', '/google-settings'];
      const isAdminPage = adminPages.some(p => curPath === p);

      const adminItems = [
        { href: '/users',           label: 'Utilisateurs' },
        { href: '/logs',            label: 'Journaux' },
        { href: '/email-previews',  label: 'Prévisus mail' },
        { href: '/backups',         label: 'Backups' },
        { href: '/google-settings', label: 'Google Agenda' },
      ];

      // Dropdown wrapper
      const wrapper = document.createElement('div');
      wrapper.className = 'nav-dropdown-wrapper';

      const toggle = document.createElement('button');
      toggle.className = 'nav-dropdown-toggle btn btn-ghost btn-sm';
      toggle.style.cssText = 'border-color:rgba(255,255,255,.25);color:rgba(255,255,255,.85);padding:6px 10px;gap:4px;display:inline-flex;align-items:center';
      toggle.innerHTML = `Admin <span style="font-size:.7rem;opacity:.7">▾</span>`;
      if (isAdminPage) toggle.style.background = 'rgba(255,255,255,.15)';

      const dropdown = document.createElement('div');
      dropdown.className = 'nav-submenu';
      dropdown.style.cssText = 'display:none;position:absolute;top:calc(100% + 6px);right:0;background:#fff;border:1px solid #e0e0e0;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12);min-width:160px;z-index:999;overflow:hidden';

      adminItems.forEach(({ href, label }) => {
        const a = document.createElement('a');
        a.href = href;
        a.textContent = label;
        a.style.cssText = 'display:block;padding:10px 16px;color:#333;text-decoration:none;font-size:.88rem;border-bottom:1px solid #f0f0f0';
        if (curPath === href) a.style.cssText += ';background:#f5f5f5;font-weight:600';
        a.onmouseenter = () => { if (curPath !== href) a.style.background = '#f8f8f8'; };
        a.onmouseleave = () => { if (curPath !== href) a.style.background = ''; };
        dropdown.appendChild(a);
      });

      // Maintenance toggle inside dropdown
      const maintRow = document.createElement('div');
      maintRow.style.cssText = 'padding:10px 16px;font-size:.88rem;color:#333;cursor:pointer;display:flex;align-items:center;justify-content:space-between';
      maintRow.onmouseenter = () => maintRow.style.background = '#f8f8f8';
      maintRow.onmouseleave = () => maintRow.style.background = '';
      async function refreshMaint() {
        const s = await fetch('/api/maintenance').then(r => r.json()).catch(() => ({ enabled: false }));
        maintRow.innerHTML = `<span>Maintenance</span><span style="font-size:.75rem;padding:2px 7px;border-radius:10px;background:${s.enabled ? '#fdecea' : '#eee'};color:${s.enabled ? '#c0392b' : '#666'}">${s.enabled ? 'ON' : 'OFF'}</span>`;
      }
      maintRow.onclick = async () => {
        const s = await fetch('/api/maintenance').then(r => r.json());
        const next = !s.enabled;
        if (!confirm(next ? 'Activer le mode maintenance ?' : 'Désactiver le mode maintenance ?')) return;
        await fetch('/api/maintenance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
        refreshMaint();
      };
      refreshMaint();
      dropdown.appendChild(maintRow);

      toggle.onclick = (e) => {
        e.stopPropagation();
        const open = dropdown.style.display === 'block';
        dropdown.style.display = open ? 'none' : 'block';
      };
      document.addEventListener('click', () => { dropdown.style.display = 'none'; });

      wrapper.appendChild(toggle);
      wrapper.appendChild(dropdown);
      const searchEl2 = nav.querySelector('.nav-search');
      if (searchEl2) nav.insertBefore(wrapper, searchEl2);
      else nav.appendChild(wrapper);
    }

    // Divider before user — goes after search
    const divider2 = document.createElement('div');
    divider2.className = 'nav-divider';

    // User avatar dropdown (appended at end, after search)
    const userWrapper = document.createElement('div');
    userWrapper.style.cssText = 'position:relative;display:inline-flex;align-items:center;margin-left:8px';

    const initials = username.slice(0,2).toUpperCase();
    const userToggle = document.createElement('button');
    userToggle.style.cssText = 'display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.15);border:1.5px solid rgba(255,255,255,.2);border-radius:20px;padding:4px 12px 4px 4px;cursor:pointer;color:#fff;font-size:.85rem;transition:background .15s';
    userToggle.innerHTML = '<span style="width:26px;height:26px;border-radius:50%;background:rgba(255,255,255,.25);display:inline-flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:700;flex-shrink:0">' + initials + '</span><span>' + username + '</span><span style="font-size:.65rem;opacity:.7">▾</span>';
    userToggle.onmouseenter = () => { userToggle.style.background = 'rgba(255,255,255,.25)'; };
    userToggle.onmouseleave = () => { userToggle.style.background = 'rgba(255,255,255,.15)'; };

    const userDropdown = document.createElement('div');
    userDropdown.style.cssText = 'display:none;position:absolute;top:calc(100% + 8px);right:0;background:#fff;border:1px solid #e0e0e0;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.14);min-width:170px;z-index:999;overflow:hidden';

    const pwdItem = document.createElement('button');
    pwdItem.style.cssText = 'display:flex;align-items:center;gap:8px;width:100%;padding:11px 16px;background:none;border:none;border-bottom:1px solid #f0f0f0;cursor:pointer;font-size:.88rem;color:#333;text-align:left';
    pwdItem.innerHTML = '<span>🔑</span> Changer le mot de passe';
    pwdItem.onmouseenter = () => { pwdItem.style.background = '#f8f8f8'; };
    pwdItem.onmouseleave = () => { pwdItem.style.background = ''; };
    pwdItem.onclick = () => { userDropdown.style.display = 'none'; openChangePassword(); };

    const logoutItem = document.createElement('button');
    logoutItem.style.cssText = 'display:flex;align-items:center;gap:8px;width:100%;padding:11px 16px;background:none;border:none;cursor:pointer;font-size:.88rem;color:#e74c3c;text-align:left';
    logoutItem.innerHTML = '<span>↩</span> Déconnexion';
    logoutItem.onmouseenter = () => { logoutItem.style.background = '#fff5f5'; };
    logoutItem.onmouseleave = () => { logoutItem.style.background = ''; };
    logoutItem.onclick = async () => {
      await fetch('/api/logout', { method: 'POST' });
      location.replace('/login');
    };

    userDropdown.appendChild(pwdItem);
    userDropdown.appendChild(logoutItem);

    userToggle.onclick = (e) => {
      e.stopPropagation();
      userDropdown.style.display = userDropdown.style.display === 'block' ? 'none' : 'block';
    };
    document.addEventListener('click', () => { userDropdown.style.display = 'none'; });

    userWrapper.appendChild(userToggle);
    userWrapper.appendChild(userDropdown);
    nav.appendChild(userWrapper);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectNav);
  } else {
    injectNav();
  }
})();

// ── Modal changement de mot de passe ─────────────────────────────

function openChangePassword() {
  let modal = document.getElementById('_pwdModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = '_pwdModal';
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <div class="modal" style="max-width:360px">
        <h3>Changer le mot de passe</h3>
        <div class="alert" id="_pwdAlert"></div>
        <div class="form-grid single" style="margin-top:12px">
          <div class="field">
            <label>Mot de passe actuel</label>
            <input type="password" id="_pwdCurrent" autocomplete="current-password">
          </div>
          <div class="field">
            <label>Nouveau mot de passe</label>
            <input type="password" id="_pwdNew" autocomplete="new-password">
          </div>
          <div class="field">
            <label>Confirmer</label>
            <input type="password" id="_pwdConfirm" autocomplete="new-password">
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-success" id="_pwdSave">Enregistrer</button>
          <button class="btn btn-ghost" id="_pwdClose">Annuler</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('open'); });
    document.getElementById('_pwdClose').onclick = () => modal.classList.remove('open');
    document.getElementById('_pwdSave').onclick  = savePassword;
  }
  document.getElementById('_pwdCurrent').value = '';
  document.getElementById('_pwdNew').value      = '';
  document.getElementById('_pwdConfirm').value  = '';
  document.getElementById('_pwdAlert').className = 'alert';
  modal.classList.add('open');
}

async function savePassword() {
  const current = document.getElementById('_pwdCurrent').value;
  const next    = document.getElementById('_pwdNew').value;
  const confirm = document.getElementById('_pwdConfirm').value;
  const alert   = document.getElementById('_pwdAlert');

  function showPwdAlert(msg, type='error') {
    alert.textContent = msg;
    alert.className = `alert alert-${type} show`;
  }

  if (next !== confirm) return showPwdAlert('Les mots de passe ne correspondent pas.');
  if (next.length < 6)  return showPwdAlert('Minimum 6 caractères.');

  try {
    const r = await fetch('/api/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error);
    showPwdAlert('Mot de passe changé avec succès.', 'success');
    setTimeout(() => document.getElementById('_pwdModal').classList.remove('open'), 1500);
  } catch(e) { showPwdAlert(e.message); }
}
