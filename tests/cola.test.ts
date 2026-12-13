// Cola de trabajos (src/lib/jobs.ts): lo que pasa cuando las cosas fallan.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { claim, complete, defineQueue, enqueue, PermanentJobError, Worker, type QueueSpec } from "@/lib/jobs";
import { makeClinic } from "./helpers";

const payload = z.object({ n: z.number() });
function queue(over: Partial<QueueSpec<{ n: number }>> = {}) {
  return defineQueue({
    name: `prueba.${randomUUID().slice(0, 8)}`,
    timeoutMs: 5_000,
    maxAttempts: 3,
    backoffMs: () => 0,
    concurrency: 5,
    parse: (p: unknown) => payload.parse(p),
    example: { n: 0 },
    ...over,
  });
}
const quiet = () => {};
const jobsOf = (q: { name: string }) => db.job.findMany({ where: { queue: q.name }, orderBy: { createdAt: "asc" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ejecuta vueltas hasta que no quede nada pendiente (o se agote el tiempo). */
async function runUntilIdle(workers: Worker[], q: { name: string }, maxMs = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    await Promise.all(workers.map((w) => w.tick()));
    await Promise.all(workers.map((w) => w.drain()));
    const open = await db.job.count({ where: { queue: q.name, status: { in: ["QUEUED", "RUNNING"] } } });
    if (!open) return;
    await sleep(20);
  }
  throw new Error("La cola no terminó a tiempo");
}

describe("cola de trabajos", () => {
  it("encola y ejecuta una vez; queda DONE", async () => {
    const q = queue();
    const seen: number[] = [];
    const w = new Worker({ log: quiet }).register(q, async (p) => { seen.push(p.n); });
    await enqueue(q, { n: 1 });
    await runUntilIdle([w], q);
    expect(seen).toEqual([1]);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DONE");
    expect(j.attempts).toBe(1);
    expect(j.finishedAt).not.toBeNull();
  });

  it("datos con forma incorrecta no se pueden encolar", async () => {
    const q = queue();
    await expect(enqueue(q, { n: "uno" } as never)).rejects.toThrow();
    await expect(enqueue(q, {} as never)).rejects.toThrow();
    expect(await jobsOf(q)).toHaveLength(0);
  });

  it("si la transacción del cambio se deshace, el trabajo tampoco existe (salida transaccional)", async () => {
    const q = queue();
    await expect(db.$transaction(async (tx) => {
      await enqueue(q, { n: 1 }, {}, tx);
      throw new Error("falla el cambio");
    })).rejects.toThrow("falla el cambio");
    expect(await jobsOf(q)).toHaveLength(0);
    await db.$transaction(async (tx) => { await enqueue(q, { n: 2 }, {}, tx); });
    expect(await jobsOf(q)).toHaveLength(1);
  });

  it("dedupeKey: mientras está pendiente no se duplica, ni con 20 a la vez; terminado, se puede volver a encolar", async () => {
    const q = queue();
    const ids = await Promise.all(Array.from({ length: 20 }, () => enqueue(q, { n: 1 }, { dedupeKey: "misma" })));
    expect(ids.filter(Boolean)).toHaveLength(1);
    const w = new Worker({ log: quiet }).register(q, async () => {});
    await runUntilIdle([w], q);
    expect(await enqueue(q, { n: 1 }, { dedupeKey: "misma" })).not.toBeNull();
  });

  it("reintenta con espera creciente y termina bien", async () => {
    const waits: number[] = [];
    const q = queue({ maxAttempts: 5, backoffMs: (a) => { waits.push(a); return 0; } });
    let calls = 0;
    const w = new Worker({ log: quiet }).register(q, async () => { if (++calls < 3) throw new Error(`fallo ${calls}`); });
    await enqueue(q, { n: 1 });
    await runUntilIdle([w], q);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DONE");
    expect(j.attempts).toBe(3);
    expect(j.lastError).toBeNull();
    expect(waits).toEqual([1, 2]);
  });

  it("la espera se respeta: no se reintenta antes de tiempo", async () => {
    const q = queue({ backoffMs: () => 60_000 });
    let calls = 0;
    const w = new Worker({ log: quiet }).register(q, async () => { calls++; throw new Error("x"); });
    await enqueue(q, { n: 1 });
    for (let i = 0; i < 5; i++) { await w.tick(); await w.drain(); }
    expect(calls).toBe(1);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("QUEUED");
    expect(j.runAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("agotados los intentos queda DEAD (visible, no se pierde) y avisa una sola vez", async () => {
    const q = queue({ maxAttempts: 3 });
    const dead: string[] = [];
    const w = new Worker({ log: quiet }).register(q, async () => { throw new BusinessError("siempre falla"); }, async (_p, info) => { dead.push(info.error); });
    await enqueue(q, { n: 1 });
    await runUntilIdle([w], q);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DEAD");
    expect(j.attempts).toBe(3);
    expect(j.lastError).toMatch(/siempre falla/); // nuestros errores conservan el mensaje; los ajenos, solo tipo y código
    expect(dead).toHaveLength(1);
  });

  it("un fallo permanente no se reintenta", async () => {
    const q = queue({ maxAttempts: 5 });
    let calls = 0;
    const w = new Worker({ log: quiet }).register(q, async () => { calls++; throw new PermanentJobError("sin permiso"); });
    await enqueue(q, { n: 1 });
    await runUntilIdle([w], q);
    expect(calls).toBe(1);
    expect((await jobsOf(q))[0].status).toBe("DEAD");
  });

  it("datos corruptos en la base: DEAD sin reintentos (no se ejecuta el manejador)", async () => {
    const q = queue({ maxAttempts: 5 });
    let calls = 0;
    const w = new Worker({ log: quiet }).register(q, async () => { calls++; });
    await db.job.create({ data: { queue: q.name, payload: { n: "corrupto" } } });
    await runUntilIdle([w], q);
    expect(calls).toBe(0);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DEAD");
    expect(j.attempts).toBe(1);
  });

  it("tiempo máximo: el trabajo se aborta por la señal, se espera a que pare y cuenta como fallo", async () => {
    const q = queue({ timeoutMs: 300, maxAttempts: 1 });
    let aborted = false;
    const w = new Worker({ log: quiet }).register(q, (_p, { signal }) => new Promise<void>((_res, rej) => {
      signal.addEventListener("abort", () => { aborted = true; rej(signal.reason); });
    }));
    await enqueue(q, { n: 1 });
    const t0 = Date.now();
    await runUntilIdle([w], q);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(aborted).toBe(true);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DEAD");
    expect(j.lastError).toMatch(/Tiempo máximo/);
  });

  it("zombi (revisión B1): un manejador que ignora la señal NUNCA corre dos veces a la vez ni se suelta antes de parar", async () => {
    const clinic = await makeClinic();
    const q = queue({ timeoutMs: 200, maxAttempts: 3, concurrency: 1, perClinic: 1 });
    let active = 0, maxActive = 0, runs = 0;
    const zombies: string[] = [];
    const statusWhileZombie: string[] = [];
    // El mismo manejador en los dos workers: cualquiera de los dos puede tomar el trabajo primero.
    const handler = async () => {
      runs++; active++; maxActive = Math.max(maxActive, active);
      await sleep(700); // ignora la señal (como un await sin signal)
      if (zombies.length) statusWhileZombie.push((await db.job.findFirstOrThrow({ where: { queue: q.name } })).status);
      active--;
    };
    const w = new Worker({ log: quiet, stopGraceMs: 100, onZombie: (id) => { zombies.push(id); } }).register(q, handler);
    // Un segundo worker intentando a la vez (otro proceso): tampoco puede tomarlo mientras el zombi vive.
    const w2 = new Worker({ log: quiet, stopGraceMs: 100, onZombie: (id) => { zombies.push(id); } }).register(q, handler);
    await enqueue(q, { n: 1 }, { clinicId: clinic.clinic.id });
    for (let i = 0; i < 12; i++) { await Promise.all([w.tick(), w2.tick()]); await sleep(100); }
    await w.drain(); await w2.drain();
    expect(runs).toBeGreaterThanOrEqual(1);
    expect(maxActive).toBe(1);
    expect(zombies.length).toBeGreaterThanOrEqual(1);
    // Mientras el zombi seguía vivo, el trabajo seguía a su nombre (RUNNING), no en la cola.
    expect(statusWhileZombie[0]).toBe("RUNNING");
  });

  it("worker que muere a mitad: al vencer su plazo, otro lo retoma y lo termina", async () => {
    const q = queue({ maxAttempts: 3 });
    await enqueue(q, { n: 7 });
    const muerto = await claim(q, "worker-muerto");
    expect(muerto).not.toBeNull();
    // Nadie lo termina. Simulamos que pasa el plazo.
    await db.job.update({ where: { id: muerto!.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const seen: number[] = [];
    const w = new Worker({ log: quiet }).register(q, async (p) => { seen.push(p.n); });
    await runUntilIdle([w], q);
    expect(seen).toEqual([7]);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("DONE");
    expect(j.attempts).toBe(2);
    // El worker «muerto» despierta tarde: no puede pisar el resultado.
    expect(await complete(j.id, "worker-muerto")).toBe(false);
  });

  it("worker que muere en el último intento: queda DEAD al vencer el plazo", async () => {
    const q = queue({ maxAttempts: 1 });
    await enqueue(q, { n: 1 });
    const c = await claim(q, "worker-muerto");
    await db.job.update({ where: { id: c!.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    expect(await claim(q, "otro")).toBeNull();
    expect((await jobsOf(q))[0].status).toBe("DEAD");
  });

  it("límite total exacto con dos workers a la vez", async () => {
    const q = queue({ concurrency: 3 });
    let now = 0, max = 0;
    const handler = async () => { now++; max = Math.max(max, now); await sleep(40); now--; };
    const a = new Worker({ log: quiet }).register(q, handler);
    const b = new Worker({ log: quiet }).register(q, handler);
    await Promise.all(Array.from({ length: 20 }, (_, i) => enqueue(q, { n: i })));
    await runUntilIdle([a, b], q, 20_000);
    expect(max).toBeLessThanOrEqual(3);
    expect(max).toBeGreaterThanOrEqual(2);
    expect(await db.job.count({ where: { queue: q.name, status: "DONE" } })).toBe(20);
  });

  it("límite por clínica: nunca dos de la misma clínica a la vez", async () => {
    const q = queue({ concurrency: 4, perClinic: 1 });
    const [ca, cb] = [await makeClinic(), await makeClinic()];
    const running = new Map<string, number>();
    let violated = false;
    const handler = async (p: { n: number }) => {
      const c = p.n % 2 ? ca.clinic.id : cb.clinic.id;
      running.set(c, (running.get(c) ?? 0) + 1);
      if (running.get(c)! > 1) violated = true;
      await sleep(30);
      running.set(c, running.get(c)! - 1);
    };
    const a = new Worker({ log: quiet }).register(q, handler);
    const b = new Worker({ log: quiet }).register(q, handler);
    await Promise.all(Array.from({ length: 12 }, (_, i) => enqueue(q, { n: i }, { clinicId: i % 2 ? ca.clinic.id : cb.clinic.id })));
    await runUntilIdle([a, b], q, 20_000);
    expect(violated).toBe(false);
    expect(await db.job.count({ where: { queue: q.name, status: "DONE" } })).toBe(12);
  });

  it("un trabajo que falla no bloquea a los demás", async () => {
    const q = queue({ maxAttempts: 1 });
    const ok: number[] = [];
    const w = new Worker({ log: quiet }).register(q, async (p) => { if (p.n === 0) throw new Error("malo"); ok.push(p.n); });
    for (let i = 0; i < 6; i++) await enqueue(q, { n: i });
    await runUntilIdle([w], q);
    expect(ok.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("parada ordenada (M1): lo que se detiene con la señal vuelve a la cola SIN gastar intento", async () => {
    const q = queue({ timeoutMs: 20 * 60_000, maxAttempts: 3 });
    const w = new Worker({ log: quiet }).register(q, (_p, { signal }) => new Promise<void>((_r, rej) => signal.addEventListener("abort", () => rej(signal.reason))));
    await enqueue(q, { n: 1 });
    await w.tick();
    await w.stop(200);
    const [j] = await jobsOf(q);
    expect(j.status).toBe("QUEUED");
    expect(j.attempts).toBe(0);
    expect(j.lockedBy).toBeNull();
  });

  it("parada ordenada: espera al trabajo en marcha y no toma más", async () => {
    const q = queue({ concurrency: 1 });
    const done: number[] = [];
    const w = new Worker({ log: quiet, pollMs: 10 }).register(q, async (p) => { await sleep(150); done.push(p.n); });
    await enqueue(q, { n: 1 });
    await enqueue(q, { n: 2 });
    const loop = w.run();
    await sleep(50);
    await w.stop(5_000);
    await loop;
    expect(done).toEqual([1]);
    const rest = await db.job.findMany({ where: { queue: q.name, status: "QUEUED" } });
    expect(rest).toHaveLength(1);
  });

  it("compatibilidad (B2): cada cola declarada acepta campos nuevos (worker anterior tras una vuelta atrás)", async () => {
    await import("@/modules/privacy"); // declara sus colas
    const { declaredQueues } = await import("@/lib/jobs");
    expect(declaredQueues.has("privacy.export")).toBe(true);
    for (const q of declaredQueues.values()) {
      expect(() => q.parse({ ...(q.example as object), campoFuturo: 1, v: 1 }), q.name).not.toThrow();
    }
  });

  it("compatibilidad (B2): un trabajo con campo nuevo se ejecuta; uno de una versión más nueva espera sin gastar intento", async () => {
    const nuevo = queue();
    const viejo = { ...nuevo };
    const seen: number[] = [];
    const w = new Worker({ log: quiet }).register(viejo, async (p) => { seen.push(p.n); });
    await enqueue(nuevo, { n: 1, lang: "de" } as never);
    await enqueue({ ...nuevo, version: 2 }, { n: 2 }); // la versión nueva sella v: 2 al encolar
    expect((await db.job.findFirstOrThrow({ where: { queue: nuevo.name, payload: { path: ["n"], equals: 2 } } })).payload).toMatchObject({ v: 2 });
    await w.tick(); await w.drain();
    expect(seen).toEqual([1]);
    const pend = await db.job.findFirstOrThrow({ where: { queue: nuevo.name, status: "QUEUED" } });
    expect(pend.attempts).toBe(0);
    expect(pend.runAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(pend.lastError).toMatch(/versión 2/);
  });

  it("latido (B3): si el bucle se cuelga, deja de considerarse vivo", async () => {
    process.env.WORKER_NO_MAIN = "1";
    const { loopIsAlive, LOOP_STALE_MS } = await import("@/worker/main");
    const q = queue();
    let release!: () => void;
    const w = new Worker({ log: quiet }).register(q, async () => {});
    // Simulamos una toma que no vuelve nunca: el bucle queda parado dentro de tick().
    const original = db.$transaction.bind(db);
    (db as unknown as { $transaction: unknown }).$transaction = () => new Promise((r) => { release = () => r(null); });
    const before = w.lastLoopAt;
    const pending = w.tick();
    try {
      expect(loopIsAlive(w, before + LOOP_STALE_MS - 1)).toBe(true);
      expect(loopIsAlive(w, before + LOOP_STALE_MS + 1)).toBe(false); // sin vueltas nuevas: sin latido
    } finally {
      (db as unknown as { $transaction: unknown }).$transaction = original;
      release();
      await pending;
    }
    expect(w.lastLoopAt).toBeGreaterThanOrEqual(before); // al volver, el bucle anota su vuelta
  });

  it("sin base de datos el bucle no se cae: lo intenta en la siguiente vuelta", async () => {
    const q = queue();
    const logs: string[] = [];
    const w = new Worker({ log: (m) => logs.push(m) }).register(q, async () => {});
    const original = db.$transaction.bind(db);
    (db as unknown as { $transaction: unknown }).$transaction = () => Promise.reject(new Error("conexión perdida"));
    try {
      expect(await w.tick()).toBe(0);
    } finally {
      (db as unknown as { $transaction: unknown }).$transaction = original;
    }
    expect(logs.join("\n")).toMatch(/No se pudo tomar trabajo/);
    await enqueue(q, { n: 1 });
    await runUntilIdle([w], q);
  });
});

describe("worker: métricas y limpieza", () => {
  it("escribe métricas válidas para Prometheus (cada métrica agrupada) y de forma atómica", async () => {
    process.env.WORKER_NO_MAIN = "1";
    const { writeMetrics } = await import("@/worker/main");
    const { mkdtemp, readFile, readdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "metricas-"));
    const q = queue();
    await enqueue(q, { n: 1 });
    await writeMetrics(dir, 1_700_000_000_000);
    expect(await readdir(dir)).toEqual(["clinicsuite_cola.prom"]); // sin .tmp a medias
    const text = await readFile(path.join(dir, "clinicsuite_cola.prom"), "utf8");
    expect(text).toContain("clinicsuite_worker_latido_timestamp 1700000000");
    expect(text).toContain(`clinicsuite_cola_pendientes{cola="${q.name}"} 1`);
    // Las muestras de cada métrica van seguidas (si no, node_exporter descarta el fichero).
    const names = text.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(/[{ ]/)[0]);
    const seen = new Set<string>();
    names.forEach((n, i) => { if (i && names[i - 1] !== n) expect(seen.has(n)).toBe(false); seen.add(n); });
  });

  it("borra restos de exportaciones de un worker que murió (solo los suyos y solo los viejos)", async () => {
    process.env.WORKER_NO_MAIN = "1";
    const { cleanLeftovers } = await import("@/worker/main");
    const { mkdir, mkdtemp, readdir, utimes } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "restos-"));
    for (const n of ["exportacion-viejo", "exportacion-nuevo", "otra-cosa"]) await mkdir(path.join(dir, n));
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(path.join(dir, "exportacion-viejo"), old, old);
    await utimes(path.join(dir, "otra-cosa"), old, old);
    expect(await cleanLeftovers(dir)).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(["exportacion-nuevo", "otra-cosa"]);
  });
});
