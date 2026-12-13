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
