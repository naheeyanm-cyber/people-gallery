'use strict';

const MODEL_URL = './models/';
const DB_NAME = 'people-gallery';
const TAG_COLORS = ['#8b6cff', '#0ea5b7', '#16a36a', '#d97706', '#e0445f', '#c144b5', '#3b82f6', '#64748b'];
const SWATCHES = [...TAG_COLORS, '#ef4444', '#facc15', '#84cc16', '#f472b6'];

let db = null;
let photos = [];
let people = [];
let tags = [];
let tagColors = {};
let personIdCounter = 1;
let similarityThreshold = 0.55;
let theme = 'dark';

let currentView = 'all';
let activePersonId = null;
let tagFilter = 'all'; // 'all' | 'untagged' | 'tag:<name>'
let photoSearchQuery = '';
let photoSortBy = 'newest';
const selectedPhotoIds = new Set();
const selectedPersonIds = new Set();

let lightboxIds = [];
let lightboxIndex = -1;
let showBoxes = true;

let modelState = 'loading';
let importQueue = [];
let importing = false;
let draggedPersonId = null;

const $ = id => document.getElementById(id);

/* ---------- Utilities ---------- */
function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function tagColor(name) {
  if (Object.hasOwn(tagColors, name)) return tagColors[name];
  let h = 0;
  for (const c of name.toLowerCase()) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

// Dark text on light colours, white on dark ones.
function tagStyle(name) {
  const color = tagColor(name);
  const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  return `background:${color};color:${r * 0.299 + g * 0.587 + b * 0.114 > 160 ? '#16161d' : '#fff'}`;
}

function logDebug(message, level = 'info') {
  const line = document.createElement('div');
  line.style.color = { error: '#ff7d93', warn: '#ffb648', success: '#2fd680' }[level] || '#b4b4c0';
  line.textContent = `[${new Date().toLocaleTimeString([], { hour12: false })}] ${message}`;
  $('debug-body').appendChild(line);
  $('debug-body').scrollTop = $('debug-body').scrollHeight;
}
function toggleDebugDrawer() { $('debug-drawer').classList.toggle('show'); }
function clearDebugLog() { $('debug-body').innerHTML = ''; }

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  $('toast-wrap').appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

/* ---------- Storage (IndexedDB) ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('photos', { keyPath: 'id' });
      req.result.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function write(storeName, fn) {
  if (!db) return Promise.resolve();
  return new Promise(resolve => {
    const tx = db.transaction(storeName, 'readwrite');
    fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => {
      logDebug(`Save failed: ${tx.error?.message}`, 'error');
      showToast('Could not save — check free disk space.', 'error');
      resolve();
    };
  });
}

const savePhotos = list => write('photos', s => list.forEach(({ url, ...record }) => s.put(record)));
const saveMeta = () => write('meta', s => s.put({ people, tags, tagColors, personIdCounter, similarityThreshold, theme }, 'state'));

async function loadState() {
  db = await openDb();
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction(['photos', 'meta']);
  const [records, meta] = await Promise.all([
    read(tx.objectStore('photos').getAll()),
    read(tx.objectStore('meta').get('state'))
  ]);
  photos = records.map(r => ({ ...r, url: URL.createObjectURL(r.blob) }));
  if (meta) {
    people = meta.people || [];
    tags = meta.tags || [];
    tagColors = meta.tagColors || {};
    personIdCounter = meta.personIdCounter || 1;
    similarityThreshold = meta.similarityThreshold || 0.55;
    theme = meta.theme || 'dark';
  }
}

/* ---------- Tags ---------- */
// Returns the existing spelling of a tag (case-insensitive), creating it if needed.
function ensureTag(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) return null;
  const existing = tags.find(t => t.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  tags.push(name);
  return name;
}

function addTagToPhotos(list, tag) {
  list.forEach(p => { if (!p.tags.includes(tag)) p.tags.push(tag); });
}

const photosOfPerson = personId => photos.filter(p => p.faces.some(f => f.personId === personId));
const personById = id => people.find(p => p.id === id);

function createGlobalTag() {
  const input = $('new-tag-input');
  const before = tags.length;
  const tag = ensureTag(input.value);
  if (!tag) return;
  showToast(tags.length > before ? `Created tag "${tag}"` : `Tag "${tag}" already exists`, tags.length > before ? 'success' : 'info');
  input.value = '';
  saveMeta();
  render();
}

function deleteGlobalTag(tag) {
  tags = tags.filter(t => t !== tag);
  delete tagColors[tag];
  const touched = photos.filter(p => p.tags.includes(tag));
  touched.forEach(p => { p.tags = p.tags.filter(t => t !== tag); });
  people.forEach(p => { p.tags = p.tags.filter(t => t !== tag); });
  if (tagFilter === `tag:${tag}`) tagFilter = 'all';
  savePhotos(touched);
  saveMeta();
  render();
  showToast(`Deleted tag "${tag}"`);
}

// Tagging a person also tags every photo they appear in.
function setTagOnPeople(ids, raw, on) {
  const tag = ensureTag(raw);
  const chosen = people.filter(p => ids.includes(p.id));
  if (!tag || !chosen.length) return;
  let list = photos.filter(photo => photo.faces.some(f => ids.includes(f.personId)));
  if (on) {
    chosen.forEach(p => { if (!p.tags.includes(tag)) p.tags.push(tag); });
    addTagToPhotos(list, tag);
    if (ids.some(id => selectedPersonIds.has(id))) selectedPersonIds.clear();
  } else {
    chosen.forEach(p => { p.tags = p.tags.filter(t => t !== tag); });
    // Keep the tag on photos where someone else in the picture also carries it.
    list = list.filter(photo => !photo.faces.some(f => personById(f.personId)?.tags.includes(tag)));
    list.forEach(photo => { photo.tags = photo.tags.filter(t => t !== tag); });
  }
  savePhotos(list);
  saveMeta();
  render();
  const who = chosen.length === 1 ? chosen[0].name : `${chosen.length} people`;
  showToast(`${on ? 'Tagged' : 'Untagged'} ${who} "${tag}" (${list.length} photo${list.length === 1 ? '' : 's'})`, 'success');
}

const tagPerson = (id, raw) => setTagOnPeople([id], raw, true);
const untagPerson = (id, tag) => setTagOnPeople([id], tag, false);

/* ---------- AI models & face detection ---------- */
function setModelStatus(state, title, desc) {
  modelState = state;
  $('model-spinner').classList.toggle('hidden', state !== 'loading');
  $('model-ok-icon').classList.toggle('hidden', state !== 'ready');
  $('model-err-icon').classList.toggle('hidden', state !== 'error');
  $('btn-retry-models').classList.toggle('hidden', state !== 'error');
  $('model-title').textContent = title;
  $('model-desc').textContent = desc;
  $('model-status-banner').classList.remove('hidden');
}

async function loadModels() {
  setModelStatus('loading', 'Loading AI face-grouping models…', 'Photos you add now are scanned as soon as this finishes.');
  try {
    if (typeof faceapi === 'undefined') throw new Error('face-api library is missing');
    await Promise.all([
      faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
    ]);
    setModelStatus('ready', 'Face grouping ready', 'Runs entirely on this computer.');
    logDebug('AI models loaded', 'success');
    setTimeout(() => { if (modelState === 'ready') $('model-status-banner').classList.add('hidden'); }, 2500);
  } catch (err) {
    setModelStatus('error', 'Face grouping unavailable', 'Viewing and tagging still work. Photos added now are not grouped into People.');
    logDebug(`Model load failed: ${err.message}`, 'error');
  }
  runImportQueue();
}

function drawScaled(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return { canvas, scale };
}

function cropFaceAvatar(canvas, box) {
  const side = Math.min(Math.max(box.width, box.height) * 1.7, canvas.width, canvas.height);
  const x = Math.min(Math.max(0, box.x + box.width / 2 - side / 2), canvas.width - side);
  const y = Math.min(Math.max(0, box.y + box.height / 2 - side / 2), canvas.height - side);
  const out = document.createElement('canvas');
  out.width = out.height = 220;
  out.getContext('2d').drawImage(canvas, x, y, side, side, 0, 0, 220, 220);
  return out.toDataURL('image/jpeg', 0.86);
}

function distance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

// Two faces in the same photo are never the same person, hence `exclude`.
function closestPerson(descriptor, faces, exclude) {
  let best = null;
  let bestDist = similarityThreshold;
  for (const face of faces) {
    if (!face.personId || exclude.has(face.personId)) continue;
    const d = distance(descriptor, face.descriptor);
    if (d <= bestDist) { best = face.personId; bestDist = d; }
  }
  return best;
}

function newPerson(avatar) {
  const n = personIdCounter++;
  const person = { id: `person_${n}`, name: `Person ${n}`, avatar, tags: [] };
  people.push(person);
  return person;
}

async function detectFaces(img) {
  const { canvas, scale } = drawScaled(img, 1600);
  const detections = await faceapi
    .detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.45 }))
    .withFaceLandmarks()
    .withFaceDescriptors();
  const known = photos.flatMap(p => p.faces);
  const taken = new Set();
  return detections.map(det => {
    const b = det.detection.box;
    const descriptor = Array.from(det.descriptor);
    const avatar = cropFaceAvatar(canvas, b);
    const personId = closestPerson(descriptor, known, taken) || newPerson(avatar).id;
    taken.add(personId);
    return { box: { x: b.x / scale, y: b.y / scale, width: b.width / scale, height: b.height / scale }, descriptor, avatar, personId };
  });
}

