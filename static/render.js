// Copyright 2026 Christian Loitsch
// SPDX-License-Identifier: Apache-2.0
//
// Draws a label onto a canvas at printer resolution and turns it into the 1-bit bitmap
// that the gateway expects. The preview shows that same thresholded canvas, so what you
// see is exactly what gets printed.

import qrcode from './vendor/qrcode-generator.mjs';

// The library defaults to Latin-1. Encode as UTF-8 so umlauts and emoji survive scanning.
qrcode.stringToBytes = (s) => Array.from(new TextEncoder().encode(s));

export const FONTS = {
  sans: { name: 'Sans', css: 'system-ui, "Helvetica Neue", Arial, sans-serif' },
  condensed: { name: 'Condensed', css: '"Roboto Condensed", "Arial Narrow", "DejaVu Sans Condensed", sans-serif-condensed, sans-serif' },
  serif: { name: 'Serif', css: 'Georgia, "Times New Roman", serif' },
  mono: { name: 'Mono', css: 'ui-monospace, "SF Mono", "DejaVu Sans Mono", Menlo, monospace' },
  rounded: { name: 'Rounded', css: 'ui-rounded, "SF Pro Rounded", "Nunito", "Varela Round", system-ui, sans-serif' },
};

export const DEFAULT_LABEL = Object.freeze({
  text: '',
  font: 'sans',
  bold: true,
  italic: false,
  align: 'center',
  size: 100, // percent of the largest size that fits the tape
  frame: false,
  invert: false,
  qr: '',
  qrPos: 'left',
  lengthMode: 'auto', // 'auto' | 'fixed'
  lengthMm: 50,
});

export const mmToDots = (mm, dpi) => Math.round((mm * dpi) / 25.4);
export const dotsToMm = (dots, dpi) => (dots * 25.4) / dpi;

const pad2 = (n) => String(n).padStart(2, '0');

/** Replaces {date}, {time} and {n} placeholders. */
export function substitute(text, vars = {}) {
  const now = vars.now || new Date();
  const values = {
    date: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    n: vars.n,
  };
  return text.replace(/\{(date|time|n)\}/g, (match, key) => (values[key] ?? match));
}

export const hasSeries = (label) => /\{n\}/.test(label.text) || /\{n\}/.test(label.qr);

function makeQr(data) {
  // Prefer 'M' error correction, and drop to 'L' when that allows a smaller symbol.
  let best = null;
  for (const level of ['M', 'L']) {
    try {
      const qr = qrcode(0, level);
      qr.addData(data, 'Byte');
      qr.make();
      if (!best || qr.getModuleCount() < best.getModuleCount()) best = qr;
    } catch {
      // Data too long for this level.
    }
  }
  return best;
}

function fontString(label, px) {
  return `${label.italic ? 'italic ' : ''}${label.bold ? '700' : '400'} ${px}px ${FONTS[label.font]?.css || FONTS.sans.css}`;
}

/**
 * Renders a label. Returns { canvas, width, height, warnings }.
 * tape: { mm, dots }, printer: the /api/config limits, options: { marginMm, dpi }.
 */
