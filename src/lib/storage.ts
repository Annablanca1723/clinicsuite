// Almacén de ficheros cifrados (fotos clínicas, consentimientos en PDF…).
// Los ficheros se cifran ANTES de salir del servidor de la aplicación: el proveedor de
// almacenamiento solo ve datos ilegibles (requisito del secreto médico).
// En local: carpeta en disco. En producción: almacenamiento de objetos en Suiza (S3 compatible),
// implementando la misma interfaz.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MAGIC = Buffer.from("CSF1"); // formato: MAGIC | iv(12) | tag(16) | datos

function key(): Buffer {
  const raw = process.env.CLINICAL_DATA_KEY;
  if (!raw) throw new Error("Falta CLINICAL_DATA_KEY");
  return Buffer.from(raw, "base64");
}

export function encryptBytes(plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), data]);
}

export function decryptBytes(stored: Buffer): Buffer {
  if (!stored.subarray(0, 4).equals(MAGIC)) throw new Error("Fichero cifrado desconocido");
  const iv = stored.subarray(4, 16);
  const tag = stored.subarray(16, 32);
  const d = createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(stored.subarray(32)), d.final()]);
}

export interface BlobStore {
  put(key: string, encrypted: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

class LocalDiskStore implements BlobStore {
  constructor(private dir: string) {}
  private file(k: string) {
    if (!/^[a-z0-9/-]+$/i.test(k) || k.includes("..")) throw new Error("Clave de almacén no válida");
    return path.join(this.dir, k);
  }
  async put(k: string, data: Buffer) {
    const f = this.file(k);
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, data, { flag: "wx", mode: 0o600 }); // nunca sobrescribe
  }
  async get(k: string) {
    return readFile(this.file(k));
  }
  async remove(k: string) {
    await rm(this.file(k), { force: true });
  }
}

let store: BlobStore | null = null;
export function blobStore(): BlobStore {
  store ??= new LocalDiskStore(process.env.STORAGE_DIR ?? path.join(process.cwd(), "storage"));
  return store;
}

/** Clave nueva, sin datos personales en el nombre. */
export const newStorageKey = (clinicId: string, kind: string) => `${clinicId}/${kind}/${randomUUID()}`;

export async function putEncrypted(k: string, plain: Buffer) {
  await blobStore().put(k, encryptBytes(plain));
}

/** Solo para deshacer una subida que no llegó a registrarse en la base de datos. */
export async function removeBlob(k: string) {
  await blobStore().remove(k);
}

export async function getDecrypted(k: string) {
  return decryptBytes(await blobStore().get(k));
}
