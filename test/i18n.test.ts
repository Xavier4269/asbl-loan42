import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

process.env.DATA_DIR = `./data-test-${process.pid}`;
process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test';

const i18n = await import('../src/lib/i18n.ts');
const { html } = await import('../src/lib/html.ts');
const fmt = await import('../src/lib/format.ts');
const { checkTranslation, readCatalogue, readDictionary } = await import('../scripts/i18n-commun.ts');

const codes = readdirSync(new URL('../i18n/', import.meta.url)).filter((f) => /^[a-z]{2,3}(-[A-Z]{2})?\.json$/.test(f) && f !== 'catalogue.json').map((f) => f.slice(0, -5));

test('les langues de gestion-construction sont toutes proposées', () => {
  assert.deepEqual(i18n.availableLanguages().map((l) => l.code).sort(), ['ar', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pt', 'zh']);
});

test('chaque dictionnaire correspond à une langue reconnue et passe le contrôle des traductions', () => {
  const catalogue = readCatalogue();
  assert.ok(codes.length >= 8, 'au moins 8 langues traduites');
  for (const code of codes) {
    assert.ok(i18n.LANGUAGES.some((l) => l.code === code), `langue inconnue : ${code}`);
    const dict = readDictionary(code);
    for (const [id, tr] of Object.entries(dict)) {
      assert.ok(catalogue[id], `${code} : identifiant absent du catalogue (${id})`);
      assert.equal(checkTranslation(catalogue[id], tr), null, `${code} : ${catalogue[id]} → ${tr}`);
    }
    assert.ok(Object.keys(dict).length / Object.keys(catalogue).length > 0.9, `${code} : moins de 90 % traduit`);
  }
});

test('la langue du navigateur est reconnue (Accept-Language)', () => {
  assert.equal(i18n.negotiate('de-DE,de;q=0.9,en;q=0.8'), 'de');
  assert.equal(i18n.negotiate('pt-BR'), 'pt');
  assert.equal(i18n.negotiate('zh-CN,zh;q=0.9'), 'zh');
  assert.equal(i18n.negotiate('nl-BE'), 'nl');
  assert.equal(i18n.negotiate('xx, en;q=0.5'), 'en');
  assert.equal(i18n.negotiate('en;q=0, nl;q=0.4'), 'nl');
  assert.equal(i18n.negotiate(undefined), 'fr');
  assert.equal(i18n.negotiate('tlh'), 'fr');
});

test('les langues de droite à gauche sont marquées rtl', () => {
  assert.equal(i18n.findLang('ar')?.dir, 'rtl');
  assert.equal(i18n.findLang('en')?.dir, undefined);
});

test('les gabarits html`` sont traduits, les attributs aussi, et le français reste inchangé', () => {
  const page = () => html`<button title="Enregistrer">Enregistrer</button>`.value;
  assert.equal(page(), '<button title="Enregistrer">Enregistrer</button>');
  assert.equal(i18n.runWithLang('en', page), '<button title="Save">Save</button>');
  assert.equal(i18n.runWithLang('nl', page), `<button title="${i18n.lookup('Enregistrer', 'nl')}">${i18n.lookup('Enregistrer', 'nl')}</button>`);
  const fee = () => html`<h2>Cotisations à renouveler</h2><input placeholder="Rechercher un adhérent (nom, e-mail, référence)…">`.value;
  assert.equal(i18n.runWithLang('en', fee), '<h2>Membership fees to renew</h2><input placeholder="Search for a member (name, e-mail, reference)…">');
  assert.equal(i18n.runWithLang('en', () => i18n.t('Bonjour {0}', 'Marie')), i18n.fill(i18n.lookup('Bonjour {0}', 'en')!, ['Marie']));
});

test('les données saisies ne sont jamais altérées par la traduction', () => {
  const note = 'Cotisation réglée en liquide par Jean à la buvette, voir la note du trésorier de lundi.';
  assert.equal(i18n.runWithLang('de', () => i18n.translateText(note, undefined, 0.5)), note);
  assert.equal(i18n.runWithLang('en', () => html`<p>${note}</p>`.value), `<p>${note}</p>`);
  // Un nom d'adhérent qui ressemble à un texte de l'interface n'est pas traduit dans une phrase
  assert.equal(i18n.runWithLang('en', () => html`<td>${'Jean Actif'}</td>`.value), '<td>Jean Actif</td>');
  // Les valeurs interpolées restent échappées dans une page traduite
  assert.equal(i18n.runWithLang('en', () => html`<p>${'<b>x</b>'}</p>`.value), '<p>&lt;b&gt;x&lt;/b&gt;</p>');
});

test('les messages assemblés (flash, e-mails) sont traduits par modèle à trous', () => {
  assert.equal(i18n.translateText('Cotisation enregistrée — 2026-001', 'en'), 'Membership fee recorded — 2026-001');
  assert.equal(i18n.translateText('Ligne 4 : e-mail invalide (jean@).', 'de'), 'Zeile 4: ungültige E-Mail (jean@).');
  assert.equal(i18n.translateText('Ligne inconnue de l’interface', 'en'), 'Ligne inconnue de l’interface');
  const mail = 'Bonjour Marie,\n\nNous avons bien reçu votre paiement de 25,00 €.\n\nMessage libre de l’association.';
  assert.equal(
    i18n.translateLines(mail, 'en'),
    `${i18n.fill(i18n.lookup('Bonjour {0},', 'en')!, ['Marie'])}\n\nWe have received your payment of 25,00 €.\n\nMessage libre de l’association.`,
  );
});

test('les formats suivent la langue (nombres, montants, dates, mois)', () => {
  assert.match(fmt.num(1234.5), /^1\s234,5$/); // espace fine insécable en français
  assert.equal(fmt.pct(12), '12 %');
  assert.equal(fmt.fmtDate('2026-03-09'), '09/03/2026');
  assert.equal(fmt.monthShort(12), 'déc');
  assert.equal(i18n.runWithLang('en', () => fmt.num(1234.5)), '1,234.5');
  assert.match(i18n.runWithLang('en', () => fmt.eur(123450)), /€1,234\.50/);
  assert.match(i18n.runWithLang('de', () => fmt.fmtDate('2026-03-09 10:00:00')), /^09\.03\.(20)?26$/);
  assert.equal(i18n.runWithLang('en', () => fmt.monthShort(12)), 'Dec');
  assert.equal(i18n.runWithLang('en', () => fmt.fmtLocalDateTime('2026-03-09T19:30')), i18n.runWithLang('en', () => new Intl.DateTimeFormat(i18n.intlLocale(), { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'short' }).format(new Date('2026-03-09T19:30:00Z'))));
});

test('les montants saisis sont compris quel que soit le séparateur décimal', () => {
  assert.equal(fmt.parseMoney('1 234,56'), 123456);
  assert.equal(fmt.parseMoney('1.234,56'), 123456);
  assert.equal(fmt.parseMoney('1,234.56'), 123456);
  assert.equal(fmt.parseMoney('12,5'), 1250);
  assert.equal(fmt.parseMoney('12.5'), 1250);
  assert.ok(Number.isNaN(fmt.parseMoney('12,345,6')));
});
