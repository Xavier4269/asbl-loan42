import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { deleteFiles } from '../lib/storage.ts';
import path from 'node:path';
import { config } from '../config.ts';
import { all, get, run, settings, tx } from '../db/index.ts';
import { audit, can, csrfAfterUpload, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { formatIban } from '../lib/belgium.ts';
import { parseCsv, sendCsv } from '../lib/csv.ts';
import { addDays, age, COUNTRIES, eur, fmtDate, fmtDateTime, initials, isDate, num, sqlNow, today } from '../lib/format.ts';
import { t as tr, translateText } from '../lib/i18n.ts';
import { html, nl2br, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { queueEmail } from '../lib/mailer.ts';
import { decrypt, mask } from '../lib/security.ts';
import { Form, qs, toInt } from '../lib/validate.ts';
import {
  activeTypes, anonymizeMember, createMember, customFields, getMember, getType, memberName, memberTags, setMemberStatus, setMemberTags,
  subscriptionState, type Member, type MemberType,
} from '../services/members.ts';
import { paymentLink, renewalRequest } from '../services/payments.ts';
import { appPage, printPage } from '../views/layout.ts';
import { memberFields, parseMember } from '../views/memberForm.ts';
import {
  badge, btn, card, colorDot, csrf, empty, field, icon, MEMBER_STATUS, pageHeader, pageParam, pagination, PAYMENT_METHODS, postBtn, select, statusBadge,
} from '../views/ui.ts';
import { issueUserToken } from './auth.ts';
import { documentsCard } from './documents.ts';

const r = Router();
const PER_PAGE = 50;

// ---------------------------------------------------------------------------
// Recherche / filtres
// ---------------------------------------------------------------------------
type Row = Member & { type_label: string; type_color: string; subscription_required: number };

function filters(req: Request) {
  const q = qs(req.query.q);
  const status = qs(req.query.status);
  const type = toInt(req.query.type);
  const tag = toInt(req.query.tag);
  const sub = qs(req.query.sub);
  const rgpd = req.query.rgpd === '1';
  const sort = qs(req.query.sort) || 'name';
  const where: string[] = [];
  const params: (string | number)[] = [];
  const t = today();
  if (q) {
    const like = `%${q}%`;
    where.push("(m.first_name ILIKE ? OR m.last_name ILIKE ? OR (m.first_name || ' ' || m.last_name) ILIKE ? OR m.company ILIKE ? OR m.email ILIKE ? OR m.ref ILIKE ? OR m.city ILIKE ? OR m.postal_code ILIKE ?)");
    params.push(like, like, like, like, like, like, like, like);
  }
  if (['draft', 'active', 'resigned', 'excluded'].includes(status)) {
    where.push('m.status = ?');
    params.push(status);
  } else if (!q && !rgpd) where.push("m.status IN ('draft','active')");
  if (type) {
    where.push('m.type_id = ?');
    params.push(type);
  }
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM member_tags mt2 WHERE mt2.member_id = m.id AND mt2.tag_id = ?)');
    params.push(tag);
  }
  if (sub === 'ok') {
    where.push('(t.subscription_required = 0 OR m.subscription_end >= ?)');
    params.push(t);
  } else if (sub === 'late') {
    where.push('t.subscription_required = 1 AND (m.subscription_end IS NULL OR m.subscription_end < ?)');
    params.push(t);
  } else if (sub === 'expiring') {
    where.push('t.subscription_required = 1 AND m.subscription_end BETWEEN ? AND ?');
    params.push(t, addDays(t, 30));
  }
  if (rgpd) where.push('m.deletion_requested_at IS NOT NULL AND m.anonymized_at IS NULL');
  const order = {
    name: "lower(COALESCE(NULLIF(m.last_name,''), m.company)), lower(m.first_name)",
    ref: 'm.ref',
    end: 'm.subscription_end IS NULL, m.subscription_end',
    recent: 'm.created_at DESC',
  }[sort] ?? 'm.last_name';
  return {
    q, status, type, tag, sub, rgpd, sort,
    sql: `FROM members m JOIN member_types t ON t.id = m.type_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
    params,
    order,
  };
}

const SELECT = 'SELECT m.*, t.label AS type_label, t.color AS type_color, t.subscription_required';

r.get('/', requirePerm('members:read'), async (req, res) => {
  const f = filters(req);
  const page = pageParam(req);
  const total = (await get<{ n: number }>(`SELECT COUNT(*) AS n ${f.sql}`, ...f.params))!.n;
  const rows = await all<Row>(`${SELECT} ${f.sql} ORDER BY ${f.order} LIMIT ? OFFSET ?`, ...f.params, PER_PAGE, (page - 1) * PER_PAGE);
  const types = await all<MemberType>('SELECT * FROM member_types ORDER BY label');
  const tags = await all<{ id: number; label: string }>('SELECT id, label FROM tags ORDER BY label');
  const query = new URLSearchParams(req.query as Record<string, string>);
  query.delete('page');
  const qsStr = query.toString();

  res.send(appPage(req, res, 'Adhérents', html`
    ${pageHeader('Adhérents', {
      subtitle: total > 1 ? `${num(total)} fiches` : `${num(total)} fiche`,
      actions: html`
        ${btn('Exporter', `/adherents/export.csv?${qsStr}`, { icon: 'download', tone: 'ghost' })}
        ${btn('Étiquettes', `/adherents/etiquettes?${qsStr}`, { icon: 'printer', tone: 'ghost' })}
        ${can(req.user, 'members:write') ? btn('Importer', '/adherents/import', { icon: 'upload', tone: 'ghost' }) : ''}
        ${can(req.user, 'members:write') ? btn('Nouvel adhérent', '/adherents/nouveau', { icon: 'plus', tone: 'primary' }) : ''}`,
    })}
    <form class="filters" method="get">
      <input type="search" name="q" value="${f.q}" placeholder="Nom, e-mail, réf., ville…" maxlength="100">
      ${select('status', [['draft', 'À valider'], ['active', 'Validés'], ['resigned', 'Résiliés'], ['excluded', 'Exclus']], f.status, { empty: 'Actifs + à valider', autosubmit: true })}
      ${select('type', types.map((t) => [t.id, t.label]), f.type || '', { empty: 'Tous les types', autosubmit: true })}
      ${select('sub', [['ok', 'À jour'], ['expiring', 'Expire sous 30 j'], ['late', 'En retard / aucune']], f.sub, { empty: 'Toutes cotisations', autosubmit: true })}
      ${tags.length ? select('tag', tags.map((t) => [t.id, t.label]), f.tag || '', { empty: 'Toutes catégories', autosubmit: true }) : ''}
      ${select('sort', [['name', 'Tri : nom'], ['ref', 'Tri : référence'], ['end', 'Tri : échéance'], ['recent', 'Tri : plus récents']], f.sort, { autosubmit: true })}
      <button class="btn btn-secondary" type="submit">Filtrer</button>
      ${qsStr ? html`<a class="btn btn-ghost" href="/adherents">Réinitialiser</a>` : ''}
    </form>
    ${card('', rows.length ? html`<table class="table table-hover">
      <thead><tr><th>Adhérent</th><th>Réf.</th><th>Type</th><th>Statut</th><th>Cotisation</th><th>Localité</th></tr></thead>
      <tbody>${rows.map((m) => {
        const st = subscriptionState(m, m.subscription_required);
        return html`<tr data-href="/adherents/${m.id}">
          <td><a href="/adherents/${m.id}" class="cell-main"><span class="avatar sm">${memberName(m).slice(0, 1)}</span><span><strong>${memberName(m)}</strong><span class="muted small">${m.email ?? ''}</span></span></a></td>
          <td class="muted nowrap">${m.ref}</td>
          <td>${colorDot(m.type_color, m.type_label)}</td>
          <td>${statusBadge(MEMBER_STATUS, m.status)}${m.deletion_requested_at && !m.anonymized_at ? html` ${badge('RGPD', 'violet')}` : ''}</td>
          <td>${m.status === 'active' || m.status === 'draft' ? badge(st.label, st.tone) : html`<span class="muted">—</span>`}${m.subscription_end ? html`<div class="muted small">${fmtDate(m.subscription_end)}</div>` : ''}</td>
          <td>${[m.postal_code, m.city].filter(Boolean).join(' ') || '—'}</td>
        </tr>`;
      })}</tbody></table>${pagination(req, page, total, PER_PAGE)}`
      : empty('Aucun adhérent', f.q ? 'Aucun résultat pour cette recherche.' : 'Commencez par créer une fiche ou partagez votre formulaire d’adhésion en ligne.', btn('Nouvel adhérent', '/adherents/nouveau', { icon: 'plus', tone: 'primary' })), { flush: true })}
  `));
});

// ---------------------------------------------------------------------------
// Export CSV / étiquettes / registre des membres
// ---------------------------------------------------------------------------
r.get('/export.csv', requirePerm('members:read'), async (req, res) => {
  const f = filters(req);
  const rows = await all<Row>(`${SELECT} ${f.sql} ORDER BY ${f.order}`, ...f.params);
  const cfs = await customFields();
  const tagRows = await all<{ member_id: number; label: string }>('SELECT mt.member_id, t.label FROM member_tags mt JOIN tags t ON t.id = mt.tag_id ORDER BY t.label');
  const tagsOf = new Map<number, string[]>();
  for (const t of tagRows) tagsOf.set(t.member_id, [...(tagsOf.get(t.member_id) ?? []), t.label]);
  await audit(req, 'member.export_csv', 'member', null, { count: rows.length });
  sendCsv(res, `adherents-${today()}.csv`,
    ['Référence', 'Type', 'Nature', 'Statut', 'Civilité', 'Prénom', 'Nom', 'Organisation', 'N° BCE', 'E-mail', 'Téléphone', 'GSM', 'Adresse', 'Code postal', 'Localité', 'Région', 'Pays', 'Date de naissance', "Date d'adhésion", 'Fin de cotisation', 'Newsletter', 'Annuaire public', 'Catégories', ...cfs.map((c) => c.label)],
    rows.map((m) => {
      const custom = JSON.parse(m.custom_json || '{}') as Record<string, unknown>;
      return [m.ref, m.type_label, m.nature, MEMBER_STATUS[m.status][0], m.civility, m.first_name, m.last_name, m.company, m.company_number, m.email, m.phone, m.mobile, m.address, m.postal_code, m.city, m.region, m.country, m.birth_date, m.joined_at, m.subscription_end, m.newsletter_consent ? 'oui' : 'non', m.public_profile ? 'oui' : 'non', (tagsOf.get(m.id) ?? []).join(', '), ...cfs.map((c) => (custom[c.key] === true ? 'oui' : custom[c.key] === false ? 'non' : custom[c.key] ?? ''))];
    }));
});

r.get('/etiquettes', requirePerm('members:read'), async (req, res) => {
  const f = filters(req);
  const rows = await all<Row>(`${SELECT} ${f.sql} ${f.sql.includes(' WHERE ') ? 'AND' : 'WHERE'} m.address IS NOT NULL ORDER BY ${f.order}`, ...f.params);
  res.send(printPage('Étiquettes', html`<div class="labels">${rows.map((m) => html`<div class="label">
    <strong>${m.civility ? `${m.civility} ` : ''}${m.nature === 'morale' && m.company ? m.company : `${m.first_name ?? ''} ${m.last_name ?? ''}`}</strong>
    ${m.nature === 'morale' && (m.first_name || m.last_name) ? html`<span>À l'attention de ${m.first_name} ${m.last_name}</span>` : ''}
    <span>${m.address}</span><span>${m.postal_code} ${m.city}</span>${m.country !== 'BE' ? html`<span>${COUNTRIES[m.country] ?? m.country}</span>` : ''}
  </div>`)}</div>`));
});