/* ---------- Import ---------- */
function triggerFileInput() { $('file-input').click(); }

function handleFileSelect(event) {
  addFiles(Array.from(event.target.files || []));
  event.target.value = '';
}

function addFiles(files) {
  const images = files.filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name));
  if (!images.length) return showToast('No image files found.');
  importQueue.push(...images);
  if (modelState === 'loading') showToast(`${images.length} photo(s) queued while AI loads…`);
  runImportQueue();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('unsupported or damaged image'));
    img.src = url;
  });
}

async function runImportQueue() {
  if (importing || modelState === 'loading' || !importQueue.length) return;
  importing = true;
  const banner = $('processing-banner');
  banner.classList.remove('hidden');
  let done = 0, added = 0, faceTotal = 0, skipped = 0, failed = 0;

  while (importQueue.length) {
    const file = importQueue.shift();
    const total = done + importQueue.length + 1;
    $('processing-stats').textContent = `${done} / ${total} • ${faceTotal} faces`;
    if (photos.some(p => p.name === file.name && p.size === file.size && p.modified === file.lastModified)) {
      skipped++;
    } else {
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImage(url);
        let faces = [];
        if (modelState === 'ready') {
          try { faces = await detectFaces(img); }
          catch (err) { logDebug(`Face scan failed for "${file.name}": ${err.message}`, 'warn'); }
        }
        const photo = {
          id: crypto.randomUUID(),
          name: file.name,
          size: file.size,
          modified: file.lastModified,
          addedAt: Date.now() + added,
          blob: file.slice(0, file.size, file.type),
          url,
          thumb: drawScaled(img, 480).canvas.toDataURL('image/webp', 0.82),
          width: img.naturalWidth,
          height: img.naturalHeight,
          faces,
          tags: []
        };
        // Photos inherit the tags of the people recognised in them.
        faces.forEach(f => personById(f.personId)?.tags.forEach(t => addTagToPhotos([photo], t)));
        photos.push(photo);
        await savePhotos([photo]);
        await saveMeta();
        added++;
        faceTotal += faces.length;
        logDebug(`Added "${file.name}": ${faces.length} face(s)`, 'success');
      } catch (err) {
        URL.revokeObjectURL(url);
        failed++;
        logDebug(`Could not add "${file.name}": ${err.message}`, 'error');
      }
    }
    done++;
    $('processing-bar').style.width = `${Math.round(done / (done + importQueue.length) * 100)}%`;
    updateBadges();
  }

  importing = false;
  banner.classList.add('hidden');
  $('processing-bar').style.width = '0%';
  render();
  const notes = [skipped && `${skipped} already added`, failed && `${failed} failed`].filter(Boolean).join(', ');
  showToast(`Added ${added} photo(s), ${faceTotal} face(s)${notes ? ` — ${notes}` : ''}.`, added ? 'success' : 'info');
}

/* ---------- Views ---------- */
function updateBadges() {
  $('badge-all').textContent = photos.length;
  $('badge-people').textContent = people.length;
  $('badge-tags').textContent = tags.length;
}

function switchView(view, personId = null) {
  currentView = view;
  activePersonId = personId;
  selectedPhotoIds.clear();
  selectedPersonIds.clear();
  window.scrollTo(0, 0);
  render();
}

