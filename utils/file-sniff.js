/**
 * Detects the real type of an uploaded file from its first bytes, for exactly the formats the API accepts.
 *
 * Every check reads fixed offsets or scans a short, fixed window: there is no loop whose length comes from
 * the file, so a crafted file cannot keep the server busy (a general-purpose detector hung on one).
 * Anything that is not on this list is "unknown" and the upload is refused by the caller.
 */

const ascii = (buffer, start, end) => buffer.toString('latin1', start, end);
const startsWith = (buffer, bytes, offset = 0) => buffer.length >= offset + bytes.length
  && bytes.every((byte, index) => buffer[offset + index] === byte);

// ISO base media ("ftyp") brands that are not a plain video: still images, audio, and video flavours the API
// does not accept. Everything else with an "ftyp" box is treated as MP4.
const NOT_MP4_BRANDS = new Set([
  'avif', 'avis', 'mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx', 'crx',
  'M4A', 'M4B', 'F4A', 'F4B', 'M4V', 'M4VH', 'M4VP',
]);
const QUICKTIME_ATOMS = new Set(['moov', 'mdat', 'free', 'wide']);
const HEAD_WINDOW = 64;

/**
 * @param {Buffer} buffer the whole file, or at least its first 64 bytes
 * @returns {{ mime: string, ext: string } | null}
 */
function detectFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  if (startsWith(buffer, [0xFF, 0xD8, 0xFF])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWith(buffer, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return { mime: 'image/png', ext: 'png' };

  const head6 = ascii(buffer, 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  if (ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (ascii(buffer, 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };

  const box = ascii(buffer, 4, 8);
  if (box === 'ftyp') {
    const brand = ascii(buffer, 8, 12).replace(/\0/g, ' ').trim();
    if (brand === 'qt') return { mime: 'video/quicktime', ext: 'mov' };
    if (!brand || NOT_MP4_BRANDS.has(brand) || brand.startsWith('3g')) return null;
    return { mime: 'video/mp4', ext: 'mp4' };
  }
  // Older QuickTime files start with one of these atoms instead of "ftyp".
  if (QUICKTIME_ATOMS.has(box)) return { mime: 'video/quicktime', ext: 'mov' };

  // Matroska container: WebM names itself in the header; plain Matroska is not accepted.
  if (startsWith(buffer, [0x1A, 0x45, 0xDF, 0xA3])) {
    return ascii(buffer, 0, Math.min(buffer.length, HEAD_WINDOW)).includes('webm')
      ? { mime: 'video/webm', ext: 'webm' }
      : null;
  }

  return null;
}

module.exports = { detectFileType };
