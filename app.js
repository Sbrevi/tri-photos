'use strict';
/* ==========================================================================
   CONSTANTES
   ========================================================================== */
const MAX_PHOTOS = 500;                 // limite de photos par session
const BATCH_SIZE = 10;                  // images traitées avant de rendre la main au navigateur
const ANALYSIS_MAX_PX = 512;            // côté max de la copie de travail (limite mémoire Safari)
const THUMB_PX = 160;                   // côté max des miniatures
const HASH_SIZE = 32;                   // image réduite en niveaux de gris : 32 x 32
const DCT_LOW = 8;                      // on garde les coefficients basses fréquences 8 x 8
const HASH_BITS = DCT_LOW * DCT_LOW;    // hash pHash de 64 bits
const THRESHOLD_DEFAULT = 90;           // similarité par défaut (%)
const EXIF_READ_BYTES = 128 * 1024;     // l'EXIF se trouve au début du fichier JPEG
const DOWNLOAD_DELAY_MS = 1500;         // pause entre deux téléchargements
const SETTINGS_KEY = 'tri-photos.reglages';
const SOURCE_EXIF = 'exif';
const SOURCE_FILE = 'fichier';
const SORT_KEYS = ['date', 'size', 'name'];
const SORT_DIRS = ['asc', 'desc'];
// Constantes de lecture EXIF (format TIFF)
const JPEG_SOI = 0xffd8;
const JPEG_SOS = 0xffda;
const JPEG_APP1 = 0xffe1;
const EXIF_SIGNATURE = 0x45786966;      // "Exif"
const TAG_EXIF_IFD = 0x8769;            // pointeur vers le sous-IFD EXIF
const TAG_DATE_ORIGINAL = 0x9003;       // DateTimeOriginal
/* ==========================================================================
   ÉTAT DE LA SESSION (rien n'est persistant, sauf les réglages)
   ========================================================================== */
const state = {
  photos: [],              // photos analysées (voir analyzeFile)
  errors: [],              // images ignorées : { name, reason }
  groups: [],              // groupes de doublons (tableaux de photos)
  removeFlags: new Map(),  // id photo -> true si « à retirer »
  settings: { threshold: THRESHOLD_DEFAULT, sortKey: 'date', sortDir: 'asc' },
  nextId: 1,
  busy: false,
};
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = () => sleep(0); // rend la main au navigateur entre deux lots
/* Formatage */
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
const formatDate = (ms) => DATE_FORMAT.format(new Date(ms));
const formatSize = (bytes) =>
  `${(bytes / 1048576).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`;
const sourceLabel = (p) => (p.dateSource === SOURCE_EXIF ? 'Date EXIF' : 'Date modif. fichier');
const todayIso = () => new Date().toISOString().slice(0, 10);
/* ==========================================================================
   RÉGLAGES (localStorage : seuil et tri uniquement)
   ========================================================================== */
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const t = Number(saved.threshold);
    if (t >= 80 && t <= 100) state.settings.threshold = t;
    if (SORT_KEYS.includes(saved.sortKey)) state.settings.sortKey = saved.sortKey;
    if (SORT_DIRS.includes(saved.sortDir)) state.settings.sortDir = saved.sortDir;
  } catch (err) {
    // Réglages corrompus ou stockage indisponible : on garde les valeurs par défaut.
  }
}
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch (err) {
    // Stockage indisponible (mode privé) : les réglages ne seront pas mémorisés.
  }
}
/* ==========================================================================
   OUTILS DOM
   ========================================================================== */
/** Crée un élément. Le texte est toujours inséré via textContent (pas d'innerHTML). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}
function showMessage(text, kind = 'info') {
  $('messages').append(h('p', { class: `message ${kind}` }, text));
}
const clearMessages = () => $('messages').replaceChildren();
function showProgress(done, total) {
  $('progress-box').hidden = false;
  $('progress').max = total;
  $('progress').value = done;
  $('progress-text').textContent = `Analyse : ${done} / ${total}`;
}
const hideProgress = () => { $('progress-box').hidden = true; };
function setBusy(flag) {
  state.busy = flag;
  $('file-input').disabled = flag;
}
/* ==========================================================================
   LECTURE DE LA DATE EXIF (JPEG uniquement)
   Retourne un timestamp en millisecondes, ou null si absent / non lisible.
   ========================================================================== */
