// Géométrie des contours réels : un lieu étendu est une liste d'anneaux
// [lng, lat]. Les calculs se font à plat, en km autour du point étudié.
// L'erreur reste sous 1 % tant que le bord est à moins de quelques
// centaines de km, ce qui couvre tous les lieux du catalogue.

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;

const wrap = (deg) => ((deg + 540) % 360) - 180;

// Distance en km d'un point au contour, 0 s'il tombe dans un anneau.
export function outsideRingsKm(rings, lat, lng) {
  const kx = KM_PER_DEG_LNG * Math.cos((lat * Math.PI) / 180);
  let nearest = Infinity;
  for (const ring of rings) {
    const points = ring.map(([pLng, pLat]) => [wrap(pLng - lng) * kx, (pLat - lat) * KM_PER_DEG_LAT]);
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[j];
      // Lancer de rayon vers l'est : un nombre impair de bords croisés
      // veut dire que le point est dans l'anneau.
      if ((ay > 0) !== (by > 0) && ax + ((0 - ay) * (bx - ax)) / (by - ay) > 0) inside = !inside;
      const dx = bx - ax;
      const dy = by - ay;
      const length2 = dx * dx + dy * dy;
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2));
      nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy));
    }
    if (inside) return 0;
  }
  return nearest;
}

// Point de visée d'un contour : le centre proposé s'il est dedans, sinon le
// milieu de la plus large traversée du premier anneau à la latitude de son
// centre. Le centre de l'ovale d'un lac en croissant tombe sur la rive : la
// cible doit rester sur le lac.
export function anchorInside(rings, lat, lng) {
  if (outsideRingsKm(rings, lat, lng) === 0) return { lat, lng };
  const ring = rings[0];
  const lats = ring.map((p) => p[1]);
  const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const crossings = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[j];
    if ((ay > midLat) !== (by > midLat)) crossings.push(ax + ((midLat - ay) * (bx - ax)) / (by - ay));
  }
  crossings.sort((a, b) => a - b);
  let best = null;
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    const width = crossings[i + 1] - crossings[i];
    if (!best || width > best.width) best = { width, lng: (crossings[i] + crossings[i + 1]) / 2 };
  }
  return best ? { lat: Number(midLat.toFixed(4)), lng: Number(best.lng.toFixed(4)) } : { lat, lng };
}
