import { Router, type NextFunction, type Request, type Response } from 'express';
import { run } from '../db/index.ts';
import { LANG_COOKIE, parseCookies, safeNext, setCookie } from '../lib/auth.ts';
import { findLang, negotiate, runWithLang } from '../lib/i18n.ts';

/**
 * Langue de chaque requête : choix enregistré dans le sélecteur (cookie), sinon préférence du
 * compte, sinon langue du navigateur (Accept-Language), sinon français.
 */
export function langMiddleware(req: Request, res: Response, next: NextFunction): void {
  const code = findLang(parseCookies(req)[LANG_COOKIE])?.code ?? findLang(req.user?.locale)?.code ?? negotiate(req.headers['accept-language']);
  res.setHeader('Content-Language', code);
  res.setHeader('Vary', 'Accept-Language, Cookie');
  runWithLang(code, () => next());
}

const r = Router();

/**
 * Sélecteur de langue : enregistre le choix (cookie d'un an, compte de l'utilisateur et fiche
 * membre liée, pour que les e-mails suivants partent dans cette langue).
 */
r.post('/langue', async (req, res) => {
  const lang = findLang(typeof req.body?.lang === 'string' ? req.body.lang : '');
  const next = safeNext(req.body?.next) || '/';
  if (lang) {
    setCookie(res, LANG_COOKIE, lang.code, 365 * 86_400);
    if (req.user && req.user.locale !== lang.code) {
      await run('UPDATE users SET locale = ? WHERE id = ?', lang.code, req.user.id);
      if (req.user.member_id) await run('UPDATE members SET locale = ? WHERE id = ?', lang.code, req.user.member_id);
    }
  }
  res.redirect(next);
});

export default r;
