// Relève un court texte sur chaque lieu du catalogue : le début de son
// article dans Wikipédia en français. Le jeu l'affiche une fois la réponse
// donnée, avec un lien vers l'article.
//
//   node scripts/build-texts.mjs            ne traite que les lieux nouveaux
//   node scripts/build-texts.mjs --retry    retente aussi les lieux sans texte
//
// Résultat dans catalog/texts.json. Les textes de Wikipédia sont sous licence
// CC BY-SA : le jeu cite la source et renvoie vers l'article.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'catalog', 'catalog.json');
const OUT = join(ROOT, 'catalog', 'texts.json');
const SPARQL = 'https://query.wikidata.org/sparql';
const DBPEDIA = 'http://fr.dbpedia.org/sparql';
const USER_AGENT = 'punaise-catalog-builder/1.0 (hobby geography game)';
const BATCH = 300;
// Longueur visée d'un texte : deux ou trois phrases, lisibles d'un coup d'œil.
// La première phrase d'un article est souvent administrative ("commune
// française située dans...") : le seuil bas fait presque toujours entrer la
// deuxième, qui dit pourquoi le lieu est connu.
const MIN_CHARS = 200;
const MAX_CHARS = 380;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(label, request) {
  for (let attempt = 1; ; attempt++) {
    const res = await request().catch(() => ({ ok: false, status: 'aucune réponse', headers: new Headers() }));
    if (res.ok) return res.json();
    if (attempt >= 5) throw new Error(`${label} a répondu ${res.status}`);
    // 429 : le service donne le délai à respecter, sinon on double l'attente.
    const wait = Number(res.headers.get('retry-after')) * 1000 || 5000 * 2 ** (attempt - 1);
    await pause(Math.min(wait, 90_000));
  }
}

// Titre de l'article français de chaque lieu, par son identifiant Wikidata.
export async function frenchTitles(ids) {
  const values = ids.map((id) => 'wd:' + id).join(' ');
  const query = `SELECT ?item ?name WHERE { VALUES ?item { ${values} } ?page schema:about ?item; schema:isPartOf <https://fr.wikipedia.org/>; schema:name ?name. }`;
  const data = await getJson('Wikidata', () => fetch(SPARQL, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(75_000),
  }));
  return new Map(data.results.bindings.map((row) => [row.item.value.split('/').pop(), row.name.value]));
}

// Adresse DBpedia d'un article : son titre, espaces en tirets bas. Les rares
// caractères interdits dans une adresse SPARQL écartent le titre.
const resourceOf = (title) => (/[<>"{}|^`\\]/.test(title) ? null : `http://fr.dbpedia.org/resource/${title.replaceAll(' ', '_')}`);

// Introduction en texte brut des articles demandés. DBpedia la recopie de
// Wikipédia et accepte cent titres par requête, là où l'API de Wikipédia
// bride un script au bout de quelques dizaines d'appels.
export async function intros(titles) {
  const byResource = new Map(titles.map((title) => [resourceOf(title), title]));
  byResource.delete(null);
  const found = new Map();
  const resources = [...byResource.keys()];
  for (let i = 0; i < resources.length; i += 100) {
    const values = resources.slice(i, i + 100).map((iri) => `<${iri}>`).join(' ');
    const query = `SELECT ?s ?abstract WHERE { VALUES ?s { ${values} } ?s <http://dbpedia.org/ontology/abstract> ?abstract. FILTER(lang(?abstract) = "fr") }`;
    const data = await getJson('DBpedia', () => fetch(DBPEDIA, {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query }),
      signal: AbortSignal.timeout(120_000),
    }));
    for (const row of data.results.bindings) found.set(byResource.get(row.s.value), row.abstract.value);
    await pause(500);
  }
  return found;
}

// Réduit une introduction à deux ou trois phrases.
export function blurbOf(extract) {
  let text = extract.replace(/\s+/g, ' ').trim();
  // La parenthèse qui suit le nom porte la prononciation et les noms
  // étrangers : "Saint-Tropez (prononcé [...] ; en provençal : ...) est".
  text = text.replace(/^(.{1,70}?)\s\((?:[^()]|\([^()]*\))*\)/, '$1');
  // Prononciation en alphabet phonétique : "La tour Eiffel [tuʁɛfɛl] est".
  text = text.replace(/^(.{1,70}?)\s\[[^\]]{1,60}\]/, '$1');
  // Restes de modèles vidés par l'export en texte brut.
  text = text.replace(/\(\s*[,;:]?\s*\)/g, '').replace(/\s+([,.;])/g, '$1').replace(/\s{2,}/g, ' ').trim();
  if (text.length < 40) return null;

  const sentences = text.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ý«"0-9])/);
  let blurb = '';
  for (const sentence of sentences) {
    const next = blurb ? `${blurb} ${sentence}` : sentence;
    if (blurb && next.length > MAX_CHARS) {
      // Une première phrase courte suivie d'une très longue : on entame la
      // seconde, coupée plus bas, plutôt que de s'arrêter à "est une
      // commune française située dans le département du Var".
      if (blurb.length < MIN_CHARS) blurb = next;
      break;
    }
    blurb = next;
    if (blurb.length >= MIN_CHARS) break;
  }
  if (blurb.length > MAX_CHARS) blurb = blurb.slice(0, MAX_CHARS - 1).replace(/\s+\S*$/, '').replace(/[,;:]$/, '') + '…';
  return blurb;
}

async function main() {
  const retry = process.argv.includes('--retry');
  const pins = JSON.parse(await readFile(CATALOG, 'utf8')).pins;
  const texts = await readFile(OUT, 'utf8').then((file) => JSON.parse(file).texts, () => ({}));
  const todo = pins.filter((p) => !(p.ext_id in texts) || (retry && texts[p.ext_id] === null));
  console.log(`${pins.length} lieux, ${todo.length} textes à relever`);

  const save = () => writeFile(OUT, JSON.stringify({
    source: 'Wikipédia en français (CC BY-SA 4.0), début de chaque article, relevé via DBpedia',
    built_at: new Date().toISOString().slice(0, 16),
    texts,
  }) + '\n');

  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    let found = 0;
    try {
      const titles = await frenchTitles(batch.map((p) => p.ext_id));
      const extracts = new Map();
      for (const [title, extract] of await intros([...new Set(titles.values())])) extracts.set(title, extract);
      for (const pin of batch) {
        const title = titles.get(pin.ext_id);
        const blurb = title && extracts.has(title) ? blurbOf(extracts.get(title)) : null;
        // null = pas d'article français ou introduction vide : le jeu
        // n'affiche rien pour ce lieu.
        texts[pin.ext_id] = blurb ? { text: blurb, page: title } : null;
        if (blurb) found += 1;
      }
    } catch (err) {
      console.error(`lot ${i / BATCH + 1} abandonné (${err.message}), à relancer plus tard`);
      continue;
    }
    await save();
    console.log(`lot ${i / BATCH + 1} : ${found} textes sur ${batch.length}`);
    await pause(800);
  }

  const done = pins.filter((p) => texts[p.ext_id]).length;
  console.log(`total : ${done} lieux avec texte sur ${pins.length} -> ${OUT}`);
}

// Le script ne tourne que lancé directement : les tests importent blurbOf.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