r.get('/registre', requirePerm('members:read'), async (req, res) => {
  const s = settings();
  const rows = await all<Row>(`${SELECT} FROM members m JOIN member_types t ON t.id = m.type_id WHERE m.status <> 'draft' AND t.vote = 1 ORDER BY m.joined_at, m.id`);
  if (req.query.format === 'csv') {
    await audit(req, 'member.register_export', 'member', null);
    return void sendCsv(res, `registre-des-membres-${today()}.csv`,
      ['Référence', 'Nom / Dénomination', 'Prénom', 'Forme', 'Domicile / Siège', "Date d'admission", 'Date de sortie', 'Motif'],
      rows.map((m) => [m.ref, m.nature === 'morale' ? m.company : m.last_name, m.nature === 'morale' ? '' : m.first_name, m.nature === 'morale' ? 'Personne morale' : 'Personne physique',
        [m.address, m.postal_code, m.city, m.country].filter(Boolean).join(', '), m.joined_at, m.resigned_at ?? '', m.status === 'resigned' ? 'Démission' : m.status === 'excluded' ? 'Exclusion' : '']));
  }
  if (req.query.print === '1') {
    return void res.send(printPage('Registre des membres', html`<div class="doc">
      <header class="doc-head"><div><h1>Registre des membres</h1><p>${s.org_name} ${s.org_legal_form}${s.org_company_number ? ` · BCE ${s.org_company_number}` : ''}</p><p class="muted">${s.org_address} ${s.org_postal_code} ${s.org_city}</p></div><div class="right"><p>Édité le ${fmtDate(today())}</p><p class="muted small">Art. 9:3 du Code des sociétés et des associations</p></div></header>
      <table class="doc-table"><thead><tr><th>Réf.</th><th>Nom / dénomination</th><th>Domicile / siège</th><th>Admission</th><th>Sortie</th></tr></thead><tbody>
      ${rows.map((m) => html`<tr><td>${m.ref}</td><td>${m.anonymized_at ? '[données anonymisées]' : memberName(m)}${m.nature === 'morale' ? html`<br><small>Personne morale${m.company_number ? ` · ${m.company_number}` : ''}</small>` : ''}</td>
        <td>${[m.address, `${m.postal_code ?? ''} ${m.city ?? ''}`.trim(), m.country !== 'BE' ? m.country : ''].filter(Boolean).join(', ')}</td>
        <td>${fmtDate(m.joined_at)}</td><td>${m.resigned_at ? html`${fmtDate(m.resigned_at)}<br><small>${m.status === 'excluded' ? 'Exclusion' : 'Démission'}</small>` : ''}</td></tr>`)}
      </tbody></table></div>`, { landscape: true }));
  }
  const current = rows.filter((m) => m.status === 'active').length;
  res.send(appPage(req, res, 'Registre des membres', html`
    ${pageHeader('Registre des membres', { subtitle: html`Registre légal des membres ayant le droit de vote (art. 9:3 CSA) — ${num(current)} membres en cours, ${num(rows.length - current)} sortis.`,
      actions: html`${btn('Imprimer / PDF', '/adherents/registre?print=1', { icon: 'printer', target: '_blank' })}${btn('Export CSV', '/adherents/registre?format=csv', { icon: 'download', tone: 'ghost' })}` })}
    <div class="flash flash-info"><span>Le registre reprend les membres des types « avec droit de vote ». Le CSA impose de le tenir au siège de l'association et de l'actualiser dans les 8 jours de toute admission, démission ou exclusion.</span></div>
    ${card('', html`<table class="table"><thead><tr><th>Réf.</th><th>Nom / dénomination</th><th>Domicile / siège</th><th>Admission</th><th>Sortie</th></tr></thead><tbody>
      ${rows.map((m) => html`<tr><td class="muted">${m.ref}</td><td><a href="/adherents/${m.id}">${m.anonymized_at ? '[anonymisé]' : memberName(m)}</a></td><td>${[m.address, m.postal_code, m.city].filter(Boolean).join(', ') || '—'}</td><td>${fmtDate(m.joined_at)}</td><td>${m.resigned_at ? fmtDate(m.resigned_at) : '—'}</td></tr>`)}
    </tbody></table>`, { flush: true })}
  `));
});