async function readExifDate(file) {
  if (!/\.jpe?g$/i.test(file.name) && !/jpe?g/i.test(file.type)) return null;
  try {
    const buffer = await file.slice(0, EXIF_READ_BYTES).arrayBuffer();
    return parseExifDate(new DataView(buffer));
  } catch (err) {
    return null; // lecture hors limites : on passera à la date de modification
  }
}
function parseExifDate(view) {
  if (view.byteLength < 4 || view.getUint16(0) !== JPEG_SOI) return null;
  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset);
    if (marker === JPEG_SOS) return null;              // données image : plus d'en-têtes
    if ((marker & 0xff00) !== 0xff00) return null;     // marqueur invalide
    const length = view.getUint16(offset + 2);
    if (marker === JPEG_APP1 && view.getUint32(offset + 4) === EXIF_SIGNATURE) {
      return readTiffDate(view, offset + 10);          // 10 = marqueur + longueur + "Exif\0\0"
    }
    offset += 2 + length;
  }
  return null;
}
/** Lit DateTimeOriginal dans le bloc TIFF. `tiff` est la position de l'en-tête TIFF. */
function readTiffDate(view, tiff) {
  const little = view.getUint16(tiff) === 0x4949;      // 'II' = little endian
  const ifd0 = view.getUint32(tiff + 4, little);
  const exifPtr = findIfdEntry(view, tiff, ifd0, TAG_EXIF_IFD, little);
  if (exifPtr === null) return null;
  const exifIfd = view.getUint32(tiff + exifPtr + 8, little);
  const dateEntry = findIfdEntry(view, tiff, exifIfd, TAG_DATE_ORIGINAL, little);
  if (dateEntry === null) return null;
  const count = view.getUint32(tiff + dateEntry + 4, little);
  const valueOffset = count <= 4 ? dateEntry + 8 : view.getUint32(tiff + dateEntry + 8, little);
  let text = '';
  for (let i = 0; i < 19; i++) text += String.fromCharCode(view.getUint8(tiff + valueOffset + i));
  const m = text.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/); // "YYYY:MM:DD HH:MM:SS"
  if (!m) return null;
  const ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isNaN(ms) ? null : ms;
}
/** Retourne la position de l'entrée `tag` dans un IFD, ou null. */
function findIfdEntry(view, tiff, ifd, tag, little) {
  const count = view.getUint16(tiff + ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (view.getUint16(tiff + entry, little) === tag) return entry;
  }
  return null;
}
/* ==========================================================================
   CHARGEMENT ET RÉDUCTION DES IMAGES
   ========================================================================== */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode'));
    img.src = url;
  });
}
/**
 * Dessine l'image dans un canvas dont le plus grand côté vaut au plus `maxSide`.
 * Fond blanc pour éviter les PNG transparents noirs.
 * L'orientation EXIF est appliquée par le navigateur lors du dessin (Safari iOS 13.4+).
 */
function drawToCanvas(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}
/** Miniature JPEG (Blob) à partir du canvas de travail. */
function makeThumbnail(sourceCanvas) {
  const scale = Math.min(1, THUMB_PX / Math.max(sourceCanvas.width, sourceCanvas.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  canvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
  canvas.getContext('2d').drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('thumb'))),
      'image/jpeg',
      0.75
    );
  });
}
/* ==========================================================================
   HASH PERCEPTUEL pHash (64 bits)
   1. image réduite en 32 x 32 niveaux de gris
   2. DCT 2D, on garde les 8 x 8 premiers coefficients
   3. bit = coefficient > médiane
   ========================================================================== */
