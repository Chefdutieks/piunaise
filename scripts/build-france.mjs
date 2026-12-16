// Construit le catalogue du mode France : les lieux de France métropolitaine
// à placer sur une carte cadrée sur la France.
//
//   node scripts/build-france.mjs
//
// Deux sources :
// - catalog/catalog.json et ses fichiers voisins (ovales, contours, textes) :
//   les villes, monuments, sites et lieux de nature situés en France
//   métropolitaine, y compris les petites villes que la partie Classique ne
//   tire jamais. Le mode France les rend jouables.
// - les contours des régions et des départements, tracés par l'IGN (Admin
//   Express, Licence Ouverte) et mis au format GeoJSON par le projet
//   france-geojson. Le fichier brut est gardé dans data/france-geojson/,
//   hors du dépôt.
//
// Le niveau de chaque lieu (connu, moyen, difficile) est décidé ici : la
// notoriété d'une ville ne se mesure pas pareil pour des joueurs qui
// connaissent la France. Résultat dans catalog/france.json.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anchorInside, haversineKm } from '../src/shape.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'data', 'france-geojson');
const OUT = join(ROOT, 'catalog', 'france.json');
const BASE = 'https://raw.githubusercontent.com/gregoiredavid/france-geojson/master';
const GEO_FILES = {
  departements: 'departements-version-simplifiee.geojson',
  regions: 'regions-version-simplifiee.geojson',
};

const RAD = Math.PI / 180;
const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;

// France métropolitaine et Corse. Les lieux d'outre-mer sortiraient du cadre
// de la carte.
const METRO = { south: 41.2, north: 51.2, west: -5.3, east: 9.7 };
const inMetro = ({ lat, lng }) => lat >= METRO.south && lat <= METRO.north && lng >= METRO.west && lng <= METRO.east;

// Types du catalogue repris. Les stades et les aéroports doublent leur
// ville : à l'échelle de la France, viser la ville suffit.
const KEPT = new Set(['capitale', 'ville', 'parc', 'monument', 'chateau', 'pont', 'musee', 'unesco', 'montagne', 'massif', 'ile', 'vallee', 'nature', 'lac', 'cascade']);
// Autour de Paris, un monument ou une ville de la petite couronne se vise en
// cliquant sur Paris : le lieu ne demande rien de plus que la capitale.
const PARIS = { lat: 48.8567, lng: 2.3522 };
const PARIS_RING_KM = 15;
// Lieux écartés à la main. Montsoreau, 400 habitants, doit ses pages
// Wikipédia à des robots. Le chemin des Révoires est à Monaco. Les
// fortifications de Vauban sont douze sites dispersés : aucun point ne les
// résume.
const LEFT_OUT = new Set(['Montsoreau', 'château de Montsoreau', 'château de Montsoreau - musée d\'Art contemporain', 'chemin des Révoires', 'Fortifications de Vauban']);

// Niveau d'une ville pour des joueurs qui connaissent la France. Le nombre
// de pages Wikipédia ne départage pas les villes françaises : des robots ont
// documenté Vesoul autant qu'Avignon. La population fait le tri, et les
// lectures sur 60 jours (views, relevées pour les villes de moins de 30 000
// habitants) font entrer les petites villes célèbres : Chamonix, Lourdes,
// Saint-Tropez.
// Connues : les villes de plus de 140 000 habitants. Moyennes : plus de
// 40 000 habitants, ou une petite ville très lue. Difficiles : le reste.
export function franceCityTier({ pop = 0, views = 0 }) {
  if (pop >= 140_000) return 1;
  if (pop >= 40_000 || views >= 25_000) return 2;
  return 3;
}
// Une ville à moins de 12 km d'une ville plus peuplée se vise en cliquant
// sur celle-ci : Villeurbanne sur Lyon, Villeneuve-d'Ascq sur Lille.
const SUBURB_KM = 12;

// Niveau d'un site ou d'un lieu de nature : les seuils de la partie
// Classique, abaissés d'un tiers. Un site français a moins de pages qu'un
// site mondial de même renom chez des joueurs français.
const SITE_CUTS = { known: 60, medium: 35 };
const siteTier = ({ links = 0 }) => (links >= SITE_CUTS.known ? 1 : links >= SITE_CUTS.medium ? 2 : 3);

