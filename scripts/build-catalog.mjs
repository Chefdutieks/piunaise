// Construit catalog/catalog.json à partir de Wikidata (données CC0).
// À relancer seulement pour rafraîchir le catalogue : le jeu lit le fichier
// produit et n'appelle jamais Wikidata lui-même.
//
//   node scripts/build-catalog.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENDPOINT = 'https://query.wikidata.org/sparql';
const USER_AGENT = 'punaise-catalog-builder/1.0 (hobby geography game)';
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'catalog', 'catalog.json');

// Chaque source : un filtre SPARQL sur ?item, et un seuil de liens Wikipédia.
// Le nombre de liens sert de mesure de notoriété, donc de difficulté.
const byTypes = (types) => `VALUES ?type { ${types.map((t) => 'wd:' + t).join(' ')} } ?item wdt:P31 ?type.`;

// Une source par type Wikidata : une requête qui expire n'emporte pas les autres.
const each = (types, minLinks) => types.map((type) => ({ minLinks, where: byTypes([type]) }));

// Surface maximale d'une île ou d'un pays insulaire, en km². La Sicile
// (25 700 km²) passe, Taïwan (36 000 km²) et tout ce qui est plus grand non.
const MAX_ISLAND_KM2 = 30000;

// L'ordre fixe la priorité quand un lieu sort dans plusieurs catégories.
// minLinks est le plancher de notoriété : en dessous, presque personne ne
// saurait placer le lieu, même avec le pays en sous-titre.
const CATEGORIES = [
  {
    key: 'capitale',
    keep: 400,
    sources: [{
      minLinks: 0,
      where: `?state wdt:P31 wd:Q3624078; wdt:P36 ?item.
              FILTER NOT EXISTS { ?state wdt:P576 ?dissolved }
              BIND(?state AS ?country)`,
    }],
  },
  {
    key: 'ville',
    // Large exprès : le jeu trie ensuite par notoriété, population et rang
    // dans le pays, et n'en garde qu'une partie (cityTier dans src/db.js).
    keep: 4500,
    sources: [
      // Chefs-lieux des régions de chaque pays. C'est la seule façon de
      // trouver Bobo-Dioulasso ou Douala : Wikidata range les villes
      // secondaires sous des centaines de types nationaux différents.
      // Une requête par continent : en une seule fois, Wikidata coupe la réponse.
      ...['Q15', 'Q46', 'Q48', 'Q49', 'Q18', 'Q55643', 'Q538'].map((continent) => ({
        minLinks: 40,
        where: `?state wdt:P31 wd:Q3624078; wdt:P30 wd:${continent}; wdt:P150 ?region. ?region wdt:P36 ?item.
                BIND(?state AS ?country)`,
      })),
      // Villes au sens large, puis types nationaux pour celles que Wikidata
      // ne range que sous "commune de France", "comune d'Italie", etc.
      ...each(['Q515', 'Q1549591', 'Q1637706', 'Q174844', 'Q200250'], 60),
      ...each(['Q484170', 'Q747074', 'Q2074737', 'Q42744322', 'Q22865', 'Q1093829'], 72),
      ...each(['Q3957', 'Q15284', 'Q7930989', 'Q5119'], 80),
    ],
  },
  { key: 'parc', keep: 650, sources: each(['Q46169'], 8) },
  {
    key: 'monument',
    keep: 650,
    sources: [
      ...each(['Q570116', 'Q4989906', 'Q839954', 'Q16560', 'Q12518', 'Q11303'], 35),
      ...each(['Q2977', 'Q16970', 'Q32815', 'Q44539'], 45),
    ],
  },
  { key: 'chateau', keep: 250, sources: each(['Q23413', 'Q57831'], 32) },
  { key: 'pont', keep: 180, sources: each(['Q12280', 'Q158438'], 30) },
  { key: 'stade', keep: 280, sources: each(['Q483110', 'Q1154710'], 42) },
  { key: 'aeroport', keep: 280, sources: each(['Q644371', 'Q1248784'], 48) },
  { key: 'musee', keep: 220, sources: each(['Q33506', 'Q207694'], 45) },
  { key: 'unesco', keep: 750, sources: [{ minLinks: 25, where: '?item wdt:P1435 wd:Q9259.' }] },
  {
    key: 'montagne',
    keep: 450,
    sources: [
      // Point culminant de chaque pays : requête légère, sommets connus.
      { minLinks: 15, where: '?state wdt:P31 wd:Q3624078; wdt:P610 ?item.' },
      // La classe "montagne" est si vaste que cette requête expire souvent.
      // En cas d'échec, les sommets du catalogue existant sont conservés.
      ...each(['Q8502'], 40),
      ...each(['Q8072', 'Q169358'], 30),
    ],
  },
  { key: 'massif', keep: 160, sources: each(['Q46831'], 45) },
  { key: 'lac', keep: 280, sources: each(['Q23397'], 42) },
  { key: 'cascade', keep: 130, sources: each(['Q34038'], 20) },
  {
    // Pays entier, admis seulement s'il tient sur une ou plusieurs petites
    // îles. Wikidata ne range ni Malte ni Chypre sous "pays insulaire".
    key: 'pays',
    keep: 60,
    maxKm2: MAX_ISLAND_KM2,
    // Pays qui partagent leur île avec un voisin : ce ne sont pas des îles.
    skipTitles: ['Haïti', 'Timor oriental', 'Chypre du Nord', 'Saint-Martin'],
    sources: [
      ...each(['Q112099', 'Q11815167'], 100),
      { minLinks: 100, where: 'VALUES ?item { wd:Q233 wd:Q229 }' },
    ],
  },
  // Une île trop grande se place sans effort : la Grande-Bretagne, Bornéo ou
  // Java sortent du catalogue.
  { key: 'ile', keep: 320, maxKm2: MAX_ISLAND_KM2, sources: each(['Q23442'], 42) },
  {
    key: 'vallee',
    keep: 140,
    // Ravins de Jérusalem et de La Mecque, tremplin de ski, site de fouilles,
    // gorge, vallées de l'Antarctique : rangés sous "vallée" par Wikidata,
    // mais personne n'y vit et ce ne sont pas des régions.
    skipTitles: ['Géhenne', 'Cédron', 'Muzdalifah', 'Planica', 'vallée de Neander', 'parc national de Timna', 'gorges de Cheddar', 'Vallées sèches de McMurdo'],
    sources: [
      ...each(['Q39816'], 20),
      // Vallées connues que Wikidata range sous un autre type.
      { minLinks: 0, where: 'VALUES ?item { wd:Q163820 wd:Q1151105 }' },
    ],
  },
  {
    key: 'nature',
    keep: 220,
    sources: [...each(['Q150784', 'Q35509', 'Q35666', 'Q185113'], 26), ...each(['Q8514'], 38)],
  },
];