// ---------------------------------------------------------------------------
// Import CSV
// ---------------------------------------------------------------------------
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 10 } });

const COLUMN_ALIASES: Record<string, string[]> = {
  first_name: ['prenom', 'first_name', 'firstname'],
  last_name: ['nom', 'last_name', 'lastname', 'nom_de_famille'],
  company: ['organisation', 'societe', 'company', 'raison_sociale', 'denomination'],
  email: ['email', 'e_mail', 'courriel', 'mail'],
  phone: ['telephone', 'phone', 'tel'],
  mobile: ['gsm', 'mobile', 'portable'],
  address: ['adresse', 'address', 'rue'],
  postal_code: ['code_postal', 'cp', 'postal_code', 'zip'],
  city: ['localite', 'ville', 'city', 'commune'],
  region: ['region'],
  country: ['pays', 'country'],
  birth_date: ['date_de_naissance', 'naissance', 'birth_date', 'date_naissance'],
  joined_at: ['date_d_adhesion', 'date_adhesion', 'adhesion', 'joined_at'],
  subscription_end: ['fin_de_cotisation', 'fin_cotisation', 'subscription_end', 'echeance'],
  type: ['type', 'type_d_adherent', 'categorie_d_adhesion'],
  newsletter: ['newsletter', 'lettre_d_information'],
};

const normHeader = (h: string) => h.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const parseDateCell = (v: string): string | null => {
  const s = v.trim();
  if (isDate(s)) return s;
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) {
    const d = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return isDate(d) ? d : null;
  }
  return null;
};

async function importPage(req: Request, res: Response, report?: SafeHtml): Promise<string> {
  const types = await activeTypes();
  return appPage(req, res, 'Importer des adhérents', html`
    ${pageHeader('Importer des adhérents', { crumbs: [['Adhérents', '/adherents']], subtitle: translateText('Fichier CSV (séparateur ; ou ,) exporté depuis Excel, un ancien logiciel ou Dolibarr.') })}
    ${report ?? ''}
    <div class="grid-2">
      ${card('Fichier', html`<form method="post" action="/adherents/import" enctype="multipart/form-data" class="stack">
        ${csrf(req)}
        ${field('Fichier CSV', html`<input type="file" name="file" accept=".csv,text/csv" required>`, { hint: '2 Mo maximum, encodage UTF-8 de préférence.' })}
        ${field('Type par défaut', select('type_id', types.map((t) => [t.id, t.label]), types[0]?.id, { required: true }))}
        ${field('Statut des fiches importées', select('status', [['active', 'Validé'], ['draft', 'À valider']], 'active'))}
        <label class="check"><input type="checkbox" name="dry_run" value="1" checked><span><span>Simulation</span><small>Vérifie le fichier sans rien enregistrer.</small></span></label>
        <div><button class="btn btn-primary" type="submit">${icon('upload')}Analyser / importer</button></div>
      </form>`)}
      ${card('Colonnes reconnues', html`<p class="muted">La première ligne doit contenir les en-têtes. Les colonnes suivantes sont reconnues (insensible à la casse et aux accents) :</p>
        <ul class="cols">${Object.entries(COLUMN_ALIASES).map(([, a]) => html`<li><code>${a[0]}</code></li>`)}</ul>
        <p class="muted small">Les e-mails déjà présents sont ignorés pour éviter les doublons. Les dates acceptent les formats JJ/MM/AAAA et AAAA-MM-JJ.</p>`)}
    </div>`);
}

