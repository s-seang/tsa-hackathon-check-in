// ---------------------------------------------------------------
// badge.js — the event card (badge) each participant gets by email:
// the design in assets/badge-template.png, with the person's name
// and their own QR code drawn in the white box.
//
// To use a sharper copy of the same design, replace that PNG. The
// positions below are fractions of the image size, so any size works
// as long as the layout is the same.
// ---------------------------------------------------------------

const path = require('path');
const sharp = require('sharp');
const QRCode = require('qrcode');

const TEMPLATE = process.env.BADGE_TEMPLATE || path.join(__dirname, '..', 'assets', 'badge-template.png');

// Measured on the 827 × 1181 template. Everything is scaled from these.
const BASE_W = 827;
const BASE_H = 1181;
const LAYOUT = {
  // White area to clear (removes the sample name and sample QR), inside the orange border.
  clear: { left: 108, top: 292, width: 608, height: 470 },
  // The name line: centred on this point, never wider than maxWidth.
  name: { centerX: 413.5, centerY: 338, maxWidth: 580, fontPx: 54 },
  // The QR square.
  qr: { left: 246, top: 401, size: 340 },
};
const NAME_FONT = 'Avenir Next Bold'; // falls back to the system's bold sans if missing
const NAME_COLOR = '#111111';

let templateCache = null;
async function template() {
  if (!templateCache) {
    const img = sharp(TEMPLATE);
    const { width, height } = await img.metadata();
    templateCache = { buffer: await img.png().toBuffer(), width, height };
  }
  return templateCache;
}

/**
 * How the name is shown on the card: first name as typed, last name in CAPITALS
 * ("Sok Dara" → "Sok DARA"). One-word names are shown as they are.
 */
function badgeName(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return words.join('');
  const last = words.pop();
  return `${words.join(' ')} ${last.toLocaleUpperCase()}`;
}

/** Text for Pango (the text renderer) must have & < > escaped. */
const pango = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The name as a transparent PNG, shrunk if needed to fit maxWidth. */
async function nameImage(text, scale) {
  const { fontPx, maxWidth } = LAYOUT.name;
  const px = Math.round(fontPx * scale);
  // Pango sizes are in points at 72 dpi, so "N" here is N pixels.
  const rendered = await sharp({
    text: {
      text: `<span foreground="${NAME_COLOR}">${pango(text)}</span>`,
      font: `${NAME_FONT} ${px}`,
      dpi: 72,
      rgba: true,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  const limit = Math.round(maxWidth * scale);
  if (rendered.info.width <= limit) return rendered;
  return sharp(rendered.data).resize({ width: limit }).png().toBuffer({ resolveWithObject: true });
}

/** The finished card (PNG) for one participant. */
async function badgePng(p) {
  const t = await template();
  const sx = t.width / BASE_W;
  const sy = t.height / BASE_H;
  const s = Math.min(sx, sy);
  const r = (n) => Math.round(n);

  const c = LAYOUT.clear;
  const clear = {
    input: { create: { width: r(c.width * sx), height: r(c.height * sy), channels: 4, background: '#ffffff' } },
    left: r(c.left * sx),
    top: r(c.top * sy),
  };

  const q = LAYOUT.qr;
  const qrSize = r(q.size * s);
  // margin 0: the white box around it already gives the scanner the blank border it needs.
  const qr = await QRCode.toBuffer(p.id, { width: qrSize, margin: 0, errorCorrectionLevel: 'M' });

  const layers = [clear, { input: qr, left: r(q.left * sx), top: r(q.top * sy) }];

  const text = badgeName(p.name);
  if (text) {
    const name = await nameImage(text, s);
    layers.push({
      input: name.data,
      left: r(LAYOUT.name.centerX * sx - name.info.width / 2),
      top: r(LAYOUT.name.centerY * sy - name.info.height / 2),
    });
  }

  return sharp(t.buffer).composite(layers).png({ compressionLevel: 9, palette: true, quality: 90 }).toBuffer();
}

module.exports = { badgePng, badgeName };
