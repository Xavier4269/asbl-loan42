import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Traduction de l'interface, entièrement côté serveur : aucun contenu de page n'est envoyé à un
 * service extérieur (données des adhérents, RGPD). Le français est la langue source ; chaque langue a
 * son dictionnaire statique i18n/<code>.json (identifiant -> traduction), l'identifiant étant
 * l'empreinte du texte français (i18n/catalogue.json : identifiant -> texte français).
 *
 * Les gabarits html`` sont traduits à la volée (lib/html.ts) : les parties statiques forment la clé,
 * les valeurs interpolées deviennent {0}, {1}… ; les données saisies par les utilisateurs ne sont
 * jamais traduites (seuls les textes connus du dictionnaire le sont).
 */
export interface Lang { code: string; name: string; intl: string; dir?: 'rtl' }

/** Langues reconnues (nom dans la langue elle-même). Le sélecteur n'affiche que celles qui ont un dictionnaire. */
export const LANGUAGES: Lang[] = [
  { code: 'fr', name: 'Français', intl: 'fr-BE' },
  { code: 'en', name: 'English', intl: 'en-GB' },
  { code: 'nl', name: 'Nederlands', intl: 'nl-BE' },
  { code: 'de', name: 'Deutsch', intl: 'de-DE' },
  { code: 'es', name: 'Español', intl: 'es-ES' },
  { code: 'it', name: 'Italiano', intl: 'it-IT' },
  { code: 'pt', name: 'Português', intl: 'pt-PT' },
  { code: 'pl', name: 'Polski', intl: 'pl-PL' },
  { code: 'ro', name: 'Română', intl: 'ro-RO' },
  { code: 'cs', name: 'Čeština', intl: 'cs-CZ' },
  { code: 'sk', name: 'Slovenčina', intl: 'sk-SK' },
  { code: 'hu', name: 'Magyar', intl: 'hu-HU' },
  { code: 'el', name: 'Ελληνικά', intl: 'el-GR' },
  { code: 'bg', name: 'Български', intl: 'bg-BG' },
  { code: 'hr', name: 'Hrvatski', intl: 'hr-HR' },
  { code: 'sl', name: 'Slovenščina', intl: 'sl-SI' },
  { code: 'sv', name: 'Svenska', intl: 'sv-SE' },
  { code: 'da', name: 'Dansk', intl: 'da-DK' },
  { code: 'fi', name: 'Suomi', intl: 'fi-FI' },
  { code: 'nb', name: 'Norsk bokmål', intl: 'nb-NO' },
  { code: 'et', name: 'Eesti', intl: 'et-EE' },
  { code: 'lv', name: 'Latviešu', intl: 'lv-LV' },
  { code: 'lt', name: 'Lietuvių', intl: 'lt-LT' },
  { code: 'ga', name: 'Gaeilge', intl: 'ga-IE' },
  { code: 'mt', name: 'Malti', intl: 'mt-MT' },
  { code: 'tr', name: 'Türkçe', intl: 'tr-TR' },
  { code: 'ru', name: 'Русский', intl: 'ru-RU' },
  { code: 'uk', name: 'Українська', intl: 'uk-UA' },
  { code: 'sr', name: 'Српски', intl: 'sr-RS' },
  { code: 'sq', name: 'Shqip', intl: 'sq-AL' },
  { code: 'ar', name: 'العربية', intl: 'ar', dir: 'rtl' },
  { code: 'he', name: 'עברית', intl: 'he-IL', dir: 'rtl' },
  { code: 'fa', name: 'فارسی', intl: 'fa-IR', dir: 'rtl' },
  { code: 'ur', name: 'اردو', intl: 'ur-PK', dir: 'rtl' },
  { code: 'hi', name: 'हिन्दी', intl: 'hi-IN' },
  { code: 'bn', name: 'বাংলা', intl: 'bn-BD' },
  { code: 'zh', name: '中文（简体）', intl: 'zh-CN' },
  { code: 'zh-TW', name: '中文（繁體）', intl: 'zh-TW' },
  { code: 'ja', name: '日本語', intl: 'ja-JP' },
  { code: 'ko', name: '한국어', intl: 'ko-KR' },
  { code: 'vi', name: 'Tiếng Việt', intl: 'vi-VN' },
  { code: 'th', name: 'ไทย', intl: 'th-TH' },
  { code: 'id', name: 'Bahasa Indonesia', intl: 'id-ID' },
  { code: 'ms', name: 'Bahasa Melayu', intl: 'ms-MY' },
  { code: 'tl', name: 'Filipino', intl: 'fil-PH' },
  { code: 'sw', name: 'Kiswahili', intl: 'sw-KE' },
  { code: 'am', name: 'አማርኛ', intl: 'am-ET' },
  { code: 'ha', name: 'Hausa', intl: 'ha-NG' },
  { code: 'yo', name: 'Yorùbá', intl: 'yo-NG' },
  { code: 'wo', name: 'Wolof', intl: 'wo-SN' },
];
export const SOURCE = 'fr';