const DCT_COS = buildDctTable();
function buildDctTable() {
  const table = [];
  for (let u = 0; u < DCT_LOW; u++) {
    const row = new Float64Array(HASH_SIZE);
    for (let x = 0; x < HASH_SIZE; x++) {
      row[x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * HASH_SIZE));
    }
    table.push(row);
  }
  return table;
}
/** Retourne un Float64Array de 32 x 32 valeurs de gris (0-255). */
function grayscaleSamples(sourceCanvas) {
  const canvas = document.createElement('canvas');
  canvas.width = HASH_SIZE;
  canvas.height = HASH_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, HASH_SIZE, HASH_SIZE);
  const data = ctx.getImageData(0, 0, HASH_SIZE, HASH_SIZE).data;
  const gray = new Float64Array(HASH_SIZE * HASH_SIZE);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  return gray;
}
/** Retourne le hash sous la forme { hi, lo } (deux entiers 32 bits non signés). */
function computePHash(gray) {
  const coefs = new Float64Array(HASH_BITS);
  for (let v = 0; v < DCT_LOW; v++) {
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      for (let y = 0; y < HASH_SIZE; y++) {
        let rowSum = 0;
        for (let x = 0; x < HASH_SIZE; x++) rowSum += gray[y * HASH_SIZE + x] * DCT_COS[u][x];
        sum += rowSum * DCT_COS[v][y];
      }
      coefs[v * DCT_LOW + u] = sum;
    }
  }
  const sorted = Array.from(coefs).sort((a, b) => a - b);
  const median = sorted[HASH_BITS / 2];
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < HASH_BITS; i++) {
    if (coefs[i] > median) {
      if (i < 32) lo |= 1 << i;
      else hi |= 1 << (i - 32);
    }
  }
  return { hi: hi >>> 0, lo: lo >>> 0 };
}
/** Nombre de bits à 1 dans un entier 32 bits. */
function popcount32(x) {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
/** Distance de Hamming entre deux hashs 64 bits. */
function hammingDistance(a, b) {
  return popcount32((a.hi ^ b.hi) >>> 0) + popcount32((a.lo ^ b.lo) >>> 0);
}
/** Similarité en pourcentage à partir d'une distance de Hamming. */
function similarityPercent(distance) {
  return Math.round((1 - distance / HASH_BITS) * 100);
}
/** Distance maximale admise pour un seuil de similarité donné.
 *  90 % -> 6 bits sur 64 ; 80 % -> 12 bits. */
function maxDistanceFor(thresholdPercent) {
  return Math.floor(HASH_BITS * (1 - thresholdPercent / 100) + 1e-9);
}
/* ==========================================================================
   ANALYSE D'UNE PHOTO
   ========================================================================== */
async function analyzeFile(file, id) {
  const exifTime = await readExifDate(file);
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!width || !height) throw new Error('empty');
    const work = drawToCanvas(img, ANALYSIS_MAX_PX);
    const hash = computePHash(grayscaleSamples(work));
    const thumbBlob = await makeThumbnail(work);
    return {
      id,
      file,                                   // référence au fichier, pas de copie en mémoire
      name: file.name || `photo-${id}`,
      size: file.size,
      width,
      height,
      pixels: width * height,
      date: exifTime ?? file.lastModified,
      dateSource: exifTime !== null ? SOURCE_EXIF : SOURCE_FILE,
      hash,
      thumbUrl: URL.createObjectURL(thumbBlob),
    };
  } finally {
    URL.revokeObjectURL(url); // libère l'image décodée
  }
}
/** Message clair pour une image qui n'a pas pu être lue. */
function describeError(file) {
  const isHeic = /heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name);
  if (isHeic) {
    return 'format HEIC non décodé par ce navigateur. Sur iPhone : Réglages > Appareil photo > Formats > Le plus compatible, ou exportez la photo en JPEG.';
  }
  return 'image illisible ou format non pris en charge.';
}
/* ==========================================================================
   IMPORT PAR LOTS
   ========================================================================== */
async function importFiles(files) {
  if (state.busy) return;
  clearMessages();
  if (!files.length) return;
  const room = MAX_PHOTOS - state.photos.length;
  if (room <= 0) {
    showMessage(`Limite de ${MAX_PHOTOS} photos atteinte pour cette session. Utilisez « Tout réinitialiser » pour recommencer.`, 'warn');
    return;
  }
  let toProcess = files;
  if (files.length > room) {
    toProcess = files.slice(0, room);
    showMessage(`Vous avez choisi ${files.length} photos. Seules les ${room} premières seront analysées (limite de ${MAX_PHOTOS} par session).`, 'warn');
  }
  const total = toProcess.length;
  let done = 0;
  let failed = 0;
  setBusy(true);
  showProgress(0, total);
  for (let start = 0; start < total; start += BATCH_SIZE) {
    for (const file of toProcess.slice(start, start + BATCH_SIZE)) {
      try {
        state.photos.push(await analyzeFile(file, state.nextId++));
      } catch (err) {
        failed++;
        state.errors.push({ name: file.name, reason: describeError(file) });
      }
      done++;
      showProgress(done, total);
    }
    await pause();
  }
  setBusy(false);
  hideProgress();
  regroup();
  render();
  showMessage(`${total - failed} photo(s) analysée(s)${failed ? `, ${failed} ignorée(s)` : ''}.`);
}
/* ==========================================================================
   REGROUPEMENT (union-find sur la distance de Hamming)
   ========================================================================== */
