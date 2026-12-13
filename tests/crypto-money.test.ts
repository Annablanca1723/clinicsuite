import { describe, expect, it } from "vitest";
import { decrypt, encrypt } from "@/lib/crypto";
import { invoiceTotals, roundTo5 } from "@/lib/money";
import { can } from "@/lib/rbac";

describe("cifrado clínico", () => {
  it("cifra y descifra, con IV distinto cada vez", () => {
    const a = encrypt("Alergia a la lidocaína");
    const b = encrypt("Alergia a la lidocaína");
    expect(a).not.toEqual(b);
    expect(a).not.toContain("lidocaína");
    expect(decrypt(a)).toBe("Alergia a la lidocaína");
  });
  it("detecta datos manipulados", () => {
    const parts = encrypt("secreto").split(":");
    parts[3] = Buffer.from("otra cosa").toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
});

describe("importes e IVA", () => {
  it("redondea a 5 céntimos", () => {
    expect(roundTo5(1002)).toBe(1000);
    expect(roundTo5(1003)).toBe(1005);
  });
  it("separa líneas con IVA 8,1 % y exentas", () => {
    const t = invoiceTotals([
      { quantity: 1, unitPriceRappen: 45000, vatRateBp: 810 }, // tratamiento estético
      { quantity: 1, unitPriceRappen: 9000, vatRateBp: 0 }, // acto médico exento
    ]);
    expect(t.subtotal).toBe(54000);
    expect(t.vat).toBe(3645);
    expect(t.total).toBe(57645);
    expect(t.vatBreakdown).toEqual([
      { rateBp: 0, netRappen: 9000, vatRappen: 0 },
      { rateBp: 810, netRappen: 45000, vatRappen: 3645 },
    ]);
  });
});

describe("permisos", () => {
  it("recepción no ve historia clínica; esteticista no ve caja", () => {
    expect(can({ role: "RECEPTION", edition: "MEDICAL" }, "clinical.view")).toBe(false);
    expect(can({ role: "RECEPTION", edition: "MEDICAL" }, "billing.edit")).toBe(true);
    expect(can({ role: "THERAPIST", edition: "MEDICAL" }, "billing.view")).toBe(false);
    expect(can({ role: "NURSE", edition: "MEDICAL" }, "clinical.sign")).toBe(false);
    expect(can({ role: "DOCTOR", edition: "MEDICAL", physician: true }, "clinical.sign")).toBe(true);
    // Médico con el GLN aún sin comprobar en MedReg: sin datos de salud (revisión PR 28, G1).
    expect(can({ role: "DOCTOR", edition: "MEDICAL" }, "clinical.view")).toBe(false);
    expect(can({ role: "DOCTOR", edition: "MEDICAL" }, "agenda.view")).toBe(true);
  });
});
