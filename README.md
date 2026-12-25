# Gestion d'association (ASBL)

Application web sécurisée de gestion d'association, de l'ergonomie des outils SaaS modernes. Pensée pour les ASBL belges (communication structurée, registre des membres du CSA, attestations fiscales 281.71), elle convient aussi aux autres associations.

## Déploiement : Vercel + Supabase

1. **Supabase** : créez un projet (région Europe, par exemple Francfort). Rien à coller dans l'éditeur SQL : les tables sont créées automatiquement au premier déploiement. Le script se trouve dans [supabase/migrations/0001_init.sql](supabase/migrations/0001_init.sql) si vous préférez le lancer vous-même.
2. **Vercel** : importez le dépôt GitHub, puis renseignez les variables d'environnement décrites dans [.env.example](.env.example) :
   - `DATABASE_URL` : chaîne « Transaction pooler » (port 6543) ;
   - `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` : stockage des documents ;
   - `SECRET_KEY` et `CRON_SECRET` : à générer ;
   - SMTP et Stripe : facultatifs.
3. **Déployez.** Le build exécute `npm run migrate` (migrations automatiques), puis compile l'application.
4. **Créez le premier administrateur** depuis votre PC, avec la même `DATABASE_URL` dans `.env` :
   ```powershell
   npm run create-admin -- vous@votre-asbl.be "Prénom Nom"
   ```
   La commande affiche un lien d'activation pour choisir le mot de passe. La double authentification est obligatoire par défaut pour les gestionnaires.

**Migrations automatiques.** Toute évolution du schéma s'ajoute dans un nouveau fichier `supabase/migrations/0002_….sql`, sans jamais modifier un fichier déjà appliqué. Les migrations sont appliquées dans l'ordre, une seule fois, chacune dans une transaction, et suivies dans la table `schema_migrations`. Un verrou empêche deux déploiements simultanés de migrer en même temps.

**Tâche planifiée.** Vercel Cron appelle `/taches/quotidiennes` chaque matin : relances de cotisation, envoi des e-mails en attente, nettoyage des sessions. Les e-mails sont aussi envoyés juste après chaque action.

**Traçabilité.** La table `data_history` enregistre automatiquement, par déclencheur Postgres, chaque création, modification et suppression : utilisateur, valeur avant et valeur après. Elle se consulte dans Journal d'audit › Historique des données. Avec `audit_log`, elle est en ajout seul : la base refuse toute modification ou suppression. Une facture validée ne peut plus être modifiée ni supprimée.

## Connexion unique via le portail

Socius peut accepter la connexion du portail commun (Supabase Auth) : un seul identifiant pour toutes les applications.

1. Dans Vercel, ajoutez `PORTAL_URL`, `PORTAL_SUPABASE_URL`, `PORTAL_SUPABASE_KEY` (clé **publique**) et, si besoin, `PORTAL_APP_CODE` (par défaut `association`), puis redéployez.
2. Le portail ouvre `https://votre-socius/sso#access_token=…`. Socius fait vérifier le jeton par Supabase et lit le rôle de l'utilisateur pour l'application `association` dans la table `roles_apps` du portail.
3. Correspondance des rôles pour un compte créé automatiquement :
   - `super_admin` ou `admin_app` → Administrateur ;
   - `gestionnaire` → Lecture seule (à ajuster dans Utilisateurs) ;
   - `membre` → Espace membre, à condition qu'une fiche adhérent porte le même e-mail (sinon redirection vers le formulaire d'adhésion, où un bouton « Remplir avec mes coordonnées du portail » reprend, si la personne le souhaite, l'e-mail, le téléphone et l'adresse saisis sur le portail ; ces données sont gardées 30 minutes dans un cookie chiffré). La page de don `/soutenir` propose le même bouton : coordonnées de la fiche membre si la personne est connectée, sinon celles du portail.

   Un compte Socius déjà existant (même e-mail) garde son rôle Socius. Sans rôle sur `association` dans le portail, l'accès est refusé. La double authentification Socius reste appliquée.

### Menu affiché dans le portail

Le portail (`PORTAL_URL`, et lui seul) peut afficher Socius dans un cadre. Chaque page lui envoie alors son menu, filtré selon les droits, et masque sa propre barre latérale. Pour ajouter une entrée, modifiez `NAV` dans `src/views/layout.ts` : le portail suit automatiquement. La session du cadre utilise un cookie à part, limité au portail (`Partitioned`).

