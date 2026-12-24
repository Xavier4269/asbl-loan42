import { Router, type Request, type Response } from 'express';
import QRCode from 'qrcode';
import { config, stripeEnabled } from '../config.ts';
import { all, get, nextRef, run, scalar, setting, settings } from '../db/index.ts';
import { audit, flash, isEmbedded, rateLimited } from '../lib/auth.ts';
import { epcPayload, formatCompanyNumber, formatIban, isValidCompanyNumber } from '../lib/belgium.ts';
import { COUNTRIES, eur, fmtDate, fmtLocalDateTime, moneyInput, splitFullName, sqlNow, today } from '../lib/format.ts';
import { html, nl2br, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { queueEmail } from '../lib/mailer.ts';
import { clearPortalPrefill, readPortalPrefill } from '../lib/portal-sso.ts';
import { hmac, safeEqual } from '../lib/security.ts';
import { createCheckout, retrieveCheckout } from '../lib/stripe.ts';
import { Form, qs } from '../lib/validate.ts';
import { activeTypes, createMember, customFields, getMember, getType, memberName, nextPeriod, setMemberStatus, subscriptionState, type Member, type MemberType } from '../services/members.ts';
import { createPaymentRequest, fulfillRequest, getRequestByToken, renewalRequest } from '../services/payments.ts';
import { publicPage } from '../views/layout.ts';
import { countryOptions, memberFields, NATURES, parseMember } from '../views/memberForm.ts';
import { badge, card, checkbox, csrf, empty, field, icon, input, moneyInputField, prefillBox, regionInput, select, textarea } from '../views/ui.ts';

const r = Router();

const HONEYPOT = html`<div class="hp" aria-hidden="true"><label>Ne pas remplir<input name="website" tabindex="-1" autocomplete="off"></label></div>`;
const isBot = (req: Request) => typeof req.body?.website === 'string' && req.body.website !== '';

async function notifyOrg(subject: string, text: string): Promise<void> {
  const to = setting('org_email');
  if (to) await queueEmail({ to, subject, text, kind: 'notification' });
}

// ---------------------------------------------------------------------------
// Adhésion en ligne
// ---------------------------------------------------------------------------
const publicTypes = async (): Promise<MemberType[]> => (await activeTypes()).filter((t) => t.public_signup);

async function signupPage(req: Request, res: Response, m: Partial<Member> = {}, errors: Record<string, string> = {}, extra: { amount?: string; consent?: boolean } = {}): Promise<string> {
  const s = settings();
  const types = await publicTypes();
  if (s.public_signup_enabled !== '1' || !types.length) {
    return publicPage(req, res, 'Adhésion', empty('Adhésions fermées', "Les adhésions en ligne ne sont pas ouvertes pour le moment. Contactez l'association.", s.org_email ? html`<a class="btn btn-secondary" href="mailto:${s.org_email}">${s.org_email}</a>` : ''));
  }
  const hasFree = types.some((t) => t.free_amount);
  // Arrivée depuis le portail : ses coordonnées sont proposées (page privée, jamais mise en cache)
  const prefill = readPortalPrefill(req);
  if (prefill) res.setHeader('Cache-Control', 'private, no-store');
  const body = html`
    <div class="hero">
      <div class="hero-title">
        <h1>Devenir membre de ${s.org_name}</h1>
        <a class="btn btn-secondary" href="/soutenir">${icon('heart')}ou faire un don</a>
      </div>
      <p>${s.signup_intro}</p>
    </div>
    <div class="type-cards">${types.map((t) => html`<div class="type-card">
      <span class="dot" style="background:${safeColor(t.color)}"></span>
      <strong>${t.label}</strong>
      <span class="price">${t.subscription_required ? (t.amount_cents ? eur(t.amount_cents) : 'Gratuit') : 'Sans cotisation'}${t.subscription_required && t.amount_cents ? html`<small> / ${s.subscription_mode === 'calendar' ? 'année civile' : `${t.duration_months} mois`}</small>` : ''}</span>
      ${t.description ? html`<p>${t.description}</p>` : ''}
      ${t.free_amount ? html`<p class="muted small">Montant libre (minimum ${eur(t.amount_cents)})</p>` : ''}
    </div>`)}</div>
    ${Object.keys(errors).length ? html`<div class="flash flash-error"><span>Veuillez corriger les champs signalés.</span></div>` : ''}
    <form method="post" action="/adhesion" class="card card-body stack form-public" novalidate>
      ${csrf(req)}${HONEYPOT}
      ${await memberFields({ mode: 'public', m, types, errors, fields: await customFields(true), prefill })}
      ${hasFree ? field('Montant de cotisation (si montant libre)', moneyInputField('amount', extra.amount ?? ''), { error: errors.amount, hint: 'Laissez vide pour le montant standard.' }) : ''}
      <fieldset class="form-section"><legend>Consentement<em class="req" aria-hidden="true">*</em></legend>
        ${checkbox('consent', extra.consent, html`J'accepte que mes données soient traitées par ${s.org_name} pour la gestion de mon adhésion, conformément à la <a href="/confidentialite" target="_blank">politique de protection des données</a>.`)}
        ${errors.consent ? html`<span class="field-error">${errors.consent}</span>` : ''}
      </fieldset>
      <button class="btn btn-primary btn-lg" type="submit">Envoyer ma demande d'adhésion ${icon('arrow')}</button>
    </form>`;
  return publicPage(req, res, 'Adhésion', body);
}

r.get('/adhesion', async (req, res) => {
  const typeId = Number(req.query.type) || undefined;
  res.send(await signupPage(req, res, { type_id: typeId, country: 'BE' }));
});

r.post('/adhesion', async (req, res) => {
  if (setting('public_signup_enabled') !== '1') return void res.redirect('/adhesion');
  if (isBot(req)) return void res.redirect('/adhesion/merci');
  if (await rateLimited(`signup:${req.clientIp}`, 10, 3600_000)) return void res.status(429).send(publicPage(req, res, 'Adhésion', empty('Trop de demandes', 'Merci de réessayer plus tard.')));

  const f = new Form(req.body);
  const types = await publicTypes();
  const data = await parseMember(f, 'public', types, await customFields(true));
  const consent = f.bool('consent');
  if (!consent) f.error('consent', 'Votre consentement est nécessaire pour traiter votre adhésion.');
  const type = types.find((t) => t.id === data.type_id);
  let amount = type?.amount_cents ?? 0;
  if (type?.free_amount && f.raw('amount').trim()) {
    const a = f.money('amount', { min: type.amount_cents });
    if (a !== null) amount = a;
  }
  if (!f.ok || !type) return void res.status(400).send(await signupPage(req, res, data, f.errors, { amount: f.raw('amount'), consent }));
  clearPortalPrefill(res); // demande valable : les coordonnées du portail ne sont plus utiles

  const s = settings();
  // Adresse déjà connue : pas de doublon, on renvoie un lien de renouvellement (sans révéler l'existence du compte à l'écran)
  const existing = await get<Member>("SELECT * FROM members WHERE email = ? AND anonymized_at IS NULL AND status IN ('draft','active') ORDER BY id LIMIT 1", data.email);
  if (existing) {
    const pr = await renewalRequest(existing.id);
    await queueEmail({
      to: existing.email!,
      subject: `Votre adhésion à ${s.org_name}`,
      text: `Bonjour ${existing.first_name || ''},\n\nUne demande d'adhésion a été faite avec votre adresse, mais vous êtes déjà enregistré(e) (référence ${existing.ref}).` +
        (pr ? `\n\nPour renouveler votre cotisation : ${config.baseUrl}/payer/${pr.token}` : '') +
        `\n\nVotre espace membre : ${config.baseUrl}/espace/acces`,
      kind: 'system',
      memberId: existing.id,
    });
    return void res.redirect('/adhesion/merci');
  }

  const id = await createMember({ ...data, type_id: type.id, status: 'draft', gdpr_consent_at: sqlNow() } as Member, 'public');
  const m = (await get<Member>('SELECT * FROM members WHERE id = ?', id))!;
  await audit(req, 'member.public_signup', 'member', id);

  if (type.auto_validate && (!type.subscription_required || amount === 0)) await setMemberStatus(id, 'active');

  await notifyOrg(`Nouvelle demande d'adhésion : ${memberName(m)}`, `Une nouvelle demande d'adhésion a été reçue.\n\n${memberName(m)} — ${m.email}\nType : ${type.label}\n\nFiche : ${config.baseUrl}/adherents/${id}`);

  if (type.subscription_required && amount > 0) {
    const period = nextPeriod(m, type);
    const pr = await createPaymentRequest({
      purpose: 'subscription', refId: type.id, memberId: id, email: m.email, amountCents: amount,
      description: `Cotisation ${type.label} — ${memberName(m)} (${fmtDate(period.start)} → ${fmtDate(period.end)})`,
    });
    await queueEmail({
      to: m.email!,
      subject: `Votre demande d'adhésion à ${s.org_name}`,
      text: `Bonjour ${m.first_name},\n\nMerci pour votre demande d'adhésion (référence ${m.ref}).\n\nPour la finaliser, réglez votre cotisation de ${eur(amount)} :\n${config.baseUrl}/payer/${pr.token}\n\nOu par virement sur ${s.org_iban ? formatIban(s.org_iban) : 'le compte de l’association'} avec la communication structurée ${pr.structured_ref}.`,
      kind: 'system',
      memberId: id,
    });
    flash(res, 'success', 'Votre demande a bien été enregistrée. Il ne reste plus qu’à régler votre cotisation.');
    return void res.redirect(`/payer/${pr.token}`);
  }

  await queueEmail({
    to: m.email!,
    subject: `Votre demande d'adhésion à ${s.org_name}`,
    text: `Bonjour ${m.first_name},\n\nMerci pour votre demande d'adhésion (référence ${m.ref}). Nous reviendrons vers vous rapidement.`,
    kind: 'system',
    memberId: id,
  });
  res.redirect('/adhesion/merci');
});

