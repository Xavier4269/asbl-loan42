import { Router, type Request, type Response } from 'express';
import { config } from '../config.ts';
import { all, get, run, scalar, settings } from '../db/index.ts';
import { audit, destroySession, flash, rateLimited, readFlash, requireMember } from '../lib/auth.ts';
import { formatIban } from '../lib/belgium.ts';
import { eur, fmtDate, fmtLocalDateTime, initials, sqlNow, today } from '../lib/format.ts';
import { escapeHtml, html, raw } from '../lib/html.ts';
import { translateText } from '../lib/i18n.ts';
import { queueEmail } from '../lib/mailer.ts';
import { decrypt, mask } from '../lib/security.ts';
import { deleteFiles } from '../lib/storage.ts';
import { Form } from '../lib/validate.ts';
import { customFields, getMember, getType, memberName, subscriptionState, type Member } from '../services/members.ts';
import { renewalRequest } from '../services/payments.ts';
import { memberFields, parseMember } from '../views/memberForm.ts';
import { authPage, embedClass, homeSpace, htmlAttrs, langSelect, MSGS, portalMeta, spaceMenu, userSpaces } from '../views/layout.ts';
import { spaceBanner } from '../views/spaces.ts';
import { badge, btn, card, csrf, empty, field, icon, input, pageHeader, postBtn, stat } from '../views/ui.ts';
import { issueUserToken } from './auth.ts';
import { memberExport } from './members.ts';

const r = Router();

/** Mise en page de l'espace membre (navigation horizontale). */
export function portalPage(req: Request, res: Response, title: string, body: unknown): string {
  const s = settings();
  const f = readFlash(req, res);
  const spaces = userSpaces(req);
  const link = (href: string, label: string) => html`<a href="${href}" class="${req.originalUrl === href || (href !== '/espace' && req.originalUrl.startsWith(href)) ? 'active' : ''}">${label}</a>`;
  return '<!doctype html>' + html`<html ${htmlAttrs(s)}>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${translateText(title)} · ${s.org_name}</title><link rel="stylesheet" href="/static/app.css?v=8"><script src="/static/app.js?v=8" defer></script>${portalMeta(req)}</head>
<body class="portal${embedClass(req)}" ${MSGS()}>
  ${spaceBanner(req, spaces, 'perso', homeSpace(req))}
  <header class="public-head">
    <a class="brand" href="/espace"><span class="brand-logo">${initials(s.org_name)}</span><span class="brand-text"><strong>${s.org_name}</strong><small>Espace membre</small></span></a>
    <nav class="public-nav">
      ${link('/espace', 'Accueil')}${link('/espace/profil', 'Mon profil')}${link('/espace/cotisations', 'Cotisations')}${link('/espace/evenements', 'Événements')}${link('/compte/securite', 'Sécurité')}
      ${config.portal.url ? html`<a href="${config.portal.url}">Portail</a>` : ''}
      ${spaces.length > 1 ? spaceMenu(req, spaces, 'perso', 'down') : ''}
      ${langSelect(req)}
      <form method="post" action="/deconnexion">${csrf(req)}<button class="btn btn-secondary btn-sm" type="submit">${icon('logout')}Déconnexion</button></form>
    </nav>
  </header>
  <main class="public-main wide">
    ${f ? html`<div class="flash flash-${f.type}"><span>${raw(escapeHtml(translateText(f.text)))}</span></div>` : ''}
    ${body}
  </main>
</body></html>`.value;
}

// ---------------------------------------------------------------------------
// Activation de l'accès membre (sans révéler si l'adresse est connue)
// ---------------------------------------------------------------------------
r.get('/acces', (req, res) => {
  res.send(authPage(req, res, 'Accès membre', html`
    <h1>Activer mon espace membre</h1>
    <p class="muted">Indiquez l'adresse e-mail utilisée pour votre adhésion. Vous recevrez un lien pour choisir votre mot de passe.</p>
    <form method="post" action="/espace/acces" class="stack">${csrf(req)}
      ${field('Adresse e-mail', input('email', '', { type: 'email', required: true, autocomplete: 'email', autofocus: true }))}
      <button class="btn btn-primary btn-block" type="submit">Recevoir le lien</button>
    </form>
    <p class="auth-links"><a href="/connexion">J'ai déjà un mot de passe</a></p>`));
});

