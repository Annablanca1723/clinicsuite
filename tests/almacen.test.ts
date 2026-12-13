// Almacén de ficheros fuera del servidor (S3) y aislamiento de fallos.
// Las pruebas de S3 van contra un servidor S3 real de pruebas (moto) en S3_TEST_ENDPOINT.
// En CI es obligatorio; en local, si no hay servidor, se saltan (y lo dicen).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { db } from "@/lib/db";
import { CircuitBreaker, CircuitOpenError } from "@/lib/circuit";
import {
  BlobNotFoundError, createBlobStore, decryptBytes, encryptBytes, GuardedStore, LocalDiskStore, setBlobStoreForTests,
  StorageUnavailableError, type BlobStore,
} from "@/lib/storage";
import { S3Store, type S3Config } from "@/lib/storage-s3";
import { readPhoto, uploadPhoto } from "@/modules/clinical";
import { exportPatientData } from "@/modules/privacy";
import type { Ctx } from "@/lib/context";
import { collect, makeClinic, SIGNATURE } from "./helpers";

const ENDPOINT = process.env.S3_TEST_ENDPOINT;
if (process.env.CI && !ENDPOINT) throw new Error("En CI hace falta S3_TEST_ENDPOINT (servidor S3 de pruebas)");
const s3it = ENDPOINT ? it : it.skip;
if (!ENDPOINT) console.warn("[almacen.test] Sin S3_TEST_ENDPOINT: se saltan las pruebas contra S3");

const BUCKET = `prueba-${Date.now()}`;
const cfg = (over: Partial<S3Config> = {}): S3Config => ({
  endpoint: ENDPOINT ?? "http://127.0.0.1:1", region: "ch-gva-2", bucket: BUCKET,
  accessKeyId: "prueba", secretAccessKey: "prueba", ...over,
});
const key = (kind = "photos") => `clinica-prueba/${kind}/${randomUUID()}`;

/** Servidor que acepta conexiones y no contesta nunca (almacén colgado). */
let hanging: Server;
let hangingUrl = "";
const sockets = new Set<Socket>();
/** Puerto cerrado: nadie escucha (almacén caído). */
let closedUrl = "";

