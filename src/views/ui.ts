import type { Request } from 'express';
import { html, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { eur, num, pct } from '../lib/format.ts';
import { t, translateText } from '../lib/i18n.ts';

// ---------------------------------------------------------------------------
// Icônes (traits 24x24)
// ---------------------------------------------------------------------------
const ICONS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  idcard: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.5-1.5 1.7-2.2 3-2.2s2.5.7 3 2.2M15 10h3M15 13h3"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  heart: '<path d="M12 20s-7-4.4-9-9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c-2 4.6-9 9-9 9z"/>',
  calendar: '<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  invoice: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
  receipt: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  bank: '<path d="M3 10 12 4l9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  box: '<path d="m3 7.5 9-4.5 9 4.5v9L12 21l-9-4.5z"/><path d="m3 7.5 9 4.5 9-4.5M12 12v9"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
  inbox: '<path d="M3 13h5l1.5 3h5L16 13h5"/><path d="M5.5 5h13L21 13v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
  upload: '<path d="M12 16V5M7 10l5-5 5 5M4 20h16"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  printer: '<path d="M7 9V3h10v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
  card: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M2.5 10h19M6 15h4"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>',
  tag: '<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
};

export const icon = (name: string, cls = 'icon'): SafeHtml =>
  raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ''}</svg>`);

// ---------------------------------------------------------------------------
// Briques de mise en page
// ---------------------------------------------------------------------------
/**
 * Propose de remplir le formulaire avec des coordonnées déjà connues (portail, fiche membre).
 * Rien n'est écrit dans les champs tant que la personne ne clique pas (voir data-prefill dans app.js).
 */
export function prefillBox(text: string, label: string, data: Record<string, string | null | undefined>): SafeHtml {
  const values = Object.fromEntries(Object.entries(data).filter(([, v]) => typeof v === 'string' && v.trim() !== ''));
  return html`<div class="prefill">
    <p>${text}</p>
    <button class="btn btn-secondary btn-sm" type="button" data-prefill="${JSON.stringify(values)}">${icon('download')}${label}</button>
    <span class="prefill-status" role="status" aria-live="polite"></span>
  </div>`;
}

export function pageHeader(title: string, opts: { subtitle?: unknown; actions?: unknown; crumbs?: [string, string][] } = {}): SafeHtml {
  return html`<div class="page-head">
    <div>
      ${opts.crumbs ? html`<nav class="crumbs">${opts.crumbs.map(([label, href]) => html`<a href="${href}">${label}</a><span>/</span>`)}</nav>` : ''}
      <h1>${title}</h1>
      ${opts.subtitle ? html`<p class="muted">${opts.subtitle}</p>` : ''}
    </div>
    ${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}
  </div>`;
}

export function card(title: unknown, body: unknown, opts: { actions?: unknown; flush?: boolean; cls?: string } = {}): SafeHtml {
  return html`<section class="card ${opts.cls ?? ''}">
    ${title ? html`<header class="card-head"><h2>${title}</h2>${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}</header>` : ''}
    <div class="${opts.flush ? 'card-flush' : 'card-body'}">${body}</div>
  </section>`;
}

export type Tone = 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'violet';
export const badge = (text: string, tone: Tone = 'gray'): SafeHtml => html`<span class="badge badge-${tone}">${text}</span>`;

export const colorDot = (color: string | null | undefined, text: string): SafeHtml =>
  html`<span class="dot-label"><i class="dot" style="background:${safeColor(color)}"></i>${text}</span>`;

export function stat(label: string, value: string, opts: { hint?: unknown; href?: string; tone?: Tone } = {}): SafeHtml {
  const inner = html`<span class="stat-label">${label}</span><strong class="stat-value ${opts.tone ? `tone-${opts.tone}` : ''}">${value}</strong>${opts.hint ? html`<span class="stat-hint">${opts.hint}</span>` : ''}`;
  return opts.href ? html`<a class="stat" href="${opts.href}">${inner}</a>` : html`<div class="stat">${inner}</div>`;
}

export function empty(title: string, text: string, action?: unknown): SafeHtml {
  return html`<div class="empty">${icon('inbox', 'empty-icon')}<h3>${title}</h3><p>${text}</p>${action ?? ''}</div>`;
}

export function btn(label: string, href: string, opts: { tone?: 'primary' | 'secondary' | 'ghost' | 'danger'; icon?: string; target?: string } = {}): SafeHtml {
  return html`<a class="btn btn-${opts.tone ?? 'secondary'}" href="${href}" ${opts.target ? raw(`target="${opts.target}" rel="noopener"`) : ''}>${opts.icon ? icon(opts.icon) : ''}${label}</a>`;
}

/** Bouton qui soumet un petit formulaire POST protégé par CSRF. */
export function postBtn(req: Request, action: string, label: string, opts: { tone?: 'primary' | 'secondary' | 'ghost' | 'danger'; icon?: string; confirm?: string; fields?: Record<string, string | number> } = {}): SafeHtml {
  return html`<form method="post" action="${action}" class="inline" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>
    ${csrf(req)}
    ${Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
    <button class="btn btn-${opts.tone ?? 'secondary'}" type="submit">${opts.icon ? icon(opts.icon) : ''}${label}</button>
  </form>`;
}

export const csrf = (req: Request): SafeHtml => html`<input type="hidden" name="_csrf" value="${req.csrfToken}">`;

// ---------------------------------------------------------------------------
// Champs de formulaire
// ---------------------------------------------------------------------------
type FieldOpts = { hint?: unknown; error?: string; required?: boolean; cls?: string };

export function field(label: string, control: unknown, opts: FieldOpts = {}): SafeHtml {
  return html`<label class="field ${opts.cls ?? ''} ${opts.error ? 'has-error' : ''}">
    <span class="field-label">${label}${opts.required ? html`<em aria-hidden="true">*</em>` : ''}</span>
    ${control}
    ${opts.error ? html`<span class="field-error">${opts.error}</span>` : opts.hint ? html`<span class="field-hint">${opts.hint}</span>` : ''}
  </label>`;
}

type InputAttrs = { type?: string; placeholder?: string; required?: boolean; min?: string | number; max?: string | number; step?: string; autocomplete?: string; maxlength?: number; pattern?: string; inputmode?: string; readonly?: boolean; autofocus?: boolean; list?: string };

export function input(name: string, value: unknown, a: InputAttrs = {}): SafeHtml {
  return html`<input name="${name}" id="f-${name}" type="${a.type ?? 'text'}" value="${value ?? ''}"
    ${a.placeholder ? html`placeholder="${a.placeholder}"` : ''} ${a.required ? raw('required') : ''}
    ${a.min !== undefined ? html`min="${a.min}"` : ''} ${a.max !== undefined ? html`max="${a.max}"` : ''}
    ${a.step ? html`step="${a.step}"` : ''} ${a.autocomplete ? html`autocomplete="${a.autocomplete}"` : ''}
    ${html`maxlength="${a.maxlength ?? 200}"`} ${a.pattern ? html`pattern="${a.pattern}"` : ''}
    ${a.inputmode ? html`inputmode="${a.inputmode}"` : ''} ${a.readonly ? raw('readonly') : ''} ${a.autofocus ? raw('autofocus') : ''}
    ${a.list ? html`list="${a.list}"` : ''}>`;
}

export const textarea = (name: string, value: unknown, rows = 4, maxlength = 5000): SafeHtml =>
  html`<textarea name="${name}" id="f-${name}" rows="${rows}" maxlength="${maxlength}">${value ?? ''}</textarea>`;

export function select(name: string, options: [string | number, string][], selected: unknown, opts: { empty?: string; required?: boolean; autosubmit?: boolean; multiple?: boolean } = {}): SafeHtml {
  const sel = Array.isArray(selected) ? selected.map(String) : [String(selected ?? '')];
  return html`<select name="${name}" id="f-${name}" ${opts.required ? raw('required') : ''} ${opts.autosubmit ? raw('data-autosubmit') : ''} ${opts.multiple ? raw('multiple') : ''}>
    ${opts.empty !== undefined ? html`<option value="">${opts.empty}</option>` : ''}
    ${options.map(([v, l]) => html`<option value="${v}" ${sel.includes(String(v)) ? raw('selected') : ''}>${l}</option>`)}
  </select>`;
}

/** Région (facultative) : saisie libre, les trois régions belges sont proposées. */
export const regionInput = (name: string, value: unknown): SafeHtml =>
  html`${input(name, value, { autocomplete: 'address-level1', maxlength: 100, list: 'regions-be' })}<datalist id="regions-be"><option value="Bruxelles-Capitale"></option><option value="Wallonie"></option><option value="Flandre"></option></datalist>`;

export const checkbox = (name: string, checked: unknown, label: unknown, hint?: unknown): SafeHtml =>
  html`<label class="check"><input type="checkbox" name="${name}" value="1" ${checked ? raw('checked') : ''}><span><span>${label}</span>${hint ? html`<small>${hint}</small>` : ''}</span></label>`;

export const moneyInputField = (name: string, value: string, required = false): SafeHtml =>
  html`<div class="input-affix">${input(name, value, { inputmode: 'decimal', placeholder: '0,00', required, pattern: '-?[0-9 .]*([,.][0-9]{1,2})?' })}<span>€</span></div>`;

// ---------------------------------------------------------------------------
// Tableaux & pagination
// ---------------------------------------------------------------------------
export function pagination(req: Request, page: number, total: number, perPage: number): SafeHtml {
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (pages <= 1) return html`<div class="pager"><span class="muted">${total > 1 ? html`${num(total)} résultats` : html`${num(total)} résultat`}</span></div>`;
  const link = (p: number) => {
    const u = new URLSearchParams(req.query as Record<string, string>);
    u.set('page', String(p));
    return `?${u.toString()}`;
  };
  return html`<div class="pager">
    <span class="muted">${num(total)} résultats · page ${page} / ${pages}</span>
    <span class="pager-links">
      ${page > 1 ? html`<a class="btn btn-secondary btn-sm" href="${link(page - 1)}">Précédent</a>` : ''}
      ${page < pages ? html`<a class="btn btn-secondary btn-sm" href="${link(page + 1)}">Suivant</a>` : ''}
    </span>
  </div>`;
}

export const pageParam = (req: Request): number => Math.max(1, Math.min(10_000, Number(req.query.page) || 1));

// ---------------------------------------------------------------------------
// Graphiques SVG (rendus côté serveur, sans JavaScript)
// ---------------------------------------------------------------------------
/** Libellé d'un graphique : traduit s'il vient de l'interface (statut, catégorie), jamais une donnée saisie. */
const label = (v: string): string => translateText(v, undefined, 0.5);

export const CHART_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316', '#64748b'];

export function barChart(data: { label: string; value: number }[], opts: { money?: boolean; height?: number; color?: string } = {}): SafeHtml {
  const h = opts.height ?? 200;
  const w = 640;
  const padL = 8, padB = 26, padT = 18;
  const max = Math.max(1, ...data.map((d) => d.value));
  const bw = (w - padL * 2) / Math.max(1, data.length);
  const fmt = (v: number) => (opts.money ? eur(v).replace(/,00\s?€/, ' €') : num(v));
  const bars = data.map((d, i) => {
    const bh = ((h - padB - padT) * d.value) / max;
    const x = padL + i * bw + bw * 0.18;
    const y = h - padB - bh;
    return `<g><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(bw * 0.64).toFixed(1)}" height="${Math.max(bh, d.value ? 1 : 0).toFixed(1)}" rx="3" fill="${opts.color ?? '#4f46e5'}"><title>${escapeSvg(label(d.label))} : ${escapeSvg(fmt(d.value))}</title></rect>
      ${d.value ? `<text x="${(x + bw * 0.32).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" class="chart-val">${escapeSvg(fmt(d.value))}</text>` : ''}
      <text x="${(x + bw * 0.32).toFixed(1)}" y="${h - 8}" text-anchor="middle" class="chart-lbl">${escapeSvg(label(d.label))}</text></g>`;
  });
  return raw(`<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" preserveAspectRatio="xMidYMid meet"><line x1="0" x2="${w}" y1="${h - padB}" y2="${h - padB}" class="chart-axis"/>${bars.join('')}</svg>`);
}