function buildQuery(source, withArea) {
  const country = source.where.includes('?country') ? '' : 'OPTIONAL { ?item wdt:P17 ?country. }';
  // Surface normalisée en m², quelle que soit l'unité saisie dans Wikidata.
  const area = withArea
    ? 'OPTIONAL { ?item p:P2046/psn:P2046/wikibase:quantityAmount ?area. }'
    : '';
  return `
    SELECT ?item ?itemLabel ?countryLabel ?coord ?links ${withArea ? '?area' : ''} WHERE {
      ${source.where}
      ?item wikibase:sitelinks ?links.
      FILTER(?links >= ${source.minLinks})
      ?item wdt:P625 ?coord.
      FILTER NOT EXISTS { ?item wdt:P576 ?gone }
      ${country}
      ${area}
      SERVICE wikibase:label { bd:serviceParam wikibase:language "fr,en". }
    }`;
}

// Côté moyen d'un lieu étendu, en km : la racine carrée de sa surface. Le
// jeu s'en sert pour tailler un cercle de même surface quand
// OpenStreetMap ne fournit pas le contour (voir build-zones.mjs).
function sideFromArea(areaM2) {
  if (!Number.isFinite(areaM2) || areaM2 <= 0) return null;
  return Math.min(1500, Math.round(Math.sqrt(areaM2 / 1e6)));
}

