// Búsqueda de fichas entre miles (ronda de 117 pruebas: 21, 22, 23, 108, 109).
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { assertPatient, searchPatients, PATIENT_PAGE_SIZE } from "@/modules/patients";
import { makeClinic } from "./helpers";

let c: Awaited<ReturnType<typeof makeClinic>>;
const MANY = 130;

beforeAll(async () => {
  c = await makeClinic(); // trae a «Laura Meier»
  await db.$executeRaw`
    INSERT INTO "Patient" ("id", "clinicId", "firstName", "lastName", "updatedAt")
    SELECT 'bm-' || ${c.clinic.id} || '-' || g, ${c.clinic.id}, 'Nombre' || lpad(g::text, 4, '0'), 'Meier', now()
    FROM generate_series(1, ${MANY}) g`;
  await db.patient.createMany({
    data: [
      { clinicId: c.clinic.id, firstName: "Jürg", lastName: "Müller", phone: "+41 79 123 45 67", email: "jurg.mueller@example.ch" },
      { clinicId: c.clinic.id, firstName: "Anna", lastName: "Muller" },
      { clinicId: c.clinic.id, firstName: "Zoë", lastName: "100%_Natural" },
      { clinicId: c.clinic.id, firstName: "maría", lastName: "zúñiga" },
    ],
  });
});

describe("buscar fichas", () => {
  it("con miles de coincidencias NO se corta en silencio: total, página y se puede seguir", async () => {
    const p1 = await searchPatients(c.ctx.RECEPTION, "Meier");
    expect(p1.total).toBe(MANY + 1);
    expect(p1.rows).toHaveLength(PATIENT_PAGE_SIZE);
    const last = await searchPatients(c.ctx.RECEPTION, "Meier", { page: Math.ceil((MANY + 1) / PATIENT_PAGE_SIZE) });
    expect(last.rows.length).toBe((MANY + 1) % PATIENT_PAGE_SIZE || PATIENT_PAGE_SIZE);
    // Todas las páginas juntas = todas las fichas, sin repetidas.
    const ids = new Set<string>();
    for (let page = 1; page <= Math.ceil(p1.total / PATIENT_PAGE_SIZE); page++) {
      for (const r of (await searchPatients(c.ctx.RECEPTION, "Meier", { page })).rows) ids.add(r.id);
    }
    expect(ids.size).toBe(MANY + 1);
    expect(ids.has(c.patient.id)).toBe(true);
  });

  it("por nombre completo, en cualquier orden", async () => {
    for (const q of ["Laura Meier", "meier laura", "  LAURA   meier "]) {
      const r = await searchPatients(c.ctx.RECEPTION, q);
      expect(r.rows.map((p) => p.id), q).toEqual([c.patient.id]);
    }
  });

  it("sin acentos ni diéresis, en los dos sentidos", async () => {
    const names = async (q: string) => (await searchPatients(c.ctx.RECEPTION, q)).rows.map((p) => `${p.firstName} ${p.lastName}`).sort();
    expect(await names("Muller")).toEqual(["Anna Muller", "Jürg Müller"]);
    expect(await names("müller")).toEqual(["Anna Muller", "Jürg Müller"]);
    expect(await names("jurg")).toEqual(["Jürg Müller"]);
    expect(await names("Zuniga")).toEqual(["maría zúñiga"]);
  });

  it("por teléfono, como se escriba (nacional o internacional, con espacios o barras)", async () => {
    for (const q of ["079 123 45 67", "+41 79 123 45 67", "0041791234567", "079/123.45.67", "123 45", "079 123", "079123", "+41 79"]) {
      const r = await searchPatients(c.ctx.RECEPTION, q);
      expect(r.rows.map((p) => p.lastName), q).toEqual(["Müller"]);
    }
  });

  it("por email", async () => {
    expect((await searchPatients(c.ctx.RECEPTION, "mueller@example")).rows.map((p) => p.firstName)).toEqual(["Jürg"]);
  });

  it("«%» y «_» son texto, no comodines", async () => {
    expect((await searchPatients(c.ctx.RECEPTION, "%")).rows.map((p) => p.firstName)).toEqual(["Zoë"]);
    expect((await searchPatients(c.ctx.RECEPTION, "_")).rows.map((p) => p.firstName)).toEqual(["Zoë"]);
    expect((await searchPatients(c.ctx.RECEPTION, "\\")).total).toBe(0);
  });

  it("solo fichas de la propia clínica", async () => {
    const other = await makeClinic();
    const r = await searchPatients(other.ctx.RECEPTION, "Meier");
    expect(r.rows.map((p) => p.id)).toEqual([other.patient.id]);
  });

  it("el registro de lecturas guarda qué fichas se vieron, nunca lo que se buscó", async () => {
    await searchPatients(c.ctx.RECEPTION, "Laura Meier");
    const log = await db.auditLog.findFirstOrThrow({ where: { clinicId: c.clinic.id, action: "patient.list" }, orderBy: { id: "desc" } });
    expect(JSON.stringify(log.detail)).not.toMatch(/Laura|Meier/);
    expect(log.detail).toMatchObject({ search: true, total: 1, patientIds: [c.patient.id] });
  });

  it("página fuera de rango o tamaño absurdo no rompen nada", async () => {
    expect((await searchPatients(c.ctx.RECEPTION, "Meier", { page: 9999 })).rows).toEqual([]);
    expect((await searchPatients(c.ctx.RECEPTION, "Meier", { page: -3, pageSize: 1e9 })).rows.length).toBeLessThanOrEqual(100);
  });

  it("formulario sin ficha elegida: mensaje claro, no «no encontrado»", async () => {
    await expect(assertPatient(c.ctx.RECEPTION, "")).rejects.toThrow(/Elige una ficha/);
  });
});

describe("volumen", () => {
  it("con 20 000 fichas, buscar por nombre, por nombre completo y por teléfono sigue siendo rápido", async () => {
    const v = await makeClinic();
    await db.$executeRaw`
      INSERT INTO "Patient" ("id", "clinicId", "firstName", "lastName", "phone", "updatedAt")
      SELECT 'vol-' || ${v.clinic.id} || '-' || g, ${v.clinic.id},
             (ARRAY['Anna','Laura','Jürg','Sophie','Marco','Lea'])[1 + g % 6] || g,
             (ARRAY['Meier','Müller','Keller','Brunner','Zürcher','Weber'])[1 + (g / 6) % 6],
             '+41 79 ' || lpad((g * 7919 % 10000000)::text, 7, '0'), now()
      FROM generate_series(1, 20000) g`;
    await db.$executeRawUnsafe(`ANALYZE "Patient"`);
    for (const q of ["Muller", "laura1234 meier", "079 000 79 19", "zurcher"]) {
      const t0 = performance.now();
      const r = await searchPatients(v.ctx.RECEPTION, q);
      const ms = performance.now() - t0;
      expect(r.rows.length, q).toBeGreaterThan(0);
      expect(ms, `${q}: ${ms.toFixed(0)} ms`).toBeLessThan(1500);
    }
    const all = await searchPatients(v.ctx.RECEPTION, "");
    expect(all.total).toBe(20001);
    expect(all.rows).toHaveLength(PATIENT_PAGE_SIZE);
  }, 60_000);
});
