// Relève le contour réel des lieux étendus (île, lac, parc, pays insulaire,
// site naturel, vallée, massif) pour que la zone du score plein suive leur
// forme au lieu d'un ovale.
//
//   node scripts/build-shapes.mjs            ne traite que les lieux nouveaux
//   node scripts/build-shapes.mjs --retry    retente aussi les lieux sans contour
//
// Deux services d'OpenStreetMap se relaient. Overpass retrouve l'objet à
// partir de l'identifiant Wikidata du lieu. Nominatim renvoie ensuite son
// contour déjà allégé, ce qu'Overpass ne sait pas faire : la côte de la
// Crète passe de dizaines de milliers de points à 150.
//
// Résultat dans catalog/shapes.json. Seuls les lieux qui ont déjà un ovale
// dans catalog/zones.json sont traités : ce sont ceux dont l'objet
// OpenStreetMap est connu et vérifié.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'catalog', 'catalog.json');
const ZONES = join(ROOT, 'catalog', 'zones.json');
const OUT = join(ROOT, 'catalog', 'shapes.json');
const OVERPASS = 'https://overpass-api.de/api/interpreter';
const NOMINATIM = 'https://nominatim.openstreetmap.org/lookup';
const USER_AGENT = 'punaise-catalog-builder/1.0 (hobby geography game)';
const BATCH = 100;

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;
// Un contour garde au plus ce nombre de points, toutes parties confondues.
const MAX_POINTS = 260;
const MAX_RINGS = 14;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const wrap = (deg) => ((deg + 540) % 360) - 180;

// ---- Géométrie plane, en km --------------------------------------------------

function ringArea(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

function centerOf(points) {
  let x = 0;
  let y = 0;
  for (const point of points) {
    x += point[0];
    y += point[1];
  }
  return [x / points.length, y / points.length];
}

function distToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Douglas-Peucker : ne garde que les points qui s'écartent du tracé de plus
// de tolerance km.
function simplify(points, tolerance) {
  if (points.length < 4) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let worst = 0;
    let index = -1;
    for (let i = first + 1; i < last; i++) {
      const d = distToSegment(points[i], points[first], points[last]);
      if (d > worst) {
        worst = d;
        index = i;
      }
    }
    if (index !== -1 && worst > tolerance) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

// Contour d'un lieu à partir des géométries candidates. Renvoie une liste
// d'anneaux [lng, lat], ou null si rien d'utilisable.
function shapeFor(zone, geometries) {
  const kx = KM_PER_DEG_LNG * Math.cos((zone.lat * Math.PI) / 180);
  const toKm = ([lng, lat]) => [wrap(lng - zone.lng) * kx, (lat - zone.lat) * KM_PER_DEG_LAT];
  // Un anneau trop loin de l'ovale vient d'un objet mal étiqueté.
  const reach = Math.max(150, zone.a * 1.6);

  let best = null;
  for (const geometry of geometries) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    // Seul le bord extérieur compte : une île dans un lac reste dans le lac.
    const rings = polygons
      .map((polygon) => polygon[0].map(toKm))
      .filter((ring) => ring.length >= 4 && Math.hypot(...centerOf(ring)) <= reach)
      .map((ring) => ({ ring, area: ringArea(ring) }));
    const area = rings.reduce((sum, r) => sum + r.area, 0);
    // Plusieurs objets portent parfois le même identifiant (le lac entier
    // et sa moitié péruvienne) : le plus grand l'emporte.
    if (rings.length && (!best || area > best.area)) best = { rings, area };
  }
  if (!best) return null;

  const largest = Math.max(...best.rings.map((r) => r.area));
  const kept = best.rings
    .filter((r) => r.area >= largest * 0.004)
    .sort((a, b) => b.area - a.area)
    .slice(0, MAX_RINGS);

  let tolerance = Math.min(8, Math.max(0.15, 0.012 * Math.sqrt(best.area)));
  let simple;
  for (;;) {
    simple = kept.map((r) => simplify(r.ring, tolerance)).filter((ring) => ring.length >= 4);
    if (simple.reduce((sum, ring) => sum + ring.length, 0) <= MAX_POINTS) break;
    tolerance *= 1.5;
  }
  if (simple.length === 0) return null;
  return simple.map((ring) => ring.map(([x, y]) => [
    Number((zone.lng + x / kx).toFixed(4)),
    Number((zone.lat + y / KM_PER_DEG_LAT).toFixed(4)),
  ]));
}

// ---- OpenStreetMap -----------------------------------------------------------

async function retrying(label, request, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    const res = await request().catch(() => ({ ok: false, status: 'aucune réponse' }));
    if (res.ok) return res.json();
    if (attempt >= attempts) throw new Error(`${label} a répondu ${res.status}`);
    await pause(15000 * attempt);
  }
}

