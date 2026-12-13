// «En bloques» dentro de una pantalla (src/lib/blocks.ts).
import { describe, expect, it, vi } from "vitest";
import { redirect } from "next/navigation";
import { allOk, failed, load, simulatedFailure, valueOr } from "@/lib/blocks";

describe("carga por partes", () => {
  it("una parte que funciona devuelve su valor", async () => {
    const r = await load("citas", async () => [1, 2]);
    expect(r).toEqual({ ok: true, value: [1, 2] });
    expect(valueOr(r, [])).toEqual([1, 2]);
  });

  it("una parte que falla NO lanza: devuelve el fallo con referencia y lo registra sin el detalle a la pantalla", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await load("facturas", async () => { throw new Error("conexión perdida"); });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.section).toBe("facturas");
      expect(r.ref).toMatch(/^[0-9a-f]{8}$/);
      expect(JSON.stringify(r)).not.toContain("conexión perdida");
    }
    expect(spy.mock.calls[0][0]).toMatch(/«facturas» falló/);
    expect(valueOr(r, [] as number[])).toEqual([]);
    spy.mockRestore();
  });

  it("las redirecciones (p. ej. sesión caducada) no se tragan", async () => {
    await expect(load("citas", async () => redirect("/login"))).rejects.toThrow();
  });

  it("varias partes: una falla y las demás llegan", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [a, b, c] = await Promise.all([
      load("a", async () => 1),
      load("b", async () => { throw new Error("x"); }),
      load("c", async () => 3),
    ]);
    expect(allOk(a, c)).toBe(true);
    expect(allOk(a, b, c)).toBe(false);
    expect(failed(a, b, c).map((f) => f.section)).toEqual(["b"]);
    vi.restoreAllMocks();
  });
});

describe("fallos simulados (solo pruebas)", () => {
  it("sin CLINICSUITE_PERMITIR_FALLOS no se activan nunca, ni por variable ni por cookie", async () => {
    expect(await simulatedFailure("facturas", { CLINICSUITE_FALLOS: "facturas" }, "facturas")).toBe(false);
    expect(await simulatedFailure("facturas", { CLINICSUITE_PERMITIR_FALLOS: "true", CLINICSUITE_FALLOS: "facturas" })).toBe(false);
  });
  it("con permiso, por variable o por cookie, y solo la sección nombrada", async () => {
    const env = { CLINICSUITE_PERMITIR_FALLOS: "1" };
    expect(await simulatedFailure("facturas", { ...env, CLINICSUITE_FALLOS: "fotos, facturas" })).toBe(true);
    expect(await simulatedFailure("citas", { ...env, CLINICSUITE_FALLOS: "fotos,facturas" })).toBe(false);
    expect(await simulatedFailure("avisos clínicos", env, encodeURIComponent("avisos clínicos"))).toBe(true);
  });
});

describe("logs sin datos de pacientes (revisión PR 21, B1)", () => {
  const MARK = "Müller-Geheim";
  const logged = (spy: ReturnType<typeof vi.spyOn>) => JSON.stringify(spy.mock.calls);

  it("un error de validación de Prisma (cita la consulta con sus argumentos) no lleva el valor al log", async () => {
    const { db } = await import("@/lib/db");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await load("pacientes", () =>
      db.patient.findMany({ where: { lastName: { contains: MARK }, campoQueNoExiste: 1 } as never }));
    expect(r.ok).toBe(false);
    expect(logged(spy)).toMatch(/«pacientes» falló \(ref [0-9a-f]{8}\): PrismaClientValidationError/);
    expect(logged(spy)).not.toContain(MARK);
    spy.mockRestore();
  });

  it("un error de PostgreSQL que cita el valor tampoco: solo tipo y código", async () => {
    const { db } = await import("@/lib/db");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await load("fichas", () => db.$queryRaw`SELECT ${MARK}::int`);
    expect(logged(spy)).toMatch(/\[P2010\/22P02\]/);
    expect(logged(spy)).not.toContain(MARK);
    spy.mockRestore();
  });

  it("nuestros errores (escritos sin datos) sí conservan su mensaje", async () => {
    const { safeErrorSummary } = await import("@/lib/safe-error");
    const { BusinessError } = await import("@/lib/errors");
    expect(safeErrorSummary(new BusinessError("El lote está caducado"))).toBe("BusinessError: El lote está caducado");
    expect(safeErrorSummary(new Error(`Paciente ${MARK}`))).toBe("Error");
    expect(safeErrorSummary(Object.assign(new Error("x"), { name: `Raro ${MARK}` }))).toBe("Error");
    expect(safeErrorSummary(MARK)).not.toContain(MARK);
  });

  it("la cola tampoco guarda datos en Job.lastError si un manejador lanza un error de Prisma", async () => {
    const { db } = await import("@/lib/db");
    const { z } = await import("zod");
    const { defineQueue, enqueue, Worker } = await import("@/lib/jobs");
    const q = defineQueue({ name: `test.logs-${Date.now()}`, timeoutMs: 5000, maxAttempts: 1, backoffMs: () => 0, concurrency: 1,
      example: { n: 0 }, parse: (p: unknown) => z.object({ n: z.number() }).parse(p) });
    const logs: string[] = [];
    const w = new Worker({ log: (m) => logs.push(m) }).register(q, async () => {
      await db.patient.findMany({ where: { lastName: { contains: MARK }, campoQueNoExiste: 1 } as never });
    });
    await enqueue(q, { n: 1 });
    await w.tick(); await w.drain();
    const j = await db.job.findFirstOrThrow({ where: { queue: q.name } });
    expect(j.status).toBe("DEAD");
    expect(j.lastError).toMatch(/^PrismaClientValidationError/);
    expect(`${j.lastError} ${logs.join(" ")}`).not.toContain(MARK);
  });
});

