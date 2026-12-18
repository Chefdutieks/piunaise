// Mode Live : un salon entre amis. Un joueur ouvre le salon et partage son
// code de quatre lettres, les autres le rejoignent. Au départ, tout le salon
// joue les mêmes 10 lieux en même temps. Un lieu se ferme quand chacun a
// répondu ou quand le temps est écoulé. Le classement du salon s'affiche
// alors quelques secondes, puis le lieu suivant s'ouvre pour tout le monde.
//
// Le serveur tient l'horloge. Il n'a pas de minuterie : chaque lecture du
// salon fait avancer la partie jusqu'à l'instant présent (advance), et les
// pages relisent le salon chaque seconde. Une partie de salon est une partie
// jetable, comme une partie d'essai : elle ne compte ni au classement ni
// dans les stats, et ne consomme aucun lieu de la partie du jour.

import { randomInt } from 'node:crypto';
import { db, tx } from './db.js';
import { dropFranceLive, ensureFranceLive, franceAnswers, franceShow, franceLivePrompt, franceSize, getFranceState, recordFrance } from './france.js';
import { ensureLiveGame, GameError, getState, promptOf, recordGuess, speedFor } from './game.js';

// Lettres d'un code : ni I ni O, qu'on confond avec 1 et 0.
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
export const CODE = /^[A-Z]{4}$/;
export const LIVE = {
  maxPlayers: 12,
  // Compte à rebours entre l'appui sur "Lancer" et le premier lieu.
  countdownMs: 4000,
  // Pause entre deux lieux : le classement et les punaises de tout le salon.
  pauseMs: 10000,
  // Marge laissée à la réponse envoyée seule par la page à la fin du temps.
  closeGraceMs: 2000,
  // Un salon jamais lancé n'accepte plus personne au bout de deux heures.
  lobbyMs: 2 * 3600e3,
};

// Réglages que l'hôte choisit avant le départ. La première valeur de chaque
// liste est celle d'un salon neuf : la partie du jour, en salon.
export const SETTINGS = {
  // Carte jouée : le monde, ou la France avec les lieux du mode France.
  map: ['monde', 'france'],
  count: [10, 5, 15],
  seconds: [30, 15, 60],
  level: ['mix', 'connus', 'difficiles'],
  theme: ['tous', 'villes', 'pays', 'sites', 'nature'],
};
const DEFAULT_SETTINGS = Object.fromEntries(Object.entries(SETTINGS).map(([key, values]) => [key, values[0]]));

// Garde les réglages connus d'une demande, et seulement eux.
export function cleanSettings(asked, base = DEFAULT_SETTINGS) {
  const out = { ...base };
  for (const [key, values] of Object.entries(SETTINGS)) {
    if (asked?.[key] === undefined) continue;
    const value = values.find((v) => String(v) === String(asked[key]));
    if (value === undefined) throw new GameError('Réglage inconnu.');
    out[key] = value;
  }
  return out;
}

const roomStmt = db.prepare('SELECT code, game, host_id, created_at, settings, round, round_at, ended_at FROM live_rooms WHERE code = ?');
const settingsStmt = db.prepare('UPDATE live_rooms SET settings = ? WHERE code = ? AND round IS NULL');
const insertRoomStmt = db.prepare('INSERT INTO live_rooms (code, game, host_id, created_at) VALUES (?, ?, ?, ?)');
const playersStmt = db.prepare(`
  SELECT lp.user_id, u.pseudo FROM live_players lp JOIN users u ON u.id = lp.user_id
  WHERE lp.code = ? ORDER BY lp.joined_at, lp.user_id`);
