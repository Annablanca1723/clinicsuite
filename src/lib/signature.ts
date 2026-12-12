import { inflateSync } from "node:zlib";
import { BusinessError } from "@/lib/errors";

/** Tamaño máximo de la imagen de la firma (revisión PR 11, B1). */
export const MAX_SIGNATURE_BYTES = 200_000;
/** Píxeles con tinta que hacen falta para aceptar una firma: un toque suelto no basta. */
export const MIN_INK_PIXELS = 100;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Comprueba que la firma es un PNG de verdad, no demasiado grande y con trazo dibujado.
 * Lienzo de la tablet: fondo transparente, trazo opaco. Cuenta los píxeles con alfa > 0.
 */
export function assertDrawnSignature(dataUrl: string | null | undefined): void {
  const missing = new BusinessError("Falta la firma de la paciente en la tablet");
  const prefix = "data:image/png;base64,";
  if (!dataUrl?.startsWith(prefix)) throw missing;
  const bytes = Buffer.from(dataUrl.slice(prefix.length), "base64");
  if (bytes.length > MAX_SIGNATURE_BYTES) throw new BusinessError("La imagen de la firma es demasiado grande");
  let ink: number;
  try {
    ink = countInkPixels(bytes);
  } catch {
    throw missing;
  }
  if (ink < MIN_INK_PIXELS) throw new BusinessError("La firma está vacía o es demasiado corta: pide a la paciente que firme otra vez");
}

/** Lee un PNG RGBA de 8 bits sin entrelazar (lo que da canvas.toDataURL) y cuenta los píxeles no transparentes. */
export function countInkPixels(png: Buffer): number {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_MAGIC)) throw new Error("no es PNG");
  let pos = 8;
  let width = 0, height = 0;
  const idat: Buffer[] = [];
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString("latin1", pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, color, , , interlace] = [data[8], data[9], data[10], data[11], data[12]];
      if (depth !== 8 || color !== 6 || interlace !== 0) throw new Error("formato no admitido");
      if (width * height > 4_000_000) throw new Error("demasiado grande");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!width || !height || !idat.length) throw new Error("PNG incompleto");
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (width * 4 + 1) * height });
  const bpp = 4, stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error("PNG truncado");
  let prev = Buffer.alloc(stride);
  let ink = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error("filtro desconocido");
      line[i] = (line[i] + add) & 0xff;
    }
    for (let x = 3; x < stride; x += 4) if (line[x] > 0) ink++;
    prev = line;
  }
  return ink;
}