## Développement local

Prérequis : **Node.js 24 ou plus récent**. Une base Postgres locale est fournie (PGlite, rien à installer) ; vous pouvez aussi pointer `DATABASE_URL` vers un projet Supabase de test.

```powershell
npm install
npm run db:local  # terminal 1 : Postgres local sur le port 5433
```

Dans un second terminal, avec `.env` contenant `DATABASE_URL=postgres://postgres@127.0.0.1:5433/postgres` et `DATABASE_POOL_MAX=1` :

```powershell
npm run migrate
```

```powershell
npm run seed      # données de démonstration (facultatif)
```

```powershell
npm start         # http://localhost:3000
```

Comptes de démonstration créés par `npm run seed` : `demo@socius.test` (administrateur), `tresorier@socius.test`, `secretaire@socius.test`. Le mot de passe est défini dans [src/db/seed.ts](src/db/seed.ts) (variable `DEMO_PASSWORD`).

Pour une installation sans données de démonstration :

```powershell
npm run create-admin -- vous@votre-asbl.be "Prénom Nom"
```

La commande affiche un lien d'activation pour choisir le mot de passe.

## Fonctionnalités

| Domaine | Fonctions |
|---|---|
| **Adhérents** | Fiches personnes physiques et morales, statuts (à valider, validé, résilié, exclu), catégories (tags), champs personnalisés, recherche et filtres, import et export CSV, étiquettes d'adresse, carte de membre imprimable avec QR code de vérification, documents joints, historique |
| **Types d'adhérent** | Montant, montant libre, durée, droit de vote, ouverture au public, validation automatique |
| **Cotisations** | Période glissante ou année civile, reçus imprimables, suivi « à jour / expire / en retard » |
| **Relances** | Rappels automatiques avant et après échéance (J-30, J-7, J+7…), avec lien de paiement, sans doublon |
| **Adhésion en ligne** | Formulaire public : fiche créée et pré-remplie automatiquement, consentement RGPD, anti-spam, paiement immédiat |
| **Espace membre** | Profil modifiable, cotisations et reçus, renouvellement en ligne, carte, inscriptions, export et suppression de ses données |
| **Paiements** | Stripe (Bancontact, cartes), virement avec communication structurée `+++xxx/xxxx/xxxxx+++` et QR code EPC, rapprochement automatique d'un extrait bancaire CSV |
| **Trésorerie** | Comptes (banque, caisse, en ligne), écritures, rapprochement, recettes et dépenses par nature, export CSV |
| **Dons** | Promesses et dons, page de don publique, attestations fiscales (seuil de 40 €), export pour Belcotax |
| **Factures** | Brouillon, numérotation continue à la validation, TVA multi-taux, PDF, envoi et paiement en ligne |
| **Dépenses** | Fournisseurs, catégories, justificatifs, paiement |
| **Événements** | Agenda public, inscriptions, capacité, tarif membre, paiement, présences, export, message aux inscrits |
| **Inventaire** | Articles, emplacements, seuils d'alerte, mouvements de stock |
| **E-mailings** | Envois ciblés (statut, type, catégorie, cotisation), variables de personnalisation, communications statutaires, désinscription en un clic, journal des e-mails |
| **Registre des membres** | Registre légal (art. 9:3 CSA), imprimable et exportable |
| **Statistiques** | Entrées et sorties, taux de renouvellement, répartition par type, âge et localité, recettes par année |
| **Administration** | Paramètres, utilisateurs et rôles, journal d'audit, sauvegarde |
| **Langues** | Interface en français, anglais, néerlandais, allemand, espagnol, italien, portugais, arabe (de droite à gauche) et chinois, comme gestion-construction ; choix mémorisé par utilisateur et par adhérent, e-mails dans la langue du destinataire |

## Sécurité

