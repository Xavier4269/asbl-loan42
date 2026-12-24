import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { waitUntil } from '@vercel/functions';
import { config } from './config.ts';
import { loadSettings, run, scalar, withContext } from './db/index.ts';
import { csrfMiddleware, requireStaff, sessionMiddleware } from './lib/auth.ts';
import { sqlNow } from './lib/format.ts';
import { html } from './lib/html.ts';
import { processOutbox } from './lib/mailer.ts';
import { portalDeletionSignal, syncPortalDeletions } from './lib/portal-deletions.ts';
import { deleteFiles } from './lib/storage.ts';
import { safeEqual } from './lib/security.ts';
import { appPage, publicPage } from './views/layout.ts';
import { empty } from './views/ui.ts';
import { runReminders } from './jobs/reminders.ts';

import langRoutes, { langMiddleware } from './routes/lang.ts';
import authRoutes from './routes/auth.ts';
import ssoRoutes from './routes/sso.ts';
import publicRoutes from './routes/public.ts';
import portalRoutes from './routes/portal.ts';
import webhookRoutes from './routes/webhooks.ts';
import dashboardRoutes from './routes/dashboard.ts';
import memberRoutes from './routes/members.ts';
import subscriptionRoutes from './routes/subscriptions.ts';
import financeRoutes from './routes/finance.ts';
import donationRoutes from './routes/donations.ts';
import invoiceRoutes from './routes/invoices.ts';
import eventRoutes from './routes/events.ts';
import stockRoutes from './routes/stock.ts';
import mailingRoutes from './routes/mailings.ts';
import reportRoutes from './routes/reports.ts';
import adminRoutes from './routes/admin.ts';
import documentRoutes from './routes/documents.ts';

/** Application Express, sans écoute réseau : utilisée par Vercel (api/index.js) et par le serveur local. */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.set('query parser', 'simple');

// Contexte par requête (utilisateur courant pour l'historique data_history)
app.use((_req, _res, next) => withContext(() => next()));

// ---------------------------------------------------------------------------
// En-têtes de sécurité
// ---------------------------------------------------------------------------
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src-elem 'self'",
      "style-src-attr 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      // Le portail est autorisé : « Se déconnecter » redirige vers lui (déconnexion unique)
      `form-action 'self' https://checkout.stripe.com${config.portal.url ? ' ' + new URL(config.portal.url).origin : ''}`,
      // Seul le portail peut afficher l'application dans un cadre (menu commun)
      `frame-ancestors ${config.portal.url ? new URL(config.portal.url).origin : "'none'"}`,
      "base-uri 'none'",
      "object-src 'none'",
      ...(config.secureCookies ? ['upgrade-insecure-requests'] : []),
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!config.portal.url) res.setHeader('X-Frame-Options', 'DENY'); // sinon frame-ancestors (ci-dessus) limite au portail
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  // Après chaque écriture, les e-mails mis en file sont envoyés (une fois les transactions validées)
  if (req.method === 'POST') res.on('finish', () => waitUntil(processOutbox().catch((e) => console.error('Envoi des e-mails', e))));
  next();
});

app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: config.isProd ? '7d' : 0, index: false, dotfiles: 'deny' }));
app.get('/robots.txt', (_req, res) => void res.type('text/plain').send('User-agent: *\nDisallow: /\nAllow: /adhesion\nAllow: /agenda\n'));
app.get('/sante', async (_req, res) => void res.json({ ok: true, db: (await scalar('SELECT 1')) === 1 }));

// ---------------------------------------------------------------------------
// Tâches planifiées (Vercel Cron) : relances, e-mails, nettoyage
// ---------------------------------------------------------------------------
export async function housekeeping(): Promise<void> {
  await run('DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?', sqlNow(), sqlNow(-config.sessionIdleMinutes * 60_000));
  await run('DELETE FROM user_tokens WHERE expires_at < ?', sqlNow(-7 * 86_400_000));
  await run('DELETE FROM rate_limits WHERE reset_at < now()');
}

