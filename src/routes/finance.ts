import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { all, get, nextRef, run, scalar, tx } from '../db/index.ts';
import { audit, can, csrfAfterUpload, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { formatIban, isValidIban, normalizeIban } from '../lib/belgium.ts';
import { parseCsv, sendCsv } from '../lib/csv.ts';
import { eur, fmtDate, fmtDateTime, isDate, moneyInput, num, parseMoney, today } from '../lib/format.ts';
import { translateText } from '../lib/i18n.ts';
import { html, type SafeHtml } from '../lib/html.ts';
import { Form, qs, toInt } from '../lib/validate.ts';
import { cancelRequest, fulfillRequest, paymentLink, type PaymentRequest } from '../services/payments.ts';
import { appPage } from '../views/layout.ts';
import {
  badge, btn, card, csrf, donut, empty, field, icon, input, moneyInputField, pageHeader, pageParam, pagination, PAYMENT_CATEGORIES, PAYMENT_METHODS, postBtn, select, stat, textarea,
} from '../views/ui.ts';
import { documentsCard } from './documents.ts';

const r = Router();
const accounts = async () => await all<{ id: number; label: string; kind: string; iban: string | null; bic: string | null; opening_balance_cents: number; active: number }>('SELECT * FROM bank_accounts ORDER BY active DESC, id');
const PURPOSES: Record<string, string> = { subscription: 'Cotisation', donation: 'Don', event: 'Événement', invoice: 'Facture' };

// ---------------------------------------------------------------------------
// Paiements attendus (demandes ouvertes) + rapprochement des virements
// ---------------------------------------------------------------------------
r.get('/paiements', requirePerm('finance:read'), async (req, res) => {
  const status = qs(req.query.statut) || 'open';
  const rows = await all<PaymentRequest>(`SELECT * FROM payment_requests WHERE status = ? ORDER BY id DESC LIMIT 300`, ['open', 'paid', 'cancelled'].includes(status) ? status : 'open');
  const w = can(req.user, 'finance:write');
  const acc = (await accounts()).filter((a) => a.active);
  res.send(appPage(req, res, 'Paiements attendus', html`
    ${pageHeader('Paiements attendus', { subtitle: 'Demandes de paiement envoyées (cotisations, dons, inscriptions, factures) avec leur communication structurée.' })}
    <div class="tabs">${[['open', 'En attente'], ['paid', 'Payés'], ['cancelled', 'Annulés']].map(([k, l]) => html`<a href="?statut=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Objet</th><th>Communication</th><th>Créée</th><th class="right">Montant</th><th></th></tr></thead><tbody>
      ${rows.map((p) => html`<tr>
        <td><span class="badge badge-gray">${PURPOSES[p.purpose]}</span> ${translateText(p.description)}${p.member_id ? html` · <a href="/adherents/${p.member_id}">fiche</a>` : ''}<div class="muted small">${p.email ?? ''}</div></td>
        <td><code>${p.structured_ref}</code></td>
        <td class="nowrap">${fmtDateTime(p.created_at)}${p.status === 'open' && p.expires_at < new Date().toISOString().replace('T', ' ') ? html`<br>${badge('expirée', 'gray')}` : ''}${p.paid_at ? html`<br><span class="muted small">payé ${fmtDateTime(p.paid_at)}</span>` : ''}</td>
        <td class="right">${eur(p.amount_cents)}</td>
        <td class="right">${p.status === 'open' && w ? html`<details class="menu"><summary class="btn btn-secondary btn-sm">Marquer reçu</summary><div class="menu-body">
          <form method="post" action="/paiements/${p.id}/recu" class="stack">${csrf(req)}
            ${field('Moyen', select('method', [['transfer', 'Virement'], ['cash', 'Espèces'], ['bancontact', 'Bancontact'], ['cheque', 'Chèque'], ['other', 'Autre']], 'transfer'))}
            ${field('Compte', select('account_id', acc.map((a) => [a.id, a.label]), acc[0]?.id))}
            ${field('Date', input('date', today(), { type: 'date' }))}
            <button class="btn btn-primary btn-sm" type="submit">Confirmer</button></form></div></details>
          <a class="icon-btn" href="${paymentLink(p.token)}" target="_blank" title="Page de paiement">${icon('link')}</a>
          ${postBtn(req, `/paiements/${p.id}/annuler`, '', { tone: 'ghost', icon: 'x', confirm: 'Annuler cette demande de paiement ?' })}` : ''}</td></tr>`)}
    </tbody></table>` : empty('Aucune demande', status === 'open' ? 'Aucun paiement en attente.' : 'Rien à afficher.'), { flush: true })}
    ${w && status === 'open' ? card('Rapprochement automatique des virements', html`
      <p class="muted">Importez l'extrait de compte (CSV exporté depuis votre banque : Belfius, BNP Paribas Fortis, ING, KBC, Argenta…). Les virements portant une communication structurée connue et le bon montant sont automatiquement rapprochés.</p>
      <form method="post" action="/paiements/import" enctype="multipart/form-data" class="row-form">${csrf(req)}
        <input type="file" name="file" accept=".csv,text/csv" required>
        ${select('account_id', acc.map((a) => [a.id, a.label]), acc[0]?.id)}
        <button class="btn btn-primary" type="submit">${icon('upload')}Importer et rapprocher</button>
      </form>`) : ''}
  `));
});

r.post('/paiements/:id/recu', requirePerm('finance:write'), async (req, res) => {
  const f = new Form(req.body);
  const ok = await fulfillRequest(Number(req.params.id), {
    method: f.oneOf('method', Object.keys(PAYMENT_METHODS)) ?? 'transfer',
    accountId: f.int('account_id'),
    date: f.date('date') ?? today(),
    userId: req.user!.id,
  });
  await audit(req, 'payment_request.marked_paid', 'payment_request', Number(req.params.id));
  flash(res, ok ? 'success' : 'error', ok ? 'Paiement enregistré.' : 'Cette demande a déjà été traitée.');
  res.redirect('/paiements');
});

r.post('/paiements/:id/annuler', requirePerm('finance:write'), async (req, res) => {
  await cancelRequest(Number(req.params.id));
  await audit(req, 'payment_request.cancelled', 'payment_request', Number(req.params.id));
  flash(res, 'success', 'Demande annulée.');
  res.redirect('/paiements');
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 } });

