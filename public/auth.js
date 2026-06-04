// Vérifie la session au chargement de chaque page protégée
(async function checkAuth() {
  const r = await fetch('/api/me');
  if (!r.ok) { location.replace('/login.html'); return; }
  const { username, isAdmin } = await r.json();

  // Injecter l'utilisateur + bouton déconnexion dans la nav
  // DOMContentLoaded peut déjà avoir tiré quand le fetch revient → exécuter directement si prêt
  function injectNav() {
    const nav = document.querySelector('nav');
    if (!nav) return;

    // Lien "Utilisateurs" visible uniquement pour les admins
    if (isAdmin) {
      const linkUsers = document.createElement('a');
      linkUsers.href = '/users.html';
      linkUsers.textContent = 'Utilisateurs';
      const page = location.pathname.split('/').pop();
      if (page === 'users.html') linkUsers.classList.add('active');
      nav.appendChild(linkUsers);
    }

    const userEl = document.createElement('span');
    userEl.style.cssText = 'color:rgba(255,255,255,.6);font-size:.85rem;margin-left:8px';
    userEl.textContent = username + (isAdmin ? ' ⭐' : '');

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
      location.replace('/login.html');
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
