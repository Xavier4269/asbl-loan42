import nodemailer, { type Transporter } from 'nodemailer';
import { config, smtpEnabled } from '../config.ts';
import { all, run, scalar, setting } from '../db/index.ts';
import { sqlNow } from './format.ts';
import { currentLang, findLang, SOURCE, translateLines, translateText } from './i18n.ts';

let transporter: Transporter | null = null;
function transport(): Transporter | null {
  if (!smtpEnabled()) return null;
  transporter ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    requireTLS: !config.smtp.secure,
  });
  return transporter;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, 250);

export function signature(): string {
  const org = setting('org_name');
  const email = setting('org_email');
  const web = setting('org_website');
  return `\n\n--\n${org}${email ? `\n${email}` : ''}${web ? `\n${web}` : ''}`;
}

type Mail = { to: string; subject: string; text: string; kind?: string; memberId?: number | null; mailingId?: number | null; lang?: string };

/**
 * Langue d'un e-mail : celle demandée, sinon celle du membre destinataire (adhésion en ligne,
 * sélecteur de langue de son compte), sinon celle de la page d'où part l'envoi.
 * Les e-mailings, rédigés par l'association, partent tels quels ; les avis à l'association, en français.
 */
async function mailLang(m: Mail): Promise<string> {
  if (m.kind === 'mailing' || m.kind === 'notification') return SOURCE;
  if (m.lang) return findLang(m.lang)?.code ?? SOURCE;
  if (m.memberId) {
    const pref = await scalar<string | null>(
      'SELECT COALESCE(m.locale, (SELECT u.locale FROM users u WHERE u.member_id = m.id LIMIT 1)) FROM members m WHERE m.id = ?', m.memberId);
    const lang = findLang(pref);
    if (lang) return lang.code;
  }
  return currentLang().code;
}

/** Met un e-mail en file d'attente (envoyé par le processus de fond), traduit dans la langue du destinataire. */
export async function queueEmail(m: Mail): Promise<void> {
  const code = await mailLang(m);
  await run(
    'INSERT INTO email_outbox (to_email, subject, body_text, kind, member_id, mailing_id) VALUES (?, ?, ?, ?, ?, ?)',
    m.to.trim().toLowerCase(), translateText(oneLine(m.subject), code), translateLines(m.text, code) + signature(), m.kind ?? 'system', m.memberId ?? null, m.mailingId ?? null,
  );
  // Envoi déclenché à la fin de chaque requête POST (app.ts) et par la tâche planifiée.
}

/** Remplace {{variable}} par des valeurs (texte brut). */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_, k: string) => vars[k.toLowerCase()] ?? '');
}

type OutRow = { id: number; to_email: string; subject: string; body_text: string; attempts: number };

let busy = false;
/** Envoie les e-mails en file (par lots de 50). Sans SMTP, ils sont marqués « journalisés ». */
export async function processOutbox(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    let lastId = 0;
    for (let batch = 0; batch < 40; batch++) {
      const rows = await all<OutRow>("SELECT id, to_email, subject, body_text, attempts FROM email_outbox WHERE status = 'queued' AND id > ? ORDER BY id LIMIT 50", lastId);
      if (!rows.length) break;
      lastId = rows[rows.length - 1].id;
      const t = transport();
      for (const r of rows) {
        if (!t) {
          await run("UPDATE email_outbox SET status = 'logged', sent_at = ? WHERE id = ?", sqlNow(), r.id);
          continue;
        }
        try {
          await t.sendMail({ from: config.mailFrom, to: r.to_email, subject: r.subject, text: r.body_text, replyTo: setting('org_email') || undefined });
          await run("UPDATE email_outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?", sqlNow(), r.id);
        } catch (err) {
          const failed = r.attempts + 1 >= 5;
          await run('UPDATE email_outbox SET attempts = attempts + 1, error = ?, status = ? WHERE id = ?', String((err as Error).message).slice(0, 500), failed ? 'failed' : 'queued', r.id);
        }
      }
    }
  } finally {
    busy = false;
  }
}
