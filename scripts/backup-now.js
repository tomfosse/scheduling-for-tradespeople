#!/usr/bin/env node
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const DB_PATH    = path.join(__dirname, '..', 'planner.db');
const BACKUP_KEEP = 30;

if (!fs.existsSync(DB_PATH)) {
  console.error('❌ Base de données introuvable :', DB_PATH);
  process.exit(1);
}

if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
const dest  = path.join(BACKUP_DIR, `planner-${stamp}.db`);

fs.copyFileSync(DB_PATH, dest);
console.log('✅ Backup local :', dest);

// Nettoyage ancien backups
const cutoff = Date.now() - BACKUP_KEEP * 24 * 60 * 60 * 1000;
for (const f of fs.readdirSync(BACKUP_DIR)) {
  const fp = path.join(BACKUP_DIR, f);
  if (fs.statSync(fp).mtimeMs < cutoff) {
    fs.unlinkSync(fp);
    console.log('🗑  Supprimé :', f);
  }
}

// Sync NAS
const nasHost = process.env.NAS_HOST || '80.13.167.101';
const nasUser = process.env.NAS_USER || 'tomfosse';
const nasPath = process.env.NAS_PATH || '/volume1/BACKUP-PLANNING/';
const sshKey  = process.env.NAS_SSH_KEY || `${process.env.HOME}/.ssh/nas_backup`;

console.log(`\n📡 Sync NAS ${nasUser}@${nasHost}:${nasPath} …`);
try {
  execFileSync('rsync', [
    '-az', '--delete',
    '-e', `ssh -i ${sshKey} -o StrictHostKeyChecking=no`,
    BACKUP_DIR + '/',
    `${nasUser}@${nasHost}:${nasPath}`,
  ], { timeout: 60000, stdio: 'inherit' });
  console.log('✅ Sync NAS OK');
} catch (e) {
  console.error('❌ Erreur sync NAS :', e.message);
  process.exit(1);
}
