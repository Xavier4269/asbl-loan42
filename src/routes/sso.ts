import { Router, type Request, type Response } from 'express';
import { config } from '../config.ts';
import { get, run } from '../db/index.ts';
import { audit, createSession, destroySession, flash, rateLimited, rememberPortalSuperAdmin, revokeUserSessions, type Role, type User } from '../lib/auth.ts';
import { sqlNow } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { currentLang } from '../lib/i18n.ts';
import { PortalTokenError, portalContact, portalEnabled, savePortalPrefill, verifyPortalToken, type PortalRole } from '../lib/portal-sso.ts';
import { memberName, type Member } from '../services/members.ts';
import { authPage } from '../views/layout.ts';
import { csrf } from '../views/ui.ts';

/**
 * Connexion unique depuis le portail.
 * 1. Le portail ouvre  /sso#access_token=…  (le fragment # n'est jamais envoyé au serveur ni journalisé).
 * 2. /static/app.js lit le jeton, efface l'adresse puis l'envoie en POST avec le jeton CSRF.
 * 3. Le serveur fait vérifier le jeton par Supabase, applique les rôles et ouvre une session Socius.
 */
const r = Router();

/** Rôle Socius donné à un compte créé automatiquement depuis le portail. */
const STAFF_ROLE: Partial<Record<PortalRole, Role>> = {
  super_admin: 'admin',
  admin_app: 'admin',
  gestionnaire: 'lecteur', // droits minimaux : un administrateur ajuste ensuite dans Utilisateurs
};

function ssoError(req: Request, res: Response, text: string, status = 403): void {
  const back = config.portal.url ? html`<a class="btn btn-secondary btn-block" href="${config.portal.url}" target="_top">Retour au portail</a>` : '';
  res.status(status).send(authPage(req, res, 'Connexion via le portail', html`
    <h1>Connexion via le portail</h1>
    <div class="flash flash-error"><span>${text}</span></div>
    ${back}
    <p class="auth-links"><a href="/connexion">Connexion avec un mot de passe Socius</a></p>
  `));
}

r.get('/sso', (req, res) => {
  if (!portalEnabled()) return void ssoError(req, res, "La connexion par le portail n'est pas configurée.", 404);
  res.setHeader('Cache-Control', 'no-store');
  // Page vide : aucune fenêtre ne s'affiche, le formulaire est envoyé aussitôt par /static/app.js
  res.send(String(html`<!doctype html>
<html lang="${currentLang().code}" dir="${currentLang().dir ?? 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>…</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/static/app.css?v=8">
<script src="/static/app.js?v=8" defer></script></head>
<body><form method="post" action="/sso" data-sso hidden>${csrf(req)}<input type="hidden" name="access_token" value=""></form>
<noscript><p style="padding:24px">Activez JavaScript pour vous connecter via le portail.</p></noscript></body></html>`));
});

// Déconnexion par lien : ferme la session ici puis renvoie au portail (?deconnexion=1), qui déconnecte le reste.
// Ne renvoie jamais que vers PORTAL_URL (pas de redirection ouverte).
r.get('/sso/deconnexion', async (req, res) => {
  if (req.user) await audit(req, 'auth.logout_portal', 'user', req.user.id);
  await destroySession(req, res);
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(config.portal.url ? `${config.portal.url}/?deconnexion=1` : '/connexion');
});