r.get('/import', requirePerm('members:write'), async (req, res) => void res.send(await importPage(req, res)));

r.post('/import', requirePerm('members:write'), upload.single('file'), csrfAfterUpload, async (req, res) => {
  const f = new Form(req.body);
  const dry = f.bool('dry_run');
  const typeId = f.int('type_id', { required: true });
  const defaultType = typeId ? await getType(typeId) : undefined;
  const status = f.oneOf('status', ['active', 'draft'] as const) ?? 'active';
  if (!req.file || !defaultType) {
    flash(res, 'error', 'Fichier ou type manquant.');
    return void res.redirect('/adherents/import');
  }
  const rows = parseCsv(req.file.buffer.toString('utf8'));
  if (rows.length < 2) {
    flash(res, 'error', 'Le fichier ne contient aucune ligne de données.');
    return void res.redirect('/adherents/import');
  }
  if (rows.length > 5001) {
    flash(res, 'error', 'Maximum 5 000 lignes par import.');
    return void res.redirect('/adherents/import');
  }
  const headers = rows[0].map(normHeader);
  const col: Record<string, number> = {};
  for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
    const i = headers.findIndex((h) => aliases.includes(h));
    if (i >= 0) col[key] = i;
  }
  const types = await all<MemberType>('SELECT * FROM member_types');
  const errors: string[] = [];
  let created = 0, skipped = 0;
  const seen = new Set<string>();

  const work = async () => {
    for (const [idx, row] of rows.slice(1).entries()) {
      const line = idx + 2;
      const v = (k: string) => (col[k] !== undefined ? (row[col[k]] ?? '').trim().slice(0, 200) : '');
      const fn = v('first_name'), ln = v('last_name'), company = v('company');
      if (!ln && !company) {
        errors.push(`Ligne ${line} : nom ou organisation manquant.`);
        continue;
      }
      const email = v('email').toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) {
        errors.push(`Ligne ${line} : e-mail invalide (${email}).`);
        continue;
      }
      if (email && (seen.has(email) || await get('SELECT 1 FROM members WHERE email = ? AND anonymized_at IS NULL', email))) {
        skipped++;
        continue;
      }
      if (email) seen.add(email);
      const typeLabel = v('type');
      const type = typeLabel ? types.find((t) => t.label.toLowerCase() === typeLabel.toLowerCase()) ?? defaultType : defaultType;
      const birth = v('birth_date') ? parseDateCell(v('birth_date')) : null;
      const joined = v('joined_at') ? parseDateCell(v('joined_at')) : null;
      const end = v('subscription_end') ? parseDateCell(v('subscription_end')) : null;
      const country = v('country').toUpperCase();
      if (!dry) {
        const id = await createMember({
          type_id: type.id, nature: !ln && company ? 'morale' : 'physique', first_name: fn || null, last_name: ln || null, company: company || null,
          email: email || null, phone: v('phone') || null, mobile: v('mobile') || null, address: v('address') || null, postal_code: v('postal_code') || null,
          city: v('city') || null, region: v('region') || null, country: country in COUNTRIES ? country : 'BE', birth_date: birth, joined_at: joined ?? today(), status,
          newsletter_consent: /^(1|oui|yes|true|x)$/i.test(v('newsletter')) ? 1 : 0,
        }, 'import');
        if (end) await run('UPDATE members SET subscription_end = ? WHERE id = ?', end, id);
      }
      created++;
    }
  };
  if (dry) await work();
  else await tx(work);

  if (!dry) await audit(req, 'member.import', 'member', null, { created, skipped, errors: errors.length });
  const report = card(dry ? 'Résultat de la simulation' : 'Import terminé', html`
    <p>${dry ? html`<strong>${num(created)}</strong> fiche(s) seraient créées` : html`<strong>${num(created)}</strong> fiche(s) créées`} · <strong>${num(skipped)}</strong> doublon(s) ignoré(s) · <strong>${num(errors.length)}</strong> erreur(s).</p>
    <p class="muted small">Colonnes détectées : ${Object.keys(col).join(', ') || 'aucune'}</p>
    ${errors.length ? html`<ul class="errors">${errors.slice(0, 50).map((e) => html`<li>${e}</li>`)}</ul>` : ''}
    ${dry ? html`<p class="muted">Décochez « Simulation » pour importer réellement.</p>` : html`<a class="btn btn-secondary" href="/adherents?sort=recent">Voir les fiches</a>`}`);
  res.send(await importPage(req, res, report));
});