r.post('/paiements/import', requirePerm('finance:write'), upload.single('file'), csrfAfterUpload, async (req, res) => {
  const accountId = toInt(req.body?.account_id) || null;
  if (!req.file) return void res.redirect('/paiements');
  const rows = parseCsv(req.file.buffer.toString('utf8'));
  const open = await all<PaymentRequest>("SELECT * FROM payment_requests WHERE status = 'open'");
  const byRef = new Map(open.map((p) => [p.structured_ref.replace(/\D/g, ''), p]));
  let matched = 0, unmatched = 0;
  for (const row of rows.slice(1)) {
    const text = row.join(' ');
    const refs = [...text.matchAll(/(?:\+\+\+|\*\*\*)?\s*(\d{3})\s*\/?\s*(\d{4})\s*\/?\s*(\d{5})\s*(?:\+\+\+|\*\*\*)?/g)].map((m) => m[1] + m[2] + m[3]);
    const pr = refs.map((x) => byRef.get(x)).find(Boolean);
    if (!pr) {
      unmatched++;
      continue;
    }
    const amounts = row.map((c) => parseMoney(c)).filter((n) => !Number.isNaN(n));
    const date = row.map((c) => {
      const m = c.trim().match(/^(\d{2})[/.-](\d{2})[/.-](\d{4})$/);
      return m ? `${m[3]}-${m[2]}-${m[1]}` : c.trim().slice(0, 10);
    }).find(isDate) ?? today();
    if (!amounts.includes(pr.amount_cents)) {
      unmatched++;
      continue;
    }
    if (await fulfillRequest(pr.id, { method: 'transfer', accountId, date, userId: req.user!.id })) {
      matched++;
      byRef.delete(pr.structured_ref.replace(/\D/g, ''));
    }
  }
  await audit(req, 'bank.statement_import', 'payment', null, { matched, unmatched });
  flash(res, 'success', `${matched} virement(s) rapproché(s) automatiquement · ${unmatched} ligne(s) sans correspondance.`);
  res.redirect('/paiements');
});

