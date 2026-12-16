// Copyright 2026 Christian Loitsch
// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_LABEL, FONTS, dotsToMm, hasSeries, packBits, render } from './render.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ storage
// Everything lives in localStorage on this device. The server keeps nothing.

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`label:${key}`);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`label:${key}`, JSON.stringify(value));
    } catch {
      // Private mode or quota exceeded. The app still works, it just won't remember.
    }
  },
};

const FALLBACK_PRINTER = {
  printer: 'PT_2430PC', state: 'unknown', dpi: 180,
  tapes: [6, 9, 12, 18, 24].map((mm) => ({ mm, points: { 6: 17, 9: 26, 12: 34, 18: 51, 24: 68 }[mm] })).map((t) => ({ ...t, dots: Math.floor((t.points * 180) / 72) })),
  defaultTape: 12, lengthStepDots: 5, minLengthDots: 90, maxLengthDots: 3600, maxCopies: 50,
};

let printer = store.get('printer', FALLBACK_PRINTER);
let label = { ...DEFAULT_LABEL, ...store.get('draft', {}) };
let settings = { marginMm: 1, tape: null, copies: 1, seriesFrom: '1', seriesTo: '5', ...store.get('settings', {}) };
let favourites = store.get('favourites', []);
let recent = store.get('history', []);
let printing = false;

const LABEL_KEYS = Object.keys(DEFAULT_LABEL);
const cleanLabel = (l) => Object.fromEntries(LABEL_KEYS.map((k) => [k, l[k] ?? DEFAULT_LABEL[k]]));
const sameLabel = (a, b) => JSON.stringify(cleanLabel(a)) === JSON.stringify(cleanLabel(b));
const currentTape = () => printer.tapes.find((t) => t.mm === settings.tape) || printer.tapes.find((t) => t.mm === printer.defaultTape) || printer.tapes[0];

// ------------------------------------------------------------------ UI helpers

let toastTimer;
function toast(message, kind = 'info', ms = 3500) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind === 'error' ? 'error' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function setSegmented(id, value) {
  for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === value));
}

function bindSegmented(id, key) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (!b) return;
    label[key] = b.dataset.value;
    update();
  });
}

function bindToggle(id, key) {
  $(id).addEventListener('click', () => {
    label[key] = !label[key];
    update();
  });
}

function describe(l) {
  const text = (l.text || '').split('\n').filter((s) => s.trim()).join(' · ');
  return text || (l.qr ? `QR: ${l.qr}` : '(empty)');
}

// ------------------------------------------------------------------ series

function seriesNumbers() {
  if (!hasSeries(label)) return [undefined];
  const fromRaw = String(settings.seriesFrom).trim();
  const from = parseInt(fromRaw, 10);
  const to = parseInt(String(settings.seriesTo).trim(), 10);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  // Leading zeros in "from" set the width: 001 -> 001, 002, …
  const width = /^0\d/.test(fromRaw) ? fromRaw.length : 0;
  const numbers = [];
  for (let n = from; n <= to && numbers.length <= 200; n++) numbers.push(String(n).padStart(width, '0'));
  return numbers;
}

// ------------------------------------------------------------------ rendering

function renderPreview() {
  const tape = currentTape();
  const numbers = seriesNumbers();
  const { canvas, width, warnings } = render(label, tape, printer, settings, { n: numbers?.[0] ?? settings.seriesFrom });

  // On screen, scale so that 12 mm tape is about 64 px high. Keep it a whole multiple
  // of dots where possible so the preview stays crisp.
  const cssPerDot = Math.max(0.5, 64 / 85);
  canvas.style.width = `${Math.round(width * cssPerDot)}px`;
  canvas.style.height = `${Math.round(tape.dots * cssPerDot)}px`;
  $('tape').replaceChildren(canvas);

  const mm = dotsToMm(width, printer.dpi);
  let dims = `${tape.mm} × ${mm.toFixed(0)} mm`;
  if (numbers && numbers.length > 1) dims += ` · ${numbers.length} labels`;
  $('dims').textContent = dims;

  const list = [...warnings];
  if (numbers === null) list.push('Counter range is invalid.');
  else if (numbers.length > 200) list.push('Counter range is limited to 200 labels.');
  $('warnings').replaceChildren(...list.map((w) => Object.assign(document.createElement('li'), { textContent: w })));

  const fav = favourites.some((f) => sameLabel(f.label, label));
  $('fav-toggle').textContent = fav ? '★' : '☆';
  $('fav-toggle').classList.toggle('on', fav);
}

