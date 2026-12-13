// Cifrado en flujo para ficheros grandes (exportaciones): nunca se tiene el fichero entero en memoria.
// Formato CSF2:  "CSF2" | prefijo(8) | segmentos…
//   segmento = cabecera(5: final u8 + longitud u32) | datos cifrados | etiqueta(16)
//   AES-256-GCM por segmento; nonce = prefijo(8) || número de segmento (u32); la cabecera va como AAD.
// Así se detecta cualquier cambio, reordenación, segmento quitado o fichero cortado (falta el «final»).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

const MAGIC = Buffer.from("CSF2");
export const SEGMENT = 1024 * 1024;
const MAX_SEGMENT = 8 * SEGMENT;

function key(): Buffer {
  const raw = process.env.CLINICAL_DATA_KEY;
  if (!raw) throw new Error("Falta CLINICAL_DATA_KEY");
  return Buffer.from(raw, "base64");
}

const nonce = (prefix: Buffer, n: number) => {
  if (n > 0xffffffff) throw new Error("Fichero demasiado grande");
  const b = Buffer.alloc(12);
  prefix.copy(b, 0);
  b.writeUInt32BE(n, 8);
  return b;
};

/** Tamaño cifrado exacto para un tamaño en claro (para quien necesite la longitud por adelantado). */
export function encryptedSize(plainBytes: number, segment = SEGMENT) {
  const segments = Math.max(1, Math.ceil(plainBytes / segment));
  return MAGIC.length + 8 + segments * (5 + 16) + plainBytes;
}

export function encryptStream(segment = SEGMENT) {
  const k = key();
  const prefix = randomBytes(8);
  let n = 0;
  let pending: Buffer = Buffer.alloc(0);
  let headerSent = false;
  const seal = (data: Buffer, final: boolean) => {
    const header = Buffer.alloc(5);
    header.writeUInt8(final ? 1 : 0, 0);
    header.writeUInt32BE(data.length, 1);
    const c = createCipheriv("aes-256-gcm", k, nonce(prefix, n++));
    c.setAAD(header);
    const enc = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([header, enc, c.getAuthTag()]);
  };
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      if (!headerSent) { this.push(Buffer.concat([MAGIC, prefix])); headerSent = true; }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      // Se guarda siempre al menos un segmento: el último se sella con la marca «final» en flush.
      while (pending.length > segment) {
        this.push(seal(pending.subarray(0, segment), false));
        pending = pending.subarray(segment);
      }
      cb();
    },
    flush(cb: TransformCallback) {
      if (!headerSent) { this.push(Buffer.concat([MAGIC, prefix])); headerSent = true; }
      this.push(seal(pending, true));
      cb();
    },
  });
}

export class StreamIntegrityError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "StreamIntegrityError";
  }
}

export function decryptStream() {
  const k = key();
  let buf: Buffer = Buffer.alloc(0);
  let prefix: Buffer | null = null;
  let n = 0;
  let done = false;
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        if (!prefix) {
          if (buf.length < 12) return cb();
          if (!buf.subarray(0, 4).equals(MAGIC)) throw new StreamIntegrityError("Formato de fichero cifrado desconocido");
          prefix = Buffer.from(buf.subarray(4, 12));
          buf = buf.subarray(12);
        }
        while (buf.length >= 5) {
          if (done) throw new StreamIntegrityError("Datos después del final");
          const header = buf.subarray(0, 5);
          const final = header.readUInt8(0);
          const len = header.readUInt32BE(1);
          if (final > 1 || len > MAX_SEGMENT) throw new StreamIntegrityError("Segmento no válido");
          if (buf.length < 5 + len + 16) break;
          const d = createDecipheriv("aes-256-gcm", k, nonce(prefix, n++));
          d.setAAD(Buffer.from(header));
          d.setAuthTag(buf.subarray(5 + len, 5 + len + 16));
          let plain: Buffer;
          try {
            plain = Buffer.concat([d.update(buf.subarray(5, 5 + len)), d.final()]);
          } catch {
            throw new StreamIntegrityError("El fichero cifrado está dañado o se ha manipulado");
          }
          buf = buf.subarray(5 + len + 16);
          if (final) done = true;
          if (plain.length) this.push(plain);
        }
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
    flush(cb: TransformCallback) {
      if (!done || buf.length) return cb(new StreamIntegrityError("El fichero cifrado está incompleto"));
      cb();
    },
  });
}
