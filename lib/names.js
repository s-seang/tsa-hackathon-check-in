// ---------------------------------------------------------------
// names.js — one way of writing every participant's name:
// last name first in CAPITALS, then the first name: "SOK Dara".
// ---------------------------------------------------------------

/** "dara" / "DARA" → "Dara", "anne-marie" → "Anne-Marie" */
const capitalize = (w) => w.toLocaleLowerCase().replace(/(^|[-'’])(\p{L})/gu, (m, before, c) => before + c.toLocaleUpperCase());

/** Typed in capitals (two letters or more, so an initial like "S." doesn't count). */
const isCaps = (w) => w === w.toLocaleUpperCase() && w !== w.toLocaleLowerCase() && (w.match(/\p{L}/gu) || []).length > 1;

/**
 * "Sok Dara", "sok dara", "SOK DARA" → "SOK Dara": the first word is the last name (Khmer order).
 * If only part of the name is in capitals, that part is the last name: "Dara SOK" → "SOK Dara".
 * Khmer script has no capitals, so it stays as it is.
 */
function formatName(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return words.map(capitalize).join('');
  const caps = words.filter(isCaps);
  const marked = caps.length > 0 && caps.length < words.length;
  const last = marked ? caps : words.slice(0, 1);
  const first = marked ? words.filter((w) => !isCaps(w)) : words.slice(1);
  return [...last.map((w) => w.toLocaleUpperCase()), ...first.map(capitalize)].join(' ');
}

module.exports = { formatName };
