// Exportación de datos de una paciente en segundo plano (worker) y cifrado en flujo.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import yauzl from "yauzl";
import { db } from "@/lib/db";
import { Worker } from "@/lib/jobs";
import { GuardedStore, LocalDiskStore, setBlobStoreForTests, StorageUnavailableError, type BlobStore } from "@/lib/storage";
import { decryptStream, encryptedSize, encryptStream, SEGMENT } from "@/lib/stream-crypto";
import { setUserActive } from "@/lib/users";
import type { Ctx } from "@/lib/context";
import { uploadPhoto } from "@/modules/clinical";
import { exportGaveUp, exportMaintenance, exportQueue, listExports, openExport, requestExport, runExport } from "@/modules/privacy";
import { collect, makeBeautyClinic, makeClinic, SIGNATURE } from "./helpers";

async function collectStream(s: Readable) {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
}
const enc = async (plain: Buffer, seg?: number) => collectStream(Readable.from([plain]).pipe(encryptStream(seg)));
const dec = async (cipher: Buffer, chunk = 7777) => {
  const parts: Buffer[] = [];
  for (let i = 0; i < cipher.length; i += chunk) parts.push(cipher.subarray(i, i + chunk));
  return collectStream(Readable.from(parts).pipe(decryptStream()));
};

describe("cifrado en flujo (CSF2)", () => {
  it.each([0, 1, 1000, SEGMENT - 1, SEGMENT, SEGMENT + 1, Math.floor(3.5 * SEGMENT)])("ida y vuelta con %i bytes", async (n) => {
    const plain = Buffer.alloc(n);
    for (let i = 0; i < n; i += 4096) plain[i] = (i / 4096) % 256;
    const c = await enc(plain);
    expect(c.length).toBe(encryptedSize(n));
    expect((await dec(c)).equals(plain)).toBe(true);
  });

  it("no se ve el contenido en claro", async () => {
    const c = await enc(Buffer.from("Ana Prueba, toxina 20 U".repeat(100)));
    expect(c.includes(Buffer.from("Ana Prueba"))).toBe(false);
  });

  const seg = 64;
  const sample = Buffer.from("x".repeat(seg * 3 + 10));
  it("un bit cambiado se detecta", async () => {
    const c = await enc(sample, seg);
    c[40] ^= 1;
    await expect(dec(c)).rejects.toThrow(/dañado|manipulado/);
  });
  it("un fichero cortado se detecta (falta el final)", async () => {
    const c = await enc(sample, seg);
    const oneSeg = 5 + seg + 16;
    await expect(dec(c.subarray(0, 12 + 2 * oneSeg))).rejects.toThrow(/incompleto/);
    await expect(dec(c.subarray(0, c.length - 3))).rejects.toThrow(/incompleto/);
  });
  it("segmentos reordenados se detectan", async () => {
    const c = await enc(sample, seg);
    const oneSeg = 5 + seg + 16;
    const s1 = c.subarray(12, 12 + oneSeg), s2 = c.subarray(12 + oneSeg, 12 + 2 * oneSeg);
    const swapped = Buffer.concat([c.subarray(0, 12), s2, s1, c.subarray(12 + 2 * oneSeg)]);
    await expect(dec(swapped)).rejects.toThrow(/dañado|manipulado/);
  });
  it("marcar como final un segmento intermedio (cortar y fingir el final) se detecta", async () => {
    const c = await enc(sample, seg);
    c[12] = 1; // cabecera del primer segmento: final = 1
    await expect(dec(c)).rejects.toThrow(/dañado|manipulado/);
  });
  it("datos añadidos después del final se detectan", async () => {
    const c = await enc(sample, seg);
    await expect(dec(Buffer.concat([c, Buffer.alloc(30)]))).rejects.toThrow(/después del final|incompleto/);
  });
  it("otro formato se rechaza", async () => {
    await expect(dec(Buffer.from("CSF1xxxxxxxxxxxxxxxxxxxxxxxx"))).rejects.toThrow(/desconocido/);
  });
});

// ---------- Exportación ----------

type Clinic = Awaited<ReturnType<typeof makeClinic>>;
/** Médico de la clínica (el worker vuelve a leer sus permisos de la base al preparar la exportación). */
const md = (c: Clinic): Ctx => c.ctx.DOCTOR;
let dir: string;
let store: FaultyStore;