async function runQuery(query, attempt = 1) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/sparql-results+json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ query }),
    // Wikidata coupe une requête à 60 s. Au-delà, la connexion est morte :
    // on abandonne au lieu d'attendre les 5 minutes par défaut de Node.
    signal: AbortSignal.timeout(75_000),
  }).catch(() => ({ ok: false, status: 503 }));
  // 429 = trop de requêtes : on patiente. 5xx = requête expirée ou serveur
  // chargé : un seul nouvel essai, chaque échec coûtant une minute.
  const retries = res.status === 429 ? 3 : res.status >= 500 ? 1 : 0;
  if (attempt <= retries) {
    await new Promise((r) => setTimeout(r, 8000 * attempt));
    return runQuery(query, attempt + 1);
  }
  if (!res.ok) throw new Error(`Wikidata a répondu ${res.status}`);
  return (await res.json()).results.bindings;
}

// "Point(2.35 48.85)" -> { lat, lng }. Refuse les coordonnées hors Terre,
// que Wikidata préfixe par l'identifiant d'un autre astre.
function parseCoord(wkt) {
  const m = /^Point\((-?[\d.eE+-]+) (-?[\d.eE+-]+)\)$/.exec(wkt);
  if (!m) return null;
  const lng = Number(m[1]);
  const lat = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: Number(lat.toFixed(5)), lng: Number(lng.toFixed(5)) };
}

function rowsToPins(rows) {
  const pins = new Map();
  for (const row of rows) {
    const id = row.item.value.split('/').pop();
    const title = row.itemLabel?.value?.trim();
    const coord = parseCoord(row.coord.value);
    if (!coord || !title || /^Q\d+$/.test(title) || title.length > 70) continue;
    const country = row.countryLabel?.value?.trim();
    const links = Number(row.links.value);
    const side = row.area ? sideFromArea(Number(row.area.value)) : null;
    const known = pins.get(id);
    if (known) {
      // Plusieurs surfaces pour un même lieu : on garde la plus grande.
      if (side && side > (known.side ?? 0)) known.side = side;
      continue;
    }
    pins.set(id, {
      id,
      title,
      subtitle: country && !/^Q\d+$/.test(country) && country !== title ? country : null,
      ...coord,
      links,
      side,
    });
  }
  return [...pins.values()];
}

// Difficulté 1 à 5 par cinquième de notoriété à l'intérieur de la catégorie.
function withDifficulty(pins) {
  const ordered = [...pins].sort((a, b) => b.links - a.links);
  return ordered.map((pin, i) => ({ ...pin, difficulty: Math.min(5, Math.floor((i / ordered.length) * 5) + 1) }));
}

