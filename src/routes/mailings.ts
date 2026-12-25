import { Router, type Request, type Response } from 'express';
import { config, smtpEnabled } from '../config.ts';
import { all, get, run, scalar, settings, tx } from '../db/index.ts';
import { audit, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { addDays, fmtDate, fmtDateTime, num, sqlNow, today } from '../lib/format.ts';
import { translateText } from '../lib/i18n.ts';
import { html, nl2br } from '../lib/html.ts';
import { processOutbox, queueEmail, renderTemplate } from '../lib/mailer.ts';
import { hmac } from '../lib/security.ts';
import { Form, qs } from '../lib/validate.ts';
import { activeTypes, memberName, type Member } from '../services/members.ts';
import { appPage } from '../views/layout.ts';
import { badge, btn, card, checkbox, csrf, empty, field, input, pageHeader, pageParam, pagination, postBtn, stat, textarea } from '../views/ui.ts';

const r = Router();

interface Filters { statuses: string[]; types: number[]; tags: number[]; sub: string }
interface Mailing { id: number; subject: string; body: string; filters_json: string; statutory: number; status: string; recipients_count: number; sent_at: string | null; created_at: string }

export const unsubscribeLink = (memberId: number): string => `${config.baseUrl}/desinscription/${memberId}/${hmac(`unsub:${memberId}`).slice(0, 24)}`;

async function recipients(f: Filters, statutory: boolean): Promise<Member[]> {
  const where = ['m.email IS NOT NULL', 'm.anonymized_at IS NULL'];
  const params: (string | number)[] = [];
  const statuses = f.statuses.filter((s) => ['draft', 'active', 'resigned', 'excluded'].includes(s));
  where.push(`m.status IN (${(statuses.length ? statuses : ['active']).map(() => '?').join(',')})`);
  params.push(...(statuses.length ? statuses : ['active']));
  if (f.types.length) {
    where.push(`m.type_id IN (${f.types.map(() => '?').join(',')})`);
    params.push(...f.types);
  }
  if (f.tags.length) {
    where.push(`EXISTS (SELECT 1 FROM member_tags x WHERE x.member_id = m.id AND x.tag_id IN (${f.tags.map(() => '?').join(',')}))`);
    params.push(...f.tags);
  }
  const t = today();
  if (f.sub === 'ok') { where.push('(mt.subscription_required = 0 OR m.subscription_end >= ?)'); params.push(t); }
  if (f.sub === 'late') { where.push('mt.subscription_required = 1 AND (m.subscription_end IS NULL OR m.subscription_end < ?)'); params.push(t); }
  if (f.sub === 'expiring') { where.push('mt.subscription_required = 1 AND m.subscription_end BETWEEN ? AND ?'); params.push(t, addDays(t, 30)); }
  if (!statutory) where.push('m.newsletter_consent = 1');
  // Un seul envoi par adresse e-mail
  return await all<Member & { type_label: string }>(
    `SELECT * FROM (SELECT DISTINCT ON (m.email) m.*, mt.label AS type_label FROM members m JOIN member_types mt ON mt.id = m.type_id
     WHERE ${where.join(' AND ')} ORDER BY m.email, m.id) x ORDER BY x.id`, ...params);
}

function parseFilters(f: Form): Filters {
  return {
    statuses: f.list('statuses'),
    types: f.list('types').map(Number).filter(Number.isInteger),
    tags: f.list('tags').map(Number).filter(Number.isInteger),
    sub: f.oneOf('sub', ['', 'ok', 'late', 'expiring']) ?? '',
  };
}

const VARS = ['prenom', 'nom', 'nom_complet', 'reference', 'type', 'fin_cotisation', 'espace_membre', 'association'];

r.get('/', requirePerm('mailing:send'), async (req, res) => {
  const rows = await all<Mailing>('SELECT * FROM mailings ORDER BY id DESC LIMIT 200');
  const consent = await scalar("SELECT COUNT(*) FROM members WHERE status = 'active' AND newsletter_consent = 1 AND email IS NOT NULL");
  res.send(appPage(req, res, 'E-mailings', html`
    ${pageHeader('E-mailings', { subtitle: 'Envois groupés aux membres : convocations, lettres d’information, rappels.', actions: btn('Nouvel e-mailing', '/emailings/nouveau', { icon: 'plus', tone: 'primary' }) })}
    ${!smtpEnabled() ? html`<div class="flash flash-info"><span>Aucun serveur SMTP configuré : les e-mails sont enregistrés dans le journal sans être envoyés. Renseignez SMTP_HOST dans le fichier .env.</span></div>` : ''}
    <div class="stats">${stat('Membres actifs abonnés', num(consent))}${stat('Campagnes envoyées', num(rows.filter((m) => m.status === 'sent').length))}</div>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Objet</th><th>Type</th><th>Statut</th><th class="right">Destinataires</th><th>Date</th></tr></thead><tbody>
      ${rows.map((m) => html`<tr data-href="/emailings/${m.id}"><td><a href="/emailings/${m.id}">${m.subject}</a></td><td>${m.statutory ? badge('Statutaire', 'violet') : badge('Information', 'blue')}</td>
        <td>${m.status === 'sent' ? badge('Envoyé', 'green') : badge('Brouillon', 'gray')}</td><td class="right">${m.status === 'sent' ? num(m.recipients_count) : '—'}</td><td>${fmtDateTime(m.sent_at ?? m.created_at)}</td></tr>`)}
    </tbody></table>` : empty('Aucun e-mailing', 'Convoquez votre AG ou envoyez votre lettre d’information.'), { flush: true })}`));
});

async function mailingForm(req: Request, res: Response, m: Partial<Mailing>, errors: Record<string, string> = {}): Promise<string> {
  const f: Filters = m.filters_json ? JSON.parse(m.filters_json) : { statuses: ['active'], types: [], tags: [], sub: '' };
  const tags = await all<{ id: number; label: string }>('SELECT id, label FROM tags ORDER BY label');
  return appPage(req, res, 'E-mailing', html`
    ${pageHeader(m.id ? 'Modifier le brouillon' : 'Nouvel e-mailing', { crumbs: [['E-mailings', '/emailings']] })}
    <form method="post" class="grid-2-1">${csrf(req)}
      <div class="card card-body stack">
        ${field('Objet', input('subject', m.subject, { required: true, maxlength: 150 }), { required: true, error: errors.subject })}
        ${field('Message', textarea('body', m.body ?? 'Bonjour {{prenom}},\n\n\n\nBien à vous,\n{{association}}', 14, 20000), { required: true, error: errors.body,
          hint: html`Variables : ${VARS.map((v) => html`<code>{{${v}}}</code> `)}` })}
        ${checkbox('statutory', m.statutory, 'Communication statutaire', 'Convocation à l’AG, information obligatoire : envoyée à tous les membres ciblés, même sans consentement newsletter (intérêt légitime / obligation légale).')}
        <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer le brouillon</button><a class="btn btn-ghost" href="/emailings">Annuler</a></div>
      </div>
      <div class="card card-body stack">
        <h3>Destinataires</h3>
        ${field('Statut', html`<div class="chips">${[['active', 'Validés'], ['draft', 'À valider'], ['resigned', 'Résiliés']].map(([k, l]) => html`<label class="chip-check"><input type="checkbox" name="statuses" value="${k}" ${f.statuses.includes(k) ? 'checked' : ''}><span>${l}</span></label>`)}</div>`)}
        ${field('Types', html`<div class="chips">${(await activeTypes()).map((t) => html`<label class="chip-check"><input type="checkbox" name="types" value="${t.id}" ${f.types.includes(t.id) ? 'checked' : ''}><span>${t.label}</span></label>`)}</div>`, { hint: translateText('Aucun = tous') })}
        ${tags.length ? field('Catégories', html`<div class="chips">${tags.map((t) => html`<label class="chip-check"><input type="checkbox" name="tags" value="${t.id}" ${f.tags.includes(t.id) ? 'checked' : ''}><span>${t.label}</span></label>`)}</div>`) : ''}
        ${field('Cotisation', html`<select name="sub">${[['', 'Toutes'], ['ok', 'À jour'], ['expiring', 'Expire sous 30 j'], ['late', 'En retard / aucune']].map(([k, l]) => html`<option value="${k}" ${f.sub === k ? 'selected' : ''}>${l}</option>`)}</select>`)}
      </div>
    </form>`);
}

function parseMailing(f: Form) {
  return {
    subject: f.text('subject', { required: true, max: 150 }),
    body: f.text('body', { required: true, max: 20000 }),
    statutory: f.bool('statutory') ? 1 : 0,
    filters_json: JSON.stringify(parseFilters(f)),
  };
}

r.get('/nouveau', requirePerm('mailing:send'), async (req, res) => void res.send(await mailingForm(req, res, {})));
r.post('/nouveau', requirePerm('mailing:send'), async (req, res) => {
  const f = new Form(req.body);
  const m = parseMailing(f);
  if (!f.ok) return void res.status(400).send(await mailingForm(req, res, m as Partial<Mailing>, f.errors));
  const id = (await run('INSERT INTO mailings (subject, body, filters_json, statutory, created_by) VALUES (?, ?, ?, ?, ?)', m.subject, m.body, m.filters_json, m.statutory, req.user!.id)).id;
  await audit(req, 'mailing.created', 'mailing', id);
  res.redirect(`/emailings/${id}`);
});

const loadMailing = async (req: Request): Promise<Mailing> => {
  const m = await get<Mailing>('SELECT * FROM mailings WHERE id = ?', Number(req.params.id));
  if (!m) throw new NotFoundError('E-mailing');
  return m;
};

function personalize(m: Mailing, member: Member & { type_label?: string }): string {
  const s = settings();
  const text = renderTemplate(m.body, {
    prenom: member.first_name ?? '', nom: member.last_name ?? '', nom_complet: memberName(member), reference: member.ref, type: member.type_label ?? '',
    fin_cotisation: fmtDate(member.subscription_end), espace_membre: `${config.baseUrl}/espace`, association: s.org_name,
  });
  return m.statutory ? text : `${text}\n\n—\nVous recevez ce message car vous avez accepté les communications de ${s.org_name}.\nSe désinscrire : ${unsubscribeLink(member.id)}`;
}

r.get('/journal', requirePerm('mailing:send'), async (req, res) => {
  const status = qs(req.query.statut);
  const page = pageParam(req);
  const valid = ['queued', 'sent', 'failed', 'logged'].includes(status);
  const total = await scalar(`SELECT COUNT(*) FROM email_outbox ${valid ? 'WHERE status = ?' : "WHERE ? = ''"}`, valid ? status : '');
  const rows = await all<{ id: number; to_email: string; subject: string; kind: string; status: string; error: string | null; created_at: string; member_id: number | null; body_text: string }>(
    `SELECT * FROM email_outbox ${valid ? 'WHERE status = ?' : "WHERE ? = ''"} ORDER BY id DESC LIMIT 50 OFFSET ?`, valid ? status : '', (page - 1) * 50);
  const tone = { sent: 'green', logged: 'blue', queued: 'amber', failed: 'red' } as const;
  res.send(appPage(req, res, 'Journal des e-mails', html`
    ${pageHeader('Journal des e-mails', { subtitle: smtpEnabled() ? 'Tous les e-mails envoyés par la plateforme.' : 'SMTP non configuré : les e-mails sont journalisés ici (statut « journalisé ») sans être envoyés.',
      actions: await scalar("SELECT COUNT(*) FROM email_outbox WHERE status = 'failed'") ? postBtn(req, '/emailings/journal/relancer', 'Réessayer les échecs', { icon: 'refresh' }) : '' })}
    <div class="tabs">${[['', 'Tous'], ['sent', 'Envoyés'], ['logged', 'Journalisés'], ['queued', 'En file'], ['failed', 'Échecs']].map(([k, l]) => html`<a href="?statut=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Destinataire</th><th>Objet</th><th>Nature</th><th>Statut</th></tr></thead><tbody>
      ${rows.map((e) => html`<tr><td class="nowrap muted">${fmtDateTime(e.created_at)}</td><td>${e.member_id ? html`<a href="/adherents/${e.member_id}">${e.to_email}</a>` : e.to_email}</td>
        <td><details><summary>${e.subject}</summary><pre class="mail-body">${e.body_text}</pre></details></td><td>${e.kind}</td>
        <td>${badge({ sent: 'Envoyé', logged: 'Journalisé', queued: 'En file', failed: 'Échec' }[e.status as 'sent'] ?? e.status, tone[e.status as 'sent'] ?? 'gray')}${e.error ? html`<div class="muted small">${e.error}</div>` : ''}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucun e-mail', ''), { flush: true })}`));
});

r.post('/journal/relancer', requirePerm('mailing:send'), async (req, res) => {
  await run("UPDATE email_outbox SET status = 'queued', attempts = 0 WHERE status = 'failed'");
  void await processOutbox();
  await audit(req, 'mail.retry_failed', 'mailing', null);
  flash(res, 'success', 'Les e-mails en échec ont été remis en file.');
  res.redirect('/emailings/journal');
});

r.get('/:id', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req);
  const list = await recipients(JSON.parse(m.filters_json), !!m.statutory);
  const sample = list[0];
  res.send(appPage(req, res, m.subject, html`
    ${pageHeader(m.subject, { crumbs: [['E-mailings', '/emailings']], subtitle: html`${m.statutory ? badge('Statutaire', 'violet') : badge('Information (abonnés uniquement)', 'blue')} ${m.status === 'sent' ? badge(translateText(`Envoyé le ${fmtDateTime(m.sent_at)} à ${m.recipients_count} destinataires`), 'green') : badge('Brouillon', 'gray')}`,
      actions: m.status === 'draft' ? html`${btn('Modifier', `/emailings/${m.id}/modifier`, { icon: 'edit' })}${list.length ? postBtn(req, `/emailings/${m.id}/envoyer`, `Envoyer à ${list.length} destinataire(s)`, { tone: 'primary', icon: 'send', confirm: `Envoyer cet e-mail à ${list.length} destinataire(s) ? Cette action est irréversible.` }) : ''}${postBtn(req, `/emailings/${m.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer ce brouillon ?' })}` : '' })}
    <div class="grid-2-1">
      ${card('Aperçu', sample ? html`<p class="muted small">Pour : ${sample.email}</p><div class="mail-preview">${nl2br(personalize(m, sample))}</div>` : empty('Aucun destinataire', 'Aucun membre ne correspond aux critères (ou n’a donné son consentement).'))}
      ${card(`Destinataires (${num(list.length)})`, html`<ul class="list compact">${list.slice(0, 50).map((x) => html`<li><a href="/adherents/${x.id}">${memberName(x)}</a><span class="muted small">${x.email}</span></li>`)}</ul>${list.length > 50 ? html`<p class="muted small">… et ${list.length - 50} autres</p>` : ''}`)}
    </div>`));
});

r.get('/:id/modifier', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req);
  if (m.status !== 'draft') return void res.redirect(`/emailings/${m.id}`);
  res.send(await mailingForm(req, res, m));
});

r.post('/:id/modifier', requirePerm('mailing:send'), async (req, res) => {
  const existing = await loadMailing(req);
  if (existing.status !== 'draft') return void res.redirect(`/emailings/${existing.id}`);
  const f = new Form(req.body);
  const m = parseMailing(f);
  if (!f.ok) return void res.status(400).send(await mailingForm(req, res, { ...m, id: existing.id } as Partial<Mailing>, f.errors));
  await run('UPDATE mailings SET subject = ?, body = ?, filters_json = ?, statutory = ? WHERE id = ?', m.subject, m.body, m.filters_json, m.statutory, existing.id);
  res.redirect(`/emailings/${existing.id}`);
});

r.post('/:id/envoyer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req);
  if (m.status !== 'draft') return void res.redirect(`/emailings/${m.id}`);
  const list = await recipients(JSON.parse(m.filters_json), !!m.statutory);
  await tx(async () => {
    for (const member of list) await queueEmail({ to: member.email!, subject: m.subject, text: personalize(m, member), kind: 'mailing', memberId: member.id, mailingId: m.id });
    await run("UPDATE mailings SET status = 'sent', sent_at = ?, recipients_count = ? WHERE id = ?", sqlNow(), list.length, m.id);
  });
  await audit(req, 'mailing.sent', 'mailing', m.id, { recipients: list.length });
  flash(res, 'success', `E-mailing mis en file pour ${list.length} destinataire(s).`);
  res.redirect(`/emailings/${m.id}`);
});

r.post('/:id/supprimer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req);
  if (m.status === 'draft') await run('DELETE FROM mailings WHERE id = ?', m.id);
  res.redirect('/emailings');
});

export default r;
