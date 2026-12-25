/**
 * Traduction automatique des textes manquants avec l'API Claude (Anthropic).
 *
 *   npm run i18n:traduire -- ru ja ko        langues choisies (codes de src/lib/i18n.ts)
 *   npm run i18n:traduire -- tout            toutes les langues reconnues
 *   npm run i18n:traduire -- ru --essai      20 textes, affichés sans être enregistrés
 *
 * Identifiants : ANTHROPIC_API_KEY, ou un profil enregistré par `ant auth login`.
 * Seul le catalogue des textes de l'interface (i18n/catalogue.json) est envoyé : jamais de données
 * d'adhérents, de dons ou d'utilisateurs. Seuls les textes encore non traduits sont demandés ; le
 * dictionnaire est enregistré après chaque lot (une interruption ne perd rien, relancer reprend).
 * Chaque traduction passe le même contrôle que l'import manuel ({0}, %n, balises). Pour une langue
 * à fort enjeu, faites relire : `npm run i18n:fichiers -- exporter relecture <code>`.
 */
import Anthropic from '@anthropic-ai/sdk';
import { LANGUAGES, SOURCE } from '../src/lib/i18n.ts';
import { checkTranslation, readCatalogue, readDictionary, writeDictionary } from './i18n-commun.ts';

const MODEL = process.env.I18N_MODELE ?? 'claude-opus-5-5';
const BATCH = 150;

const args = process.argv.slice(2);
const trial = args.includes('--essai');
const wanted = args.filter((a) => !a.startsWith('--'));
const codes = wanted.includes('tout') ? LANGUAGES.map((l) => l.code).filter((c) => c !== SOURCE) : wanted;
if (!codes.length) {
  console.error(`Usage : npm run i18n:traduire -- <code…|tout> [--essai]\nCodes : ${LANGUAGES.map((l) => l.code).join(' ')}`);
  process.exit(1);
}
for (const code of codes) {
  if (code === SOURCE || !LANGUAGES.some((l) => l.code === code)) throw new Error(`Langue inconnue : ${code}`);
}

const SYSTEM = `Tu traduis l'interface de Socius, une application de gestion d'association (ASBL belge) : adhérents et cotisations, dons et reçus fiscaux, événements et inscriptions, factures et dépenses, trésorerie, e-mailings, espace membre en ligne, formulaire public d'adhésion et de don.

Règles :
- Traduis chaque ligne « numéro|texte français » et réponds uniquement par des lignes « numéro|traduction », dans le même ordre, une par texte, sans commentaire ni bloc de code.
- Style d'interface professionnel, concis, registre formel (vouvoiement ou équivalent poli de la langue). Garde la ponctuation finale (point, deux-points, points de suspension) et la casse du début.
- Conserve à l'identique : {0}, {1}… (déplace-les si la grammaire l'exige), %n, les sigles et noms propres (Socius, UN, ASBL, AISBL, BCE, TVA, IBAN, BIC, Bancontact, Stripe, SEPA, Supabase, Vercel, SMTP, JSON, CSV, PDF, RGPD, PORTAL_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY), les références comme ADH-0001, FA-2026-0001 ou DON-2026-0001, les communications structurées +++000/0000/00000+++ et les chemins comme /connexion ou /adhesion.
- Remplace les guillemets « » par ceux de la langue cible.
- Un texte peut être un fragment de phrase (il commence ou finit au milieu d'une phrase) : traduis-le comme fragment, sans le compléter.
- Vocabulaire : adhérent / membre = member ; adhésion = membership ; cotisation = membership fee (subscription) ; type d'adhérent = membership type ; registre des membres = register of members ; don = donation ; donateur = donor ; reçu fiscal = tax receipt ; promesse de don = pledge ; trésorerie = treasury ; caisse = cash box ; virement = bank transfer ; domiciliation = direct debit ; communication structurée = structured payment reference (Belgian) ; paiement attendu = expected payment ; facture = invoice ; note de crédit = credit note ; dépense = expense ; inventaire = inventory ; e-mailing = mailing ; espace membre = member area ; espace gestion = management area ; assemblée générale = general meeting ; personne morale = legal entity ; HTVA = excluding VAT. Utilise les termes consacrés de la vie associative dans la langue cible.
- Une ligne « numéro|en: … » éventuelle donne la traduction anglaise de référence du texte qui précède : sers-t'en pour lever les ambiguïtés, mais traduis depuis le français.`;

const client = new Anthropic();
const catalogue = readCatalogue();
const english = readDictionary('en');

async function translateBatch(langName: string, items: { n: number; fr: string; en?: string }[]): Promise<Map<number, string>> {
  const lines = items.flatMap((it) => [`${it.n}|${it.fr}`, ...(it.en ? [`${it.n}|en: ${it.en}`] : [])]);
  const message = await client.beta.messages
    .stream({
      model: MODEL,
      max_tokens: 64000,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      messages: [{ role: 'user', content: `Langue cible : ${langName}\n\n${lines.join('\n')}` }],
    })
    .finalMessage();
  if (message.stop_reason === 'refusal') throw new Error(`Requête refusée par le modèle (${message.stop_details?.category ?? 'sans catégorie'})`);
  if (message.stop_reason === 'max_tokens') throw new Error('Réponse tronquée (max_tokens) : réduisez BATCH');
  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  const out = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+)\|(.*)$/.exec(line.trim());
    if (m && !m[2].startsWith('en: ')) out.set(Number(m[1]), m[2].trim());
  }
  return out;
}

const ids = Object.keys(catalogue);
for (const code of codes) {
  const lang = LANGUAGES.find((l) => l.code === code)!;
  const dict = readDictionary(code);
  let todo = ids.map((id, i) => ({ id, n: i + 1 })).filter(({ id }) => !dict[id]);
  if (trial) todo = todo.slice(0, 20);
  if (!todo.length) {
    console.log(`${code} : déjà complet`);
    continue;
  }
  console.log(`${code} (${lang.name}) : ${todo.length} texte(s) à traduire avec ${MODEL}`);
  const rejected: string[] = [];
  for (let i = 0; i < todo.length; i += BATCH) {
    const chunk = todo.slice(i, i + BATCH);
    const result = await translateBatch(`${lang.name} (${lang.intl})`, chunk.map(({ id, n }) => ({ n, fr: catalogue[id], en: code === 'en' ? undefined : english[id] })));
    for (const { id, n } of chunk) {
      const tr = result.get(n);
      const err = tr === undefined ? 'absente' : checkTranslation(catalogue[id], tr);
      if (err) rejected.push(`${n} (${err}) : ${catalogue[id].slice(0, 60)}`);
      else if (trial) console.log(`  ${catalogue[id]}\n  → ${tr}`);
      else dict[id] = tr!;
    }
    if (!trial) {
      const done = writeDictionary(code, dict, catalogue);
      console.log(`  lot ${i / BATCH + 1} : ${done}/${ids.length} textes traduits`);
    }
  }
  if (rejected.length) console.log(`  ${rejected.length} rejetée(s) (restent en français, relancer pour réessayer) :\n  ${rejected.slice(0, 20).join('\n  ')}`);
}
if (!trial) console.log('Redémarrez le serveur pour que les nouvelles langues apparaissent dans la liste.');