// ---------------------------------------------------------------------------
// Création / modification
// ---------------------------------------------------------------------------
async function formPage(req: Request, res: Response, m: Partial<Member> & { national_id?: string; iban?: string }, errors: Record<string, string>, tagIds: number[]): Promise<string> {
  const editing = !!m.id;
  return appPage(req, res, editing ? 'Modifier la fiche' : 'Nouvel adhérent', html`
    ${pageHeader(editing ? `Modifier ${memberName(m as Member)}` : 'Nouvel adhérent', { crumbs: editing ? [['Adhérents', '/adherents'], [m.ref!, `/adherents/${m.id}`]] : [['Adhérents', '/adherents']] })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error"><span>Veuillez corriger les champs signalés.</span></div>` : ''}
    <form method="post" class="card card-body stack" novalidate>${csrf(req)}
      ${await memberFields({ mode: 'admin', m, types: await all<MemberType>('SELECT * FROM member_types WHERE active = 1 OR id = ? ORDER BY label', m.type_id ?? 0), errors, fields: await customFields(), tagIds })}
      ${!editing ? html`<fieldset class="form-section"><legend>Validation</legend>${select('status', [['active', 'Valider immédiatement'], ['draft', 'Laisser « à valider »']], 'active')}</fieldset>` : ''}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="${editing ? `/adherents/${m.id}` : '/adherents'}">Annuler</a></div>
    </form>`);
}

r.get('/nouveau', requirePerm('members:write'), async (req, res) => {
  res.send(await formPage(req, res, { country: 'BE', nature: 'physique', type_id: toInt(req.query.type) || undefined }, {}, []));
});

r.post('/nouveau', requirePerm('members:write'), async (req, res) => {
  const f = new Form(req.body);
  const types = await all<MemberType>('SELECT * FROM member_types WHERE active = 1');
  const data = await parseMember(f, 'admin', types, await customFields());
  const status = f.oneOf('status', ['active', 'draft'] as const) ?? 'active';
  const tagIds = f.list('tags').map(Number).filter(Number.isInteger);
  if (data.email && await get('SELECT 1 FROM members WHERE email = ? AND anonymized_at IS NULL', data.email)) f.error('email', 'Un adhérent utilise déjà cette adresse.');
  if (!f.ok) return void res.status(400).send(await formPage(req, res, data, f.errors, tagIds));
  const id = await createMember({ ...data, status, gdpr_consent_at: null } as Member & { type_id: number });
  await setMemberTags(id, tagIds);
  await audit(req, 'member.created', 'member', id);
  flash(res, 'success', 'Fiche adhérent créée.');
  res.redirect(`/adherents/${id}`);
});

const loadMember = async (req: Request): Promise<Member> => {
  const id = Number(req.params.id);
  const m = Number.isInteger(id) ? await getMember(id) : undefined;
  if (!m) throw new NotFoundError('Adhérent');
  return m;
};

r.get('/:id/modifier', requirePerm('members:write'), async (req, res) => {
  const m = await loadMember(req);
  const nid = decrypt(m.national_id_enc), iban = decrypt(m.iban_enc);
  res.send(await formPage(req, res, { ...m, national_id: nid ? mask(nid, 2) : '', iban: iban ? mask(formatIban(iban)) : '' }, {}, (await memberTags(m.id)).map((t) => t.id)));
});

r.post('/:id/modifier', requirePerm('members:write'), async (req, res) => {
  const m = await loadMember(req);
  const f = new Form(req.body);
  const types = await all<MemberType>('SELECT * FROM member_types WHERE active = 1 OR id = ?', m.type_id);
  const data = await parseMember(f, 'admin', types, await customFields(), m);
  const tagIds = f.list('tags').map(Number).filter(Number.isInteger);
  if (data.email && await get('SELECT 1 FROM members WHERE email = ? AND id <> ? AND anonymized_at IS NULL', data.email, m.id)) f.error('email', 'Un autre adhérent utilise déjà cette adresse.');
  if (!f.ok) return void res.status(400).send(await formPage(req, res, { ...m, ...data }, f.errors, tagIds));
  const merged = { ...m, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) } as Member;
  const changed = Object.keys(data).filter((k) => (data as Record<string, unknown>)[k] !== undefined && (m as unknown as Record<string, unknown>)[k] !== (data as Record<string, unknown>)[k]);
  await run(
    `UPDATE members SET type_id = ?, nature = ?, civility = ?, first_name = ?, last_name = ?, company = ?, company_number = ?, email = ?, phone = ?, mobile = ?,
      address = ?, postal_code = ?, city = ?, region = ?, country = ?, birth_date = ?, national_id_enc = ?, iban_enc = ?, public_profile = ?, newsletter_consent = ?,
      note_private = ?, note_public = ?, custom_json = ?, updated_at = ? WHERE id = ?`,
    merged.type_id, merged.nature, merged.civility, merged.first_name, merged.last_name, merged.company, merged.company_number, merged.email, merged.phone, merged.mobile,
    merged.address, merged.postal_code, merged.city, merged.region, merged.country, merged.birth_date, merged.national_id_enc, merged.iban_enc, merged.public_profile, merged.newsletter_consent,
    merged.note_private, merged.note_public, merged.custom_json, sqlNow(), m.id,
  );
  if (merged.email !== m.email) await run("UPDATE users SET email = ? WHERE member_id = ? AND role = 'membre'", merged.email, m.id);
  await setMemberTags(m.id, tagIds);
  await audit(req, 'member.updated', 'member', m.id, { fields: changed.map((k) => k.replace(/_enc$/, '')) });
  flash(res, 'success', 'Fiche mise à jour.');
  res.redirect(`/adherents/${m.id}`);
});

// ---------------------------------------------------------------------------
// Fiche adhérent
// ---------------------------------------------------------------------------
r.get('/:id', requirePerm('members:read'), async (req, res) => {
  const m = await loadMember(req);
  const t = (await getType(m.type_id))!;
  const st = subscriptionState(m, t.subscription_required);
  const reveal = req.query.reveler === '1' && can(req.user, 'members:sensitive');
  if (reveal) await audit(req, 'member.sensitive_revealed', 'member', m.id);
  const nid = decrypt(m.national_id_enc), iban = decrypt(m.iban_enc);
  const tags = await memberTags(m.id);
  const subs = await all<{ id: number; date_start: string; date_end: string; amount_cents: number; receipt_ref: string | null; type_label: string | null; method: string | null; note: string | null }>(
    `SELECT s.*, t.label AS type_label, p.method FROM subscriptions s LEFT JOIN member_types t ON t.id = s.type_id LEFT JOIN payments p ON p.id = s.payment_id
     WHERE s.member_id = ? ORDER BY s.date_start DESC`, m.id);
  const payments = await all<{ id: number; date: string; amount_cents: number; label: string; method: string; category: string }>('SELECT * FROM payments WHERE member_id = ? ORDER BY date DESC LIMIT 30', m.id);
  const requests = await all<{ token: string; description: string; amount_cents: number; structured_ref: string; created_at: string }>("SELECT * FROM payment_requests WHERE member_id = ? AND status = 'open' ORDER BY id DESC", m.id);
  const emails = await all<{ subject: string; status: string; kind: string; created_at: string }>('SELECT subject, status, kind, created_at FROM email_outbox WHERE member_id = ? ORDER BY id DESC LIMIT 15', m.id);
  const history = await all<{ at: string; user_label: string; action: string; details: string | null }>("SELECT at, user_label, action, details FROM audit_log WHERE entity = 'member' AND entity_id = ? ORDER BY id DESC LIMIT 20", m.id);
  const user = await get<{ id: number; active: number; last_login_at: string | null; password_hash: string | null }>('SELECT id, active, last_login_at, password_hash FROM users WHERE member_id = ?', m.id);
  const custom = JSON.parse(m.custom_json || '{}') as Record<string, unknown>;
  const cfs = await customFields();
  const w = can(req.user, 'members:write');

  const kv = (label: string, value: unknown) => html`<dt>${label}</dt><dd>${value === null || value === undefined || value === '' ? html`<span class="muted">—</span>` : value}</dd>`;
  const statusActions = w ? html`
    ${m.status === 'draft' ? postBtn(req, `/adherents/${m.id}/statut`, 'Valider l’adhésion', { tone: 'primary', icon: 'check', fields: { status: 'active' } }) : ''}
    ${m.status === 'active' ? postBtn(req, `/adherents/${m.id}/statut`, 'Résilier', { fields: { status: 'resigned' }, confirm: 'Résilier cette adhésion ? La date de sortie sera inscrite au registre.' }) : ''}
    ${m.status === 'active' || m.status === 'draft' ? postBtn(req, `/adherents/${m.id}/statut`, 'Exclure', { tone: 'ghost', fields: { status: 'excluded' }, confirm: 'Exclure ce membre ? Cette décision doit être prise conformément aux statuts.' }) : ''}
    ${m.status === 'resigned' || m.status === 'excluded' ? postBtn(req, `/adherents/${m.id}/statut`, 'Réactiver', { fields: { status: 'active' } }) : ''}` : '';

  res.send(appPage(req, res, memberName(m), html`
    ${pageHeader(memberName(m), {
      crumbs: [['Adhérents', '/adherents']],
      subtitle: html`${m.ref} · ${colorDot(t.color, t.label)} · ${statusBadge(MEMBER_STATUS, m.status)} ${m.status !== 'resigned' && m.status !== 'excluded' ? badge(st.label, st.tone) : ''} ${m.anonymized_at ? badge('Anonymisé', 'gray') : ''}`,
      actions: html`${statusActions}${w ? btn('Modifier', `/adherents/${m.id}/modifier`, { icon: 'edit' }) : ''}`,
    })}
    ${m.deletion_requested_at && !m.anonymized_at ? html`<div class="flash flash-info"><span>Ce membre a demandé la suppression de ses données le ${fmtDateTime(m.deletion_requested_at)}. Vérifiez les obligations légales puis anonymisez la fiche (section RGPD).</span></div>` : ''}

    <div class="grid-2-1">
      <div class="stack">
        ${card('Informations', html`<dl class="kv">
          ${m.nature === 'morale' ? html`${kv('Organisation', m.company)}${kv('N° BCE', m.company_number)}${kv('Contact', [m.civility, m.first_name, m.last_name].filter(Boolean).join(' '))}` : kv('Nom complet', [m.civility, m.first_name, m.last_name].filter(Boolean).join(' '))}
          ${kv('E-mail', m.email ? html`<a href="mailto:${m.email}">${m.email}</a>` : null)}
          ${kv('Téléphone', [m.phone, m.mobile].filter(Boolean).join(' · '))}
          ${kv('Adresse', m.address ? html`${m.address}<br>${m.postal_code} ${m.city}${m.region ? ` · ${m.region}` : ''} ${m.country !== 'BE' ? `(${COUNTRIES[m.country] ?? m.country})` : ''}` : null)}
          ${kv('Naissance', m.birth_date ? tr('{0} ({1} ans)', fmtDate(m.birth_date), age(m.birth_date)) : null)}
          ${kv('N° national', nid ? (reveal ? html`<code>${nid}</code>` : html`<code>${mask(nid, 2)}</code> ${can(req.user, 'members:sensitive') ? html`<a class="small" href="?reveler=1">${icon('eye')} afficher</a>` : ''}`) : null)}
          ${kv('IBAN', iban ? (reveal ? html`<code>${formatIban(iban)}</code>` : html`<code>${mask(formatIban(iban))}</code>`) : null)}
          ${kv('Adhésion', `${fmtDate(m.joined_at)}${m.validated_at ? ` ${tr('· validée le {0}', fmtDateTime(m.validated_at))}` : ''}`)}
          ${m.resigned_at ? kv('Sortie', fmtDate(m.resigned_at)) : ''}
          ${kv('Catégories', tags.length ? html`${tags.map((tg) => colorDot(tg.color, tg.label))}` : null)}
          ${kv('Consentements', html`${m.newsletter_consent ? badge('Newsletter', 'blue') : badge('Pas de newsletter', 'gray')} ${m.public_profile ? badge('Annuaire public', 'blue') : ''} ${m.gdpr_consent_at ? html`<span class="muted small">RGPD accepté le ${fmtDateTime(m.gdpr_consent_at)}</span>` : ''}`)}
          ${cfs.map((c) => kv(c.label, custom[c.key] === true ? 'Oui' : custom[c.key] === false ? 'Non' : (custom[c.key] as string | null)))}
          ${kv('Origine', m.source === 'public' ? 'Formulaire en ligne' : m.source === 'import' ? 'Import' : 'Saisie manuelle')}
        </dl>
        ${m.note_private ? html`<div class="note"><strong>Note privée</strong><p>${nl2br(m.note_private)}</p></div>` : ''}`)}

        ${card('Cotisations', subs.length ? html`<table class="table"><thead><tr><th>Période</th><th>Type</th><th>Règlement</th><th class="right">Montant</th><th></th></tr></thead><tbody>
          ${subs.map((s) => html`<tr><td>${fmtDate(s.date_start)} → ${fmtDate(s.date_end)}</td><td>${s.type_label ?? '—'}</td><td>${s.method ? PAYMENT_METHODS[s.method] : s.amount_cents ? '—' : 'Gratuite'}</td>
            <td class="right">${eur(s.amount_cents)}</td><td class="right nowrap">${s.amount_cents > 0 ? html`<a class="btn btn-ghost btn-sm" href="/cotisations/${s.id}/recu" target="_blank">${icon('printer')}Reçu</a>` : ''}
            ${can(req.user, 'finance:write') ? postBtn(req, `/cotisations/${s.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer cette cotisation et son paiement ?' }) : ''}</td></tr>`)}
        </tbody></table>` : empty('Aucune cotisation', t.subscription_required ? 'Enregistrez la première cotisation.' : 'Ce type d’adhésion ne requiert pas de cotisation.'), {
          flush: true,
          actions: can(req.user, 'finance:write') ? btn('Enregistrer une cotisation', `/cotisations/nouvelle?member=${m.id}`, { icon: 'plus', tone: 'primary' }) : '',
        })}

        ${payments.length ? card('Paiements', html`<table class="table"><tbody>${payments.map((p) => html`<tr><td>${fmtDate(p.date)}</td><td>${p.label}</td><td>${PAYMENT_METHODS[p.method]}</td><td class="right">${eur(p.amount_cents)}</td></tr>`)}</tbody></table>`, { flush: true }) : ''}

        ${await documentsCard(req, 'member', m.id, `/adherents/${m.id}/documents`)}
      </div>

      <div class="stack">
        ${card('Actions', html`<div class="action-list">
          ${btn('Carte de membre', `/adherents/${m.id}/carte`, { icon: 'idcard', target: '_blank' })}
          ${w && t.subscription_required && t.amount_cents > 0 && m.email ? postBtn(req, `/adherents/${m.id}/demande-paiement`, 'Envoyer un lien de paiement', { icon: 'send' }) : ''}
          ${w && m.email ? (user ? html`<span class="muted small">${icon('user')} Espace membre ${user.password_hash ? `actif${user.last_login_at ? ` · dernière connexion ${fmtDateTime(user.last_login_at)}` : ''}` : 'invité (en attente)'}</span>${!user.password_hash ? postBtn(req, `/adherents/${m.id}/inviter`, 'Renvoyer l’invitation', { tone: 'ghost', icon: 'mail' }) : ''}` : postBtn(req, `/adherents/${m.id}/inviter`, 'Inviter à l’espace membre', { icon: 'mail' })) : ''}
        </div>`)}

        ${requests.length ? card('Paiements attendus', html`<ul class="list">${requests.map((p) => html`<li><div><strong>${eur(p.amount_cents)}</strong><span class="muted small">${translateText(p.description)}</span><code class="small">${p.structured_ref}</code> <a class="small" href="${paymentLink(p.token)}" target="_blank">lien</a></div></li>`)}</ul>`) : ''}

        ${card('E-mails envoyés', emails.length ? html`<ul class="list compact">${emails.map((e) => html`<li><span>${e.subject}</span><span class="muted small">${fmtDateTime(e.created_at)} · ${e.status === 'sent' ? 'envoyé' : e.status === 'logged' ? 'journalisé' : e.status}</span></li>`)}</ul>` : html`<p class="muted">Aucun e-mail.</p>`)}

        ${card('Historique', history.length ? html`<ul class="timeline">${history.map((h) => html`<li><span class="muted small">${fmtDateTime(h.at)} · ${h.user_label}</span><code>${h.action}</code></li>`)}</ul>` : html`<p class="muted">Aucun événement.</p>`)}

        ${can(req.user, 'members:sensitive') ? card('Données personnelles (RGPD)', html`<div class="action-list">
          ${btn('Exporter les données (JSON)', `/adherents/${m.id}/rgpd.json`, { icon: 'download', tone: 'ghost' })}
          ${!m.anonymized_at ? postBtn(req, `/adherents/${m.id}/anonymiser`, 'Anonymiser la fiche', { tone: 'danger', icon: 'shield', confirm: translateText('Anonymiser définitivement ? Les données personnelles et documents seront effacés ; les écritures comptables sont conservées (obligation légale). Action irréversible.') }) : ''}
          ${m.status === 'draft' && !subs.length && !payments.length && req.user!.role === 'admin' ? postBtn(req, `/adherents/${m.id}/supprimer`, 'Supprimer la demande', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer définitivement cette demande d’adhésion (ex. spam) ?' }) : ''}
        </div>`) : ''}
      </div>
    </div>
  `));
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
r.post('/:id/statut', requirePerm('members:write'), async (req, res) => {
  const m = await loadMember(req);
  const f = new Form(req.body);
  const status = f.oneOf('status', ['active', 'resigned', 'excluded', 'draft'] as const);
  if (!status || m.anonymized_at) return void res.redirect(`/adherents/${m.id}`);
  await setMemberStatus(m.id, status);
  await audit(req, `member.status_${status}`, 'member', m.id, { from: m.status });
  if (status === 'active' && m.status === 'draft' && m.email) {
    const s = settings();
    await queueEmail({
      to: m.email,
      subject: `Bienvenue à ${s.org_name} !`,
      text: `Bonjour ${m.first_name || memberName(m)},\n\nVotre adhésion (${m.ref}) a été validée. Bienvenue parmi nous !\n\nVotre espace membre : ${config.baseUrl}/espace/acces`,
      kind: 'system', memberId: m.id,
    });
  }
  if (status !== 'active' && status !== 'draft') await run("UPDATE users SET active = 0 WHERE member_id = ? AND role = 'membre'", m.id);
  else await run("UPDATE users SET active = 1 WHERE member_id = ? AND role = 'membre'", m.id);
  flash(res, 'success', { active: 'Adhésion validée.', resigned: 'Adhésion résiliée.', excluded: 'Membre exclu.', draft: 'Statut mis à jour.' }[status]);
  res.redirect(`/adherents/${m.id}`);
});

r.post('/:id/inviter', requirePerm('members:write'), async (req, res) => {
  const m = await loadMember(req);
  if (!m.email || m.anonymized_at) return void res.redirect(`/adherents/${m.id}`);
  let user = await get<{ id: number; role: string; member_id: number | null }>('SELECT id, role, member_id FROM users WHERE member_id = ? OR email = ?', m.id, m.email);
  if (user && user.member_id !== m.id) {
    flash(res, 'error', 'Cette adresse est déjà utilisée par un compte gestionnaire.');
    return void res.redirect(`/adherents/${m.id}`);
  }
  if (!user) user = { id: (await run("INSERT INTO users (email, name, role, member_id) VALUES (?, ?, 'membre', ?)", m.email, memberName(m), m.id)).id, role: 'membre', member_id: m.id };
  const link = await issueUserToken(user.id, 'invite');
  await queueEmail({
    to: m.email,
    subject: `Votre espace membre — ${settings().org_name}`,
    text: `Bonjour ${m.first_name || memberName(m)},\n\nVous êtes invité(e) à activer votre espace membre : vous pourrez y consulter vos cotisations, mettre à jour vos coordonnées et renouveler votre adhésion en ligne.\n\nChoisissez votre mot de passe (lien valable 7 jours) :\n${link}`,
    kind: 'security', memberId: m.id,
  });
  await audit(req, 'member.portal_invited', 'member', m.id);
  flash(res, 'success', 'Invitation envoyée.');
  res.redirect(`/adherents/${m.id}`);
});

r.post('/:id/demande-paiement', requirePerm('members:write'), async (req, res) => {
  const m = await loadMember(req);
  const pr = await renewalRequest(m.id);
  if (!pr || !m.email) {
    flash(res, 'error', 'Aucune cotisation payante à demander pour ce type.');
    return void res.redirect(`/adherents/${m.id}`);
  }
  const s = settings();
  await queueEmail({
    to: m.email,
    subject: `Votre cotisation ${s.org_name}`,
    text: `Bonjour ${m.first_name || memberName(m)},\n\n${pr.description}\nMontant : ${eur(pr.amount_cents)}\n\nPayer en ligne : ${paymentLink(pr.token)}\n\nOu par virement sur ${s.org_iban ? formatIban(s.org_iban) : 'le compte de l’association'} avec la communication structurée ${pr.structured_ref}`,
    kind: 'reminder', memberId: m.id,
  });
  await audit(req, 'member.payment_link_sent', 'member', m.id, { request: pr.id });
  flash(res, 'success', 'Lien de paiement envoyé par e-mail.');
  res.redirect(`/adherents/${m.id}`);
});

/** Carte de membre imprimable (format carte bancaire) avec QR code de vérification. */
export async function memberCard(memberId: number): Promise<string> {
  const m = await getMember(memberId);
  if (!m) throw new NotFoundError('Adhérent');
  const t = (await getType(m.type_id))!;
  const s = settings();
  const qr = await QRCode.toString(`${config.baseUrl}/verifier/${m.card_token}`, { type: 'svg', margin: 0, width: 90, errorCorrectionLevel: 'M' });
  return printPage('Carte de membre', html`<div class="cards-sheet"><div class="member-card" style="--accent:${safeColor(s.org_color)}">
    <div class="mc-top"><span class="brand-logo">${initials(s.org_name)}</span><div><strong>${s.org_name}</strong><small>Carte de membre</small></div></div>
    <div class="mc-body">
      <div><span class="mc-name">${memberName(m)}</span>
        <span class="mc-line">${t.label}</span>
        <span class="mc-line">N° ${m.ref}</span>
        <span class="mc-line">Valable jusqu'au <b>${t.subscription_required ? fmtDate(m.subscription_end) : 'illimité'}</b></span></div>
      <div class="mc-qr">${raw(qr)}</div>
    </div>
  </div></div>`);
}

r.get('/:id/carte', requirePerm('members:read'), async (req, res) => {
  res.send(await memberCard((await loadMember(req)).id));
});

/** Export complet des données d'un membre (droit d'accès / portabilité). */
export async function memberExport(id: number): Promise<Record<string, unknown>> {
  const m = (await getMember(id))!;
  const { card_token: _c, national_id_enc, iban_enc, ...rest } = m;
  return {
    exported_at: new Date().toISOString(),
    controller: settings().org_name,
    member: { ...rest, national_id: decrypt(national_id_enc) || null, iban: decrypt(iban_enc) || null, custom_fields: JSON.parse(m.custom_json || '{}'), type: (await getType(m.type_id))?.label },
    tags: (await memberTags(id)).map((t) => t.label),
    subscriptions: await all('SELECT date_start, date_end, amount_cents, receipt_ref, created_at FROM subscriptions WHERE member_id = ?', id),
    payments: await all('SELECT date, amount_cents, method, label, reference FROM payments WHERE member_id = ?', id),
    donations: await all('SELECT ref, date, amount_cents, status, project FROM donations WHERE member_id = ?', id),
    event_registrations: await all('SELECT e.title, r.seats, r.status, r.amount_cents, r.created_at FROM event_registrations r JOIN events e ON e.id = r.event_id WHERE r.member_id = ?', id),
    documents: await all("SELECT original_name, mime, size, created_at FROM documents WHERE entity = 'member' AND entity_id = ?", id),
    emails: await all('SELECT subject, kind, status, created_at FROM email_outbox WHERE member_id = ?', id),
    account: await get('SELECT email, role, last_login_at, totp_enabled, created_at FROM users WHERE member_id = ?', id) ?? null,
  };
}

r.get('/:id/rgpd.json', requirePerm('members:sensitive'), async (req, res) => {
  const m = await loadMember(req);
  await audit(req, 'gdpr.export', 'member', m.id);
  res.setHeader('Content-Disposition', `attachment; filename="donnees-${m.ref}.json"`);
  res.json(await memberExport(m.id));
});

r.post('/:id/anonymiser', requirePerm('members:sensitive'), async (req, res) => {
  const m = await loadMember(req);
  const docs = await all<{ stored_name: string }>("SELECT stored_name FROM documents WHERE entity = 'member' AND entity_id = ?", m.id);
  await anonymizeMember(m.id);
  await run("DELETE FROM documents WHERE entity = 'member' AND entity_id = ?", m.id);
  await deleteFiles(docs.map((d) => d.stored_name)).catch((e) => console.error('Suppression des fichiers', e));
  await audit(req, 'gdpr.anonymized', 'member', m.id);
  flash(res, 'success', 'Fiche anonymisée. Les écritures comptables ont été conservées.');
  res.redirect(`/adherents/${m.id}`);
});

r.post('/:id/supprimer', requirePerm('members:sensitive'), async (req, res) => {
  const m = await loadMember(req);
  // Cotisations, paiements, dons et factures sont protégés par la base (ON DELETE RESTRICT) :
  // une fiche qui en a ne peut pas être supprimée, seulement anonymisée
  const hasMoney = await get(
    `SELECT 1 FROM subscriptions WHERE member_id = ? UNION SELECT 1 FROM payments WHERE member_id = ?
     UNION SELECT 1 FROM donations WHERE member_id = ? UNION SELECT 1 FROM invoices WHERE member_id = ?`,
    m.id, m.id, m.id, m.id);
  if (req.user!.role !== 'admin' || m.status !== 'draft' || hasMoney) {
    flash(res, 'error', 'Seules les demandes non validées et sans paiement peuvent être supprimées.');
    return void res.redirect(`/adherents/${m.id}`);
  }
  await tx(async () => {
    await run('DELETE FROM payment_requests WHERE member_id = ?', m.id);
    await run('DELETE FROM users WHERE member_id = ?', m.id);
    await run('DELETE FROM members WHERE id = ?', m.id);
  });
  await audit(req, 'member.deleted', 'member', m.id, { ref: m.ref });
  flash(res, 'success', 'Demande supprimée.');
  res.redirect('/adherents');
});

export default r;