function syncControls() {
  const active = document.activeElement;
  if (active !== $('text')) $('text').value = label.text;
  if (active !== $('qr')) $('qr').value = label.qr;
  if (active !== $('length')) $('length').value = label.lengthMm;
  $('font').value = label.font;
  for (const k of ['bold', 'italic', 'frame', 'invert']) $(k).setAttribute('aria-pressed', String(!!label[k]));
  setSegmented('align', label.align);
  setSegmented('qr-pos', label.qrPos);
  setSegmented('length-mode', label.lengthMode);
  $('qr-pos').hidden = !label.qr.trim();
  $('length-field').hidden = label.lengthMode !== 'fixed';
  $('size').value = label.size;
  $('size-out').textContent = `${label.size}%`;
  $('margin').value = settings.marginMm;
  $('margin-out').textContent = `${settings.marginMm} mm`;
  $('copies').textContent = settings.copies;
  $('tape-width').value = String(currentTape().mm);

  const series = hasSeries(label);
  $('series').hidden = !series;
  if (series) {
    if (active !== $('series-from')) $('series-from').value = settings.seriesFrom;
    if (active !== $('series-to')) $('series-to').value = settings.seriesTo;
    const numbers = seriesNumbers();
    $('series-count').textContent = numbers ? `${numbers.length} label${numbers.length === 1 ? '' : 's'}` : '';
  }
}

function renderLists() {
  const row = (entry, { onLoad, actions }) => {
    const li = document.createElement('li');
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'load';
    const strong = document.createElement('strong');
    strong.textContent = describe(entry.label);
    const small = document.createElement('small');
    small.textContent = entry.meta;
    load.append(strong, small);
    load.addEventListener('click', onLoad);
    li.append(load);
    for (const [text, title, fn, cls] of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `icon-btn ${cls || ''}`;
      b.textContent = text;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.addEventListener('click', fn);
      li.append(b);
    }
    return li;
  };

  $('favourites').replaceChildren(...favourites.map((f, i) => row(
    { label: f.label, meta: `${f.tape ? `${f.tape} mm · ` : ''}${f.label.qr ? 'QR · ' : ''}${f.label.lengthMode === 'fixed' ? `${f.label.lengthMm} mm` : 'auto length'}` },
    {
      onLoad: () => loadLabel(f.label, f.tape),
      actions: [
        ['↑', 'Move up', () => { if (i > 0) { [favourites[i - 1], favourites[i]] = [favourites[i], favourites[i - 1]]; saveFavourites(); } }],
        ['★', 'Remove favourite', () => { favourites.splice(i, 1); saveFavourites(); }, 'on'],
      ],
    },
  )));
  $('favourites-empty').hidden = favourites.length > 0;

  $('history').replaceChildren(...recent.map((h, i) => row(
    { label: h.label, meta: `${new Date(h.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })} · ${h.tape} mm${h.count > 1 ? ` · ×${h.count}` : ''}` },
    {
      onLoad: () => loadLabel(h.label, h.tape),
      actions: [
        ['☆', 'Save as favourite', () => addFavourite(h.label, h.tape)],
        ['✕', 'Remove from history', () => { recent.splice(i, 1); store.set('history', recent); renderLists(); }],
      ],
    },
  )));
  $('history-empty').hidden = recent.length > 0;
}

let renderQueued = false;
function update() {
  store.set('draft', label);
  store.set('settings', settings);
  syncControls();
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderPreview();
  });
}