function buildGroups(photos, maxDist) {
  const parent = photos.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (let i = 0; i < photos.length; i++) {
    for (let j = i + 1; j < photos.length; j++) {
      if (hammingDistance(photos[i].hash, photos[j].hash) <= maxDist) {
        parent[find(i)] = find(j);
      }
    }
  }
  const byRoot = new Map();
  photos.forEach((p, i) => {
    const root = find(i);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(p);
  });
  return [...byRoot.values()].filter((g) => g.length > 1);
}
/** Recalcule les groupes et met des décisions par défaut (meilleure photo conservée). */
function regroup() {
  const maxDist = maxDistanceFor(state.settings.threshold);
  state.groups = buildGroups(state.photos, maxDist);
  for (const group of state.groups) {
    const best = bestOf(group);
    for (const p of group) {
      if (!state.removeFlags.has(p.id)) state.removeFlags.set(p.id, p !== best);
    }
    // Invariant : au moins une photo conservée par groupe
    if (group.every(isRemoved)) state.removeFlags.set(best.id, false);
  }
}
/** Ordre de préférence : résolution, puis taille du fichier, puis date la plus ancienne. */
function comparePreference(a, b) {
  if (b.pixels !== a.pixels) return b.pixels - a.pixels;
  if (b.size !== a.size) return b.size - a.size;
  return a.date - b.date;
}
function bestOf(group) {
  return [...group].sort(comparePreference)[0];
}
/** Pire similarité au sein du groupe (distance maximale entre deux membres). */
function minSimilarity(group) {
  let maxD = 0;
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      maxD = Math.max(maxD, hammingDistance(group[i].hash, group[j].hash));
    }
  }
  return similarityPercent(maxD);
}
const isRemoved = (p) => state.removeFlags.get(p.id) === true;
/* ==========================================================================
   TRI
   ========================================================================== */
function compareBy(key, dir) {
  const sign = dir === 'desc' ? -1 : 1;
  const comparators = {
    date: (a, b) => a.date - b.date,
    size: (a, b) => a.size - b.size,
    name: (a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true, sensitivity: 'base' }),
  };
  const cmp = comparators[key];
  return (a, b) => sign * cmp(a, b);
}
const sortPhotos = (list) =>
  [...list].sort(compareBy(state.settings.sortKey, state.settings.sortDir));
/** Groupes triés selon le tri courant (ordre d'affichage et numérotation). */
function orderedGroups() {
  const cmp = compareBy(state.settings.sortKey, state.settings.sortDir);
  return state.groups
    .map((g) => sortPhotos(g))
    .sort((a, b) => cmp(a[0], b[0]));
}
/* ==========================================================================
   DÉCISIONS : retirer / conserver
   ========================================================================== */
function setRemoval(group, photo, remove) {
  const othersAllRemoved = group.every((p) => p === photo || isRemoved(p));
  if (remove && othersAllRemoved) {
    showMessage('Au moins une photo doit rester conservée dans chaque groupe.', 'warn');
    render();
    return;
  }
  state.removeFlags.set(photo.id, remove);
  render();
}
/** « Garder celle-ci » : cette photo est conservée, les autres du groupe sont à retirer. */
function keepOnly(group, photo) {
  for (const p of group) state.removeFlags.set(p.id, p !== photo);
  render();
}
/** « Fusionner » : garde la meilleure photo, retire les autres du groupe. */
function resetGroup(group) {
  const best = bestOf(group);
  for (const p of group) state.removeFlags.set(p.id, p !== best);
  render();
}
/** Photos à retirer, avec leur groupe et la photo conservée de référence. */
function buildRemovalRows() {
  const rows = [];
  orderedGroups().forEach((group, index) => {
    const best = bestOf(group);
    const keeper = !isRemoved(best)
      ? best
      : group.find((p) => !isRemoved(p));
    for (const p of group) {
      if (!isRemoved(p)) continue;
      rows.push({
        photo: p,
        groupNo: index + 1,
        keeper,
        similarity: similarityPercent(hammingDistance(p.hash, keeper.hash)),
      });
    }
  });
  return rows;
}
function keptPhotos() {
  const removedIds = new Set(buildRemovalRows().map((r) => r.photo.id));
  return sortPhotos(state.photos.filter((p) => !removedIds.has(p.id)));
}
/* ==========================================================================
   AFFICHAGE
   ========================================================================== */
