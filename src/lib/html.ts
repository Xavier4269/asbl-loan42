import { collect, lookup, translateText, translating } from './i18n.ts';

/**
 * Gabarits HTML sûrs par défaut : toute valeur interpolée est échappée,
 * sauf si elle est explicitement marquée comme SafeHtml (via html`` ou raw()).
 * Dans une autre langue que le français, les textes du gabarit sont traduits (voir lib/i18n.ts).
 */
export class SafeHtml {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"'`]/g, (c) => ESC[c]);
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#96': '`', nbsp: ' ' };
const decode = (s: string): string => s.replace(/&(amp|lt|gt|quot|#39|#96|nbsp);/g, (_m, e) => ENT[e]);

function render(value: unknown): string {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(value);
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  if (translating()) return new SafeHtml(translated(strings, values));
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new SafeHtml(out);
}

/** À n'utiliser que pour du contenu de confiance (SVG générés, etc.). */
export const raw = (value: string): SafeHtml => new SafeHtml(value);

export const join = (items: unknown[], sep = ''): SafeHtml => new SafeHtml(items.map(render).join(render(sep)));

/** Texte multi-ligne -> paragraphes échappés. */
export function nl2br(text: string | null | undefined): SafeHtml {
  if (!text) return new SafeHtml('');
  return new SafeHtml(escapeHtml(text).replace(/\r?\n/g, '<br>'));
}

/** Couleur sûre pour un attribut style (#rrggbb uniquement). */
export function safeColor(value: string | null | undefined, fallback = '#64748b'): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

// ---------------------------------------------------------------------------
// Traduction des gabarits
// ---------------------------------------------------------------------------
/** Attributs dont la valeur est un texte lisible (bulles, champs, confirmations, messages du script). */
const TEXT_ATTRS = /^(placeholder|title|aria-label|alt|data-confirm|data-msg-[a-z-]+)$/;
/** Éléments dont le contenu n'est jamais traduit (saisies et codes). */
const RAW_TAGS = new Set(['textarea', 'script', 'style', 'pre', 'code']);

type Part = { s: string } | { v: string; safe?: boolean };

/** Traduit une suite « texte fixe + valeurs » d'un nœud texte ou d'un attribut. */
function translateRun(parts: Part[]): string {
  if (!parts.length) return '';
  let key = '';
  const vals: { v: string; safe?: boolean }[] = [];
  for (const p of parts) {
    if ('s' in p) key += decode(p.s);
    else {
      key += `{${vals.length}}`;
      vals.push(p);
    }
  }
  // Valeurs : texte connu du dictionnaire ou modèle à trous (« 2 invitée(s) ») ; les données saisies restent telles quelles
  const valueOut = (p: { v: string; safe?: boolean }) => (p.safe ? p.v : escapeHtml(translateText(p.v, undefined, 0.5)));
  const original = () => parts.map((p) => ('s' in p ? p.s : valueOut(p))).join('');
  const core = key.replace(/\s+/g, ' ').trim();
  if (!core) return original();
  const hasText = /\p{L}/u.test(core.replace(/\{\d+\}/g, ''));
  if (hasText) {
    collect(core);
    const tr = lookup(core);
    if (!tr) return original();
    const lead = key.match(/^\s*/)![0];
    const trail = key.slice(lead.length).match(/\s*$/)![0];
    return escapeHtml(lead) + escapeHtml(tr).replace(/\{(\d+)\}/g, (_m, n) => (vals[Number(n)] ? valueOut(vals[Number(n)]) : '')) + escapeHtml(trail);
  }
  // Valeur seule (libellé passé en paramètre, message…) : texte connu du dictionnaire, ou modèle à trous
  if (vals.length === 1 && core === '{0}' && !vals[0].safe) {
    collect(vals[0].v, true);
    return parts.map((p) => ('s' in p ? p.s : escapeHtml(translateText(p.v, undefined, 0.5)))).join('');
  }
  return original();
}

/**
 * Rendu d'un gabarit en traduisant ses textes : un petit automate suit le contexte (texte,
 * balise, valeur d'attribut, contenu brut) pour ne traduire que le texte lisible.
 */
function translated(strings: TemplateStringsArray, values: unknown[]): string {
  let out = '';
  // Fragment d'attributs (ex. html`title="${x}"`) : on commence « dans une balise »
  let mode: 'text' | 'tag' | 'attr' | 'raw' = /^\s*[\w:-]+=["']/.test(strings[0]) ? 'tag' : 'text';
  let run: Part[] = [];
  let tagName = '';
  let readingName = false;
  let attrName = '';
  let quote = '';
  let translatable = false;
  let rawClose = '';

  const pushStatic = (s: string) => {
    if (!s) return;
    const last = run[run.length - 1];
    if (last && 's' in last) last.s += s;
    else run.push({ s });
  };

  for (let i = 0; i < strings.length; i++) {
    const s = strings[i];
    let k = 0;
    while (k < s.length) {
      if (mode === 'text') {
        const lt = s.indexOf('<', k);
        const end = lt === -1 ? s.length : lt;
        pushStatic(s.slice(k, end));
        k = end;
        if (lt !== -1) {
          if (/[a-zA-Z/!]/.test(s[lt + 1] ?? '')) {
            out += translateRun(run);
            run = [];
            mode = 'tag';
            tagName = '';
            readingName = true;
            attrName = '';
            out += '<';
          } else pushStatic('<');
          k = lt + 1;
        }
      } else if (mode === 'raw') {
        const close = s.toLowerCase().indexOf(rawClose, k);
        if (close === -1) {
          out += s.slice(k);
          k = s.length;
        } else {
          out += s.slice(k, close + 1);
          k = close + 1;
          mode = 'tag';
          tagName = '';
          readingName = true;
        }
      } else if (mode === 'tag') {
        const c = s[k++];
        out += c;
        if (readingName) {
          if (/[\w/!-]/.test(c)) {
            tagName += c.toLowerCase();
            continue;
          }
          readingName = false;
        }
        if (c === '>') {
          const name = tagName.replace(/^\//, '');
          if (!tagName.startsWith('/') && RAW_TAGS.has(name)) {
            mode = 'raw';
            rawClose = `</${name}`;
          } else mode = 'text';
          attrName = '';
        } else if (c === '"' || c === "'") {
          quote = c;
          translatable = TEXT_ATTRS.test(attrName);
          mode = 'attr';
          run = [];
        } else if (/\s/.test(c)) {
          attrName = '';
        } else if (/[\w:-]/.test(c)) {
          attrName += c.toLowerCase();
        } else if (c !== '=') {
          attrName = '';
        }
      } else {
        // Valeur d'attribut entre guillemets
        const q = s.indexOf(quote, k);
        const end = q === -1 ? s.length : q;
        pushStatic(s.slice(k, end));
        k = end;
        if (q !== -1) {
          out += translatable ? translateRun(run) : run.map((p) => ('s' in p ? p.s : p.safe ? p.v : escapeHtml(p.v))).join('');
          run = [];
          out += quote;
          k = q + 1;
          mode = 'tag';
          attrName = '';
        }
      }
    }
    if (i >= values.length) break;
    const v = values[i];
    if (v === null || v === undefined || v === false) continue;
    const isMarkup = v instanceof SafeHtml || Array.isArray(v);
    if (mode === 'text') {
      if (isMarkup) {
        out += translateRun(run);
        run = [];
        out += render(v);
      } else run.push({ v: String(v) });
    } else if (mode === 'attr') {
      run.push(isMarkup ? { v: render(v), safe: true } : { v: String(v) });
    } else {
      out += render(v);
    }
  }
  if (mode === 'text') out += translateRun(run);
  else if (mode === 'attr') out += run.map((p) => ('s' in p ? p.s : p.safe ? p.v : escapeHtml(p.v))).join('');
  return out;
}