r.get('/adhesion/merci', (req, res) => {
  res.send(publicPage(req, res, 'Merci', html`<div class="card card-body center-box">
    <div class="success-icon">${icon('check')}</div>
    <h1>Merci !</h1>
    <p>Votre demande a bien été enregistrée. Un e-mail de confirmation vous a été envoyé.</p>
    <p class="muted">Vous pourrez ensuite activer votre <a href="/espace/acces">espace membre</a> pour suivre vos cotisations.</p>
  </div>`));
});

// ---------------------------------------------------------------------------
// Annuaire public des membres
// ---------------------------------------------------------------------------
r.get('/annuaire', async (req, res) => {
  if (setting('public_directory_enabled') !== '1') return void res.status(404).send(publicPage(req, res, 'Annuaire', empty('Annuaire indisponible', "L'annuaire public n'est pas activé.")));
  const q = qs(req.query.q);
  const like = `%${q}%`;
  const rows = await all<Member & { type_label: string; type_color: string }>(
    `SELECT m.*, t.label AS type_label, t.color AS type_color FROM members m JOIN member_types t ON t.id = m.type_id
     WHERE m.status = 'active' AND m.public_profile = 1 AND m.anonymized_at IS NULL
       AND (? = '' OR m.first_name ILIKE ? OR m.last_name ILIKE ? OR m.company ILIKE ? OR m.city ILIKE ?)
     ORDER BY COALESCE(m.company, m.last_name), m.first_name LIMIT 500`,
    q, like, like, like, like,
  );
  res.send(publicPage(req, res, 'Annuaire des membres', html`
    <div class="hero"><h1>Annuaire des membres</h1><p>Les membres qui ont choisi d'apparaître publiquement.</p></div>
    <form class="search-public" method="get">${icon('search')}<input name="q" value="${q}" placeholder="Nom, organisation, ville…" maxlength="100"></form>
    ${rows.length ? html`<div class="dir-grid">${rows.map((m) => html`<article class="dir-card">
      <span class="avatar lg">${memberName(m).slice(0, 1)}</span>
      <div><strong>${memberName(m)}</strong>
      <span class="muted small">${[m.city, m.type_label].filter(Boolean).join(' · ')}</span>
      ${m.note_public ? html`<p>${m.note_public}</p>` : ''}</div>
    </article>`)}</div>` : empty('Aucun résultat', 'Aucun membre ne correspond à votre recherche.')}
  `, { wide: true }));
});