function render() {
  const hasData = state.photos.length > 0 || state.errors.length > 0;
  $('results').hidden = !hasData;
  if (!hasData) return;
  renderSummary();
  renderGroups();
  renderAllPhotos();
  renderRemoval();
  renderKept();
  renderErrors();
}
function renderSummary() {
  const removal = buildRemovalRows().length;
  const exif = state.photos.filter((p) => p.dateSource === SOURCE_EXIF).length;
  const files = state.photos.length - exif;
  $('summary').textContent =
    `${state.photos.length} photos analysées · ${state.groups.length} groupe(s) de doublons · ` +
    `${removal} à retirer · ${keptPhotos().length} conservées`;
  $('date-source').textContent = state.photos.length
    ? `Date utilisée pour le tri : EXIF (prise de vue) pour ${exif} photo(s), ` +
      `date de modification du fichier pour ${files}. La date de modification peut correspondre à la date de copie.`
    : '';
}
function renderGroups() {
  const groups = orderedGroups();
  $('group-count').textContent = groups.length;
  $('groups').replaceChildren(
    ...(groups.length
      ? groups.map(groupCard)
      : [h('p', { class: 'muted' }, 'Aucun doublon détecté avec ce seuil.')])
  );
}
function groupCard(group, index) {
  const best = bestOf(group);
  const removedCount = group.filter(isRemoved).length;
  return h('section', { class: 'group' },
    h('h3', {}, `Groupe ${index + 1} · ${group.length} photos`),
    h('p', { class: 'small muted' },
      `Similarité minimale : ${minSimilarity(group)} % · ${removedCount} à retirer`),
    h('button', { class: 'btn primary block', type: 'button', onclick: () => resetGroup(group) },
      'Fusionner : garder la meilleure, retirer les autres'),
    group.map((p) => memberCard(group, p, best))
  );
}
function memberCard(group, photo, best) {
  const removed = isRemoved(photo);
  const similarity = photo === best
    ? null
    : similarityPercent(hammingDistance(photo.hash, best.hash));
  return h('article', { class: removed ? 'member removed' : 'member' },
    h('img', { class: 'thumb', src: photo.thumbUrl, alt: `Miniature de ${photo.name}`, loading: 'lazy' }),
    h('div', {},
      h('p', { class: 'name' }, photo.name),
      h('p', { class: 'small muted' }, `${formatDate(photo.date)} · ${sourceLabel(photo)}`),
      h('p', { class: 'small muted' }, `${photo.width} × ${photo.height} · ${formatSize(photo.size)}`),
      h('p', { class: 'small' },
        photo === best ? 'Meilleure photo (conservée par défaut)' : `Similarité avec la meilleure : ${similarity} %`),
      h('label', { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: removed,
          onchange: (e) => setRemoval(group, photo, e.target.checked),
        }),
        'À retirer'),
      h('button', { class: 'btn', type: 'button', onclick: () => keepOnly(group, photo) },
        'Garder celle-ci')
    )
  );
}
function renderAllPhotos() {
  const inGroup = new Set(state.groups.flat().map((p) => p.id));
  $('all-photos').replaceChildren(
    ...sortPhotos(state.photos).map((p) =>
      h('figure', { class: 'tile' },
        h('img', { src: p.thumbUrl, alt: `Miniature de ${p.name}`, loading: 'lazy' }),
        h('p', {}, inGroup.has(p.id) ? `Doublon · ${p.name}` : p.name)
      )
    )
  );
}
function renderRemoval() {
  const rows = buildRemovalRows();
  $('removal-count').textContent = rows.length;
  $('export-csv').disabled = rows.length === 0;
  $('removal-list').replaceChildren(
    ...(rows.length
      ? rows.map(removalItem)
      : [h('p', { class: 'muted' }, 'Aucune photo à retirer.')])
  );
}
function removalItem(row) {
  const p = row.photo;
  return h('div', { class: 'list-item' },
    h('img', { src: p.thumbUrl, alt: `Miniature de ${p.name}`, loading: 'lazy' }),
    h('div', {},
      h('p', { class: 'name' }, p.name),
      h('p', { class: 'small muted' }, `${formatDate(p.date)} · ${sourceLabel(p)}`),
      h('p', { class: 'small muted' },
        `Doublon de « ${row.keeper.name} » (similarité ${row.similarity} %)`)
    )
  );
}
function renderKept() {
  const list = keptPhotos();
  $('kept-count').textContent = list.length;
  $('download-kept').disabled = list.length === 0;
  $('kept-list').replaceChildren(...list.map(keptItem));
}
function keptItem(p) {
  return h('div', { class: 'list-item' },
    h('img', { src: p.thumbUrl, alt: `Miniature de ${p.name}`, loading: 'lazy' }),
    h('div', {},
      h('p', { class: 'name' }, p.name),
      h('p', { class: 'small muted' }, `${formatDate(p.date)} · ${formatSize(p.size)}`),
      h('button', { class: 'btn', type: 'button', onclick: () => downloadBlob(p.file, p.name) },
        'Télécharger')
    )
  );
}
function renderErrors() {
  $('errors-box').hidden = state.errors.length === 0;
  $('errors-list').replaceChildren(
    ...state.errors.map((e) => h('li', {}, `${e.name} : ${e.reason}`))
  );
}
/* ==========================================================================
   EXPORT ET TÉLÉCHARGEMENTS
   ========================================================================== */
