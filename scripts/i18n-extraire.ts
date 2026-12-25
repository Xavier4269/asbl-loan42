/**
 * Constitue le catalogue des textes à traduire : i18n/catalogue.json (identifiant -> texte français).
 *   npm run i18n:extraire
 *
 * Sources :
 *  1. le code (src/**) : textes des gabarits html``, chaînes et modèles de messages (flash, e-mails, libellés),
 *     les valeurs interpolées devenant {0}, {1}… ;
 *  2. les messages d'erreur des règles SQL (raise exception), les comptes et le type d'adhérent créés par le script SQL ;
 *  3. les textes réellement affichés, collectés en parcourant l'application avec I18N_COLLECTE=1
 *     (data/i18n-collecte.json) : c'est la source la plus exacte pour les gabarits.
 * Les identifiants déjà traduits restent valables tant que le texte français ne change pas.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { keyId, normalize } from '../src/lib/i18n.ts';

const root = path.resolve(import.meta.dirname, '..');
const EXCLUDE = new Set(['src/db/seed.ts', 'src/db/create-admin.ts', 'src/db/migrate.ts', 'src/config.ts', 'src/lib/i18n.ts', 'src/server.ts', 'src/lib/botid.ts']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

// ---------------------------------------------------------------------------
// Analyse lexicale minimale de TypeScript : chaînes, gabarits (avec ${…} imbriqués), commentaires, regex
// ---------------------------------------------------------------------------
type Tpl = { tag: string; chunks: string[]; exprs: string[] };
type Found = { strings: string[]; templates: Tpl[]; explicit: string[] };

const cook = (s: string) => s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gs, (_m, e: string) => {
  if (e.startsWith('u{')) return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
  if (e.startsWith('u') && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
  if (e.startsWith('x') && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
  return ({ n: '\n', t: '\t', r: '\r', '0': '\0' } as Record<string, string>)[e] ?? e;
});

function scan(src: string): Found {
  const out: Found = { strings: [], templates: [], explicit: [] };
  let i = 0;
  let prev = '';
  const regexAllowed = () => !prev || /[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) || /\b(return|typeof|case|in|of|new|delete|void|throw|yield|await)$/.test(prev);

  function skipString(q: string): string {
    let s = '';
    i++;
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') { s += src[i] + src[i + 1]; i += 2; continue; }
      s += src[i++];
    }
    i++;
    return cook(s);
  }
  function skipRegex(): void {
    i++;
    let inClass = false;
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) break;
      else if (c === '\n') break;
      i++;
    }
    i++;
    while (/[a-z]/.test(src[i] ?? '')) i++;
  }
  /** Lit une expression jusqu'à l'accolade fermante correspondante. */
  function expression(): string {
    const start = i;
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '}' && depth === 0) break;
      step();
      if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    return src.slice(start, i);
  }
  function template(tag: string): void {
    const tpl: Tpl = { tag, chunks: [], exprs: [] };
    i++;
    let chunk = '';
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { chunk += c + src[i + 1]; i += 2; continue; }
      if (c === '`') { i++; break; }
      if (c === '$' && src[i + 1] === '{') {
        tpl.chunks.push(cook(chunk));
        chunk = '';
        i += 2;
        tpl.exprs.push(expression().trim());
        i++;
        continue;
      }
      chunk += c;
      i++;
    }
    tpl.chunks.push(cook(chunk));
    out.templates.push(tpl);
  }
  function step(): void {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; return; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; return; }
    if (c === "'" || c === '"') {
      // Premier argument de t('…'), tr('…') (alias de t) ou translateText('…') : toujours au catalogue, même un mot seul (« total »)
      const call = /(?:^|[^\w$.])(?:t|tr|translateText)\(\s*$/.test(src.slice(Math.max(0, i - 20), i));
      const str = skipString(c);
      out.strings.push(str);
      if (call) out.explicit.push(str);
      prev = 'x';
      return;
    }
    if (c === '`') {
      const m = /([A-Za-z_$][\w$]*)\s*$/.exec(src.slice(Math.max(0, i - 40), i));
      template(m && src[i - 1] !== ' ' ? m[1] : '');
      prev = 'x';
      return;
    }
    if (c === '/' && regexAllowed()) { skipRegex(); prev = 'x'; return; }
    if (!/\s/.test(c)) prev = (/[\w$]/.test(c) && /[\w$]$/.test(prev) ? prev : prev.slice(-12)) + c;
    i++;
  }
  while (i < src.length) step();
  return out;
}