r.post('/acces', async (req, res) => {
  const f = new Form(req.body);
  const email = f.email('email');
  if (email && !await rateLimited(`access-ip:${req.clientIp}`, 5, 3600_000) && !await rateLimited(`access:${email}`, 3, 3600_000)) {
    const m = await get<Member>("SELECT * FROM members WHERE email = ? AND status IN ('draft','active') AND anonymized_at IS NULL ORDER BY status = 'active' DESC, id LIMIT 1", email);
    if (m) {
      let user = await get<{ id: number; role: string }>('SELECT id, role FROM users WHERE member_id = ? OR email = ?', m.id, email);
      if (!user) {
        const id = (await run("INSERT INTO users (email, name, role, member_id) VALUES (?, ?, 'membre', ?)", email, memberName(m), m.id)).id;
        user = { id, role: 'membre' };
        await audit(req, 'portal.account_created', 'member', m.id);
      }
      const link = await issueUserToken(user.id, user.role === 'membre' ? 'invite' : 'reset');
      await queueEmail({
        to: email,
        subject: `Votre espace membre — ${settings().org_name}`,
        text: `Bonjour ${m.first_name || ''},\n\nPour activer votre espace membre et choisir votre mot de passe, ouvrez ce lien (valable 7 jours) :\n${link}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`,
        kind: 'security',
        memberId: m.id,
      });
    }
  }
  flash(res, 'info', 'Si cette adresse correspond à une adhésion, un e-mail avec un lien d’activation vient d’être envoyé.');
  res.redirect('/connexion');
});

r.use(requireMember);

const me = async (req: Request): Promise<Member> => {
  const m = await getMember(req.user!.member_id!);
  if (!m) throw new Error('Fiche membre introuvable');
  return m;
};