function render() {
  if (currentView === 'person' && !personById(activePersonId)) currentView = 'people';
  updateBadges();

  const navKey = currentView === 'person' ? 'people' : currentView;
  ['all', 'people', 'tags'].forEach(k => {
    $(`nav-${k}`).classList.toggle('active', k === navKey);
    $(`mob-${k}`).classList.toggle('active', k === navKey);
  });

  ['dropzone', 'all-toolbar', 'photo-grid', 'people-grid', 'tags-view', 'person-header', 'btn-back', 'empty-state']
    .forEach(id => $(id).classList.add('hidden'));
  $('people-bulk-bar').classList.remove('show');

  if (currentView === 'all') {
    $('page-title').textContent = 'All Photos';
    if (!photos.length) {
      $('page-sub').textContent = 'No photos yet';
      $('dropzone').classList.remove('hidden');
    } else {
      $('all-toolbar').classList.remove('hidden');
      $('photo-grid').classList.remove('hidden');
      refreshPhotosView();
    }
  } else if (currentView === 'people') {
    $('page-title').textContent = 'People';
    $('page-sub').textContent = `${people.length} people — drag one card onto another to merge, right-click to tag`;
    if (people.length) {
      $('people-grid').classList.remove('hidden');
      renderPeopleGrid();
    } else if (!photos.length) {
      $('dropzone').classList.remove('hidden');
    } else {
      $('empty-state').textContent = 'No faces detected in your photos yet.';
      $('empty-state').classList.remove('hidden');
    }
  } else if (currentView === 'tags') {
    $('page-title').textContent = 'Tags';
    $('page-sub').textContent = `${tags.length} tag(s) — click a tag to see its photos, or its colour square to recolour it`;
    $('tags-view').classList.remove('hidden');
    renderTagsTab();
  } else {
    renderPersonView();
  }
}

/* ---------- All Photos, filtering & selection ---------- */
function getFilteredPhotos() {
  let list = [...photos];
  if (tagFilter === 'untagged') list = list.filter(p => !p.tags.length);
  else if (tagFilter.startsWith('tag:')) list = list.filter(p => p.tags.includes(tagFilter.slice(4)));
  const q = photoSearchQuery.trim().toLowerCase();
  if (q) list = list.filter(p => p.name.toLowerCase().includes(q));
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  if (photoSortBy === 'name-asc') list.sort(byName);
  else if (photoSortBy === 'name-desc') list.sort((a, b) => byName(b, a));
  else if (photoSortBy === 'faces-desc') list.sort((a, b) => b.faces.length - a.faces.length);
  else list.sort((a, b) => b.addedAt - a.addedAt);
  return list;
}

function renderTagFilters() {
  const chip = (key, label, count, color) =>
    `<button class="chip ${tagFilter === key ? 'active' : ''}" data-filter="${esc(key)}">` +
    (color ? `<span class="dot" style="background:${color}"></span>` : '') +
    `${esc(label)} <span class="count">${count}</span></button>`;
  $('tag-filters').innerHTML =
    chip('all', 'All', photos.length) +
    chip('untagged', 'Untagged', photos.filter(p => !p.tags.length).length) +
    tags.map(t => chip(`tag:${t}`, t, photos.filter(p => p.tags.includes(t)).length, tagColor(t))).join('');
}

function tagOptions(placeholder) {
  return `<option value="">${placeholder}</option>` + tags.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
}

function refreshPhotosView() {
  if (currentView !== 'all') return;
  const list = getFilteredPhotos();
  // A selection only ever contains photos that are visible, so bulk actions cannot hit hidden ones.
  const visible = new Set(list.map(p => p.id));
  selectedPhotoIds.forEach(id => { if (!visible.has(id)) selectedPhotoIds.delete(id); });
  $('page-sub').textContent = `${list.length} of ${photos.length} photo(s) — drag to select, right-click to tag`;
  renderTagFilters();
  updatePhotoBulkBar();
  renderPhotoGrid(list);
}

function updatePhotoBulkBar() {
  $('photo-bulk-bar').classList.toggle('show', selectedPhotoIds.size > 0);
  $('photo-bulk-count').textContent = `${selectedPhotoIds.size} selected`;
  $('bulk-tag-add').innerHTML = tagOptions('Add tag…') + '<option value="__new__">+ New tag…</option>';
  $('bulk-tag-remove').innerHTML = tagOptions('Remove tag…');
}

function renderPhotoGrid(list) {
  const selectable = currentView === 'all';
  $('photo-grid').innerHTML = list.length ? list.map(photo => {
    const selected = selectedPhotoIds.has(photo.id);
    const extra = photo.tags.length - 3;
    return `
      <div class="photo-card ${selected ? 'selected' : ''}" data-id="${photo.id}" tabindex="0" title="${esc(photo.name)}">
        <img src="${photo.thumb}" alt="${esc(photo.name)}" draggable="false" />
        ${photo.faces.length ? `<span class="photo-face-count">${photo.faces.length} face${photo.faces.length > 1 ? 's' : ''}</span>` : ''}
        ${selectable ? `<button class="photo-check" data-action="select" aria-label="Select photo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5"><path d="M20 6L9 17l-5-5"/></svg></button>` : ''}
        ${photo.tags.length ? `<div class="photo-overlay">${photo.tags.slice(0, 3).map(t => `<span class="tagbit" style="${tagStyle(t)}">${esc(t)}</span>`).join('')}${extra > 0 ? `<span class="tagbit">+${extra}</span>` : ''}</div>` : ''}
        <button class="photo-del" data-action="delete" aria-label="Delete photo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg></button>
      </div>`;
  }).join('') : `<div class="empty-state" style="grid-column:1/-1">No photos match this tag or search.</div>`;
}

function selectAllFilteredPhotos() {
  getFilteredPhotos().forEach(p => selectedPhotoIds.add(p.id));
  refreshPhotosView();
}

function clearPhotoSelection() {
  selectedPhotoIds.clear();
  refreshPhotosView();
}

function setTagOnPhotos(ids, raw, on) {
  const tag = ensureTag(raw);
  const wanted = new Set(ids);
  const list = photos.filter(p => wanted.has(p.id));
  if (!tag || !list.length) return;
  if (on) {
    addTagToPhotos(list, tag);
    if (ids.some(id => selectedPhotoIds.has(id))) selectedPhotoIds.clear();
  } else {
    list.forEach(p => { p.tags = p.tags.filter(t => t !== tag); });
  }
  savePhotos(list);
  saveMeta();
  if (lightboxIndex >= 0) {
    updateBadges();
    renderLightboxTags(activePhoto());
  } else render();
  showToast(`${on ? 'Added' : 'Removed'} "${tag}" ${on ? 'to' : 'from'} ${list.length} photo(s).`, 'success');
}

