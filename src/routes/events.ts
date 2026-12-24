import { Router, type Request, type Response } from 'express';
import { config } from '../config.ts';
import { all, get, run, scalar, tx } from '../db/index.ts';
import { audit, can, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { sendCsv } from '../lib/csv.ts';
import { eur, fmtLocalDateTime, moneyInput, num, slugify, today } from '../lib/format.ts';
import { translateText } from '../lib/i18n.ts';
import { html, nl2br } from '../lib/html.ts';
import { queueEmail } from '../lib/mailer.ts';
import { Form, qs } from '../lib/validate.ts';
import { defaultAccount } from '../services/payments.ts';
import { appPage } from '../views/layout.ts';
import { badge, btn, card, csrf, empty, field, icon, input, moneyInputField, pageHeader, postBtn, select, stat, statusBadge, textarea, type Tone } from '../views/ui.ts';
import { documentsCard } from './documents.ts';

const r = Router();

const STATUS: Record<string, [string, Tone]> = {
  draft: ['Brouillon', 'gray'],
  published: ['Publié', 'green'],
  closed: ['Inscriptions closes', 'amber'],
  cancelled: ['Annulé', 'red'],
};
const REG_STATUS: Record<string, [string, Tone]> = {
  pending: ['En attente de paiement', 'amber'],
  confirmed: ['Confirmée', 'green'],
  attended: ['Présent', 'blue'],
  cancelled: ['Annulée', 'gray'],
};

interface Ev { id: number; title: string; slug: string; description: string | null; location: string | null; starts_at: string; ends_at: string | null; capacity: number | null; price_cents: number; member_price_cents: number | null; status: string }
interface Reg { id: number; event_id: number; member_id: number | null; name: string; email: string; phone: string | null; seats: number; amount_cents: number; status: string; paid: number; created_at: string }

r.get('/', requirePerm('members:read'), async (req, res) => {
  const past = req.query.passes === '1';
  const t = today();
  const rows = await all<Ev & { seats: number; revenue: number }>(
    `SELECT e.*, COALESCE((SELECT SUM(seats) FROM event_registrations r WHERE r.event_id = e.id AND r.status <> 'cancelled'),0) AS seats,
       COALESCE((SELECT SUM(amount_cents) FROM event_registrations r WHERE r.event_id = e.id AND r.paid = 1 AND r.status <> 'cancelled'),0) AS revenue
     FROM events e WHERE substr(e.starts_at,1,10) ${past ? '<' : '>='} ? ORDER BY e.starts_at ${past ? 'DESC' : 'ASC'} LIMIT 200`, t);
  res.send(appPage(req, res, 'Événements', html`
    ${pageHeader('Événements', { subtitle: 'Assemblées générales, activités, formations, spectacles, congrès… avec inscriptions et paiement en ligne.',
      actions: html`${btn('Agenda public', '/agenda', { icon: 'globe', tone: 'ghost', target: '_blank' })}${can(req.user, 'events:write') ? btn('Nouvel événement', '/evenements/nouveau', { icon: 'plus', tone: 'primary' }) : ''}` })}
    <div class="tabs"><a href="/evenements" class="${past ? '' : 'active'}">À venir</a><a href="/evenements?passes=1" class="${past ? 'active' : ''}">Passés</a></div>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Événement</th><th>Date</th><th>Statut</th><th class="right">Inscrits</th><th class="right">Encaissé</th></tr></thead><tbody>
      ${rows.map((e) => html`<tr data-href="/evenements/${e.id}"><td><a href="/evenements/${e.id}"><strong>${e.title}</strong></a><div class="muted small">${e.location ?? ''}</div></td>
        <td class="nowrap">${fmtLocalDateTime(e.starts_at)}</td><td>${statusBadge(STATUS, e.status)}</td><td class="right">${num(e.seats)}${e.capacity ? ` / ${e.capacity}` : ''}</td><td class="right">${eur(e.revenue)}</td></tr>`)}
    </tbody></table>` : empty(past ? 'Aucun événement passé' : 'Aucun événement à venir', 'Planifiez votre prochaine activité.', can(req.user, 'events:write') ? btn('Nouvel événement', '/evenements/nouveau', { icon: 'plus', tone: 'primary' }) : ''), { flush: true })}`));
});

function eventForm(req: Request, res: Response, e: Partial<Ev>, errors: Record<string, string> = {}): string {
  return appPage(req, res, 'Événement', html`
    ${pageHeader(e.id ? `Modifier : ${e.title}` : 'Nouvel événement', { crumbs: [['Événements', '/evenements']] })}
    <form method="post" class="card card-body stack">${csrf(req)}
      ${field('Titre', input('title', e.title, { required: true, maxlength: 150 }), { required: true, error: errors.title })}
      <div class="grid-3">
        ${field('Début', input('starts_at', e.starts_at, { type: 'datetime-local', required: true }), { required: true, error: errors.starts_at })}
        ${field('Fin', input('ends_at', e.ends_at, { type: 'datetime-local' }), { error: errors.ends_at })}
        ${field('Lieu', input('location', e.location, { maxlength: 200 }))}
      </div>
      ${field('Description', textarea('description', e.description, 6, 5000))}
      <div class="grid-3">
        ${field('Tarif', moneyInputField('price', moneyInput(e.price_cents ?? 0)), { error: errors.price, hint: translateText('0 = gratuit') })}
        ${field('Tarif membre (à jour de cotisation)', moneyInputField('member_price', e.member_price_cents === null || e.member_price_cents === undefined ? '' : moneyInput(e.member_price_cents)), { error: errors.member_price, hint: 'Vide = même tarif' })}
        ${field('Capacité (places)', input('capacity', e.capacity ?? '', { type: 'number', min: 1, max: 100000 }), { error: errors.capacity, hint: 'Vide = illimitée' })}
      </div>
      ${field('Statut', select('status', Object.entries(STATUS).map(([k, v]) => [k, v[0]]), e.status ?? 'draft'), { hint: '« Publié » : visible dans l’agenda public et ouvert aux inscriptions.' })}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="${e.id ? `/evenements/${e.id}` : '/evenements'}">Annuler</a></div>
    </form>`);
}

function parseEvent(f: Form) {
  const e = {
    title: f.text('title', { required: true, max: 150 }),
    starts_at: f.datetime('starts_at', { required: true }),
    ends_at: f.datetime('ends_at'),
    location: f.text('location', { max: 200 }),
    description: f.text('description', { max: 5000 }),
    price_cents: f.money('price') ?? 0,
    member_price_cents: f.money('member_price'),
    capacity: f.int('capacity', { min: 1, max: 100000 }),
    status: f.oneOf('status', Object.keys(STATUS)) ?? 'draft',
  };
  if (e.ends_at && e.starts_at && e.ends_at < e.starts_at) f.error('ends_at', 'La fin doit suivre le début.');
  return e;
}

r.get('/nouveau', requirePerm('events:write'), async (req, res) => void res.send(await eventForm(req, res, {})));
r.post('/nouveau', requirePerm('events:write'), async (req, res) => {
  const f = new Form(req.body);
  const e = parseEvent(f);
  if (!f.ok) return void res.status(400).send(await eventForm(req, res, e as Partial<Ev>, f.errors));
  let slug = slugify(`${e.title}-${e.starts_at!.slice(0, 10)}`);
  while (await get('SELECT 1 FROM events WHERE slug = ?', slug)) slug = `${slug}-${Math.floor(Math.random() * 1000)}`;
  const id = (await run('INSERT INTO events (title, slug, description, location, starts_at, ends_at, capacity, price_cents, member_price_cents, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    e.title, slug, e.description, e.location, e.starts_at, e.ends_at, e.capacity, e.price_cents, e.member_price_cents, e.status)).id;
  await audit(req, 'event.created', 'event', id);
  flash(res, 'success', 'Événement créé.');
  res.redirect(`/evenements/${id}`);
});

const loadEvent = async (req: Request): Promise<Ev> => {
  const e = await get<Ev>('SELECT * FROM events WHERE id = ?', Number(req.params.id));
  if (!e) throw new NotFoundError('Événement');
  return e;
};

r.get('/:id/modifier', requirePerm('events:write'), async (req, res) => void res.send(await eventForm(req, res, await loadEvent(req))));
r.post('/:id/modifier', requirePerm('events:write'), async (req, res) => {
  const ev = await loadEvent(req);
  const f = new Form(req.body);
  const e = parseEvent(f);
  if (!f.ok) return void res.status(400).send(await eventForm(req, res, { ...e, id: ev.id } as Partial<Ev>, f.errors));
  await run('UPDATE events SET title = ?, description = ?, location = ?, starts_at = ?, ends_at = ?, capacity = ?, price_cents = ?, member_price_cents = ?, status = ? WHERE id = ?',
    e.title, e.description, e.location, e.starts_at, e.ends_at, e.capacity, e.price_cents, e.member_price_cents, e.status, ev.id);
  await audit(req, 'event.updated', 'event', ev.id);
  flash(res, 'success', 'Événement mis à jour.');
  res.redirect(`/evenements/${ev.id}`);
});

r.get('/:id', requirePerm('members:read'), async (req, res) => {
  const e = await loadEvent(req);
  const filter = qs(req.query.f);
  const regs = await all<Reg>(`SELECT * FROM event_registrations WHERE event_id = ? ${filter === 'cancelled' ? "AND status = 'cancelled'" : "AND status <> 'cancelled'"} ORDER BY created_at`, e.id);
  const seats = await scalar("SELECT COALESCE(SUM(seats),0) FROM event_registrations WHERE event_id = ? AND status <> 'cancelled'", e.id);
  const attended = await scalar("SELECT COALESCE(SUM(seats),0) FROM event_registrations WHERE event_id = ? AND status = 'attended'", e.id);
  const paid = await scalar("SELECT COALESCE(SUM(amount_cents),0) FROM event_registrations WHERE event_id = ? AND paid = 1 AND status <> 'cancelled'", e.id);
  const due = await scalar("SELECT COALESCE(SUM(amount_cents),0) FROM event_registrations WHERE event_id = ? AND paid = 0 AND status <> 'cancelled'", e.id);
  const w = can(req.user, 'events:write');
  res.send(appPage(req, res, e.title, html`
    ${pageHeader(e.title, { crumbs: [['Événements', '/evenements']], subtitle: html`${fmtLocalDateTime(e.starts_at)}${e.location ? ` · ${e.location}` : ''} · ${statusBadge(STATUS, e.status)}`,
      actions: html`${e.status === 'published' ? btn('Page publique', `/agenda/${e.slug}`, { icon: 'globe', tone: 'ghost', target: '_blank' }) : ''}
        ${btn('Liste CSV', `/evenements/${e.id}/inscrits.csv`, { icon: 'download', tone: 'ghost' })}
        ${w ? btn('Modifier', `/evenements/${e.id}/modifier`, { icon: 'edit' }) : ''}
        ${w && e.status === 'draft' ? postBtn(req, `/evenements/${e.id}/statut`, 'Publier', { tone: 'primary', fields: { status: 'published' } }) : ''}` })}
    <div class="stats">
      ${stat('Inscrits', `${num(seats)}${e.capacity ? ` / ${e.capacity}` : ''}`)}
      ${stat('Présents', num(attended))}
      ${stat('Encaissé', eur(paid), { tone: 'green' })}
      ${stat('À encaisser', eur(due), { tone: due ? 'amber' : undefined })}
    </div>
    <div class="grid-2-1">
      <div class="stack">
        <div class="tabs"><a href="?f=" class="${filter !== 'cancelled' ? 'active' : ''}">Inscriptions</a><a href="?f=cancelled" class="${filter === 'cancelled' ? 'active' : ''}">Annulées</a></div>
        ${card('', regs.length ? html`<table class="table"><thead><tr><th>Participant</th><th>Places</th><th>Statut</th><th class="right">Montant</th><th></th></tr></thead><tbody>
          ${regs.map((x) => html`<tr><td>${x.member_id ? html`<a href="/adherents/${x.member_id}">${x.name}</a> ${badge('membre', 'violet')}` : x.name}<div class="muted small">${x.email}${x.phone ? ` · ${x.phone}` : ''}</div></td>
            <td>${x.seats}</td><td>${statusBadge(REG_STATUS, x.status)}</td>
            <td class="right">${x.amount_cents ? html`${eur(x.amount_cents)}<div class="small">${x.paid ? badge('payé', 'green') : badge('non payé', 'amber')}</div>` : 'Gratuit'}</td>
            <td class="right nowrap">${w && x.status !== 'cancelled' ? html`
              ${x.status !== 'attended' ? postBtn(req, `/evenements/inscriptions/${x.id}`, 'Présent', { tone: 'ghost', icon: 'check', fields: { action: 'attended' } }) : ''}
              ${!x.paid && x.amount_cents ? postBtn(req, `/evenements/inscriptions/${x.id}`, 'Payé', { tone: 'ghost', fields: { action: 'paid' } }) : ''}
              ${postBtn(req, `/evenements/inscriptions/${x.id}`, '', { tone: 'ghost', icon: 'x', fields: { action: 'cancel' }, confirm: 'Annuler cette inscription ?' })}` : ''}</td></tr>`)}
        </tbody></table>` : empty('Aucune inscription', 'Les inscriptions en ligne et manuelles apparaîtront ici.'), { flush: true })}
      </div>
      <div class="stack">
        ${w ? card('Inscrire manuellement', html`<form method="post" action="/evenements/${e.id}/inscrire" class="stack">${csrf(req)}
          ${field('Nom', input('name', '', { required: true, maxlength: 120 }))}
          ${field('E-mail', input('email', '', { type: 'email', required: true }))}
          <div class="grid-2">${field('Places', input('seats', 1, { type: 'number', min: 1, max: 50 }))}${field('Montant dû', moneyInputField('amount', moneyInput(e.price_cents)))}</div>
          <label class="check"><input type="checkbox" name="paid" value="1"><span><span>Déjà payé (sur place)</span></span></label>
          <button class="btn btn-secondary" type="submit">${icon('plus')}Ajouter</button></form>`) : ''}
        ${w && seats ? card('Communiquer', html`<form method="post" action="/evenements/${e.id}/message" class="stack">${csrf(req)}
          ${field('Objet', input('subject', `Information : ${e.title}`, { required: true, maxlength: 150 }))}
          ${field('Message', textarea('body', '', 4, 5000))}
          <button class="btn btn-secondary" type="submit" data-confirm="Envoyer ce message à tous les inscrits ?">${icon('send')}Envoyer aux ${num(regs.length)} inscrits</button></form>`) : ''}
        ${card('Description', html`<div class="prose">${nl2br(e.description) || html`<span class="muted">—</span>`}</div>
          <p class="muted small">Tarif : ${e.price_cents ? eur(e.price_cents) : 'gratuit'}${e.member_price_cents !== null ? ` · membres : ${eur(e.member_price_cents)}` : ''}</p>
          ${e.status === 'published' ? html`<p class="small">Lien d'inscription : <code>${config.baseUrl}/agenda/${e.slug}</code> <button type="button" class="icon-btn" data-copy="${config.baseUrl}/agenda/${e.slug}">${icon('copy')}</button></p>` : ''}
          ${w ? html`<div class="actions-row">${Object.entries(STATUS).filter(([k]) => k !== e.status).map(([k, [l]]) => postBtn(req, `/evenements/${e.id}/statut`, l, { tone: 'ghost', fields: { status: k } }))}</div>` : ''}`)}
        ${await documentsCard(req, 'event', e.id, `/evenements/${e.id}/documents`)}
      </div>
    </div>`));
});

r.post('/:id/statut', requirePerm('events:write'), async (req, res) => {
  const e = await loadEvent(req);
  const status = new Form(req.body).oneOf('status', Object.keys(STATUS));
  if (status) {
    await run('UPDATE events SET status = ? WHERE id = ?', status, e.id);
    await audit(req, `event.status_${status}`, 'event', e.id);
  }
  res.redirect(`/evenements/${e.id}`);
});

r.post('/:id/inscrire', requirePerm('events:write'), async (req, res) => {
  const e = await loadEvent(req);
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 120 });
  const email = f.email('email', { required: true });
  const seats = f.int('seats', { min: 1, max: 50 }) ?? 1;
  const amount = f.money('amount') ?? 0;
  const paid = f.bool('paid') || amount === 0;
  if (!f.ok) {
    flash(res, 'error', Object.values(f.errors)[0]);
    return void res.redirect(`/evenements/${e.id}`);
  }
  const member = await get<{ id: number }>("SELECT id FROM members WHERE email = ? AND status = 'active' LIMIT 1", email);
  await tx(async () => {
    const rid = (await run('INSERT INTO event_registrations (event_id, member_id, name, email, seats, amount_cents, status, paid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      e.id, member?.id ?? null, name, email, seats, amount, paid ? 'confirmed' : 'pending', paid ? 1 : 0)).id;
    if (paid && amount > 0) await run("INSERT INTO payments (account_id, date, amount_cents, method, label, category, registration_id, member_id, created_by) VALUES (?, ?, ?, 'cash', ?, 'event', ?, ?, ?)",
      await defaultAccount('cash'), today(), amount, `${e.title} — ${name}`, rid, member?.id ?? null, req.user!.id);
  });
  await audit(req, 'event.manual_registration', 'event', e.id);
  flash(res, 'success', 'Inscription ajoutée.');
  res.redirect(`/evenements/${e.id}`);
});

r.post('/inscriptions/:rid', requirePerm('events:write'), async (req, res) => {
  const reg = await get<Reg & { title: string }>('SELECT r.*, e.title FROM event_registrations r JOIN events e ON e.id = r.event_id WHERE r.id = ?', Number(req.params.rid));
  if (!reg) throw new NotFoundError('Inscription');
  const action = new Form(req.body).oneOf('action', ['attended', 'paid', 'cancel'] as const);
  if (action === 'attended') await run("UPDATE event_registrations SET status = 'attended' WHERE id = ?", reg.id);
  if (action === 'cancel') {
    await run("UPDATE event_registrations SET status = 'cancelled' WHERE id = ?", reg.id);
    await run("UPDATE payment_requests SET status = 'cancelled' WHERE purpose = 'event' AND ref_id = ? AND status = 'open'", reg.id);
  }
  if (action === 'paid' && !reg.paid) {
    await tx(async () => {
      await run("UPDATE event_registrations SET paid = 1, status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END WHERE id = ?", reg.id);
      await run("INSERT INTO payments (account_id, date, amount_cents, method, label, category, registration_id, member_id, created_by) VALUES (?, ?, ?, 'cash', ?, 'event', ?, ?, ?)",
        await defaultAccount('cash'), today(), reg.amount_cents, `${reg.title} — ${reg.name}`, reg.id, reg.member_id, req.user!.id);
      await run("UPDATE payment_requests SET status = 'cancelled' WHERE purpose = 'event' AND ref_id = ? AND status = 'open'", reg.id);
    });
  }
  await audit(req, `event.registration_${action}`, 'event', reg.event_id, { registration: reg.id });
  res.redirect(`/evenements/${reg.event_id}`);
});

r.post('/:id/message', requirePerm('mailing:send'), async (req, res) => {
  const e = await loadEvent(req);
  const f = new Form(req.body);
  const subject = f.text('subject', { required: true, max: 150 });
  const body = f.text('body', { required: true, max: 5000 });
  if (!f.ok) {
    flash(res, 'error', 'Objet et message requis.');
    return void res.redirect(`/evenements/${e.id}`);
  }
  const regs = await all<Reg>("SELECT * FROM event_registrations WHERE event_id = ? AND status <> 'cancelled'", e.id);
  const seen = new Set<string>();
  for (const x of regs) {
    if (seen.has(x.email)) continue;
    seen.add(x.email);
    await queueEmail({ to: x.email, subject: subject!, text: `Bonjour ${x.name},\n\n${body}\n\n— ${e.title}, ${fmtLocalDateTime(e.starts_at)}`, kind: 'event', memberId: x.member_id });
  }
  await audit(req, 'event.message_sent', 'event', e.id, { recipients: seen.size });
  flash(res, 'success', `Message envoyé à ${seen.size} participant(s).`);
  res.redirect(`/evenements/${e.id}`);
});

r.get('/:id/inscrits.csv', requirePerm('members:read'), async (req, res) => {
  const e = await loadEvent(req);
  const regs = await all<Reg>('SELECT * FROM event_registrations WHERE event_id = ? ORDER BY name', e.id);
  await audit(req, 'event.export_csv', 'event', e.id);
  sendCsv(res, `inscrits-${e.slug}.csv`, ['Nom', 'E-mail', 'Téléphone', 'Places', 'Statut', 'Montant', 'Payé', 'Membre', 'Inscrit le'],
    regs.map((x) => [x.name, x.email, x.phone, x.seats, REG_STATUS[x.status][0], (x.amount_cents / 100).toFixed(2).replace('.', ','), x.paid ? 'oui' : 'non', x.member_id ? 'oui' : 'non', x.created_at]));
});

export default r;
