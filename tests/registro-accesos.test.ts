// Registro de accesos legible y con filtros (ronda de 117 pruebas, 107 y 115) y retirada de lote en CSV (87).
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { listAudit, AUDIT_PAGE_SIZE } from "@/lib/audit";
import { AUDIT_GROUPS, AUDIT_LABEL } from "@/lib/audit-labels";
import { csvCell, toCsv, RECALL_CSV_HEADER } from "@/lib/csv";
import { zurichDayStart } from "@/lib/format";
import { recordInjection } from "@/modules/clinical";
import { lotRecall } from "@/modules/inventory";
import { patientNames } from "@/modules/patients";
import { makeClinic, signTreatmentConsent } from "./helpers";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
}

describe("registro de accesos", () => {
  it("cada acción que la aplicación registra tiene su texto legible", () => {
    const src = files(path.resolve(__dirname, "../src")).map((f) => readFileSync(f, "utf8")).join("\n");
    const used = new Set([...src.matchAll(/audit(?:System)?\(\s*[a-zA-Z.]+,\s*(?:opts\.export \? )?"([a-z_]+\.[a-z_]+)"/g)].map((m) => m[1]));
    for (const m of src.matchAll(/"([a-z_]+\.[a-z_]+)" : "([a-z_]+\.[a-z_]+)"/g)) { used.add(m[1]); used.add(m[2]); }
    expect(used.size).toBeGreaterThan(40);
    expect([...used].filter((a) => !AUDIT_LABEL[a])).toEqual([]);
  });

  it("cada tipo de acción se puede elegir en el filtro «Acción» (ronda 2, escenario 237)", () => {
    const prefixes = new Set(Object.keys(AUDIT_LABEL).map((a) => a.split(".")[0]));
    expect([...prefixes].filter((p) => !AUDIT_GROUPS[p])).toEqual([]);
  });

  it("filtra por día (hora de Zúrich), persona y tipo; pagina hacia atrás sin saltarse filas", async () => {
    const c = await makeClinic();
    const at = (iso: string) => new Date(iso);
    const rows = [
      { action: "patient.view", userId: c.users.DOCTOR.id, createdAt: at("2026-11-30T22:59:00Z") }, // 23:59 del 30/11 en Zúrich
      { action: "patient.view", userId: c.users.DOCTOR.id, createdAt: at("2026-11-30T23:00:00Z") }, // 00:00 del 1/12
      { action: "invoice.view", userId: c.users.RECEPTION.id, createdAt: at("2026-12-01T10:00:00Z") },
      { action: "patient.update", userId: c.users.RECEPTION.id, createdAt: at("2026-12-02T10:00:00Z") },
    ];
    for (const r of rows) await db.auditLog.create({ data: { clinicId: c.clinic.id, entity: "Patient", entityId: c.patient.id, ...r } });
    const day1 = { from: zurichDayStart("2026-12-01"), to: zurichDayStart("2026-12-02") };
    expect((await listAudit(c.ctx.OWNER, day1)).logs.map((l) => l.action).sort()).toEqual(["invoice.view", "patient.view"]);
    expect((await listAudit(c.ctx.OWNER, { ...day1, userId: c.users.RECEPTION.id })).logs.map((l) => l.action)).toEqual(["invoice.view"]);
    expect((await listAudit(c.ctx.OWNER, { action: "patient.", userId: c.users.RECEPTION.id })).logs.map((l) => l.action)).toEqual(["patient.update"]);

    // 250 filas: tres páginas, ninguna repetida ni perdida.
    await db.auditLog.createMany({ data: Array.from({ length: 250 }, (_, i) => ({ clinicId: c.clinic.id, action: "agenda.view", entity: "Agenda", entityId: String(i), userId: c.users.NURSE.id })) });
    const seen: string[] = [];
    let before: bigint | null = null;
    for (let i = 0; i < 5; i++) {
      const page = await listAudit(c.ctx.OWNER, { userId: c.users.NURSE.id, before });
      expect(page.logs.length).toBeLessThanOrEqual(AUDIT_PAGE_SIZE);
      seen.push(...page.logs.map((l) => l.entityId!));
      if (!page.next) break;
      before = page.next;
    }
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    // Solo quien puede ver el registro; y consultarlo queda registrado con sus filtros.
    await expect(listAudit(c.ctx.RECEPTION)).rejects.toThrow();
    const self = await db.auditLog.findFirstOrThrow({ where: { clinicId: c.clinic.id, action: "audit.view" }, orderBy: { id: "desc" } });
    expect(self.detail).toMatchObject({ userId: c.users.NURSE.id });
  });

  it("nombres de las fichas: solo de la propia clínica", async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    const names = await patientNames(a.ctx.OWNER, [a.patient.id, b.patient.id]);
    expect(names.get(a.patient.id)).toBe("Meier, Laura");
    expect(names.has(b.patient.id)).toBe(false);
  });
});

describe("retirada de lote en CSV", () => {
  it("las celdas no se convierten en fórmulas de Excel y respetan «;» y comillas", () => {
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell("+41 79 123 45 67")).toBe("'+41 79 123 45 67");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("Meier; Laura")).toBe(`"Meier; Laura"`);
    expect(csvCell(null)).toBe("");
    // Minimización (art. 6 nLPD, revisión PR 35): para avisar basta el contacto; ni zona ni dosis.
    expect(RECALL_CSV_HEADER).toEqual(["Fecha de la inyección", "Estado", "Apellidos", "Nombre", "Teléfono", "Email", "Profesional"]);
    expect(RECALL_CSV_HEADER.join(" ")).not.toMatch(/zona|dosis|cantidad/i);
    const csv = toCsv(["a", "b"], [["1", "2"]]);
    expect(csv.startsWith("﻿a;b\r\n1;2")).toBe(true);
  });

  it("descargarla queda en el registro como exportación", async () => {
    const c = await makeClinic();
    await signTreatmentConsent(c, new Date(Date.now() - 86400_000));
    await recordInjection(c.ctx.DOCTOR, { patientId: c.patient.id, lotId: c.lot.id, zone: "glabela", quantity: 4, warningsReviewed: true });
    const r = await lotRecall(c.ctx.DOCTOR, c.lot.id, { export: true });
    expect(r.injections).toHaveLength(1);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "lot.recall_export", entityId: c.lot.id } });
    expect(log.detail).toMatchObject({ patients: 1 });
    await expect(lotRecall(c.ctx.RECEPTION, c.lot.id, { export: true })).rejects.toThrow();
  });
});