beforeAll(async () => {
  hanging = createServer((s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
  hangingUrl = `http://127.0.0.1:${(hanging.address() as { port: number }).port}`;
  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
  closedUrl = `http://127.0.0.1:${(tmp.address() as { port: number }).port}`;
  await new Promise((r) => tmp.close(r));
  if (ENDPOINT) {
    const c = new S3Client({ endpoint: ENDPOINT, region: "ch-gva-2", forcePathStyle: true, credentials: { accessKeyId: "prueba", secretAccessKey: "prueba" } });
    await c.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((r) => hanging.close(r));
  setBlobStoreForTests(null);
});
afterEach(() => setBlobStoreForTests(null));

describe("cortacircuitos", () => {
  const caida = () => Promise.reject(new Error("caído"));
  const siempre = () => true;

  it("se abre tras N fallos seguidos y entonces falla al instante sin llamar al servicio", async () => {
    const t = 0;
    const b = new CircuitBreaker("x", { failures: 3, openMs: 1000, now: () => t });
    let llamadas = 0;
    const fn = () => { llamadas++; return caida(); };
    for (let i = 0; i < 3; i++) await expect(b.run(fn, siempre)).rejects.toThrow("caído");
    expect(b.state).toBe("open");
    await expect(b.run(fn, siempre)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(llamadas).toBe(3);
  });

  it("pasado el tiempo deja pasar UNA llamada de prueba; si va bien se cierra", async () => {
    let t = 0;
    const b = new CircuitBreaker("x", { failures: 2, openMs: 1000, now: () => t });
    for (let i = 0; i < 2; i++) await expect(b.run(caida, siempre)).rejects.toThrow();
    t = 1001;
    expect(b.state).toBe("half-open");
    let liberar!: () => void;
    const prueba = b.run(() => new Promise<string>((r) => { liberar = () => r("ok"); }), siempre);
    // Mientras la prueba está en curso, las demás fallan rápido.
    await expect(b.run(() => Promise.resolve("otra"), siempre)).rejects.toBeInstanceOf(CircuitOpenError);
    liberar();
    expect(await prueba).toBe("ok");
    expect(b.state).toBe("closed");
    expect(await b.run(() => Promise.resolve(1), siempre)).toBe(1);
  });

  it("si la llamada de prueba falla, vuelve a abrirse otro periodo completo", async () => {
    let t = 0;
    const b = new CircuitBreaker("x", { failures: 2, openMs: 1000, now: () => t });
    for (let i = 0; i < 2; i++) await expect(b.run(caida, siempre)).rejects.toThrow();
    t = 1500;
    await expect(b.run(caida, siempre)).rejects.toThrow("caído");
    expect(b.state).toBe("open");
    t = 2400;
    expect(b.state).toBe("open");
    t = 2501;
    expect(b.state).toBe("half-open");
  });

  it("los errores que no son caída (p. ej. «no existe») no lo abren y reinician la cuenta", async () => {
    const b = new CircuitBreaker("x", { failures: 2, openMs: 1000 });
    const esCaida = (e: unknown) => (e as Error).message === "caído";
    await expect(b.run(caida, esCaida)).rejects.toThrow();
    await expect(b.run(() => Promise.reject(new Error("no existe")), esCaida)).rejects.toThrow();
    await expect(b.run(caida, esCaida)).rejects.toThrow();
    expect(b.state).toBe("closed");
  });

  it("un éxito reinicia la cuenta de fallos", async () => {
    const b = new CircuitBreaker("x", { failures: 3, openMs: 1000 });
    for (let i = 0; i < 10; i++) {
      await expect(b.run(caida, siempre)).rejects.toThrow();
      await expect(b.run(caida, siempre)).rejects.toThrow();
      await b.run(() => Promise.resolve(), siempre);
    }
    expect(b.state).toBe("closed");
  });
});

describe("elección del almacén", () => {
  it("en producción hay que decir explícitamente qué almacén usar", () => {
    expect(() => createBlobStore({ NODE_ENV: "production" })).toThrow(/STORAGE_BACKEND/);
    expect(() => createBlobStore({ NODE_ENV: "production", STORAGE_BACKEND: "nube" })).toThrow(/STORAGE_BACKEND/);
  });
  it("S3 sin todos sus datos no arranca (no se queda a medias)", () => {
    expect(() => createBlobStore({ STORAGE_BACKEND: "s3", S3_ENDPOINT: "https://sos-ch-gva-2.exo.io" })).toThrow(/S3_BUCKET/);
    expect(() => createBlobStore({ STORAGE_BACKEND: "s3", S3_ENDPOINT: "x", S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k" })).toThrow(/S3_SECRET_ACCESS_KEY/);
  });
  it("fuera de producción, por defecto disco; con todo bien, S3", () => {
    expect(createBlobStore({ NODE_ENV: "test" })).toBeInstanceOf(GuardedStore);
    expect(createBlobStore({ STORAGE_BACKEND: "s3", S3_ENDPOINT: "x", S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" })).toBeInstanceOf(GuardedStore);
  });
});

describe("almacén en disco (solo desarrollo y un servidor)", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "almacen-")); });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("guarda, lee y borra; un fichero que no está da BlobNotFoundError", async () => {
    const s = new LocalDiskStore(dir);
    const k = key();
    await s.put(k, Buffer.from("hola"));
    expect((await s.get(k)).toString()).toBe("hola");
    await s.remove(k);
    await expect(s.get(k)).rejects.toBeInstanceOf(BlobNotFoundError);
    await s.remove(k); // borrar dos veces no falla
  });
  it("nunca sobrescribe un fichero existente", async () => {
    const s = new LocalDiskStore(dir);
    const k = key();
    await s.put(k, Buffer.from("a"));
    await expect(s.put(k, Buffer.from("b"))).rejects.toBeInstanceOf(StorageUnavailableError);
    expect((await s.get(k)).toString()).toBe("a");
  });
  it.each(["../fuera", "/abs/olut", "a/../b", "con espacio", "a\\b", "x".repeat(201), "tilde/ñ"])("rechaza la clave %s", async (k) => {
    const s = new GuardedStore(new LocalDiskStore(dir));
    await expect(s.put(k, Buffer.from("x"))).rejects.toThrow(/Clave de almacén no válida/);
    await expect(s.get(k)).rejects.toThrow(/Clave de almacén no válida/);
  });
  it("carpeta sin permisos o inexistente = almacén no disponible (no un error raro)", async () => {
    const fichero = path.join(dir, "soy-un-fichero");
    await new LocalDiskStore(dir).put("soy-un-fichero", Buffer.from("x"));
    const s = new LocalDiskStore(path.join(fichero, "debajo")); // una carpeta dentro de un fichero: imposible
    await expect(s.put(key(), Buffer.from("x"))).rejects.toBeInstanceOf(StorageUnavailableError);
  });
});

describe("almacén S3", () => {
  s3it("guarda y lee el mismo contenido (cifrado, también ficheros grandes)", async () => {
    const s = new S3Store(cfg());
    for (const size of [0, 1, 1024, 5 * 1024 * 1024]) {
      const plain = Buffer.alloc(size, size % 251);
      const k = key();
      await s.put(k, encryptBytes(plain));
      expect(decryptBytes(await s.get(k)).equals(plain)).toBe(true);
    }
  });

  s3it("el proveedor solo ve datos cifrados", async () => {
    const s = new S3Store(cfg());
    const k = key();
    const plain = Buffer.from("Paciente: Ana Prueba, labios, 1 ml");
    await s.put(k, encryptBytes(plain));
    const raw = await s.get(k);
    expect(raw.includes(Buffer.from("Ana Prueba"))).toBe(false);
    expect(raw.subarray(0, 4).toString()).toBe("CSF1");
  });

  s3it("fichero que no existe = BlobNotFoundError (no «almacén caído»)", async () => {
    const s = new GuardedStore(new S3Store(cfg()), { failures: 1 });
    await expect(s.get(key())).rejects.toBeInstanceOf(BlobNotFoundError);
    await expect(s.get(key())).rejects.toBeInstanceOf(BlobNotFoundError);
    expect(s.breaker.state).toBe("closed");
  });

  s3it("borrar quita el fichero y borrar dos veces no falla", async () => {
    const s = new S3Store(cfg());
    const k = key();
    await s.put(k, Buffer.from("x"));
    await s.remove(k);
    await s.remove(k);
    await expect(s.get(k)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  s3it("bucket que no existe o mal configurado = almacén no disponible", async () => {
    const s = new S3Store(cfg({ bucket: `no-existe-${Date.now()}` }));
    await expect(s.put(key(), Buffer.from("x"))).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  s3it("50 subidas y lecturas a la vez sin mezclar ficheros", async () => {
    const s = new GuardedStore(new S3Store(cfg()));
    const items = Array.from({ length: 50 }, (_, i) => ({ k: key(), plain: Buffer.from(`foto ${i} ${randomUUID()}`) }));
    await Promise.all(items.map((it) => s.put(it.k, encryptBytes(it.plain))));
    const back = await Promise.all(items.map((it) => s.get(it.k)));
    back.forEach((b, i) => expect(decryptBytes(b).equals(items[i].plain)).toBe(true));
    await Promise.all(items.map((it) => s.remove(it.k)));
  });

  it("almacén caído (nadie escucha): falla rápido con StorageUnavailableError", async () => {
    const s = new S3Store(cfg({ endpoint: closedUrl }));
    const t0 = Date.now();
    await expect(s.get(key())).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(s.put(key(), Buffer.from("x"))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(s.remove(key())).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("almacén colgado (acepta y no contesta): se corta por tiempo, no se queda esperando", async () => {
    const s = new S3Store(cfg({ endpoint: hangingUrl, requestTimeoutMs: 500 }));
    const t0 = Date.now();
    await expect(s.get(key())).rejects.toBeInstanceOf(StorageUnavailableError);
    // 2 intentos × 0,5 s + margen
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it("con el almacén colgado, tras 5 fallos deja de esperar: las siguientes peticiones fallan al instante", async () => {
    const s = new GuardedStore(new S3Store(cfg({ endpoint: hangingUrl, requestTimeoutMs: 200 })));
    for (let i = 0; i < 5; i++) await expect(s.get(key())).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(s.breaker.state).toBe("open");
    const t0 = Date.now();
    const rs = await Promise.allSettled(Array.from({ length: 100 }, () => s.get(key())));
    expect(Date.now() - t0).toBeLessThan(200);
    expect(rs.every((r) => r.status === "rejected" && r.reason instanceof StorageUnavailableError)).toBe(true);
  });

  it("el mensaje que ve la persona no lleva datos técnicos ni la clave del fichero", async () => {
    const s = new GuardedStore(new S3Store(cfg({ endpoint: closedUrl })));
    const k = key();
    const e = (await s.get(k).catch((x) => x)) as Error;
    expect(e).toBeInstanceOf(StorageUnavailableError);
    expect(e.message).toMatch(/no responde/);
    expect(e.message).not.toContain(k);
    expect(e.message).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
  });
});

/** Almacén de pruebas que se puede «romper» a voluntad. */
class FaultyStore implements BlobStore {
  down = false;
  failPut = false;
  readonly removed: string[] = [];
  constructor(private inner: BlobStore) {}
  async put(k: string, d: Buffer) { if (this.down || this.failPut) throw new StorageUnavailableError("prueba"); return this.inner.put(k, d); }
  async get(k: string) { if (this.down) throw new StorageUnavailableError("prueba"); return this.inner.get(k); }
  async remove(k: string) { if (this.down) throw new StorageUnavailableError("prueba"); this.removed.push(k); return this.inner.remove(k); }
  async putFile(k: string, f: string) { if (this.down || this.failPut) throw new StorageUnavailableError("prueba"); return this.inner.putFile(k, f); }
  async getStream(k: string) { if (this.down) throw new StorageUnavailableError("prueba"); return this.inner.getStream(k); }
}

describe("fotos clínicas cuando el almacén falla (en bloques)", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "almacen-fotos-")); });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const jpeg = () => sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toBuffer();
  async function clinicWithConsent() {
    const c = await makeClinic();
    const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, kind: "PHOTOS", title: "Fotos", body: "Autorizo fotos." } });
    await collect(c.ctx.DOCTOR, { patientId: c.patient.id, templateId: t.id, signedByName: "Paciente Prueba", signatureData: SIGNATURE });
    return c;
  }
  const backing = (): BlobStore => (ENDPOINT ? new S3Store(cfg()) : new LocalDiskStore(dir));

  it("flujo completo de fotos sobre el almacén (S3 si hay servidor de pruebas)", async () => {
    setBlobStoreForTests(new GuardedStore(backing()));
    const c = await clinicWithConsent();
    const file = await jpeg();
    const ph = await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file });
    const { data } = await readPhoto(c.ctx.DOCTOR, ph.id);
    expect((await sharp(data).metadata()).width).toBe(300);
  });

  it("almacén caído al subir: mensaje claro, y no queda ninguna foto registrada sin fichero", async () => {
    const f = new FaultyStore(backing());
    setBlobStoreForTests(f);
    const c = await clinicWithConsent();
    f.down = true;
    await expect(uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file: await jpeg() })).rejects.toThrow(/almacén de fotos no responde/);
    expect(await db.clinicalPhoto.count({ where: { patientId: c.patient.id } })).toBe(0);
  });

  it("almacén caído al ver una foto: mensaje de «inténtalo luego», SIN falsa alarma de manipulación", async () => {
    const f = new FaultyStore(backing());
    setBlobStoreForTests(f);
    const c = await clinicWithConsent();
    const ph = await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file: await jpeg() });
    f.down = true;
    await expect(readPhoto(c.ctx.DOCTOR, ph.id)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await db.auditLog.count({ where: { action: "photo.integrity_failed", entityId: ph.id } })).toBe(0);
    // En cuanto vuelve, la foto se ve sin hacer nada.
    f.down = false;
    expect((await readPhoto(c.ctx.DOCTOR, ph.id)).data.length).toBeGreaterThan(0);
  });

  it("fichero que falta en el almacén SÍ es una alarma de integridad (no se confunde con una caída)", async () => {
    const inner = backing();
    setBlobStoreForTests(new GuardedStore(inner));
    const c = await clinicWithConsent();
    const ph = await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file: await jpeg() });
    await inner.remove(ph.storageKey);
    await expect(readPhoto(c.ctx.DOCTOR, ph.id)).rejects.toThrow(/integridad/);
    expect(await db.auditLog.count({ where: { action: "photo.integrity_failed", entityId: ph.id } })).toBe(1);
  });

  it("si falla la base de datos después de subir, el fichero se borra (no quedan huérfanos)", async () => {
    const f = new FaultyStore(backing());
    setBlobStoreForTests(f);
    const c = await clinicWithConsent();
    // Una cita de otra clínica hace fallar el registro… pero eso se comprueba antes. Forzamos el fallo
    // del INSERT con un tipo de foto que la base de datos no acepta.
    await expect(uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "NO_EXISTE" as never, file: await jpeg() })).rejects.toThrow();
    expect(f.removed).toHaveLength(1);
    await expect(f.get(f.removed[0])).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it("con el almacén caído, el resto del programa sigue: fichas y exportación de datos sin fotos", async () => {
    const f = new FaultyStore(backing());
    setBlobStoreForTests(f);
    const c = await clinicWithConsent();
    f.down = true;
    const p = await db.patient.findUniqueOrThrow({ where: { id: c.patient.id } });
    expect(p.id).toBe(c.patient.id);
    // La exportación de una paciente SIN fotos no toca el almacén y funciona.
    const md: Ctx = { ...c.ctx.OWNER, physician: true };
    await expect(exportPatientData(md, c.patient.id)).resolves.toBeTruthy();
  });

  it("20 subidas a la vez de la misma paciente: 20 fotos, 20 ficheros distintos", async () => {
    setBlobStoreForTests(new GuardedStore(backing()));
    const c = await clinicWithConsent();
    const file = await jpeg();
    const fotos = await Promise.all(Array.from({ length: 20 }, () => uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file })));
    expect(new Set(fotos.map((p) => p.storageKey)).size).toBe(20);
    const leidas = await Promise.all(fotos.map((p) => readPhoto(c.ctx.DOCTOR, p.id)));
    expect(leidas.every((l) => l.data.length > 0)).toBe(true);
  });
});
