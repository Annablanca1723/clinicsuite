// Errores del almacén de ficheros, compartidos por todas las implementaciones.
import { CircuitOpenError } from "./circuit";
import { BusinessError } from "./errors";

/** El fichero no está en el almacén (el almacén sí respondió). */
export class BlobNotFoundError extends Error {
  constructor(public readonly key: string) {
    super("El fichero no está en el almacén");
    this.name = "BlobNotFoundError";
  }
}

/**
 * El almacén no responde (caída, tiempo agotado, credenciales mal puestas…). Es un BusinessError para
 * que la pantalla muestre un mensaje claro en vez de un error genérico; el resto del programa sigue.
 */
export class StorageUnavailableError extends BusinessError {
  constructor(public readonly reason: string) {
    super("El almacén de fotos no responde ahora mismo. Inténtalo de nuevo en unos minutos; el resto del programa funciona con normalidad.");
    this.name = "StorageUnavailableError";
  }
}

export const isStorageUnavailable = (e: unknown) => e instanceof StorageUnavailableError || e instanceof CircuitOpenError;

const KEY_RE = /^[a-z0-9/-]+$/i;
export function assertStorageKey(k: string) {
  if (!KEY_RE.test(k) || k.includes("..") || k.startsWith("/") || k.length > 200) throw new Error("Clave de almacén no válida");
}

/** Interfaz mínima de un almacén (la misma que BlobStore en storage.ts, sin crear dependencia circular). */
export interface BlobStoreLike {
  put(key: string, encrypted: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string, signal?: AbortSignal): Promise<void>;
  /** Sube un fichero grande desde disco sin cargarlo en memoria (ya cifrado). Se corta si se aborta `signal`. */
  putFile(key: string, filePath: string, signal?: AbortSignal): Promise<void>;
  /** Lee un fichero grande como flujo (cifrado). */
  getStream(key: string): Promise<import("node:stream").Readable>;
}
