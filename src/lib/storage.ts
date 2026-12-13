// Almacén de ficheros cifrados (fotos clínicas, consentimientos en PDF…).
// Los ficheros se cifran ANTES de salir del servidor de la aplicación: el proveedor de
// almacenamiento solo ve datos ilegibles (requisito del secreto médico).
// En local: carpeta en disco. En producción: almacenamiento de objetos en Suiza (S3 compatible,
// ver storage-s3.ts), con la misma interfaz. Si el almacén cae, solo fallan las fotos.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConst } from "node:fs";
import type { Readable } from "node:stream";
import path from "node:path";
import { CircuitBreaker, CircuitOpenError, type CircuitOptions } from "./circuit";
import { assertStorageKey, BlobNotFoundError, StorageUnavailableError, type BlobStoreLike } from "./storage-errors";
export { BlobNotFoundError, isStorageUnavailable, StorageUnavailableError } from "./storage-errors";
import { S3Store, s3ConfigFromEnv } from "./storage-s3";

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

export type BlobStore = BlobStoreLike;

export class LocalDiskStore implements BlobStore {
  constructor(private dir: string) {}
  private file(k: string) {
    assertStorageKey(k);
    return path.join(this.dir, k);
  }
  async put(k: string, data: Buffer) {
    const f = this.file(k);
    try {
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, data, { flag: "wx", mode: 0o600 }); // nunca sobrescribe
    } catch (e) {
      throw new StorageUnavailableError(errMsg(e));
    }
  }
  async get(k: string) {
    const f = this.file(k);
    try {
      return await readFile(f);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new BlobNotFoundError(k);
      throw new StorageUnavailableError(errMsg(e));
    }
  }
  async remove(k: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const f = this.file(k);
    try {
      await rm(f, { force: true });
    } catch (e) {
      throw new StorageUnavailableError(errMsg(e));
    }
  }
  async putFile(k: string, src: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const f = this.file(k);
    try {
      await mkdir(path.dirname(f), { recursive: true });
      await copyFile(src, f, fsConst.COPYFILE_EXCL);
    } catch (e) {
      throw new StorageUnavailableError(errMsg(e));
    }
  }
  async getStream(k: string): Promise<Readable> {
    const f = this.file(k);
    try {
      const h = await open(f, "r");
      return h.createReadStream();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new BlobNotFoundError(k);
      throw new StorageUnavailableError(errMsg(e));
    }
  }
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Envuelve cualquier almacén con el cortacircuitos: tras 5 fallos seguidos, 30 s sin llamarlo.
 * Un «no existe» no cuenta como caída.
 */
export class GuardedStore implements BlobStore {
  readonly breaker: CircuitBreaker;
  constructor(private inner: BlobStore, opts?: Partial<CircuitOptions>) {
    this.breaker = new CircuitBreaker("almacén de ficheros", { failures: 5, openMs: 30_000, ...opts });
  }
  private run<T>(fn: () => Promise<T>) {
    return this.breaker.run(fn, (e) => e instanceof StorageUnavailableError).catch((e) => {
      if (e instanceof CircuitOpenError) throw new StorageUnavailableError(e.message);
      throw e;
    });
  }
  // async: una clave mala se devuelve como promesa rechazada, nunca como excepción síncrona.
  async put(k: string, data: Buffer) { assertStorageKey(k); return this.run(() => this.inner.put(k, data)); }
  async get(k: string) { assertStorageKey(k); return this.run(() => this.inner.get(k)); }
  async remove(k: string, signal?: AbortSignal) { assertStorageKey(k); return this.run(() => this.inner.remove(k, signal)); }
  async putFile(k: string, f: string, signal?: AbortSignal) { assertStorageKey(k); return this.run(() => this.inner.putFile(k, f, signal)); }
  async getStream(k: string) { assertStorageKey(k); return this.run(() => this.inner.getStream(k)); }
}

/**
 * Elige el almacén según STORAGE_BACKEND:
 *  - «disco» (por defecto fuera de producción): carpeta STORAGE_DIR. Solo vale con UN servidor web.
 *  - «s3»: almacenamiento de objetos S3 compatible (Exoscale SOS en producción).
 * En producción hay que decirlo explícitamente: con dos servidores web, el disco local perdería fotos.
 */
export function createBlobStore(env: Record<string, string | undefined> = process.env): BlobStore {
  const backend = env.STORAGE_BACKEND ?? (env.NODE_ENV === "production" ? undefined : "disco");
  if (backend === "s3") return new GuardedStore(new S3Store(s3ConfigFromEnv(env)));
  if (backend === "disco") return new GuardedStore(new LocalDiskStore(env.STORAGE_DIR ?? path.join(process.cwd(), "storage")));
  throw new Error(`STORAGE_BACKEND debe ser «s3» o «disco» (ahora: ${backend ?? "sin definir"})`);
}

let store: BlobStore | null = null;
export function blobStore(): BlobStore {
  store ??= createBlobStore();
  return store;
}

/** Solo para pruebas: cambia el almacén en uso. */
export function setBlobStoreForTests(s: BlobStore | null) {
  store = s;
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