/** Téléchargement d'un Blob via un lien temporaire. */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
/** Protège contre l'injection de formules dans Excel et met la valeur entre guillemets si besoin. */
function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** CSV séparé par « ; » (Excel français), avec BOM UTF-8. */
function buildCsv(rows) {
  const header = [
    'Nom du fichier', 'Date (ISO)', 'Source de la date', 'Largeur', 'Hauteur',
    'Taille (octets)', 'Groupe', 'Photo conservée', 'Similarité (%)',
  ];
  const lines = [header, ...rows.map((r) => [
    r.photo.name,
    new Date(r.photo.date).toISOString(),
    r.photo.dateSource === SOURCE_EXIF ? 'EXIF' : 'modification du fichier',
    r.photo.width,
    r.photo.height,
    r.photo.size,
    r.groupNo,
    r.keeper.name,
    r.similarity,
  ])];
  return '\uFEFF' + lines.map((line) => line.map(csvCell).join(';')).join('\r\n');
}
function onExportCsv() {
  const rows = buildRemovalRows();
  if (!rows.length) return;
  const blob = new Blob([buildCsv(rows)], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, `photos-a-supprimer-${todayIso()}.csv`);
}
async function onDownloadKept() {
  const list = keptPhotos();
  if (!list.length) return;
  const ok = confirm(
    `Télécharger ${list.length} fichier(s) un par un ? iOS peut demander une confirmation pour chacun.`
  );
  if (!ok) return;
  for (const p of list) {
    downloadBlob(p.file, p.name);
    await sleep(DOWNLOAD_DELAY_MS);
  }
  showMessage('Téléchargements lancés. Si iOS en bloque certains, utilisez les boutons « Télécharger » un par un.');
}
/* ==========================================================================
   RÉINITIALISATION
   ========================================================================== */
function resetSession() {
  if (!confirm('Effacer toutes les photos de la session ?')) return;
  for (const p of state.photos) URL.revokeObjectURL(p.thumbUrl);
  state.photos = [];
  state.errors = [];
  state.groups = [];
  state.removeFlags.clear();
  $('file-input').value = '';
  clearMessages();
  render();
}
/* ==========================================================================
   INTERFACE : écouteurs
   ========================================================================== */
function updateSortDirLabel() {
  $('sort-dir').textContent = state.settings.sortDir === 'asc' ? 'Croissant ↑' : 'Décroissant ↓';
}
function updateThresholdLabel() {
  const t = Number($('threshold').value);
  $('threshold-value').textContent = t;
  $('threshold-hint').textContent =
    `Seuil : au plus ${maxDistanceFor(t)} bits différents sur ${HASH_BITS}.`;
}
function init() {
  loadSettings();
  $('sort-key').value = state.settings.sortKey;
  updateSortDirLabel();
  $('threshold').value = state.settings.threshold;
  updateThresholdLabel();
  $('file-input').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []); // copie avant de vider l'input
    e.target.value = '';
    importFiles(files);
  });
  $('sort-key').addEventListener('change', (e) => {
    state.settings.sortKey = e.target.value;
    saveSettings();
    render();
  });
  $('sort-dir').addEventListener('click', () => {
    state.settings.sortDir = state.settings.sortDir === 'asc' ? 'desc' : 'asc';
    updateSortDirLabel();
    saveSettings();
    render();
  });
  $('threshold').addEventListener('input', updateThresholdLabel);
  $('threshold').addEventListener('change', (e) => {
    state.settings.threshold = Number(e.target.value);
    saveSettings();
    regroup();
    render();
  });
  $('export-csv').addEventListener('click', onExportCsv);
  $('download-kept').addEventListener('click', onDownloadKept);
  $('reset').addEventListener('click', resetSession);
  render();
}
document.addEventListener('DOMContentLoaded', init);
