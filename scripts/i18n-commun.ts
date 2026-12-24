/** Outils partagés par les scripts de traduction (i18n-fichiers, i18n-traduire). */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const I18N_DIR = path.resolve(import.meta.dirname, '..', 'i18n');

/** Catalogue : identifiant -> texte français. */
export const readCatalogue = (): Record<string, string> =>
  JSON.parse(readFileSync(path.join(I18N_DIR, 'catalogue.json'), 'utf8')) as Record<string, string>;

/** Dictionnaire d'une langue : identifiant -> traduction ({} s'il n'existe pas encore). */
export function readDictionary(code: string): Record<string, string> {
  const file = path.join(I18N_DIR, `${code}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {};
}

/** Écrit un dictionnaire trié dans l'ordre du catalogue, sans les textes disparus. Retourne le nombre de textes traduits. */
export function writeDictionary(code: string, dict: Record<string, string>, catalogue = readCatalogue()): number {
  const sorted: Record<string, string> = {};
  for (const id of Object.keys(catalogue)) if (dict[id]) sorted[id] = dict[id];
  writeFileSync(path.join(I18N_DIR, `${code}.json`), JSON.stringify(sorted, null, 1) + '\n');
  return Object.keys(sorted).length;
}

const placeholders = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]);

/** Contrôle d'une traduction : aucun trou {n} inventé, %n conservé, pas de balise ajoutée, longueur plausible. */
export function checkTranslation(source: string, tr: string): string | null {
  if (!tr.trim()) return 'vide';
  const src = new Set(placeholders(source));
  for (const p of placeholders(tr)) if (!src.has(p)) return `trou {${p}} inconnu`;
  if (source.includes('%n') && !tr.includes('%n')) return '%n manquant';
  if (/<[a-z/][^>]*>/i.test(tr) && !/<[a-z/][^>]*>/i.test(source)) return 'balise HTML';
  if (tr.length > source.length * 4 + 40) return 'trop long';
  return null;
}