function loadLabel(l, tape) {
  label = cleanLabel({ ...DEFAULT_LABEL, ...l });
  if (tape && printer.tapes.some((t) => t.mm === tape)) settings.tape = tape;
  update();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ------------------------------------------------------------------ favourites & history

function saveFavourites() {
  store.set('favourites', favourites);
  renderLists();
  renderPreview();
}

function addFavourite(l, tape) {
  if (favourites.some((f) => sameLabel(f.label, l))) return toast('Already a favourite');
  favourites.unshift({ label: cleanLabel(l), tape, at: Date.now() });
  saveFavourites();
  toast('Saved as favourite');
}

function addHistory(l, tape, count) {
  recent = recent.filter((h) => !(sameLabel(h.label, l) && h.tape === tape));
  recent.unshift({ label: cleanLabel(l), tape, count, at: Date.now() });
  recent = recent.slice(0, 40);
  store.set('history', recent);
  renderLists();
}

// ------------------------------------------------------------------ printer

async function loadPrinter() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) throw new Error(res.statusText);
    printer = await res.json();
    store.set('printer', printer);
    setStatus(printer.state);
  } catch {
    setStatus('offline');
  }
  const select = $('tape-width');
  select.replaceChildren(...printer.tapes.map((t) => new Option(`${t.mm} mm`, String(t.mm))));
  if (!printer.tapes.some((t) => t.mm === settings.tape)) settings.tape = printer.defaultTape;
  update();
}

function setStatus(state) {
  const el = $('status');
  const labels = { idle: 'Ready', printing: 'Printing…', disabled: 'Printer disabled', offline: 'Server offline', unknown: 'Unknown' };
  el.textContent = labels[state] || state;
  el.className = `pill ${state === 'idle' || state === 'printing' ? 'ok' : state === 'unknown' ? '' : 'bad'}`;
}

async function sendJob(canvas, tape, copies) {
  const bits = packBits(canvas);
  const params = new URLSearchParams({ tape: tape.mm, width: canvas.width, copies });
  const res = await fetch(`/api/jobs?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-label-bitmap' },
    body: bits,
  });
  let body = {};
  try { body = await res.json(); } catch { /* non-JSON error page from a proxy */ }
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body.job;
}

async function print() {
  if (printing) return;
  const tape = currentTape();
  const numbers = seriesNumbers();
  if (!numbers) return toast('Counter range is invalid', 'error');
  if (numbers.length > 200) return toast('At most 200 labels per series', 'error');
  // Render everything first, so a bad label doesn't stop a series halfway through.
  const jobs = numbers.map((n) => render(label, tape, printer, settings, { n }));
  if (jobs.some((j) => j.warnings.includes('Label is empty.'))) return toast('Nothing to print', 'error');

  printing = true;
  $('print').disabled = true;
  try {
    for (let i = 0; i < jobs.length; i++) {
      $('print').textContent = jobs.length > 1 ? `Printing ${i + 1}/${jobs.length}…` : 'Sending…';
      await sendJob(jobs[i].canvas, tape, settings.copies);
    }
    const total = jobs.length * settings.copies;
    toast(total > 1 ? `Sent ${total} labels to the printer` : 'Sent to the printer');
    addHistory(label, tape.mm, total);
    if (navigator.vibrate) navigator.vibrate(30);
  } catch (error) {
    const offline = error instanceof TypeError; // fetch network failure
    toast(offline ? 'Cannot reach the print server' : error.message, 'error', 6000);
    if (offline) setStatus('offline');
  } finally {
    printing = false;
    $('print').disabled = false;
    $('print').textContent = 'Print';
  }
}

// ------------------------------------------------------------------ import / export

function exportFavourites() {
  const data = JSON.stringify({ app: 'label-pwa', version: 1, favourites, settings: { marginMm: settings.marginMm } }, null, 2);
  const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `labels-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importFavourites(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data?.app !== 'label-pwa' || !Array.isArray(data.favourites)) throw new Error('not a label export');
    let added = 0;
    for (const f of data.favourites) {
      if (!f || typeof f.label !== 'object') continue;
      const l = cleanLabel({ ...DEFAULT_LABEL, ...f.label });
      if (typeof l.text !== 'string' || typeof l.qr !== 'string') continue;
      if (favourites.some((x) => sameLabel(x.label, l))) continue;
      favourites.push({ label: l, tape: Number(f.tape) || undefined, at: Number(f.at) || Date.now() });
      added++;
    }
    if (typeof data.settings?.marginMm === 'number') settings.marginMm = data.settings.marginMm;
    saveFavourites();
    update();
    toast(`Imported ${added} favourite${added === 1 ? '' : 's'}`);
  } catch (error) {
    toast(`Import failed: ${error.message}`, 'error');
  }
}

