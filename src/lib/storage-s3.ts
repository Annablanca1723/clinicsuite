// Almacén de ficheros en un servicio S3 compatible (Exoscale SOS en Suiza).
// Los ficheros llegan ya cifrados (storage.ts): el proveedor nunca ve una foto legible.
// Cada llamada tiene tiempo máximo, para que una caída del almacén no deje colgado el servidor web.
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Agent } from "node:https";
import type { Readable } from "node:stream";
import { Agent as HttpAgent } from "node:http";
import { assertStorageKey, BlobNotFoundError, StorageUnavailableError, type BlobStoreLike } from "./storage-errors";

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Tiempo máximo para abrir la conexión (ms). */
  connectTimeoutMs?: number;
  /** Tiempo máximo sin respuesta en una petición (ms). */
  requestTimeoutMs?: number;
}

export function s3ConfigFromEnv(env: Record<string, string | undefined>): S3Config {
  const need = (n: string) => {
    const v = env[n];
    if (!v) throw new Error(`Falta ${n} (almacén S3)`);
    return v;
  };
  return {
    endpoint: need("S3_ENDPOINT"),
    region: env.S3_REGION ?? "ch-gva-2",
    bucket: need("S3_BUCKET"),
    accessKeyId: need("S3_ACCESS_KEY_ID"),
    secretAccessKey: need("S3_SECRET_ACCESS_KEY"),
  };
}

export class S3Store implements BlobStoreLike {
  private client: S3Client;
  private bucket: string;
  /** Tope total de una operación, reintento incluido: nada espera más que esto. */
  private deadlineMs: number;

  constructor(cfg: S3Config) {
    this.bucket = cfg.bucket;
    this.deadlineMs = 2 * ((cfg.connectTimeoutMs ?? 3_000) + (cfg.requestTimeoutMs ?? 15_000)) + 1_000;
    const agentOpts = { keepAlive: true, maxSockets: 50 };
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      forcePathStyle: true,
      // Un reintento como mucho: mejor fallar rápido y que la persona lo intente otra vez.
      maxAttempts: 2,
      // Los proveedores S3 compatibles no siempre aceptan las sumas CRC nuevas del SDK; la integridad
      // la garantiza el cifrado autenticado (AES-GCM) y la huella sha256 guardada en la base de datos.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: new NodeHttpHandler({
        connectionTimeout: cfg.connectTimeoutMs ?? 3_000,
        requestTimeout: cfg.requestTimeoutMs ?? 15_000,
        // Sin esto, el SDK solo AVISA al pasar el tiempo y la petición se queda colgada para siempre
        // (comprobado en tests/almacen.test.ts con un almacén que acepta y no contesta).
        throwOnRequestTimeout: true,
        httpsAgent: new Agent(agentOpts),
        httpAgent: new HttpAgent(agentOpts),
      }),
    });
  }

  async put(key: string, data: Buffer) {
    assertStorageKey(key);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: key, Body: data,
        ContentType: "application/octet-stream", ContentLength: data.length,
      }), { abortSignal: AbortSignal.timeout(this.deadlineMs) });
    } catch (e) {
      throw unavailable(e);
    }
  }

  async get(key: string) {
    assertStorageKey(key);
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: AbortSignal.timeout(this.deadlineMs) });
      if (!out.Body) throw new BlobNotFoundError(key);
      return Buffer.from(await out.Body.transformToByteArray());
    } catch (e) {
      if (e instanceof BlobNotFoundError) throw e;
      if (isNotFound(e)) throw new BlobNotFoundError(key);
      throw unavailable(e);
    }
  }

  /** Fichero grande desde disco, en flujo. Tope total amplio (30 min); el tiempo sin actividad sigue en 15 s. */
  async putFile(key: string, filePath: string, signal?: AbortSignal) {
    assertStorageKey(key);
    const { size } = await stat(filePath);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: key, Body: createReadStream(filePath),
        ContentType: "application/octet-stream", ContentLength: size,
      }), { abortSignal: withDeadline(signal, 30 * 60_000) });
    } catch (e) {
      throw unavailable(e);
    }
  }

  /** Flujo de lectura. Sin tope total (la descarga puede ser lenta), pero sí por inactividad. */
  async getStream(key: string): Promise<Readable> {
    assertStorageKey(key);
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!out.Body) throw new BlobNotFoundError(key);
      return out.Body as Readable;
    } catch (e) {
      if (e instanceof BlobNotFoundError) throw e;
      if (isNotFound(e)) throw new BlobNotFoundError(key);
      throw unavailable(e);
    }
  }

  /**
   * Borra la versión actual. El bucket tiene versiones (para deshacer errores): las anteriores las
   * elimina la regla de ciclo de vida del bucket (ver infra/terraform, «versiones antiguas»).
   */
  async remove(key: string, signal?: AbortSignal) {
    assertStorageKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: withDeadline(signal, this.deadlineMs) });
    } catch (e) {
      if (isNotFound(e)) return; // ya no estaba
      throw unavailable(e);
    }
  }
}

/** Tope propio y, si lo hay, la señal de quien llama (el trabajo del worker al que se le acabó el tiempo). */
const withDeadline = (signal: AbortSignal | undefined, ms: number) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

function isNotFound(e: unknown) {
  if (e instanceof S3ServiceException) return e.name === "NoSuchKey" || e.name === "NotFound" || e.$metadata?.httpStatusCode === 404;
  return false;
}

/** Nunca se copia el mensaje del proveedor tal cual a la pantalla (podría llevar la clave del fichero). */
function unavailable(e: unknown) {
  const name = e instanceof Error ? e.name : "Error";
  const status = e instanceof S3ServiceException ? e.$metadata?.httpStatusCode : undefined;
  return new StorageUnavailableError(status ? `${name} (HTTP ${status})` : name);
}