// Les 13 régions sont connues de tous. Les départements sont difficiles,
// sauf les plus parlants, listés ici.
const KNOWN_DEPARTEMENTS = new Set([
  'Nord', 'Pas-de-Calais', 'Finistère', 'Gironde', 'Bouches-du-Rhône', 'Alpes-Maritimes', 'Corse-du-Sud', 'Haute-Corse',
  'Bas-Rhin', 'Haut-Rhin', 'Savoie', 'Haute-Savoie', 'Var', 'Landes', 'Vendée', 'Manche', 'Calvados', 'Rhône',
  'Haute-Garonne', 'Hérault', 'Pyrénées-Orientales', 'Pyrénées-Atlantiques', 'Seine-Saint-Denis', 'Charente-Maritime',
  'Dordogne', 'Ardèche', 'Morbihan', 'Loire-Atlantique', 'Moselle', 'Isère',
]);
// Paris est déjà une ville du catalogue : le département ferait doublon.
const SKIPPED_DEPARTEMENTS = new Set(['75']);

// Un contour garde au plus ce nombre de points, comme les contours du
// catalogue mondial.
const MAX_POINTS = 260;
// Une île de moins de 30 km² n'apporte rien au score et alourdit le fichier.
const MIN_RING_KM2 = 30;

async function cached(name) {
  const path = join(CACHE, name);
  const fresh = await stat(path).then((s) => s.size > 0).catch(() => false);
  if (!fresh) {
    const res = await fetch(`${BASE}/${name}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`france-geojson a répondu ${res.status} pour ${name}`);
    await mkdir(CACHE, { recursive: true });
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
  }
  return JSON.parse(await readFile(path, 'utf8'));
}

const readJson = async (name) => JSON.parse(await readFile(join(ROOT, 'catalog', name), 'utf8'));

// Surface d'un anneau en km², à plat autour de sa latitude moyenne.
function ringKm2(ring) {
  const lat = ring.reduce((sum, [, y]) => sum + y, 0) / ring.length;
  const kx = KM_PER_DEG_LNG * Math.cos(lat * RAD);
  let twice = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) twice += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(twice / 2) * kx * KM_PER_DEG_LAT;
}

// Douglas-Peucker à plat, en km autour du centre de l'anneau.
function simplify(ring, toleranceKm) {
  if (ring.length < 5) return ring;
  const lat = ring.reduce((sum, [, y]) => sum + y, 0) / ring.length;
  const kx = KM_PER_DEG_LNG * Math.cos(lat * RAD);
  const flat = ring.map(([x, y]) => [x * kx, y * KM_PER_DEG_LAT]);
  const keep = new Uint8Array(ring.length);
  keep[0] = 1;
  keep[ring.length - 1] = 1;
  const stack = [[0, ring.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    const [ax, ay] = flat[first];
    const [bx, by] = flat[last];
    const dx = bx - ax;
    const dy = by - ay;
    const length2 = dx * dx + dy * dy;
    let worst = 0;
    let index = -1;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = flat[i];
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > worst) {
        worst = d;
        index = i;
      }
    }
    if (index !== -1 && worst > toleranceKm) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}

const round4 = (x) => Math.round(x * 10_000) / 10_000;

// Contour d'une région ou d'un département : ses anneaux extérieurs, allégés
// jusqu'à tenir en MAX_POINTS points en tout.
function outlineOf(geometry) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const rings = polygons.map((polygon) => polygon[0]).filter((ring) => ringKm2(ring) >= MIN_RING_KM2);
  rings.sort((a, b) => ringKm2(b) - ringKm2(a));
  for (let tolerance = 0.25; ; tolerance *= 1.3) {
    const light = rings.map((ring) => simplify(ring, tolerance)).filter((ring) => ring.length >= 4);
    if (light.reduce((sum, ring) => sum + ring.length, 0) <= MAX_POINTS) return light.map((ring) => ring.map(([x, y]) => [round4(x), round4(y)]));
  }
}

// Centre de la boîte d'un contour, ramené dedans s'il tombe dehors.
function targetOf(rings) {
  const [lngs, lats] = [rings[0].map(([x]) => x), rings[0].map(([, y]) => y)];
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const lng = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  return anchorInside(rings, round4(lat), round4(lng));
}

const capitalize = (text) => text.charAt(0).toLocaleUpperCase('fr') + text.slice(1);

async function main() {
  const [catalog, zones, shapes, texts] = await Promise.all(['catalog.json', 'zones.json', 'shapes.json', 'texts.json'].map(readJson));
  let places = [];

  for (const pin of catalog.pins) {
    if (pin.subtitle !== 'France' || !KEPT.has(pin.category) || !inMetro(pin) || LEFT_OUT.has(pin.title)) continue;
    const isParis = pin.ext_id === 'Q90';
    if (!isParis && haversineKm(pin.lat, pin.lng, PARIS.lat, PARIS.lng) < PARIS_RING_KM) continue;
    const city = pin.category === 'ville' || pin.category === 'capitale';
    const zone = zones.zones[pin.ext_id];
    const shape = shapes.shapes[pin.ext_id];
    const text = texts.texts[pin.ext_id];
    const target = zone ? (shape ? anchorInside(shape, zone.lat, zone.lng) : zone) : pin;
    places.push({
      ext_id: pin.ext_id,
      category: pin.category === 'capitale' ? 'ville' : pin.category,
      title: capitalize(pin.title),
      lat: round4(target.lat),
      lng: round4(target.lng),
      tier: isParis ? 1 : city ? franceCityTier(pin) : siteTier(pin),
      ...(city ? { pop: pin.pop ?? 0 } : {}),
      ...(zone ? { zone: { a: zone.a, b: zone.b, rot: zone.rot } } : {}),
      ...(shape ? { shape } : {}),
      ...(text ? { text: text.text, page: text.page } : {}),
    });
  }

  const regions = await cached(GEO_FILES.regions);
  for (const feature of regions.features) {
    const shape = outlineOf(feature.geometry);
    places.push({
      ext_id: `fr-region-${feature.properties.code}`,
      category: 'region',
      title: feature.properties.nom,
      ...targetOf(shape),
      tier: 1,
      shape,
    });
  }

  const departements = await cached(GEO_FILES.departements);
  for (const feature of departements.features) {
    const { code, nom } = feature.properties;
    if (SKIPPED_DEPARTEMENTS.has(code)) continue;
    const shape = outlineOf(feature.geometry);
    places.push({
      ext_id: `fr-departement-${code}`,
      category: 'departement',
      title: nom,
      ...targetOf(shape),
      tier: KNOWN_DEPARTEMENTS.has(nom) ? 2 : 3,
      shape,
    });
  }

  // Banlieues : la ville voisine plus peuplée les couvre déjà.
  const cities = places.filter((p) => p.category === 'ville');
  const suburbs = new Set(cities.filter((city) => cities.some((other) => other.pop > city.pop
    && haversineKm(city.lat, city.lng, other.lat, other.lng) < SUBURB_KM)).map((city) => city.ext_id));
  places = places.filter((p) => !suburbs.has(p.ext_id)).map(({ pop, ...place }) => place);

  const missing = [...KNOWN_DEPARTEMENTS].filter((name) => !places.some((p) => p.category === 'departement' && p.title === name));
  if (missing.length) throw new Error(`Départements inconnus dans KNOWN_DEPARTEMENTS : ${missing.join(', ')}`);

  const out = {
    source: 'Wikidata (CC0), OpenStreetMap (ODbL), Wikipédia (CC BY-SA 4.0), IGN Admin Express via france-geojson (Licence Ouverte)',
    built_at: new Date().toISOString().slice(0, 16),
    places,
  };
  await writeFile(OUT, JSON.stringify(out) + '\n');
  const count = (filter) => places.filter(filter).length;
  console.log(`${places.length} lieux : ${count((p) => p.category === 'ville')} villes, ${count((p) => p.category === 'region')} régions, `
    + `${count((p) => p.category === 'departement')} départements, ${count((p) => !['ville', 'region', 'departement'].includes(p.category))} sites et lieux de nature.`);
  for (const tier of [1, 2, 3]) console.log(`niveau ${tier} : ${count((p) => p.tier === tier)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