function bulkTagSelectedPhotos(select) {
  const value = select.value;
  select.value = '';
  if (value === '__new__') return openTagPrompt();
  if (value) applyBulkTag(value);
}

const applyBulkTag = raw => setTagOnPhotos([...selectedPhotoIds], raw, true);

function bulkUntagSelectedPhotos(select) {
  if (select.value) setTagOnPhotos([...selectedPhotoIds], select.value, false);
}

function bulkDeleteSelectedPhotos() {
  const ids = [...selectedPhotoIds];
  if (!ids.length) return;
  askConfirm(`Delete ${ids.length} photo(s)?`, 'They are removed from this app. Your original files are not touched.', 'Delete', () => deletePhotos(ids));
}

function deletePhotos(ids) {
  const gone = new Set(ids);
  photos.forEach(p => { if (gone.has(p.id)) URL.revokeObjectURL(p.url); });
  photos = photos.filter(p => !gone.has(p.id));
  ids.forEach(id => selectedPhotoIds.delete(id));
  prunePeople();
  write('photos', s => ids.forEach(id => s.delete(id)));
  saveMeta();
  render();
  showToast(`Removed ${ids.length} photo(s).`);
}

// Drops people with no faces left and re-points avatars.
function prunePeople() {
  people = people.filter(person => {
    const face = photos.flatMap(p => p.faces).find(f => f.personId === person.id);
    return Boolean(face);
  });
}

/* ---------- People ---------- */
// A square cut from the original photo around the person's largest face, with room to see the picture.
function portrait(person) {
  let best = null;
  photos.forEach(photo => photo.faces.forEach(face => {
    if (face.personId === person.id && (!best || face.box.width > best.box.width)) best = { photo, box: face.box };
  }));
  if (!best) return `<img src="${person.avatar}" alt="" draggable="false" style="width:100%" />`;
  const { photo, box } = best;
  const side = Math.min(Math.max(box.width, box.height) * 2.8, photo.width, photo.height);
  const clamp = (value, max) => Math.min(Math.max(value, 0), max);
  const x = clamp(box.x + box.width / 2 - side / 2, photo.width - side);
  const y = clamp(box.y + box.height / 2 - side * 0.42, photo.height - side);
  return `<img src="${photo.url}" alt="" draggable="false" loading="lazy" decoding="async"
    style="width:${photo.width / side * 100}%;left:${-x / side * 100}%;top:${-y / side * 100}%" />`;
}

function renderPeopleGrid() {
  $('people-grid').innerHTML = people.map(person => {
    const count = photosOfPerson(person.id).length;
    const available = tags.filter(t => !person.tags.includes(t));
    return `
      <div class="person-card" draggable="true" data-id="${person.id}">
        <input type="checkbox" class="person-check" ${selectedPersonIds.has(person.id) ? 'checked' : ''} data-action="check" aria-label="Select person" />
        <div class="person-portrait" data-action="open" title="Show photos">${portrait(person)}</div>
        <input class="person-name" value="${esc(person.name)}" data-action="rename" aria-label="Name" />
        <div class="person-count" data-action="open">${count} photo${count === 1 ? '' : 's'} ›</div>
        <div class="person-tags">${person.tags.map(t => `<span class="person-tag" style="${tagStyle(t)}">${esc(t)}<button data-action="untag" data-tag="${esc(t)}" aria-label="Remove tag">×</button></span>`).join('')}</div>
        <div class="person-actions">
          <input class="input" data-action="newtag" list="tags-for-${person.id}" placeholder="Add tag + Enter" style="padding-left:12px;text-align:center;" />
          <datalist id="tags-for-${person.id}">${available.map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist>
        </div>
      </div>`;
  }).join('');
  updatePeopleBulkBar();
}

function updatePeopleBulkBar() {
  $('people-bulk-bar').classList.toggle('show', currentView === 'people' && selectedPersonIds.size > 0);
  $('people-bulk-count').textContent = `${selectedPersonIds.size} selected`;
  $('bulk-person-tag').innerHTML = tagOptions('Tag selected…');
}

function selectAllPeople() { people.forEach(p => selectedPersonIds.add(p.id)); renderPeopleGrid(); }
function clearPeopleSelection() { selectedPersonIds.clear(); renderPeopleGrid(); }

function bulkAssignTagToSelected(select) {
  if (select.value) setTagOnPeople([...selectedPersonIds], select.value, true);
}

function mergePeople(sourceId, targetId) {
  const source = personById(sourceId);
  const target = personById(targetId);
  if (!source || !target || source === target) return;
  const moved = photosOfPerson(sourceId);
  moved.forEach(p => p.faces.forEach(f => { if (f.personId === sourceId) f.personId = targetId; }));
  target.tags = [...new Set([...target.tags, ...source.tags])];
  people = people.filter(p => p !== source);
  selectedPersonIds.delete(sourceId);
  const all = photosOfPerson(targetId);
  target.tags.forEach(t => addTagToPhotos(all, t));
  savePhotos(all);
  saveMeta();
  showToast(`Merged ${source.name} into ${target.name}`, 'success');
}

function mergeSelectedPeople() {
  const [target, ...rest] = people.filter(p => selectedPersonIds.has(p.id)).map(p => p.id);
  if (!rest.length) return showToast('Select at least 2 people to merge.');
  rest.forEach(id => mergePeople(id, target));
  selectedPersonIds.clear();
  render();
}

function renamePerson(personId, value) {
  const person = personById(personId);
  const name = value.trim();
  if (!person || !name || name === person.name) return;
  person.name = name;
  saveMeta();
  showToast(`Renamed to "${name}"`, 'success');
}

function renderPersonView() {
  const person = personById(activePersonId);
  const list = photosOfPerson(person.id).sort((a, b) => b.addedAt - a.addedAt);
  $('page-title').textContent = person.name;
  $('page-sub').textContent = `${list.length} photo(s)`;
  $('btn-back').classList.remove('hidden');
  $('person-header').classList.remove('hidden');
  $('photo-grid').classList.remove('hidden');
  $('ph-portrait').innerHTML = portrait(person);
  $('ph-name').textContent = person.name;
  $('ph-count').textContent = `${list.length} photo(s)`;
  $('ph-tags').innerHTML = person.tags.map(t => `<span class="person-tag" style="${tagStyle(t)}">${esc(t)}</span>`).join('');
  renderPhotoGrid(list);
}