describe("interruptor de fallos imposible en un servidor (revisión PR 21, B2)", () => {
  it("encendido en produccion o staging: la app no arranca; en pruebas o sin entorno, sí", async () => {
    const { assertFaultSwitchSafe, faultInjectionAllowed } = await import("@/lib/fault-switch");
    for (const stage of ["produccion", "staging", "otro"]) {
      expect(() => assertFaultSwitchSafe({ CLINICSUITE_PERMITIR_FALLOS: "1", CLINICSUITE_ENTORNO: stage })).toThrow(/No arranco/);
      expect(faultInjectionAllowed({ CLINICSUITE_PERMITIR_FALLOS: "1", CLINICSUITE_ENTORNO: stage })).toBe(false);
    }
    expect(() => assertFaultSwitchSafe({ CLINICSUITE_PERMITIR_FALLOS: "0", CLINICSUITE_ENTORNO: "produccion" })).not.toThrow();
    expect(() => assertFaultSwitchSafe({ CLINICSUITE_PERMITIR_FALLOS: "1" })).not.toThrow();
    expect(() => assertFaultSwitchSafe({ CLINICSUITE_PERMITIR_FALLOS: "1", CLINICSUITE_ENTORNO: "pruebas" })).not.toThrow();
    expect(faultInjectionAllowed({ CLINICSUITE_PERMITIR_FALLOS: "1", CLINICSUITE_ENTORNO: "pruebas" })).toBe(true);
  });

  it("aunque se cambie el entorno en caliente, en un servidor no se simula ningún fallo", async () => {
    expect(await simulatedFailure("facturas", { CLINICSUITE_PERMITIR_FALLOS: "1", CLINICSUITE_ENTORNO: "produccion", CLINICSUITE_FALLOS: "facturas" }, "facturas")).toBe(false);
  });

  it("una cookie mal formada no hace fallar la página", async () => {
    await expect(simulatedFailure("facturas", { CLINICSUITE_PERMITIR_FALLOS: "1" }, "%E0%A4%A,facturas")).resolves.toBe(true);
  });
});

describe("cierre seguro de la ficha (revisión clínica PR 21, A1)", () => {
  it("una versión antigua de anamnesis ilegible: los avisos cargan, pero NO se ofrece registrar la inyección", async () => {
    const { db } = await import("@/lib/db");
    const { addAnamnesis, clinicalWarnings, listAnamneses } = await import("@/modules/patients");
    const { injectionBlockers } = await import("@/app/(app)/pacientes/[id]/gates");
    const { makeClinic } = await import("./helpers");
    const c = await makeClinic();
    const doc = c.ctx.DOCTOR;
    const v1 = await addAnamnesis(doc, c.patient.id, { alergias: "Látex", observaciones: "Reacción vasovagal en 2025" }, 0);
    await addAnamnesis(doc, c.patient.id, { alergias: "Látex" }, 1);
    // Dato dañado (clave mal rotada, disco…): la versión 1 ya no se puede descifrar.
    await db.$executeRawUnsafe(`ALTER TABLE "Anamnesis" DISABLE TRIGGER USER`);
    try {
      await db.anamnesis.update({ where: { id: v1.id }, data: { data: "v1:corrupto" } });
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "Anamnesis" ENABLE TRIGGER USER`);
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = <T,>(value: T) => ({ ok: true as const, value });
    const anamneses = await load("anamnesis", () => listAnamneses(doc, c.patient.id));
    const warnings = await load("avisos clínicos", async () => (await clinicalWarnings(doc, c.patient.id)).items);
    spy.mockRestore();
    expect(anamneses.ok).toBe(false);
    expect(warnings.ok).toBe(true); // la situación peligrosa: los avisos se ven, la anamnesis completa no
    const blockers = injectionBlockers({ record: ok(null), warnings, anamneses, validConsents: ok([]), lots: ok([]), doctors: ok([]) });
    expect(blockers.map((b) => b.section)).toEqual(["anamnesis"]);
  });
});
