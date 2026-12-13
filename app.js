// Approval : valider d'un geste les paires « image + résultat » proposées par un modèle.
// Boutons de jugement, les mêmes dans les deux modes : ✓ juste, ✗ faux (ouvre l'édition),
// ? je ne sais pas, ⊘ écarter (image à ne pas apprendre), ↺ remet la paire à « non jugée ».
// Glissés (écran partagé, hors édition) : haut = suivante, bas = précédente, gauche = liste ;
// en liste, une carte glissée à droite s'ouvre dans l'écran partagé.
"use strict";

const $ = (id) => document.getElementById(id);
const VERDICTS = [
  ["ok", "✓", "Juste"], ["wrong", "✗", "Faux"], ["unknown", "?", "Je ne sais pas"],
  ["discard", "⊘", "Écarter"], ["reset", "↺", "Non jugée"],
];
const SWIPE = 60; // px avant qu'un glissé compte
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* stockage indisponible */ }
  },
};

const state = {
  settings: store.get("approval:settings", { repo: "trackplayhi/trackplay-models", token: "" }),
  device: store.get("approval:device", null) || Math.random().toString(36).slice(2, 8),
  queue: null, // { name, pairs: [{ id, image, text, boxes, confidence, reason }] }
  demo: false,
  judgments: {}, // id -> { id, text, verdict, at } de la famille de la file (« reset » : non jugée)
  index: 0, // paire de l'écran partagé, dans l'ordre de la file
  current: null,
  mode: store.get("approval:mode", "split"),
  shape: store.get("approval:shape", "oval"), // files « boîtes seules » : oval ou rect (affichage)
};
store.set("approval:device", state.device);

// ---- GitHub ----

async function github(path, options = {}) {
  const response = await fetch(`https://api.github.com/repos/${state.settings.repo}/${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.settings.token}`,
      Accept: options.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      ...(options.headers || {}),
    },
  });
  if (!response.ok) throw new Error(`GitHub ${response.status} : ${(await response.text()).slice(0, 120)}`);
  if (options.blob) return response.blob();
  return options.raw ? response.text() : response.json();
}

async function listQueues() {
  const files = await github("contents/queues");
  return files.filter((f) => f.name.endsWith(".json")).map((f) => f.name.replace(/\.json$/, ""))
    .sort().reverse();
}

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// ---- Jugements dans le dépôt : un fichier par famille (judgments/<famille>.json) ----
// Partagé par toutes les versions des files de la famille ; à chaque envoi, l'app relit le
// fichier, fusionne (pour une même image, le plus récent selon `at` l'emporte, « reset » compris),
// le réécrit trié par identifiant et recommence si quelqu'un l'a changé entre-temps.

function judgmentsPath(family = familyOf(state.queue)) { return `judgments/${family}.json`; }