export function stackedBars(labels: string[], series: { name: string; color: string; values: number[] }[], opts: { money?: boolean } = {}): SafeHtml {
  const h = 220, w = 640, padB = 26, padT = 10, padL = 8;
  const totals = labels.map((_, i) => series.reduce((s, se) => s + (se.values[i] || 0), 0));
  const max = Math.max(1, ...totals);
  const bw = (w - padL * 2) / Math.max(1, labels.length);
  const fmt = (v: number) => (opts.money ? eur(v) : num(v));
  const every = Math.ceil(labels.length / 12);
  let out = '';
  labels.forEach((lbl, i) => {
    let y = h - padB;
    const x = padL + i * bw + bw * 0.2;
    for (const se of series) {
      const v = se.values[i] || 0;
      if (!v) continue;
      const bh = ((h - padB - padT) * v) / max;
      y -= bh;
      out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(bw * 0.6).toFixed(1)}" height="${bh.toFixed(1)}" fill="${safeColor(se.color)}"><title>${escapeSvg(label(lbl))} — ${escapeSvg(label(se.name))} : ${escapeSvg(fmt(v))}</title></rect>`;
    }
    if ((labels.length - 1 - i) % every === 0) out += `<text x="${(x + bw * 0.3).toFixed(1)}" y="${h - 8}" text-anchor="middle" class="chart-lbl">${escapeSvg(label(lbl))}</text>`;
  });
  const legend = series.map((s) => `<span class="legend-item"><i class="dot" style="background:${safeColor(s.color)}"></i>${escapeSvg(label(s.name))}</span>`).join('');
  return raw(`<svg class="chart" viewBox="0 0 ${w} ${h}" role="img"><line x1="0" x2="${w}" y1="${h - padB}" y2="${h - padB}" class="chart-axis"/>${out}</svg><div class="legend">${legend}</div>`);
}

