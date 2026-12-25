import { all, get, nextRef, run, scalar, setting, tx } from '../db/index.ts';
import { addDays, addMonths, daysBetween, sqlNow, today } from '../lib/format.ts';
import { currentLang } from '../lib/i18n.ts';
import { randomToken } from '../lib/security.ts';
import type { Tone } from '../views/ui.ts';

export interface Member {
  id: number;
  ref: string;
  type_id: number;
  nature: 'physique' | 'morale';
  civility: string | null;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  company_number: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  address: string | null;
  postal_code: string | null;
  city: string | null;
  region: string | null;
  country: string;
  birth_date: string | null;
  national_id_enc: string | null;
  iban_enc: string | null;
  status: 'draft' | 'active' | 'resigned' | 'excluded';
  public_profile: number;
  newsletter_consent: number;
  gdpr_consent_at: string | null;
  joined_at: string | null;
  validated_at: string | null;
  resigned_at: string | null;
  subscription_end: string | null;
  note_private: string | null;
  note_public: string | null;
  custom_json: string;
  card_token: string;
  source: string;
  /** Langue des e-mails envoyés au membre (adhésion en ligne, sélecteur de langue de son compte). */
  locale: string | null;
  deletion_requested_at: string | null;
  anonymized_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemberType {
  id: number;
  label: string;
  description: string | null;
  nature: 'physique' | 'morale' | 'both';
  subscription_required: number;
  amount_cents: number;
  free_amount: number;
  duration_months: number;
  vote: number;
  public_signup: number;
  auto_validate: number;
  color: string;
  active: number;
}

export const memberName = (m: Pick<Member, 'nature' | 'company' | 'first_name' | 'last_name'>): string => {
  const person = [m.first_name, m.last_name].filter(Boolean).join(' ');
  if (m.nature === 'morale') return m.company || person || '—';
  return person || m.company || '—';
};

export const getMember = async (id: number): Promise<Member | undefined> => await get<Member>('SELECT * FROM members WHERE id = ?', id);
export const getType = async (id: number): Promise<MemberType | undefined> => await get<MemberType>('SELECT * FROM member_types WHERE id = ?', id);
export const activeTypes = async (): Promise<MemberType[]> => await all<MemberType>('SELECT * FROM member_types WHERE active = 1 ORDER BY label');

export type SubState = { key: 'exempt' | 'ok' | 'expiring' | 'late' | 'never'; label: string; tone: Tone };

/** État de cotisation d'un membre (à jour, expire bientôt, en retard...). */
export function subscriptionState(m: Pick<Member, 'subscription_end' | 'status'>, subscriptionRequired: number | boolean): SubState {
  if (!subscriptionRequired) return { key: 'exempt', label: 'Non requise', tone: 'gray' };
  if (!m.subscription_end) return { key: 'never', label: 'Aucune cotisation', tone: 'amber' };
  const d = daysBetween(today(), m.subscription_end);
  if (d < 0) return { key: 'late', label: 'En retard', tone: 'red' };
  if (d <= 30) return { key: 'expiring', label: `Expire dans ${d} j`, tone: 'amber' };
  return { key: 'ok', label: 'À jour', tone: 'green' };
}

/** Période de la prochaine cotisation (mode glissant ou année civile). */
export function nextPeriod(m: Pick<Member, 'subscription_end'>, type: Pick<MemberType, 'duration_months'>, from = today()): { start: string; end: string } {
  const mode = setting('subscription_mode');
  if (mode === 'calendar') {
    let year = Number(from.slice(0, 4));
    if (m.subscription_end && m.subscription_end >= `${year}-12-31`) year = Number(m.subscription_end.slice(0, 4)) + 1;
    return { start: `${year}-01-01`, end: `${year}-12-31` };
  }
  const start = m.subscription_end && m.subscription_end >= from ? addDays(m.subscription_end, 1) : from;
  return { start, end: addDays(addMonths(start, Math.max(1, type.duration_months)), -1) };
}

export async function createMember(data: Partial<Member> & { type_id: number }, source = 'admin'): Promise<number> {
  return await tx(async () => {
    const ref = await nextRef('member', setting('member_ref_prefix') || 'ADH', false);
    const r = await run(
      `INSERT INTO members (ref, type_id, nature, civility, first_name, last_name, company, company_number, email, phone, mobile,
        address, postal_code, city, region, country, birth_date, national_id_enc, iban_enc, status, public_profile, newsletter_consent,
        gdpr_consent_at, joined_at, note_private, note_public, custom_json, card_token, source, locale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ref, data.type_id, data.nature ?? 'physique', data.civility, data.first_name, data.last_name, data.company, data.company_number,
      data.email, data.phone, data.mobile, data.address, data.postal_code, data.city, data.region ?? null, data.country ?? 'BE', data.birth_date,
      data.national_id_enc, data.iban_enc, data.status ?? 'draft', data.public_profile ?? 0, data.newsletter_consent ?? 0,
      data.gdpr_consent_at, data.joined_at ?? today(), data.note_private, data.note_public, data.custom_json ?? '{}', randomToken(18), source,
      // Adhésion en ligne : la langue de la page sera celle des e-mails envoyés au membre
      data.locale ?? (source === 'public' ? currentLang().code : null),
    );
    if (data.status === 'active') await run('UPDATE members SET validated_at = ? WHERE id = ?', sqlNow(), r.id);
    return r.id;
  });
}

export async function setMemberStatus(id: number, status: Member['status']): Promise<void> {
  const now = sqlNow();
  if (status === 'active') await run("UPDATE members SET status = 'active', validated_at = COALESCE(validated_at, ?), resigned_at = NULL, updated_at = ? WHERE id = ?", now, now, id);
  else if (status === 'resigned' || status === 'excluded') await run('UPDATE members SET status = ?, resigned_at = ?, updated_at = ? WHERE id = ?', status, today(), now, id);
  else await run('UPDATE members SET status = ?, updated_at = ? WHERE id = ?', status, now, id);
}

export async function refreshSubscriptionEnd(memberId: number): Promise<void> {
  await run('UPDATE members SET subscription_end = (SELECT MAX(date_end) FROM subscriptions WHERE member_id = ?), updated_at = ? WHERE id = ?', memberId, sqlNow(), memberId);
}

export interface PaymentInput {
  method: string;
  accountId: number | null;
  date: string;
  reference?: string | null;
}

/** Enregistre une cotisation (et le paiement associé). */
export async function addSubscription(opts: {
  memberId: number;
  typeId: number;
  start: string;
  end: string;
  amountCents: number;
  payment: PaymentInput | null;
  note?: string | null;
  userId?: number | null;
}): Promise<{ subscriptionId: number; paymentId: number | null }> {
  return await tx(async () => {
    const m = (await getMember(opts.memberId))!;
    let paymentId: number | null = null;
    if (opts.payment && opts.amountCents > 0) {
      paymentId = (await run(
        `INSERT INTO payments (account_id, date, amount_cents, method, label, category, reference, member_id, created_by)
         VALUES (?, ?, ?, ?, ?, 'subscription', ?, ?, ?)`,
        opts.payment.accountId, opts.payment.date, opts.amountCents, opts.payment.method,
        `Cotisation ${memberName(m)} (${m.ref})`, opts.payment.reference ?? null, m.id, opts.userId ?? null,
      )).id;
    }
    const receipt = opts.amountCents > 0 ? await nextRef('receipt', 'RC') : null;
    const sid = (await run(
      `INSERT INTO subscriptions (member_id, type_id, date_start, date_end, amount_cents, payment_id, receipt_ref, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      opts.memberId, opts.typeId, opts.start, opts.end, opts.amountCents, paymentId, receipt, opts.note ?? null, opts.userId ?? null,
    )).id;
    await refreshSubscriptionEnd(opts.memberId);
    return { subscriptionId: sid, paymentId };
  });
}

export async function memberTags(memberId: number): Promise<{ id: number; label: string; color: string }[]> {
  return await all('SELECT t.id, t.label, t.color FROM tags t JOIN member_tags mt ON mt.tag_id = t.id WHERE mt.member_id = ? ORDER BY t.label', memberId);
}

export async function setMemberTags(memberId: number, tagIds: number[]): Promise<void> {
  await tx(async () => {
    await run('DELETE FROM member_tags WHERE member_id = ?', memberId);
    for (const t of tagIds) await run('INSERT INTO member_tags (member_id, tag_id) SELECT ?, id FROM tags WHERE id = ? ON CONFLICT DO NOTHING', memberId, t);
  });
}

export interface CustomField {
  id: number;
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'date' | 'select' | 'checkbox';
  options: string | null;
  required: number;
  public_form: number;
  position: number;
  active: number;
}

export const customFields = async (onlyPublic = false): Promise<CustomField[]> =>
  await all<CustomField>(`SELECT * FROM custom_fields WHERE active = 1 ${onlyPublic ? 'AND public_form = 1' : ''} ORDER BY position, id`);

export const countMembers = async (where = '1=1', ...params: (string | number)[]): Promise<number> => await scalar(`SELECT COUNT(*) FROM members WHERE ${where}`, ...params);

/** Anonymisation RGPD : les données personnelles sont effacées, les écritures comptables conservées. */
export async function anonymizeMember(id: number): Promise<void> {
  await tx(async () => {
    await run(
      `UPDATE members SET civility = NULL, first_name = 'Anonyme', last_name = ref, company = NULL, company_number = NULL,
        email = NULL, phone = NULL, mobile = NULL, address = NULL, postal_code = NULL, city = NULL, region = NULL, birth_date = NULL,
        national_id_enc = NULL, iban_enc = NULL, public_profile = 0, newsletter_consent = 0, note_private = NULL,
        note_public = NULL, custom_json = '{}', status = CASE WHEN status IN ('draft','active') THEN 'resigned' ELSE status END,
        resigned_at = COALESCE(resigned_at, to_char(now(), 'YYYY-MM-DD')), anonymized_at = ?, deletion_requested_at = NULL, updated_at = ? WHERE id = ?`,
      sqlNow(), sqlNow(), id,
    );
    await run('DELETE FROM member_tags WHERE member_id = ?', id);
    await run("UPDATE users SET active = 0, email = 'anonyme-' || id || '@invalid', name = 'Anonyme' WHERE member_id = ?", id);
    await run("UPDATE event_registrations SET name = 'Anonyme', email = 'anonyme@invalid', phone = NULL WHERE member_id = ?", id);
    await run("UPDATE email_outbox SET to_email = 'anonyme@invalid', body_text = '[supprimé]' WHERE member_id = ?", id);
  });
}