// Types de lieux étendus, pour lesquels on demande la surface.
const WITH_AREA = new Set(['parc', 'massif', 'lac', 'pays', 'ile', 'vallee', 'nature']);

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "île de Malte" et "Malte" désignent le même endroit pour le joueur.
const placeName = (title) => title.toLocaleLowerCase('fr').replace(/^îles? (de la |de |du |des |d')/, '').trim();

// Population et rang de chaque ville dans son pays. Le jeu s'en sert pour
// garder les capitales économiques et les villes secondaires, et écarter les
// petites villes que seuls des robots ont documentées sur Wikipédia.
async function rankCities(pins) {
  const cities = pins.filter((p) => p.category === 'capitale' || p.category === 'ville');
  const byId = new Map(cities.map((pin) => [pin.ext_id, pin]));
  const ids = [...byId.keys()];
  let found = 0;
  for (let i = 0; i < ids.length; i += 300) {
    const values = ids.slice(i, i + 300).map((id) => 'wd:' + id).join(' ');
    // Une ville porte souvent plusieurs recensements : on garde le plus haut.
    const rows = await runQuery(`SELECT ?item (MAX(?p) AS ?pop) WHERE { VALUES ?item { ${values} } ?item wdt:P1082 ?p. } GROUP BY ?item`);
    for (const row of rows) {
      byId.get(row.item.value.split('/').pop()).pop = Math.round(Number(row.pop.value));
      found += 1;
    }
    await pause(1500);
  }
  const byCountry = new Map();
  for (const pin of cities) {
    // Une capitale a son pays pour sous-titre, comme les villes de ce pays.
    const country = pin.subtitle ?? pin.title;
    if (!byCountry.has(country)) byCountry.set(country, []);
    byCountry.get(country).push(pin);
  }
  for (const list of byCountry.values()) {
    list.sort((a, b) => (b.pop ?? 0) - (a.pop ?? 0));
    list.forEach((pin, i) => { pin.rank = i + 1; });
  }
  console.log(`population lue pour ${found} villes sur ${ids.length}, ${byCountry.size} pays`);
}

// Sous ce nombre d'habitants, le nombre de Wikipédia ne dit plus rien d'une
// ville : le jeu regarde alors combien de lecteurs ouvrent sa page.
const SMALL_TOWN = 30_000;
const VIEW_WIKIS = ['fr', 'en'];

const VIEW_DAYS = 60;

async function wikiQuery(wiki, params, attempt = 1) {
  const url = `https://${wiki}.wikipedia.org/w/api.php?${new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params })}`;
  // Une coupure réseau ou DNS de quelques secondes compte comme un refus :
  // on réessaie au lieu de perdre tout le relevé.
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } }).catch(() => ({ ok: false, status: 'aucune réponse', headers: new Headers() }));
  if (!res.ok) {
    if (attempt > 5) throw new Error(`${wiki}.wikipedia a répondu ${res.status}`);
    // 429 : Wikipédia donne le délai à respecter, sinon on double l'attente.
    const wait = Number(res.headers.get('retry-after')) * 1000 || 5000 * 2 ** (attempt - 1);
    await pause(Math.min(wait, 90_000));
    return wikiQuery(wiki, params, attempt + 1);
  }
  return res.json();
}

// Lectures des 60 derniers jours pour 50 pages d'un coup. L'API par page de
// Wikimedia donnerait une année entière, mais elle bride un script dès
// quelques centaines de requêtes : celle-ci en demande vingt fois moins.
async function pageViews(wiki, titles) {
  const views = new Map(titles.map((title) => [title, 0]));
  let more = {};
  do {
    const data = await wikiQuery(wiki, { prop: 'pageviews', pvipdays: String(VIEW_DAYS), titles: titles.join('|'), ...more });
    for (const page of data.query?.pages ?? []) {
      const total = Object.values(page.pageviews ?? {}).reduce((sum, day) => sum + (day ?? 0), 0);
      // Une suite de réponse renvoie les mêmes pages : on garde le plus haut.
      if (views.has(page.title)) views.set(page.title, Math.max(views.get(page.title), total));
    }
    more = data.continue ?? null;
    await pause(150);
  } while (more);
  return views;
}

