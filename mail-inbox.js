// ── Boîte de réception info@planning.assist-renov.com ─────────────
// Relève périodiquement la boîte IMAP du compte d'envoi :
//  - les retours d'erreur (mailer-daemon, DSN…) sont rattachés au devis concerné,
//    marqué "non délivré", et une alerte est envoyée à l'équipe ;
//  - tous les autres mails reçus sont redirigés vers MAIL_FORWARD_TO (devis@assist-renov.com).
// Seuls les mails arrivés après le premier démarrage sont traités (pas de rattrapage de l'historique).

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const libmime = require('libmime');

const BOUNCE_SUBJECT_RE = /undeliver|delivery status notification|failure notice|non remis|non distribu|échec de (la )?(remise|distribution)|returned mail|mail delivery (failed|failure|system)|delivery has failed|could not be delivered|n'a pas pu être (remis|distribué)|message not delivered/i;
const BOUNCE_FROM_RE = /mailer-daemon|postmaster|mail delivery (subsystem|system)/i;
const EMAIL_RE = /[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? row.value : null;
}
function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

function isBounce(parsed) {
  const from = parsed.from?.text || '';
  const ct = parsed.headers.get('content-type');
  const reportType = ct && ct.params ? ct.params['report-type'] : '';
  if (reportType === 'delivery-status') return true;
  if (BOUNCE_FROM_RE.test(from)) return true;
  return BOUNCE_SUBJECT_RE.test(parsed.subject || '') && /auto-replied|auto-generated/i.test(String(parsed.headers.get('auto-submitted') || ''));
}

