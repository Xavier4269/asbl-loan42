import { Router } from 'express';
import { all, cached, get, scalar, inSequence } from '../db/index.ts';
import { can } from '../lib/auth.ts';
import { addDays, eur, fmtDate, fmtDateTime, fmtLocalDateTime, monthLabel, num, pct, today } from '../lib/format.ts';
import { t } from '../lib/i18n.ts';
import { html } from '../lib/html.ts';
import { memberName, type Member } from '../services/members.ts';
import { appPage } from '../views/layout.ts';
import { badge, barChart, btn, card, empty, pageHeader, stat } from '../views/ui.ts';

const r = Router();

r.get('/', async (req, res) => {
  const day = today();
  const year = day.slice(0, 4);
  const showFinance = can(req.user, 'finance:read');

  // Encaissements des 12 derniers mois
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - i);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }

  // Chiffres communs à tous les gestionnaires : lus en une fois et gardés 15 s sur cette instance
  // (recalculées aussitôt après un enregistrement). Bornes de dates en clair pour profiter des index.
  const yearStart = `${year}-01-01`;
  const nextYearStart = `${Number(year) + 1}-01-01`;
  const [counts, money, openRequests, drafts, expiring, events, incomeRows, signupRows] = await cached(`dashboard:${day}`, 15_000, () => inSequence(
    () => get<{ active: number; pending: number; up_to_date: number; new_this_year: number; deletion_requests: number }>(
      `SELECT COUNT(*) FILTER (WHERE m.status = 'active') AS active,
              COUNT(*) FILTER (WHERE m.status = 'draft') AS pending,
              COUNT(*) FILTER (WHERE m.status = 'active' AND mt.id IS NOT NULL AND (mt.subscription_required = 0 OR m.subscription_end >= ?)) AS up_to_date,
              COUNT(*) FILTER (WHERE m.joined_at >= ? AND m.joined_at < ? AND m.status <> 'draft') AS new_this_year,
              COUNT(*) FILTER (WHERE m.deletion_requested_at IS NOT NULL AND m.anonymized_at IS NULL) AS deletion_requests
       FROM members m LEFT JOIN member_types mt ON mt.id = m.type_id`, day, yearStart, nextYearStart),
    () => get<{ subs: number; dons: number; balance: number }>(
      `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE category = 'subscription' AND date >= ? AND date < ?),0) AS subs,
              COALESCE(SUM(amount_cents) FILTER (WHERE category = 'donation' AND date >= ? AND date < ?),0) AS dons,
              COALESCE((SELECT SUM(opening_balance_cents) FROM bank_accounts WHERE active = 1),0) + COALESCE(SUM(amount_cents),0) AS balance
       FROM payments`, yearStart, nextYearStart, yearStart, nextYearStart),
    () => scalar<number>("SELECT COALESCE(SUM(amount_cents),0) FROM payment_requests WHERE status = 'open' AND expires_at > now_text()"),
    () => all<Member & { type_label: string }>(
      "SELECT m.*, t.label AS type_label FROM members m JOIN member_types t ON t.id = m.type_id WHERE m.status = 'draft' ORDER BY m.created_at DESC LIMIT 6"),
    () => all<Member & { type_label: string }>(
      `SELECT m.*, t.label AS type_label FROM members m JOIN member_types t ON t.id = m.type_id
       WHERE m.status = 'active' AND t.subscription_required = 1 AND m.subscription_end BETWEEN ? AND ? ORDER BY m.subscription_end LIMIT 8`,
      addDays(day, -60), addDays(day, 30)),
    () => all<{ id: number; title: string; starts_at: string; capacity: number | null; seats: number }>(
      `SELECT e.id, e.title, e.starts_at, e.capacity, COALESCE((SELECT SUM(seats) FROM event_registrations r WHERE r.event_id = e.id AND r.status <> 'cancelled'),0) AS seats
       FROM events e WHERE e.status IN ('published','draft') AND e.starts_at >= ? ORDER BY e.starts_at LIMIT 5`, day),
    () => all<{ ym: string; total: number }>(
      "SELECT substr(date,1,7) AS ym, SUM(amount_cents) AS total FROM payments WHERE amount_cents > 0 AND date >= ? GROUP BY ym", `${months[0]}-01`),
    () => all<{ ym: string; n: number }>(
      'SELECT substr(joined_at,1,7) AS ym, COUNT(*) AS n FROM members WHERE joined_at >= ? GROUP BY ym', `${months[0]}-01`)
  ));
  const { active, pending, up_to_date: upToDate, new_this_year: newThisYear, deletion_requests: deletionRequests } = counts!;
  const { subs: subsYear, dons: donYear, balance } = money!;
  const income = new Map(incomeRows.map((x) => [x.ym, x.total]));
  const signups = new Map(signupRows.map((x) => [x.ym, x.n]));

  // Journal réservé à certains rôles : jamais mis en commun, toujours lu à jour
  const activity = can(req.user, 'audit')
    ? await all<{ at: string; user_label: string; action: string; entity: string | null; entity_id: number | null }>('SELECT at, user_label, action, entity, entity_id FROM audit_log ORDER BY id DESC LIMIT 8')
    : [];

  const rate = active ? Math.round((upToDate / active) * 100) : 0;

  res.send(appPage(req, res, 'Tableau de bord', html`
    ${pageHeader('Tableau de bord', { subtitle: `Situation au ${fmtDate(day)}`, actions: html`${btn('Enregistrer une cotisation', '/cotisations/nouvelle', { icon: 'plus' })}${btn('Exporter les adhérents', '/adherents/export.csv', { icon: 'download', tone: 'ghost' })}` })}
    ${deletionRequests ? html`<div class="flash flash-info"><span>${deletionRequests} demande(s) de suppression de données RGPD à traiter. <a href="/adherents?rgpd=1">Voir</a></span></div>` : ''}
    <div class="stats">
      ${stat('Membres actifs', num(active), { href: '/adherents?status=active', hint: t('{0} nouveaux en {1}', num(newThisYear), year) })}
      ${stat('À jour de cotisation', pct(rate), { href: '/adherents?sub=late', hint: t('{0} en retard ou sans cotisation', num(active - upToDate)), tone: rate >= 80 ? 'green' : rate >= 50 ? 'amber' : 'red' })}
      ${stat('Demandes à valider', num(pending), { href: '/adherents?status=draft', tone: pending ? 'amber' : undefined })}
      ${showFinance ? stat(`Cotisations ${year}`, eur(subsYear), { href: '/cotisations', hint: t('Dons : {0}', eur(donYear)) }) : ''}
      ${showFinance ? stat('Trésorerie', eur(balance), { href: '/tresorerie', hint: t('{0} en attente de paiement', eur(openRequests)) }) : ''}
    </div>

    <div class="grid-2">
      ${showFinance
        ? card('Encaissements (12 mois)', barChart(months.map((m) => ({ label: monthLabel(m), value: income.get(m) ?? 0 })), { money: true }), { actions: btn('Trésorerie', '/tresorerie', { tone: 'ghost' }) })
        : card('Nouvelles adhésions (12 mois)', barChart(months.map((m) => ({ label: monthLabel(m), value: signups.get(m) ?? 0 }))))}
      ${card('Adhésions à valider', drafts.length
        ? html`<ul class="list">${drafts.map((m) => html`<li><a href="/adherents/${m.id}"><strong>${memberName(m)}</strong><span class="muted small">${m.type_label} · ${m.source === 'public' ? 'formulaire en ligne' : 'saisie manuelle'} · ${fmtDateTime(m.created_at)}</span></a></li>`)}</ul>`
        : empty('Tout est à jour', 'Aucune demande en attente.'), { actions: btn('Tout voir', '/adherents?status=draft', { tone: 'ghost' }) })}
    </div>

    <div class="grid-2">
      ${card('Cotisations à renouveler', expiring.length
        ? html`<table class="table"><tbody>${expiring.map((m) => html`<tr>
            <td><a href="/adherents/${m.id}">${memberName(m)}</a><div class="muted small">${m.type_label}</div></td>
            <td class="right">${m.subscription_end! < day ? badge(t('Expirée le {0}', fmtDate(m.subscription_end)), 'red') : badge(t('Le {0}', fmtDate(m.subscription_end)), 'amber')}</td></tr>`)}</tbody></table>`
        : empty('Aucune échéance proche', 'Les cotisations arrivant à échéance dans 30 jours apparaîtront ici.'), { flush: true, actions: btn('Relances', '/cotisations/relances', { tone: 'ghost' }) })}
      ${card('Prochains événements', events.length
        ? html`<table class="table"><tbody>${events.map((e) => html`<tr><td><a href="/evenements/${e.id}">${e.title}</a><div class="muted small">${fmtLocalDateTime(e.starts_at)}</div></td>
            <td class="right">${num(e.seats)}${e.capacity ? ` / ${e.capacity}` : ''} inscrits</td></tr>`)}</tbody></table>`
        : empty('Aucun événement', 'Planifiez votre prochaine activité.', btn('Créer un événement', '/evenements/nouveau', { icon: 'plus' })), { flush: true })}
    </div>

    ${activity.length ? card('Activité récente', html`<table class="table"><tbody>${activity.map((a) => html`<tr><td class="nowrap muted">${fmtDateTime(a.at)}</td><td>${a.user_label}</td><td><code>${a.action}</code></td><td class="muted">${a.entity ?? ''}${a.entity_id ? ` #${a.entity_id}` : ''}</td></tr>`)}</tbody></table>`, { flush: true, actions: btn("Journal d'audit", '/audit', { tone: 'ghost' }) }) : ''}
  `));
});

export default r;