function renameActivePerson() {
  const person = personById(activePersonId);
  if (!person) return;
  $('rename-input').value = person.name;
  $('rename-overlay').classList.add('show');
  $('rename-input').select();
}
function closeRenameModal() { $('rename-overlay').classList.remove('show'); }
function savePersonName() {
  renamePerson(activePersonId, $('rename-input').value);
  closeRenameModal();
  render();
}

function openMergeModal() {
  const source = personById(activePersonId);
  if (!source) return;
  $('merge-source-name').textContent = source.name;
  const others = people.filter(p => p !== source);
  $('merge-list').innerHTML = others.length
    ? others.map(p => `<button class="modal-list-item" data-target="${p.id}"><img src="${p.avatar}" alt="" />${esc(p.name)}</button>`).join('')
    : '<p style="font-size:12px;color:var(--text-faint);text-align:center;">No other people to merge with.</p>';
  $('merge-overlay').classList.add('show');
}
function closeMergeModal() { $('merge-overlay').classList.remove('show'); }

/* ---------- Tags tab ---------- */
function renderTagsTab() {
  $('tags-grid').innerHTML = tags.length ? tags.map(t => {
    const count = photos.filter(p => p.tags.includes(t)).length;
    return `
      <div class="panel tag-card" data-tag="${esc(t)}" tabindex="0" style="cursor:pointer">
        <button class="tag-swatch" data-action="color" style="background:${tagColor(t)}" title="Change colour" aria-label="Change colour of ${esc(t)}"></button>
        <div style="min-width:0"><p class="tag-card-name">${esc(t)}</p><p class="tag-card-count">${count} photo${count === 1 ? '' : 's'}</p></div>
        <button class="tag-del" data-action="delete-tag" title="Delete tag">×</button>
      </div>`;
  }).join('') : '<div class="empty-state" style="grid-column:1/-1">No tags yet. Create one above, then add it to photos or people.</div>';
}

/* ---------- Photo viewer ---------- */
const activePhoto = () => photos.find(p => p.id === lightboxIds[lightboxIndex]);

function openLightbox(photoId) {
  // Snapshot what is on screen so arrows walk the same filtered, sorted list.
  lightboxIds = [...$('photo-grid').querySelectorAll('.photo-card')].map(el => el.dataset.id);
  lightboxIndex = lightboxIds.indexOf(photoId);
  if (lightboxIndex < 0) return;
  $('lightbox').classList.add('show');
  document.body.style.overflow = 'hidden';
  showLightboxPhoto();
}

function showLightboxPhoto() {
  const photo = activePhoto();
  if (!photo) return closeLightbox();
  $('lb-img').src = photo.url;
  $('lb-img').alt = photo.name;
  $('lb-filename').value = photo.name;
  $('lb-meta').textContent = `${lightboxIndex + 1} of ${lightboxIds.length} • ${photo.width}×${photo.height} • ${photo.faces.length} face(s)`;
  $('lb-tag-input').value = '';
  $('lightbox').querySelectorAll('.lb-nav').forEach(b => b.classList.toggle('hidden', lightboxIds.length < 2));
  renderLightboxBoxes(photo);
  renderLightboxTags(photo);
}

function lightboxStep(delta) {
  if (!lightboxIds.length) return;
  lightboxIndex = (lightboxIndex + delta + lightboxIds.length) % lightboxIds.length;
  showLightboxPhoto();
}

function closeLightbox() {
  $('lightbox').classList.remove('show');
  document.body.style.overflow = '';
  lightboxIds = [];
  lightboxIndex = -1;
  render(); // tags or names may have changed while viewing
}

function toggleFaceBoxes() {
  showBoxes = !showBoxes;
  const photo = activePhoto();
  if (photo) renderLightboxBoxes(photo);
}

// Percent positions keep the boxes aligned at any window size.
function renderLightboxBoxes(photo) {
  $('lb-box-label').textContent = showBoxes ? 'Hide boxes' : 'Show boxes';
  const pct = (value, total) => `${(value / total * 100).toFixed(3)}%`;
  $('lb-boxes').innerHTML = showBoxes ? photo.faces.map(f => `
    <div class="lb-box" style="left:${pct(f.box.x, photo.width)};top:${pct(f.box.y, photo.height)};width:${pct(f.box.width, photo.width)};height:${pct(f.box.height, photo.height)}">
      <span class="lb-box-label">${esc(personById(f.personId)?.name || 'Face')}</span>
    </div>`).join('') : '';
}

function renderLightboxTags(photo) {
  const applied = photo.tags.map(t => `<span class="lb-tagchip" style="${tagStyle(t)}">${esc(t)}<button data-remove="${esc(t)}" aria-label="Remove tag">×</button></span>`).join('');
  const quick = tags.filter(t => !photo.tags.includes(t)).map(t => `<button class="lb-btn" style="padding:4px 10px;font-size:11px" data-add="${esc(t)}">+ ${esc(t)}</button>`).join('');
  $('lb-tags').innerHTML = (applied || '<span style="font-size:11.5px;color:rgba(255,255,255,.45)">No tags yet</span>') + quick;
}

function setActivePhotoTag(raw, on) {
  const photo = activePhoto();
  const tag = photo && ensureTag(raw);
  if (!tag) return;
  if (on) addTagToPhotos([photo], tag);
  else photo.tags = photo.tags.filter(t => t !== tag);
  savePhotos([photo]);
  saveMeta();
  updateBadges();
  renderLightboxTags(photo);
}

function addTagToActivePhoto() {
  setActivePhotoTag($('lb-tag-input').value, true);
  $('lb-tag-input').value = '';
}

function renameActivePhoto(value) {
  const photo = activePhoto();
  const name = value.trim();
  if (!photo || !name) { if (photo) $('lb-filename').value = photo.name; return; }
  photo.name = name;
  savePhotos([photo]);
}

function downloadActivePhoto() {
  const photo = activePhoto();
  if (!photo) return;
  const a = document.createElement('a');
  a.href = photo.url;
  a.download = photo.name;
  a.click();
}

/* ---------- Export to folders: Tags/<tag>/##-<person>/vrN.ext ---------- */
const safeName = name => String(name).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/, '').trim() || 'Unnamed';

