/**
 * A PNG codec for effect art in plain JavaScript, for where the platform's
 * own lose pixels: a canvas holds premultiplied colour, so it drops the
 * colour of fully transparent pixels that `effects:assets fix` bleeds in on
 * purpose. This one reads and writes straight (non-premultiplied) RGBA
 * exactly. It has no Node or DOM dependency beyond the platform's
 * `CompressionStream`, `DecompressionStream` and `Blob`, so a page, a Web
 * Worker and Node 22+ run the same code.
 *
 * `decodePng` reads what effect art comes as: 8-bit RGBA, RGB and
 * greyscale+alpha, greyscale and palette images of 1 to 8 bits, with their
 * `tRNS` transparency, not interlaced. It ignores gamma and colour profile
 * chunks, as sharp's raw pixels do. `encodePng` writes 8-bit RGBA.
 */

/** A file that is not a PNG this codec reads, or pixels it cannot write. */
export class PngError extends Error {}

/**
 * Decoded pixels accepted from a file unless the caller says otherwise:
 * 8192 × 8192, the limit `effects:assets` opens an image with.
 */
const DEFAULT_MAX_PIXELS = 8192 * 8192;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Samples per pixel for each PNG colour type. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  CRC_TABLE[index] = value;
}

/** The CRC-32 of `bytes[start, end)`, as PNG chunks carry it. */
function crc32(bytes, start, end) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1)
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const readUint32 = (bytes, offset) =>
  ((bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]) >>>
  0;

function writeUint32(bytes, offset, value) {
  bytes[offset] = value >>> 24;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function concatenate(parts, length) {
  const whole = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.length;
  }
  return whole;
}

/**
 * Pass bytes through a compression or decompression stream. Reading stops
 * with a `PngError` once the result is longer than `limit`, so a small file
 * cannot inflate without bound.
 */
async function throughStream(bytes, stream, limit = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      throw new PngError("the image data is longer than its header says");
    }
    chunks.push(value);
  }
  return concatenate(chunks, length);
}

/** The Paeth predictor: whichever neighbour is nearest to `a + b − c`. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Split a PNG into the chunks decoding needs, checking each chunk's CRC. */
function readChunks(bytes) {
  if (!SIGNATURE.every((value, index) => bytes[index] === value))
    throw new PngError("not a PNG file");
  let header = null;
  let palette = null;
  let transparency = null;
  const imageData = [];
  let imageDataLength = 0;
  let ended = false;
  for (let offset = SIGNATURE.length; !ended; ) {
    if (offset + 12 > bytes.length)
      throw new PngError("the PNG ends inside a chunk");
    const length = readUint32(bytes, offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length)
      throw new PngError("the PNG ends inside a chunk");
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (crc32(bytes, offset + 4, end) !== readUint32(bytes, end))
      throw new PngError(
        `the ${type} chunk is damaged (its CRC does not match)`,
      );
    const data = bytes.subarray(offset + 8, end);
    if (!header && type !== "IHDR")
      throw new PngError("the PNG does not start with its header");
    if (type === "IHDR") header = data;
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") transparency = data;
    else if (type === "IDAT") {
      imageData.push(data);
      imageDataLength += length;
    } else if (type === "IEND") ended = true;
    // An upper-case first letter marks a chunk a decoder must understand.
    else if (type.charCodeAt(0) < 0x61)
      throw new PngError(
        `the PNG needs a ${type} chunk this codec cannot read`,
      );
    offset = end + 4;
  }
  if (!header || header.length !== 13)
    throw new PngError("the PNG has no valid header");
  return {
    header,
    palette,
    transparency,
    imageData: concatenate(imageData, imageDataLength),
  };
}