export function donut(data: { label: string; value: number; color?: string }[], opts: { money?: boolean; center?: string } = {}): SafeHtml {
  const total = data.reduce((s, d) => s + d.value, 0);
  const r = 60, c = 2 * Math.PI * r;
  let offset = 0;
  const segs = data.map((d, i) => {
    const len = total ? (d.value / total) * c : 0;
    const color = safeColor(d.color, CHART_COLORS[i % CHART_COLORS.length]);
    const s = `<circle r="${r}" cx="80" cy="80" fill="none" stroke="${color}" stroke-width="22" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 80 80)"><title>${escapeSvg(label(d.label))} : ${d.value}</title></circle>`;
    offset += len;
    return s;
  });
  const legend = data
    .map((d, i) => `<li><i class="dot" style="background:${safeColor(d.color, CHART_COLORS[i % CHART_COLORS.length])}"></i><span>${escapeSvg(label(d.label))}</span><b>${escapeSvg(opts.money ? eur(d.value) : num(d.value))}</b><small>${pct(total ? (d.value / total) * 100 : 0)}</small></li>`)
    .join('');
  return raw(`<div class="donut"><svg viewBox="0 0 160 160" width="160" height="160" role="img"><circle r="${r}" cx="80" cy="80" fill="none" stroke="var(--line)" stroke-width="22"/>${segs.join('')}<text x="80" y="78" text-anchor="middle" class="donut-total">${escapeSvg(opts.center ?? (opts.money ? eur(total) : num(total)))}</text><text x="80" y="96" text-anchor="middle" class="donut-sub">${escapeSvg(t('total'))}</text></svg><ul class="donut-legend">${legend || `<li class="muted">${escapeSvg(t('Aucune donnée'))}</li>`}</ul></div>`);
}