async function exportLibrary() {
  if (!photos.length) return showToast('Add some photos first.');
  if (!window.showDirectoryPicker) return showToast('Folder export is not supported here.', 'error');
  try {
    const root = await window.showDirectoryPicker({ mode: 'readwrite' });
    const tagsRoot = await root.getDirectoryHandle('Tags', { create: true });
    const nextIndex = new Map();
    let written = 0;
    for (const photo of photos) {
      const ext = (photo.name.includes('.') ? photo.name.split('.').pop() : 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
      const folders = photo.faces.length
        ? [...new Set(photo.faces.map(f => safeName(personById(f.personId)?.name || 'Unknown')))]
        : ['No Faces'];
      for (const tag of photo.tags.length ? photo.tags : ['Untagged']) {
        const tagDir = await tagsRoot.getDirectoryHandle(safeName(tag), { create: true });
        for (const folder of folders) {
          const dir = await numberedDir(tagDir, folder);
          const key = `${tagDir.name}/${dir.name}`;
          if (!nextIndex.has(key)) nextIndex.set(key, await highestVr(dir));
          const bytes = new Uint8Array(await photo.blob.arrayBuffer());
          if (await alreadyExported(dir, bytes)) continue;
          const n = nextIndex.get(key) + 1;
          nextIndex.set(key, n);
          const writable = await (await dir.getFileHandle(`vr${n}.${ext}`, { create: true })).createWritable();
          await writable.write(bytes);
          await writable.close();
          written++;
        }
      }
    }
    showToast(`Saved ${written} file(s) to ${root.name}\\Tags.`, 'success');
  } catch (err) {
    if (err.name === 'AbortError') return;
    logDebug(`Export failed: ${err.message}`, 'error');
    showToast(`Export failed: ${err.message}`, 'error');
  }
}

async function numberedDir(tagDir, folder) {
  if (folder === 'No Faces') return tagDir.getDirectoryHandle(folder, { create: true });
  let max = 0;
  for await (const entry of tagDir.values()) {
    const match = entry.kind === 'directory' && entry.name.match(/^(\d+)-(.+)$/);
    if (!match) continue;
    if (match[2].toLowerCase() === folder.toLowerCase()) return entry;
    max = Math.max(max, Number(match[1]));
  }
  return tagDir.getDirectoryHandle(`${String(max + 1).padStart(2, '0')}-${folder}`, { create: true });
}

async function highestVr(dir) {
  let max = 0;
  for await (const entry of dir.values()) {
    const match = entry.name.match(/^vr(\d+)\./i);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

async function alreadyExported(dir, bytes) {
  for await (const entry of dir.values()) {
    if (entry.kind !== 'file') continue;
    const file = await entry.getFile();
    if (file.size !== bytes.length) continue;
    const other = new Uint8Array(await file.arrayBuffer());
    if (other.every((b, i) => b === bytes[i])) return true;
  }
  return false;
}

/* ---------- Settings, dialogs, theme ---------- */
function openSettings() {
  $('threshold-slider').value = similarityThreshold;
  $('threshold-val').textContent = similarityThreshold.toFixed(2);
  $('settings-overlay').classList.add('show');
}
function closeSettings() { $('settings-overlay').classList.remove('show'); }
function updateThreshold(value) {
  similarityThreshold = Number(value);
  $('threshold-val').textContent = similarityThreshold.toFixed(2);
  saveMeta();
}

// Regroups from stored descriptors, keeping the name and tags of whoever contributed most to each group.
function reclusterAllFaces() {
  const faces = photos.flatMap(p => p.faces);
  if (!faces.length) return showToast('No faces to re-group.');
  const old = new Map(people.map(p => [p.id, p]));
  const previous = new Map(faces.map(f => [f, f.personId]));
  people = [];
  faces.forEach(f => { f.personId = null; });
  photos.forEach(photo => {
    const taken = new Set();
    photo.faces.forEach(face => {
      face.personId = closestPerson(face.descriptor, faces, taken) || newPerson(face.avatar).id;
      taken.add(face.personId);
    });
  });
  const claimed = new Set();
  people.forEach(person => {
    const votes = new Map();
    faces.filter(f => f.personId === person.id).forEach(f => votes.set(previous.get(f), (votes.get(previous.get(f)) || 0) + 1));
    const [bestId] = [...votes].sort((a, b) => b[1] - a[1])[0] || [];
    const source = old.get(bestId);
    if (!source) return;
    person.tags = [...source.tags];
    if (!claimed.has(bestId)) { person.name = source.name; claimed.add(bestId); }
  });
  savePhotos(photos);
  saveMeta();
  switchView('people');
  showToast(`Re-grouped into ${people.length} people.`, 'success');
}

let confirmAction = null;
function askConfirm(title, text, label, action) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = label;
  confirmAction = action;
  $('confirm-overlay').classList.add('show');
}
function closeConfirm(ok) {
  $('confirm-overlay').classList.remove('show');
  const action = confirmAction;
  confirmAction = null;
  if (ok && action) action();
}

function openTagPrompt() {
  $('tagprompt-input').value = '';
  $('tagprompt-overlay').classList.add('show');
  $('tagprompt-input').focus();
}
function closeTagPrompt(ok) {
  $('tagprompt-overlay').classList.remove('show');
  if (ok) applyBulkTag($('tagprompt-input').value);
}

function clearGalleryPrompt() {
  if (!photos.length && !tags.length) return showToast('Gallery is already empty.');
  askConfirm('Clear gallery?', 'This removes all photos, people and tags from this app. Your original files are not touched.', 'Clear All', () => {
    photos.forEach(p => URL.revokeObjectURL(p.url));
    photos = []; people = []; tags = []; tagColors = {}; personIdCounter = 1; tagFilter = 'all';
    write('photos', s => s.clear());
    saveMeta();
    switchView('all');
    showToast('Gallery cleared.', 'success');
  });
}

function applyTheme() {
  document.documentElement.dataset.theme = theme;
  $('theme-label').textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
}
function toggleTheme() {
  theme = theme === 'dark' ? 'light' : 'dark';
  applyTheme();
  saveMeta();
}

/* ---------- Pop-up menu: right-click tagging and tag colours ---------- */
let menu = null;

function openMenu(x, y, html) {
  closeMenu();
  menu = document.body.appendChild(document.createElement('div'));
  menu.className = 'menu';
  menu.innerHTML = html;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 8))}px`;
  return menu;
}

function closeMenu() {
  menu?.remove();
  menu = null;
}

// Ignores the one click that ends a drag or dismisses the menu, and nothing after it.
function swallowNextClick() {
  const done = () => ['click', 'pointerdown', 'keydown'].forEach((type, i) => window.removeEventListener(type, i ? done : swallow, true));
  const swallow = e => { e.stopPropagation(); done(); };
  window.addEventListener('click', swallow, true);
  window.addEventListener('pointerdown', done, true);
  window.addEventListener('keydown', done, true);
}

// `items` are the photos or people being tagged; ticks show which tags they already have.
function showTagMenu(title, items, apply, x, y) {
  if (!items.length) return;
  const rows = tags.map(t => {
    const n = items.filter(item => item.tags.includes(t)).length;
    return `<button class="menu-item" data-tag="${esc(t)}" data-on="${n !== items.length}">
      <span class="menu-dot" style="background:${tagColor(t)}"></span><span class="menu-label">${esc(t)}</span><span>${n === items.length ? '✓' : n ? '–' : ''}</span></button>`;
  }).join('');
  const el = openMenu(x, y, `<div class="menu-title">${esc(title)}</div>
    <div class="menu-scroll">${rows || '<div class="menu-empty">No tags yet — type one below.</div>'}</div>
    <input class="menu-input" placeholder="New tag + Enter" maxlength="40" />`);
  el.addEventListener('click', e => {
    const item = e.target.closest('[data-tag]');
    if (!item) return;
    closeMenu();
    apply(item.dataset.tag, item.dataset.on === 'true');
  });
  el.querySelector('.menu-input').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target.value.trim()) return;
    closeMenu();
    apply(e.target.value, true);
  });
}

function openTagMenu(ids, x, y) {
  const list = photos.filter(p => ids.includes(p.id));
  showTagMenu(list.length > 1 ? `Tag ${list.length} photos` : 'Tag photo', list, (tag, on) => setTagOnPhotos(ids, tag, on), x, y);
}

function openPeopleMenu(ids, x, y) {
  const chosen = people.filter(p => ids.includes(p.id));
  showTagMenu(chosen.length > 1 ? `Tag ${chosen.length} people` : `Tag ${chosen[0]?.name}`, chosen, (tag, on) => setTagOnPeople(ids, tag, on), x, y);
}

function setTagColor(tag, color) {
  tagColors[tag] = color;
  saveMeta();
  render();
}

function openColorMenu(tag, x, y) {
  const current = tagColor(tag);
  const el = openMenu(x, y, `<div class="menu-title">Colour for ${esc(tag)}</div>
    <div class="swatch-grid">${SWATCHES.map(c => `<button class="swatch ${c === current ? 'on' : ''}" data-color="${c}" style="background:${c}" aria-label="${c}"></button>`).join('')}</div>
    <label class="menu-item">Custom colour<input type="color" value="${current}" /></label>`);
  el.addEventListener('click', e => {
    const swatch = e.target.closest('[data-color]');
    if (!swatch) return;
    closeMenu();
    setTagColor(tag, swatch.dataset.color);
  });
  const custom = el.querySelector('input[type="color"]');
  custom.addEventListener('input', () => setTagColor(tag, custom.value));
  custom.addEventListener('change', closeMenu);
}

function bindMenu() {
  const onContext = (e, ids, open = openTagMenu) => {
    e.preventDefault();
    // The keyboard menu key reports no pointer position.
    const r = e.target.getBoundingClientRect();
    open(ids, e.clientX || r.left + r.width / 2, e.clientY || r.top + r.height / 2);
  };
  $('photo-grid').addEventListener('contextmenu', e => {
    const id = e.target.closest('.photo-card')?.dataset.id;
    if (id) onContext(e, selectedPhotoIds.has(id) ? [...selectedPhotoIds] : [id]);
  });
  $('people-grid').addEventListener('contextmenu', e => {
    const id = e.target.closest('.person-card')?.dataset.id;
    if (id) onContext(e, selectedPersonIds.has(id) ? [...selectedPersonIds] : [id], openPeopleMenu);
  });
  $('lb-img-wrap').addEventListener('contextmenu', e => onContext(e, [lightboxIds[lightboxIndex]]));

  window.addEventListener('pointerdown', e => {
    if (!menu || menu.contains(e.target)) return;
    closeMenu();
    if (e.button === 0) swallowNextClick(); // clicking away only dismisses the menu
  }, true);
  window.addEventListener('keydown', e => {
    if (!menu || e.key !== 'Escape') return;
    e.stopPropagation();
    closeMenu();
  }, true);
  window.addEventListener('scroll', e => { if (menu && !menu.contains(e.target)) closeMenu(); }, true);
  window.addEventListener('resize', closeMenu);
  window.addEventListener('blur', () => { if (document.activeElement?.type !== 'color') closeMenu(); });
}

/* ---------- Drag to select ---------- */
// Drag a box over the grid to select; hold Ctrl or Shift to add to what is already selected.
function bindDragSelect() {
  let drag = null;

  const update = () => {
    const x = drag.x + window.scrollX, y = drag.y + window.scrollY;
    const left = Math.min(drag.pageX, x), top = Math.min(drag.pageY, y);
    const right = Math.max(drag.pageX, x), bottom = Math.max(drag.pageY, y);
    Object.assign(drag.box.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    $('photo-grid').querySelectorAll('.photo-card').forEach(card => {
      const r = card.getBoundingClientRect();
      const on = drag.base.has(card.dataset.id) ||
        (r.left + window.scrollX < right && r.right + window.scrollX > left &&
         r.top + window.scrollY < bottom && r.bottom + window.scrollY > top);
      card.classList.toggle('selected', on);
      on ? selectedPhotoIds.add(card.dataset.id) : selectedPhotoIds.delete(card.dataset.id);
    });
    // The bar itself only appears on release, so the grid does not jump mid-drag.
    $('photo-bulk-count').textContent = `${selectedPhotoIds.size} selected`;
  };

  const autoScroll = () => {
    if (!drag?.box) return;
    const step = drag.y < 90 ? -14 : drag.y > window.innerHeight - 50 ? 14 : 0;
    if (step) { window.scrollBy(0, step); update(); }
    drag.frame = requestAnimationFrame(autoScroll);
  };

  const finish = () => {
    if (!drag) return;
    const { box, frame } = drag;
    drag = null;
    if (!box) return; // it was an ordinary click
    cancelAnimationFrame(frame);
    box.remove();
    document.body.classList.remove('drag-selecting');
    swallowNextClick(); // releasing over a photo must not also open it
    refreshPhotosView();
  };

  document.querySelector('.content').addEventListener('pointerdown', e => {
    if (currentView !== 'all' || !photos.length || e.button !== 0 || e.pointerType === 'touch') return;
    if (e.target.closest('button, input, select, .panel')) return;
    e.preventDefault(); // no text highlighting while dragging
    document.activeElement?.blur();
    drag = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, pageX: e.pageX, pageY: e.pageY, add: e.ctrlKey || e.metaKey || e.shiftKey };
  });

  window.addEventListener('pointermove', e => {
    if (!drag) return;
    if (!(e.buttons & 1)) return finish();
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.box) {
      if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
      drag.before = new Set(selectedPhotoIds);
      drag.base = drag.add ? drag.before : new Set();
      drag.box = document.body.appendChild(document.createElement('div'));
      drag.box.className = 'drag-box';
      document.body.classList.add('drag-selecting');
      drag.frame = requestAnimationFrame(autoScroll);
    }
    update();
  });

  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  window.addEventListener('blur', finish);
  window.addEventListener('scroll', () => { if (drag?.box) update(); });
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !drag?.box) return;
    selectedPhotoIds.clear();
    drag.before.forEach(id => selectedPhotoIds.add(id));
    finish();
  });
}

/* ---------- Events ---------- */
function bindEvents() {
  bindMenu();
  bindDragSelect();
  $('tag-filters').addEventListener('click', e => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    tagFilter = chip.dataset.filter;
    refreshPhotosView();
  });

  $('photo-grid').addEventListener('click', e => {
    const card = e.target.closest('.photo-card');
    if (!card) return;
    const id = card.dataset.id;
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'select') {
      selectedPhotoIds.has(id) ? selectedPhotoIds.delete(id) : selectedPhotoIds.add(id);
      refreshPhotosView();
    } else if (action === 'delete') {
      askConfirm('Delete this photo?', 'It is removed from this app. Your original file is not touched.', 'Delete', () => deletePhotos([id]));
    } else {
      openLightbox(id);
    }
  });
  $('photo-grid').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList.contains('photo-card')) openLightbox(e.target.dataset.id);
  });

  const grid = $('people-grid');
  const cardOf = e => e.target.closest('.person-card');
  grid.addEventListener('click', e => {
    const card = cardOf(e);
    const el = e.target.closest('[data-action]');
    if (!card || !el) return;
    const id = card.dataset.id;
    if (el.dataset.action === 'open') switchView('person', id);
    else if (el.dataset.action === 'untag') untagPerson(id, el.dataset.tag);
    else if (el.dataset.action === 'check') {
      el.checked ? selectedPersonIds.add(id) : selectedPersonIds.delete(id);
      updatePeopleBulkBar();
    }
  });
  grid.addEventListener('change', e => {
    if (e.target.dataset.action === 'rename') renamePerson(cardOf(e).dataset.id, e.target.value);
  });
  grid.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    if (e.target.dataset.action === 'newtag') tagPerson(cardOf(e).dataset.id, e.target.value);
    else if (e.target.dataset.action === 'rename') e.target.blur();
  });
  grid.addEventListener('dragstart', e => {
    draggedPersonId = cardOf(e)?.dataset.id || null;
    e.dataTransfer.setData('text/plain', draggedPersonId || '');
  });
  grid.addEventListener('dragover', e => {
    const card = cardOf(e);
    if (!card || !draggedPersonId || card.dataset.id === draggedPersonId) return;
    e.preventDefault();
    card.classList.add('drag-over');
  });
  grid.addEventListener('dragleave', e => {
    const card = cardOf(e);
    if (card && !card.contains(e.relatedTarget)) card.classList.remove('drag-over');
  });
  grid.addEventListener('drop', e => {
    const card = cardOf(e);
    if (!card || !draggedPersonId) return;
    e.preventDefault();
    mergePeople(draggedPersonId, card.dataset.id);
    draggedPersonId = null;
    render();
  });
  grid.addEventListener('dragend', () => { draggedPersonId = null; });

  const tagsGrid = $('tags-grid');
  const openTag = card => { tagFilter = `tag:${card.dataset.tag}`; photoSearchQuery = ''; $('search-input').value = ''; switchView('all'); };
  tagsGrid.addEventListener('click', e => {
    const card = e.target.closest('.tag-card');
    if (!card) return;
    if (e.target.closest('[data-action="delete-tag"]')) {
      const tag = card.dataset.tag;
      askConfirm(`Delete tag "${tag}"?`, 'It is removed from every photo and person. Photos themselves stay.', 'Delete', () => deleteGlobalTag(tag));
    } else if (e.target.closest('[data-action="color"]')) {
      const r = e.target.getBoundingClientRect();
      openColorMenu(card.dataset.tag, r.left, r.bottom + 6);
    } else openTag(card);
  });
  tagsGrid.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList.contains('tag-card')) openTag(e.target);
  });

  $('merge-list').addEventListener('click', e => {
    const item = e.target.closest('[data-target]');
    if (!item) return;
    const targetId = item.dataset.target;
    mergePeople(activePersonId, targetId);
    closeMergeModal();
    switchView('person', targetId);
  });

  $('lb-tags').addEventListener('click', e => {
    const el = e.target.closest('[data-add],[data-remove]');
    if (el) setActivePhotoTag(el.dataset.add ?? el.dataset.remove, el.dataset.add !== undefined);
  });
  $('lb-filename').addEventListener('change', e => renameActivePhoto(e.target.value));
  document.querySelector('.lb-stage').addEventListener('click', e => {
    if (e.target.classList.contains('lb-stage')) closeLightbox();
  });

  document.addEventListener('keydown', e => {
    const openOverlay = document.querySelector('.overlay.show');
    if (e.key === 'Escape') {
      if (openOverlay) openOverlay.classList.remove('show');
      else if (lightboxIndex >= 0) closeLightbox();
      return;
    }
    if (openOverlay || lightboxIndex < 0 || e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft') lightboxStep(-1);
    if (e.key === 'ArrowRight') lightboxStep(1);
  });

  // Drop files anywhere in the window.
  const hasFiles = e => e.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('dropzone').classList.add('drag-over');
  });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) $('dropzone').classList.remove('drag-over'); });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('dropzone').classList.remove('drag-over');
    addFiles(Array.from(e.dataTransfer.files));
  });
}

async function init() {
  bindEvents();
  try {
    await loadState();
  } catch (err) {
    logDebug(`Could not open saved library: ${err.message}`, 'error');
    showToast('Could not open your saved library. New photos will not be kept.', 'error');
  }
  applyTheme();
  render();
  loadModels();
}

init();