// Objets OpenStreetMap qui portent chaque identifiant Wikidata.
async function findObjects(ids) {
  const query = `[out:json][timeout:240];
    wr["wikidata"~"^(${ids.join('|')})$"];
    convert el ::id=id(),kind=type(),wikidata=t["wikidata"];
    out;`;
  const data = await retrying('Overpass', () => fetch(OVERPASS, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(260_000),
  }));
  const byId = new Map();
  for (const element of data.elements ?? []) {
    const id = element.tags?.wikidata;
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push((element.tags.kind === 'relation' ? 'R' : 'W') + element.id);
  }
  // Les relations d'abord : ce sont elles qui portent les contours fermés.
  for (const list of byId.values()) list.sort().splice(4);
  return byId;
}

// Contours allégés de 50 objets au plus, par leur identifiant OpenStreetMap.
async function fetchOutlines(osmIds) {
  const outlines = new Map();
  const lookup = async (ids, attempts) => {
    const params = new URLSearchParams({
      osm_ids: ids.join(','),
      format: 'geojson',
      polygon_geojson: '1',
      polygon_threshold: '0.003',
    });
    const data = await retrying('Nominatim', () => fetch(`${NOMINATIM}?${params}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(60_000),
    }), attempts);
    for (const feature of data.features ?? []) {
      const key = (feature.properties.osm_type === 'relation' ? 'R' : 'W') + feature.properties.osm_id;
      outlines.set(key, feature.geometry);
    }
    // Nominatim demande au plus une requête par seconde.
    await pause(1200);
  };
  for (let i = 0; i < osmIds.length; i += 50) {
    const chunk = osmIds.slice(i, i + 50);
    try {
      await lookup(chunk, 2);
    } catch {
      // Un seul contour trop lourd fait échouer les 50 : on les repasse un
      // par un, et seul le fautif reste sans contour.
      for (const id of chunk) await lookup([id], 1).catch(() => console.error(`  contour ${id} trop lourd pour Nominatim`));
    }
  }
  return outlines;
}

async function main() {
  const retry = process.argv.includes('--retry');
  const zones = JSON.parse(await readFile(ZONES, 'utf8')).zones;
  const pins = JSON.parse(await readFile(CATALOG, 'utf8')).pins.filter((p) => zones[p.ext_id]);
  const shapes = await readFile(OUT, 'utf8').then((text) => JSON.parse(text).shapes, () => ({}));
  const todo = pins.filter((p) => !(p.ext_id in shapes) || (retry && shapes[p.ext_id] === null));
  console.log(`${pins.length} lieux avec ovale, ${todo.length} contours à relever`);

  const save = () => writeFile(OUT, JSON.stringify({
    source: 'Contours OpenStreetMap (ODbL), allégés par Nominatim',
    built_at: new Date().toISOString().slice(0, 16),
    shapes,
  }) + '\n');

  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    let objects;
    let outlines;
    try {
      objects = await findObjects(batch.map((p) => p.ext_id));
      outlines = await fetchOutlines([...objects.values()].flat());
    } catch (err) {
      console.error(`lot ${i / BATCH + 1} abandonné (${err.message}), à relancer plus tard`);
      continue;
    }
    let found = 0;
    for (const pin of batch) {
      const geometries = (objects.get(pin.ext_id) ?? []).map((key) => outlines.get(key)).filter(Boolean);
      // null = pas de contour fermé : le jeu garde l'ovale.
      shapes[pin.ext_id] = shapeFor(zones[pin.ext_id], geometries);
      if (shapes[pin.ext_id]) found += 1;
    }
    await save();
    console.log(`lot ${i / BATCH + 1} : ${found} contours sur ${batch.length}`);
    await pause(3000);
  }

  const done = pins.filter((p) => shapes[p.ext_id]).length;
  console.log(`total : ${done} lieux avec contour sur ${pins.length} -> ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
