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
  const PLANNEUR_ALLOWED = ['', 'index.html', 'add-item', 'interactions'];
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
    // Ajouter le lien Interactions (visible par tous sauf viewers et artisans)
    const linkInteractions = document.createElement('a');
    linkInteractions.href = '/interactions';
    linkInteractions.textContent = 'Interactions';
    const page = location.pathname.replace(/^\//, '') || 'index.html';
    if (page === 'interactions') linkInteractions.classList.add('active');
    // Insérer après le lien Clients ou avant + Élément
    const addItemLink = nav.querySelector('a[href="/add-item"]');
    if (addItemLink) nav.insertBefore(linkInteractions, addItemLink);
    else nav.appendChild(linkInteractions);

    if (isViewer || isArtisan) {
      nav.querySelectorAll('a[href="/societes"], a[href="/clients"], a[href="/add-item"], a[href="/interactions"]').forEach(a => a.remove());
    }
    if (isPlanneur) {
      nav.querySelectorAll('a[href="/societes"], a[href="/clients"]').forEach(a => a.remove());
    }

    if (isAdmin) {
      const page = location.pathname.split('/').pop();

      const linkUsers = document.createElement('a');
      linkUsers.href = '/users';
      linkUsers.textContent = 'Utilisateurs';
      if (page === 'users') linkUsers.classList.add('active');
      nav.appendChild(linkUsers);

      const linkLogs = document.createElement('a');
      linkLogs.href = '/logs';
      linkLogs.textContent = 'Journaux';
      if (location.pathname === '/logs') linkLogs.classList.add('active');
      nav.appendChild(linkLogs);

      const linkPreviews = document.createElement('a');
      linkPreviews.href = '/email-previews';
      linkPreviews.textContent = 'Prévisus mail';
      if (location.pathname === '/email-previews') linkPreviews.classList.add('active');
      nav.appendChild(linkPreviews);

      const linkBackups = document.createElement('a');
      linkBackups.href = '/backups';
      linkBackups.textContent = 'Backups';
      if (location.pathname === '/backups') linkBackups.classList.add('active');
      nav.appendChild(linkBackups);

      const btnMaint = document.createElement('button');
      btnMaint.id = '_maintBtn';
      btnMaint.className = 'btn btn-ghost btn-sm';
      btnMaint.style.cssText = 'margin-left:4px;border-color:rgba(255,255,255,.3);color:rgba(255,255,255,.8)';
      btnMaint.title = 'Mode maintenance';
      async function refreshMaint() {
        const s = await fetch('/api/maintenance').then(r => r.json()).catch(() => ({ enabled: false }));
        btnMaint.textContent = s.enabled ? '🔧 Maintenance ON' : '🔧 Maintenance';
        btnMaint.style.background = s.enabled ? 'rgba(231,76,60,.5)' : '';
      }
      btnMaint.onclick = async () => {
        const s = await fetch('/api/maintenance').then(r => r.json());
        const next = !s.enabled;
        if (!confirm(next ? 'Activer le mode maintenance ? Les utilisateurs non-admin seront déconnectés.' : 'Désactiver le mode maintenance ?')) return;
        await fetch('/api/maintenance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
        refreshMaint();
      };
      refreshMaint();
      nav.appendChild(btnMaint);
    }

    const userEl = document.createElement('span');
    userEl.style.cssText = 'color:rgba(255,255,255,.6);font-size:.85rem;margin-left:8px';
    userEl.textContent = username;

    const btnPwd = document.createElement('button');
    btnPwd.textContent = '🔑';
    btnPwd.title = 'Changer le mot de passe';
    btnPwd.className = 'btn btn-ghost btn-sm';
    btnPwd.style.cssText = 'padding:6px 8px;margin-left:4px';
    btnPwd.onclick = openChangePassword;

    const btnLogout = document.createElement('button');
    btnLogout.textContent = 'Déconnexion';
    btnLogout.className = 'btn btn-ghost btn-sm';
    btnLogout.style.cssText = 'margin-left:4px';
    btnLogout.onclick = async () => {
      await fetch('/api/logout', { method: 'POST' });
      location.replace('/login');
    };

    nav.appendChild(userEl);
    nav.appendChild(btnPwd);
    nav.appendChild(btnLogout);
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