// Extrait les destinataires en échec et le motif d'un retour d'erreur
function parseBounce(parsed, ownAddresses) {
  const parts = [];
  for (const att of parsed.attachments || []) {
    if (/delivery-status|rfc822-headers|message\/rfc822|text\/plain/i.test(att.contentType)) parts.push(att.content.toString('utf8'));
  }
  const dsn = parts.join('\n');
  const text = `${dsn}\n${parsed.text || ''}`;

  const recipients = new Set();
  for (const m of dsn.matchAll(/^(?:Final|Original)-Recipient:\s*(?:rfc822;)?\s*<?([^>\s]+@[^>\s]+)>?/gim)) recipients.add(m[1].toLowerCase());
  if (!recipients.size) {
    // Pas de DSN structuré : on prend les adresses citées dans le corps, hors adresses de l'expéditeur/serveur
    for (const m of (parsed.text || '').matchAll(EMAIL_RE)) {
      const a = m[0].toLowerCase().replace(/[.,;]+$/, '');
      if (ownAddresses.includes(a) || BOUNCE_FROM_RE.test(a)) continue;
      recipients.add(a);
    }
  }

  const diag = (text.match(/^Diagnostic-Code:\s*(?:smtp;)?\s*(.+(?:\n[ \t].+)*)/im) || [])[1]
    || (text.match(/^Status:\s*(.+)/im) || [])[1]
    || (parsed.text || '').split('\n').map(l => l.trim()).find(l => /\b[45]\d\d\b|[45]\.\d\.\d|refus|reject|unknown|introuvable|does not exist|n'existe pas|mailbox/i.test(l))
    || '';
  const originalSubject = (text.match(/^Subject:\s*(.+)/im) || [])[1] || '';
  let subject = originalSubject.trim();
  try { subject = libmime.decodeWords(subject); } catch {}
  return { recipients: [...recipients], reason: diag.replace(/\s+/g, ' ').trim().slice(0, 500), originalSubject: subject };
}

function createInboxWatcher({ db, getMailTransport, getMailFrom, writeLog, isProd }) {
  const host = process.env.IMAP_HOST
    || (/ionos/i.test(process.env.SMTP_HOST || '') ? (process.env.SMTP_HOST || '').replace(/^smtp/i, 'imap') : '');
  const user = process.env.IMAP_USER || process.env.SMTP_USER;
  const pass = process.env.IMAP_PASS || process.env.SMTP_PASS;
  const forwardTo = process.env.MAIL_FORWARD_TO || 'devis@assist-renov.com';
  const alertTo = process.env.MAIL_ALERT_TO || process.env.RECAP_EMAIL || forwardTo;
  const enabled = process.env.IMAP_ENABLED ? process.env.IMAP_ENABLED === 'true' : isProd;
  const ownAddresses = [user, getMailFrom()].filter(Boolean).map(a => a.toLowerCase());

  let running = false;

  // Rattache un retour d'erreur aux devis envoyés à ces adresses (30 derniers jours)
  function markQuotesBounced(recipients, reason) {
    const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const quotes = db.prepare(`
      SELECT q.id, q.title, q.company_name, q.sent_at, c.id AS client_id, c.name AS client_name, c.emails AS client_emails
      FROM quotes q JOIN clients c ON c.id = q.client_id
      WHERE q.is_temporary = 0 AND q.on_hold = 0 AND q.sent_at >= ?
    `).all(since);
    const hits = quotes.filter(q => {
      let emails = [];
      try { emails = JSON.parse(q.client_emails || '[]'); } catch {}
      const list = emails.map(e => (typeof e === 'object' ? e.value : e) || '').map(e => e.trim().toLowerCase());
      return recipients.some(r => list.includes(r));
    });
    const now = new Date().toISOString();
    for (const q of hits) {
      db.prepare("UPDATE quotes SET email_status='bounced', email_error=?, email_failed_at=? WHERE id=?").run(reason || 'Adresse injoignable', now, q.id);
    }
    return hits;
  }

  async function handleBounce(parsed, raw) {
    const { recipients, reason, originalSubject } = parseBounce(parsed, ownAddresses);
    const hits = recipients.length ? markQuotesBounced(recipients, reason) : [];
    const clientsTxt = [...new Set(hits.map(h => h.client_name))].join(', ');
    writeLog('EMAIL-ERREUR', `Mail non délivré à ${recipients.join(', ') || '(adresse inconnue)'}${clientsTxt ? ` — client ${clientsTxt}` : ''}${reason ? ` — ${reason}` : ''}`);

    const transport = getMailTransport();
    if (!transport) return;
    const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
    const rows = hits.map(h => `<li><strong>${esc(h.client_name)}</strong> — devis « ${esc(h.title)} »${h.company_name ? ` (${esc(h.company_name)})` : ''}, envoyé le ${esc(h.sent_at)}</li>`).join('');
    const html = `
      <div style="font-family:Arial,sans-serif;font-size:14px;color:#222;line-height:1.5">
        <p style="font-size:16px;color:#c0392b"><strong>⚠️ Un mail envoyé depuis le planning n'a pas été délivré.</strong></p>
        <p><strong>Destinataire(s) :</strong> ${esc(recipients.join(', ') || 'non identifié')}</p>
        ${originalSubject ? `<p><strong>Objet du mail d'origine :</strong> ${esc(originalSubject)}</p>` : ''}
        ${reason ? `<p><strong>Motif :</strong> ${esc(reason)}</p>` : ''}
        ${rows ? `<p><strong>Devis concerné(s) :</strong></p><ul>${rows}</ul>` : ''}
        <p>Vérifiez l'adresse mail dans la fiche client puis renvoyez le devis.${appUrl ? ` <a href="${appUrl}/devis.html">Ouvrir les devis</a>` : ''}</p>
        <p style="color:#888;font-size:12px">Le message d'erreur complet est joint.</p>
      </div>`;
    try {
      await transport.sendMail({
        from: `"Planning Assist Renov" <${getMailFrom()}>`,
        to: alertTo,
        subject: `⚠️ Mail non délivré${clientsTxt ? ` — ${clientsTxt}` : ''}${recipients.length ? ` (${recipients.join(', ')})` : ''}`,
        html,
        attachments: [{ filename: 'retour-erreur.eml', content: raw, contentType: 'message/rfc822' }],
      });
    } catch (e) { writeLog('EMAIL-ERREUR', `Alerte de non-délivrance non envoyée : ${e.message}`); }
  }

  async function forwardMessage(parsed) {
    const transport = getMailTransport();
    if (!transport) return;
    const fromAddr = parsed.from?.value?.[0]?.address || '';
    const fromName = parsed.from?.value?.[0]?.name || fromAddr;
    const header = `
      <div style="font-family:Arial,sans-serif;font-size:12px;color:#555;border-bottom:1px solid #ddd;padding-bottom:8px;margin-bottom:12px">
        Message reçu sur <strong>${esc(user)}</strong> et redirigé automatiquement.<br>
        <strong>De :</strong> ${esc(parsed.from?.text || '')}<br>
        <strong>À :</strong> ${esc(parsed.to?.text || '')}<br>
        ${parsed.cc ? `<strong>Cc :</strong> ${esc(parsed.cc.text)}<br>` : ''}
        <strong>Date :</strong> ${esc(parsed.date ? parsed.date.toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }) : '')}
      </div>`;
    const body = parsed.html || `<pre style="font-family:inherit;white-space:pre-wrap">${esc(parsed.text || '')}</pre>`;
    await transport.sendMail({
      from: `"${String(fromName).replace(/"/g, '')} via Planning" <${getMailFrom()}>`,
      to: forwardTo,
      replyTo: fromAddr || undefined,
      subject: parsed.subject || '(sans objet)',
      html: header + body,
      attachments: (parsed.attachments || []).map(a => ({
        filename: a.filename, content: a.content, contentType: a.contentType, cid: a.cid || undefined,
      })),
    });
    writeLog('EMAIL', `Mail reçu de ${fromAddr} redirigé vers ${forwardTo} : "${parsed.subject || ''}"`);
  }

  async function processMessage(raw) {
    const parsed = await simpleParser(raw);
    const fromAddr = (parsed.from?.value?.[0]?.address || '').toLowerCase();
    if (isBounce(parsed)) return handleBounce(parsed, raw);
    if (ownAddresses.includes(fromAddr)) return; // évite toute boucle
    return forwardMessage(parsed);
  }

  async function poll() {
    if (running) return;
    running = true;
    const client = new ImapFlow({ host, port: parseInt(process.env.IMAP_PORT || '993'), secure: true, auth: { user, pass }, logger: false });
    client.on('error', e => writeLog('IMAP-ERREUR', e.message));
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        const box = client.mailbox;
        const validity = String(box.uidValidity);
        let lastUid = parseInt(getSetting(db, 'imap_last_uid') || '0');
        if (getSetting(db, 'imap_uid_validity') !== validity) {
          // Premier démarrage (ou boîte réinitialisée) : on part des messages à venir
          lastUid = Math.max(0, (box.uidNext || 1) - 1);
          setSetting(db, 'imap_uid_validity', validity);
          setSetting(db, 'imap_last_uid', lastUid);
          writeLog('IMAP', `Surveillance de ${user} activée (redirection vers ${forwardTo})`);
          return;
        }
        if ((box.uidNext || 1) - 1 <= lastUid) return;
        const messages = [];
        for await (const msg of client.fetch(`${lastUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
          if (msg.uid > lastUid) messages.push({ uid: msg.uid, source: msg.source });
        }
        messages.sort((a, b) => a.uid - b.uid);
        for (const m of messages) {
          try { await processMessage(m.source); }
          catch (e) { writeLog('IMAP-ERREUR', `Traitement du message ${m.uid} : ${e.message}`); }
          setSetting(db, 'imap_last_uid', m.uid);
        }
      } finally { lock.release(); }
    } catch (e) {
      writeLog('IMAP-ERREUR', `Relève de ${user} impossible : ${e.message}`);
    } finally {
      try { await client.logout(); } catch {}
      running = false;
    }
  }

  function start() {
    if (!enabled || !host || !user || !pass) return;
    const intervalMs = parseInt(process.env.IMAP_POLL_SECONDS || '120') * 1000;
    setTimeout(poll, 10000);
    setInterval(poll, intervalMs);
  }

  return { start, poll };
}

module.exports = { createInboxWatcher, parseBounce, isBounce };