const joinStmt = db.prepare('INSERT INTO live_players (code, user_id, joined_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
const leaveStmt = db.prepare('DELETE FROM live_players WHERE code = ? AND user_id = ?');
const setHostStmt = db.prepare('UPDATE live_rooms SET host_id = ? WHERE code = ?');
const dropRoomStmts = ['live_players', 'live_rooms'].map((table) => db.prepare(`DELETE FROM ${table} WHERE code = ?`));
const startStmt = db.prepare('UPDATE live_rooms SET round = 0, round_at = ? WHERE code = ? AND round IS NULL');
const nextRoundStmt = db.prepare('UPDATE live_rooms SET round = ?, round_at = ? WHERE code = ?');
const endStmt = db.prepare('UPDATE live_rooms SET ended_at = ? WHERE code = ?');
const showStmt = db.prepare('INSERT INTO progress (user_id, date, idx, shown_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
const answersStmt = db.prepare('SELECT user_id, idx, points, missed, lat, lng FROM guesses WHERE date = ?');
const sizeStmt = db.prepare('SELECT COUNT(*) AS n FROM daily_pins WHERE date = ?');

// Ce qui change d'une carte à l'autre : le tirage, l'état d'un joueur, le
// lieu montré, la note d'une réponse, les réponses du salon et la taille de
// la partie. Le reste du salon est le même.
const ENGINES = {
  monde: {
    draw: ensureLiveGame,
    state: getState,
    prompt: promptOf,
    record: recordGuess,
    answers: (key) => answersStmt.all(key),
    size: async (key) => Number((await sizeStmt.get(key)).n),
    show: (userId, key, idx, at) => showStmt.run(userId, key, idx, at),
  },
  france: {
    draw: ensureFranceLive,
    state: getFranceState,
    prompt: franceLivePrompt,
    record: recordFrance,
    answers: franceAnswers,
    size: franceSize,
    show: franceShow,
  },
};
const engineOf = (room) => ENGINES[room.settings.map];
const oldRoomsStmt = db.prepare('SELECT code, game FROM live_rooms WHERE created_at < ?');

const num = (value) => (value == null ? null : Number(value));
const roomOf = async (code) => {
  const row = await roomStmt.get(code);
  if (!row) return null;
  return {
    ...row,
    settings: cleanSettings(row.settings ? JSON.parse(row.settings) : {}),
    created_at: num(row.created_at),
    round: num(row.round),
    round_at: num(row.round_at),
    ended_at: num(row.ended_at),
  };
};

// Lit un code tapé par un joueur : "abcd" ou " ABCD " passent.
export const cleanCode = (value) => String(value ?? '').trim().toUpperCase();

async function requireRoom(code) {
  const room = CODE.test(code) ? await roomOf(code) : null;
  if (!room) throw new GameError('Ce salon n\'existe pas. Vérifie le code.', 404);
  return room;
}

// Ouvre un salon. Son créateur en est l'hôte : lui seul lance la partie.
export async function createRoom(userId, at = Date.now()) {
  return tx(async () => {
    let code;
    do {
      code = Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    } while (await roomStmt.get(code));
    await insertRoomStmt.run(code, `live-${code}-${at}`, userId, at);
    await joinStmt.run(code, userId, at);
    return code;
  });
}

// Entre dans un salon. Un joueur déjà inscrit y revient, même en pleine
// partie. Les autres n'entrent qu'avant le départ.
export async function joinRoom(userId, code, at = Date.now()) {
  return tx(async () => {
    const room = await requireRoom(code);
    const players = await playersStmt.all(code);
    if (players.some((p) => Number(p.user_id) === userId)) return code;
    if (room.round != null) throw new GameError('La partie de ce salon a déjà commencé.', 409);
    if (at - room.created_at > LIVE.lobbyMs) throw new GameError('Ce salon a expiré. Ouvres-en un autre.', 410);
    if (players.length >= LIVE.maxPlayers) throw new GameError(`Ce salon est plein : ${LIVE.maxPlayers} joueurs au plus.`, 409);
    await joinStmt.run(code, userId, at);
    return code;
  });
}

// Quitte un salon avant le départ. L'hôte qui part passe la main au joueur
// arrivé après lui, et le dernier à partir ferme le salon. En pleine partie,
// un joueur qui s'en va reste inscrit : ses lieux valent zéro.
export async function leaveRoom(userId, code) {
  return tx(async () => {
    const room = await requireRoom(code);
    if (room.round != null) return;
    await leaveStmt.run(code, userId);
    const [next] = await playersStmt.all(code);
    if (!next) {
      for (const stmt of dropRoomStmts) await stmt.run(code);
    } else if (Number(room.host_id) === userId) {
      await setHostStmt.run(next.user_id, code);
    }
  });
}

// L'hôte change les réglages du salon, avant le départ seulement.
export async function setSettings(userId, code, asked) {
  return tx(async () => {
    const room = await requireRoom(code);
    if (Number(room.host_id) !== userId) throw new GameError('Seul l\'hôte du salon choisit les réglages.', 403);
    if (room.round != null) throw new GameError('La partie de ce salon a déjà commencé.', 409);
    await settingsStmt.run(JSON.stringify(cleanSettings(asked, room.settings)), code);
  });
}

// L'hôte lance la partie : le premier lieu s'ouvre après le compte à rebours.
export async function startRoom(userId, code, at = Date.now()) {
  return tx(async () => {
    const room = await requireRoom(code);
    if (Number(room.host_id) !== userId) throw new GameError('Seul l\'hôte du salon lance la partie.', 403);
    if (room.round != null) return;
    // Le tirage se fait ici, pour que le premier lieu ne coûte rien au chrono.
    await engineOf(room).draw(room.game, room.settings);
    const opensAt = at + LIVE.countdownMs;
    await startStmt.run(opensAt, code);
    for (const p of await playersStmt.all(code)) await engineOf(room).show(p.user_id, room.game, 0, opensAt);
  });
}

// Fait avancer la partie du salon jusqu'à l'instant at. Un lieu se ferme
// quand tous les joueurs ont répondu, ou à la fin du temps. Les absents y
// reçoivent une réponse vide, qui vaut zéro. Le lieu suivant s'ouvre après
// la pause du classement, avec le même départ du chrono pour tous.
async function advance(code, at) {
  return tx(async () => {
    let room = await requireRoom(code);
    const players = await playersStmt.all(code);
    const engine = engineOf(room);
    const total = room.round == null ? 0 : await engine.size(room.game);
    while (room.round != null && room.ended_at == null && at >= room.round_at) {
      const answered = new Set((await engine.answers(room.game))
        .filter((a) => Number(a.idx) === room.round).map((a) => Number(a.user_id)));
      const deadline = room.round_at + room.settings.seconds * 1000 + LIVE.closeGraceMs;
      const everyone = players.every((p) => answered.has(Number(p.user_id)));
      if (!everyone && at < deadline) break;
      // Tous ont répondu : le lieu se ferme maintenant. Sinon, à la limite.
      const closedAt = everyone ? at : deadline;
      for (const p of players) {
        if (!answered.has(Number(p.user_id))) await engine.record(Number(p.user_id), room.game, room.round, null, null, { speed: speedFor(room.settings.seconds) });
      }
      if (room.round + 1 >= total) {
        await endStmt.run(closedAt, code);
      } else {
        const opensAt = closedAt + LIVE.pauseMs;
        await nextRoundStmt.run(room.round + 1, opensAt, code);
        for (const p of players) await engine.show(p.user_id, room.game, room.round + 1, opensAt);
      }
      room = await roomOf(code);
    }
    return { room, players };
  });
}

// Moment de la partie : lobby (on attend l'hôte), countdown (avant le premier
// lieu), play (un lieu est ouvert), pause (classement entre deux lieux), end.
const phaseOf = (room, at) => {
  if (room.round == null) return 'lobby';
  if (room.ended_at != null) return 'end';
  if (at < room.round_at) return room.round === 0 ? 'countdown' : 'pause';
  return 'play';
};

// État du salon vu par un joueur. Le lieu ouvert n'apparaît qu'une fois son
// chrono parti, et seulement pour un joueur qui n'y a pas encore répondu.
export async function roomState(userId, code, at = Date.now()) {
  const { room, players } = await advance(code, at);
  const seat = players.find((p) => Number(p.user_id) === userId);
  if (!seat) throw new GameError('Tu ne fais pas partie de ce salon.', 403);
  const phase = phaseOf(room, at);
  const started = room.round != null;
  const engine = engineOf(room);
  const game = started ? await engine.state(userId, room.game, { open: false }) : null;
  const answers = started ? await engine.answers(room.game) : [];
  // Dernier lieu fermé : celui d'avant pendant une pause, le dernier à la fin.
  const lastClosed = phase === 'end' ? (game?.total ?? 0) - 1 : phase === 'pause' || phase === 'play' ? room.round - 1 : -1;
  const ranking = players.map((p) => {
    const id = Number(p.user_id);
    const mine = answers.filter((a) => Number(a.user_id) === id);
    const last = mine.find((a) => Number(a.idx) === lastClosed);
    const pin = (a) => ({
      points: Number(a.points),
      missed: Boolean(Number(a.missed)),
      ...(Number(a.missed) ? {} : { lat: Number(a.lat), lng: Number(a.lng) }),
    });
    return {
      pseudo: p.pseudo,
      me: id === userId,
      host: id === Number(room.host_id),
      score: mine.reduce((sum, a) => sum + Number(a.points), 0),
      // Points du dernier lieu fermé : null avant le premier.
      // Avec la punaise posée, que la pause montre sur la carte de tous : le
      // lieu est fermé, plus rien à cacher.
      last: last ? pin(last) : null,
      // La partie finie, la punaise de chacun sur chaque lieu, dans l'ordre
      // des lieux : l'écran de fin les montre lieu par lieu.
      ...(phase === 'end' ? { pins: [...mine].sort((x, y) => Number(x.idx) - Number(y.idx)).map(pin) } : {}),
      // A déjà répondu au lieu ouvert.
      answered: phase === 'play' && mine.some((a) => Number(a.idx) === room.round),
    };
  }).sort((a, b) => b.score - a.score);
  let current = null;
  if (phase === 'play' && game.done.length === room.round) {
    current = { ...(await engine.prompt(room.game, room.round)), elapsedSeconds: Math.max(0, (at - room.round_at) / 1000) };
  }
  return {
    code,
    phase,
    host: Number(room.host_id) === userId,
    round: room.round,
    // Dernier lieu fermé, -1 avant le premier.
    closed: lastClosed,
    // Secondes avant l'ouverture du prochain lieu, pendant le compte à rebours et la pause.
    opensIn: phase === 'countdown' || phase === 'pause' ? (room.round_at - at) / 1000 : null,
    maxPlayers: LIVE.maxPlayers,
    settings: room.settings,
    players: ranking,
    // La jauge de la page suit le temps par lieu du salon.
    game: game && { ...game, current, speed: speedFor(room.settings.seconds), live: true },
  };
}

// Réponse d'un joueur du salon au lieu ouvert.
export async function submitLiveGuess(userId, code, idx, lat, lng, at = Date.now()) {
  const { room, players } = await advance(code, at);
  if (!players.some((p) => Number(p.user_id) === userId)) throw new GameError('Tu ne fais pas partie de ce salon.', 403);
  if (phaseOf(room, at) !== 'play' || idx !== room.round) throw new GameError('Ce lieu est déjà fermé.', 409);
  await engineOf(room).record(userId, room.game, idx, lat, lng, { speed: speedFor(room.settings.seconds) });
}

// Salons de plus de deux jours : retirés avec leurs joueurs. Une partie
// Monde part avec les parties d'essai, dans purgeOldPractice. Une partie
// France est retirée ici, de ses propres tables.
export async function purgeOldRooms(at = Date.now()) {
  const old = await oldRoomsStmt.all(at - 2 * 86400e3);
  if (old.length === 0) return 0;
  await tx(async () => {
    for (const { code, game } of old) {
      await dropFranceLive(game);
      for (const stmt of dropRoomStmts) await stmt.run(code);
    }
  });
  return old.length;
}