app.get('/taches/quotidiennes', async (req, res) => {
  const auth = String(req.headers.authorization || '');
  if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) return void res.status(401).json({ error: 'non autorisé' });
  await loadSettings(true);
  await housekeeping();
  // Comptes supprimés sur le portail : copie locale effacée (rattrapage quotidien)
  const portail = await syncPortalDeletions().catch((e: Error) => ({ error: e.message }));
  // Effacement demandé : fiches dont la conservation légale est échue anonymisées, documents supprimés
  const rgpd = await scalar<{ anonymisees: number; fichiers: string[] }>('SELECT rgpd_anonymiser_echus()')
    .then(async (r) => {
      await deleteFiles(r?.fichiers ?? []).catch((e) => console.error('[rgpd] Suppression des documents', e));
      return { anonymisees: r?.anonymisees ?? 0 };
    })
    .catch((e: Error) => ({ error: e.message }));
  const reminders = await runReminders();
  await processOutbox();
  res.json({ ok: true, reminders, portail, rgpd });
});

// Le portail signale la suppression d'un compte : effacement immédiat (sans session ni jeton CSRF)
app.post('/sso/suppression-portail', portalDeletionSignal);

// Webhook Stripe : corps brut nécessaire pour vérifier la signature (avant tout autre parseur)
app.use('/webhooks', express.raw({ type: 'application/json', limit: '512kb' }), async (_req, _res, next) => {
  await loadSettings(true);
  next();
}, webhookRoutes);

app.use(express.urlencoded({ extended: false, limit: '300kb', parameterLimit: 3000 }));
app.use(sessionMiddleware);
app.use(csrfMiddleware);
// Langue de la requête (sélecteur, compte, navigateur) : traduction et formats de toute la suite
app.use(langMiddleware);
app.use((req, res, next) => {
  // Les pages authentifiées ne doivent pas être mises en cache
  if (req.user) res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.use(langRoutes);
app.use(ssoRoutes);
app.use(authRoutes);
app.use(publicRoutes);
app.use('/espace', portalRoutes);

const staff = express.Router();
staff.use(requireStaff);
staff.use(dashboardRoutes);
staff.use('/adherents', memberRoutes);
staff.use(subscriptionRoutes);
staff.use(financeRoutes);
staff.use('/dons', donationRoutes);
staff.use('/factures', invoiceRoutes);
staff.use('/evenements', eventRoutes);
staff.use('/inventaire', stockRoutes);
staff.use('/emailings', mailingRoutes);
staff.use('/statistiques', reportRoutes);
staff.use(documentRoutes);
staff.use(adminRoutes);
app.use(staff);

// ---------------------------------------------------------------------------
// 404 & erreurs
// ---------------------------------------------------------------------------
app.use((req: Request, res: Response) => {
  res.status(404);
  const body = empty('Page introuvable', "La page demandée n'existe pas ou a été déplacée.", html`<a class="btn btn-secondary" href="/">Retour à l'accueil</a>`);
  res.send(req.user && req.user.role !== 'membre' && !req.mfaPending ? appPage(req, res, 'Introuvable', body) : publicPage(req, res, 'Introuvable', body));
});

app.use((err: Error & { status?: number; code?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status ?? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
  const message = status >= 500 ? 'Une erreur inattendue est survenue. Elle a été journalisée.' : err.message;
  res.status(status);
  if (res.headersSent) return;
  const body = empty(status === 403 ? 'Accès refusé' : status === 404 ? 'Introuvable' : 'Erreur', message, html`<a class="btn btn-secondary" href="/">Retour</a>`);
  res.send(req.user && req.user.role !== 'membre' && !req.mfaPending ? appPage(req, res, 'Erreur', body) : publicPage(req, res, 'Erreur', body));
});

export default app;
