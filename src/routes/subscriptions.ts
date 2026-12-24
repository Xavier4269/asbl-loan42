import { Router, type Request, type Response } from 'express';
import { all, get, run, scalar, settings, tx } from '../db/index.ts';
import { audit, can, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { addDays, eur, fmtDate, fmtDateTime, moneyInput, num, today } from '../lib/format.ts';
import { translateText } from '../lib/i18n.ts';
import { html } from '../lib/html.ts';
import { Form, qs, toInt } from '../lib/validate.ts';
import { runReminders } from '../jobs/reminders.ts';
import { queueEmail } from '../lib/mailer.ts';
import {
  activeTypes, addSubscription, getMember, getType, memberName, nextPeriod, refreshSubscriptionEnd, setMemberStatus, type Member, type MemberType,
} from '../services/members.ts';
import { appPage, printPage } from '../views/layout.ts';
import {
  badge, btn, card, checkbox, colorDot, csrf, empty, field, input, moneyInputField, pageHeader, pageParam, pagination, PAYMENT_METHODS, postBtn, select, stat, textarea,
} from '../views/ui.ts';

const r = Router();

const accounts = async () => await all<{ id: number; label: string }>('SELECT id, label FROM bank_accounts WHERE active = 1 ORDER BY id');
const methodOptions = Object.entries(PAYMENT_METHODS).filter(([k]) => k !== 'stripe') as [string, string][];

// ---------------------------------------------------------------------------
// Liste des cotisations
// ---------------------------------------------------------------------------
r.get('/cotisations', requirePerm('members:read'), async (req, res) => {
  const year = qs(req.query.annee) || today().slice(0, 4);
  const type = toInt(req.query.type);
  const page = pageParam(req);
  const where = ['substr(s.date_start,1,4) = ?'];
  const params: (string | number)[] = [year];
  if (type) {
    where.push('s.type_id = ?');
    params.push(type);
  }
  const sql = `FROM subscriptions s JOIN members m ON m.id = s.member_id LEFT JOIN member_types t ON t.id = s.type_id LEFT JOIN payments p ON p.id = s.payment_id WHERE ${where.join(' AND ')}`;
  const total = await scalar(`SELECT COUNT(*) ${sql}`, ...params);
  const sum = await scalar(`SELECT COALESCE(SUM(s.amount_cents),0) ${sql}`, ...params);
  const rows = await all<{ id: number; member_id: number; date_start: string; date_end: string; amount_cents: number; receipt_ref: string | null; method: string | null; type_label: string | null; type_color: string | null } & Member>(
    `SELECT s.*, m.first_name, m.last_name, m.company, m.nature, m.ref, t.label AS type_label, t.color AS type_color, p.method ${sql} ORDER BY s.date_start DESC, s.id DESC LIMIT 50 OFFSET ?`,
    ...params, (page - 1) * 50);
  const years = (await all<{ y: string }>('SELECT DISTINCT substr(date_start,1,4) AS y FROM subscriptions ORDER BY y DESC')).map((x) => x.y);
  if (!years.includes(year)) years.unshift(year);

  res.send(appPage(req, res, 'Cotisations', html`
    ${pageHeader('Cotisations', {
      subtitle: `${num(total)} cotisation(s) débutant en ${year} · ${eur(sum)}`,
      actions: html`${btn('Relances', '/cotisations/relances', { icon: 'mail', tone: 'ghost' })}${can(req.user, 'finance:write') ? btn('Enregistrer une cotisation', '/cotisations/nouvelle', { icon: 'plus', tone: 'primary' }) : ''}`,
    })}
    <form class="filters" method="get">
      ${select('annee', years.map((y) => [y, y]), year, { autosubmit: true })}
      ${select('type', (await activeTypes()).map((t) => [t.id, t.label]), type || '', { empty: 'Tous les types', autosubmit: true })}
    </form>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Adhérent</th><th>Type</th><th>Période</th><th>Règlement</th><th>Reçu</th><th class="right">Montant</th></tr></thead><tbody>
      ${rows.map((s) => html`<tr><td><a href="/adherents/${s.member_id}">${memberName(s)}</a><div class="muted small">${s.ref}</div></td>
        <td>${s.type_label ? colorDot(s.type_color, s.type_label) : '—'}</td><td>${fmtDate(s.date_start)} → ${fmtDate(s.date_end)}</td>
        <td>${s.method ? PAYMENT_METHODS[s.method] : s.amount_cents ? '—' : 'Gratuite'}</td>
        <td>${s.receipt_ref ? html`<a href="/cotisations/${s.id}/recu" target="_blank">${s.receipt_ref}</a>` : '—'}</td>
        <td class="right">${eur(s.amount_cents)}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune cotisation', `Aucune cotisation débutant en ${year}.`), { flush: true })}
  `));
});

// ---------------------------------------------------------------------------
// Nouvelle cotisation
// ---------------------------------------------------------------------------
async function subForm(req: Request, res: Response, m: Member | undefined, v: Record<string, string>, errors: Record<string, string> = {}): Promise<string> {
  const types = await activeTypes();
  const members = m ? [] : await all<Member>("SELECT id, ref, first_name, last_name, company, nature FROM members WHERE status IN ('active','draft') ORDER BY last_name, first_name LIMIT 2000");
  return appPage(req, res, 'Nouvelle cotisation', html`
    ${pageHeader('Enregistrer une cotisation', { crumbs: m ? [['Adhérents', '/adherents'], [memberName(m), `/adherents/${m.id}`]] : [['Cotisations', '/cotisations']] })}
    <form method="post" action="/cotisations/nouvelle" class="card card-body stack" novalidate>${csrf(req)}
      ${m ? html`<input type="hidden" name="member_id" value="${m.id}"><p>Adhérent : <strong>${memberName(m)}</strong> (${m.ref}) — échéance actuelle : ${fmtDate(m.subscription_end)}</p>`
        : field('Adhérent', select('member_id', members.map((x) => [x.id, `${memberName(x)} — ${x.ref}`]), v.member_id, { empty: 'Choisir…', required: true }), { required: true, error: errors.member_id })}
      <div class="grid-3">
        ${field('Type', select('type_id', types.map((t) => [t.id, `${t.label} (${eur(t.amount_cents)})`]), v.type_id, { required: true }), { error: errors.type_id })}
        ${field('Début', input('date_start', v.date_start, { type: 'date', required: true }), { required: true, error: errors.date_start })}
        ${field('Fin', input('date_end', v.date_end, { type: 'date', required: true }), { required: true, error: errors.date_end, hint: 'Calculée selon la durée du type.' })}
      </div>
      <div class="grid-3">
        ${field('Montant', moneyInputField('amount', v.amount ?? '', true), { required: true, error: errors.amount })}
        ${field('Moyen de paiement', select('method', methodOptions, v.method ?? 'transfer'), { error: errors.method })}
        ${field('Compte', select('account_id', (await accounts()).map((a) => [a.id, a.label]), v.account_id), { error: errors.account_id })}
      </div>
      <div class="grid-2">
        ${field('Date du paiement', input('paid_on', v.paid_on ?? today(), { type: 'date' }), { error: errors.paid_on })}
        ${field('Référence (communication, n° de chèque…)', input('reference', v.reference, { maxlength: 100 }))}
      </div>
      ${field('Note', textarea('note', v.note, 2, 500))}
      ${checkbox('validate', v.validate ?? '1', 'Valider l’adhésion si elle est encore « à valider »')}
      ${checkbox('send_receipt', v.send_receipt ?? '1', 'Envoyer un e-mail de confirmation à l’adhérent')}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button></div>
    </form>`);
}

r.get('/cotisations/nouvelle', requirePerm('finance:write'), async (req, res) => {
  const m = toInt(req.query.member) ? await getMember(toInt(req.query.member)) : undefined;
  const t: MemberType | undefined = m ? await getType(m.type_id) : (await activeTypes())[0];
  const period = t ? nextPeriod(m ?? { subscription_end: null }, t) : { start: today(), end: today() };
  res.send(await subForm(req, res, m, {
    member_id: String(m?.id ?? ''), type_id: String(t?.id ?? ''), date_start: period.start, date_end: period.end, amount: moneyInput(t?.amount_cents ?? 0),
  }));
});

r.post('/cotisations/nouvelle', requirePerm('finance:write'), async (req, res) => {
  const f = new Form(req.body);
  const memberId = f.int('member_id', { required: true });
  const m = memberId ? await getMember(memberId) : undefined;
  if (!m) f.error('member_id', 'Adhérent introuvable.');
  const typeId = f.int('type_id', { required: true });
  const t = typeId ? await getType(typeId) : undefined;
  if (!t) f.error('type_id', 'Type invalide.');
  const start = f.date('date_start', { required: true });
  const end = f.date('date_end', { required: true });
  if (start && end && end < start) f.error('date_end', 'La fin doit être postérieure au début.');
  const amount = f.money('amount', { required: true });
  const method = f.oneOf('method', Object.keys(PAYMENT_METHODS)) ?? 'transfer';
  const accountId = f.int('account_id');
  if (accountId && !await get('SELECT 1 FROM bank_accounts WHERE id = ?', accountId)) f.error('account_id', 'Compte invalide.');
  const paidOn = f.date('paid_on') ?? today();
  if (!f.ok || !m || !t) return void res.status(400).send(await subForm(req, res, m, f.body as Record<string, string>, f.errors));

  const { subscriptionId } = await addSubscription({
    memberId: m.id, typeId: t.id, start: start!, end: end!, amountCents: amount!, userId: req.user!.id, note: f.text('note', { max: 500 }),
    payment: amount! > 0 ? { method, accountId: accountId ?? null, date: paidOn, reference: f.text('reference', { max: 100 }) } : null,
  });
  if (f.bool('validate') && m.status === 'draft') await setMemberStatus(m.id, 'active');
  if (m.type_id !== t.id) await run('UPDATE members SET type_id = ? WHERE id = ?', t.id, m.id);
  // Une éventuelle demande de paiement ouverte pour ce membre devient sans objet
  await run("UPDATE payment_requests SET status = 'cancelled' WHERE purpose = 'subscription' AND member_id = ? AND status = 'open'", m.id);
  if (f.bool('send_receipt') && m.email) {
    const s = settings();
    await queueEmail({
      to: m.email, subject: `Cotisation enregistrée — ${s.org_name}`, kind: 'receipt', memberId: m.id,
      text: `Bonjour ${m.first_name || memberName(m)},\n\nNous avons bien enregistré votre cotisation ${t.label} de ${eur(amount)} pour la période du ${fmtDate(start)} au ${fmtDate(end)}.\n\nMerci pour votre soutien !`,
    });
  }
  await audit(req, 'subscription.created', 'member', m.id, { subscription: subscriptionId, amount });
  flash(res, 'success', 'Cotisation enregistrée.');
  res.redirect(`/adherents/${m.id}`);
});

r.post('/cotisations/:id/supprimer', requirePerm('finance:write'), async (req, res) => {
  const s = await get<{ id: number; member_id: number; payment_id: number | null; amount_cents: number }>('SELECT * FROM subscriptions WHERE id = ?', Number(req.params.id));
  if (!s) throw new NotFoundError('Cotisation');
  await tx(async () => {
    await run('DELETE FROM subscriptions WHERE id = ?', s.id);
    if (s.payment_id) await run('DELETE FROM payments WHERE id = ? AND reconciled = 0', s.payment_id);
    await refreshSubscriptionEnd(s.member_id);
  });
  await audit(req, 'subscription.deleted', 'member', s.member_id, { subscription: s.id, amount: s.amount_cents });
  flash(res, 'success', 'Cotisation supprimée.');
  res.redirect(`/adherents/${s.member_id}`);
});

/** Reçu de cotisation imprimable. */
export async function subscriptionReceipt(id: number): Promise<string> {
  const s = await get<{ id: number; member_id: number; date_start: string; date_end: string; amount_cents: number; receipt_ref: string | null; created_at: string; type_label: string | null; method: string | null; paid_on: string | null }>(
    'SELECT s.*, t.label AS type_label, p.method, p.date AS paid_on FROM subscriptions s LEFT JOIN member_types t ON t.id = s.type_id LEFT JOIN payments p ON p.id = s.payment_id WHERE s.id = ?', id);
  if (!s) throw new NotFoundError('Cotisation');
  const m = (await getMember(s.member_id))!;
  const o = settings();
  return printPage(`Reçu ${s.receipt_ref ?? ''}`, html`<div class="doc">
    <header class="doc-head"><div><h1>${o.org_name}</h1><p>${o.org_legal_form}${o.org_company_number ? ` · BCE ${o.org_company_number}` : ''}</p><p class="muted">${o.org_address}<br>${o.org_postal_code} ${o.org_city}</p></div>
      <div class="right"><h2>Reçu de cotisation</h2><p>N° <strong>${s.receipt_ref ?? `C${s.id}`}</strong></p><p>Date : ${fmtDate(s.paid_on ?? s.created_at.slice(0, 10))}</p></div></header>
    <section class="doc-to"><span class="muted">Reçu de</span><strong>${memberName(m)}</strong><span>${m.address ?? ''}</span><span>${m.postal_code ?? ''} ${m.city ?? ''}</span><span>Membre n° ${m.ref}</span></section>
    <table class="doc-table"><thead><tr><th>Désignation</th><th>Période</th><th class="right">Montant</th></tr></thead>
      <tbody><tr><td>Cotisation ${s.type_label ?? ''}</td><td>${fmtDate(s.date_start)} → ${fmtDate(s.date_end)}</td><td class="right">${eur(s.amount_cents)}</td></tr></tbody>
      <tfoot><tr><td colspan="2" class="right"><strong>Total reçu</strong></td><td class="right"><strong>${eur(s.amount_cents)}</strong></td></tr></tfoot></table>
    <p>Règlement : ${s.method ? PAYMENT_METHODS[s.method] : '—'}. Montant non soumis à la TVA (cotisation de membre).</p>
    <p class="muted small">Ce reçu atteste du paiement de la cotisation. Il ne constitue pas une attestation fiscale.</p>
    <footer class="doc-foot">${o.org_name} · ${o.org_email} ${o.org_iban ? `· IBAN ${o.org_iban}` : ''}</footer>
  </div>`);
}

r.get('/cotisations/:id/recu', requirePerm('members:read'), async (req, res) => void res.send(await subscriptionReceipt(Number(req.params.id))));

// ---------------------------------------------------------------------------
// Relances
// ---------------------------------------------------------------------------
r.get('/cotisations/relances', requirePerm('members:read'), async (req, res) => {
  const s = settings();
  const t = today();
  const due = await all<Member & { type_label: string; amount_cents: number }>(
    `SELECT m.*, mt.label AS type_label, mt.amount_cents FROM members m JOIN member_types mt ON mt.id = m.type_id
     WHERE m.status = 'active' AND mt.subscription_required = 1 AND (m.subscription_end IS NULL OR m.subscription_end <= ?)
     ORDER BY m.subscription_end IS NULL, m.subscription_end LIMIT 300`, addDays(t, 30));
  const recent = await all<{ to_email: string; subject: string; created_at: string; status: string; member_id: number }>(
    "SELECT to_email, subject, created_at, status, member_id FROM email_outbox WHERE kind = 'reminder' ORDER BY id DESC LIMIT 20");
  res.send(appPage(req, res, 'Relances', html`
    ${pageHeader('Relances de cotisation', {
      crumbs: [['Cotisations', '/cotisations']],
      subtitle: html`Relances automatiques ${s.reminders_enabled === '1' ? badge('activées', 'green') : badge('désactivées', 'gray')} : J-${s.reminder_days_before.replace(/,/g, ', J-')} avant échéance et J+${s.reminder_days_after.replace(/,/g, ', J+')} après.`,
      actions: html`${can(req.user, 'settings') ? btn('Paramétrer', '/parametres#adhesions', { tone: 'ghost', icon: 'sliders' }) : ''}${can(req.user, 'mailing:send') ? postBtn(req, '/cotisations/relances/lancer', 'Lancer les relances maintenant', { tone: 'primary', icon: 'send', confirm: 'Envoyer maintenant les relances dues (chaque membre ne reçoit qu’une relance par seuil) ?' }) : ''}`,
    })}
    <div class="stats">
      ${stat('Expirent sous 30 jours', num(due.filter((m) => m.subscription_end && m.subscription_end >= t).length), { tone: 'amber' })}
      ${stat('En retard', num(due.filter((m) => m.subscription_end && m.subscription_end < t).length), { tone: 'red' })}
      ${stat('Sans aucune cotisation', num(due.filter((m) => !m.subscription_end).length))}
    </div>
    <div class="grid-2-1">
      ${card('Membres concernés', due.length ? html`<table class="table"><thead><tr><th>Adhérent</th><th>Échéance</th><th class="right">Montant</th></tr></thead><tbody>
        ${due.map((m) => html`<tr><td><a href="/adherents/${m.id}">${memberName(m)}</a><div class="muted small">${m.email ?? 'pas d’e-mail'}</div></td>
        <td>${m.subscription_end ? (m.subscription_end < t ? badge(fmtDate(m.subscription_end), 'red') : badge(fmtDate(m.subscription_end), 'amber')) : badge('jamais', 'gray')}</td><td class="right">${eur(m.amount_cents)}</td></tr>`)}
      </tbody></table>` : empty('Rien à relancer', 'Toutes les cotisations sont à jour.'), { flush: true })}
      ${card('Dernières relances envoyées', recent.length ? html`<ul class="list compact">${recent.map((x) => html`<li><a href="/adherents/${x.member_id}">${x.to_email}</a><span class="muted small">${fmtDateTime(x.created_at)}</span></li>`)}</ul>` : html`<p class="muted">Aucune relance pour l'instant.</p>`)}
    </div>`));
});

r.post('/cotisations/relances/lancer', requirePerm('mailing:send'), async (req, res) => {
  const n = await runReminders(true);
  await audit(req, 'reminders.manual_run', 'member', null, { sent: n });
  flash(res, 'success', n ? `${n} relance(s) envoyée(s).` : 'Aucune nouvelle relance à envoyer.');
  res.redirect('/cotisations/relances');
});

// ---------------------------------------------------------------------------
// Types d'adhérent
// ---------------------------------------------------------------------------
r.get('/types', requirePerm('members:read'), async (req, res) => {
  const types = await all<MemberType & { n: number }>(`SELECT t.*, (SELECT COUNT(*) FROM members m WHERE m.type_id = t.id AND m.status = 'active') AS n FROM member_types t ORDER BY t.active DESC, t.label`);
  const w = can(req.user, 'settings');
  res.send(appPage(req, res, "Types d'adhérent", html`
    ${pageHeader("Types d'adhérent", { subtitle: 'Catégories d’adhésion : montant, durée, droit de vote, ouverture au public.', actions: w ? btn('Nouveau type', '/types/nouveau', { icon: 'plus', tone: 'primary' }) : '' })}
    ${card('', html`<table class="table table-hover"><thead><tr><th>Type</th><th>Cotisation</th><th>Durée</th><th>Nature</th><th>Vote</th><th>En ligne</th><th class="right">Membres actifs</th></tr></thead><tbody>
      ${types.map((t) => html`<tr ${w ? html`data-href="/types/${t.id}"` : ''}><td>${w ? html`<a href="/types/${t.id}">${colorDot(t.color, t.label)}</a>` : colorDot(t.color, t.label)} ${t.active ? '' : badge('archivé', 'gray')}</td>
        <td>${t.subscription_required ? `${eur(t.amount_cents)}${t.free_amount ? ' (libre)' : ''}` : 'Non requise'}</td><td>${s_duration(t)}</td>
        <td>${{ physique: 'Personnes', morale: 'Organisations', both: 'Tous' }[t.nature]}</td><td>${t.vote ? 'Oui' : 'Non'}</td><td>${t.public_signup ? badge('Ouvert', 'green') : badge('Fermé', 'gray')}</td><td class="right">${num(t.n)}</td></tr>`)}
    </tbody></table>`, { flush: true })}`));
});

const s_duration = (t: MemberType) => (settings().subscription_mode === 'calendar' ? 'Année civile' : `${t.duration_months} mois`);

function typeForm(req: Request, res: Response, t: Partial<MemberType>, errors: Record<string, string> = {}): string {
  return appPage(req, res, "Type d'adhérent", html`
    ${pageHeader(t.id ? translateText(`Type : ${t.label}`) : "Nouveau type d'adhérent", { crumbs: [["Types d'adhérent", '/types']] })}
    <form method="post" class="card card-body stack">${csrf(req)}
      <div class="grid-2">
        ${field('Libellé', input('label', t.label, { required: true, maxlength: 80 }), { required: true, error: errors.label })}
        ${field('Couleur', input('color', t.color ?? '#6366f1', { type: 'color' }))}
      </div>
      ${field('Description (affichée sur le formulaire public)', textarea('description', t.description, 2, 500))}
      <div class="grid-3">
        ${field('Ouvert à', select('nature', [['both', 'Personnes et organisations'], ['physique', 'Personnes physiques'], ['morale', 'Personnes morales']], t.nature ?? 'both'))}
        ${field('Montant de la cotisation', moneyInputField('amount', moneyInput(t.amount_cents ?? 0)), { error: errors.amount })}
        ${field('Durée (mois)', input('duration_months', t.duration_months ?? 12, { type: 'number', min: 1, max: 120 }), { error: errors.duration_months, hint: 'Ignorée en mode « année civile ».' })}
      </div>
      <div class="grid-2">
        ${checkbox('subscription_required', t.subscription_required ?? 1, 'Cotisation requise', 'Décochez pour les membres d’honneur, bénévoles…')}
        ${checkbox('free_amount', t.free_amount, 'Montant libre', 'Le montant ci-dessus devient un minimum.')}
        ${checkbox('vote', t.vote ?? 1, 'Droit de vote à l’assemblée générale', 'Membre effectif : repris au registre des membres.')}
        ${checkbox('public_signup', t.public_signup ?? 1, 'Proposé sur le formulaire d’adhésion en ligne')}
        ${checkbox('auto_validate', t.auto_validate, 'Validation automatique', 'Les demandes en ligne sont validées dès le paiement (ou immédiatement si gratuit).')}
        ${t.id ? checkbox('active', t.active, 'Actif', 'Décochez pour archiver ce type.') : ''}
      </div>
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="/types">Annuler</a></div>
    </form>`);
}

function parseType(f: Form) {
  return {
    label: f.text('label', { required: true, max: 80 }),
    description: f.text('description', { max: 500 }),
    color: f.color('color'),
    nature: f.oneOf('nature', ['both', 'physique', 'morale'] as const) ?? 'both',
    amount_cents: f.money('amount') ?? 0,
    duration_months: f.int('duration_months', { min: 1, max: 120 }) ?? 12,
    subscription_required: f.bool('subscription_required') ? 1 : 0,
    free_amount: f.bool('free_amount') ? 1 : 0,
    vote: f.bool('vote') ? 1 : 0,
    public_signup: f.bool('public_signup') ? 1 : 0,
    auto_validate: f.bool('auto_validate') ? 1 : 0,
    active: f.bool('active') ? 1 : 0,
  };
}

r.get('/types/nouveau', requirePerm('settings'), async (req, res) => void res.send(await typeForm(req, res, {})));
r.post('/types/nouveau', requirePerm('settings'), async (req, res) => {
  const f = new Form(req.body);
  const t = parseType(f);
  if (!f.ok) return void res.status(400).send(await typeForm(req, res, t as Partial<MemberType>, f.errors));
  const id = (await run(
    `INSERT INTO member_types (label, description, color, nature, amount_cents, duration_months, subscription_required, free_amount, vote, public_signup, auto_validate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    t.label, t.description, t.color, t.nature, t.amount_cents, t.duration_months, t.subscription_required, t.free_amount, t.vote, t.public_signup, t.auto_validate,
  )).id;
  await audit(req, 'member_type.created', 'member_type', id);
  flash(res, 'success', 'Type créé.');
  res.redirect('/types');
});

r.get('/types/:id', requirePerm('settings'), async (req, res) => {
  const t = await getType(Number(req.params.id));
  if (!t) throw new NotFoundError('Type');
  res.send(await typeForm(req, res, t));
});

r.post('/types/:id', requirePerm('settings'), async (req, res) => {
  const existing = await getType(Number(req.params.id));
  if (!existing) throw new NotFoundError('Type');
  const f = new Form(req.body);
  const t = parseType(f);
  if (!f.ok) return void res.status(400).send(await typeForm(req, res, { ...t, id: existing.id } as Partial<MemberType>, f.errors));
  await run(
    `UPDATE member_types SET label = ?, description = ?, color = ?, nature = ?, amount_cents = ?, duration_months = ?, subscription_required = ?, free_amount = ?,
      vote = ?, public_signup = ?, auto_validate = ?, active = ? WHERE id = ?`,
    t.label, t.description, t.color, t.nature, t.amount_cents, t.duration_months, t.subscription_required, t.free_amount, t.vote, t.public_signup, t.auto_validate, t.active, existing.id,
  );
  await audit(req, 'member_type.updated', 'member_type', existing.id);
  flash(res, 'success', 'Type mis à jour.');
  res.redirect('/types');
});

export default r;