// ------------------------------------------------------------------ share target

function applyShare() {
  const params = new URLSearchParams(location.search);
  if (![...params.keys()].some((k) => ['title', 'text', 'url'].includes(k))) return;
  const title = (params.get('title') || '').trim();
  let text = (params.get('text') || '').trim();
  let url = (params.get('url') || '').trim();
  // Many Android apps put the link into "text".
  if (!url) {
    const match = text.match(/https?:\/\/\S+/);
    if (match) {
      url = match[0];
      text = text.replace(url, '').trim();
    }
  }
  label = cleanLabel({ ...label, text: title || text, qr: url || label.qr });
  if (url && label.lengthMode === 'fixed') label.lengthMode = 'auto';
  window.history.replaceState(null, '', '/');
  toast('Shared content loaded');
}

// ------------------------------------------------------------------ wiring

function init() {
  $('font').replaceChildren(...Object.entries(FONTS).map(([k, f]) => new Option(f.name, k)));
  $('tape-width').replaceChildren(...printer.tapes.map((t) => new Option(`${t.mm} mm`, String(t.mm))));

  $('text').addEventListener('input', (e) => { label.text = e.target.value; update(); });
  $('qr').addEventListener('input', (e) => { label.qr = e.target.value; update(); });
  $('font').addEventListener('change', (e) => { label.font = e.target.value; update(); });
  $('size').addEventListener('input', (e) => { label.size = Number(e.target.value); update(); });
  $('length').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (v >= 13 && v <= 500) { label.lengthMm = v; update(); }
  });
  $('margin').addEventListener('input', (e) => { settings.marginMm = Number(e.target.value); update(); });
  $('tape-width').addEventListener('change', (e) => { settings.tape = Number(e.target.value); update(); });
  $('series-from').addEventListener('input', (e) => { settings.seriesFrom = e.target.value; update(); });
  $('series-to').addEventListener('input', (e) => { settings.seriesTo = e.target.value; update(); });
  for (const k of ['bold', 'italic', 'frame', 'invert']) bindToggle(k, k);
  bindSegmented('align', 'align');
  bindSegmented('qr-pos', 'qrPos');
  bindSegmented('length-mode', 'lengthMode');

  $('copies-dec').addEventListener('click', () => { settings.copies = Math.max(1, settings.copies - 1); update(); });
  $('copies-inc').addEventListener('click', () => { settings.copies = Math.min(printer.maxCopies || 50, settings.copies + 1); update(); });

  document.querySelectorAll('[data-insert]').forEach((b) => b.addEventListener('click', () => {
    const ta = $('text');
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + b.dataset.insert + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + b.dataset.insert.length;
    label.text = ta.value;
    update();
  }));
  $('clear').addEventListener('click', () => {
    label = { ...DEFAULT_LABEL, font: label.font, bold: label.bold };
    update();
    $('text').focus();
  });

  $('fav-toggle').addEventListener('click', () => {
    const i = favourites.findIndex((f) => sameLabel(f.label, label));
    if (i >= 0) { favourites.splice(i, 1); saveFavourites(); toast('Removed from favourites'); }
    else addFavourite(label, currentTape().mm);
  });
  $('print').addEventListener('click', print);
  $('export').addEventListener('click', exportFavourites);
  $('import').addEventListener('change', (e) => { if (e.target.files[0]) importFavourites(e.target.files[0]); e.target.value = ''; });
  $('clear-history').addEventListener('click', () => {
    if (confirm('Clear the print history on this device?')) { recent = []; store.set('history', recent); renderLists(); }
  });
  // Ctrl/Cmd+Enter prints from the keyboard.
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) print(); });
  window.addEventListener('online', loadPrinter);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadPrinter(); });

  applyShare();
  renderLists();
  update();
  loadPrinter();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

init();
