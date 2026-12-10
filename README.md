<div align="center">

# Tradespeople Manager

**Tous vos chantiers sur un seul écran, des devis qui se relancent seuls, et plus aucun artisan oublié.**

Le logiciel de pilotage des entreprises qui coordonnent des artisans pour leurs clients : planning, devis avec signature électronique, rendez-vous et rappels par e-mail, réunis dans une seule application web hébergée chez vous.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org) [![Express](https://img.shields.io/badge/Express-4-000000?style=flat-square&logo=express&logoColor=white)](https://expressjs.com) [![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003b57?style=flat-square&logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3) [![Google Calendar](https://img.shields.io/badge/Google-Agenda-4285f4?style=flat-square&logo=googlecalendar&logoColor=white)](https://developers.google.com/calendar)

[Fonctionnalités](#fonctionnalités) · [Automatisations](#automatisations) · [Installation](#installation) · [Configuration](#configuration) · [API](#api)

<br />

<img src="docs/screenshots/planning.jpg" alt="Planning du mois : un chantier par ligne et par entreprise, coloré selon son statut" width="100%" />

</div>

<br />

## En bref

Une entreprise de rénovation qui confie ses chantiers à plusieurs artisans jongle en permanence entre un tableur de planning, une boîte mail pleine de devis, un agenda partagé et des appels pour rappeler à chacun quand il intervient. Une date qui glisse, un devis jamais relancé ou un carreleur qui n’a pas été prévenu, et c’est le chantier entier qui prend du retard.

Tradespeople Manager remplace ces outils dispersés par une seule application, et se charge lui-même de ce qu’on oublie : les statuts, les relances et les rappels.

- **Voir toute l’activité en un coup d’œil** : chaque chantier sur une ligne, par entreprise ou par client, au mois ou à l’année, avec un statut qui se met à jour seul chaque nuit.
- **Transformer plus de devis en chantiers** : envoi depuis l’application, relance automatique à 10 jours, signature électronique en ligne et alerte immédiate si le mail n’est pas arrivé.
- **Ne plus passer ses journées au téléphone** : artisans, coordinateurs et clients reçoivent leurs rappels à J-5, J-1 ou 24 h avant un rendez-vous, sans que personne n’ait à y penser.
- **Garder la main sur ses données** : l’application s’installe sur votre serveur, sauvegarde sa base chaque nuit et en garde une copie sur votre NAS.

## Fonctionnalités

### Planning des chantiers

Le planning répond d’un regard à la question du matin : qui travaille où, et sur quoi. Les chantiers s’affichent sur une grille mensuelle, une ligne par entreprise, ou par client d’un simple clic. Les couleurs disent où en est chaque chantier, la colonne du jour est surlignée, et la vue annuelle montre la charge de chaque entreprise sur toute l’année, avec le détail au survol.

- Filtre par client ou par société, et recherche globale depuis la barre de navigation.
- Statut par couleur : **Devis signé**, **Chantier en cours**, **Chantier terminé**, **En attente de date**.
- Prolongation d’un chantier sans modifier ses dates d’origine, couleur personnalisée par chantier.
- Dépendances entre chantiers : à la création, l’application montre les chantiers qui se chevauchent et permet de cocher ceux qui sont des prérequis.
- Export PDF du planning.

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/planning-clients.jpg" alt="Planning du mois vu par client" /><br /><sub>Le même mois, une ligne par client</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/planning-annee.jpg" alt="Vue annuelle : nombre de chantiers par mois et par entreprise" /><br /><sub>Toute l’année d’un coup d’œil</sub></td>
  </tr>
</table>

Un clic sur un chantier ouvre sa fiche : entreprise, client, dates, et les chantiers qui doivent être terminés avant lui. Le peintre sait qu’il passe après le plombier et le carreleur, et quand.

<p align="center"><img src="docs/screenshots/chantier.jpg" alt="Fiche d’un chantier avec les chantiers dont il dépend" width="60%" /></p>

### Clients et sociétés

Chaque client a sa fiche : coordonnées, chiffre d’affaires, rendez-vous, devis et tout l’historique des échanges, notes internes et comptes rendus de visite compris. Quand un client rappelle, toute l’équipe sait où en est son projet.

- Fiche client avec civilité, plusieurs téléphones et adresses e-mail, adresse, SIRET, notes et chiffre d’affaires.
- Fiche société (les entreprises d’artisans) avec site web, contacts, SIRET et chiffre d’affaires réalisé par client.
- Archivage des clients inactifs, qui restent consultables en bas de la liste.
- Historique par client : notes et comptes rendus de rendez-vous.
- Page Interactions qui réunit les rendez-vous et les devis, pour créer l’un ou l’autre au même endroit.

<table>
  <tr>
    <td width="62%" align="center"><img src="docs/screenshots/clients.jpg" alt="Liste des clients avec chiffre d’affaires et clients archivés" /><br /><sub>Clients, chiffre d’affaires et archives</sub></td>
    <td width="38%" align="center"><img src="docs/screenshots/fiche-client.jpg" alt="Fiche client : historique des notes et comptes rendus" /><br /><sub>Historique d’un client</sub></td>
  </tr>
</table>

### Devis

Les devis sont classés par client, avec leur statut en couleur. Ce qui demande une action remonte en haut : un devis en stand-by à envoyer, un devis temporaire à compléter, ou un e-mail revenu en erreur, signalé dans un bandeau avec un bouton pour le renvoyer. Les devis signés ou refusés passent dans les archives, avec leurs dates d’envoi et de signature.

- Statuts **Stand-by**, **Envoyé**, **Signé**, **Refusé**, avec les devis signés ou refusés regroupés dans une section Archives.
- Devis provisoires avec référence, complétés plus tard puis envoyés.
- Plusieurs fichiers PDF par devis et un dossier public par client (`/mes-devis/:clientId`) pour retrouver ses devis sans compte.
- Suivi de la délivrance : si l’e-mail revient en erreur, le devis est marqué non délivré et l’équipe reçoit une alerte.

<img src="docs/screenshots/devis.jpg" alt="Devis par client : temporaire, stand-by, envoyé, avec alerte de mail non délivré" width="100%" />

<br />

<img src="docs/screenshots/devis-archives.jpg" alt="Archives des devis signés avec dates d’envoi et de signature" width="100%" />

### Signature électronique

Le client signe son devis en ligne, depuis son téléphone ou son ordinateur, sans imprimer ni scanner quoi que ce soit. Le chantier peut être planifié le jour même.

1. L’équipe choisit le PDF à signer et l’emplacement du tampon sur la page.
2. Le client reçoit un lien unique (`/signer/:token`) et signe en saisissant son nom complet.
3. Le serveur calcule l’empreinte SHA-256 du PDF, appose le tampon de signature avec pdf-lib et enregistre la date, l’adresse IP, le navigateur et un journal d’audit.
4. Un devis déjà signé ne peut pas l’être une seconde fois.

<p align="center"><img src="docs/screenshots/signature.jpg" alt="Page de signature : aperçu du devis avec le tampon de signature, consentement et bouton Signer le devis" width="70%" /></p>

### Rendez-vous

Visites sur site, rendez-vous en visio et réunions d’équipe sont rassemblés au même endroit, avec les sociétés et les coordinateurs concernés. Après le rendez-vous, un clic envoie le mail de remerciement et un autre ouvre le compte rendu, qui rejoint l’historique du client.

- Visites sur site, rendez-vous en visio ou réunions internes, avec client, coordinateurs et sociétés concernées.
- Envoi du lien de visio et d’un e-mail de remerciement après le rendez-vous, puis compte rendu dans l’historique du client.
- Fichier `.ics` pour ajouter le rendez-vous à n’importe quel agenda.
- Synchronisation avec Google Agenda (OAuth), sur l’agenda choisi dans les réglages.

<img src="docs/screenshots/rendez-vous.jpg" alt="Rendez-vous à venir avec sociétés, coordinateurs et actions de suivi" width="100%" />

### Administration

Chacun voit et modifie ce que son rôle lui permet, de l’administrateur à l’artisan qui ne reçoit que les rappels de sa société.

- Gestion des comptes et des rôles.
- Sauvegardes : liste, sauvegarde immédiate, copie sur un NAS et restauration.
- Journal quotidien de toutes les actions et de tous les e-mails envoyés, consultable dans l’application.
- Aperçu de chaque modèle d’e-mail et envoi de tests.
- Mode maintenance qui réserve l’accès aux administrateurs.

<img src="docs/screenshots/utilisateurs.jpg" alt="Gestion des comptes et des rôles" width="100%" />

## Automatisations

Ce que l’équipe n’a plus à faire à la main. Toutes les tâches tournent dans le fuseau `Europe/Paris` avec node-cron. Sans SMTP configuré, les envois sont ignorés et l’application fonctionne normalement.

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
docs/screenshots/ captures utilisées dans ce README
DEPLOY.md         mise en production avec PM2 et nginx
```

Les captures de ce README sont dans `docs/screenshots/` et montrent des données fictives.

Ne sont pas versionnés : la base (`*.db`), les sauvegardes (`backups/`), les fichiers envoyés (`uploads/`), les journaux (`logs/`) et `.env`.