// Lectures humaines des pages française et anglaise de chaque petite ville.
// Un robot peut créer 200 pages sur un village, il ne les lit pas : c'est ce
// qui sépare Saint-Tropez de Kurów.
async function viewSmallTowns(pins) {
  const towns = pins.filter((p) => p.category === 'ville' && p.pop !== undefined && p.pop < SMALL_TOWN);
  const byId = new Map(towns.map((pin) => [pin.ext_id, pin]));
  const ids = [...byId.keys()];
  const articles = [];
  for (let i = 0; i < ids.length; i += 250) {
    const values = ids.slice(i, i + 250).map((id) => 'wd:' + id).join(' ');
    const sites = VIEW_WIKIS.map((wiki) => `<https://${wiki}.wikipedia.org/>`).join(' ');
    const rows = await runQuery(`SELECT ?item ?site ?name WHERE { VALUES ?item { ${values} } VALUES ?site { ${sites} } ?page schema:about ?item; schema:isPartOf ?site; schema:name ?name. }`);
    for (const row of rows) {
      articles.push({
        id: row.item.value.split('/').pop(),
        wiki: new URL(row.site.value).hostname.split('.')[0],
        title: row.name.value,
      });
    }
    await pause(1500);
  }
  const totals = new Map(ids.map((id) => [id, 0]));
  // Les deux Wikipédia sont des serveurs distincts : on les interroge de front.
  await Promise.all(VIEW_WIKIS.map(async (wiki) => {
    const pages = articles.filter((article) => article.wiki === wiki);
    for (let i = 0; i < pages.length; i += 50) {
      const batch = pages.slice(i, i + 50);
      const views = await pageViews(wiki, batch.map((article) => article.title));
      for (const article of batch) totals.set(article.id, totals.get(article.id) + views.get(article.title));
      console.log(`  ${wiki} : ${Math.min(i + 50, pages.length)} pages sur ${pages.length}`);
    }
  }));
  // Les pins ne changent qu'une fois tout relevé : une panne à mi-chemin
  // laisse les lectures précédentes en place.
  for (const pin of towns) pin.views = totals.get(pin.ext_id);
  console.log(`lectures relevées pour ${towns.length} petites villes, ${articles.length} pages, sur ${VIEW_DAYS} jours`);
}