// ---------------------------------------------------------------------------
// Sélection des textes de l'interface
// ---------------------------------------------------------------------------
const STOP = new Set(['Vary', 'required', 'multiple', 'INSERT', 'UPDATE', 'DELETE', 'EUR', 'GEO', '2FA', 'IP', 'OK', 'BCE', 'IBAN', 'BIC', 'TVA', 'multipart/form-data', 'query parser', 'trust proxy', 'Envoi des e-mails']);
const hasLetters = (s: string) => /\p{L}{2,}/u.test(s.replace(/\{\d+\}/g, ''));
function texty(s: string): boolean {
  const v = s.trim();
  if (!v || v.length > 1500 || !hasLetters(v)) return false;
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|ORDER|AND|OR|FROM|WHERE|LEFT|JOIN|COALESCE|EXISTS|NOT|CASE)\b/.test(v)) return false;
  if (/^[/.#@]|^https?:|^data:|^[a-z]+:\/\//.test(v)) return false;
  if (/[=;{}<>]|\(\?|\\[dws]/.test(v.replace(/\{\d+\}/g, '').replace(/^< (?=\d)/, ''))) return false; // « < 18 ans » reste un texte
  if (/^[a-z0-9_.-]+$/.test(v)) return false;                       // identifiants, codes, classes CSS
  if (/^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)+$/.test(v) && /-/.test(v)) return false; // listes de classes CSS
  if (/^[A-Z][a-z]+(-[A-Z][a-z]+)+$/.test(v)) return false;          // en-têtes HTTP
  if (/^[A-Z_]{2,}$/.test(v) || /^[A-Z]{2,}[A-Z0-9_]*$/.test(v)) return false;
  if (/^(YYYY|HH24|application\/|image\/|text\/|Europe\/)/.test(v)) return false;
  if (/_/.test(v) && !/\s/.test(v)) return false;
  if (STOP.has(v)) return false;
  // Journaux du serveur (« [portail] … », « [sso] … ») et fragments SQL : jamais affichés aux utilisateurs
  if (/^\[[a-z]+\]|\bRETURNING\b|^: vérifiez [A-Z_]+/.test(v)) return false;
  // Directives CSP, en-têtes HTTP, adresses, clés techniques (« login-ip:{0} », « money-{0} »), chemins
  if (/'(self|none|unsafe-inline)'|no-store|https?:\/\/|@[a-z0-9-]+\.|\$|\bnode:/.test(v)) return false;
  if (/^[a-z]{2}-[A-Z]{2}$|^[A-Z][A-Za-z]*(-[A-Z][a-z]+)+$|^[a-z]+[A-Z]\w*$|^[A-Z]{2}\d+$/.test(v)) return false;
  if (/^\{\d+\}\/|^[\w.-]+[:./-]\{\d+\}|\/\{\d+\}|^[\w-]+:[\w-]/.test(v)) return false;
  if (!/\s/.test(v) && /\//.test(v)) return false;
  // Fragments SQL, listes d'en-têtes, jetons d'authentification
  if (/\b(SELECT|WHERE|ILIKE|COALESCE|ORDER BY|GROUP BY|LIMIT|ESCAPE|IS NULL|NOT NULL|EXISTS|NULLS LAST)\b|@@|\?\)|\bIN \(|\bAS [a-z_]+\b|^\(?[a-z]\.[a-z_]+ /.test(v)) return false;
  if (/^[A-Z][a-z]+(-[A-Z][a-z]+)*(, [A-Z][a-z]+(-[A-Z][a-z]+)*)+$|^Bearer /.test(v)) return false;
  return true;
}

const MARKUP = /^(?:await )?(html`|raw\(|icon\(|badge\(|btn\(|postBtn\(|card\(|field\(|input\(|select\(|textarea\(|checkbox\(|csrf\(|kv\(|stat\(|empty\(|pageHeader\(|pagination\(|colorDot\(|\w+Badge\(|prefillBox\(|regionInput\(|moneyInputField\(|barChart\(|stackedBars\(|donut\(|hbar\(|customInputs\(|memberFields\(|langSelect\(|portalMeta\(|spaceMenu\(|spaceBanner\(|profileMenu\(|flashBox\(|head\(|htmlAttrs|MSGS|nl2br\(|join\()/;
const isMarkup = (e: string) => MARKUP.test(e) || e.includes('html`') || /\.map\(/.test(e) || /(Box|body|content|actions|lead|banner|nav|navHtml|HONEYPOT)$/.test(e);
const TEXT_ATTRS = /^(placeholder|title|aria-label|alt|data-confirm|data-msg-[a-z-]+)$/;

/** Textes d'un gabarit html`` : même automate que lib/html.ts, valeurs classées par heuristique. */
function htmlKeys(t: Tpl, add: (k: string) => void): void {
  let mode: 'text' | 'tag' | 'attr' = /^\s*[\w:-]+=["']/.test(t.chunks[0]) ? 'tag' : 'text';
  let run = '';
  let n = 0;
  let attr = '';
  let quote = '';
  let translatable = false;
  let rawTag = '';
  const flush = () => {
    if (hasLetters(run) && !STOP.has(normalize(run))) add(run);
    run = '';
    n = 0;
  };
  t.chunks.forEach((chunk, ci) => {
    for (let k = 0; k < chunk.length; k++) {
      const c = chunk[k];
      if (rawTag) {
        if (chunk.toLowerCase().startsWith(`</${rawTag}`, k)) { rawTag = ''; mode = 'tag'; }
        continue;
      }
      if (mode === 'text') {
        if (c === '<' && /[a-zA-Z/!]/.test(chunk[k + 1] ?? '')) {
          flush();
          mode = 'tag';
          attr = '';
          const m = /^<([a-z]+)/i.exec(chunk.slice(k));
          if (m && ['textarea', 'script', 'style', 'pre', 'code'].includes(m[1].toLowerCase())) {
            const close = chunk.indexOf('>', k);
            if (close > -1) { rawTag = m[1].toLowerCase(); k = close; }
          }
        } else run += c;
      } else if (mode === 'tag') {
        if (c === '>') { mode = 'text'; attr = ''; }
        else if (c === '"' || c === "'") { quote = c; translatable = TEXT_ATTRS.test(attr); mode = 'attr'; run = ''; n = 0; }
        else if (/\s/.test(c)) attr = '';
        else if (/[\w:-]/.test(c)) attr += c.toLowerCase();
      } else if (c === quote) {
        if (translatable && hasLetters(run)) add(run);
        run = '';
        n = 0;
        mode = 'tag';
        attr = '';
      } else run += c;
    }
    if (ci < t.exprs.length) {
      const e = t.exprs[ci];
      if (mode === 'text' || mode === 'attr') {
        if (isMarkup(e) && mode === 'text') flush();
        else run += `{${n++}}`;
      }
    }
  });
  if (mode === 'text') flush();
}

/** Modèle d'un gabarit simple (message, e-mail) : ligne par ligne, valeurs -> {n}. */
function plainKeys(t: Tpl, add: (k: string) => void): void {
  let whole = '';
  t.chunks.forEach((c, ci) => {
    whole += c;
    if (ci < t.exprs.length) whole += `\u0000${ci}\u0000`;
  });
  if (/<[a-z][^>]*>|<\/[a-z]/i.test(whole)) return; // fragment HTML ou SVG
  for (const line of whole.split('\n')) {
    let n = 0;
    const key = line.replace(/\u0000\d+\u0000/g, () => `{${n++}}`);
    if (texty(key)) add(key);
  }
}

// ---------------------------------------------------------------------------
// Assemblage
// ---------------------------------------------------------------------------
const keys = new Set<string>();
const literals = new Set<string>();
/** Jamais affiché comme texte : chemins, motifs, listes de colonnes SQL, classes CSS, IBAN d'exemple, mois abrégés du code. */
const JUNK = /^(\{\d+\})?\/[a-z]|^\[[\w-]+\]\+$|^[a-z_]+(, [a-z_]+){3,},?\)?$|^[a-z-]+\{\d+\}$|^[A-Z]{3}\{\d+\}$|^User-agent:|^frame-ancestors |^[A-Z]{2}\d{2}( \d{4}){3}$|^(janv|févr|avr|juil|sept|oct|nov|déc|août)\.?$/;
const add = (k: string) => {
  const v = normalize(k);
  if (v && hasLetters(v) && v.length <= 2000 && !JUNK.test(v)) keys.add(v);
};

for (const file of files(path.join(root, 'src'))) {
  const rel = path.relative(root, file).replace(/\\/g, '/');
  if (EXCLUDE.has(rel)) continue;
  const found = scan(readFileSync(file, 'utf8'));
  for (const s of found.explicit) add(s);
  for (const s of found.strings) {
    literals.add(normalize(s));
    if (texty(s)) add(s);
  }
  for (const t of found.templates) {
    if (t.tag === 'html') htmlKeys(t, add);
    else if (!t.tag) {
      if (t.exprs.length === 0) literals.add(normalize(t.chunks[0]));
      plainKeys(t, add);
    }
  }
}

// Règles SQL : messages d'erreur, comptes et type d'adhérent créés par le script
for (const f of readdirSync(path.join(root, 'supabase', 'migrations')).filter((x) => x.endsWith('.sql'))) {
  const sql = readFileSync(path.join(root, 'supabase', 'migrations', f), 'utf8');
  for (const m of sql.matchAll(/raise exception '((?:[^']|'')*)'/g)) {
    if (/Supabase/.test(m[1])) continue; // garde-fou d'installation, jamais affiché aux utilisateurs
    let n = 0;
    add(m[1].replace(/''/g, "'").replace(/%%/g, '\u0001').replace(/%/g, () => `{${n++}}`).replace(/\u0001/g, '%'));
  }
  // Données de départ affichées telles quelles tant que l'association ne les a pas renommées
  const starter = (t: string) => { const v = t.replace(/''/g, "'"); add(v); literals.add(v); };
  for (const m of sql.matchAll(/\('((?:[^']|'')+)', '(?:bank|cash|online)'\)/g)) starter(m[1]);
  for (const m of sql.matchAll(/insert into member_types \(label, description, amount_cents, duration_months\)\s*select '((?:[^']|'')+)', '((?:[^']|'')+)'/g)) { starter(m[1]); starter(m[2]); }
}

// Textes réellement affichés (parcours avec I18N_COLLECTE=1)
const collected = path.join(root, 'data', 'i18n-collecte.json');
let runtime = 0;
if (existsSync(collected)) {
  const c = JSON.parse(readFileSync(collected, 'utf8')) as { keys: string[]; values: string[] };
  for (const k of c.keys) { if (STOP.has(k)) continue; if (!keys.has(k)) runtime++; add(k); }
  // Valeurs seules : uniquement celles qui sont des textes du code (jamais les données saisies)
  for (const v of c.values) if (literals.has(v) && texty(v)) add(v);
}

const outDir = path.join(root, 'i18n');
mkdirSync(outDir, { recursive: true });
const catalogue: Record<string, string> = {};
for (const k of [...keys].sort((a, b) => a.localeCompare(b, 'fr'))) {
  const id = keyId(k);
  if (catalogue[id] && catalogue[id] !== k) throw new Error(`Collision d'identifiant : « ${k} » / « ${catalogue[id]} »`);
  catalogue[id] = k;
}
writeFileSync(path.join(outDir, 'catalogue.json'), JSON.stringify(catalogue, null, 1) + '\n');
const chars = Object.values(catalogue).reduce((a, k) => a + k.length, 0);
console.log(`Catalogue : ${Object.keys(catalogue).length} textes (${chars} caractères), dont ${runtime} vus seulement à l'affichage.`);

// État des dictionnaires existants
for (const f of readdirSync(outDir).filter((x) => /^[a-z]{2,3}(-[A-Z]{2})?\.json$/.test(x))) {
  const d = JSON.parse(readFileSync(path.join(outDir, f), 'utf8')) as Record<string, string>;
  const done = Object.keys(catalogue).filter((id) => d[id]).length;
  console.log(`  ${f.padEnd(10)} ${done}/${Object.keys(catalogue).length} traduits`);
}