/** Undo each row's filter in place; rows are a filter byte and `stride` bytes. */
function unfilter(rows, height, stride, pixelBytes) {
  for (let y = 0; y < height; y += 1) {
    const filter = rows[y * (stride + 1)];
    const row = y * (stride + 1) + 1;
    // The row above, already unfiltered; the first row has none.
    const above = row - stride - 1;
    if (filter === 1) {
      for (let i = pixelBytes; i < stride; i += 1)
        rows[row + i] = (rows[row + i] + rows[row + i - pixelBytes]) & 0xff;
    } else if (filter === 2) {
      if (y > 0)
        for (let i = 0; i < stride; i += 1)
          rows[row + i] = (rows[row + i] + rows[above + i]) & 0xff;
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= pixelBytes ? rows[row + i - pixelBytes] : 0;
        const up = y > 0 ? rows[above + i] : 0;
        rows[row + i] = (rows[row + i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= pixelBytes ? rows[row + i - pixelBytes] : 0;
        const up = y > 0 ? rows[above + i] : 0;
        const upLeft =
          y > 0 && i >= pixelBytes ? rows[above + i - pixelBytes] : 0;
        rows[row + i] = (rows[row + i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else if (filter !== 0) {
      throw new PngError(`row ${y} uses unknown filter ${filter}`);
    }
  }
}

/**
 * Decode a PNG to straight RGBA, exactly as stored. `hadAlpha` says whether
 * the file carries transparency: an alpha channel or a `tRNS` chunk. Throws a
 * `PngError` for a file that is damaged or of a kind this codec does not read
 * (16-bit samples, interlacing), and for one of more than `maxPixels` pixels.
 */
export async function decodePng(
  bytes,
  { maxPixels = DEFAULT_MAX_PIXELS } = {},
) {
  if (typeof DecompressionStream === "undefined")
    throw new PngError("this runtime has no DecompressionStream");
  const { header, palette, transparency, imageData } = readChunks(bytes);
  const width = readUint32(header, 0);
  const height = readUint32(header, 4);
  const [bitDepth, colourType, compression, filterMethod, interlace] =
    header.subarray(8);
  const channels = CHANNELS[colourType];
  if (!channels) throw new PngError(`unknown PNG colour type ${colourType}`);
  if (bitDepth === 16)
    throw new PngError("16-bit PNGs are not supported; save it as 8-bit");
  // Only greyscale and palette images pack several pixels into a byte.
  const packs = colourType === 0 || colourType === 3;
  if (!(bitDepth === 8 || (packs && [1, 2, 4].includes(bitDepth))))
    throw new PngError(
      `bit depth ${bitDepth} is not valid for PNG colour type ${colourType}`,
    );
  if (interlace !== 0)
    throw new PngError(
      "interlaced PNGs are not supported; save it without interlacing",
    );
  if (compression !== 0 || filterMethod !== 0)
    throw new PngError("the PNG uses an unknown compression or filter method");
  if (width === 0 || height === 0) throw new PngError("the PNG has no pixels");
  if (width * height > maxPixels)
    throw new PngError(
      `${width}×${height} is more than the ${maxPixels} pixels accepted`,
    );
  if (colourType === 3 && (!palette || palette.length % 3 !== 0))
    throw new PngError("the palette PNG has no valid palette");

  const stride = Math.ceil((width * channels * bitDepth) / 8);
  const expected = height * (stride + 1);
  let rows;
  try {
    rows = await throughStream(
      imageData,
      new DecompressionStream("deflate"),
      expected,
    );
  } catch (error) {
    if (error instanceof PngError) throw error;
    throw new PngError(`the image data does not inflate (${error.message})`);
  }
  if (rows.length !== expected)
    throw new PngError("the image data is shorter than its header says");
  unfilter(rows, height, stride, Math.max(1, (channels * bitDepth) >> 3));

  const data = new Uint8ClampedArray(width * height * 4);
  // For bit depths under 16 only the low byte of a `tRNS` colour counts.
  const key = (index) => transparency?.[index * 2 + 1];
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1) + 1;
    let to = y * width * 4;
    if (colourType === 6) {
      data.set(rows.subarray(row, row + stride), to);
    } else if (colourType === 2) {
      for (let from = row; from < row + stride; from += 3, to += 4) {
        const red = rows[from];
        const green = rows[from + 1];
        const blue = rows[from + 2];
        data[to] = red;
        data[to + 1] = green;
        data[to + 2] = blue;
        // One colour may be set aside as fully transparent.
        data[to + 3] =
          transparency?.length === 6 &&
          red === key(0) &&
          green === key(1) &&
          blue === key(2)
            ? 0
            : 255;
      }
    } else if (colourType === 4) {
      for (let from = row; from < row + stride; from += 2, to += 4) {
        data[to] = data[to + 1] = data[to + 2] = rows[from];
        data[to + 3] = rows[from + 1];
      }
    } else {
      // Greyscale or palette: samples of `bitDepth` bits, first pixel in the
      // high bits of each byte.
      const mask = (1 << bitDepth) - 1;
      for (let x = 0; x < width; x += 1, to += 4) {
        const bit = x * bitDepth;
        const sample =
          (rows[row + (bit >> 3)] >> (8 - bitDepth - (bit & 7))) & mask;
        if (colourType === 3) {
          if (sample * 3 >= palette.length)
            throw new PngError("a pixel names a colour outside the palette");
          data[to] = palette[sample * 3];
          data[to + 1] = palette[sample * 3 + 1];
          data[to + 2] = palette[sample * 3 + 2];
          data[to + 3] = transparency?.[sample] ?? 255;
        } else {
          data[to] = data[to + 1] = data[to + 2] = (sample * 255) / mask;
          data[to + 3] =
            transparency?.length === 2 && sample === (key(0) & mask) ? 0 : 255;
        }
      }
    }
  }
  return {
    data,
    width,
    height,
    hadAlpha: colourType === 4 || colourType === 6 || transparency !== null,
  };
}

/** One chunk: its length, type, data and CRC. */
function chunk(type, data) {
  const bytes = new Uint8Array(12 + data.length);
  writeUint32(bytes, 0, data.length);
  for (let index = 0; index < 4; index += 1)
    bytes[4 + index] = type.charCodeAt(index);
  bytes.set(data, 8);
  writeUint32(bytes, 8 + data.length, crc32(bytes, 4, 8 + data.length));
  return bytes;
}

/**
 * Filter each RGBA row with whichever of the five PNG filters leaves the
 * smallest sum of absolute values, reading the filtered bytes as signed: the
 * usual guess at which row deflates best.
 */
function filterRows(data, width, height) {
  const stride = width * 4;
  const rows = new Uint8Array(height * (stride + 1));
  const filtered = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const [none, sub, up, average, paethRow] = filtered;
  const sums = [0, 0, 0, 0, 0];
  const cost = (value) => (value < 128 ? value : 256 - value);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    sums.fill(0);
    for (let i = 0; i < stride; i += 1) {
      const value = data[row + i];
      const left = i >= 4 ? data[row + i - 4] : 0;
      const above = y > 0 ? data[row + i - stride] : 0;
      const aboveLeft = y > 0 && i >= 4 ? data[row + i - stride - 4] : 0;
      sums[0] += cost((none[i] = value));
      sums[1] += cost((sub[i] = (value - left) & 0xff));
      sums[2] += cost((up[i] = (value - above) & 0xff));
      sums[3] += cost((average[i] = (value - ((left + above) >> 1)) & 0xff));
      sums[4] += cost(
        (paethRow[i] = (value - paeth(left, above, aboveLeft)) & 0xff),
      );
    }
    let best = 0;
    for (let filter = 1; filter < 5; filter += 1)
      if (sums[filter] < sums[best]) best = filter;
    rows[y * (stride + 1)] = best;
    rows.set(filtered[best], y * (stride + 1) + 1);
  }
  return rows;
}

/**
 * Encode straight RGBA (`width × height × 4` bytes in a `Uint8Array`,
 * `Uint8ClampedArray` or Node `Buffer`) as an 8-bit RGBA PNG. Every byte is
 * stored as given, the colour of fully transparent pixels included.
 */
export async function encodePng({ data, width, height }) {
  if (typeof CompressionStream === "undefined")
    throw new PngError("this runtime has no CompressionStream");
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    data.length !== width * height * 4
  )
    throw new PngError(
      `${data.length} bytes are not ${width}×${height} RGBA pixels`,
    );
  const header = new Uint8Array(13);
  writeUint32(header, 0, width);
  writeUint32(header, 4, height);
  // 8 bits a sample, colour type 6 (RGBA), deflate, the standard filters,
  // no interlacing.
  header.set([8, 6, 0, 0, 0], 8);
  const parts = [
    Uint8Array.from(SIGNATURE),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      await throughStream(
        filterRows(data, width, height),
        new CompressionStream("deflate"),
      ),
    ),
    chunk("IEND", new Uint8Array(0)),
  ];
  return concatenate(
    parts,
    parts.reduce((length, part) => length + part.length, 0),
  );
}