const DIR = path.resolve(import.meta.dirname, '..', '..', 'i18n');
const BY_CODE = new Map(LANGUAGES.map((l) => [l.code.toLowerCase(), l]));

/** Identifiant stable d'un texte source (empreinte du texte français normalisé). */
export const keyId = (fr: string): string => createHash('sha1').update(fr).digest('base64url').slice(0, 10);
/** Normalisation des clés : espaces regroupés, bords retirés. */
export const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Dictionnaires (chargés à la demande, une fois par instance)
// ---------------------------------------------------------------------------
let catalogue: Record<string, string> | null = null;
const dictionaries = new Map<string, Map<string, string>>();
let patterns: { re: RegExp; key: string; literal: number }[] | null = null;
let available: string[] | null = null;

function readJson(file: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

function loadCatalogue(): Record<string, string> {
  catalogue ??= readJson(path.join(DIR, 'catalogue.json'));
  return catalogue;
}

/** Langues disponibles : le français et celles qui ont un dictionnaire. */
export function availableLanguages(): Lang[] {
  if (!available) {
    const files = existsSync(DIR) ? readdirSync(DIR).filter((f) => /^[a-z]{2,3}(-[A-Z]{2})?\.json$/.test(f)).map((f) => f.slice(0, -5)) : [];
    available = [SOURCE, ...files.filter((c) => c !== SOURCE && BY_CODE.has(c.toLowerCase()))];
  }
  return LANGUAGES.filter((l) => available!.includes(l.code));
}

/** Texte français -> traduction, pour une langue. */
function dictionary(code: string): Map<string, string> {
  let d = dictionaries.get(code);
  if (d) return d;
  d = new Map();
  if (code !== SOURCE && availableLanguages().some((l) => l.code === code)) {
    const cat = loadCatalogue();
    const tr = readJson(path.join(DIR, `${code}.json`));
    for (const [id, fr] of Object.entries(cat)) if (tr[id]) d.set(fr, tr[id]);
  }
  dictionaries.set(code, d);
  return d;
}

/** Modèles à trous ({0}, {1}…) pour traduire les textes déjà assemblés (messages, e-mails). */
function compiledPatterns(): { re: RegExp; key: string; literal: number }[] {
  if (!patterns) {
    patterns = [];
    for (const key of Object.values(loadCatalogue())) {
      if (!/\{\d+\}/.test(key)) continue;
      const literal = key.replace(/\{\d+\}/g, '');
      // Assez de texte fixe pour ne jamais « reconnaître » une donnée saisie par un utilisateur
      if ((literal.match(/\p{L}/gu) ?? []).length < 4) continue;
      const parts = key.split(/(\{\d+\})/);
      const src = parts.map((p) => (/^\{\d+\}$/.test(p) ? '([\\s\\S]+?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
      patterns.push({ re: new RegExp(`^${src}$`, 'u'), key, literal: literal.length });
    }
    patterns.sort((a, b) => b.literal - a.literal);
  }
  return patterns;
}

// ---------------------------------------------------------------------------
// Langue de la requête en cours
// ---------------------------------------------------------------------------
const als = new AsyncLocalStorage<{ lang: Lang }>();
const FR = BY_CODE.get('fr')!;

export const runWithLang = <T>(code: string, fn: () => T): T => als.run({ lang: BY_CODE.get(code.toLowerCase()) ?? FR }, fn);
export const currentLang = (): Lang => als.getStore()?.lang ?? FR;
/** Locale Intl de la langue courante (dates, nombres, montants). */
export const intlLocale = (): string => currentLang().intl;
export const findLang = (code: string | null | undefined): Lang | undefined =>
  code ? availableLanguages().find((l) => l.code.toLowerCase() === code.toLowerCase()) : undefined;

/** Langue préférée d'après l'en-tête Accept-Language du navigateur. */
export function negotiate(header: string | undefined): string {
  const offers = availableLanguages();
  const wanted = String(header ?? '').split(',').slice(0, 20).map((part, i) => {
    const [tag, ...params] = part.trim().split(';');
    const q = Number((params.find((p) => p.trim().startsWith('q=')) ?? 'q=1').trim().slice(2));
    return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, i };
  }).filter((w) => w.tag && w.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
  for (const w of wanted) {
    const exact = offers.find((l) => l.code.toLowerCase() === w.tag);
    if (exact) return exact.code;
    // zh-hk, zh-mo -> chinois traditionnel ; nn/no -> norvégien bokmål
    if (/^zh-(tw|hk|mo|hant)/.test(w.tag) && offers.some((l) => l.code === 'zh-TW')) return 'zh-TW';
    const primary = w.tag.split('-')[0] === 'no' || w.tag.split('-')[0] === 'nn' ? 'nb' : w.tag.split('-')[0] === 'fil' ? 'tl' : w.tag.split('-')[0];
    const base = offers.find((l) => l.code.toLowerCase() === primary);
    if (base) return base.code;
  }
  return SOURCE;
}

// ---------------------------------------------------------------------------
// Traduction
// ---------------------------------------------------------------------------
/** Traduction exacte d'un texte (clé normalisée), ou undefined. */
export function lookup(text: string, code = currentLang().code): string | undefined {
  if (code === SOURCE) return undefined;
  return dictionary(code).get(normalize(text));
}

/** Remplace {0}, {1}… dans un modèle. */
export function fill(template: string, values: unknown[]): string {
  return template.replace(/\{(\d+)\}/g, (_m, n) => (Number(n) < values.length ? String(values[Number(n)] ?? '') : ''));
}

/**
 * Traduit un texte déjà assemblé : correspondance exacte, sinon un modèle à trous.
 * `minShare` : part minimale du texte fixe du modèle dans le texte. Les messages et e-mails, entièrement
 * écrits par le code, acceptent tout modèle (0) ; une valeur affichée dans une page peut être une donnée
 * saisie par un utilisateur : elle n'est traduite que si le modèle en couvre au moins la moitié (0,5),
 * pour ne jamais altérer un commentaire ou une description. Les morceaux capturés ne sont traduits
 * que s'ils correspondent exactement à un texte de l'interface.
 */
export function translateText(text: string, code = currentLang().code, minShare = 0): string {
  if (code === SOURCE || !text || !/\p{L}/u.test(text)) return text;
  const lead = text.match(/^\s*/)![0];
  const trail = text.slice(lead.length).match(/\s*$/)![0];
  const core = normalize(text);
  const dict = dictionary(code);
  if (!dict.size) return text;
  const exact = dict.get(core);
  if (exact) return lead + exact + trail;
  for (const p of compiledPatterns()) {
    if (p.literal < core.length * minShare) continue;
    const m = p.re.exec(core);
    if (!m) continue;
    const tr = dict.get(p.key);
    if (!tr) continue;
    return lead + fill(tr, m.slice(1).map((v) => dict.get(normalize(v)) ?? v)) + trail;
  }
  return text;
}

/** Texte de l'interface écrit dans le code : t('Bonjour {0}', nom). */
export const t = (fr: string, ...values: unknown[]): string => fill(lookup(fr) ?? fr, values);

/** Traduit un texte de plusieurs lignes (e-mails), ligne par ligne. */
export const translateLines = (text: string, code: string): string =>
  code === SOURCE ? text : text.split('\n').map((line) => translateText(line, code)).join('\n');

// ---------------------------------------------------------------------------
// Collecte des textes affichés (I18N_COLLECTE=1) pour constituer le catalogue
// ---------------------------------------------------------------------------
export const collecting = process.env.I18N_COLLECTE === '1';
const seenKeys = new Set<string>();
const seenValues = new Set<string>();
let dirty = false;

export function collect(key: string, isValue = false): void {
  if (!collecting) return;
  const k = normalize(key);
  if (!k || !/\p{L}/u.test(k) || k.length > 2000) return;
  const set = isValue ? seenValues : seenKeys;
  if (set.has(k)) return;
  set.add(k);
  dirty = true;
}

if (collecting) {
  const file = path.resolve(import.meta.dirname, '..', '..', 'data', 'i18n-collecte.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const previous = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { keys: string[]; values: string[] }) : { keys: [], values: [] };
  previous.keys.forEach((k) => seenKeys.add(k));
  previous.values.forEach((v) => seenValues.add(v));
  setInterval(() => {
    if (!dirty) return;
    dirty = false;
    writeFileSync(file, JSON.stringify({ keys: [...seenKeys].sort(), values: [...seenValues].sort() }, null, 1));
  }, 2000).unref();
}

/** Traduction active ? (les gabarits html`` prennent alors le chemin de traduction). */
export const translating = (): boolean => collecting || currentLang().code !== SOURCE;