// ---------------------------------------------------------------------------
// Trésorerie : comptes et écritures
// ---------------------------------------------------------------------------
r.get('/tresorerie', requirePerm('finance:read'), async (req, res) => {
  const acc = await accounts();
  const balances = new Map((await all<{ account_id: number; total: number }>('SELECT account_id, SUM(amount_cents) AS total FROM payments GROUP BY account_id')).map((x) => [x.account_id, x.total]));
  const account = toInt(req.query.compte);
  const cat = qs(req.query.categorie);
  const month = qs(req.query.mois);
  const page = pageParam(req);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (account) { where.push('p.account_id = ?'); params.push(account); }
  if (cat && cat in PAYMENT_CATEGORIES) { where.push('p.category = ?'); params.push(cat); }
  if (/^\d{4}(-\d{2})?$/.test(month)) { where.push('p.date LIKE ?'); params.push(`${month}%`); }
  const sql = `FROM payments p LEFT JOIN bank_accounts a ON a.id = p.account_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  const total = await scalar(`SELECT COUNT(*) ${sql}`, ...params);
  const rows = await all<{ id: number; date: string; label: string; amount_cents: number; method: string; category: string; reference: string | null; account_label: string | null; reconciled: number; member_id: number | null; expense_id: number | null; invoice_id: number | null; donation_id: number | null }>(
    `SELECT p.*, a.label AS account_label ${sql} ORDER BY p.date DESC, p.id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const year = today().slice(0, 4);
  const byCat = await all<{ category: string; total: number }>("SELECT category, SUM(amount_cents) AS total FROM payments WHERE amount_cents > 0 AND substr(date,1,4) = ? GROUP BY category ORDER BY total DESC", year);
  const inYear = await scalar("SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE amount_cents > 0 AND substr(date,1,4) = ?", year);
  const outYear = await scalar("SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE amount_cents < 0 AND substr(date,1,4) = ?", year);
  const totalBalance = acc.filter((a) => a.active).reduce((s, a) => s + a.opening_balance_cents + (balances.get(a.id) ?? 0), 0);
  const w = can(req.user, 'finance:write');
  const query = new URLSearchParams(req.query as Record<string, string>);
  query.delete('page');

  res.send(appPage(req, res, 'Trésorerie', html`
    ${pageHeader('Trésorerie', { subtitle: 'Comptes bancaires, caisse et paiements en ligne — toutes les recettes et dépenses.',
      actions: html`${btn('Export CSV', `/tresorerie/export.csv?${query}`, { icon: 'download', tone: 'ghost' })}${w ? btn('Nouvelle écriture', '/tresorerie/ecriture', { icon: 'plus', tone: 'primary' }) : ''}` })}
    <div class="stats">
      ${stat('Solde total', eur(totalBalance))}
      ${stat(`Recettes ${year}`, eur(inYear), { tone: 'green' })}
      ${stat(`Dépenses ${year}`, eur(-outYear), { tone: 'red' })}
      ${stat(`Résultat ${year}`, eur(inYear + outYear), { tone: inYear + outYear >= 0 ? 'green' : 'red' })}
    </div>
    <div class="grid-2-1">
      ${card('Comptes', html`<table class="table"><tbody>${acc.map((a) => html`<tr>
        <td><a href="?compte=${a.id}"><strong>${a.label}</strong></a> ${a.active ? '' : badge('clôturé', 'gray')}<div class="muted small">${{ bank: 'Banque', cash: 'Caisse', online: 'Paiement en ligne' }[a.kind]}${a.iban ? ` · ${formatIban(a.iban)}` : ''}</div></td>
        <td class="right"><strong>${eur(a.opening_balance_cents + (balances.get(a.id) ?? 0))}</strong></td></tr>`)}</tbody></table>`,
        { flush: true, actions: can(req.user, 'settings') ? btn('Ajouter un compte', '/tresorerie/comptes/nouveau', { tone: 'ghost', icon: 'plus' }) : '' })}
      ${card(`Recettes ${year} par nature`, donut(byCat.map((c) => ({ label: PAYMENT_CATEGORIES[c.category], value: c.total })), { money: true }))}
    </div>
    <form class="filters" method="get">
      ${select('compte', acc.map((a) => [a.id, a.label]), account || '', { empty: 'Tous les comptes', autosubmit: true })}
      ${select('categorie', Object.entries(PAYMENT_CATEGORIES) as [string, string][], cat, { empty: 'Toutes natures', autosubmit: true })}
      <input type="month" name="mois" value="${month}" data-autosubmit>
      ${query.toString() ? html`<a class="btn btn-ghost" href="/tresorerie">Réinitialiser</a>` : ''}
    </form>
    ${card('Écritures', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Libellé</th><th>Nature</th><th>Moyen</th><th>Compte</th><th class="right">Montant</th><th></th></tr></thead><tbody>
      ${rows.map((p) => html`<tr><td class="nowrap">${fmtDate(p.date)}</td>
        <td>${p.label}${p.reference ? html`<div class="muted small">${p.reference}</div>` : ''}</td>
        <td>${PAYMENT_CATEGORIES[p.category]}</td><td>${PAYMENT_METHODS[p.method]}</td><td class="muted">${p.account_label ?? '—'}</td>
        <td class="right ${p.amount_cents < 0 ? 'neg' : 'pos'}">${eur(p.amount_cents)}</td>
        <td class="right nowrap">${w ? postBtn(req, `/tresorerie/${p.id}/rapprocher`, p.reconciled ? '✓ Rapproché' : 'Rapprocher', { tone: p.reconciled ? 'ghost' : 'secondary' }) : p.reconciled ? badge('Rapproché', 'green') : ''}
          ${w && !p.reconciled && p.category === 'other' ? postBtn(req, `/tresorerie/${p.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer cette écriture ?' }) : ''}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune écriture', 'Les paiements apparaîtront ici.'), { flush: true })}
  `));
});

r.get('/tresorerie/export.csv', requirePerm('finance:read'), async (req, res) => {
  const rows = await all<{ date: string; label: string; amount_cents: number; method: string; category: string; reference: string | null; account_label: string | null; reconciled: number }>(
    'SELECT p.*, a.label AS account_label FROM payments p LEFT JOIN bank_accounts a ON a.id = p.account_id ORDER BY p.date, p.id');
  await audit(req, 'finance.export_csv', 'payment', null);
  sendCsv(res, `tresorerie-${today()}.csv`, ['Date', 'Libellé', 'Nature', 'Moyen', 'Compte', 'Référence', 'Montant', 'Rapproché'],
    rows.map((p) => [p.date, p.label, PAYMENT_CATEGORIES[p.category], PAYMENT_METHODS[p.method], p.account_label, p.reference, (p.amount_cents / 100).toFixed(2).replace('.', ','), p.reconciled ? 'oui' : 'non']));
});

async function entryForm(req: Request, res: Response, v: Record<string, string>, errors: Record<string, string> = {}): Promise<string> {
  return appPage(req, res, 'Nouvelle écriture', html`
    ${pageHeader('Nouvelle écriture', { crumbs: [['Trésorerie', '/tresorerie']], subtitle: 'Recette ou dépense diverse (subsides, ventes, frais bancaires…). Les cotisations, dons et factures s’enregistrent depuis leur module.' })}
    <form method="post" class="card card-body stack">${csrf(req)}
      <div class="grid-3">
        ${field('Sens', select('direction', [['in', 'Recette'], ['out', 'Dépense']], v.direction ?? 'in'))}
        ${field('Montant', moneyInputField('amount', v.amount ?? '', true), { required: true, error: errors.amount })}
        ${field('Date', input('date', v.date ?? today(), { type: 'date', required: true }), { error: errors.date })}
      </div>
      ${field('Libellé', input('label', v.label, { required: true, maxlength: 200 }), { required: true, error: errors.label })}
      <div class="grid-3">
        ${field('Compte', select('account_id', (await accounts()).filter((a) => a.active).map((a) => [a.id, a.label]), v.account_id), { error: errors.account_id })}
        ${field('Moyen', select('method', Object.entries(PAYMENT_METHODS).filter(([k]) => k !== 'stripe') as [string, string][], v.method ?? 'transfer'))}
        ${field('Référence', input('reference', v.reference, { maxlength: 100 }))}
      </div>
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="/tresorerie">Annuler</a></div>
    </form>`);
}

r.get('/tresorerie/ecriture', requirePerm('finance:write'), async (req, res) => void res.send(await entryForm(req, res, {})));
r.post('/tresorerie/ecriture', requirePerm('finance:write'), async (req, res) => {
  const f = new Form(req.body);
  const amount = f.money('amount', { required: true, min: 1 });
  const date = f.date('date', { required: true });
  const label = f.text('label', { required: true });
  const accountId = f.int('account_id', { required: true });
  if (accountId && !await get('SELECT 1 FROM bank_accounts WHERE id = ? AND active = 1', accountId)) f.error('account_id', 'Compte invalide.');
  if (!f.ok) return void res.status(400).send(await entryForm(req, res, f.body as Record<string, string>, f.errors));
  const signed = f.raw('direction') === 'out' ? -amount! : amount!;
  const id = (await run(
    "INSERT INTO payments (account_id, date, amount_cents, method, label, category, reference, created_by) VALUES (?, ?, ?, ?, ?, 'other', ?, ?)",
    accountId, date, signed, f.oneOf('method', Object.keys(PAYMENT_METHODS)) ?? 'transfer', label, f.text('reference', { max: 100 }), req.user!.id,
  )).id;
  await audit(req, 'payment.created', 'payment', id, { amount: signed });
  flash(res, 'success', 'Écriture enregistrée.');
  res.redirect('/tresorerie');
});

r.post('/tresorerie/:id/rapprocher', requirePerm('finance:write'), async (req, res) => {
  await run('UPDATE payments SET reconciled = 1 - reconciled WHERE id = ?', Number(req.params.id));
  await audit(req, 'payment.reconcile_toggled', 'payment', Number(req.params.id));
  res.redirect(req.get('referer')?.startsWith(`${req.protocol}://${req.get('host')}/tresorerie`) ? req.get('referer')! : '/tresorerie');
});

r.post('/tresorerie/:id/supprimer', requirePerm('finance:write'), async (req, res) => {
  const p = await get<{ id: number; category: string; reconciled: number; amount_cents: number; label: string }>('SELECT * FROM payments WHERE id = ?', Number(req.params.id));
  if (!p || p.category !== 'other' || p.reconciled) throw new NotFoundError('Écriture');
  await run('DELETE FROM payments WHERE id = ?', p.id);
  await audit(req, 'payment.deleted', 'payment', p.id, { amount: p.amount_cents, label: p.label });
  flash(res, 'success', 'Écriture supprimée.');
  res.redirect('/tresorerie');
});

function accountForm(req: Request, res: Response, v: Record<string, string>, errors: Record<string, string> = {}): string {
  return appPage(req, res, 'Compte', html`
    ${pageHeader(v.id ? 'Modifier le compte' : 'Nouveau compte', { crumbs: [['Trésorerie', '/tresorerie']] })}
    <form method="post" class="card card-body stack">${csrf(req)}
      <div class="grid-2">
        ${field('Libellé', input('label', v.label, { required: true, maxlength: 80 }), { required: true, error: errors.label })}
        ${field('Type', select('kind', [['bank', 'Compte bancaire'], ['cash', 'Caisse (espèces)'], ['online', 'Paiement en ligne (Stripe)']], v.kind ?? 'bank'))}
      </div>
      <div class="grid-3">
        ${field('IBAN', input('iban', v.iban, { maxlength: 40 }), { error: errors.iban })}
        ${field('BIC', input('bic', v.bic, { maxlength: 11 }))}
        ${field("Solde d'ouverture", moneyInputField('opening', v.opening ?? '0,00'), { error: errors.opening })}
      </div>
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button></div>
    </form>`);
}

r.get('/tresorerie/comptes/nouveau', requirePerm('settings'), async (req, res) => void res.send(await accountForm(req, res, {})));
r.post('/tresorerie/comptes/nouveau', requirePerm('settings'), async (req, res) => {
  const f = new Form(req.body);
  const label = f.text('label', { required: true, max: 80 });
  const iban = f.text('iban', { max: 40 });
  if (iban && !isValidIban(iban)) f.error('iban', 'IBAN invalide.');
  const opening = f.money('opening', { allowNegative: true }) ?? 0;
  if (!f.ok) return void res.status(400).send(await accountForm(req, res, f.body as Record<string, string>, f.errors));
  const id = (await run('INSERT INTO bank_accounts (label, kind, iban, bic, opening_balance_cents) VALUES (?, ?, ?, ?, ?)',
    label, f.oneOf('kind', ['bank', 'cash', 'online'] as const) ?? 'bank', iban ? normalizeIban(iban) : null, f.text('bic', { max: 11 })?.toUpperCase(), opening)).id;
  await audit(req, 'bank_account.created', 'bank_account', id);
  flash(res, 'success', 'Compte créé.');
  res.redirect('/tresorerie');
});

// ---------------------------------------------------------------------------
// Dépenses (notes de frais, factures fournisseurs)
// ---------------------------------------------------------------------------
const EXPENSE_CATEGORIES = ['Loyer & charges', 'Fournitures', 'Matériel', 'Événements', 'Communication', 'Assurances', 'Frais bancaires', 'Déplacements', 'Honoraires', 'Subsides reversés', 'Autre'];

r.get('/depenses', requirePerm('finance:read'), async (req, res) => {
  const status = qs(req.query.statut);
  const rows = await all<{ id: number; ref: string; supplier: string; date: string; category: string; amount_cents: number; status: string }>(
    `SELECT * FROM expenses ${status === 'to_pay' || status === 'paid' ? 'WHERE status = ?' : 'WHERE ? = ?'} ORDER BY date DESC, id DESC LIMIT 300`,
    ...(status === 'to_pay' || status === 'paid' ? [status] : ['', '']));
  const toPay = await scalar("SELECT COALESCE(SUM(amount_cents),0) FROM expenses WHERE status = 'to_pay'");
  const year = today().slice(0, 4);
  const byCat = await all<{ category: string; total: number }>('SELECT category, SUM(amount_cents) AS total FROM expenses WHERE substr(date,1,4) = ? GROUP BY category ORDER BY total DESC', year);
  res.send(appPage(req, res, 'Dépenses', html`
    ${pageHeader('Dépenses', { subtitle: 'Factures fournisseurs, notes de frais et achats.', actions: can(req.user, 'finance:write') ? btn('Nouvelle dépense', '/depenses/nouvelle', { icon: 'plus', tone: 'primary' }) : '' })}
    <div class="grid-2-1">
      <div class="stack">
        <div class="tabs">${[['', 'Toutes'], ['to_pay', 'À payer'], ['paid', 'Payées']].map(([k, l]) => html`<a href="?statut=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
        ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Réf.</th><th>Fournisseur</th><th>Date</th><th>Catégorie</th><th>Statut</th><th class="right">Montant</th></tr></thead><tbody>
          ${rows.map((e) => html`<tr data-href="/depenses/${e.id}"><td><a href="/depenses/${e.id}">${e.ref}</a></td><td>${e.supplier}</td><td>${fmtDate(e.date)}</td><td>${e.category}</td>
            <td>${e.status === 'paid' ? badge('Payée', 'green') : badge('À payer', 'amber')}</td><td class="right">${eur(e.amount_cents)}</td></tr>`)}
        </tbody></table>` : empty('Aucune dépense', 'Enregistrez vos dépenses pour suivre le budget.'), { flush: true })}
      </div>
      <div class="stack">
        ${stat('Reste à payer', eur(toPay), { tone: toPay ? 'amber' : undefined })}
        ${card(`Dépenses ${year} par catégorie`, donut(byCat.map((c) => ({ label: c.category, value: c.total })), { money: true }))}
      </div>
    </div>`));
});

type Expense = { id: number; ref: string; supplier: string; date: string; category: string; amount_cents: number; vat_cents: number; description: string | null; status: string };

function expenseForm(req: Request, res: Response, v: Record<string, string>, errors: Record<string, string> = {}, id?: number): string {
  return appPage(req, res, 'Dépense', html`
    ${pageHeader(id ? `Dépense ${v.ref}` : 'Nouvelle dépense', { crumbs: [['Dépenses', '/depenses']] })}
    <form method="post" action="${id ? `/depenses/${id}` : '/depenses/nouvelle'}" class="card card-body stack">${csrf(req)}
      <div class="grid-3">
        ${field('Fournisseur / bénéficiaire', input('supplier', v.supplier, { required: true, maxlength: 120 }), { required: true, error: errors.supplier })}
        ${field('Date', input('date', v.date ?? today(), { type: 'date', required: true }), { error: errors.date })}
        ${field('Catégorie', select('category', EXPENSE_CATEGORIES.map((c) => [c, c]), v.category ?? 'Autre'))}
      </div>
      <div class="grid-2">
        ${field('Montant TTC', moneyInputField('amount', v.amount ?? '', true), { required: true, error: errors.amount })}
        ${field('Dont TVA', moneyInputField('vat', v.vat ?? ''), { error: errors.vat, hint: 'Pour information (ASBL non assujettie le plus souvent).' })}
      </div>
      ${field('Description', textarea('description', v.description, 3, 1000))}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="/depenses">Annuler</a></div>
    </form>`);
}

function parseExpense(f: Form) {
  return {
    supplier: f.text('supplier', { required: true, max: 120 }),
    date: f.date('date', { required: true }),
    category: f.oneOf('category', EXPENSE_CATEGORIES) ?? 'Autre',
    amount: f.money('amount', { required: true, min: 1 }),
    vat: f.money('vat') ?? 0,
    description: f.text('description', { max: 1000 }),
  };
}

r.get('/depenses/nouvelle', requirePerm('finance:write'), async (req, res) => void res.send(await expenseForm(req, res, {})));
r.post('/depenses/nouvelle', requirePerm('finance:write'), async (req, res) => {
  const f = new Form(req.body);
  const e = parseExpense(f);
  if (!f.ok) return void res.status(400).send(await expenseForm(req, res, f.body as Record<string, string>, f.errors));
  const id = (await run('INSERT INTO expenses (ref, supplier, date, category, amount_cents, vat_cents, description) VALUES (?, ?, ?, ?, ?, ?, ?)',
    await nextRef('expense', 'DEP'), e.supplier, e.date, e.category, e.amount, e.vat, e.description)).id;
  await audit(req, 'expense.created', 'expense', id);
  flash(res, 'success', 'Dépense enregistrée. Vous pouvez joindre le justificatif.');
  res.redirect(`/depenses/${id}`);
});

const loadExpense = async (req: Request): Promise<Expense> => {
  const e = await get<Expense>('SELECT * FROM expenses WHERE id = ?', Number(req.params.id));
  if (!e) throw new NotFoundError('Dépense');
  return e;
};

r.get('/depenses/:id', requirePerm('finance:read'), async (req, res) => {
  const e = await loadExpense(req);
  const w = can(req.user, 'finance:write');
  const payment = await get<{ date: string; method: string; account: string }>('SELECT p.date, p.method, a.label AS account FROM payments p LEFT JOIN bank_accounts a ON a.id = p.account_id WHERE p.expense_id = ?', e.id);
  const acc = (await accounts()).filter((a) => a.active);
  const body: SafeHtml = html`
    ${pageHeader(`${e.supplier} — ${eur(e.amount_cents)}`, { crumbs: [['Dépenses', '/depenses']], subtitle: html`${e.ref} · ${fmtDate(e.date)} · ${e.category} · ${e.status === 'paid' ? badge('Payée', 'green') : badge('À payer', 'amber')}`,
      actions: w && e.status === 'to_pay' ? postBtn(req, `/depenses/${e.id}/supprimer`, 'Supprimer', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer cette dépense ?' }) : '' })}
    <div class="grid-2-1">
      <div class="stack">
        ${w && e.status === 'to_pay' ? await editInline(req, e) : card('Détail', html`<dl class="kv"><dt>Montant</dt><dd>${eur(e.amount_cents)}</dd><dt>TVA</dt><dd>${eur(e.vat_cents)}</dd><dt>Description</dt><dd>${e.description ?? '—'}</dd></dl>`)}
        ${await documentsCard(req, 'expense', e.id, `/depenses/${e.id}/documents`)}
      </div>
      ${card('Paiement', payment ? html`<p>Payée le <strong>${fmtDate(payment.date)}</strong> par ${PAYMENT_METHODS[payment.method]} (${payment.account ?? '—'}).</p>` : w ? html`
        <form method="post" action="/depenses/${e.id}/payer" class="stack">${csrf(req)}
          ${field('Date', input('date', today(), { type: 'date' }))}
          ${field('Compte', select('account_id', acc.map((a) => [a.id, a.label]), acc[0]?.id))}
          ${field('Moyen', select('method', [['transfer', 'Virement'], ['cash', 'Espèces'], ['card', 'Carte'], ['direct_debit', 'Domiciliation'], ['other', 'Autre']], 'transfer'))}
          <button class="btn btn-primary" type="submit">Marquer comme payée</button></form>` : html`<p class="muted">Non payée.</p>`)}
    </div>`;
  res.send(appPage(req, res, 'Dépense', body));
});

function editInline(req: Request, e: Expense): SafeHtml {
  return card('Modifier', html`<form method="post" action="/depenses/${e.id}" class="stack">${csrf(req)}
    <div class="grid-2">${field('Fournisseur', input('supplier', e.supplier, { required: true, maxlength: 120 }))}${field('Date', input('date', e.date, { type: 'date', required: true }))}</div>
    <div class="grid-3">${field('Catégorie', select('category', EXPENSE_CATEGORIES.map((c) => [c, c]), e.category))}${field('Montant TTC', moneyInputField('amount', moneyInput(e.amount_cents), true))}${field('Dont TVA', moneyInputField('vat', moneyInput(e.vat_cents)))}</div>
    ${field('Description', textarea('description', e.description, 2, 1000))}
    <div><button class="btn btn-secondary" type="submit">Enregistrer</button></div></form>`);
}

r.post('/depenses/:id', requirePerm('finance:write'), async (req, res) => {
  const e = await loadExpense(req);
  if (e.status === 'paid') return void res.redirect(`/depenses/${e.id}`);
  const f = new Form(req.body);
  const v = parseExpense(f);
  if (!f.ok) {
    flash(res, 'error', Object.values(f.errors)[0]);
    return void res.redirect(`/depenses/${e.id}`);
  }
  await run('UPDATE expenses SET supplier = ?, date = ?, category = ?, amount_cents = ?, vat_cents = ?, description = ? WHERE id = ?', v.supplier, v.date, v.category, v.amount, v.vat, v.description, e.id);
  await audit(req, 'expense.updated', 'expense', e.id);
  flash(res, 'success', 'Dépense mise à jour.');
  res.redirect(`/depenses/${e.id}`);
});

r.post('/depenses/:id/payer', requirePerm('finance:write'), async (req, res) => {
  const e = await loadExpense(req);
  const f = new Form(req.body);
  if (e.status !== 'paid') {
    await tx(async () => {
      await run("INSERT INTO payments (account_id, date, amount_cents, method, label, category, reference, expense_id, created_by) VALUES (?, ?, ?, ?, ?, 'expense', ?, ?, ?)",
        f.int('account_id'), f.date('date') ?? today(), -e.amount_cents, f.oneOf('method', Object.keys(PAYMENT_METHODS)) ?? 'transfer', `${e.supplier} (${e.category})`, e.ref, e.id, req.user!.id);
      await run("UPDATE expenses SET status = 'paid' WHERE id = ?", e.id);
    });
    await audit(req, 'expense.paid', 'expense', e.id);
    flash(res, 'success', 'Dépense marquée comme payée.');
  }
  res.redirect(`/depenses/${e.id}`);
});

r.post('/depenses/:id/supprimer', requirePerm('finance:write'), async (req, res) => {
  const e = await loadExpense(req);
  if (e.status === 'paid') throw new NotFoundError('Dépense');
  await run('DELETE FROM expenses WHERE id = ?', e.id);
  await audit(req, 'expense.deleted', 'expense', e.id, { ref: e.ref, amount: e.amount_cents });
  flash(res, 'success', 'Dépense supprimée.');
  res.redirect('/depenses');
});

export { num };
export default r;