// ---------------------------------------------------------------------------
// Vérification de carte de membre (QR code)
// ---------------------------------------------------------------------------
r.get('/verifier/:token', async (req, res) => {
  const t = req.params.token;
  const m = /^[A-Za-z0-9_-]{20,40}$/.test(t)
    ? await get<Member & { subscription_required: number; type_label: string }>(
        'SELECT m.*, mt.subscription_required, mt.label AS type_label FROM members m JOIN member_types mt ON mt.id = m.type_id WHERE m.card_token = ? AND m.anonymized_at IS NULL', t)
    : undefined;
  if (!m) return void res.status(404).send(publicPage(req, res, 'Vérification', empty('Carte inconnue', "Cette carte de membre n'est pas reconnue.")));
  const st = subscriptionState(m, m.subscription_required);
  const valid = m.status === 'active' && (st.key === 'ok' || st.key === 'expiring' || st.key === 'exempt');
  res.send(publicPage(req, res, 'Vérification de carte', html`<div class="card card-body center-box">
    <div class="${valid ? 'success-icon' : 'error-icon'}">${icon(valid ? 'check' : 'x')}</div>
    <h1>${valid ? 'Membre en règle' : 'Adhésion non valide'}</h1>
    <p><strong>${memberName(m)}</strong> · ${m.ref}</p>
    <p class="muted">${m.type_label}${m.subscription_end ? ` · cotisation valable jusqu'au ${fmtDate(m.subscription_end)}` : ''}</p>
    <p class="muted small">Vérifié le ${fmtDate(today())}</p>
  </div>`));
});

// ---------------------------------------------------------------------------
// Agenda & inscriptions aux événements
// ---------------------------------------------------------------------------
interface EventRow { id: number; title: string; slug: string; description: string | null; location: string | null; starts_at: string; ends_at: string | null; capacity: number | null; price_cents: number; member_price_cents: number | null; status: string }

const seatsTaken = async (eventId: number): Promise<number> =>
  await scalar("SELECT COALESCE(SUM(seats), 0) FROM event_registrations WHERE event_id = ? AND status <> 'cancelled'", eventId);

r.get('/agenda', async (req, res) => {
  const events = await all<EventRow>("SELECT * FROM events WHERE status = 'published' AND substr(starts_at, 1, 10) >= ? ORDER BY starts_at", today());
  res.send(publicPage(req, res, 'Agenda', html`
    <div class="hero"><h1>Agenda</h1><p>Nos prochains événements et activités.</p></div>
    ${events.length ? html`<div class="event-list">${events.map((e) => {
      const [y, mo, d] = e.starts_at.slice(0, 10).split('-');
      return html`<a class="event-card" href="/agenda/${e.slug}">
        <span class="event-date"><b>${d}</b><small>${['janv', 'févr', 'mars', 'avr', 'mai', 'juin', 'juil', 'août', 'sept', 'oct', 'nov', 'déc'][Number(mo) - 1]} ${y}</small></span>
        <span><strong>${e.title}</strong><span class="muted small">${fmtLocalDateTime(e.starts_at)}${e.location ? ` · ${e.location}` : ''}</span></span>
        <span class="price">${e.price_cents ? eur(e.price_cents) : 'Gratuit'}</span>
      </a>`;
    })}</div>` : empty('Aucun événement à venir', 'Revenez bientôt !')}
  `));
});

async function eventPage(req: Request, res: Response, e: EventRow, errors: Record<string, string> = {}, v: Record<string, string> = {}): Promise<string> {
  const taken = await seatsTaken(e.id);
  const left = e.capacity ? Math.max(0, e.capacity - taken) : null;
  const open = e.status === 'published' && (left === null || left > 0) && e.starts_at.slice(0, 10) >= today();
  return publicPage(req, res, e.title, html`
    <div class="hero"><span class="muted">${fmtLocalDateTime(e.starts_at)}${e.ends_at ? ` → ${fmtLocalDateTime(e.ends_at)}` : ''}</span><h1>${e.title}</h1>
      ${e.location ? html`<p>${icon('globe')} ${e.location}</p>` : ''}</div>
    <div class="grid-2-1">
      ${card('', html`<div class="prose">${nl2br(e.description)}</div>`)}
      ${card('Inscription', open ? html`
        <p class="price-lg">${e.price_cents ? eur(e.price_cents) : 'Gratuit'}${e.member_price_cents !== null && e.member_price_cents !== e.price_cents ? html`<small> · membres : ${eur(e.member_price_cents)}</small>` : ''}</p>
        ${left !== null ? html`<p class="muted small">${left} place${left > 1 ? 's' : ''} restante${left > 1 ? 's' : ''}</p>` : ''}
        <form method="post" action="/agenda/${e.slug}" class="stack">${csrf(req)}${HONEYPOT}
          ${field('Nom complet', input('name', v.name, { required: true, autocomplete: 'name', maxlength: 120 }), { required: true, error: errors.name })}
          ${field('E-mail', input('email', v.email, { type: 'email', required: true, autocomplete: 'email' }), { required: true, error: errors.email, hint: e.member_price_cents !== null ? "Utilisez l'adresse de votre adhésion pour bénéficier du tarif membre." : undefined })}
          ${field('Téléphone', input('phone', v.phone, { type: 'tel', maxlength: 30 }))}
          ${field('Nombre de places', input('seats', v.seats ?? '1', { type: 'number', min: 1, max: Math.min(10, left ?? 10) }), { error: errors.seats })}
          ${checkbox('consent', v.consent, html`J'accepte le traitement de mes données pour la gestion de cette inscription (<a href="/confidentialite" target="_blank">en savoir plus</a>).`)}
          ${errors.consent ? html`<span class="field-error">${errors.consent}</span>` : ''}
          <button class="btn btn-primary btn-block" type="submit">S'inscrire</button>
        </form>` : html`<p>${badge(e.status === 'cancelled' ? 'Annulé' : 'Inscriptions fermées', 'gray')}</p>`)}
    </div>`);
}

const publishedEvent = async (slug: string) => await get<EventRow>("SELECT * FROM events WHERE slug = ? AND status IN ('published','closed','cancelled')", slug);

r.get('/agenda/:slug', async (req, res) => {
  const e = await publishedEvent(req.params.slug);
  if (!e) return void res.status(404).send(publicPage(req, res, 'Événement', empty('Événement introuvable', "Cet événement n'existe pas ou n'est plus disponible.")));
  res.send(await eventPage(req, res, e));
});

r.post('/agenda/:slug', async (req, res) => {
  const e = await publishedEvent(req.params.slug);
  if (!e || e.status !== 'published') return void res.redirect('/agenda');
  if (isBot(req)) return void res.redirect(`/agenda/${e.slug}`);
  if (await rateLimited(`event:${req.clientIp}`, 20, 3600_000)) return void res.status(429).send(publicPage(req, res, 'Inscription', empty('Trop de demandes', 'Merci de réessayer plus tard.')));
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 120 });
  const email = f.email('email', { required: true });
  const phone = f.text('phone', { max: 30 });
  const seats = f.int('seats', { required: true, min: 1, max: 10 }) ?? 1;
  if (!f.bool('consent')) f.error('consent', 'Votre consentement est nécessaire.');
  const left = e.capacity ? e.capacity - await seatsTaken(e.id) : null;
  if (left !== null && seats > left) f.error('seats', `Il ne reste que ${Math.max(0, left)} place(s).`);
  if (!f.ok) return void res.status(400).send(await eventPage(req, res, e, f.errors, { name: f.raw('name'), email: f.raw('email'), phone: f.raw('phone'), seats: f.raw('seats'), consent: f.raw('consent') }));

  const member = await get<Member & { subscription_required: number }>(
    "SELECT m.*, mt.subscription_required FROM members m JOIN member_types mt ON mt.id = m.type_id WHERE m.email = ? AND m.status = 'active' LIMIT 1", email);
  const isMember = !!member && ['ok', 'expiring', 'exempt'].includes(subscriptionState(member, member.subscription_required).key);
  const unit = isMember && e.member_price_cents !== null ? e.member_price_cents : e.price_cents;
  const amount = unit * seats;
  const regId = (await run(
    'INSERT INTO event_registrations (event_id, member_id, name, email, phone, seats, amount_cents, status, paid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    e.id, member?.id ?? null, name, email, phone, seats, amount, amount > 0 ? 'pending' : 'confirmed', amount > 0 ? 0 : 1,
  )).id;
  await audit(req, 'event.registration', 'event', e.id, { registration: regId });
  const s = settings();
  if (amount > 0) {
    const pr = await createPaymentRequest({ purpose: 'event', refId: regId, memberId: member?.id, email, amountCents: amount, description: `${e.title} — ${seats} place(s) — ${name}`, validDays: 30 });
    await queueEmail({ to: email!, subject: `Inscription : ${e.title}`, text: `Bonjour ${name},\n\nVotre inscription à « ${e.title} » (${fmtLocalDateTime(e.starts_at)}) est enregistrée.\nPour la confirmer, réglez ${eur(amount)} :\n${config.baseUrl}/payer/${pr.token}\n\nCommunication structurée : ${pr.structured_ref}`, kind: 'event', memberId: member?.id });
    return void res.redirect(`/payer/${pr.token}`);
  }
  await queueEmail({ to: email!, subject: `Inscription confirmée : ${e.title}`, text: `Bonjour ${name},\n\nVotre inscription à « ${e.title} » est confirmée.\nQuand : ${fmtLocalDateTime(e.starts_at)}${e.location ? `\nOù : ${e.location}` : ''}\n\nÀ bientôt !\n${s.org_name}`, kind: 'event', memberId: member?.id });
  res.send(publicPage(req, res, 'Inscription confirmée', html`<div class="card card-body center-box"><div class="success-icon">${icon('check')}</div><h1>Inscription confirmée</h1><p>Un e-mail de confirmation vous a été envoyé.</p><a class="btn btn-secondary" href="/agenda">Retour à l'agenda</a></div>`));
});

// ---------------------------------------------------------------------------
// Dons en ligne
// ---------------------------------------------------------------------------
/**
 * Coordonnées proposées au donateur (remplies seulement s'il clique) : sa fiche s'il est connecté
 * comme membre, sinon celles du portail s'il en arrive, sinon le nom et l'e-mail de son compte.
 */
async function donorPrefill(req: Request): Promise<SafeHtml | null> {
  const u = req.user && !req.mfaPending ? req.user : null;
  const m = u?.member_id ? await getMember(u.member_id) : undefined;
  if (m && !m.anonymized_at) {
    return prefillBox('Vous êtes connecté(e) : vous pouvez reprendre les coordonnées de votre fiche membre.', 'Remplir avec mes coordonnées', {
      nature: m.nature, first_name: m.first_name, last_name: m.last_name, company: m.company, company_number: m.company_number, email: m.email, address: m.address, postal_code: m.postal_code, city: m.city, region: m.region, country: m.country,
    });
  }
  const p = readPortalPrefill(req);
  if (p) {
    return prefillBox('Vous êtes inscrit(e) sur le portail : vous pouvez reprendre les coordonnées que vous y avez saisies.', 'Remplir avec mes coordonnées du portail', {
      first_name: p.first_name, last_name: p.last_name, email: p.email, address: p.address, postal_code: p.postal_code, city: p.city, country: p.country,
    });
  }
  if (u) {
    const [first_name, last_name] = splitFullName(u.name);
    return prefillBox('Vous êtes connecté(e) : vous pouvez reprendre le nom et l’e-mail de votre compte.', 'Remplir avec mes coordonnées', { first_name, last_name, email: u.email });
  }
  return null;
}

async function donatePage(req: Request, res: Response, errors: Record<string, string> = {}, v: Record<string, string> = {}): Promise<string> {
  const s = settings();
  const approved = s.org_tax_approved === '1';
  const prefill = await donorPrefill(req);
  if (prefill) res.setHeader('Cache-Control', 'private, no-store'); // page personnelle : jamais mise en cache
  return publicPage(req, res, 'Faire un don', html`
    <div class="hero"><h1>Soutenir ${s.org_name}</h1><p>Chaque don nous aide à poursuivre notre mission.${approved ? ' Les dons de 40 € ou plus par année civile donnent droit à une réduction d’impôt de 45 %.' : ''}</p></div>
    <form method="post" action="/soutenir" class="card card-body stack form-public">${csrf(req)}${HONEYPOT}
      <div class="amount-picks">${[10, 25, 50, 100, 250].map((a) => html`<button type="button" class="pick" data-amount="${a}">${a} €</button>`)}</div>
      ${field('Montant du don', moneyInputField('amount', v.amount ?? '', true), { required: true, error: errors.amount })}
      ${prefill}
      <div class="grid-2">
        ${field('Je suis', select('nature', NATURES, v.nature ?? 'physique', { required: true }), { required: true, error: errors.nature })}
      </div>
      <div class="grid-2">
        ${field('Prénom', input('first_name', v.first_name, { required: true, autocomplete: 'given-name', maxlength: 60 }), { required: true, error: errors.first_name })}
        ${field('Nom', input('last_name', v.last_name, { required: true, autocomplete: 'family-name', maxlength: 60 }), { required: true, error: errors.last_name })}
      </div>
      <div class="grid-2" data-nature="morale">
        ${field('Organisation / raison sociale', input('company', v.company, { autocomplete: 'organization', maxlength: 150 }), { required: true, error: errors.company, hint: 'Obligatoire pour une personne morale.' })}
        ${field("N° d'entreprise (BCE)", input('company_number', v.company_number, { placeholder: '0123.456.789', maxlength: 20 }), { error: errors.company_number })}
      </div>
      ${field('E-mail', input('email', v.email, { type: 'email', required: true, autocomplete: 'email' }), { required: true, error: errors.email })}
      ${field('Adresse', input('address', v.address, { autocomplete: 'street-address' }))}
      <div class="grid-2">${field('Code postal', input('postal_code', v.postal_code, { autocomplete: 'postal-code', maxlength: 12 }))}${field('Localité', input('city', v.city, { autocomplete: 'address-level2', maxlength: 100 }))}</div>
      <div class="grid-2">
        ${field('Région', regionInput('region', v.region), { error: errors.region })}
        ${field('Pays', select('country', countryOptions, v.country ?? 'BE', { required: true }), { required: true, error: errors.country })}
      </div>
      ${field('Message (facultatif)', textarea('note', v.note, 2, 500))}
      ${checkbox('anonymous', v.anonymous, 'Je souhaite que mon don reste anonyme dans nos communications')}
      ${checkbox('consent', v.consent, html`J'accepte le traitement de mes données pour la gestion de mon don (<a href="/confidentialite" target="_blank">en savoir plus</a>).<em class="req" aria-hidden="true">*</em>`)}
      ${errors.consent ? html`<span class="field-error">${errors.consent}</span>` : ''}
      <button class="btn btn-primary btn-lg" type="submit">${icon('heart')}Continuer vers le paiement</button>
    </form>`);
}

r.get('/soutenir', async (req, res) => void res.send(await donatePage(req, res)));

r.post('/soutenir', async (req, res) => {
  if (isBot(req)) return void res.redirect('/soutenir');
  if (await rateLimited(`donate:${req.clientIp}`, 10, 3600_000)) return void res.status(429).send(publicPage(req, res, 'Don', empty('Trop de demandes', 'Merci de réessayer plus tard.')));
  const f = new Form(req.body);
  const amount = f.money('amount', { required: true, min: 100 });
  const firstName = f.text('first_name', { required: true, max: 60 });
  const lastName = f.text('last_name', { required: true, max: 60 });
  const name = [firstName, lastName].filter(Boolean).join(' '); // le don garde « Prénom Nom » (reçus, attestations)
  // Personne morale : l'organisation est obligatoire, le n° BCE facultatif (ignorés pour une personne)
  const morale = f.oneOf('nature', ['physique', 'morale'] as const, { required: true }) === 'morale';
  const company = morale ? f.text('company', { max: 150 }) : null;
  if (morale && !company) f.error('company', 'Obligatoire pour une personne morale.');
  const cn = morale ? f.text('company_number', { max: 20 }) : null;
  if (cn && !isValidCompanyNumber(cn)) f.error('company_number', "Numéro d'entreprise invalide.");
  const email = f.email('email', { required: true });
  const country = f.oneOf('country', Object.keys(COUNTRIES), { required: true });
  if (!f.bool('consent')) f.error('consent', 'Votre consentement est nécessaire.');
  if (!f.ok) return void res.status(400).send(await donatePage(req, res, f.errors, f.body as Record<string, string>));
  const member = await get<{ id: number }>("SELECT id FROM members WHERE email = ? AND anonymized_at IS NULL LIMIT 1", email);
  const donationId = (await run(
    `INSERT INTO donations (ref, member_id, donor_name, donor_company, donor_company_number, donor_email, donor_address, donor_postal_code, donor_city, donor_region, donor_country, amount_cents, date, status, note, anonymous)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'promise', ?, ?)`,
    await nextRef('donation', setting('donation_prefix') || 'DON'), member?.id ?? null, name, company, cn ? formatCompanyNumber(cn) : null, email,
    f.text('address'), f.text('postal_code', { max: 12 }), f.text('city', { max: 100 }), f.text('region', { max: 100 }), country,
    amount, today(), f.text('note', { max: 500 }), f.bool('anonymous'),
  )).id;
  await audit(req, 'donation.public', 'donation', donationId);
  const donor = company ? `${company} (${name})` : name;
  const pr = await createPaymentRequest({ purpose: 'donation', refId: donationId, memberId: member?.id, email, amountCents: amount!, description: `Don à ${setting('org_name')} — ${donor}`, validDays: 30 });
  await notifyOrg(`Nouveau don annoncé : ${eur(amount)}`, `${donor} (${email}) a annoncé un don de ${eur(amount)}.\n${config.baseUrl}/dons/${donationId}`);
  res.redirect(`/payer/${pr.token}`);
});

// ---------------------------------------------------------------------------
// Page de paiement (carte via Stripe ou virement avec communication structurée)
// ---------------------------------------------------------------------------
r.get('/payer/:token', async (req, res) => {
  const pr = await getRequestByToken(req.params.token);
  if (!pr) return void res.status(404).send(publicPage(req, res, 'Paiement', empty('Lien invalide', "Ce lien de paiement n'existe pas ou a expiré.")));
  const s = settings();
  if (pr.status === 'paid') {
    return void res.send(publicPage(req, res, 'Paiement reçu', html`<div class="card card-body center-box"><div class="success-icon">${icon('check')}</div>
      <h1>Paiement reçu</h1><p>${pr.description}</p><p class="price-lg">${eur(pr.amount_cents)}</p><p class="muted">Merci ! Un reçu vous a été envoyé par e-mail.</p></div>`));
  }
  if (pr.status === 'cancelled' || pr.expires_at < sqlNow()) {
    return void res.status(410).send(publicPage(req, res, 'Paiement', empty('Demande expirée', "Cette demande de paiement n'est plus active. Contactez l'association.")));
  }
  const qr = s.org_iban
    ? await QRCode.toString(epcPayload({ name: s.org_name, iban: s.org_iban, bic: s.org_bic, amountCents: pr.amount_cents, communication: pr.structured_ref }), { type: 'svg', margin: 1, width: 170, errorCorrectionLevel: 'M' })
    : '';
  res.send(publicPage(req, res, 'Paiement', html`
    <div class="pay-box">
      <div class="pay-summary">
        <span class="muted">Montant à régler</span>
        <strong class="price-xl">${eur(pr.amount_cents)}</strong>
        <p>${pr.description}</p>
        <span class="muted small">Bénéficiaire : ${s.org_name}</span>
      </div>
      <div class="pay-methods">
        ${stripeEnabled() ? html`<form method="post" action="/payer/${pr.token}/carte">${csrf(req)}
          <button class="btn btn-primary btn-lg btn-block" type="submit">${icon('card')}Payer en ligne (Bancontact, carte)</button>
          <p class="muted small center">Paiement sécurisé par Stripe. Aucune donnée bancaire n'est stockée par ${s.org_name}.</p></form>
          <div class="or"><span>ou</span></div>` : ''}
        <h3>Par virement bancaire</h3>
        ${s.org_iban ? html`<div class="transfer">
          <dl class="kv">
            <dt>Bénéficiaire</dt><dd>${s.org_name}</dd>
            <dt>IBAN</dt><dd><code>${formatIban(s.org_iban)}</code> <button type="button" class="icon-btn" data-copy="${s.org_iban}" title="Copier">${icon('copy')}</button></dd>
            ${s.org_bic ? html`<dt>BIC</dt><dd><code>${s.org_bic}</code></dd>` : ''}
            <dt>Montant</dt><dd><strong>${moneyInput(pr.amount_cents)} €</strong></dd>
            <dt>Communication</dt><dd><code class="ogm">${pr.structured_ref}</code> <button type="button" class="icon-btn" data-copy="${pr.structured_ref}" title="Copier">${icon('copy')}</button></dd>
          </dl>
          <div class="qr"><div>${raw(qr)}</div><small>Scannez avec votre app bancaire</small></div>
        </div>
        <p class="muted small">Indiquez impérativement la communication structurée : votre paiement sera ainsi rapproché automatiquement.</p>`
        : html`<p class="muted">Contactez l'association pour obtenir les coordonnées bancaires.</p>`}
      </div>
    </div>`));
});

r.post('/payer/:token/carte', async (req, res) => {
  const pr = await getRequestByToken(req.params.token);
  if (!pr || pr.status !== 'open' || !stripeEnabled()) return void res.redirect(`/payer/${req.params.token}`);
  if (await rateLimited(`checkout:${req.clientIp}`, 20, 3600_000)) return void res.status(429).send('Trop de tentatives.');
  const session = await createCheckout({ token: pr.token, amountCents: pr.amount_cents, description: pr.description, email: pr.email });
  await run('UPDATE payment_requests SET stripe_session_id = ? WHERE id = ?', session.id, pr.id);
  // Stripe refuse de s'afficher dans un cadre : depuis le portail, le paiement s'ouvre dans un nouvel onglet
  if (isEmbedded(req)) {
    return void res.send(publicPage(req, res, 'Paiement', html`<div class="card card-body center-box"><h1>Paiement sécurisé</h1>
      <p>Le paiement par carte s'ouvre dans un nouvel onglet.</p>
      <a class="btn btn-primary" href="${session.url}" target="_blank" rel="noopener">Continuer vers le paiement</a></div>`));
  }
  res.redirect(303, session.url);
});

r.get('/payer/:token/retour', async (req, res) => {
  const pr = await getRequestByToken(req.params.token);
  if (!pr) return void res.redirect('/');
  // Le webhook fait foi ; la vérification ici accélère la confirmation (et sert sans webhook en local).
  if (pr.status === 'open' && stripeEnabled() && pr.stripe_session_id && req.query.session_id === pr.stripe_session_id) {
    try {
      const s = await retrieveCheckout(pr.stripe_session_id);
      if (s.payment_status === 'paid' && s.client_reference_id === pr.token && s.amount_total === pr.amount_cents && s.currency === 'eur') {
        await fulfillRequest(pr.id, { method: 'stripe', reference: s.payment_intent ?? s.id });
      }
    } catch (err) {
      console.error('Vérification Stripe impossible', err);
    }
  }
  res.redirect(`/payer/${pr.token}`);
});

// ---------------------------------------------------------------------------
// Désinscription de la lettre d'information (lien signé, sans connexion)
// ---------------------------------------------------------------------------
const unsubOk = (id: string, sig: string) => /^\d{1,10}$/.test(id) && /^[A-Za-z0-9_-]{24}$/.test(sig) && safeEqual(sig, hmac(`unsub:${id}`).slice(0, 24));

r.get('/desinscription/:id/:sig', (req, res) => {
  if (!unsubOk(req.params.id, req.params.sig)) return void res.status(404).send(publicPage(req, res, 'Désinscription', empty('Lien invalide', 'Ce lien de désinscription est invalide.')));
  res.send(publicPage(req, res, 'Désinscription', html`<div class="card card-body center-box"><h1>Se désinscrire</h1>
    <p>Vous ne recevrez plus nos lettres d'information. Les communications statutaires (convocation à l'assemblée générale…) restent envoyées aux membres.</p>
    <form method="post">${csrf(req)}<button class="btn btn-primary" type="submit">Confirmer la désinscription</button></form></div>`));
});

r.post('/desinscription/:id/:sig', async (req, res) => {
  if (!unsubOk(req.params.id, req.params.sig)) return void res.redirect('/');
  await run('UPDATE members SET newsletter_consent = 0, updated_at = ? WHERE id = ?', sqlNow(), Number(req.params.id));
  await audit(req, 'member.unsubscribed', 'member', Number(req.params.id));
  res.send(publicPage(req, res, 'Désinscription', html`<div class="card card-body center-box"><div class="success-icon">${icon('check')}</div><h1>C'est noté</h1><p>Vous avez été désinscrit(e) de la lettre d'information.</p></div>`));
});

// ---------------------------------------------------------------------------
// Politique de protection des données (RGPD)
// ---------------------------------------------------------------------------
r.get('/confidentialite', (req, res) => {
  const s = settings();
  res.send(publicPage(req, res, 'Protection des données', html`<article class="card card-body prose">
    <h1>Protection des données personnelles</h1>
    <p><strong>Responsable du traitement :</strong> ${s.org_name} ${s.org_legal_form}${s.org_company_number ? `, BCE ${s.org_company_number}` : ''}${s.org_address ? `, ${s.org_address}, ${s.org_postal_code} ${s.org_city}` : ''}. Contact : ${s.org_email || "l'adresse de l'association"}.</p>
    <h2>Données traitées et finalités</h2>
    <ul>
      <li><strong>Gestion des membres</strong> (identité, coordonnées, cotisations) — base légale : exécution du contrat d'adhésion et obligations légales (tenue du registre des membres, Code des sociétés et des associations).</li>
      <li><strong>Dons</strong> (identité, montant, n° de registre national si attestation fiscale) — base légale : obligation légale (attestations fiscales) et consentement.</li>
      <li><strong>Inscriptions aux événements</strong> — base légale : exécution de la demande d'inscription.</li>
      <li><strong>Lettres d'information</strong> — base légale : consentement, retirable à tout moment.</li>
    </ul>
    <h2>Durée de conservation</h2>
    <p>Les données des membres sont conservées pendant l'adhésion puis anonymisées. Les pièces comptables sont conservées ${s.gdpr_retention_years} ans conformément aux obligations comptables.</p>
    <h2>Sécurité</h2>
    <p>Les données sensibles (n° de registre national, IBAN) sont chiffrées. Les accès sont nominatifs, protégés par mot de passe robuste et double authentification, et journalisés. Les paiements par carte sont traités par Stripe ; aucune donnée de carte n'est stockée par l'association.</p>
    <h2>Vos droits</h2>
    <p>Vous disposez d'un droit d'accès, de rectification, d'effacement, de limitation, de portabilité et d'opposition. Depuis votre <a href="/espace">espace membre</a>, vous pouvez consulter et corriger vos données, les exporter et demander leur suppression. Vous pouvez introduire une réclamation auprès de l'Autorité de protection des données (www.autoriteprotectiondonnees.be).</p>
  </article>`));
});

export default r;
