// Ce que le serveur lit d'une requête avant de la traiter : son chemin et
// l'adresse de celui qui l'envoie. Les deux viennent de l'extérieur, et une
// valeur inattendue ne doit ni arrêter le processus ni ouvrir une porte.

// Chemin d'une requête, sans ses paramètres. Renvoie null pour une adresse
// que l'URL refuse : "//" seul désigne un hôte vide, et new URL lève.
export function pathOf(rawUrl) {
  try {
    return new URL(rawUrl, 'http://local').pathname;
  } catch {
    return null;
  }
}

// Adresse du visiteur, qui sert de clé aux limites de débit. Derrière
// Cloudflare, elle est dans CF-Connecting-IP, que Cloudflare écrit lui-même.
// La première entrée de X-Forwarded-For, elle, vient du visiteur : s'y fier
// lui laissait choisir sa clé, donc sortir de toute limite. À défaut de
// l'en-tête de Cloudflare, la dernière entrée est celle qu'a ajoutée le
// relais le plus proche.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const direct = String(req.headers['cf-connecting-ip'] || '').trim();
    if (direct) return direct;
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((hop) => hop.trim()).filter(Boolean);
    if (hops.length) return hops.at(-1);
  }
  return req.socket?.remoteAddress || 'inconnu';
}

// Valeur d'un cookie ou morceau de chemin : le texte décodé, ou null s'il est
// mal encodé. decodeURIComponent lève sur "%E0" seul.
export function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}
