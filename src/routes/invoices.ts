import { Router, type Request, type Response } from 'express';
import { all, get, nextRef, run, scalar, setting, settings, tx } from '../db/index.ts';
import { audit, can, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { formatIban } from '../lib/belgium.ts';
import { addDays, eur, fmtDate, moneyInput, parseMoney, pct, today } from '../lib/format.ts';
import { html, nl2br } from '../lib/html.ts';
import { queueEmail } from '../lib/mailer.ts';
import { Form, qs } from '../lib/validate.ts';
import { createPaymentRequest, defaultAccount, paymentLink, type PaymentRequest } from '../services/payments.ts';
import { memberName, type Member } from '../services/members.ts';
import { appPage, printPage } from '../views/layout.ts';
import { btn, card, csrf, empty, field, icon, input, pageHeader, PAYMENT_METHODS, postBtn, select, stat, statusBadge, textarea, type Tone } from '../views/ui.ts';
import { documentsCard } from './documents.ts';

const r = Router();

const STATUS: Record<string, [string, Tone]> = {
  draft: ['Brouillon', 'gray'],
  sent: ['Émise', 'blue'],
  paid: ['Payée', 'green'],
  cancelled: ['Annulée', 'red'],
};

interface Invoice {
  id: number; ref: string | null; member_id: number | null; customer_name: string; customer_email: string | null; customer_address: string | null; customer_vat: string | null;
  date: string; due_date: string; status: string; total_ht_cents: number; total_vat_cents: number; total_ttc_cents: number; note: string | null;
}
interface Line { description: string; qty: number; unit_price_cents: number; vat_rate: number }

const lineTotal = (l: Line) => Math.round(l.qty * l.unit_price_cents);

r.get('/', requirePerm('finance:read'), async (req, res) => {
  const status = qs(req.query.statut);
  const rows = await all<Invoice>(`SELECT * FROM invoices ${status in STATUS ? 'WHERE status = ?' : "WHERE ? = ''"} ORDER BY COALESCE(date, created_at) DESC, id DESC LIMIT 300`, status in STATUS ? status : '');
  const unpaid = await scalar("SELECT COALESCE(SUM(total_ttc_cents),0) FROM invoices WHERE status = 'sent'");
  const overdue = await scalar("SELECT COALESCE(SUM(total_ttc_cents),0) FROM invoices WHERE status = 'sent' AND due_date < ?", today());
  const year = today().slice(0, 4);
  const billed = await scalar("SELECT COALESCE(SUM(total_ttc_cents),0) FROM invoices WHERE status IN ('sent','paid') AND substr(date,1,4) = ?", year);
  res.send(appPage(req, res, 'Factures', html`
    ${pageHeader('Factures', { subtitle: 'Facturation des partenaires, sponsors, locations de salle, prestations…', actions: can(req.user, 'finance:write') ? btn('Nouvelle facture', '/factures/nouvelle', { icon: 'plus', tone: 'primary' }) : '' })}
    <div class="stats">${stat(`Facturé ${year}`, eur(billed))}${stat('À encaisser', eur(unpaid), { tone: unpaid ? 'amber' : undefined })}${stat('En retard', eur(overdue), { tone: overdue ? 'red' : undefined })}</div>
    <div class="tabs">${[['', 'Toutes'], ['draft', 'Brouillons'], ['sent', 'Émises'], ['paid', 'Payées'], ['cancelled', 'Annulées']].map(([k, l]) => html`<a href="?statut=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Numéro</th><th>Client</th><th>Date</th><th>Échéance</th><th>Statut</th><th class="right">Total TTC</th></tr></thead><tbody>
      ${rows.map((i) => html`<tr data-href="/factures/${i.id}"><td><a href="/factures/${i.id}">${i.ref ?? '(brouillon)'}</a></td><td>${i.customer_name}</td><td>${fmtDate(i.date)}</td>
        <td>${i.status === 'sent' && i.due_date < today() ? html`<span class="neg">${fmtDate(i.due_date)}</span>` : fmtDate(i.due_date)}</td><td>${statusBadge(STATUS, i.status)}</td><td class="right">${eur(i.total_ttc_cents)}</td></tr>`)}
    </tbody></table>` : empty('Aucune facture', 'Créez votre première facture.'), { flush: true })}`));
});

async function invoiceForm(req: Request, res: Response, inv: Partial<Invoice>, lines: Line[], errors: Record<string, string> = {}): Promise<string> {
  const members = await all<Member>("SELECT id, ref, first_name, last_name, company, nature FROM members WHERE status = 'active' ORDER BY COALESCE(company, last_name) LIMIT 2000");
  const rows = lines.length ? lines : [{ description: '', qty: 1, unit_price_cents: 0, vat_rate: 0 }];
  return appPage(req, res, 'Facture', html`
    ${pageHeader(inv.id ? 'Modifier le brouillon' : 'Nouvelle facture', { crumbs: [['Factures', '/factures']] })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error"><span>${Object.values(errors)[0]}</span></div>` : ''}
    <form method="post" class="card card-body stack">${csrf(req)}
      <div class="grid-2">
        ${field('Client', input('customer_name', inv.customer_name, { required: true, maxlength: 150 }), { required: true, error: errors.customer_name })}
        ${field('Lier à un adhérent (facultatif)', select('member_id', members.map((m) => [m.id, `${memberName(m)} — ${m.ref}`]), inv.member_id ?? '', { empty: '—' }))}
      </div>
      <div class="grid-2">
        ${field('E-mail', input('customer_email', inv.customer_email, { type: 'email' }), { error: errors.customer_email })}
        ${field('N° TVA / BCE', input('customer_vat', inv.customer_vat, { maxlength: 30 }))}
      </div>
      ${field('Adresse de facturation', textarea('customer_address', inv.customer_address, 2, 300))}
      <div class="grid-2">
        ${field('Date', input('date', inv.date ?? today(), { type: 'date', required: true }), { error: errors.date })}
        ${field("Date d'échéance", input('due_date', inv.due_date ?? addDays(today(), Number(setting('invoice_due_days')) || 30), { type: 'date', required: true }), { error: errors.due_date })}
      </div>
      <fieldset class="form-section"><legend>Lignes</legend>
        <table class="table lines" data-lines><thead><tr><th>Description</th><th class="w-qty">Qté</th><th class="w-price">Prix unitaire HT</th><th class="w-vat">TVA %</th><th></th></tr></thead><tbody>
          ${rows.map((l) => html`<tr>
            <td><input name="line_desc" value="${l.description}" maxlength="300" required></td>
            <td><input name="line_qty" value="${l.qty}" inputmode="decimal" required></td>
            <td><input name="line_price" value="${moneyInput(l.unit_price_cents)}" inputmode="decimal" required></td>
            <td><select name="line_vat">${[0, 6, 12, 21].map((v) => html`<option value="${v}" ${v === l.vat_rate ? 'selected' : ''}>${pct(v)}</option>`)}</select></td>
            <td><button type="button" class="icon-btn" data-remove-line aria-label="Supprimer la ligne">${icon('trash')}</button></td></tr>`)}
        </tbody></table>
        <button type="button" class="btn btn-ghost btn-sm" data-add-line>${icon('plus')}Ajouter une ligne</button>
      </fieldset>
      ${field('Note / conditions', textarea('note', inv.note ?? setting('invoice_footer'), 3, 1000))}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer le brouillon</button><a class="btn btn-ghost" href="/factures">Annuler</a></div>
    </form>`);
}

async function parseInvoice(f: Form) {
  const inv = {
    customer_name: f.text('customer_name', { required: true, max: 150 }),
    customer_email: f.email('customer_email'),
    customer_vat: f.text('customer_vat', { max: 30 }),
    customer_address: f.text('customer_address', { max: 300 }),
    member_id: f.int('member_id'),
    date: f.date('date', { required: true }),
    due_date: f.date('due_date', { required: true }),
    note: f.text('note', { max: 1000 }),
  };
  if (inv.member_id && !await get('SELECT 1 FROM members WHERE id = ?', inv.member_id)) inv.member_id = null;
  const desc = f.list('line_desc'), qty = f.list('line_qty'), price = f.list('line_price'), vat = f.list('line_vat');
  const lines: Line[] = [];
  for (let i = 0; i < Math.min(desc.length, 100); i++) {
    const d = desc[i]?.trim().slice(0, 300);
    if (!d) continue;
    const q = Number((qty[i] ?? '1').replace(',', '.'));
    const p = parseMoney(price[i] ?? '');
    const v = Number(vat[i]);
    if (!Number.isFinite(q) || q <= 0 || q > 100000) f.error('lines', `Ligne ${i + 1} : quantité invalide.`);
    if (Number.isNaN(p)) f.error('lines', `Ligne ${i + 1} : prix invalide.`);
    if (![0, 6, 12, 21].includes(v)) f.error('lines', `Ligne ${i + 1} : taux de TVA invalide.`);
    lines.push({ description: d, qty: q, unit_price_cents: Number.isNaN(p) ? 0 : p, vat_rate: v });
  }
  if (!lines.length) f.error('lines', 'Ajoutez au moins une ligne.');
  if (inv.date && inv.due_date && inv.due_date < inv.date) f.error('due_date', "L'échéance doit suivre la date de facture.");
  return { inv, lines };
}

async function saveLines(invoiceId: number, lines: Line[]): Promise<void> {
  await run('DELETE FROM invoice_lines WHERE invoice_id = ?', invoiceId);
  let ht = 0, vat = 0;
  for (const [i, l] of lines.entries()) {
    await run('INSERT INTO invoice_lines (invoice_id, description, qty, unit_price_cents, vat_rate, position) VALUES (?, ?, ?, ?, ?, ?)', invoiceId, l.description, l.qty, l.unit_price_cents, l.vat_rate, i);
    const t = lineTotal(l);
    ht += t;
    vat += Math.round((t * l.vat_rate) / 100);
  }
  await run('UPDATE invoices SET total_ht_cents = ?, total_vat_cents = ?, total_ttc_cents = ? WHERE id = ?', ht, vat, ht + vat, invoiceId);
}

r.get('/nouvelle', requirePerm('finance:write'), async (req, res) => void res.send(await invoiceForm(req, res, {}, [])));

r.post('/nouvelle', requirePerm('finance:write'), async (req, res) => {
  const f = new Form(req.body);
  const { inv, lines } = await parseInvoice(f);
  if (!f.ok) return void res.status(400).send(await invoiceForm(req, res, inv as Partial<Invoice>, lines, f.errors));
  const id = await tx(async () => {
    const iid = (await run('INSERT INTO invoices (member_id, customer_name, customer_email, customer_address, customer_vat, date, due_date, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      inv.member_id, inv.customer_name, inv.customer_email, inv.customer_address, inv.customer_vat, inv.date, inv.due_date, inv.note)).id;
    await saveLines(iid, lines);
    return iid;
  });
  await audit(req, 'invoice.created', 'invoice', id);
  flash(res, 'success', 'Brouillon enregistré.');
  res.redirect(`/factures/${id}`);
});

const loadInvoice = async (req: Request): Promise<Invoice> => {
  const i = await get<Invoice>('SELECT * FROM invoices WHERE id = ?', Number(req.params.id));
  if (!i) throw new NotFoundError('Facture');
  return i;
};
const linesOf = async (id: number) => await all<Line>('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position', id);

r.get('/:id/modifier', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status !== 'draft') return void res.redirect(`/factures/${i.id}`);
  res.send(await invoiceForm(req, res, i, await linesOf(i.id)));
});

r.post('/:id/modifier', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status !== 'draft') return void res.redirect(`/factures/${i.id}`);
  const f = new Form(req.body);
  const { inv, lines } = await parseInvoice(f);
  if (!f.ok) return void res.status(400).send(await invoiceForm(req, res, { ...inv, id: i.id } as Partial<Invoice>, lines, f.errors));
  await tx(async () => {
    await run('UPDATE invoices SET member_id = ?, customer_name = ?, customer_email = ?, customer_address = ?, customer_vat = ?, date = ?, due_date = ?, note = ? WHERE id = ?',
      inv.member_id, inv.customer_name, inv.customer_email, inv.customer_address, inv.customer_vat, inv.date, inv.due_date, inv.note, i.id);
    await saveLines(i.id, lines);
  });
  await audit(req, 'invoice.updated', 'invoice', i.id);
  flash(res, 'success', 'Brouillon mis à jour.');
  res.redirect(`/factures/${i.id}`);
});

r.get('/:id', requirePerm('finance:read'), async (req, res) => {
  const i = await loadInvoice(req);
  const lines = await linesOf(i.id);
  const w = can(req.user, 'finance:write');
  const pr = await get<PaymentRequest>("SELECT * FROM payment_requests WHERE purpose = 'invoice' AND ref_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1", i.id);
  const pay = await get<{ date: string; method: string }>('SELECT date, method FROM payments WHERE invoice_id = ? LIMIT 1', i.id);
  const acc = await all<{ id: number; label: string }>('SELECT id, label FROM bank_accounts WHERE active = 1');
  res.send(appPage(req, res, `Facture ${i.ref ?? ''}`, html`
    ${pageHeader(`${i.ref ?? 'Brouillon'} — ${i.customer_name}`, { crumbs: [['Factures', '/factures']], subtitle: html`${statusBadge(STATUS, i.status)} · ${fmtDate(i.date)} · échéance ${fmtDate(i.due_date)}`,
      actions: html`${btn('Aperçu / PDF', `/factures/${i.id}/imprimer`, { icon: 'printer', target: '_blank' })}
        ${w && i.status === 'draft' ? html`${btn('Modifier', `/factures/${i.id}/modifier`, { icon: 'edit' })}${postBtn(req, `/factures/${i.id}/valider`, 'Valider et numéroter', { tone: 'primary', icon: 'check', confirm: 'Valider la facture ? Un numéro définitif lui sera attribué et elle ne sera plus modifiable.' })}${postBtn(req, `/factures/${i.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer ce brouillon ?' })}` : ''}
        ${w && i.status === 'sent' && i.customer_email ? postBtn(req, `/factures/${i.id}/envoyer`, 'Envoyer par e-mail', { icon: 'send' }) : ''}
        ${w && i.status === 'sent' ? postBtn(req, `/factures/${i.id}/annuler`, 'Annuler', { tone: 'ghost', confirm: "Annuler cette facture ? En comptabilité, établissez une note de crédit si elle a été transmise." }) : ''}` })}
    <div class="grid-2-1">
      <div class="stack">
        ${card('Détail', html`<table class="table"><thead><tr><th>Description</th><th class="right">Qté</th><th class="right">PU HT</th><th class="right">TVA</th><th class="right">Total HT</th></tr></thead><tbody>
          ${lines.map((l) => html`<tr><td>${l.description}</td><td class="right">${l.qty}</td><td class="right">${eur(l.unit_price_cents)}</td><td class="right">${pct(l.vat_rate)}</td><td class="right">${eur(lineTotal(l))}</td></tr>`)}
          </tbody><tfoot><tr><td colspan="4" class="right">Total HT</td><td class="right">${eur(i.total_ht_cents)}</td></tr><tr><td colspan="4" class="right">TVA</td><td class="right">${eur(i.total_vat_cents)}</td></tr><tr><td colspan="4" class="right"><strong>Total TTC</strong></td><td class="right"><strong>${eur(i.total_ttc_cents)}</strong></td></tr></tfoot></table>`, { flush: true })}
        ${await documentsCard(req, 'invoice', i.id, `/factures/${i.id}/documents`)}
      </div>
      <div class="stack">
        ${card('Client', html`<p><strong>${i.customer_name}</strong><br>${nl2br(i.customer_address)}</p><p class="muted">${i.customer_email ?? ''}${i.customer_vat ? html`<br>TVA ${i.customer_vat}` : ''}</p>${i.member_id ? html`<a href="/adherents/${i.member_id}">Fiche adhérent</a>` : ''}`)}
        ${card('Paiement', pay ? html`<p>Payée le <strong>${fmtDate(pay.date)}</strong> (${PAYMENT_METHODS[pay.method]}).</p>`
          : i.status === 'sent' ? html`
            ${pr ? html`<p>Communication : <code>${pr.structured_ref}</code></p><p><a href="${paymentLink(pr.token)}" target="_blank">Page de paiement en ligne</a></p>` : ''}
            ${w ? html`<form method="post" action="/factures/${i.id}/payer" class="stack">${csrf(req)}
              ${field('Date', input('date', today(), { type: 'date' }))}${field('Compte', select('account_id', acc.map((a) => [a.id, a.label]), acc[0]?.id))}
              ${field('Moyen', select('method', [['transfer', 'Virement'], ['cash', 'Espèces'], ['bancontact', 'Bancontact'], ['other', 'Autre']], 'transfer'))}
              <button class="btn btn-primary btn-sm" type="submit">Enregistrer le paiement</button></form>` : ''}`
          : html`<p class="muted">${i.status === 'draft' ? 'Validez la facture pour la rendre payable.' : '—'}</p>`)}
      </div>
    </div>`));
});

r.post('/:id/valider', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status === 'draft') {
    await tx(async () => {
      const ref = await nextRef('invoice', setting('invoice_prefix') || 'FA');
      await run("UPDATE invoices SET status = 'sent', ref = ?, date = CASE WHEN date < ? THEN ? ELSE date END WHERE id = ?", ref, today(), today(), i.id);
      if (i.total_ttc_cents > 0) await createPaymentRequest({ purpose: 'invoice', refId: i.id, memberId: i.member_id, email: i.customer_email, amountCents: i.total_ttc_cents, description: `Facture ${ref} — ${setting('org_name')}`, validDays: 365 });
    });
    await audit(req, 'invoice.validated', 'invoice', i.id);
    flash(res, 'success', 'Facture validée et numérotée.');
  }
  res.redirect(`/factures/${i.id}`);
});