// ---------------------------------------------------------------------------
// Accueil
// ---------------------------------------------------------------------------
r.get('/', async (req, res) => {
  const m = await me(req);
  const t = (await getType(m.type_id))!;
  const st = subscriptionState(m, t.subscription_required);
  const events = await all<{ title: string; slug: string; starts_at: string; location: string | null }>(
    "SELECT title, slug, starts_at, location FROM events WHERE status = 'published' AND substr(starts_at,1,10) >= ? ORDER BY starts_at LIMIT 3", today());
  const needsRenewal = t.subscription_required && t.amount_cents > 0 && st.key !== 'ok';
  res.send(portalPage(req, res, 'Mon espace', html`
    ${pageHeader(`Bonjour ${m.first_name || memberName(m)}`, { subtitle: `Membre ${m.ref} · ${t.label}` })}
    ${m.status === 'draft' ? html`<div class="flash flash-info"><span>Votre adhésion est en attente de validation par l'association.</span></div>` : ''}
    <div class="stats">
      ${stat('Statut', m.status === 'active' ? 'Membre actif' : m.status === 'draft' ? 'En attente' : 'Inactif')}
      ${stat('Cotisation', st.label, { tone: st.tone === 'green' ? 'green' : st.tone === 'red' ? 'red' : undefined })}
      ${stat("Valable jusqu'au", fmtDate(m.subscription_end))}
    </div>
    <div class="grid-2">
      ${card('Ma cotisation', html`
        <p>${badge(st.label, st.tone)} ${m.subscription_end ? html`Échéance : <strong>${fmtDate(m.subscription_end)}</strong>` : ''}</p>
        ${needsRenewal ? html`<form method="post" action="/espace/renouveler">${csrf(req)}<button class="btn btn-primary" type="submit">${icon('refresh')}Renouveler ma cotisation (${eur(t.amount_cents)})</button></form>` : html`<p class="muted">Rien à régler pour le moment. Merci !</p>`}
        <p class="actions-row">${btn('Ma carte de membre', '/espace/carte', { icon: 'idcard' })}${btn('Historique', '/espace/cotisations', { tone: 'ghost' })}</p>`)}
      ${card('Prochains événements', events.length ? html`<ul class="list">${events.map((e) => html`<li><a href="/agenda/${e.slug}"><strong>${e.title}</strong><span class="muted small">${fmtLocalDateTime(e.starts_at)}${e.location ? ` · ${e.location}` : ''}</span></a></li>`)}</ul>` : html`<p class="muted">Aucun événement programmé.</p>`, { actions: btn('Agenda', '/agenda', { tone: 'ghost' }) })}
    </div>`));
});

r.post('/renouveler', async (req, res) => {
  const pr = await renewalRequest(req.user!.member_id!);
  if (!pr) {
    flash(res, 'info', 'Aucune cotisation à régler.');
    return void res.redirect('/espace');
  }
  res.redirect(`/payer/${pr.token}`);
});

// ---------------------------------------------------------------------------
// Profil
// ---------------------------------------------------------------------------
async function profilePage(req: Request, res: Response, m: Member, errors: Record<string, string> = {}): Promise<string> {
  const iban = decrypt(m.iban_enc);
  return portalPage(req, res, 'Mon profil', html`
    ${pageHeader('Mon profil', { subtitle: 'Vos informations personnelles. Mettez-les à jour à tout moment.' })}
    <form method="post" action="/espace/profil" class="card card-body stack">${csrf(req)}
      ${await memberFields({ mode: 'portal', m: { ...m, iban: iban ? mask(formatIban(iban)) : '' }, types: [], errors, fields: await customFields(false) })}
      <div><button class="btn btn-primary" type="submit">Enregistrer</button></div>
    </form>
    ${card('Mes données (RGPD)', html`
      <p>Vous pouvez télécharger l'ensemble des données que nous détenons à votre sujet, ou les supprimer.</p>
      <div class="actions-row">
        ${btn('Télécharger mes données (JSON)', '/espace/donnees.json', { icon: 'download' })}
        ${m.deletion_requested_at ? badge(translateText(`Suppression demandée le ${fmtDate(m.deletion_requested_at)}`), 'amber') : postBtn(req, '/espace/suppression', 'Supprimer mes données personnelles', { tone: 'danger', confirm: "Supprimer définitivement vos données personnelles et fermer votre espace membre ? Vos cotisations, dons et factures restent conservés le temps exigé par la loi, avec seulement votre nom et votre adresse. Action irréversible." })}
      </div>`)}
  `);
}

r.get('/profil', async (req, res) => void res.send(await profilePage(req, res, await me(req))));

r.post('/profil', async (req, res) => {
  const m = await me(req);
  const f = new Form(req.body);
  const data = await parseMember(f, 'portal', [], await customFields(false), m);
  if (!f.ok) return void res.status(400).send(await profilePage(req, res, { ...m, ...data } as Member, f.errors));
  const changed = Object.entries(data).filter(([k, v]) => v !== undefined && (m as unknown as Record<string, unknown>)[k] !== v).map(([k]) => k);
  const merged = { ...m, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) } as Member;
  await run(
    `UPDATE members SET civility = ?, first_name = ?, last_name = ?, company = ?, company_number = ?, email = ?, phone = ?, mobile = ?, address = ?,
      postal_code = ?, city = ?, region = ?, country = ?, birth_date = ?, iban_enc = ?, newsletter_consent = ?, public_profile = ?, note_public = ?, custom_json = ?, updated_at = ? WHERE id = ?`,
    merged.civility, merged.first_name, merged.last_name, merged.company, merged.company_number, merged.email, merged.phone, merged.mobile, merged.address,
    merged.postal_code, merged.city, merged.region, merged.country, merged.birth_date, merged.iban_enc, merged.newsletter_consent, merged.public_profile, merged.note_public,
    merged.custom_json, sqlNow(), m.id,
  );
  await audit(req, 'portal.profile_updated', 'member', m.id, { fields: changed.filter((k) => !k.endsWith('_enc')) });
  flash(res, 'success', 'Vos informations ont été mises à jour.');
  res.redirect('/espace/profil');
});

r.get('/donnees.json', async (req, res) => {
  const m = await me(req);
  await audit(req, 'gdpr.self_export', 'member', m.id);
  res.setHeader('Content-Disposition', `attachment; filename="mes-donnees-${m.ref}.json"`);
  res.json(await memberExport(m.id));
});

// Effacement des données personnelles, immédiat : compte fermé et anonymisé ; la fiche garde
// seulement le minimum légal (nom, adresse) tant que cotisations, dons ou factures doivent être
// conservés, puis est anonymisée automatiquement (voir supabase/migrations/0005_anonymisation_rgpd.sql).
// L'association est prévenue par e-mail par la fonction SQL.
r.post('/suppression', async (req, res) => {
  const m = await me(req);
  await audit(req, 'gdpr.deletion_requested', 'member', m.id);
  const result = await scalar<{ fiche?: string; jusqu_au?: string; fichiers?: string[] } | null>(
    'SELECT anonymiser_compte(?, ?)', req.user!.id, 'espace');
  await deleteFiles(result?.fichiers ?? []).catch((e) => console.error('Suppression des documents', e));
  await destroySession(req, res);
  flash(res, 'success', result?.fiche === 'minimum_legal' && result.jusqu_au
    ? `Vos données personnelles ont été effacées et votre espace membre est fermé. Seuls votre nom et votre adresse restent liés à vos cotisations, dons et factures, comme la loi l'exige, jusqu'au ${fmtDate(result.jusqu_au)} ; ils seront ensuite effacés automatiquement.`
    : 'Vos données personnelles ont été effacées et votre espace membre est fermé.');
  res.redirect('/connexion');
});

// ---------------------------------------------------------------------------
// Cotisations, carte, événements
// ---------------------------------------------------------------------------
r.get('/cotisations', async (req, res) => {
  const m = await me(req);
  const subs = await all<{ id: number; date_start: string; date_end: string; amount_cents: number; receipt_ref: string | null; type_label: string }>(
    'SELECT s.*, t.label AS type_label FROM subscriptions s LEFT JOIN member_types t ON t.id = s.type_id WHERE s.member_id = ? ORDER BY s.date_start DESC', m.id);
  const donations = await all<{ ref: string; date: string; amount_cents: number; status: string }>("SELECT ref, date, amount_cents, status FROM donations WHERE member_id = ? AND status = 'paid' ORDER BY date DESC", m.id);
  res.send(portalPage(req, res, 'Mes cotisations', html`
    ${pageHeader('Mes cotisations et dons')}
    ${card('Cotisations', subs.length ? html`<table class="table"><thead><tr><th>Période</th><th>Type</th><th class="right">Montant</th><th></th></tr></thead><tbody>
      ${subs.map((s) => html`<tr><td>${fmtDate(s.date_start)} → ${fmtDate(s.date_end)}</td><td>${s.type_label ?? '—'}</td><td class="right">${eur(s.amount_cents)}</td>
      <td class="right">${s.amount_cents > 0 ? html`<a class="btn btn-ghost btn-sm" href="/espace/cotisations/${s.id}/recu">${icon('printer')}Reçu</a>` : ''}</td></tr>`)}
    </tbody></table>` : empty('Aucune cotisation', 'Votre historique apparaîtra ici.'), { flush: true })}
    ${donations.length ? card('Dons', html`<table class="table"><tbody>${donations.map((d) => html`<tr><td>${d.ref}</td><td>${fmtDate(d.date)}</td><td class="right">${eur(d.amount_cents)}</td></tr>`)}</tbody></table>`, { flush: true }) : ''}
  `));
});

r.get('/cotisations/:id/recu', async (req, res, next) => {
  const { subscriptionReceipt } = await import('./subscriptions.ts');
  const sub = await get<{ member_id: number }>('SELECT member_id FROM subscriptions WHERE id = ?', Number(req.params.id));
  if (!sub || sub.member_id !== req.user!.member_id) return next();
  res.send(await subscriptionReceipt(Number(req.params.id)));
});

r.get('/carte', async (req, res) => {
  const { memberCard } = await import('./members.ts');
  res.send(await memberCard((await me(req)).id));
});

r.get('/evenements', async (req, res) => {
  const m = await me(req);
  const regs = await all<{ title: string; slug: string; starts_at: string; seats: number; status: string; paid: number; amount_cents: number }>(
    `SELECT e.title, e.slug, e.starts_at, r.seats, r.status, r.paid, r.amount_cents FROM event_registrations r JOIN events e ON e.id = r.event_id
     WHERE r.member_id = ? OR r.email = ? ORDER BY e.starts_at DESC`, m.id, m.email ?? '');
  res.send(portalPage(req, res, 'Mes événements', html`
    ${pageHeader('Mes inscriptions', { actions: btn("Voir l'agenda", '/agenda', { tone: 'primary', icon: 'calendar' }) })}
    ${card('', regs.length ? html`<table class="table"><thead><tr><th>Événement</th><th>Date</th><th>Places</th><th>Statut</th></tr></thead><tbody>
      ${regs.map((x) => html`<tr><td><a href="/agenda/${x.slug}">${x.title}</a></td><td>${fmtLocalDateTime(x.starts_at)}</td><td>${x.seats}</td>
        <td>${x.status === 'cancelled' ? badge('Annulée', 'gray') : x.amount_cents && !x.paid ? badge('Paiement en attente', 'amber') : badge('Confirmée', 'green')}</td></tr>`)}
    </tbody></table>` : empty('Aucune inscription', 'Inscrivez-vous à nos prochains événements depuis l’agenda.'), { flush: true })}
  `));
});

export default r;