- **Authentification** : mots de passe hachés avec scrypt (12 caractères minimum, refus des mots de passe courants ou contenant le nom), verrouillage après 5 échecs, limitation de débit, double authentification TOTP (pouvant être rendue obligatoire pour les gestionnaires), anti-rejeu des codes.
- **Sessions** : jeton aléatoire opaque dont seule l'empreinte est stockée. Cookie `HttpOnly`, `SameSite=Lax` et `Secure`/`__Host-` en HTTPS. Expiration après inactivité et au bout de 12 h, nouveau jeton à la connexion, liste et révocation des sessions.
- **Autorisations** : rôles administrateur, trésorier, secrétaire, lecture seule et membre, vérifiés côté serveur sur chaque route.
- **CSRF** : jeton par session (ou dérivé HMAC pour les visiteurs) et contrôle de l'en-tête `Origin` sur chaque requête POST.
- **XSS** : gabarits échappés par défaut et Content-Security-Policy stricte (aucun script en ligne).
- **En-têtes** : HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, COOP/CORP.
- **Données sensibles** : numéro de registre national, IBAN et secrets 2FA chiffrés (AES-256-GCM). Ils sont masqués à l'affichage, et chaque consultation en clair est journalisée.
- **Fichiers** : liste blanche d'extensions et vérification de la signature binaire. Stockage hors du dossier web sous un nom aléatoire, téléchargement forcé en pièce jointe et isolé (`sandbox`).
- **Paiements** : signature des webhooks Stripe vérifiée, contrôle du montant et de la devise, traitement idempotent. Aucune donnée de carte ne transite par l'application.
- **RGPD** : consentements horodatés, export des données (JSON), demande de suppression depuis l'espace membre, anonymisation qui conserve les pièces comptables légales, politique de confidentialité générée.
- **Traçabilité** : journal d'audit des connexions, modifications, exports et accès aux données sensibles.
- **Exports** : neutralisation des formules dans les CSV (injection CSV).

## Mise en production hors Vercel (serveur classique)

1. Copiez `.env.example` en `.env`, puis renseignez `NODE_ENV=production`, `BASE_URL=https://…` et une `SECRET_KEY` aléatoire (la commande pour la générer figure dans le fichier).
2. Placez l'application derrière un reverse proxy HTTPS (Caddy, nginx) avec `TRUST_PROXY=1`.
3. Configurez SMTP pour l'envoi réel des e-mails (sans SMTP, ils restent dans le journal).
4. Stripe (facultatif) : renseignez `STRIPE_SECRET_KEY` et `STRIPE_WEBHOOK_SECRET`, puis déclarez le webhook `https://votre-domaine/webhooks/stripe`.
5. Les sauvegardes sont assurées par Supabase (Database › Backups). **Sauvegardez `SECRET_KEY` séparément** : sans elle, les données chiffrées sont illisibles.
6. Activez « 2FA obligatoire pour les gestionnaires » dans Paramètres › Sécurité.

## Développement

```powershell
npm run dev        # rechargement automatique
npm run typecheck  # vérification TypeScript
npm test           # tests unitaires
```

Langues : le français est la langue source, écrit directement dans le code. Les textes affichés sont rassemblés dans `i18n/catalogue.json` et traduits dans `i18n/<code>.json` ; les données saisies (noms, libellés, présentations) ne sont jamais traduites. Après avoir ajouté ou modifié un texte :

```powershell
npm run i18n:extraire                      # met à jour le catalogue et affiche ce qui manque
npm run i18n:fichiers -- exporter trad nl  # trad/source.txt (français) et trad/nl.txt à compléter, « n|texte »
npm run i18n:fichiers -- importer nl trad/nl.txt trad/numeros.json
```

`npm run i18n:traduire` fait la traduction automatiquement si `ANTHROPIC_API_KEY` est défini.

Architecture : Node.js (TypeScript), Express 5 et PostgreSQL (Supabase) via `postgres`. Le rendu se fait côté serveur, sans framework front-end. Sur Vercel, l'application compilée (`dist/`) est servie par une seule fonction (`api/index.js`).

```
src/
  server.ts          en-têtes de sécurité, routes, tâches de fond
  config.ts          configuration (.env)
  db/                schéma SQL, migrations, données de démonstration, sauvegarde
  lib/               sécurité, authentification, validation, e-mails, Stripe, outils belges
  services/          logique métier (adhérents, cotisations, paiements)
  routes/            un fichier par module
  views/             mise en page, composants, graphiques SVG
  jobs/reminders.ts  relances automatiques
public/              CSS et JavaScript
test/                tests unitaires
```

liée au portail