r.post('/:id/envoyer', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  const pr = await get<PaymentRequest>("SELECT * FROM payment_requests WHERE purpose = 'invoice' AND ref_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1", i.id);
  if (i.status !== 'sent' || !i.customer_email) return void res.redirect(`/factures/${i.id}`);
  const s = settings();
  await queueEmail({
    to: i.customer_email, subject: `Facture ${i.ref} — ${s.org_name}`, kind: 'invoice', memberId: i.member_id,
    text: `Bonjour,\n\nVeuillez trouver ci-dessous notre facture ${i.ref} du ${fmtDate(i.date)}, d'un montant de ${eur(i.total_ttc_cents)}, payable au plus tard le ${fmtDate(i.due_date)}.` +
      (pr ? `\n\nConsulter et payer : ${paymentLink(pr.token)}\nVirement : ${s.org_iban ? formatIban(s.org_iban) : ''} — communication ${pr.structured_ref}` : '') + '\n\nMerci.',
  });
  await audit(req, 'invoice.sent', 'invoice', i.id);
  flash(res, 'success', 'Facture envoyée.');
  res.redirect(`/factures/${i.id}`);
});

r.post('/:id/payer', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status !== 'sent') return void res.redirect(`/factures/${i.id}`);
  const f = new Form(req.body);
  const method = f.oneOf('method', Object.keys(PAYMENT_METHODS)) ?? 'transfer';
  await tx(async () => {
    await run("INSERT INTO payments (account_id, date, amount_cents, method, label, category, reference, invoice_id, member_id, created_by) VALUES (?, ?, ?, ?, ?, 'invoice', ?, ?, ?, ?)",
      f.int('account_id') ?? await defaultAccount(method), f.date('date') ?? today(), i.total_ttc_cents, method, `Facture ${i.ref} — ${i.customer_name}`, i.ref, i.id, i.member_id, req.user!.id);
    await run("UPDATE invoices SET status = 'paid' WHERE id = ?", i.id);
    await run("UPDATE payment_requests SET status = 'cancelled' WHERE purpose = 'invoice' AND ref_id = ? AND status = 'open'", i.id);
  });
  await audit(req, 'invoice.paid', 'invoice', i.id);
  flash(res, 'success', 'Paiement enregistré.');
  res.redirect(`/factures/${i.id}`);
});