r.post('/sso', async (req, res) => {
  if (!portalEnabled()) return void ssoError(req, res, "La connexion par le portail n'est pas configurée.", 404);
  if (await rateLimited(`sso-ip:${req.clientIp}`, 30, 15 * 60_000)) {
    return void ssoError(req, res, 'Trop de tentatives. Réessayez dans quelques minutes.', 429);
  }
  const token = typeof req.body?.access_token === 'string' ? req.body.access_token.trim() : '';

  let id;
  try {
    id = await verifyPortalToken(token);
  } catch (e) {
    if (e instanceof PortalTokenError) {
      await audit(req, 'sso.invalid_token', 'user', null);
      return void ssoError(req, res, 'Votre session du portail a expiré. Reconnectez-vous au portail puis rouvrez l’application.', 401);
    }
    console.error('SSO portail', e);
    return void ssoError(req, res, 'Le portail est momentanément injoignable. Réessayez dans un instant.', 502);
  }

  // Super-administrateur du portail : seul à voir le journal d'audit (noté ou retiré à chaque connexion)
  await rememberPortalSuperAdmin(id.email, id.role === 'super_admin').catch((e) => console.error('[sso] super-administrateur', (e as Error).message));

  if (!id.role) {
    await audit(req, 'sso.no_access', 'user', null, { email: id.email });
    return void ssoError(req, res, "Votre compte du portail n'a pas accès à l'espace association. Rejoignez-le depuis le portail ou demandez l'accès à un administrateur.");
  }

  let user = await get<User>(
    'SELECT id, email, name, role, member_id, totp_enabled, totp_secret_enc, totp_last_step, active, locale FROM users WHERE email = ?', id.email,
  );

  if (user && !user.active) {
    await audit(req, 'sso.inactive', 'user', user.id);
    return void ssoError(req, res, 'Votre compte Socius est désactivé. Contactez un administrateur.');
  }

  if (!user) {
    const staffRole = STAFF_ROLE[id.role];
    if (staffRole) {
      const newId = (await run('INSERT INTO users (email, name, role, locale) VALUES (?, ?, ?, ?)', id.email, id.name, staffRole, currentLang().code)).id;
      await audit(req, 'sso.user_created', 'user', newId, { role: staffRole, portalRole: id.role });
    } else {
      // Membre : la fiche adhérent doit exister (même e-mail) pour ouvrir l'espace membre
      const m = await get<Member>('SELECT * FROM members WHERE email = ? ORDER BY id DESC LIMIT 1', id.email);
      if (!m) {
        // Le formulaire d'adhésion proposera de reprendre les coordonnées du portail (sur demande)
        savePortalPrefill(res, await portalContact(token, id));
        flash(res, 'info', "Aucune fiche adhérent n'est liée à votre e-mail. Complétez votre adhésion avec la même adresse e-mail (vos coordonnées du portail peuvent être reprises d'un clic), puis rouvrez l'espace depuis le portail.");
        return void res.redirect('/adhesion');
      }
      const linked = await get<{ id: number }>('SELECT id FROM users WHERE member_id = ?', m.id);
      if (linked) return void ssoError(req, res, 'Cette fiche adhérent est déjà liée à un autre compte. Contactez un administrateur.');
      await run("INSERT INTO users (email, name, role, member_id, locale) VALUES (?, ?, 'membre', ?, ?)", id.email, memberName(m), m.id, currentLang().code);
      await audit(req, 'sso.member_account_created', 'member', m.id);
    }
    user = await get<User>(
      'SELECT id, email, name, role, member_id, totp_enabled, totp_secret_enc, totp_last_step, active, locale FROM users WHERE email = ?', id.email,
    );
    if (!user) return void ssoError(req, res, 'Création du compte impossible. Réessayez.', 500);
  }

  // Même déroulé qu'une connexion classique (nouvelle session, double authentification Socius si activée)
  await destroySession(req, res);
  await createSession(req, res, user.id, !!user.totp_enabled);
  if (user.totp_enabled) return void res.redirect('/connexion/2fa');

  await run('UPDATE users SET last_login_at = ? WHERE id = ?', sqlNow(), user.id);
  req.user = user;
  await audit(req, 'auth.login_sso', 'user', user.id, { portalRole: id.role });
  res.redirect(user.role === 'membre' ? '/espace' : '/');
});

/**
 * Déconnexion unique, appelée en arrière-plan par le portail (sans fenêtre ni redirection) :
 * le portail envoie le jeton de sa session, Supabase le vérifie, puis toutes les sessions de
 * ce compte sont fermées ici. Réponse toujours vide : rien n'est révélé à l'appelant.
 */
r.post('/sso/deconnexion-portail', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); // appel venant du portail (autre adresse)
  const token = typeof req.body?.access_token === 'string' ? req.body.access_token.trim() : '';
  try {
    if (token && portalEnabled() && !(await rateLimited(`slo-ip:${req.clientIp}`, 60, 15 * 60_000))) {
      const id = await verifyPortalToken(token);
      const user = await get<{ id: number }>('SELECT id FROM users WHERE email = ?', id.email);
      if (user) {
        await revokeUserSessions(user.id);
        await audit(req, 'auth.logout_portal', 'user', user.id);
      }
    }
  } catch (e) {
    if (!(e instanceof PortalTokenError)) console.error('[sso] déconnexion demandée par le portail', (e as Error).message);
  }
  res.status(204).end();
});

export default r;