export function hbar(items: { label: string; value: number }[], opts: { money?: boolean } = {}): SafeHtml {
  const max = Math.max(1, ...items.map((i) => i.value));
  return html`<ul class="hbars">${items.map(
    (i) => html`<li><span class="hbar-label">${i.label}</span><span class="hbar-track"><span class="hbar-fill" style="width:${((i.value / max) * 100).toFixed(1)}%"></span></span><b>${opts.money ? eur(i.value) : num(i.value)}</b></li>`,
  )}</ul>`;
}

function escapeSvg(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
}

// ---------------------------------------------------------------------------
// Libellés de statuts
// ---------------------------------------------------------------------------
export const MEMBER_STATUS: Record<string, [string, Tone]> = {
  draft: ['À valider', 'amber'],
  active: ['Validé', 'green'],
  resigned: ['Résilié', 'gray'],
  excluded: ['Exclu', 'red'],
};

export const PAYMENT_METHODS: Record<string, string> = {
  transfer: 'Virement',
  cash: 'Espèces',
  bancontact: 'Bancontact',
  card: 'Carte bancaire',
  stripe: 'Paiement en ligne',
  cheque: 'Chèque',
  direct_debit: 'Domiciliation',
  other: 'Autre',
};

export const PAYMENT_CATEGORIES: Record<string, string> = {
  subscription: 'Cotisation',
  donation: 'Don',
  event: 'Événement',
  invoice: 'Facture',
  expense: 'Dépense',
  other: 'Autre',
};

export const statusBadge = (map: Record<string, [string, Tone]>, key: string): SafeHtml => {
  const [label, tone] = map[key] ?? [key, 'gray'];
  return badge(label, tone);
};