r.post('/:id/annuler', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status === 'sent') {
    await run("UPDATE invoices SET status = 'cancelled' WHERE id = ?", i.id);
    await run("UPDATE payment_requests SET status = 'cancelled' WHERE purpose = 'invoice' AND ref_id = ? AND status = 'open'", i.id);
    await audit(req, 'invoice.cancelled', 'invoice', i.id);
  }
  res.redirect(`/factures/${i.id}`);
});

r.post('/:id/supprimer', requirePerm('finance:write'), async (req, res) => {
  const i = await loadInvoice(req);
  if (i.status !== 'draft') throw new NotFoundError('Brouillon');
  await run('DELETE FROM invoices WHERE id = ?', i.id);
  await audit(req, 'invoice.deleted', 'invoice', i.id);
  flash(res, 'success', 'Brouillon supprimé.');
  res.redirect('/factures');
});

r.get('/:id/imprimer', requirePerm('finance:read'), async (req, res) => {
  const i = await loadInvoice(req);
  const lines = await linesOf(i.id);
  const o = settings();
  const pr = await get<PaymentRequest>("SELECT * FROM payment_requests WHERE purpose = 'invoice' AND ref_id = ? ORDER BY id DESC LIMIT 1", i.id);
  const byRate = new Map<number, number>();
  for (const l of lines) byRate.set(l.vat_rate, (byRate.get(l.vat_rate) ?? 0) + lineTotal(l));
  res.send(printPage(`Facture ${i.ref ?? 'brouillon'}`, html`<div class="doc">
    ${i.status === 'draft' ? html`<div class="watermark">BROUILLON</div>` : ''}
    <header class="doc-head"><div><h1>${o.org_name}</h1><p>${o.org_legal_form}${o.org_company_number ? ` · BCE ${o.org_company_number}` : ''}</p><p class="muted">${o.org_address}<br>${o.org_postal_code} ${o.org_city}<br>${o.org_email}</p></div>
      <div class="right"><h2>Facture</h2><p>N° <strong>${i.ref ?? '—'}</strong></p><p>Date : ${fmtDate(i.date)}<br>Échéance : ${fmtDate(i.due_date)}</p></div></header>
    <section class="doc-to"><span class="muted">Facturé à</span><strong>${i.customer_name}</strong><span>${nl2br(i.customer_address)}</span>${i.customer_vat ? html`<span>TVA : ${i.customer_vat}</span>` : ''}</section>
    <table class="doc-table"><thead><tr><th>Description</th><th class="right">Qté</th><th class="right">PU HT</th><th class="right">TVA</th><th class="right">Total HT</th></tr></thead>
      <tbody>${lines.map((l) => html`<tr><td>${l.description}</td><td class="right">${l.qty}</td><td class="right">${eur(l.unit_price_cents)}</td><td class="right">${pct(l.vat_rate)}</td><td class="right">${eur(lineTotal(l))}</td></tr>`)}</tbody>
      <tfoot><tr><td colspan="4" class="right">Total HT</td><td class="right">${eur(i.total_ht_cents)}</td></tr>
        ${[...byRate].filter(([r]) => r > 0).map(([rate, base]) => html`<tr><td colspan="4" class="right">TVA ${rate} % sur ${eur(base)}</td><td class="right">${eur(Math.round((base * rate) / 100))}</td></tr>`)}
        <tr><td colspan="4" class="right"><strong>Total TTC</strong></td><td class="right"><strong>${eur(i.total_ttc_cents)}</strong></td></tr></tfoot></table>
    ${i.total_vat_cents === 0 ? html`<p class="muted small">Opération non soumise à la TVA ou exemptée (art. 44 du Code TVA) — à adapter selon la situation de l'association.</p>` : ''}
    ${o.org_iban ? html`<p>Paiement par virement sur <strong>${formatIban(o.org_iban)}</strong>${o.org_bic ? ` (BIC ${o.org_bic})` : ''}${pr ? html` avec la communication structurée <strong>${pr.structured_ref}</strong>` : ''}.</p>` : ''}
    ${i.note ? html`<p>${nl2br(i.note)}</p>` : ''}
    <footer class="doc-foot">${o.org_name} ${o.org_legal_form} · ${o.org_address} ${o.org_postal_code} ${o.org_city}${o.org_company_number ? ` · BCE ${o.org_company_number}` : ''}</footer>
  </div>`));
});

export default r;