// --links : relit la notoriété de tous les lieux du fichier existant, sans
// refaire les requêtes par type. Rapide : une requête pour 350 lieux.
async function refreshLinks() {
  const data = JSON.parse(await readFile(OUT, 'utf8'));
  const byId = new Map(data.pins.map((pin) => [pin.ext_id, pin]));
  const ids = [...byId.keys()];
  let found = 0;
  for (let i = 0; i < ids.length; i += 350) {
    const values = ids.slice(i, i + 350).map((id) => 'wd:' + id).join(' ');
    const rows = await runQuery(`SELECT ?item ?links WHERE { VALUES ?item { ${values} } ?item wikibase:sitelinks ?links. }`);
    for (const row of rows) {
      byId.get(row.item.value.split('/').pop()).links = Number(row.links.value);
      found += 1;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  data.built_at = new Date().toISOString().slice(0, 16);
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
  console.log(`notoriété relue pour ${found} lieux sur ${ids.length}`);
}

// --cities : relit seulement la population et le rang des villes, puis les
// lectures des petites villes.
async function refreshCities() {
  const data = JSON.parse(await readFile(OUT, 'utf8'));
  await rankCities(data.pins);
  await viewSmallTowns(data.pins);
  data.built_at = new Date().toISOString().slice(0, 16);
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
}

// En dessous de cette surface, un pays ne sert pas de repère pour un massif
// ou un lac : Saint-Marin (61 km²) sous "Apennins" envoie le joueur au
// mauvais endroit.
const MICRO_STATE_KM2 = 1000;
const MAX_COUNTRIES = 3;

// Pays d'un lieu à cheval sur plusieurs. La requête par type n'en garde
// qu'un, au hasard de l'ordre des réponses : les Alpes tombaient au
// Liechtenstein, les Pyrénées en Andorre. Ici on les relit tous, du plus
// grand au plus petit, sans les micro-États. Au-delà de trois pays, le lieu
// n'en affiche aucun.
async function countrify(pins) {
  // Une ville garde son pays : son rang de population en dépend.
  const places = pins.filter((p) => !['capitale', 'ville', 'pays'].includes(p.category));
  const byId = new Map(places.map((pin) => [pin.ext_id, pin]));
  const ids = [...byId.keys()];
  const found = new Map();
  for (let i = 0; i < ids.length; i += 250) {
    const values = ids.slice(i, i + 250).map((id) => 'wd:' + id).join(' ');
    const rows = await runQuery(`SELECT ?item ?countryLabel (MAX(?a) AS ?area) WHERE {
      VALUES ?item { ${values} }
      ?item wdt:P17 ?country.
      OPTIONAL { ?country p:P2046/psn:P2046/wikibase:quantityAmount ?a. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "fr,mul,en". }
    } GROUP BY ?item ?countryLabel`);
    for (const row of rows) {
      const id = row.item.value.split('/').pop();
      const name = row.countryLabel?.value?.trim();
      if (!name || /^Q\d+$/.test(name)) continue;
      if (!found.has(id)) found.set(id, []);
      // Surface inconnue : le pays compte comme grand.
      found.get(id).push({ name, km2: row.area ? Number(row.area.value) / 1e6 : Infinity });
    }
    await pause(1000);
  }
  let changed = 0;
  for (const pin of places) {
    const all = found.get(pin.ext_id) ?? [];
    if (all.length < 2) {
      delete pin.countries;
      continue;
    }
    const large = all.filter((c) => c.km2 >= MICRO_STATE_KM2);
    const countries = (large.length ? large : all).sort((a, b) => b.km2 - a.km2).map((c) => c.name);
    // Un monument ou un sommet ne s'étend pas sur quatre pays : Wikidata
    // lui a rattaché des États disparus. Il garde le pays déjà au fichier.
    const spans = WITH_AREA.has(pin.category) || pin.category === 'unesco';
    if (countries.length > MAX_COUNTRIES && !spans) continue;
    const subtitle = countries.length > MAX_COUNTRIES
      ? null
      : countries.length === 1
        ? countries[0]
        : `${countries.slice(0, -1).join(', ')} et ${countries.at(-1)}`;
    if (subtitle !== pin.subtitle) changed += 1;
    pin.subtitle = subtitle;
    // Un lieu sur plusieurs pays n'affiche pas de région.
    if (countries.length > 1) {
      pin.countries = countries.length;
      delete pin.region;
    } else {
      delete pin.countries;
    }
  }
  console.log(`pays relus pour ${places.length} lieux, ${changed} sous-titres corrigés`);
}

// --countries : relit seulement les pays des lieux à cheval sur plusieurs.
async function refreshCountries() {
  const data = JSON.parse(await readFile(OUT, 'utf8'));
  await countrify(data.pins);
  data.built_at = new Date().toISOString().slice(0, 16);
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
}

// Région de premier niveau de chaque lieu : l'État aux États-Unis, la région
// en France, le Land en Allemagne. Wikidata la donne en remontant la chaîne
// "situé dans" jusqu'à une subdivision directe du pays.
async function regionize(pins, { missingOnly = false } = {}) {
  // Une capitale ou un pays insulaire se passent de région.
  const places = pins.filter((p) => p.category !== 'capitale' && p.category !== 'pays' && !p.countries && !(missingOnly && p.region));
  const byId = new Map(places.map((pin) => [pin.ext_id, pin]));
  const ids = [...byId.keys()];
  const found = new Map();
  // Lieux dont le lot a échoué : ils gardent la région déjà au fichier.
  const unread = new Set();
  const BATCH = 100;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const values = batch.map((id) => 'wd:' + id).join(' ');
    // L'ordre des lignes compte : sans la consigne "None", Wikidata part
    // parfois du pays et parcourt tout ce qu'il contient, soit une minute
    // par lot au lieu de quelques secondes.
    const rows = await runQuery(`SELECT ?item ?regionLabel WHERE {
      hint:Query hint:optimizer "None".
      VALUES ?item { ${values} }
      ?item wdt:P131* ?region.
      ?country wdt:P150 ?region.
      ?item wdt:P17 ?country.
      SERVICE wikibase:label { bd:serviceParam wikibase:language "fr,mul,en". }
    }`).catch((err) => {
      console.error(`  lot ${i} ignoré (${err.message})`);
      for (const id of batch) unread.add(id);
      return [];
    });
    for (const row of rows) {
      const id = row.item.value.split('/').pop();
      const label = row.regionLabel?.value?.trim();
      if (!label || /^Q\d+$/.test(label)) continue;
      if (!found.has(id)) found.set(id, new Set());
      found.get(id).add(label);
    }
    console.log(`  régions : ${Math.min(i + BATCH, ids.length)} lieux sur ${ids.length}`);
    await pause(800);
  }
  let kept = 0;
  for (const pin of places) {
    if (unread.has(pin.ext_id)) {
      if (pin.region) kept += 1;
      continue;
    }
    const regions = [...(found.get(pin.ext_id) ?? [])];
    const title = pin.title.toLocaleLowerCase('fr');
    // Un lac à cheval sur deux régions n'en affiche aucune. "Province
    // d'Antalya" sous "Antalya" ne dirait rien de plus que le nom.
    const useful = regions.length === 1 && !regions[0].toLocaleLowerCase('fr').includes(title) && regions[0] !== pin.subtitle;
    if (useful) {
      pin.region = regions[0];
      kept += 1;
    } else {
      delete pin.region;
    }
  }
  console.log(`région retenue pour ${kept} lieux sur ${places.length}, ${unread.size} non relus`);
}

// --regions : relit seulement la région des lieux. --regions=manquantes se
// limite aux lieux qui n'en ont pas encore.
async function refreshRegions() {
  const data = JSON.parse(await readFile(OUT, 'utf8'));
  await regionize(data.pins, { missingOnly: process.argv.includes('--regions=manquantes') });
  data.built_at = new Date().toISOString().slice(0, 16);
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
}

// --views : relit seulement les lectures des petites villes.
async function refreshViews() {
  const data = JSON.parse(await readFile(OUT, 'utf8'));
  await viewSmallTowns(data.pins);
  data.built_at = new Date().toISOString().slice(0, 16);
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
}

async function main() {
  if (process.argv.includes('--views')) {
    await refreshViews();
    return;
  }
  if (process.argv.includes('--countries')) {
    await refreshCountries();
    return;
  }
  if (process.argv.some((arg) => arg.startsWith('--regions'))) {
    await refreshRegions();
    return;
  }
  if (process.argv.includes('--links')) {
    await refreshLinks();
    return;
  }
  if (process.argv.includes('--cities')) {
    await refreshCities();
    return;
  }
  // --only=montagne,lac ne reconstruit que ces types et garde le reste du
  // fichier existant. Utile quand une seule requête a expiré.
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
  const existing = await readFile(OUT, 'utf8').then((text) => JSON.parse(text).pins, () => []);
  const previous = only ? existing.filter((p) => !only.includes(p.category)) : [];
  const taken = new Set(previous.map((p) => p.ext_id));
  const catalog = [...previous];
  for (const category of CATEGORIES) {
    if (only && !only.includes(category.key)) continue;
    let pins = [];
    let failed = false;
    for (const source of category.sources) {
      try {
        pins = pins.concat(rowsToPins(await runQuery(buildQuery(source, WITH_AREA.has(category.key)))));
      } catch (err) {
        // Requête trop lourde pour Wikidata : on la signale et on continue.
        failed = true;
        console.error(`  source ignorée dans ${category.key} (${err.message}) : ${source.where.slice(0, 60)}`);
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (failed) {
      // Une source a échoué : les lieux de ce type déjà au catalogue restent,
      // pour qu'une panne de Wikidata n'en fasse perdre aucun.
      const kept = existing.filter((p) => p.category === category.key);
      pins = pins.concat(kept.map((p) => ({ id: p.ext_id, title: p.title, subtitle: p.subtitle, lat: p.lat, lng: p.lng, links: p.links ?? 0, side: p.side ?? null, pop: p.pop, rank: p.rank, views: p.views })));
      console.error(`  ${kept.length} lieux de ${category.key} repris du catalogue existant`);
    }
    const maxSide = category.maxKm2 ? Math.sqrt(category.maxKm2) : Infinity;
    const fresh = pins
      .filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i)
      .filter((p) => !taken.has(p.id))
      // Surface inconnue : le lieu reste, ce sont des îlots.
      .filter((p) => (p.side ?? 0) <= maxSide)
      .filter((p) => !category.skipTitles?.includes(p.title))
      .sort((a, b) => b.links - a.links)
      .slice(0, category.keep);
    for (const pin of withDifficulty(fresh)) {
      taken.add(pin.id);
      catalog.push({
        ext_id: pin.id,
        category: category.key,
        title: pin.title,
        subtitle: pin.subtitle,
        lat: pin.lat,
        lng: pin.lng,
        difficulty: pin.difficulty,
        // Nombre de Wikipédia qui ont une page sur le lieu : la mesure de
        // notoriété dont le jeu se sert pour doser ses tirages.
        links: pin.links,
        // Côté moyen en km, présent quand Wikidata connaît la surface du lieu.
        ...(pin.side ? { side: pin.side } : {}),
        ...(pin.pop ? { pop: pin.pop } : {}),
        ...(pin.rank ? { rank: pin.rank } : {}),
        ...(pin.views ? { views: pin.views } : {}),
      });
    }
    console.log(`${category.key.padEnd(9)} ${String(fresh.length).padStart(4)} lieux`);
  }

  // Une île qui porte le nom d'un pays insulaire ferait doublon avec lui.
  const countries = new Set(catalog.filter((p) => p.category === 'pays').map((p) => placeName(p.title)));
  const twins = catalog.filter((p) => p.category === 'ile' && countries.has(placeName(p.title)));
  for (const twin of twins) catalog.splice(catalog.indexOf(twin), 1);
  if (twins.length) console.log(`${twins.length} îles retirées, déjà présentes comme pays : ${twins.map((p) => p.title).join(', ')}`);

  // Le fichier suit toujours l'ordre des types, même après un --only.
  const order = CATEGORIES.map((c) => c.key);
  catalog.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));

  // Le rang d'une ville dépend de toutes les villes de son pays : on le
  // recalcule dès que les villes ou les capitales ont été reconstruites.
  if (!only || only.includes('ville') || only.includes('capitale')) {
    await rankCities(catalog);
    // Wikipédia bride parfois ce relevé : le catalogue s'écrit quand même,
    // et --views le refait seul plus tard.
    await viewSmallTowns(catalog).catch((err) => console.error(`  lectures non relevées (${err.message}), à refaire avec --views`));
  }

  // Un --only repart des lieux déjà au fichier, qui ont gardé leur région.
  const kept = new Map(existing.map((p) => [p.ext_id, p.region]));
  for (const pin of catalog) if (kept.get(pin.ext_id)) pin.region = kept.get(pin.ext_id);
  await countrify(catalog).catch((err) => console.error(`  pays non relus (${err.message}), à refaire avec --countries`));
  await regionize(catalog).catch((err) => console.error(`  régions non relues (${err.message}), à refaire avec --regions`));

  await mkdir(dirname(OUT), { recursive: true });
  const payload = {
    source: 'Wikidata (CC0)',
    built_at: new Date().toISOString().slice(0, 16),
    pins: catalog,
  };
  await writeFile(OUT, JSON.stringify(payload, null, 1) + '\n');
  console.log(`total     ${String(catalog.length).padStart(4)} lieux -> ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
