# Déploiement sur VPS

## Prérequis
- Node.js 18+
- Git

## Installation

```bash
git clone <url-du-repo> planner
cd planner
npm install
```

## Lancement

```bash
# Démarrage simple
node server.js

# Avec un port personnalisé
PORT=8080 node server.js
```

## Production avec PM2 (recommandé)

```bash
npm install -g pm2

# Démarrer
pm2 start server.js --name planner

# Démarrer automatiquement au reboot
pm2 startup
pm2 save
```

## Nginx (reverse proxy)

```nginx
server {
    listen 80;
    server_name planning.votre-domaine.fr;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

## Sauvegarde de la base

La base SQLite est dans `planner.db`. Pour sauvegarder :

```bash
cp planner.db planner.db.bak
# ou via cron :
# 0 2 * * * cp /opt/planner/planner.db /opt/backups/planner-$(date +\%Y\%m\%d).db
```
