import type { Request, Response } from 'express';
import { can, isEmbedded, isStaff, readFlash, ROLE_LABELS, safeNext, type Perm } from '../lib/auth.ts';
import { escapeHtml, html, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { availableLanguages, currentLang, translateText } from '../lib/i18n.ts';
import { initials } from '../lib/format.ts';
import { settings } from '../db/index.ts';
import { csrf, icon } from './ui.ts';
import { profileMenu, spaceBanner, type Space, type SpaceKey } from './spaces.ts';
import { config } from '../config.ts';
import { botidScriptTag } from '../lib/botid.ts';

type NavItem = { label: string; href: string; icon: string; perm?: Perm; count?: 'drafts' | 'openPayments' };

const NAV: { title: string; items: NavItem[] }[] = [
  {
    title: 'Pilotage',
    items: [
      { label: 'Tableau de bord', href: '/', icon: 'home' },
      { label: 'Statistiques', href: '/statistiques', icon: 'chart', perm: 'members:read' },
    ],
  },
  {
    title: 'Adhérents',
    items: [
      { label: 'Adhérents', href: '/adherents', icon: 'users', perm: 'members:read', count: 'drafts' },
      { label: 'Cotisations', href: '/cotisations', icon: 'idcard', perm: 'members:read' },
      { label: "Types d'adhérent", href: '/types', icon: 'layers', perm: 'members:read' },
      { label: 'Registre des membres', href: '/adherents/registre', icon: 'book', perm: 'members:read' },
    ],
  },
  {
    title: 'Finances',
    items: [
      { label: 'Paiements attendus', href: '/paiements', icon: 'clock', perm: 'finance:read', count: 'openPayments' },
      { label: 'Trésorerie', href: '/tresorerie', icon: 'bank', perm: 'finance:read' },
      { label: 'Dons', href: '/dons', icon: 'heart', perm: 'finance:read' },
      { label: 'Factures', href: '/factures', icon: 'invoice', perm: 'finance:read' },
      { label: 'Dépenses', href: '/depenses', icon: 'receipt', perm: 'finance:read' },
    ],
  },
  {
    title: 'Activités',
    items: [
      { label: 'Événements', href: '/evenements', icon: 'calendar', perm: 'members:read' },
      { label: 'Inventaire', href: '/inventaire', icon: 'box', perm: 'members:read' },
      { label: 'E-mailings', href: '/emailings', icon: 'mail', perm: 'mailing:send' },
    ],
  },
  {
    title: 'Administration',
    items: [
      { label: 'Paramètres', href: '/parametres', icon: 'sliders', perm: 'settings' },
      { label: 'Utilisateurs', href: '/utilisateurs', icon: 'shield', perm: 'users' },
      { label: "Journal d'audit", href: '/audit', icon: 'lock', perm: 'audit' },
      { label: 'Journal des e-mails', href: '/emailings/journal', icon: 'inbox', perm: 'mailing:send' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Affichage dans le portail : son menu de gauche reprend celui de l'application
// ---------------------------------------------------------------------------
type PortalMenu = { title: string; items: { label: string; href: string; active: boolean; count: number }[] }[];

/** Menu transmis au portail : les mêmes entrées que la barre latérale, selon les droits de la personne. */
export function portalMenu(req: Request): PortalMenu {
  const user = req.user;
  if (!user || req.mfaPending) return [];
  const p = req.originalUrl.split('?')[0].replace(/\/+$/, '');
  const item = (label: string, href: string, active = isActive(req, href), count = 0) => ({ label: translateText(label), href, active, count });
  const groups: PortalMenu = !isStaff(user) ? [] : NAV.map((g) => ({
    title: translateText(g.title),
    items: g.items.filter((i) => !i.perm || can(user, i.perm))
      .map((i) => item(i.label, i.href, isActive(req, i.href), i.count ? (req.navCounts?.[i.count] ?? 0) : 0)),
  }));
  groups.push({
    title: translateText('Mon espace'),
    items: [
      ...(req.ownMemberId || !isStaff(user) ? [
        item('Mon espace membre', '/espace', p === '/espace'),
        item('Mon profil', '/espace/profil'),
        item('Mes cotisations', '/espace/cotisations'),
        item('Mes événements', '/espace/evenements'),
      ] : []),
      item('Mon compte et sécurité', '/compte/securite'),
    ],
  });
  return groups.filter((g) => g.items.length);
}

/** Informations lues par /static/app.js, qui les envoie au portail (et à lui seul). */
export function portalMeta(req: Request): SafeHtml {
  if (!isEmbedded(req)) return html``;
  const page = { menu: portalMenu(req), login: !req.user && req.path === '/connexion' };
  return html`<meta name="portail" content="${JSON.stringify(page)}" data-origine="${new URL(config.portal.url).origin}">`;
}

/** Classe qui masque les menus de l'application quand le portail les affiche. */
export const embedClass = (req: Request): string => (isEmbedded(req) ? ' embed' : '');

function head(title: string, org: Record<string, string>, req?: Request): SafeHtml {
  return html`<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${translateText(title)} · ${org.org_name}</title>
  <link rel="stylesheet" href="/static/app.css?v=8">
  <link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
  <script src="/static/app.js?v=8" defer></script>
  ${req ? portalMeta(req) : ''}
  ${raw(botidScriptTag())}
</head>`;
}

function flashBox(req: Request, res: Response): SafeHtml {
  const f = readFlash(req, res);
  if (!f) return html``;
  return html`<div class="flash flash-${f.type}" role="status">${icon(f.type === 'error' ? 'alert' : 'check')}<span>${raw(escapeHtml(translateText(f.text)))}</span><button type="button" class="flash-close" data-dismiss aria-label="Fermer">${icon('x')}</button></div>`;
}

function isActive(req: Request, href: string): boolean {
  const p = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
  if (href === '/') return p === '/';
  if (href === '/adherents') return p === '/adherents' || (/^\/adherents\/(\d+|nouveau|import)/.test(p));
  if (href === '/emailings') return p.startsWith('/emailings') && !p.startsWith('/emailings/journal');
  return p === href || p.startsWith(`${href}/`);
}

// ---------------------------------------------------------------------------
// Sélecteur d'espace (menu du profil)
// ---------------------------------------------------------------------------
const ADMIN_PATHS = ['/parametres', '/utilisateurs', '/audit', '/emailings/journal'];

/** Espaces de la personne connectée : espace membre, gestion, administration. */
export function userSpaces(req: Request): Space[] {
  const user = req.user!;
  const spaces: Space[] = [];
  if (req.ownMemberId) spaces.push({ key: 'perso', label: 'Mon espace membre', hint: 'Ma cotisation, mon profil, ma carte', href: '/espace', icon: 'user' });
  if (isStaff(user)) spaces.push({ key: 'gestion', label: 'Espace gestion', hint: 'Adhérents, finances, activités', href: '/', icon: 'layers' });
  if (can(user, 'settings') || can(user, 'users')) {
    spaces.push({ key: 'admin', label: 'Administration', hint: 'Paramètres, utilisateurs, journaux', href: can(user, 'settings') ? '/parametres' : '/utilisateurs', icon: 'shield' });
  }
  return spaces;
}

/** Espace habituel : celui où la personne arrive en se connectant. */
export const homeSpace = (req: Request): SpaceKey => (isStaff(req.user) ? 'gestion' : 'perso');

function staffSpace(req: Request): SpaceKey {
  const p = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
  return ADMIN_PATHS.some((a) => p === a || p.startsWith(`${a}/`)) ? 'admin' : 'gestion';
}

/** Menu du profil avec le sélecteur d'espace (comptes qui ont au moins deux espaces). */
export function spaceMenu(req: Request, spaces: Space[], current: SpaceKey, placement: 'up' | 'down'): SafeHtml {
  const user = req.user!;
  return profileMenu(req, {
    name: user.name,
    role: ROLE_LABELS[user.role],
    avatar: html`<span class="avatar">${initials(user.name)}</span>`,
    spaces,
    current,
    links: [{ label: 'Mon compte et sécurité', href: '/compte/securite', icon: 'lock' }],
    placement,
  });
}

/** Page de l'espace de gestion (barre latérale). */
export function appPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  const user = req.user!;
  const spaces = userSpaces(req);
  const space = staffSpace(req);
  const nav = NAV.map((g) => {
    const items = g.items.filter((i) => !i.perm || can(user, i.perm));
    if (!items.length) return '';
    return html`<div class="nav-group"><span class="nav-title">${g.title}</span>
      ${items.map((i) => {
        const n = i.count ? (req.navCounts?.[i.count] ?? 0) : 0;
        return html`<a href="${i.href}" class="nav-item ${isActive(req, i.href) ? 'active' : ''}">${icon(i.icon)}<span>${i.label}</span>${n ? html`<b class="nav-count">${n}</b>` : ''}</a>`;
      })}</div>`;
  });

  return '<!doctype html>' + html`<html ${htmlAttrs(org)}>
${head(title, org, req)}
<body class="app${embedClass(req)}" ${MSGS()}>
  <aside class="sidebar" id="sidebar">
    <a class="brand" href="/">
      <span class="brand-logo">${initials(org.org_name) || 'A'}</span>
      <span class="brand-text"><strong>${org.org_name}</strong><small>${org.org_legal_form || 'Association'}</small></span>
    </a>
    <nav class="nav">${nav}</nav>
    <div class="sidebar-foot">
      ${spaces.length > 1 ? spaceMenu(req, spaces, space, 'up') : html`<a class="me" href="/compte/securite">
        <span class="avatar">${initials(user.name)}</span>
        <span class="me-text"><strong>${user.name}</strong><small>${ROLE_LABELS[user.role]}</small></span>
      </a>`}
      <form method="post" action="/deconnexion">${csrf(req)}<button class="icon-btn" title="Se déconnecter" aria-label="Se déconnecter">${icon('logout')}</button></form>
    </div>
  </aside>
  <div class="main">
    ${spaceBanner(req, spaces, space, homeSpace(req))}
    <header class="topbar">
      <button class="icon-btn mobile-only" type="button" data-toggle-sidebar aria-label="Menu">${icon('menu')}</button>
      ${can(user, 'members:read')
        ? html`<form class="search" action="/adherents" method="get" role="search">${icon('search')}<input name="q" type="search" placeholder="Rechercher un adhérent (nom, e-mail, référence)…" maxlength="100" aria-label="Rechercher"></form>`
        : html`<div></div>`}
      <div class="topbar-actions">
        ${can(user, 'members:write') ? html`<a class="btn btn-primary btn-sm" href="/adherents/nouveau">${icon('plus')}Nouvel adhérent</a>` : ''}
        <a class="btn btn-secondary btn-sm" href="/adhesion" target="_blank" rel="noopener">${icon('globe')}<span>Formulaire public d'adhésion</span></a>
        ${langSelect(req)}
        ${config.portal.url ? html`<a class="btn btn-secondary btn-sm portal-back" href="${config.portal.url}" title="Retour au portail">${icon('arrow')}Portail</a>` : ''}
      </div>
    </header>
    <main class="content">
      ${flashBox(req, res)}
      ${body}
    </main>
  </div>
</body>
</html>`.value;
}

/** Pages publiques (formulaire d'adhésion, annuaire, événements, paiement). */
export function publicPage(req: Request, res: Response, title: string, body: unknown, opts: { wide?: boolean } = {}): string {
  const org = settings();
  return '<!doctype html>' + html`<html ${htmlAttrs(org)}>
${head(title, org, req)}
<body class="public" ${MSGS()}>
  <header class="public-head">
    <a class="brand" href="/adhesion"><span class="brand-logo">${initials(org.org_name) || 'A'}</span><span class="brand-text"><strong>${org.org_name}</strong><small>${org.org_legal_form}</small></span></a>
    <nav class="public-nav">
      ${org.public_signup_enabled === '1' ? html`<a href="/adhesion">Adhérer</a>` : ''}
      <a href="/agenda">Agenda</a>
      <a href="/soutenir">Faire un don</a>
      ${org.public_directory_enabled === '1' ? html`<a href="/annuaire">Annuaire</a>` : ''}
      <a class="btn btn-secondary btn-sm" href="/espace">${icon('user')}Espace membre</a>
      ${langSelect(req)}
    </nav>
  </header>
  <main class="public-main ${opts.wide ? 'wide' : ''}">
    ${flashBox(req, res)}
    ${body}
  </main>
  <footer class="public-foot">
    <span>${org.org_name}${org.org_company_number ? ` · BCE ${org.org_company_number}` : ''}${org.org_city ? ` · ${org.org_city}` : ''}</span>
    <a href="/confidentialite">Protection des données</a>
  </footer>
</body>
</html>`.value;
}

/** Pages d'authentification (carte centrée). */
export function authPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  return '<!doctype html>' + html`<html ${htmlAttrs(org)}>
${head(title, org, req)}
<body class="auth" ${MSGS()}>
  <div class="auth-tools">${langSelect(req)}</div>
  <main class="auth-box">
    <div class="auth-brand"><span class="brand-logo lg">${initials(org.org_name) || 'A'}</span><strong>${org.org_name}</strong></div>
    ${flashBox(req, res)}
    ${body}
  </main>
  <p class="auth-foot">${icon('lock')} Connexion chiffrée · Socius</p>
</body>
</html>`.value;
}

/** Documents imprimables (carte de membre, reçus, registre, étiquettes). */
export function printPage(title: string, body: unknown, opts: { landscape?: boolean } = {}): string {
  const org = settings();
  return '<!doctype html>' + html`<html ${htmlAttrs(org)}>
${head(title, org)}
<body class="print ${opts.landscape ? 'landscape' : ''}">
  <div class="print-bar no-print">
    <button class="btn btn-primary" type="button" data-print>${icon('printer')}Imprimer / Enregistrer en PDF</button>
    <button class="btn btn-secondary" type="button" data-back>Retour</button>
  </div>
  ${body}
</body>
</html>`.value;
}

// ---------------------------------------------------------------------------
// Langue : attributs de la page, sélecteur, messages du script
// ---------------------------------------------------------------------------
/** Attributs de <html> : langue, sens d'écriture (arabe : de droite à gauche), couleur de l'association. */
export const htmlAttrs = (org: Record<string, string>): SafeHtml => {
  const l = currentLang();
  return html`lang="${l.code}" dir="${l.dir ?? 'ltr'}" style="--accent:${safeColor(org.org_color, '#4f46e5')}"`;
};

/** Messages affichés par /static/app.js (traduits comme le reste de la page). */
export const MSGS = (): SafeHtml =>
  html`data-msg-copied="Copié !" data-msg-prefilled="Coordonnées reprises : vérifiez-les avant d’envoyer." data-msg-prefill-none="Aucune coordonnée à reprendre."`;

/**
 * Sélecteur de langue (même bouton que les autres applications du portail : globe et nom de la
 * langue, liste déroulante). Les noms des langues sont écrits dans chaque langue, jamais traduits.
 */
export function langSelect(req: Request): SafeHtml {
  const langs = availableLanguages();
  if (langs.length < 2) return html``;
  const cur = currentLang().code;
  const next = safeNext(req.originalUrl) || '/';
  return html`<form method="post" action="/langue" class="lang-form">${csrf(req)}<input type="hidden" name="next" value="${next}">
    <label class="lang-select" title="Langue">${icon('globe')}<select name="lang" data-autosubmit aria-label="Langue">
      ${raw(langs.map((l) => `<option value="${escapeHtml(l.code)}" lang="${escapeHtml(l.code)}"${l.code === cur ? ' selected' : ''}>${escapeHtml(l.name)}</option>`).join(''))}
    </select></label><noscript><button class="btn btn-secondary btn-sm" type="submit">OK</button></noscript></form>`;
}

export const orgSettings = settings;
export { raw };