function decodeBase64(text) {
  const binary = atob(text.replace(/\n/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

// Fichier `path` dans le dépôt : { list, sha } (vide s'il n'existe pas encore). Le chemin est
// fixé par l'appelant avant toute attente : changer de file pendant un envoi ne change pas de
// fichier.
async function readRemote(path) {
  const url = `https://api.github.com/repos/${state.settings.repo}/contents/${path}`;
  const headers = { Authorization: `Bearer ${state.settings.token}`, Accept: "application/vnd.github+json" };
  const response = await fetch(url, { headers, cache: "no-store" });
  if (response.status === 404) return { list: [], sha: null };
  if (!response.ok) throw new Error(`GitHub ${response.status}`);
  const file = await response.json();
  // Plus de 1 Mo : sans contenu ; lu par son sha (le texte de ce sha, jamais une copie en cache).
  const content = file.content || (await github(`git/blobs/${file.sha}`)).content;
  return { list: JSON.parse(decodeBase64(content)), sha: file.sha };
}

// Fusion : pour chaque image, le jugement le plus récent.
function mergeJudgments(target, list) {
  for (const j of list) {
    const mine = target[j.id];
    if (!mine || (j.at || "") > (mine.at || "")) target[j.id] = j;
  }
  return target;
}

// À l'ouverture d'une file : les jugements déjà dans le dépôt (autres versions, autres appareils).
async function pullJudgments() {
  if (state.demo || !state.settings.token) return;
  const key = judgmentsKey();
  try {
    const { list } = await readRemote(judgmentsPath());
    if (judgmentsKey() === key) { // même famille (même file, ou une autre version) toujours ouverte
      mergeJudgments(state.judgments, list);
      store.set(key, state.judgments);
      render();
    } else { // autre famille ouverte entre-temps : rangés avec leur famille seulement
      store.set(key, mergeJudgments(store.get(key, {}), list));
    }
  } catch (error) {
    toast(`Jugements du dépôt non lus : ${error.message}`);
  }
}

async function send() {
  const mine = Object.values(state.judgments);
  if (!mine.length) return toast("Aucun jugement à envoyer");
  if (state.demo) return toast(`Exemple : ${mine.length} jugements, rien n'est envoyé`);
  // Famille, fichier et clé fixés avant toute attente (audit APP-2).
  const family = familyOf(state.queue);
  const queueName = state.queue.name;
  const path = judgmentsPath(family);
  const key = judgmentsKey();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { list, sha } = await readRemote(path);
      const merged = mergeJudgments(Object.fromEntries(list.map((j) => [j.id, j])), mine);
      const sorted = Object.values(merged).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const response = await fetch(
        `https://api.github.com/repos/${state.settings.repo}/contents/${path}`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${state.settings.token}`, Accept: "application/vnd.github+json" },
          body: JSON.stringify({
            message: commitMessage(sorted, new Date(), family, queueName),
            content: base64(JSON.stringify(sorted, null, 1) + "\n"),
            ...(sha ? { sha } : {}),
          }),
        },
      );
      if (response.status === 409 || response.status === 422) continue; // changé entre-temps
      if (!response.ok) throw new Error(`GitHub ${response.status} : ${(await response.text()).slice(0, 120)}`);
      // Jugements faits pendant l'envoi gardés (le plus récent l'emporte).
      if (judgmentsKey() === key) {
        mergeJudgments(state.judgments, sorted);
        store.set(key, state.judgments);
        render();
      } else {
        store.set(key, mergeJudgments(store.get(key, {}), sorted));
      }
      return toast(`${mine.length} jugements envoyés (${family})`);
    } catch (error) {
      return toast(`Envoi impossible : ${error.message}`);
    }
  }
  toast("Envoi impossible : le fichier change sans cesse, réessaie");
}

// Message de commit facile à retrouver (préfixe « Approval · ») :
// « Approval · score-text : 214 jugements (171 ✓, 14 ✗, 10 ?, 5 ⊘), file score-text-v2 ».
function commitMessage(list, now, family, queueName) {
  const count = (v) => list.filter((j) => j.verdict === v).length;
  const judged = list.filter((j) => j.verdict !== "reset").length;
  return `Approval · ${family} : ${judged} jugements `
    + `(${count("ok")} ✓, ${count("wrong")} ✗, ${count("unknown")} ?, ${count("discard")} ⊘), `
    + `file ${queueName}\n\n`
    + `Appareil ${state.device}, ${now.toISOString().slice(0, 16).replace("T", " ")} UTC.\n`
    + `Fichier : ${judgmentsPath(family)}\n`;
}

// ---- File et jugements ----

// Famille d'une file : `family`, sinon son nom sans la version (« score-text-v3 » → « score-text »).
function familyOf(queue) { return queue.family || queue.name.replace(/-v\d+$/, ""); }

// Jugements gardés sur le téléphone par famille ; ceux d'avant (par file) y sont repris. Ceux des
// exemples à part : l'exemple Terrain a la famille `court` des vraies files (audit APP-1).
function judgmentsKey() {
  return `approval:${state.demo ? "demo:" : ""}judgments:${familyOf(state.queue)}`;
}

// Paires des exemples (sample/) : jamais parmi les jugements d'une vraie file.
const DEMO_ID = /^exemple-/;

function isJudged(j) { return Boolean(j) && j.verdict !== "reset"; }
function judgmentOf(pair) { return isJudged(state.judgments[pair.id]) ? state.judgments[pair.id] : null; }

function useQueue(queue, demo) {
  closeFix(); // correction de l'ancienne file abandonnée, jamais jugée dans la nouvelle (APP-3)
  state.queue = queue;
  state.demo = demo;
  state.judgments = store.get(judgmentsKey(), {});
  if (!demo) { // anciens jugements d'un exemple rangés avec une vraie famille : retirés
    const ids = Object.keys(state.judgments).filter((id) => DEMO_ID.test(id));
    for (const id of ids) delete state.judgments[id];
    if (ids.length) store.set(judgmentsKey(), state.judgments);
  }
  const old = `approval:${queue.name}:judgments`; // ancien stockage, par file
  const previous = store.get(old, null);
  if (previous) {
    mergeJudgments(state.judgments, Object.values(previous));
    store.set(judgmentsKey(), state.judgments);
    try { localStorage.removeItem(old); } catch { /* stockage indisponible */ }
  }
  // On ouvre sur la première paire non jugée.
  const first = queue.pairs.findIndex((p) => !judgmentOf(p));
  state.index = Math.max(0, first);
  render();
}

// File « boîtes seules » (`kind` : `boxes`, ballon…) : pas de valeur, seulement des boîtes.
function boxesMode() { return state.queue?.kind === "boxes"; }

// File « points » (`kind` : `points`, terrain : les 6 points du Jeu) : pas de valeur, des points
// posés au doigt, numérotés par `Polygon.orderCourt` (polygon.js).
function pointsMode() { return state.queue?.kind === "points"; }

// Ni valeur ni pavé : boîtes seules ou points.
function noText() { return boxesMode() || pointsMode(); }

// Nombre de points attendus (`count` de la file, 6 par défaut : le terrain).
function pointsCount() { return state.queue?.count ?? Polygon.COURT_POINTS; }

// Ce que dit une paire en mode points : « aucun point », « 6 points ».
function pointsLabel(points) {
  const n = points?.length || 0;
  return n === 0 ? "aucun point" : `${n} point${n > 1 ? "s" : ""}`;
}

// Points dans leur ordre : les 6 points du terrain numérotés (`Polygon.orderCourt`), sinon dans
// l'ordre du tour. `numbered` : leur numéro a un sens (terrain, tous posés).
function orderedPoints(points, pair) {
  const numbered = pointsCount() === Polygon.COURT_POINTS && points.length === pointsCount();
  const aspect = aspectOf(pair);
  return { points: numbered ? Polygon.orderCourt(points, aspect) : Polygon.ring(points, aspect), numbered };
}

// Points enregistrés : dans leur ordre, 4 décimales.
function savedPoints(points, pair) {
  return orderedPoints(points, pair).points.map((p) => p.map((v) => Math.round(v * 10000) / 10000));
}

// Largeur sur hauteur de l'image d'une paire (angles et distances en pixels) : mesurée au
// chargement de son image (écran partagé ou liste), sinon donnée par la file, sinon 16:9.
function aspectOf(pair) { return pair?.aspect || state.queue?.aspect || 16 / 9; }

function noteAspect(pair, image) {
  if (pair && image.naturalWidth && image.naturalHeight) pair.aspect = image.naturalWidth / image.naturalHeight;
}

// Ce que dit une paire en mode boîtes : « aucun ballon », « 1 ballon », « 2 ballons ».
function boxesLabel(boxes) {
  const object = state.queue.object || "objet";
  const n = boxes?.length || 0;
  return n === 0 ? `aucun ${object}` : `${n} ${object}${n > 1 ? "s" : ""}`;
}

// Ce qui est montré pour une image, partout (écran partagé, liste, point de départ de l'édition) :
// **J écrase M**. J, le jugement, porte sa propre valeur (juste : le texte et les boîtes validés ;
// corrigé : la correction ; écarté : rien) ; sans J (ou « ? »), M, la lecture de la file.
// `fromJ` : la valeur vient de J. Un jugement fait sur une autre version de la file est signalé
// (« jugé en v2 »), et si la lecture de cette file diffère (« v3 lit 4:18 »).
function validated(pair) {
  const j = judgmentOf(pair);
  const corrected = j?.verdict === "wrong"
    && (pointsMode() ? j.points != null : boxesMode() ? j.boxes != null : j.correct != null);
  const discarded = j?.verdict === "discard" || (j?.verdict === "wrong" && !corrected);
  const other = j?.queue && j.queue !== state.queue.name ? `jugé en ${versionOf(j.queue)}` : "";
  const notes = (...n) => n.filter(Boolean).join(" · ");
  if (discarded) {
    return { text: "—", boxes: [], zones: [], points: [], note: notes("écartée", other), discarded: true, fromJ: false };
  }
  const fromJ = Boolean(j) && (j.verdict === "ok" || corrected);
  const text = !fromJ ? pair.text : corrected && !noText() ? j.correct : (j.text ?? pair.text);
  const boxes = fromJ && j.boxes ? j.boxes : pair.boxes;
  const zones = (fromJ && j.ignore) || [];
  const points = (fromJ && j.points ? j.points : pair.points) || [];
  const differs = fromJ && other && !noText() && text !== pair.text
    ? `${versionOf(state.queue.name)} lit ${pair.text || "vide"}` : "";
  return {
    text: pointsMode() ? pointsLabel(points) : boxesMode() ? boxesLabel(boxes) : text, value: text, boxes, zones, points, fromJ,
    note: notes(corrected && "corrigé", other, differs),
  };
}

// Vidéo d'une paire : le début de son id (« <vidéo>/<image>/… »).
function videoOf(pair) { return pair.id.split("/")[0]; }

// Zones ignorées de la dernière image jugée avant `pair`, dans la même vidéo (ordre de la file) :
// celles d'une image qui en a, sinon rien.
function previousZones(pair) {
  const pairs = state.queue.pairs;
  for (let i = pairs.indexOf(pair) - 1; i >= 0; i--) {
    if (videoOf(pairs[i]) !== videoOf(pair)) continue;
    const zones = validated(pairs[i]).zones;
    if (zones.length) return zones;
  }
  return [];
}

// Version d'une file : « score-text-v2 » → « v2 ».
function versionOf(name) { return name.match(/-(v\d+)$/)?.[1] || name; }

// Valeur affichée : « vide » quand il n'y a rien à lire.
function shownText(v) { return v.text === "" ? "vide" : v.text; }

function pending() { return state.queue.pairs.filter((p) => !judgmentOf(p)); }

// Un jugement (J) porte sa valeur et sa file d'origine. Juste : la lecture, les boîtes et les
// points de M sont copiés dans J.
function judge(pair, verdict, extra = {}) {
  const boxes = verdict === "ok" && pair.boxes ? { boxes: roundBoxes(pair.boxes) } : {};
  const points = verdict === "ok" && pointsMode() ? { points: savedPoints(pair.points || [], pair) } : {};
  state.judgments[pair.id] = {
    id: pair.id, text: pair.text, verdict, ...boxes, ...points, ...extra, queue: state.queue.name,
    at: new Date().toISOString(),
  };
  store.set(judgmentsKey(), state.judgments);
  updateProgress();
}

// ↺ : la paire redevient « non jugée ».
function clearJudgment(id) {
  // Gardé comme « reset » daté : à l'envoi, il annule aussi un jugement déjà dans le dépôt.
  state.judgments[id] = { id, verdict: "reset", at: new Date().toISOString() };
  store.set(judgmentsKey(), state.judgments);
  updateProgress();
}

// Réglages : effacer les jugements « juste » (corrections et « ? » gardées), ou tous.
function clearJudgments(onlyOk) {
  if (!state.queue) return toast("Aucune file chargée");
  const queueIds = new Set(state.queue.pairs.map((p) => p.id));
  const ids = Object.values(state.judgments)
    .filter((j) => queueIds.has(j.id) && isJudged(j) && (!onlyOk || j.verdict === "ok")).map((j) => j.id);
  const question = onlyOk
    ? `Effacer les ${ids.length} « justes » de ${state.queue.name} ? Tes corrections et tes « ? » restent.`
    : `Effacer les ${ids.length} jugements de ${state.queue.name} ?`;
  if (!ids.length) return toast("Rien à effacer");
  if (!confirm(question)) return;
  for (const id of ids) clearJudgment(id);
  state.doneClosed = false;
  $("settings").close();
  render();
  toast(`${ids.length} jugements effacés`);
}

function updateProgress() {
  if (!state.queue) return;
  const total = state.queue.pairs.length;
  const done = total - pending().length;
  const rank = state.current ? `n° ${state.queue.pairs.indexOf(state.current) + 1} · ` : "";
  $("progress").textContent = `${rank}${done} / ${total} jugées${state.demo ? " (exemple)" : ""}`;
  const counts = { ok: 0, wrong: 0, unknown: 0, discard: 0 }; // jugements de cette file
  for (const p of state.queue.pairs) if (judgmentOf(p)) counts[judgmentOf(p).verdict]++;
  $("doneText").textContent = `${state.queue.name} terminée : ${counts.ok} justes, `
    + `${counts.wrong} fausses, ${counts.unknown} sans avis, ${counts.discard} écartées.`;
  $("done").hidden = done < total || state.doneClosed;
}

// ---- Écran partagé ----

// Noms des champs du tableau, pour dire d'où vient la paire.
const FIELDS = {
  home: "Score loc.", away: "Score vis.", score_home: "Score loc.", score_away: "Score vis.",
  game_clock: "Temps de jeu", period: "Période", fouls_home: "Fautes loc.", fouls_away: "Fautes vis.",
  timeouts_home: "Temps-morts loc.", timeouts_away: "Temps-morts vis.",
};

// « BCNA Geispolsheim · Temps de jeu · 20:55 » : salle, champ, moment dans la vidéo.
function whereText(pair) {
  const w = pair.where;
  if (!w) return "";
  const s = Math.floor(w.time_s);
  const time = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return [w.hall, w.field && (FIELDS[w.field] || w.field), time].filter(Boolean).join(" · ");
}

// Clip de contexte (±3 s autour de l'image, champ encadré) : joué en boucle à la place de l'image,
// zoomable comme elle ; un appui sans mouvement le referme.
async function playContext(pair) {
  if (!pair?.clip) return;
  const clip = $("clip");
  try {
    const blob = state.demo
      ? await (await fetch(`sample/${pair.clip}`)).blob()
      : await github(`contents/queues/${pair.clip}`, { raw: true, blob: true });
    resetZoom();
    if (clip.src) URL.revokeObjectURL(clip.src);
    clip.src = URL.createObjectURL(blob);
    // Image large (image entière de la zone de jeu) : son clip prend toute la place de l'image,
    // pas celle, étroite, d'un clip de vignette.
    const image = $("image");
    $("clipStage").classList.toggle("wide", image.naturalWidth > 1.5 * image.naturalHeight);
    $("clipStage").hidden = false;
    clipZoom.reset();
    $("overlay").hidden = true;
    await clip.play();
  } catch (error) {
    closeContext();
    toast(`Contexte indisponible : ${error.message}`);
  }
}

function closeContext() {
  if ($("clipStage").hidden) return;
  $("clip").pause();
  $("clipStage").hidden = true;
  clipZoom.reset();
  resetZoom();
  $("overlay").hidden = false;
}

function show(pair) {
  closeContext();
  if (pair !== state.current) resetZoom(); // nouvelle paire : image entière
  state.current = pair || null;
  $("answer").textContent = "";
  $("overlay").innerHTML = "";
  lightVerdicts($("verdicts"), pair);
  $("verdicts").hidden = !pair;
  if (!pair) {
    $("image").removeAttribute("src");
    $("reason").textContent = "File vide";
    return;
  }
  // Résultat affiché tout de suite, une fois l'image chargée (les boîtes suivent sa taille).
  const image = $("image");
  image.onload = () => {
    if (state.current !== pair) return;
    noteAspect(pair, image);
    fitImage();
    if (state.fix) renderFix();
    else reveal();
  };
  image.src = pair.image;
  if (image.complete && image.naturalWidth) {
    noteAspect(pair, image);
    reveal();
  }
  const confidence = pair.confidence != null && `confiance ${Math.round(pair.confidence * 100)} %`;
  $("reason").textContent = [pair.reason, confidence, whereText(pair)]
    .filter(Boolean).join(" · ");
  $("context").hidden = !pair.clip;
  updateProgress(); // rang de l'image affichée
}

// Paire `index` de la file dans l'écran partagé.
function showIndex(index) {
  state.index = Math.min(Math.max(0, index), state.queue.pairs.length - 1);
  show(state.queue.pairs[state.index]);
}

// Résultat de la paire : la version validée (corrigée en priorité), avec « corrigé » ou « écartée ».
function reveal() {
  const pair = state.current;
  if (!pair) return;
  const v = validated(pair);
  $("answer").textContent = shownText(v);
  $("answer").classList.toggle("label", noText() || v.text === "");
  $("answerNote").textContent = v.note;
  fitImage();
  if (pointsMode()) drawPoints(v.points, false, pair);
  else drawBoxes(boxesOf({ boxes: v.boxes }), boxesMode() ? "" : v.text, false, {}, boxesOf({ boxes: v.zones }));
}

// Image de l'écran partagé : la plus grande possible dans la place du haut, sans jamais la
// déformer (une image presque carrée, mise à la largeur, était écrasée en hauteur).
// Marge autour de l'image (px) : les ronds des coins d'une boîte au bord de l'image restent
// entiers et faciles à saisir ; en haut, de quoi lire le caractère écrit au-dessus de la boîte.
const EDGE = 12;
const EDGE_TOP = 28;

function fitImage() {
  const image = $("image");
  if (!image.naturalWidth || $("split").hidden) return;
  const gaps = 36 + EDGE + EDGE_TOP; // marges et espacements de la partie haute
  const free = $("top").clientHeight - $("reason").offsetHeight - $("picks").offsetHeight - gaps;
  // Au plus 640 pixels de large pour une vignette (agrandie, elle serait floue), toute la place
  // pour une grande image (image entière de la zone de jeu).
  const width = Math.min($("frame").clientWidth - 2 * EDGE, Math.max(640, image.naturalWidth));
  const scale = Math.min(width / image.naturalWidth, Math.max(60, free) / image.naturalHeight);
  image.style.width = `${image.naturalWidth * scale}px`;
  image.style.height = `${image.naturalHeight * scale}px`;
  $("stage").style.width = image.style.width;
  $("stage").style.height = image.style.height;
  applyZoom();
}

// ---- Zoom (écran partagé) : image et clip de contexte ----
// Deux doigts : écarter ou rapprocher zoome (jusqu'à ×16, ou plus pour une grande image : voir
// PIXEL_ZOOM) et déplace le contenu ; zoomé, un doigt le déplace aussi (sauf l'image en édition :
// un doigt sert alors aux boîtes). Sur PC : la molette zoome autour du pointeur, un glissé du
// bouton droit (ou du milieu) déplace le contenu zoomé, comme un glissé du gauche hors édition ;
// en édition, un glissé du gauche dans le vide le déplace aussi (un clic sans mouvement ajoute
// une boîte). La pastille loupe « ×N » remet le contenu entier. Changer de paire, de mode, ouvrir
// ou fermer le contexte remet aussi l'image entière ; un nouveau clip part entier.

const ZOOM_MAX = 16;
// Zoom le plus fort de l'image, en pixels d'écran par pixel de l'image : une image entière de la
// zone de jeu (1920 pixels de large, file « vérité complète » du ballon) affichée sur un
// téléphone en fait 400 ; ×16 n'y montrait que 3 pixels d'écran par pixel, trop peu pour un
// ballon de 8 pixels.
const PIXEL_ZOOM = 8;
const WHEEL_ZOOM = 0.002; // molette : facteur exp(-delta × WHEEL_ZOOM) par pixel de défilement
const TAP_MOVE = 10; // un appui qui bouge moins (en pixels) n'est pas un déplacement

// `area()` : taille du contenu et sa marge dans le cadre ; `oneFinger()` : un doigt déplace le
// contenu zoomé ; `onGesture(pinch)` : un geste de zoom commence ; `onTap` : appui sans mouvement.
// `minZoom()` : zoom le plus petit (1 ; 0,5 pour les points, qui peuvent sortir de l'image) ;
// `maxZoom()` : le plus fort (ZOOM_MAX par défaut).
function makeZoom({
  stage, content, lens, area, oneFinger, onGesture = () => {}, onTap, minZoom = () => 1,
  maxZoom = () => ZOOM_MAX,
}) {
  const zoom = { s: 1, x: 0, y: 0 };
  const apply = () => {
    const { w, h } = area();
    zoom.s = Math.min(maxZoom(), Math.max(minZoom(), zoom.s));
    // Tout près de ×1 : ×1 exactement (loupe cachée, un doigt ne déplace plus le contenu).
    if (Math.abs(zoom.s - 1) < 0.05) zoom.s = 1;
    // Zoomé, le contenu couvre le cadre ; dézoomé, il reste entier dans le cadre.
    zoom.x = Math.min(Math.max(0, w - w * zoom.s), Math.max(Math.min(0, w - w * zoom.s), zoom.x));
    zoom.y = Math.min(Math.max(0, h - h * zoom.s), Math.max(Math.min(0, h - h * zoom.s), zoom.y));
    content.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
    content.style.setProperty("--z", zoom.s);
    lens.hidden = Math.abs(zoom.s - 1) < 0.05;
    const factor = zoom.s < 10 ? Math.round(zoom.s * 10) / 10 : Math.round(zoom.s);
    lens.textContent = `🔍 ×${String(factor).replace(".", ",")}`;
  };
  const reset = () => {
    Object.assign(zoom, { s: 1, x: 0, y: 0 });
    apply();
  };
  const pointers = new Map(); // pointerId -> { x, y }
  let gesture = null; // départ du geste : zoom, point du contenu sous les doigts
  let tap = null; // appui d'un doigt, tant qu'il ne bouge pas
  const center = () => {
    const list = [...pointers.values()];
    const r = stage.getBoundingClientRect();
    const { left, top } = area();
    const x = list.reduce((a, p) => a + p.x, 0) / list.length - r.left - left;
    const y = list.reduce((a, p) => a + p.y, 0) / list.length - r.top - top;
    const d = list.length > 1 ? Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y) : 0;
    return { x, y, d };
  };
  const begin = () => {
    const c = center();
    // Point du contenu (non zoomé) sous les doigts : il y reste pendant le geste.
    gesture = { s: zoom.s, d: c.d, px: (c.x - zoom.x) / zoom.s, py: (c.y - zoom.y) / zoom.s };
  };
  // Phase de capture : avant les boîtes de l'édition et les glissés de navigation.
  stage.addEventListener("pointerdown", (e) => {
    if (e.target === lens) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    tap = pointers.size === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    // Souris : le bouton droit ou du milieu déplace toujours le contenu (jamais une boîte).
    const other = e.pointerType === "mouse" && e.button !== 0;
    const moving = pointers.size > 1 || other || (zoom.s !== 1 && oneFinger());
    if (!moving) return; // un doigt : boîtes en édition, navigation sinon
    onGesture(pointers.size > 1);
    stage.setPointerCapture(e.pointerId);
    e.stopPropagation();
    begin();
  }, true);
  stage.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_MOVE) tap = null;
    if (!gesture) return;
    e.stopPropagation();
    const c = center();
    if (pointers.size > 1 && gesture.d > 0) zoom.s = gesture.s * (c.d / gesture.d);
    zoom.x = c.x - gesture.px * zoom.s;
    zoom.y = c.y - gesture.py * zoom.s;
    apply();
  }, true);
  const end = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (gesture) e.stopPropagation();
    if (e.type === "pointerup" && tap?.id === e.pointerId && !pointers.size) onTap?.();
    if (!pointers.size) {
      gesture = null;
      tap = null;
    } else if (gesture) {
      begin(); // un doigt levé : on continue avec ceux qui restent
    }
  };
  stage.addEventListener("pointerup", end, true);
  stage.addEventListener("pointercancel", end, true);
  lens.addEventListener("pointerdown", (e) => e.stopPropagation());
  lens.onclick = (e) => {
    e.stopPropagation();
    reset();
  };
  // Molette (PC) : zoom autour du pointeur, qui garde sous lui le même point du contenu.
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    const { left, top } = area();
    const x = e.clientX - r.left - left;
    const y = e.clientY - r.top - top;
    const px = (x - zoom.x) / zoom.s;
    const py = (y - zoom.y) / zoom.s;
    const delta = e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1);
    zoom.s *= Math.exp(-delta * WHEEL_ZOOM);
    zoom.s = Math.min(maxZoom(), Math.max(minZoom(), zoom.s));
    zoom.x = x - px * zoom.s;
    zoom.y = y - py * zoom.s;
    apply();
  }, { passive: false });
  // Déplacement par un autre geste (glissé de la souris en édition) : `dx`, `dy` en pixels.
  const panBy = (dx, dy) => {
    zoom.x += dx;
    zoom.y += dy;
    apply();
  };
  return { apply, reset, panBy, zoomed: () => zoom.s !== 1 };
}

let imageZoom = null;
let clipZoom = null;
function applyZoom() { imageZoom?.apply(); }
function resetZoom() { imageZoom?.reset(); }

function zoomGestures() {
  imageZoom = makeZoom({
    stage: $("stage"),
    content: $("zoom"),
    lens: $("lens"),
    // L'image, sans la marge où restent visibles les coins et les caractères au bord.
    area: () => ({
      w: $("stage").clientWidth - 2 * EDGE, h: $("stage").clientHeight - EDGE - EDGE_TOP,
      left: EDGE, top: EDGE_TOP,
    }),
    oneFinger: () => !state.fix,
    onGesture: (pinch) => {
      if (pinch) {
        // Le premier doigt ne déplace plus de boîte ni de point.
        state.cancelDrag?.();
        state.cancelPointDrag?.();
      }
      state.cancelSwipe?.();
    },
    // Points : dézoomer agrandit la marge grise, où se pose un point hors du cadre.
    minZoom: () => (pointsMode() ? 0.5 : 1),
    maxZoom: () => {
      const image = $("image");
      const fit = image.naturalWidth ? image.clientWidth / image.naturalWidth : 1;
      return Math.max(ZOOM_MAX, PIXEL_ZOOM / fit);
    },
  });
  // Clip de contexte : un doigt le déplace dès qu'il est zoomé, un appui sans mouvement le ferme.
  const stage = $("clipStage");
  clipZoom = makeZoom({
    stage,
    content: $("clipZoom"),
    lens: $("clipLens"),
    area: () => ({ w: stage.clientWidth, h: stage.clientHeight, left: 0, top: 0 }),
    oneFinger: () => true,
    onTap: closeContext,
  });
}

// Échelle de chaque axe, de l'image d'origine à l'écran : ce qui est vu est ce qui est enregistré,
// même si l'image était déformée.
function imageScale() {
  const image = $("image");
  return { sx: image.clientWidth / image.naturalWidth, sy: image.clientHeight / image.naturalHeight };
}

// Boîte de chaque caractère, [x0, y0, x1, y1] en pixels de l'image (coins haut-gauche et
// bas-droite) : celles du modèle ; anciennes files avec des positions seules : un trait.
function boxesOf(pair) {
  const image = $("image");
  const w = image.naturalWidth || Infinity;
  const h = image.naturalHeight || Infinity;
  const boxes = pair.boxes || (pair.positions || []).map((x) => [x - 1, 0, x + 1, h]);
  return boxes.map(([x0, y0, x1, y1]) => [
    Math.min(w, Math.max(0, x0)), Math.min(h, Math.max(0, y0)),
    Math.min(w, Math.max(0, x1)), Math.min(h, Math.max(0, y1)),
  ]);
}

function roundBoxes(boxes) {
  return boxes.map((b) => b.map((v) => Math.round(v * 10) / 10));
}

// `zones` : zones ignorées (grisées, hachurées), sous les boîtes. En édition, seule la couche
// active (`marks.layer` : boxes ou zones) a ses coins et sa sélection.
function drawBoxes(boxes, text, editable, marks = {}, zones = []) {
  const image = $("image");
  const overlay = $("overlay");
  const { sx, sy } = imageScale();
  overlay.style.left = "";
  overlay.style.top = "";
  overlay.style.width = `${image.clientWidth}px`;
  overlay.style.height = `${image.clientHeight}px`;
  overlay.classList.toggle("editable", editable);
  overlay.innerHTML = editable || boxesMode() ? "" : '<div class="middle"></div>';
  const layer = marks.layer || "boxes";
  const draw = (rect, i, kind, c) => {
    const [x0, y0, x1, y1] = rect;
    const active = editable && kind === layer;
    const box = document.createElement("div");
    box.className = "box" + (kind === "zones" ? " zone" : "") + (active && i === marks.selected ? " selected" : "")
      + (kind === "boxes" && i === marks.current ? " current" : "");
    box.style.left = `${x0 * sx}px`;
    box.style.top = `${y0 * sy}px`;
    box.style.width = `${(x1 - x0) * sx}px`;
    box.style.height = `${(y1 - y0) * sy}px`;
    box.innerHTML = `<span class="${c === "?" ? "unknown" : ""}"></span>`
      + (active ? '<i class="corner tl"></i><i class="corner br"></i>' : "");
    box.firstChild.textContent = c;
    overlay.appendChild(box);
  };
  zones.forEach((z, i) => draw(z, i, "zones", ""));
  boxes.forEach((b, i) => draw(b, i, "boxes", text[i] ?? ""));
}

// Marge autour de l'image où se pose un point hors du cadre (fraction de l'image, de chaque côté).
const MARGIN = 0.5;

// Points d'une file `points` (paire `pair`), normalisés, sur l'image : le contour dans l'ordre du
// tour et, une fois les 6 points du terrain posés, leur numéro. L'overlay couvre aussi la marge
// (points hors du cadre).
function drawPoints(points, editable, pair) {
  const image = $("image");
  const overlay = $("overlay");
  const w = image.clientWidth;
  const h = image.clientHeight;
  overlay.style.left = `${-w * MARGIN}px`;
  overlay.style.top = `${-h * MARGIN}px`;
  overlay.style.width = `${w * (1 + 2 * MARGIN)}px`;
  overlay.style.height = `${h * (1 + 2 * MARGIN)}px`;
  overlay.classList.toggle("editable", editable);
  const { points: shown, numbered } = orderedPoints(points, pair);
  const at = (p) => [(p[0] + MARGIN) * w, (p[1] + MARGIN) * h];
  const line = shown.map((p) => at(p).map((v) => v.toFixed(1)).join(",")).join(" ");
  const shape = shown.length >= 3 ? "polygon" : "polyline";
  overlay.innerHTML = shown.length >= 2 ? `<svg><${shape} points="${line}"></${shape}></svg>` : "";
  shown.forEach((p, i) => {
    const [x, y] = at(p);
    const dot = document.createElement("div");
    dot.className = "point";
    dot.style.left = `${x}px`;
    dot.style.top = `${y}px`;
    if (numbered) dot.innerHTML = `<span>${i + 1}</span>`;
    overlay.appendChild(dot);
  });
}

// Colonne de boutons de jugement ; `onPick(verdict)` reçoit ok, wrong, unknown ou reset.
function fillVerdicts(column, onPick) {
  column.innerHTML = "";
  for (const [verdict, symbol, label] of VERDICTS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `verdict ${verdict}`;
    b.dataset.verdict = verdict;
    b.textContent = symbol;
    b.setAttribute("aria-label", label);
    b.onclick = (e) => { e.stopPropagation(); onPick(verdict); };
    column.appendChild(b);
  }
}

// Un seul bouton allumé : celui du jugement actuel de la paire.
function lightVerdicts(column, pair) {
  const verdict = pair && judgmentOf(pair)?.verdict;
  for (const b of column.children) b.classList.toggle("on", b.dataset.verdict === verdict);
}

// ✓, ?, ⊘ et ↺ (les deux modes). ✓ dit « ce qui est montré est juste » : montré depuis M, la
// lecture devient J ; montré depuis J (juste ou corrigé), J reste tel quel.
function pick(pair, verdict) {
  if (verdict === "reset") clearJudgment(pair.id);
  else if (verdict !== "ok" || !validated(pair).fromJ) judge(pair, verdict);
}

// Écran partagé : ✓, ?, ⊘ jugent la paire et ↺ l'efface, sans changer de paire ; ✗ ouvre l'édition.
function pickSplit(verdict) {
  const pair = state.current;
  if (!pair || state.fix) return;
  if (verdict === "wrong") return openFix(pair);
  pick(pair, verdict);
  show(pair);
}

// Image précédente (-1) ou suivante (+1) de l'écran partagé, hors édition.
function step(delta) {
  if (!state.queue || state.fix || state.mode !== "split") return;
  const index = state.index + delta;
  if (index < 0) return toast("Première paire");
  if (index >= state.queue.pairs.length) return toast("Dernière paire");
  showIndex(index);
}

// PC : flèches du clavier (← ↑ précédente, → ↓ suivante), sauf dans un champ ou un dialogue.
function keyboardNavigation() {
  document.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest("input, select, textarea, dialog")) return;
    const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (!delta || !state.queue || state.fix || state.mode !== "split") return; // liste : défilement
    e.preventDefault();
    step(delta);
  });
}

// Glissés de l'écran partagé, hors édition : haut = suivante (comme un fil qu'on fait défiler),
// bas = précédente, gauche = liste.
function splitGestures() {
  const split = $("split");
  let start = null;
  split.addEventListener("pointerdown", (e) => {
    if (state.fix || !state.current || !$("clipStage").hidden) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
  });
  // Un geste de zoom commence : ce n'était pas un glissé de navigation.
  state.cancelSwipe = () => { start = null; };
  split.addEventListener("pointerup", (e) => {
    if (!start || start.id !== e.pointerId || state.fix) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    start = null;
    if (-dy > SWIPE && -dy > Math.abs(dx)) {
      step(1);
    } else if (dy > SWIPE && dy > Math.abs(dx)) {
      step(-1);
    } else if (-dx > SWIPE && -dx > Math.abs(dy)) {
      setMode("list");
    }
  });
  split.addEventListener("pointercancel", () => { start = null; });
}

// ---- Liste ----

function renderList() {
  const list = $("list");
  list.innerHTML = "";
  state.queue.pairs.forEach((pair, i) => {
    const row = document.createElement("div");
    row.pair = pair;
    row.innerHTML = '<div class="shot"><img alt="" draggable="false"></div>'
      + `<div class="text"><span class="rank">n° ${i + 1}</span><span class="value"></span><span class="note"></span></div>`
      + '<div class="verdicts"></div>';
    fillVerdicts(row.querySelector(".verdicts"), (verdict) => pickRow(row, verdict));
    rowGestures(row);
    const img = row.querySelector("img");
    img.onload = () => {
      noteAspect(pair, img);
      fillRow(row);
    };
    img.src = pair.image;
    fillRow(row);
    list.appendChild(row);
  });
}

// Ce que montre une ligne : avant jugement, la lecture du modèle ; jugée, ce qui a été validé
// (juste : la lecture ; corrigée : la correction, « corrigé » ; sans valeur : rien), et le bouton
// du jugement allumé.
function fillRow(row) {
  const pair = row.pair;
  const j = judgmentOf(pair);
  const v = validated(pair);
  const boxes = v.boxes;
  row.className = `row ${j?.verdict || ""}${noText() || v.text === "" ? " boxes" : ""}`;
  row.querySelector(".value").textContent = shownText(v);
  row.querySelector(".note").textContent = v.note;
  lightVerdicts(row.querySelector(".verdicts"), pair);
  const shot = row.querySelector(".shot");
  shot.querySelectorAll(".box, .dot").forEach((b) => b.remove());
  if (pointsMode()) rowPoints(shot, v.points);
  else {
    rowBoxes(shot, row.querySelector("img"), v.zones, "box zone");
    rowBoxes(shot, row.querySelector("img"), boxes);
  }
}

// Points sur l'image d'une ligne (en pourcentage) ; ceux hors du cadre ne s'y voient pas.
function rowPoints(shot, points) {
  for (const [x, y] of points) {
    if (x < 0 || x > 1 || y < 0 || y > 1) continue;
    const dot = document.createElement("div");
    dot.className = "dot";
    dot.style.left = `${x * 100}%`;
    dot.style.top = `${y * 100}%`;
    shot.appendChild(dot);
  }
}

// Boîtes des caractères sur l'image d'une ligne (en pourcentage : elles suivent la taille de l'image).
function rowBoxes(shot, img, boxes, className = "box") {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h || !boxes) return;
  for (const [x0, y0, x1, y1] of boxes) {
    const box = document.createElement("div");
    box.className = className;
    box.style.left = `${(Math.max(0, x0) / w) * 100}%`;
    box.style.top = `${(Math.max(0, y0) / h) * 100}%`;
    box.style.width = `${((Math.min(w, x1) - Math.max(0, x0)) / w) * 100}%`;
    box.style.height = `${((Math.min(h, y1) - Math.max(0, y0)) / h) * 100}%`;
    shot.appendChild(box);
  }
}

// Liste : ✓, ?, ⊘ jugent la ligne et ↺ l'efface ; ✗ ouvre l'écran partagé sur cette paire, en
// édition (version corrigée en priorité).
function pickRow(row, verdict) {
  if (verdict === "wrong") {
    openPair(row.pair);
    openFix(row.pair);
    return;
  }
  pick(row.pair, verdict);
  fillRow(row);
}

// Carte glissée à droite : l'écran partagé sur cette paire.
function rowGestures(row) {
  let start = null;
  row.addEventListener("pointerdown", (e) => { start = { x: e.clientX, y: e.clientY }; });
  row.addEventListener("pointerup", (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    start = null;
    if (dx > SWIPE && dx > 1.5 * Math.abs(dy)) openPair(row.pair);
  });
  row.addEventListener("pointercancel", () => { start = null; });
}

function openPair(pair) {
  state.index = state.queue.pairs.indexOf(pair);
  setMode("split");
}

// ---- Correction (après « faux ») ----
// Une boîte par caractère (coins haut-gauche et bas-droite) : glisser un coin la redimensionne,
// glisser l'intérieur la déplace, un appui dans le vide en ajoute une (taille des autres), un
// double appui l'efface, comme le glisser sur la poubelle qui apparaît quand une boîte est
// sélectionnée. La valeur se corrige au pavé, au curseur ; elle n'est acceptée que si elle a
// autant de caractères qu'il y a de boîtes.

const GRAB = 20; // px d'écran autour d'un coin pour le saisir
const DOUBLE_TAP = 350; // ms
const TAP_SLOP = 8; // px : en dessous, un appui qui bouge un peu reste un appui

// L'édition part de la version corrigée si elle existe, sinon de la lecture du modèle.
function openFix(pair) {
  closeContext();
  $("context").hidden = !pair.clip;
  const v = validated(pair);
  const start = v.fromJ && !v.discarded ? v : { value: pair.text, boxes: pair.boxes, zones: [], points: pair.points };
  const text = noText() ? "" : start.value;
  state.fix = {
    pair, value: text, cursor: text.length, boxes: boxesOf({ boxes: start.boxes }), selected: null,
    points: (start.points || []).map((p) => [...p]), lastTap: null,
    zones: boxesOf({ boxes: start.zones }), layer: "boxes", // zones ignorées (files boîtes seules)
  };
  state.fix.zonesAtStart = JSON.stringify(roundBoxes(state.fix.zones));
  $("zoneTools").hidden = !boxesMode();
  // Modes boîtes et points : ni valeur ni pavé.
  $("value").hidden = noText();
  $("keypad").hidden = noText();
  $("panel").hidden = true;
  $("fix").hidden = false;
  fitImage(); // une seule fois : l'image ne change pas de taille pendant un glissé
  renderFix();
}

function closeFix() {
  if (!state.fix) return;
  closeContext();
  state.fix = null;
  $("fix").hidden = true;
  $("trash").hidden = true;
  $("panel").hidden = false;
  $("overlay").classList.remove("editable");
}

// Retour ou Valider : retour aux boutons, sur la même paire.
function finishFix() {
  const pair = state.fix.pair;
  closeFix();
  show(pair);
}

function fixChanges() {
  const { pair, value, boxes, points } = state.fix;
  if (pointsMode()) {
    const before = savedPoints(pair.points || [], pair);
    const after = savedPoints(points, pair);
    const same = after.length === before.length
      && after.every((p, i) => Math.abs(p[0] - before[i][0]) < 0.0005 && Math.abs(p[1] - before[i][1]) < 0.0005);
    return same ? [] : ["points"];
  }
  const before = boxesOf(pair);
  const wrong = [];
  if (!boxesMode() && value !== pair.text) wrong.push("value");
  const moved = (b, i) => b.some((v, k) => Math.abs(v - before[i][k]) > 0.5);
  if (boxes.length !== before.length || boxes.some(moved)) wrong.push("boxes");
  // Zones : la file n'en propose pas ; changées aussi quand on retire celles du jugement.
  const zones = JSON.stringify(roundBoxes(state.fix.zones));
  if (state.fix.zones.length || zones !== state.fix.zonesAtStart) wrong.push("ignore");
  return wrong;
}

function renderFix() {
  if (pointsMode()) return renderPointsFix();
  const { value, boxes, cursor, selected, zones, layer } = state.fix;
  // Boîte du caractère juste avant le curseur : en évidence.
  drawBoxes(boxes, value, true, { selected, layer, current: boxesMode() ? null : cursor - 1 }, zones);
  $("trash").hidden = selected === null;
  if (boxesMode()) {
    const changed = fixChanges().length > 0;
    const object = state.queue.object || "objet";
    $("fixOk").disabled = !changed;
    $("layer").textContent = layer === "zones" ? "Éditer les boîtes" : "Éditer les zones";
    const ignored = zones.length ? ` · ${zones.length} zone${zones.length > 1 ? "s" : ""} ignorée${zones.length > 1 ? "s" : ""}` : "";
    $("fixHint").textContent = layer === "zones"
      ? "Zones ignorées : un appui dans le vide en ajoute une, ses coins l'agrandissent. "
        + `Le modèle n'y est ni récompensé ni pénalisé (${zones.length} zone${zones.length > 1 ? "s" : ""}).`
      : changed
        ? `Corrigé : ${boxesLabel(boxes)}${ignored}`
        : `Encadre seulement le ${object} de match ; les autres dans une zone ignorée. `
          + `Aucune boîte : pas de ${object}. Identique à la proposition : ✓`;
    return;
  }
  const field = $("value");
  field.innerHTML = "";
  const caret = () => {
    const bar = document.createElement("span");
    bar.className = "caret";
    field.appendChild(bar);
  };
  [...value].forEach((c, i) => {
    if (i === cursor) caret();
    const span = document.createElement("span");
    span.textContent = c;
    span.dataset.index = i;
    if (c === "?") span.className = "unknown";
    field.appendChild(span);
  });
  if (cursor === value.length) caret();
  if (!value) field.insertAdjacentHTML("beforeend", '<span class="empty">vide</span>');
  const wrong = fixChanges();
  const counts = value.length === boxes.length;
  $("fixOk").disabled = !counts || wrong.length === 0;
  $("fixHint").textContent = !counts
    ? `${value.length} caractère(s) pour ${boxes.length} boîte(s)`
    : wrong.length === 0
      ? "Identique à la lecture du modèle : c'est ✓. Rien à lire : « vide » et aucune boîte"
      : `Corrigé : ${wrong.map((w) => (w === "value" ? "valeur" : "boîtes")).join(" et ")}`;
}

// Édition des points : Valider quand ils sont tous posés et différents de la proposition.
function renderPointsFix() {
  const { points, pair } = state.fix;
  drawPoints(points, true, pair);
  $("trash").hidden = true;
  const n = points.length;
  const count = pointsCount();
  const changed = fixChanges().length > 0;
  $("fixOk").disabled = n !== count || !changed;
  $("fixHint").textContent = n < count
    ? `${n} / ${count} points. Touchez les 4 coins et les 2 bouts de la ligne médiane, dans n'importe quel ordre ; `
      + "double appui sur un bord : point posé sur la ligne. Point caché ou hors du cadre : là où il serait, "
      + "dans la marge grise (dézoomez à deux doigts)."
    : !changed
      ? "Identique à la proposition : c'est ✓"
      : "Points numérotés. Glissez un point pour le corriger, double appui pour le retirer.";
}

function key(k) {
  const fix = state.fix;
  if (k === "⌫") {
    if (fix.cursor > 0) {
      fix.value = fix.value.slice(0, fix.cursor - 1) + fix.value.slice(fix.cursor);
      fix.cursor--;
    }
  } else if (k === "vide") {
    fix.value = "";
    fix.cursor = 0;
  } else if (fix.value.length < 8) {
    fix.value = fix.value.slice(0, fix.cursor) + k + fix.value.slice(fix.cursor);
    fix.cursor++;
  }
  renderFix();
}

// Toucher un caractère place le curseur juste après lui ; à gauche du premier : au début.
function valueGestures() {
  $("value").addEventListener("click", (e) => {
    const fix = state.fix;
    if (!fix) return;
    const span = e.target.closest("span[data-index]");
    if (span) {
      const rect = span.getBoundingClientRect();
      const index = Number(span.dataset.index);
      fix.cursor = e.clientX < rect.left + rect.width / 2 ? index : index + 1;
    } else {
      const first = $("value").querySelector("span[data-index]");
      fix.cursor = first && e.clientX < first.getBoundingClientRect().left ? 0 : fix.value.length;
    }
    renderFix();
  });
}

// Rectangles de la couche active en édition : les boîtes, ou les zones ignorées.
function editedRects() {
  const fix = state.fix;
  return fix.layer === "zones" ? fix.zones : fix.boxes;
}

function deleteBox(index) {
  const fix = state.fix;
  editedRects().splice(index, 1);
  fix.selected = null;
  fix.lastTap = null;
  renderFix();
}

function overTrash(e) {
  const trash = $("trash");
  if (trash.hidden) return false;
  const r = trash.getBoundingClientRect();
  return e.clientX >= r.left - 10 && e.clientX <= r.right + 10 && e.clientY >= r.top - 10 && e.clientY <= r.bottom + 10;
}

// Boîtes rangées de gauche à droite (ordre des caractères) ; renvoie la nouvelle place de `box`.
function sortBoxes(boxes, box) {
  boxes.sort((a, b) => a[0] + a[2] - (b[0] + b[2]));
  return boxes.indexOf(box);
}

// Nouvelle boîte autour du point touché : taille et hauteur médianes des autres boîtes, sinon
// un caractère étroit sur 80 % de la hauteur.
function newBox(x, y) {
  const image = $("image");
  const h = image.naturalHeight;
  const others = state.fix.boxes;
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  if (boxesMode()) {
    // Carré centré sur l'appui : taille médiane des autres boîtes, sinon celle de la file.
    const size = others.length ? median(others.map((b) => b[2] - b[0])) : state.queue.box_size || h * 0.1;
    const x0 = Math.min(image.naturalWidth - size, Math.max(0, x - size / 2));
    const y0 = Math.min(h - size, Math.max(0, y - size / 2));
    return [x0, y0, x0 + size, y0 + size];
  }
  const width = others.length ? median(others.map((b) => b[2] - b[0])) : h * 0.5;
  const top = others.length ? median(others.map((b) => b[1])) : h * 0.1;
  const bottom = others.length ? median(others.map((b) => b[3])) : h * 0.9;
  const x0 = Math.min(image.naturalWidth - width, Math.max(0, x - width / 2));
  return [x0, top, x0 + width, bottom];
}

// Nouvelle zone ignorée autour du point touché : un carré de 6 fois la taille d'un objet (ou d'un
// quart de la hauteur), agrandi ensuite par ses coins.
function newZone(x, y) {
  const image = $("image");
  const w = image.naturalWidth;
  const h = image.naturalHeight;
  const size = Math.min(w, h, 6 * (state.queue.box_size || h * 0.04));
  const x0 = Math.min(w - size, Math.max(0, x - size / 2));
  const y0 = Math.min(h - size, Math.max(0, y - size / 2));
  return [x0, y0, x0 + size, y0 + size];
}

// Rectangle ajouté par un appui dans le vide : boîte, ou zone en couche « zones ».
function newRect(x, y) { return state.fix.layer === "zones" ? newZone(x, y) : newBox(x, y); }

function overlayGestures() {
  const overlay = $("overlay");
  let drag = null;
  // Souris, image zoomée : un glissé dans le vide déplace l'image, un clic sans mouvement ajoute
  // une boîte (au relâcher).
  let pan = null;
  const imagePoint = (e) => {
    const image = $("image");
    const rect = image.getBoundingClientRect(); // à l'écran, zoom compris
    const sx = rect.width / image.naturalWidth;
    const sy = rect.height / image.naturalHeight;
    return {
      x: Math.min(image.naturalWidth, Math.max(0, (e.clientX - rect.left) / sx)),
      y: Math.min(image.naturalHeight, Math.max(0, (e.clientY - rect.top) / sy)),
      sx,
      sy,
    };
  };
  // Deux doigts posés : le geste devient un zoom, la boîte reprend sa place d'avant.
  state.cancelDrag = () => {
    pan = null;
    if (!drag || !state.fix) return;
    if (drag.added) editedRects().splice(editedRects().indexOf(drag.box), 1);
    else drag.box.splice(0, 4, ...drag.start);
    drag = null;
    renderFix();
  };
  overlay.addEventListener("pointerdown", (e) => {
    const fix = state.fix;
    if (!fix || pointsMode()) return;
    e.stopPropagation(); // pas jusqu'au haut de l'écran, qui désélectionnerait la boîte
    const { x, y, sx, sy } = imagePoint(e);
    const boxes = editedRects();
    // Le coin le plus proche (haut-gauche ou bas-droite), sinon la boîte touchée.
    let grab = null;
    let best = GRAB;
    boxes.forEach((b, i) => {
      for (const [corner, cx, cy] of [["tl", b[0], b[1]], ["br", b[2], b[3]]]) {
        const d = Math.hypot((cx - x) * sx, (cy - y) * sy);
        if (d <= best) {
          best = d;
          grab = { index: i, corner };
        }
      }
    });
    if (!grab) {
      const inside = boxes.findIndex((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
      if (inside >= 0) grab = { index: inside, corner: "move" };
    }
    const now = Date.now();
    const last = fix.lastTap;
    // Second appui sur la même boîte : effacée au relâcher, si elle n'a pas glissé entre-temps.
    const second = grab && last && last.index === grab.index && now - last.at < DOUBLE_TAP;
    if (!grab && e.pointerType === "mouse" && imageZoom?.zoomed()) {
      pan = { id: e.pointerId, x, y, lastX: e.clientX, lastY: e.clientY, moved: false };
      pan.startX = e.clientX;
      pan.startY = e.clientY;
      overlay.setPointerCapture(e.pointerId);
      return;
    }
    let added = false;
    if (!grab) {
      const box = newRect(x, y); // appui dans le vide : ajoutée
      boxes.push(box);
      grab = { index: sortBoxes(boxes, box), corner: "move" };
      added = true;
    }
    fix.selected = grab.index;
    drag = {
      ...grab, box: boxes[grab.index], start: [...boxes[grab.index]], x, y,
      startX: e.clientX, startY: e.clientY, moved: false, added, second,
    };
    overlay.setPointerCapture(e.pointerId);
    renderFix();
  });
  overlay.addEventListener("pointermove", (e) => {
    const fix = state.fix;
    if (pan && pan.id === e.pointerId) {
      if (!pan.moved && Math.hypot(e.clientX - pan.startX, e.clientY - pan.startY) < TAP_SLOP) return;
      pan.moved = true;
      imageZoom.panBy(e.clientX - pan.lastX, e.clientY - pan.lastY);
      pan.lastX = e.clientX;
      pan.lastY = e.clientY;
      return;
    }
    if (!drag || !fix) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < TAP_SLOP) return;
    drag.moved = true;
    const image = $("image");
    const { x, y } = imagePoint(e);
    const [x0, y0, x1, y1] = drag.start;
    const box = drag.box;
    if (drag.corner === "tl") {
      box.splice(0, 4, Math.min(x, x1 - 1), Math.min(y, y1 - 1), x1, y1);
    } else if (drag.corner === "br") {
      box.splice(0, 4, x0, y0, Math.max(x, x0 + 1), Math.max(y, y0 + 1));
    } else {
      const dx = Math.min(image.naturalWidth - x1, Math.max(-x0, x - drag.x));
      const dy = Math.min(image.naturalHeight - y1, Math.max(-y0, y - drag.y));
      box.splice(0, 4, x0 + dx, y0 + dy, x1 + dx, y1 + dy);
    }
    fix.selected = sortBoxes(editedRects(), box);
    renderFix();
    $("trash").classList.toggle("hot", overTrash(e));
  });
  const release = (e) => {
    const fix = state.fix;
    if (pan && pan.id === e.pointerId) {
      // Clic sans mouvement dans le vide : une boîte ajoutée, comme un appui au doigt.
      if (fix && !pan.moved && e.type === "pointerup") {
        const box = newRect(pan.x, pan.y);
        editedRects().push(box);
        fix.selected = sortBoxes(editedRects(), box);
        fix.lastTap = null;
        renderFix();
      }
      pan = null;
      return;
    }
    if (!drag || !fix) return;
    $("trash").classList.remove("hot");
    const index = editedRects().indexOf(drag.box);
    if (drag.moved && e.type === "pointerup" && overTrash(e)) {
      deleteBox(index); // glissée sur la poubelle : effacée
    } else if (!drag.moved && drag.second && e.type === "pointerup") {
      deleteBox(index); // double appui : effacée
    } else {
      // Un appui (sans glissé) sur une boîte existante peut être le premier d'un double appui.
      fix.lastTap = drag.moved || drag.added ? null : { index, at: Date.now() };
    }
    drag = null;
  };
  overlay.addEventListener("pointerup", release);
  overlay.addEventListener("pointercancel", release);
  // Toucher ailleurs dans le haut de l'écran : plus de boîte sélectionnée.
  $("top").addEventListener("pointerdown", (e) => {
    if (!state.fix || e.target.id === "trash") return;
    state.fix.selected = null;
    renderFix();
  });
  // Poubelle touchée : efface la boîte sélectionnée.
  $("trash").addEventListener("click", () => {
    if (state.fix && state.fix.selected !== null) deleteBox(state.fix.selected);
  });
}

// Points (file `points`), comme la zone Jeu en édition dans GameAI : un appui dans le vide pose un
// point (tant qu'il en manque), un point se glisse (aussi dans la marge), un double appui sur un
// point le retire, un double appui sur un bord y pose le point exactement sur la ligne (le premier
// appui l'a posé, le second le ramène au pied de la perpendiculaire). Deux doigts zooment.
function pointsGestures() {
  const overlay = $("overlay");
  let drag = null;
  // Point du doigt, normalisé (limité à la marge), et taille de l'image à l'écran (zoom compris).
  const at = (e) => {
    const r = $("image").getBoundingClientRect();
    const clamp = (v) => Math.min(1 + MARGIN, Math.max(-MARGIN, v));
    return { p: [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)], w: r.width, h: r.height };
  };
  const nearest = (points, p, w, h) => {
    let best = null;
    let distance = GRAB;
    points.forEach((q, i) => {
      const d = Math.hypot((q[0] - p[0]) * w, (q[1] - p[1]) * h);
      if (d <= distance) {
        distance = d;
        best = i;
      }
    });
    return best;
  };
  // Deux doigts posés : le geste devient un zoom, le point reprend sa place d'avant.
  state.cancelPointDrag = () => {
    if (!drag || !state.fix) return;
    if (drag.start) state.fix.points[drag.index] = drag.start;
    drag = null;
    renderFix();
  };
  overlay.addEventListener("pointerdown", (e) => {
    const fix = state.fix;
    if (!fix || !pointsMode()) return;
    e.stopPropagation();
    const { p, w, h } = at(e);
    const index = nearest(fix.points, p, w, h);
    drag = { index, start: index === null ? null : [...fix.points[index]], x: e.clientX, y: e.clientY, moved: false };
    overlay.setPointerCapture(e.pointerId);
  });
  overlay.addEventListener("pointermove", (e) => {
    const fix = state.fix;
    if (!drag || !fix || !pointsMode()) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < TAP_SLOP) return;
    drag.moved = true;
    if (drag.index === null) return; // un doigt glissé dans le vide ne fait rien
    fix.points[drag.index] = at(e).p;
    fix.lastTap = null;
    renderFix();
  });
  const release = (e) => {
    const fix = state.fix;
    if (!drag || !fix || !pointsMode()) return;
    const { index, moved, start } = drag;
    drag = null;
    if (e.type !== "pointerup") {
      // Geste interrompu (geste du système) : le point glissé revient à sa place.
      if (moved && start) {
        fix.points[index] = start;
        renderFix();
      }
      return;
    }
    if (moved) return;
    const { p, w, h } = at(e);
    const now = Date.now();
    const last = fix.lastTap;
    const double = last && now - last.at < DOUBLE_TAP && Math.hypot((p[0] - last.p[0]) * w, (p[1] - last.p[1]) * h) < GRAB;
    if (double) {
      fix.lastTap = null;
      if (last.added !== null) {
        // Double appui sur un bord : le point posé au premier appui va sur la ligne.
        const others = fix.points.filter((_, k) => k !== last.added);
        const foot = Polygon.footOnSide(Polygon.ring(others, aspectOf(fix.pair)), last.p, GRAB, w, h);
        if (foot) fix.points[last.added] = foot.point;
      } else if (index !== null) {
        fix.points.splice(index, 1); // double appui sur un point : retiré
      }
      renderFix();
      return;
    }
    let added = null;
    if (index === null && fix.points.length < pointsCount()) {
      fix.points.push(p);
      added = fix.points.length - 1;
    }
    fix.lastTap = { at: now, p, added };
    renderFix();
  };
  overlay.addEventListener("pointerup", release);
  overlay.addEventListener("pointercancel", release);
}

function fixWiring() {
  overlayGestures();
  pointsGestures();
  valueGestures();
  // Pavé de calculatrice (7 8 9 en haut), séparateurs à droite.
  for (const k of ["7", "8", "9", "-", "4", "5", "6", ":", "1", "2", "3", ".", "?", "0", "⌫", "vide"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = k;
    if (k === "?") b.className = "unknown";
    b.onclick = () => key(k);
    $("keypad").appendChild(b);
  }
  $("fixOk").onclick = () => {
    const { pair, value, boxes, zones } = state.fix;
    const wrong = fixChanges();
    if (pointsMode()) {
      judge(pair, "wrong", { points: savedPoints(state.fix.points, pair), wrong });
      return finishFix();
    }
    const correct = boxesMode() ? {} : { correct: value };
    const ignore = zones.length ? { ignore: roundBoxes(zones) } : {};
    judge(pair, "wrong", { ...correct, boxes: roundBoxes(boxes), ...ignore, wrong });
    finishFix();
  };
  $("fixCancel").onclick = finishFix;
  // Couche éditée : boîtes ou zones ignorées.
  $("layer").onclick = () => {
    const fix = state.fix;
    fix.layer = fix.layer === "zones" ? "boxes" : "zones";
    fix.selected = null;
    fix.lastTap = null;
    renderFix();
  };
  // Zones de la dernière image jugée de la même vidéo, ajoutées à celles de cette image.
  $("copyZones").onclick = () => {
    const fix = state.fix;
    const zones = previousZones(fix.pair);
    if (!zones.length) return toast("Aucune zone avant dans cette vidéo");
    fix.zones.push(...boxesOf({ boxes: zones }));
    fix.layer = "zones";
    fix.selected = null;
    renderFix();
    toast(`${zones.length} zone${zones.length > 1 ? "s" : ""} copiée${zones.length > 1 ? "s" : ""}`);
  };
}

// ---- Ensemble ----

function render() {
  if (!state.queue) {
    $("split").hidden = true;
    $("list").hidden = true;
    $("settings").showModal();
    return;
  }
  $("title").textContent = state.queue.name;
  document.body.classList.toggle("boxes", boxesMode());
  document.body.classList.toggle("points", pointsMode());
  document.body.classList.toggle("oval", boxesMode() && state.shape === "oval");
  $("split").hidden = state.mode !== "split";
  $("list").hidden = state.mode !== "list";
  $("mode").textContent = state.mode === "split" ? "≡" : "▣";
  $("prev").hidden = state.mode !== "split";
  $("next").hidden = state.mode !== "split";
  if (state.mode === "split") {
    showIndex(state.index);
  } else {
    renderList();
    // La liste s'ouvre sur la paire de l'écran partagé.
    $("list").children[state.index]?.scrollIntoView({ block: "center" });
  }
  updateProgress();
}

function setMode(mode) {
  closeFix();
  resetZoom();
  state.mode = mode;
  store.set("approval:mode", mode);
  if (state.queue) render();
}

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3000);
}

async function refreshQueues() {
  $("repo").value = state.settings.repo;
  $("token").value = state.settings.token;
  if (!state.settings.token) {
    $("status").textContent = "Saisis le jeton, ou essaie l'exemple.";
    return;
  }
  try {
    const names = await listQueues();
    // Noms en texte, jamais en HTML (un nom de fichier ne peut pas injecter de script, APP-7).
    $("queue").replaceChildren(...names.map((n) => new Option(n)));
    $("status").textContent = names.length ? `${names.length} file(s)` : "Aucune file pour l'instant.";
  } catch (error) {
    $("status").textContent = error.message;
  }
}

function saveSettings() {
  state.settings = { repo: $("repo").value.trim(), token: $("token").value.trim() };
  store.set("approval:settings", state.settings);
}

function wire() {
  fillVerdicts($("verdicts"), pickSplit);
  splitGestures();
  keyboardNavigation();
  $("prev").onclick = () => step(-1);
  $("next").onclick = () => step(1);
  zoomGestures();
  fixWiring();
  $("menu").onclick = () => { refreshQueues(); $("settings").showModal(); };
  $("mode").onclick = () => setMode(state.mode === "split" ? "list" : "split");
  // Plein écran (PC surtout ; l'app installée sur le téléphone l'est déjà) : l'image s'agrandit
  // (l'événement resize la recalcule).
  $("full").hidden = !document.fullscreenEnabled;
  $("full").onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => toast("Plein écran refusé"));
  };
  $("send").onclick = send;
  $("sendNow").onclick = () => {
    if (!state.queue) return toast("Aucune file chargée");
    $("settings").close();
    send();
  };
  $("doneClose").onclick = () => { state.doneClosed = true; updateProgress(); };
  // La progression rouvre le panneau de fin (pour envoyer).
  $("progress").onclick = () => { state.doneClosed = false; updateProgress(); };
  $("shape").value = state.shape;
  $("shape").onchange = () => {
    state.shape = $("shape").value;
    store.set("approval:shape", state.shape);
    if (state.queue) render();
  };
  $("clearOk").onclick = () => clearJudgments(true);
  $("clearAll").onclick = () => clearJudgments(false);
  $("context").onclick = () => playContext(state.fix?.pair || state.current);
  // Appui long sur l'image ou les boîtes : pas de menu du navigateur (copier, télécharger…).
  for (const id of ["frame", "list"]) $(id).addEventListener("contextmenu", (e) => e.preventDefault());
  $("repo").onchange = () => { saveSettings(); refreshQueues(); };
  $("token").onchange = () => { saveSettings(); refreshQueues(); };
  $("load").onclick = async () => {
    saveSettings();
    const name = $("queue").value;
    if (!name) return;
    try {
      const queue = JSON.parse(await github(`contents/queues/${name}.json`, { raw: true }));
      queue.name = name;
      $("settings").close();
      useQueue(queue, false);
      pullJudgments();
    } catch (error) {
      $("status").textContent = error.message;
    }
  };
  for (const [id, file] of [["demo", "queue.json"], ["demoBall", "ball-queue.json"], ["demoCourt", "court-queue.json"]]) {
    $(id).onclick = async () => {
      const queue = await (await fetch(`sample/${file}`)).json();
      $("settings").close();
      useQueue(queue, true);
    };
  }
}

// Écran tourné ou redimensionné : image et boîtes recalculées.
window.addEventListener("resize", () => {
  if (state.fix) {
    fitImage();
    renderFix();
  } else if (state.current && !$("split").hidden) {
    reveal();
  }
});

wire();
render();
refreshQueues();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