export function render(label, tape, printer, options, vars = {}) {
  const dpi = printer.dpi;
  const H = tape.dots;
  const warnings = [];
  const step = printer.lengthStepDots;
  const roundUp = (w) => Math.ceil(w / step) * step;

  const margin = Math.min(mmToDots(options.marginMm ?? 1, dpi), Math.floor(H / 4));
  const frameWidth = label.frame ? Math.max(2, Math.round(H / 40)) : 0;
  const frameGap = label.frame ? Math.max(2, Math.round(H / 30)) : 0;
  const top = margin + frameWidth + frameGap;
  const innerH = Math.max(8, H - 2 * top);
  const pad = Math.max(mmToDots(label.frame ? 2.5 : 1.5, dpi), frameWidth + frameGap + 2);

  // ---- QR code
  let qr = null;
  let qrModule = 0;
  let qrSize = 0;
  const qrData = substitute(label.qr || '', vars).trim();
  if (qrData) {
    qr = makeQr(qrData);
    if (!qr) {
      warnings.push('QR content is too long.');
    } else {
      const count = qr.getModuleCount();
      qrModule = Math.floor((H - 2 * margin) / count);
      if (qrModule < 1) {
        warnings.push('QR code does not fit this tape. Shorten the content or use wider tape.');
        qr = null;
      } else {
        qrSize = qrModule * count;
        if (qrModule < 3) warnings.push(`QR modules are only ${qrModule} dot${qrModule > 1 ? 's' : ''} wide, so it may be hard to scan. Wider tape or shorter content helps.`);
      }
    }
  }

  // ---- text metrics (measured at 100 px, then scaled)
  const scratch = document.createElement('canvas').getContext('2d');
  const lines = substitute(label.text || '', vars).split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const hasText = lines.some((l) => l.trim());
  let px = 0;
  let asc = 0;
  let desc = 0;
  let lineWidths = [];
  const lineGapRatio = 0.12;
  if (hasText) {
    scratch.font = fontString(label, 100);
    // A reference string gives every label the same, tight line box regardless of content.
    const ref = scratch.measureText('ÅÉHgjpqy');
    asc = ref.actualBoundingBoxAscent / 100;
    desc = ref.actualBoundingBoxDescent / 100;
    const n = lines.length;
    const maxPx = innerH / (n * (asc + desc) + (n - 1) * lineGapRatio);
    px = maxPx * (label.size / 100);
    lineWidths = lines.map((l) => (scratch.measureText(l).width / 100) * px);
  }
  let textW = hasText ? Math.max(...lineWidths) : 0;

  // ---- horizontal layout
  const quiet = qr ? Math.max(pad, 2 * qrModule) : pad; // QR quiet zone at the label edge
  const gap = qr && hasText ? Math.max(mmToDots(1.5, dpi), 2 * qrModule) : 0;
  const qrPart = qr ? qrSize + gap : 0;
  const fixedOverhead = (qr ? quiet : pad) + qrPart + pad;

  let W;
  if (label.lengthMode === 'fixed') {
    W = roundUp(mmToDots(label.lengthMm, dpi));
  } else {
    W = roundUp(fixedOverhead + textW);
  }
  W = Math.max(W, printer.minLengthDots);
  if (W > printer.maxLengthDots) {
    W = Math.floor(printer.maxLengthDots / step) * step;
    warnings.push('Label was capped at the maximum length.');
  }
  const availW = W - fixedOverhead;
  if (hasText && textW > availW) {
    const factor = Math.max(availW, 1) / textW;
    px *= factor;
    lineWidths = lineWidths.map((w) => w * factor);
    textW = Math.max(...lineWidths);
    if (label.lengthMode === 'fixed') warnings.push('Text was shrunk to fit the fixed length.');
  }
  if (hasText && px * (asc + desc) < mmToDots(1.2, dpi)) warnings.push('Text is very small.');

  // ---- draw
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const ink = label.invert ? '#fff' : '#000';
  ctx.fillStyle = label.invert ? '#000' : '#fff';
  ctx.fillRect(0, 0, W, H);

  if (label.frame) {
    ctx.strokeStyle = ink;
    ctx.lineWidth = frameWidth;
    const inset = margin + frameWidth / 2;
    const r = Math.min(H / 6, 12);
    ctx.beginPath();
    ctx.roundRect(frameWidth / 2 + 1, inset, W - frameWidth - 2, H - 2 * inset, r);
    ctx.stroke();
  }

  let textX0 = pad;
  if (qr) {
    const count = qr.getModuleCount();
    const qx = label.qrPos === 'right' ? W - quiet - qrSize : quiet;
    const qy = Math.round((H - qrSize) / 2);
    if (label.invert) {
      // Scanners expect dark modules on a light background, so give the QR its own field.
      ctx.fillStyle = '#fff';
      const q = 2 * qrModule;
      ctx.fillRect(qx - q, Math.max(0, qy - q), qrSize + 2 * q, Math.min(H, qrSize + 2 * q));
    }
    ctx.fillStyle = '#000';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) ctx.fillRect(qx + c * qrModule, qy + r * qrModule, qrModule, qrModule);
      }
    }
    if (label.qrPos !== 'right') textX0 = quiet + qrPart;
  }

  if (hasText) {
    ctx.fillStyle = ink;
    ctx.font = fontString(label, px);
    ctx.textBaseline = 'alphabetic';
    const lineH = px * (asc + desc);
    const blockH = lines.length * lineH + (lines.length - 1) * px * lineGapRatio;
    const y0 = top + (innerH - blockH) / 2 + px * asc;
    const boxW = availW;
    lines.forEach((line, i) => {
      const w = lineWidths[i];
      let x = textX0;
      if (label.align === 'center') x += (boxW - w) / 2;
      else if (label.align === 'right') x += boxW - w;
      ctx.fillText(line, x, y0 + i * (lineH + px * lineGapRatio));
    });
  }

  if (!hasText && !qr) warnings.push('Label is empty.');

  // ---- threshold to pure black and white
  const image = ctx.getImageData(0, 0, W, H);
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = lum < 128 ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);

  return { canvas, width: W, height: H, warnings };
}

/** Packs the canvas into rows of bits (1 = black, MSB first, rows padded to bytes). */
export function packBits(canvas) {
  const { width: W, height: H } = canvas;
  const d = canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const rowBytes = Math.ceil(W / 8);
  const out = new Uint8Array(rowBytes * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (d[(y * W + x) * 4] < 128) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}
