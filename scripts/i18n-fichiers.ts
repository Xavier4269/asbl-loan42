/**
 * Échange de fichiers de traduction (traducteurs, agence, relecture) :
 *
 *   node scripts/i18n-fichiers.ts exporter <dossier> [code]
 *     -> <dossier>/source.txt   « numéro|texte français » (une ligne par texte)
 *     -> <dossier>/numeros.json correspondance numéro -> identifiant (à garder avec le fichier)
 *     -> <dossier>/<code>.txt   (si code) traductions existantes, à compléter
 *
 *   node scripts/i18n-fichiers.ts importer <code> <fichier.txt> <numeros.json>
 *     -> fusionne « numéro|traduction » dans i18n/<code>.json, après contrôle des {0}, {1}… et de %n.
 *
 * Une ligne manquante ou invalide laisse simplement le texte en français.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LANGUAGES } from '../src/lib/i18n.ts';
import { checkTranslation, readCatalogue, readDictionary, writeDictionary } from './i18n-commun.ts';

const catalogue = readCatalogue();
const [cmd, a, b, c] = process.argv.slice(2);

if (cmd === 'exporter') {
  const out = path.resolve(a ?? 'traductions');
  mkdirSync(out, { recursive: true });
  const ids = Object.keys(catalogue);
  writeFileSync(path.join(out, 'numeros.json'), JSON.stringify(ids));
  writeFileSync(path.join(out, 'source.txt'), ids.map((id, i) => `${i + 1}|${catalogue[id]}`).join('\n') + '\n');
  if (b) {
    const d = readDictionary(b);
    writeFileSync(path.join(out, `${b}.txt`), ids.map((id, i) => `${i + 1}|${d[id] ?? ''}`).join('\n') + '\n');
  }
  console.log(`${ids.length} textes exportés dans ${out}`);
} else if (cmd === 'importer') {
  const code = a;
  if (!code || !LANGUAGES.some((l) => l.code === code) || code === 'fr') throw new Error(`Langue inconnue : ${code}`);
  if (!b || !c) throw new Error('Usage : importer <code> <fichier.txt> <numeros.json>');
  const ids = JSON.parse(readFileSync(path.resolve(c), 'utf8')) as string[];
  const dict = readDictionary(code);
  let ok = 0;
  const rejected: string[] = [];
  for (const line of readFileSync(path.resolve(b), 'utf8').split(/\r?\n/)) {
    const m = /^(\d+)\|(.*)$/.exec(line);
    if (!m) continue;
    const id = ids[Number(m[1]) - 1];
    const source = id ? catalogue[id] : undefined;
    if (!source) continue;
    const tr = m[2].trim();
    const err = checkTranslation(source, tr);
    if (err) {
      if (tr) rejected.push(`${m[1]} (${err}) : ${source.slice(0, 60)}`);
      continue;
    }
    dict[id] = tr;
    ok++;
  }
  const done = writeDictionary(code, dict, catalogue);
  const total = Object.keys(catalogue).length;
  console.log(`${code} : ${ok} traductions importées · ${done}/${total} textes traduits (${Math.round((done / total) * 100)} %)`);
  if (rejected.length) console.log(`  ${rejected.length} rejetée(s) :\n  ${rejected.slice(0, 20).join('\n  ')}`);
} else {
  console.error('Commandes : exporter <dossier> [code] | importer <code> <fichier.txt> <numeros.json>');
  process.exit(1);
}
