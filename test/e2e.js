const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-')));
// Keep the test window rendering even when other windows cover it.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const shots = path.join(__dirname, 'shots');
fs.mkdirSync(shots, { recursive: true });
const samples = path.join(__dirname, '..', 'node_modules', '@vladmandic', 'face-api', 'demo');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${detail}`);
};

app.on('browser-window-created', (_e, win) => {
  const wc = win.webContents;
  wc.on('console-message', e => { if (e.level === 'error' || e.level === 'warning') console.log('console:', e.message); });
  console.log('window created');
  wc.on('did-fail-load', (_ev, code, desc) => console.log('load failed', code, desc));
  wc.once('did-finish-load', async () => {
    console.log('page loaded');
    const js = code => wc.executeJavaScript(code, true);
    const until = async (expr, ms = 120000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await js(expr)) return true; await sleep(200); }
      throw new Error(`timeout: ${expr}`);
    };
    const shot = async name => { await sleep(500); await wc.capturePage().catch(() => {}); await sleep(300); try { fs.writeFileSync(path.join(shots, `${name}.png`), (await wc.capturePage()).toPNG()); } catch (err) { console.log('screenshot skipped:', name, err.message); } };
    const cards = () => js(`document.querySelectorAll('#photo-grid .photo-card').length`);
    const chip = key => js(`document.querySelector('[data-filter="' + CSS.escape(${JSON.stringify(key)}) + '"]').click()`);
    const key = k => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
    const addSamples = names => js(`addFiles(${JSON.stringify(names.map(n => ({ n, b: fs.readFileSync(path.join(samples, n)).toString('base64') })))}
      .map(f => new File([Uint8Array.from(atob(f.b), c => c.charCodeAt(0))], f.n, { type: 'image/jpeg', lastModified: 1 })))`);

    try {
      await until(`modelState !== 'loading'`);
      check('AI models load from the bundle', await js(`modelState === 'ready'`));
      await shot('0-empty');

      const names = [1, 2, 3, 4, 5, 6].map(i => `sample${i}.jpg`);
      await addSamples(names);
      await until(`!importing && photos.length === 6`);
      const faces = await js(`photos.reduce((n, p) => n + p.faces.length, 0)`);
      check('6 photos imported with faces', faces > 0, `(faces=${faces}, people=${await js('people.length')})`);
      check('grid shows all photos', await cards() === 6);

      await js(`switchView('people')`);
      check('People view renders a card per person', await js(`document.querySelectorAll('.person-card').length === people.length && people.length > 0`));

      // Tag filters
      await js(`switchView('tags')`);
      for (const t of ['Family', `Mum's "best"`]) {
        await js(`document.getElementById('new-tag-input').value = ${JSON.stringify(t)}; createGlobalTag()`);
      }
      await js(`switchView('all'); document.querySelectorAll('.photo-check')[0].click(); document.querySelectorAll('.photo-check')[1].click()`);
      await js(`(() => { const s = document.getElementById('bulk-tag-add'); s.value = 'Family'; s.dispatchEvent(new Event('change')); })()`);
      await chip('tag:Family');
      check('tag chip filters to tagged photos', await cards() === 2, `(${await cards()})`);
      await chip('untagged');
      check('Untagged chip', await cards() === 4, `(${await cards()})`);
      await chip(`tag:Mum's "best"`);
      check('tag with quotes filters (empty)', await cards() === 0, `(${await cards()})`);
      await chip('all');
      check('All chip', await cards() === 6);
      await js(`(() => { const s = document.getElementById('search-input'); s.value = 'sample3'; s.dispatchEvent(new Event('input')); })()`);
      check('search narrows results', await cards() === 1);
      await js(`(() => { const s = document.getElementById('search-input'); s.value = ''; s.dispatchEvent(new Event('input')); })()`);
      await shot('1-all');

      // Photo viewer
      await js(`(() => { const p = [...photos].sort((a, b) => b.faces.length - a.faces.length)[0]; document.querySelector('.photo-card[data-id="' + p.id + '"] img').click(); })()`);
      await until(`document.getElementById('lb-img').complete && document.getElementById('lb-img').naturalWidth > 0`, 10000);
      check('viewer opens with the image', await js(`document.getElementById('lightbox').classList.contains('show')`));
      check('one face box per face', await js(`document.querySelectorAll('.lb-box').length === activePhoto().faces.length`));
      await sleep(400);
      const aligned = await js(`(() => { const i = document.getElementById('lb-img').getBoundingClientRect(), w = document.getElementById('lb-img-wrap').getBoundingClientRect(); return { i: [i.width, i.height], w: [w.width, w.height] }; })()`);
      check('face boxes overlay matches the image size', Math.abs(aligned.i[0] - aligned.w[0]) < 1.5 && Math.abs(aligned.i[1] - aligned.w[1]) < 1.5, JSON.stringify(aligned));
      await shot('2-viewer');
      const first = await js(`activePhoto().id`);
      await key('ArrowRight');
      check('right arrow moves to next photo', await js(`activePhoto().id`) !== first);
      await key('ArrowLeft');
      check('left arrow moves back', await js(`activePhoto().id`) === first);
      await js(`toggleFaceBoxes()`);
      check('boxes can be hidden', await js(`document.querySelectorAll('.lb-box').length === 0`));
      await js(`toggleFaceBoxes(); document.getElementById('lb-tag-input').value = 'family'; addTagToActivePhoto()`);
      check('viewer tag reuses existing spelling', await js(`activePhoto().tags.includes('Family') && tags.filter(t => t.toLowerCase() === 'family').length === 1`));
      await js(`document.getElementById('lb-tag-input').value = 'Trip'; addTagToActivePhoto()`);
      check('viewer adds a new tag', await js(`activePhoto().tags.includes('Trip')`));
      await key('Escape');
      check('Escape closes viewer', await js(`!document.getElementById('lightbox').classList.contains('show')`));
      await chip('tag:Trip');
      check('new tag from viewer appears as a filter', await cards() === 1);
      await js(`document.querySelector('.photo-card img').click()`);
      check('viewer walks only the filtered list', await js(`lightboxIds.length === 1`));
      await js(`document.querySelector('#lb-tags [data-remove="Trip"]').click(); closeLightbox()`);
      check('removing a tag refreshes the filtered grid', await cards() === 0);
      await chip('all');

      // Drag to select, using real mouse input
      wc.debugger.attach();
      const mouse = (type, p, extra = {}) => wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1, ...extra });
      const drag = async (from, to, modifiers = 0) => {
        await mouse('mousePressed', from, { buttons: 1, modifiers });
        for (let i = 1; i <= 8; i++) await mouse('mouseMoved', { x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }, { buttons: 1, modifiers });
        await mouse('mouseReleased', to, { buttons: 0, modifiers });
        await sleep(150);
      };
      const boxes = () => js(`[...document.querySelectorAll('#photo-grid .photo-card')].map(c => { const r = c.getBoundingClientRect(); return { id: c.dataset.id, left: r.left, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })`);
      const selected = () => js(`[...selectedPhotoIds].sort()`);
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b.map(c => c.id).sort());
      const viewerOpen = () => js(`document.getElementById('lightbox').classList.contains('show')`);
      await js(`switchView('all'); window.scrollTo(0, 0)`);
      await sleep(3000);
      let c = await boxes();
      await drag({ x: c[0].left - 12, y: c[0].y - 40 }, c[1]);
      check('drag from empty space selects the photos it covers', same(await selected(), [c[0], c[1]]), `(${(await selected()).length})`);
      check('bulk bar shows after dragging', await js(`document.getElementById('photo-bulk-bar').classList.contains('show')`));
      await shot('6-drag');
      c = await boxes();
      await drag(c[2], c[3]);
      check('a new drag starting on a photo replaces the selection', same(await selected(), [c[2], c[3]]) && !await viewerOpen());
      c = await boxes();
      await drag({ x: c[0].x - 20, y: c[0].y }, c[0], 2);
      check('Ctrl+drag adds to the selection', same(await selected(), [c[0], c[2], c[3]]));
      await js(`(() => { const s = document.getElementById('bulk-tag-add'); s.value = 'Family'; s.dispatchEvent(new Event('change')); })()`);
      check('adding a tag clears the selection', (await selected()).length === 0 && await js(`!document.getElementById('photo-bulk-bar').classList.contains('show') && !document.querySelector('.photo-card.selected')`));
      await js(`selectAllFilteredPhotos(); openTagPrompt(); document.getElementById('tagprompt-input').value = 'Dragged'; closeTagPrompt(true)`);
      check('adding a new tag to all also clears the selection', (await selected()).length === 0 && await js(`photos.every(p => p.tags.includes('Dragged'))`));
      c = await boxes();
      await mouse('mousePressed', c[1], { buttons: 1 });
      await mouse('mouseReleased', c[1], { buttons: 0 });
      await sleep(150);
      check('a plain click still opens the viewer', await viewerOpen());
      await js(`closeLightbox()`);
      wc.debugger.detach();

      // Right-click tagging
      wc.debugger.attach();
      const rightClick = async p => {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'right', buttons: 2, clickCount: 1 });
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'right', buttons: 0, clickCount: 1 });
        await sleep(200);
      };
      const enterNewTag = name => js(`(() => { const i = document.querySelector('.menu-input'); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
      const menuOpen = () => js(`!!document.querySelector('.menu')`);
      await js(`switchView('all'); window.scrollTo(0, 0); clearPhotoSelection()`);
      c = await boxes();
      await rightClick(c[0]);
      check('right-click opens the tag menu, not the viewer', await menuOpen() && !await viewerOpen());
      await shot('7-menu');
      await enterNewTag('Menu');
      check('a new tag from the menu goes on that photo only', await js(`photos.filter(p => p.tags.includes('Menu')).length === 1`) && !await menuOpen());
      c = await boxes();
      await rightClick(c[0]);
      await js(`document.querySelector('.menu [data-tag="Menu"]').click()`);
      check('picking a ticked tag removes it', await js(`photos.every(p => !p.tags.includes('Menu'))`));
      await js(`selectedPhotoIds.add('${c[1].id}'); selectedPhotoIds.add('${c[2].id}'); refreshPhotosView(); window.scrollTo(0, 0)`);
      c = await boxes();
      await rightClick(c[1]);
      await js(`document.querySelector('.menu [data-tag="Menu"]').click()`);
      check('right-click on a selection tags all of it, then deselects', await js(`photos.filter(p => p.tags.includes('Menu')).length === 2 && selectedPhotoIds.size === 0`));
      c = await boxes();
      await js(`openLightbox('${c[0].id}')`);
      await sleep(400);
      await rightClick(await js(`(() => { const r = document.getElementById('lb-img').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 40 }; })()`));
      check('right-click works in the viewer', await menuOpen());
      await key('Escape');
      check('Escape closes only the menu', !await menuOpen() && await viewerOpen());
      await js(`closeLightbox()`);
      wc.debugger.detach();

      // Tag colours
      await js(`switchView('tags'); document.querySelector('.tag-card[data-tag="Menu"] [data-action="color"]').click()`);
      check('colour square opens the picker', await js(`document.querySelectorAll('.menu .swatch').length === 12`) && await js(`currentView === 'tags'`));
      await shot('8-colours');
      await js(`document.querySelector('.menu [data-color="#facc15"]').click()`);
      check('chosen colour applies, with readable text', await js(`tagColor('Menu') === '#facc15' && tagStyle('Menu').includes('#16161d')`));
      await js(`document.querySelector('.tag-card[data-tag="Menu"] [data-action="color"]').click(); (() => { const i = document.querySelector('.menu input[type="color"]'); i.value = '#123456'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new Event('change')); })()`);
      check('custom colour applies', await js(`tagColor('Menu') === '#123456'`));

      // People
      await js(`switchView('people')`);
      const pid = await js(`people[0].id`);
      await js(`(() => { const i = document.querySelector('.person-card [data-action="rename"]'); i.value = 'Alex'; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await js(`(() => { const i = document.querySelector('.person-card [data-action="newtag"]'); i.value = 'Work'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
      check('tagging a person tags their photos', await js(`photosOfPerson('${pid}').every(p => p.tags.includes('Work'))`));
      await sleep(1500);
      const portraits = await js(`[...document.querySelectorAll('#people-grid .person-portrait')].slice(0, 3).map(el => { const i = el.querySelector('img'); return { size: el.getBoundingClientRect().width, loaded: i.complete && i.naturalWidth > 0 }; })`);
      check('People thumbnails are large and loaded', portraits.every(p => p.size >= 200 && p.loaded), JSON.stringify(portraits[0]));
      await shot('3-people');

      // Right-click tagging on People cards
      wc.debugger.attach();
      await js(`window.scrollTo(0, 0); clearPeopleSelection()`);
      const people2 = () => js(`[...document.querySelectorAll('.person-card')].slice(0, 2).map(c => { const r = c.querySelector('.person-portrait').getBoundingClientRect(); return { id: c.dataset.id, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })`);
      let cardsP = await people2();
      await rightClick(cardsP[0]);
      check('right-click on a person opens the tag menu', await menuOpen() && await js(`currentView === 'people'`));
      await shot('9-person-menu');
      await enterNewTag('Club');
      check('the tag goes on that person and their photos', await js(`personById('${cardsP[0].id}').tags.includes('Club') && photosOfPerson('${cardsP[0].id}').every(p => p.tags.includes('Club'))`));
      cardsP = await people2();
      await rightClick(cardsP[0]);
      await js(`document.querySelector('.menu [data-tag="Club"]').click()`);
      check('picking a ticked tag removes it from the person', await js(`!personById('${cardsP[0].id}').tags.includes('Club') && photos.every(p => !p.tags.includes('Club'))`));
      await js(`selectedPersonIds.add('${cardsP[0].id}'); selectedPersonIds.add('${cardsP[1].id}'); renderPeopleGrid(); window.scrollTo(0, 0)`);
      cardsP = await people2();
      await rightClick(cardsP[1]);
      await js(`document.querySelector('.menu [data-tag="Club"]').click()`);
      check('right-click on selected people tags all of them, then deselects', await js(`personById('${cardsP[0].id}').tags.includes('Club') && personById('${cardsP[1].id}').tags.includes('Club') && selectedPersonIds.size === 0`));
      wc.debugger.detach();
      const before = await js(`people.length`);
      if (before > 1) {
        await js(`(() => { const [a, b] = document.querySelectorAll('.person-card'); const dt = new DataTransfer();
          b.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
          a.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          a.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);
        check('drag and drop merges people', await js(`people.length`) === before - 1);
      }
      await js(`document.querySelector('.person-card [data-action="open"]').click()`);
      check('person page lists their photos', await cards() === await js(`photosOfPerson(activePersonId).length`) && await cards() > 0);
      await shot('3b-person');
      await js(`switchView('tags')`);
      await shot('4-tags');

      // Persistence across a restart of the page
      const snapshot = `JSON.stringify([photos.map(p => [p.id, p.tags, p.faces.map(f => f.personId)]).sort(), people.map(p => [p.id, p.name, p.tags]), tags, tagColors])`;
      const saved = await js(snapshot);
      await sleep(500);
      const reloaded = new Promise(r => wc.once('did-finish-load', r));
      wc.reload();
      await reloaded;
      await until(`photos.length === 6 && modelState === 'ready'`);
      check('library survives a restart', await js(snapshot) === saved);
      await addSamples(['sample1.jpg']);
      await until(`!importing && importQueue.length === 0`);
      check('re-adding the same file is skipped', await js(`photos.length`) === 6);

      await js(`reclusterAllFaces()`);
      check('re-group keeps the chosen name', await js(`people.some(p => p.name === 'Alex')`));
      await js(`switchView('all'); document.querySelector('.photo-del').click(); closeConfirm(true)`);
      check('delete removes one photo', await js(`photos.length`) === 5);
      // Export: the native folder dialog is replaced by the browser's private sandbox folder.
      await js(`window.showDirectoryPicker = async () => navigator.storage.getDirectory(); true`);
      const tree = `(async () => { const out = []; const walk = async (d, at) => { for await (const e of d.values()) e.kind === 'file' ? out.push(at + e.name) : await walk(e, at + e.name + '/'); }; await walk(await navigator.storage.getDirectory(), ''); return out.sort(); })()`;
      await js(`exportLibrary()`);
      const files = await js(tree);
      check('export writes Tags/<tag>/##-person/vrN files', files.length > 0 && files.every(f => /^Tags\/[^/]+\/(\d\d-[^/]+|No Faces)\/vr\d+\.jpg$/.test(f)), `(${files.length} files, e.g. ${files[0]})`);
      await js(`exportLibrary()`);
      check('exporting twice adds no duplicates', (await js(tree)).length === files.length);
      await js(`toggleTheme()`);
      await shot('5-light');
    } catch (err) {
      check('test run', false, err.stack);
    }
    console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
    app.exit(failures ? 1 : 0);
  });
});

require('../main.js');
