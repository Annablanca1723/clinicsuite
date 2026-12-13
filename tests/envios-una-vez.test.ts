import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("server-only", () => ({}));
import { runOnce } from "@/lib/actions";
import { db } from "@/lib/db";
import { createPatient, listPatients } from "@/modules/patients";
import { BusinessError } from "@/lib/errors";
import { makeClinic } from "./helpers";

/** Ejecuta una acción de servidor y devuelve adónde redirige (redirect() lanza un error con la URL). */
async function target(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2];
    throw e;
  }
  throw new Error("no redirigió");
}

const formWith = (token?: string) => {
  const f = new FormData();
  if (token) f.set("_once", token);
  return f;
};

describe("2ª ronda N2: un envío repetido no crea dos veces", () => {
  it("doble clic al crear una ficha: una sola paciente, y los dos van a la misma ficha", async () => {
    const c = await makeClinic();
    const token = randomUUID();
    const action = () => runOnce(formWith(token), c.ctx.RECEPTION, "/pacientes",
      () => createPatient(c.ctx.RECEPTION, { firstName: "Carla", lastName: "Rüegg" }), (p) => `/pacientes/${p.id}`);
    const [a, b] = await Promise.all([target(action()), target(action())]);
    expect(a).toBe(b);
    expect((await listPatients(c.ctx.RECEPTION, "Rüegg")).length).toBe(1);
    // Un envío nuevo (otra clave) sí crea otra, si se confirma que es otra persona con el mismo nombre.
    await target(runOnce(formWith(randomUUID()), c.ctx.RECEPTION, "/pacientes", () => createPatient(c.ctx.RECEPTION, { firstName: "Carla", lastName: "Rüegg" }, { allowDuplicate: true })));
    expect((await listPatients(c.ctx.RECEPTION, "Rüegg")).length).toBe(2);
  });

  it("si falla, el mismo envío se puede repetir; la clave es de cada usuario", async () => {
    const c = await makeClinic();
    const token = randomUUID();
    let calls = 0;
    const failing = () => { calls++; throw new BusinessError("Falta el nombre"); };
    expect(await target(runOnce(formWith(token), c.ctx.RECEPTION, "/x", async () => failing()))).toMatch(/error=Falta/);
    expect(await target(runOnce(formWith(token), c.ctx.RECEPTION, "/x", async () => failing()))).toMatch(/error=Falta/);
    expect(calls).toBe(2);
    // La misma clave de otra persona no choca con la suya.
    let other = 0;
    await target(runOnce(formWith(token), c.ctx.NURSE, "/x", async () => { other++; }));
    await target(runOnce(formWith(token), c.ctx.RECEPTION, "/x", async () => { other++; }));
    expect(other).toBe(2);
  });

  it("sin clave (sin JavaScript) funciona como siempre; las claves viejas se borran", async () => {
    const c = await makeClinic();
    let n = 0;
    await target(runOnce(formWith(), c.ctx.RECEPTION, "/x", async () => { n++; }));
    await target(runOnce(formWith(), c.ctx.RECEPTION, "/x", async () => { n++; }));
    expect(n).toBe(2);
    await db.formSubmission.create({ data: { key: `old:${randomUUID()}`, userId: "x", createdAt: new Date(Date.now() - 2 * 86_400_000) } });
    await target(runOnce(formWith(randomUUID()), c.ctx.RECEPTION, "/x", async () => undefined));
    expect(await db.formSubmission.count({ where: { createdAt: { lt: new Date(Date.now() - 86_400_000) } } })).toBe(0);
  });
});