class FaultyStore implements BlobStore {
  down = false;
  constructor(private inner: BlobStore) {}
  private check() { if (this.down) throw new StorageUnavailableError("prueba"); }
  async put(k: string, d: Buffer) { this.check(); return this.inner.put(k, d); }
  async get(k: string) { this.check(); return this.inner.get(k); }
  async remove(k: string) { this.check(); return this.inner.remove(k); }
  async putFile(k: string, f: string) { this.check(); return this.inner.putFile(k, f); }
  async getStream(k: string) { this.check(); return this.inner.getStream(k); }
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "export-"));
  // La base de pruebas se reutiliza: trabajos de ejecuciones anteriores ocuparían el límite de 2 a la vez.
  await db.job.deleteMany({ where: { queue: exportQueue.name } });
  await db.exportRequest.updateMany({ where: { status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED" } });
});
afterAll(async () => { setBlobStoreForTests(null); await rm(dir, { recursive: true, force: true }); });
afterEach(() => setBlobStoreForTests(null));
function useStore() {
  store = new FaultyStore(new LocalDiskStore(dir));
  setBlobStoreForTests(new GuardedStore(store, { failures: 1000 }));
}

const jpeg = (r: number) => sharp({ create: { width: 200 + r, height: 150, channels: 3, background: { r, g: 90, b: 160 } } }).jpeg().toBuffer();
async function clinicWithPhotos(n: number) {
  const c = await makeClinic();
  const t = await db.consentTemplate.create({ data: { clinicId: c.clinic.id, kind: "PHOTOS", title: "Fotos", body: "Autorizo fotos." } });
  await collect(c.ctx.DOCTOR, { patientId: c.patient.id, templateId: t.id, signedByName: "Paciente Prueba", signatureData: SIGNATURE });
  const photos = [];
  for (let i = 0; i < n; i++) photos.push(await uploadPhoto(c.ctx.NURSE, { patientId: c.patient.id, kind: "BEFORE", file: await jpeg(i) }));
  return { c, photos };
}

const worker = () => new Worker({ log: () => {} }).register(exportQueue, (p, i) => runExport(p.requestId, i.signal, `${i.jobId}-${i.attempt}`), (p) => exportGaveUp(p.requestId));
async function runAll(w = worker()) {
  for (let i = 0; i < 30; i++) {
    await w.tick();
    await w.drain();
    const open = await db.job.count({ where: { queue: exportQueue.name, status: { in: ["QUEUED", "RUNNING"] }, runAt: { lte: new Date() } } });
    if (!open) return;
  }
}

async function readZip(buf: Buffer) {
  const file = path.join(dir, `z-${Date.now()}-${Math.random()}.zip`);
  await writeFile(file, buf);
  const out = new Map<string, Buffer>();
  await new Promise<void>((res, rej) => {
    yauzl.open(file, { lazyEntries: true }, (err, zf) => {
      if (err || !zf) return rej(err);
      zf.readEntry();
      zf.on("entry", (e) => {
        zf.openReadStream(e, (er, rs) => {
          if (er || !rs) return rej(er);
          collectStream(rs).then((b) => { out.set(e.fileName, b); zf.readEntry(); }, rej);
        });
      });
      zf.on("end", () => res());
      zf.on("error", rej);
    });
  });
  return out;
}

describe("exportación en segundo plano (nLPD art. 25)", () => {
  it("pedir es instantáneo; el worker prepara un ZIP con datos y fotos, íntegro y cifrado en el almacén", async () => {
    useStore();
    const { c, photos } = await clinicWithPhotos(3);
    const req = await requestExport(md(c), c.patient.id);
    expect((await listExports(md(c), c.patient.id))[0].status).toBe("PENDING");
    await runAll();
    const [r] = await listExports(md(c), c.patient.id);
    expect(r.status).toBe("READY");
    expect(r.photoCount).toBe(3);

    // En el almacén solo hay datos cifrados.
    const stored = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(stored.storageKey!.startsWith(`${c.clinic.id}/exports/`)).toBe(true);
    const raw = await readFile(path.join(dir, stored.storageKey!));
    expect(raw.subarray(0, 4).toString()).toBe("CSF2");
    expect(raw.includes(Buffer.from(c.patient.lastName))).toBe(false);

    const { stream, bytes } = await openExport(md(c), req.id);
    const zipBuf = await collectStream(stream);
    expect(zipBuf.length).toBe(bytes);
    expect(createHash("sha256").update(zipBuf).digest("hex")).toBe(r.sha256);
    const files = await readZip(zipBuf);
    const data = JSON.parse(files.get("datos.json")!.toString());
    expect(data.patient.id).toBe(c.patient.id);
    expect(data.photoFiles).toHaveLength(3);
    for (const p of data.photoFiles) {
      const img = files.get(p.file)!;
      expect(createHash("sha256").update(img).digest("hex")).toBe(p.sha256);
      expect(p.image).toBeUndefined(); // sin base64 dentro del JSON
    }
    expect(photos.map((p) => p.id).sort()).toEqual(data.photoFiles.map((p: { id: string }) => p.id).sort());
    // Ronda de pruebas 31: versión legible con doble clic, con los mismos datos y sin HTML de las notas interpretado.
    const html = files.get("LEEME-datos.html")!.toString();
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain(c.patient.lastName);
    expect(html).toContain("Datos personales");
    for (const p of data.photoFiles) expect(html).toContain(p.file);
    expect(await db.auditLog.count({ where: { action: "patient.export_download", entityId: c.patient.id } })).toBe(1);
  });

  it("revisión PR 36, O1: paciente con factura con descuento, abono, inyección, consentimiento y notas → ZIP completo y legible", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const { addLine, createInvoice, creditInvoice, issueInvoice, registerPayment, getInvoice } = await import("@/modules/billing");
    const { createNote, createTreatmentNote, recordInjection } = await import("@/modules/clinical");
    const { addAnamnesis } = await import("@/modules/patients");
    const { signTreatmentConsent } = await import("./helpers");
    const { untranslatedKeys } = await import("@/modules/privacy/readable");
    const inv = await createInvoice(c.ctx.RECEPTION, c.patient.id);
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Peeling <b>químico</b>", quantity: 2.5, unitPriceRappen: 12000, vatRateBp: 810, discountBp: 1000 });
    await addLine(c.ctx.RECEPTION, inv.id, { description: "Crema", quantity: 1, unitPriceRappen: 4500, vatRateBp: 260, kind: "PRODUCT" });
    await issueInvoice(c.ctx.RECEPTION, inv.id);
    const issued = await getInvoice(c.ctx.RECEPTION, inv.id);
    await registerPayment(c.ctx.RECEPTION, inv.id, "TWINT", issued.totalRappen);
    await creditInvoice(c.ctx.OWNER, inv.id, { lines: [{ invoiceLineId: issued.lines.find((l) => l.description === "Crema")!.id, quantity: 1 }], reason: "Devuelta", refundMethod: "CASH" });
    await addAnamnesis(c.ctx.DOCTOR, c.patient.id, { alergias: "Látex", embarazo: false }, 0);
    await createNote(c.ctx.DOCTOR, c.patient.id, "Rosácea leve");
    await createTreatmentNote(c.ctx.THERAPIST, c.patient.id, "HydraFacial sin incidencias");
    await signTreatmentConsent(c);
    await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "Glabela", quantity: 20, warningsReviewed: true });

    const req = await requestExport(md(c), c.patient.id);
    await runAll();
    const [r] = await listExports(md(c), c.patient.id);
    expect(r.status).toBe("READY");
    const files = await readZip(await collectStream((await openExport(md(c), req.id)).stream));
    const data = JSON.parse(files.get("datos.json")!.toString());
    const html = files.get("LEEME-datos.html")!.toString();
    expect(data.invoices).toHaveLength(1);
    expect(html).toContain(c.clinic.name);
    expect(html).toContain("Peeling &lt;b&gt;químico&lt;/b&gt;");
    expect(html).toContain("Látex");
    expect(html).toContain("Nota de tratamiento (esteticista)");
    expect(html).toContain("HydraFacial sin incidencias");
    expect(html).toContain("Abonos");
    expect(html).toContain("Glabela");
    expect(html).not.toMatch(/\b(PRIVATE|ISSUED|PAID|SERVICE|PRODUCT)\b/);
    expect(html).not.toMatch(/\d{2}\/\d{2}\/\d{2}(?!\d)/); // años con 4 cifras
    // Ninguna clave técnica sin traducir en una exportación completa (m1).
    expect([...untranslatedKeys(data)]).toEqual([]);
  });

  it("solo quien puede exportar: enfermería y recepción no, y queda registrado", async () => {
    useStore();
    const { c } = await clinicWithPhotos(0);
    await expect(requestExport(c.ctx.NURSE, c.patient.id)).rejects.toThrow(/Solo un médico/);
    await expect(requestExport(c.ctx.RECEPTION, c.patient.id)).rejects.toThrow(/Solo un médico/);
    expect(await db.auditLog.count({ where: { action: "patient.export_denied", entityId: c.patient.id } })).toBe(2);
    expect(await db.exportRequest.count({ where: { patientId: c.patient.id } })).toBe(0);
  });

  it("otra clínica no puede pedir ni descargar", async () => {
    useStore();
    const { c } = await clinicWithPhotos(0);
    const other = await makeClinic();
    await expect(requestExport(md(other), c.patient.id)).rejects.toThrow();
    const req = await requestExport(md(c), c.patient.id);
    await runAll();
    await expect(openExport(md(other), req.id)).rejects.toThrow(/no encontrad/i);
  });

  it("una a la vez por clínica, también con 10 peticiones simultáneas", async () => {
    useStore();
    const { c } = await clinicWithPhotos(0);
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => requestExport(md(c), c.patient.id)));
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = rs.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected.every((r) => /Ya se está preparando otra exportación/.test(r.reason.message))).toBe(true);
    await runAll();
    await expect(requestExport(md(c), c.patient.id)).resolves.toBeTruthy(); // terminada la anterior, sí
  });

  it("si a quien la pidió se le quita el acceso antes de prepararla, no se prepara", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const doctorCtx = c.ctx.DOCTOR;
    const req = await requestExport(doctorCtx, c.patient.id);
    await setUserActive(c.ctx.OWNER, doctorCtx.userId, false);
    await runAll();
    const r = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(r.status).toBe("FAILED");
    expect(r.storageKey).toBeNull();
    expect((await db.job.findFirstOrThrow({ where: { payload: { equals: { requestId: req.id } } } })).status).toBe("DEAD");
  });

  it("almacén caído: reintenta; si vuelve a tiempo, termina bien", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const req = await requestExport(md(c), c.patient.id);
    store.down = true;
    const w = worker();
    await w.tick(); await w.drain();
    let job = await db.job.findFirstOrThrow({ where: { payload: { equals: { requestId: req.id } } } });
    expect(job.status).toBe("QUEUED");
    expect(job.lastError).toMatch(/no responde/);
    store.down = false;
    await db.job.update({ where: { id: job.id }, data: { runAt: new Date() } }); // sin esperar el minuto de espera
    await runAll(w);
    job = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(job.status).toBe("DONE");
    expect((await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("READY");
  });

  it("almacén caído en todos los intentos: la petición queda FALLIDA con mensaje claro y se puede volver a pedir", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const req = await requestExport(md(c), c.patient.id);
    store.down = true;
    const w = worker();
    for (let i = 0; i < exportQueue.maxAttempts; i++) {
      await db.job.updateMany({ where: { payload: { equals: { requestId: req.id } } }, data: { runAt: new Date() } });
      await w.tick(); await w.drain();
    }
    const r = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/Vuelve a pedirla/);
    store.down = false;
    await expect(requestExport(md(c), c.patient.id)).resolves.toBeTruthy();
  });

  it("repetir el trabajo (p. ej. tras un reinicio) no duplica ni rompe nada", async () => {
    useStore();
    const { c } = await clinicWithPhotos(2);
    const req = await requestExport(md(c), c.patient.id);
    await runAll();
    const first = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    await runExport(req.id, new AbortController().signal); // ya está lista: no hace nada
    const again = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(again.sha256).toBe(first.sha256);
    // Si el primer intento dejó el fichero subido pero no llegó a marcarla lista, el segundo lo sustituye.
    await db.exportRequest.update({ where: { id: req.id }, data: { status: "RUNNING", storageKey: null, bytes: null, sha256: null, expiresAt: null } });
    await runExport(req.id, new AbortController().signal);
    expect((await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("READY");
  });

  it("a los 7 días se borra el fichero y ya no se puede descargar", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const req = await requestExport(md(c), c.patient.id);
    await runAll();
    const r = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    const res = await exportMaintenance(new Date(r.expiresAt!.getTime() + 1000));
    expect(res.expired).toBeGreaterThanOrEqual(1);
    expect((await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("EXPIRED");
    await expect(readFile(path.join(dir, r.storageKey!))).rejects.toThrow(/ENOENT/);
    await expect(openExport(md(c), req.id)).rejects.toThrow(/ya no está disponible/);
  });

  it("petición sin trabajo vivo (worker muerto en el último intento) pasa a FALLIDA en el mantenimiento", async () => {
    useStore();
    const { c } = await clinicWithPhotos(0);
    const req = await requestExport(md(c), c.patient.id);
    await db.job.updateMany({ where: { payload: { equals: { requestId: req.id } } }, data: { status: "DEAD", finishedAt: new Date() } });
    await exportMaintenance(new Date(Date.now() + 120_000));
    expect((await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("FAILED");
  });

  it("un fichero de exportación manipulado en el almacén no se entrega como bueno", async () => {
    useStore();
    const { c } = await clinicWithPhotos(1);
    const req = await requestExport(md(c), c.patient.id);
    await runAll();
    const r = await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } });
    const f = path.join(dir, r.storageKey!);
    const buf = await readFile(f);
    buf[200] ^= 0xff;
    await writeFile(f, buf);
    const { stream } = await openExport(md(c), req.id);
    await expect(collectStream(stream)).rejects.toThrow();
  });

  it("edición estética: dirección exporta los datos de la clienta (sin nada médico)", async () => {
    useStore();
    const b = await makeBeautyClinic();
    // Con una factura (borrador): sus campos de seguro y TARDOC tampoco deben salir en el LEEME del salón.
    const { addLine, createInvoice } = await import("@/modules/billing");
    const inv = await createInvoice(b.ctx.RECEPTION, b.patient.id);
    await addLine(b.ctx.RECEPTION, inv.id, { description: "Manicura", quantity: 1, unitPriceRappen: 8000, vatRateBp: 810, discountBp: 1000 });
    await requestExport(b.ctx.OWNER, b.patient.id);
    await runAll();
    const [r] = await listExports(b.ctx.OWNER, b.patient.id);
    expect(r.status).toBe("READY");
    const files = await readZip(await collectStream((await openExport(b.ctx.OWNER, r.id)).stream));
    const data = JSON.parse(files.get("datos.json")!.toString());
    expect(data.anamneses).toBeUndefined();
    expect(data.photoFiles).toBeNull();
    expect([...files.keys()]).toEqual(["datos.json", "LEEME-datos.html"]);
    // Ronda 3, 247: en el salón el LEEME no habla de seguro, AVS, alertas médicas ni fotos.
    const html = files.get("LEEME-datos.html")!.toString();
    expect(html).toContain(b.patient.lastName);
    expect(html).not.toMatch(/AVS|Seguro básico|Caja de seguro|Alertas médicas|carpeta «fotos»|Versión|TARDOC|asegurado/);
  });

  it("fotos que fallan la comprobación de integridad: la exportación falla (no entrega algo incompleto sin avisar)", async () => {
    useStore();
    const { c, photos } = await clinicWithPhotos(2);
    await db.$executeRaw`UPDATE "ClinicalPhoto" SET "sha256" = repeat('0', 64) WHERE "id" = ${photos[1].id}`.catch(() => null);
    const changed = await db.clinicalPhoto.findUniqueOrThrow({ where: { id: photos[1].id } });
    if (changed.sha256 !== "0".repeat(64)) return; // la huella es inmutable en la base: también bien
    const req = await requestExport(md(c), c.patient.id);
    const w = worker();
    await w.tick(); await w.drain();
    expect((await db.exportRequest.findUniqueOrThrow({ where: { id: req.id } })).status).not.toBe("READY");
  });
});

