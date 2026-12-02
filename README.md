<div align="center">

# Tradespeople Manager

**Savoir chaque matin quels chantiers démarrent, quels devis attendent une réponse et qui doit être prévenu.**

Le planning, les devis et les rendez-vous d’une entreprise qui coordonne des artisans pour ses clients, avec les relances par e-mail qui partent toutes seules.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org) [![Express](https://img.shields.io/badge/Express-4-000000?style=flat-square&logo=express&logoColor=white)](https://expressjs.com) [![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003b57?style=flat-square&logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3) [![Google Calendar](https://img.shields.io/badge/Google-Agenda-4285f4?style=flat-square&logo=googlecalendar&logoColor=white)](https://developers.google.com/calendar)

[Fonctionnalités](#fonctionnalités) · [Automatisations](#automatisations) · [Installation](#installation) · [Configuration](#configuration) · [API](#api)

</div>

<br />

## En bref

Une entreprise de rénovation qui confie ses chantiers à plusieurs artisans doit suivre en même temps les dates de chaque intervention, les devis envoyés aux clients, les visites à organiser et les entreprises à prévenir. Tradespeople Manager réunit ces informations dans une seule application web et se charge des rappels.

- **Un planning lisible** : chaque chantier sur une ligne, par entreprise ou par client, au mois ou à l’année, avec son statut mis à jour chaque nuit.
- **Des devis suivis jusqu’à la signature** : envoi, relance automatique, signature électronique avec preuve d’intégrité et détection des e-mails non délivrés.
- **Personne n’est oublié** : entreprises, artisans, coordinateurs et clients reçoivent leurs rappels à J-5, J-1 ou 24 h avant un rendez-vous.

## Fonctionnalités

### Planning des chantiers

Le planning affiche les chantiers sur une grille mensuelle, une ligne par entreprise, ou par client d’un simple clic. La vue annuelle donne l’occupation de toute l’année, avec le détail de chaque chantier au survol.

- Filtre par client ou par société, et recherche globale depuis la barre de navigation.
- Statut par couleur : **Devis signé**, **Chantier en cours**, **Chantier terminé**, **En attente de date**.
- Prolongation d’un chantier sans modifier ses dates d’origine, couleur personnalisée par chantier.
- Dépendances entre chantiers : à la création, l’application montre les chantiers qui se chevauchent et permet de cocher ceux qui sont des prérequis.
- Export PDF du planning.

### Clients et sociétés

- Fiche client avec civilité, plusieurs téléphones et adresses e-mail, adresse, SIRET, notes et chiffre d’affaires.
- Fiche société (les entreprises d’artisans) avec site web, contacts, SIRET et chiffre d’affaires réalisé par client.
- Archivage des clients inactifs, qui restent consultables en bas de la liste.
- Historique par client : notes et comptes rendus de rendez-vous.
- Page Interactions qui réunit les rendez-vous et les devis, pour créer l’un ou l’autre au même endroit.

### Devis

- Statuts **Stand-by**, **Envoyé**, **Signé**, **Refusé**, avec les devis signés ou refusés regroupés dans une section Archives.
- Devis provisoires avec référence, complétés plus tard puis envoyés.
- Plusieurs fichiers PDF par devis et un dossier public par client (`/mes-devis/:clientId`) pour retrouver ses devis sans compte.
- Suivi de la délivrance : si l’e-mail revient en erreur, le devis est marqué non délivré et l’équipe reçoit une alerte.

### Signature électronique

1. L’équipe choisit le PDF à signer et l’emplacement du tampon sur la page.
2. Le client reçoit un lien unique (`/signer/:token`) et signe en saisissant son nom complet.
3. Le serveur calcule l’empreinte SHA-256 du PDF, appose le tampon de signature avec pdf-lib et enregistre la date, l’adresse IP, le navigateur et un journal d’audit.
4. Un devis déjà signé ne peut pas l’être une seconde fois.

### Rendez-vous

- Visites sur site, rendez-vous en visio ou réunions internes, avec client, coordinateurs et sociétés concernées.
- Envoi du lien de visio et d’un e-mail de remerciement après le rendez-vous, puis compte rendu dans l’historique du client.
- Fichier `.ics` pour ajouter le rendez-vous à n’importe quel agenda.
- Synchronisation avec Google Agenda (OAuth), sur l’agenda choisi dans les réglages.

### Administration

- Gestion des comptes et des rôles.
- Sauvegardes : liste, sauvegarde immédiate, copie sur un NAS et restauration.
- Journal quotidien de toutes les actions et de tous les e-mails envoyés, consultable dans l’application.
- Aperçu de chaque modèle d’e-mail et envoi de tests.
- Mode maintenance qui réserve l’accès aux administrateurs.

## Automatisations

Toutes les tâches tournent dans le fuseau `Europe/Paris` avec node-cron. Sans SMTP configuré, les envois sont ignorés et l’application fonctionne normalement.

| Heure            | Tâche                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| Chaque nuit, 0 h | Mise à jour des statuts des chantiers selon leurs dates                                                     |
| Chaque nuit, 2 h | Sauvegarde de la base SQLite, copie sur le NAS et suppression des sauvegardes de plus de 7 jours            |
| Chaque jour, 8 h | Rappel des chantiers à J-5 et J-1 aux sociétés concernées                                                   |
| Chaque jour, 9 h | Rappel des rendez-vous du lendemain au client, aux coordinateurs, aux sociétés et à leurs artisans          |
| Chaque jour, 9 h | Relance des devis toujours en attente 10 jours après leur envoi, une seule fois                             |
| Lundi, 7 h       | Récapitulatif hebdomadaire du planning en PDF                                                               |
| En continu       | Relève de la boîte IMAP d’envoi : rattachement des retours d’erreur aux devis, transfert des autres e-mails |

## Rôles

Chaque personne se connecte avec un identifiant et un mot de passe. Les droits sont vérifiés par le serveur sur chaque route, pas seulement dans l’interface.

| Rôle               | Ce qu’il peut faire                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| **Administrateur** | Tout, y compris les comptes, les sauvegardes, les journaux et le mode maintenance                 |
| **Modificateur**   | Créer et modifier clients, sociétés, devis, rendez-vous et chantiers                              |
| **Planneur**       | Gérer les chantiers du planning et envoyer les liens de visio                                     |
| **Lecteur**        | Consulter sans rien modifier                                                                      |
| **Artisan**        | Compte rattaché à une société, qui reçoit par e-mail les rendez-vous et les rappels de sa société |

## Architecture

```mermaid
flowchart LR
    browser["Navigateur<br/>pages HTML + JS"] -->|"HTTPS"| nginx["nginx<br/>reverse proxy"]
    nginx --> app["Node.js<br/>Express"]
    app -->|"better-sqlite3"| db[("SQLite<br/>planner.db")]
    app -->|"SMTP"| smtp["Envoi des e-mails"]
    app -->|"IMAP"| imap["Boîte d’envoi"]
    app -->|"OAuth"| google["Google Agenda"]
    app -->|"scp"| nas["NAS de sauvegarde"]
```

| Couche      | Choix                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| Interface   | Pages HTML servies par Express, JavaScript sans framework                 |
| Serveur     | Express 4, sessions `httpOnly` avec express-session, mots de passe bcrypt |
| Données     | SQLite avec better-sqlite3, schéma créé et migré au démarrage             |
| Documents   | pdfkit pour les PDF générés, pdf-lib pour le tampon de signature          |
| E-mails     | nodemailer en envoi, imapflow et mailparser en réception                  |
| Agenda      | googleapis (Google Calendar)                                              |
| Tâches      | node-cron                                                                 |
| Déploiement | PM2 derrière nginx, voir [DEPLOY.md](DEPLOY.md)                           |

## Installation

Node.js 18 ou plus récent suffit : la base SQLite est créée au premier démarrage.

```bash
git clone https://github.com/tomfosse/scheduling-for-tradespeople.git
cd scheduling-for-tradespeople
npm install
cp .env.example .env
npm run dev
```

L’application est disponible sur `http://localhost:3000`. Au premier démarrage, un compte `admin` est créé avec le mot de passe `admin123` : changez-le dès la première connexion.

| Script           | Rôle                                                    |
| ---------------- | ------------------------------------------------------- |
| `npm start`      | Démarre le serveur                                      |
| `npm run dev`    | Démarre le serveur avec rechargement automatique        |
| `npm run backup` | Sauvegarde immédiate de la base, en local et sur le NAS |

Pour la production (PM2, nginx, sauvegarde par cron), suivez [DEPLOY.md](DEPLOY.md).

## Configuration

Les variables se renseignent dans `.env`. Seule `SESSION_SECRET` est indispensable en production, les autres activent les fonctions correspondantes.

| Variable                                                                                | Rôle                                                                  |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `PORT`                                                                                  | Port du serveur, `3000` par défaut                                    |
| `NODE_ENV`                                                                              | `production` sur le serveur, active le récapitulatif hebdomadaire     |
| `HTTPS`                                                                                 | `true` derrière un proxy HTTPS, pour des cookies `secure`             |
| `SESSION_SECRET`                                                                        | Signature des sessions, une longue chaîne aléatoire                   |
| `APP_URL`                                                                               | Adresse publique, utilisée dans les liens des e-mails                 |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`                       | Serveur d’envoi des e-mails                                           |
| `SMTP_FROM`                                                                             | Expéditeur, qui doit correspondre au compte SMTP                      |
| `REMINDER_CC`, `RECAP_EMAIL`                                                            | Copie des rappels et destinataire du récapitulatif hebdomadaire       |
| `IMAP_ENABLED`, `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASS`, `IMAP_POLL_SECONDS` | Relève de la boîte d’envoi                                            |
| `MAIL_ALERT_TO`, `MAIL_FORWARD_TO`                                                      | Destinataires des alertes de non-délivrance et des e-mails transférés |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`                       | Connexion à Google Agenda                                             |
| `NAS_HOST`, `NAS_USER`, `NAS_PATH`, `NAS_SSH_KEY`, `NAS_DEVIS_PATH`                     | Copie des sauvegardes et des devis sur un NAS par SSH                 |
| `ASSIST_EMAIL`, `ASSIST_PHONE`, `ASSIST_ADDRESS`, `ASSIST_WEBSITE`                      | Coordonnées de l’entreprise affichées dans les e-mails                |

## API

Toutes les routes sous `/api` demandent une session, sauf la connexion et la consultation publique des devis.

| Routes                                                                 | Rôle                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `POST /api/login`, `POST /api/logout`, `GET /api/me`                   | Session                                                      |
| `/api/users`                                                           | Comptes et rôles (administrateur)                            |
| `/api/clients`, `/api/companies`                                       | Clients, sociétés, archivage, chiffre d’affaires par client  |
| `/api/items`                                                           | Chantiers du planning : dates, statut, prolongation, couleur |
| `/api/history`                                                         | Notes et comptes rendus par client                           |
| `/api/quotes`                                                          | Devis, devis provisoires, envoi, relance, PDF                |
| `POST /api/quotes/:id/send-signature-request`, `POST /api/sign/:token` | Signature électronique                                       |
| `/api/appointments`                                                    | Rendez-vous, lien de visio, e-mail de suivi                  |
| `/api/google`                                                          | Connexion et choix de l’agenda Google                        |
| `GET /api/planning/export-pdf`                                         | Export PDF du planning                                       |
| `GET /api/search`                                                      | Recherche globale                                            |
| `/api/backups`, `/api/logs`                                            | Sauvegardes, restauration et journaux (administrateur)       |

## Organisation du code

```
server.js         routes Express, e-mails, PDF, signature, tâches planifiées
db.js             schéma SQLite et migrations au démarrage
mail-inbox.js     relève IMAP, retours d’erreur et transferts
scripts/          sauvegarde manuelle
public/           pages de l’application (planning, clients, sociétés, devis, rendez-vous…)
DEPLOY.md         mise en production avec PM2 et nginx
```

Ne sont pas versionnés : la base (`*.db`), les sauvegardes (`backups/`), les fichiers envoyés (`uploads/`), les journaux (`logs/`) et `.env`.
