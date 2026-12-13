// Cola de trabajos en PostgreSQL (tabla Job) y el bucle que los ejecuta en el proceso «worker».
//
// Por qué una cola propia y no pg-boss: encolar tiene que ir en la MISMA transacción de Prisma que el
// cambio que lo origina (salida transaccional: si la factura no se guarda, su envío a TARDOC tampoco
// existe; si se guarda, el envío no se pierde). Son ~200 líneas con FOR UPDATE SKIP LOCKED, sin piezas nuevas.
//
// Garantías:
//  - Al menos una vez: si el worker muere a mitad, el trabajo vuelve a la cola al vencer su plazo
//    (lockedUntil). Los manejadores tienen que poder repetirse sin efectos dobles.
//  - Cada intento tiene tiempo máximo (se aborta con AbortSignal y cuenta como fallo).
//  - Reintentos con espera creciente; agotados, queda DEAD (visible y con alerta), nunca se pierde.
//  - Límite de trabajos a la vez por cola, en total y por clínica, exacto aunque haya varios workers.
//  - Un fallo en un trabajo no afecta a los demás ni al servidor web.
import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { safeErrorSummary } from "./safe-error";

type Tx = Prisma.TransactionClient;

export interface QueueSpec<P> {
  name: string;
  /** Tiempo máximo de un intento (ms). También es el plazo de «propiedad» del trabajo. */
  timeoutMs: number;
  maxAttempts: number;
  /** Espera antes del reintento n (1, 2, …), en ms. */
  backoffMs: (attempt: number) => number;
  /** Cuántos a la vez como mucho (sumando todos los workers). */
  concurrency: number;
  /** Cuántos a la vez como mucho por clínica. */
  perClinic?: number;
  /**
   * Comprueba la forma de los datos antes de encolar y antes de ejecutar. SIN `.strict()`: un worker de la
   * versión anterior tiene que aceptar campos nuevos opcionales (vuelta atrás; revisión PR 20, B2).
   */
  parse: (payload: unknown) => P;
  /** Datos de ejemplo válidos (la prueba de compatibilidad añade un campo futuro y comprueba que se acepta). */
  example: P;
  /**
   * Versión de los datos que entiende este código (campo `v` del trabajo; 1 si no lo lleva). Si llega un trabajo
   * con una `v` mayor (lo encoló una versión más nueva y el worker ha vuelto atrás), no se da por perdido:
   * espera en la cola y se avisa.
   */
  version?: number;
}

export const exponential = (baseMs: number, maxMs: number) => (attempt: number) =>
  Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));

/** Todas las colas declaradas (para la prueba de compatibilidad). */
export const declaredQueues = new Map<string, QueueSpec<unknown>>();

export function defineQueue<P>(spec: QueueSpec<P>) {
  if (!/^[a-z][a-z0-9.-]{1,60}$/.test(spec.name)) throw new Error(`Nombre de cola no válido: ${spec.name}`);
  spec.parse(spec.example);
  declaredQueues.set(spec.name, spec as QueueSpec<unknown>);
  return spec;
}

/** Fallo que no se arregla reintentando (p. ej. la persona ya no tiene permiso): va directo a DEAD. */
export class PermanentJobError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "PermanentJobError";
  }
}

export interface EnqueueOptions {
  clinicId?: string;
  dedupeKey?: string;
  runAt?: Date;
}

/**
 * Encola un trabajo. Pasa `tx` para que vaya en la misma transacción que el cambio que lo origina.
 * Con `dedupeKey`, si ya hay uno igual pendiente o en marcha, no se crea otro y devuelve null.
 */
export async function enqueue<P>(q: QueueSpec<P>, payload: P, opts: EnqueueOptions = {}, tx: Tx = db) {
  q.parse(payload);
  // Con versión > 1 se sella `v`: un worker anterior (tras una vuelta atrás) lo deja esperando en vez de perderlo.
  const stored = (q.version ?? 1) > 1 ? { ...(payload as object), v: q.version } : payload;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "Job" ("id", "queue", "payload", "clinicId", "dedupeKey", "runAt", "maxAttempts")
    VALUES (${randomUUID()}, ${q.name}, ${JSON.stringify(stored)}::jsonb, ${opts.clinicId ?? null},
            ${opts.dedupeKey ?? null}, ${opts.runAt ?? new Date()}, ${q.maxAttempts})
    ON CONFLICT ("queue", "dedupeKey") WHERE "dedupeKey" IS NOT NULL AND "status" IN ('QUEUED', 'RUNNING') DO NOTHING
    RETURNING "id"`;
  return rows[0]?.id ?? null;
}

interface ClaimedJob {
  id: string;
  queue: string;
  payload: unknown;
  clinicId: string | null;
  attempts: number;
  maxAttempts: number;
}

/**
 * Toma el siguiente trabajo que se pueda ejecutar respetando los límites. Las tomas de una misma cola se
 * hacen de una en una (cerrojo consultivo), así los límites son exactos aunque haya varios workers.
 * También recoge los trabajos de un worker que murió (plazo vencido).
 */
export async function claim(q: QueueSpec<unknown>, workerId: string): Promise<ClaimedJob | null> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"jobs:" + q.name}, 0))`;
    // Lo que venció sin terminar: si aún le quedan intentos, vuelve a la cola; si no, DEAD.
    await tx.$executeRaw`
      UPDATE "Job" SET "status" = CASE WHEN "attempts" >= "maxAttempts" THEN 'DEAD'::"JobStatus" ELSE 'QUEUED'::"JobStatus" END,
             "lockedBy" = NULL, "lockedUntil" = NULL,
             "finishedAt" = CASE WHEN "attempts" >= "maxAttempts" THEN now() ELSE NULL END,
             "lastError" = 'Plazo vencido: el worker no terminó (¿se reinició?)'
       WHERE "queue" = ${q.name} AND "status" = 'RUNNING' AND "lockedUntil" < now()`;
    const per = q.perClinic ?? 1_000_000;
    const rows = await tx.$queryRaw<ClaimedJob[]>`
      WITH running AS (
        SELECT "clinicId" FROM "Job" WHERE "queue" = ${q.name} AND "status" = 'RUNNING'
      )
      UPDATE "Job" j SET "status" = 'RUNNING', "lockedBy" = ${workerId},
             "lockedUntil" = now() + make_interval(secs => ${q.timeoutMs / 1000 + 30}),
             "attempts" = j."attempts" + 1, "startedAt" = now()
       WHERE j."id" = (
         SELECT c."id" FROM "Job" c
          WHERE c."queue" = ${q.name} AND c."status" = 'QUEUED' AND c."runAt" <= now()
            AND (SELECT count(*) FROM running) < ${q.concurrency}
            AND (c."clinicId" IS NULL OR (SELECT count(*) FROM running r WHERE r."clinicId" = c."clinicId") < ${per})
          ORDER BY c."runAt", c."createdAt"
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING j."id", j."queue", j."payload", j."clinicId", j."attempts", j."maxAttempts"`;
    return rows[0] ?? null;
  });
}

/** Mensaje corto para guardar: sin pila ni datos (los mensajes propios ya no llevan datos personales). */
// Va al log y a Job.lastError: sin datos (un error de Prisma dentro de un manejador citaría sus argumentos).
const shortError = (e: unknown) => safeErrorSummary(e, (x) => x instanceof PermanentJobError || (x.name === "TimeoutError" && /^Tiempo máximo agotado \(\d+ s\)$/.test(x.message))).slice(0, 300);

/** Termina bien. Solo si el trabajo sigue siendo nuestro (si venció y lo cogió otro, no se pisa). */
export async function complete(jobId: string, workerId: string) {
  const n = await db.$executeRaw`
    UPDATE "Job" SET "status" = 'DONE', "finishedAt" = now(), "lockedBy" = NULL, "lockedUntil" = NULL, "lastError" = NULL
     WHERE "id" = ${jobId} AND "status" = 'RUNNING' AND "lockedBy" = ${workerId}`;
  return n === 1;
}

/** Falla: reintento con espera, o DEAD si no quedan intentos o el fallo es permanente. */
export async function fail(q: QueueSpec<unknown>, job: ClaimedJob, workerId: string, e: unknown) {
  const dead = e instanceof PermanentJobError || job.attempts >= job.maxAttempts;
  const waitMs = q.backoffMs(job.attempts);
  const n = await db.$executeRaw`
    UPDATE "Job" SET "status" = ${dead ? "DEAD" : "QUEUED"}::"JobStatus",
           "runAt" = now() + make_interval(secs => ${waitMs / 1000}),
           "finishedAt" = ${dead ? new Date() : null}, "lockedBy" = NULL, "lockedUntil" = NULL,
           "lastError" = ${shortError(e)}
     WHERE "id" = ${job.id} AND "status" = 'RUNNING' AND "lockedBy" = ${workerId}`;
  return { dead, applied: n === 1 };
}

/**
 * Devuelve el trabajo a la cola SIN gastar intento (parada ordenada, o datos de una versión más nueva).
 * Solo si sigue siendo nuestro.
 */
export async function release(jobId: string, workerId: string, waitMs: number, reason: string) {
  const n = await db.$executeRaw`
    UPDATE "Job" SET "status" = 'QUEUED', "attempts" = GREATEST("attempts" - 1, 0),
           "runAt" = now() + make_interval(secs => ${waitMs / 1000}), "lockedBy" = NULL, "lockedUntil" = NULL,
           "lastError" = ${reason.slice(0, 300)}
     WHERE "id" = ${jobId} AND "status" = 'RUNNING' AND "lockedBy" = ${workerId}`;
  return n === 1;
}

export type Handler<P> = (payload: P, info: { jobId: string; attempt: number; maxAttempts: number; signal: AbortSignal; lastAttempt: boolean }) => Promise<void>;
/** Se llama cuando un trabajo se da por perdido (DEAD), para dejar el estado de negocio coherente. */
export type OnDead<P> = (payload: P, info: { jobId: string; error: string }) => Promise<void>;

interface Registered {
  q: QueueSpec<unknown>;
  handler: Handler<unknown>;
  onDead?: OnDead<unknown>;
  running: number;
}

export function timeoutError(ms: number) {
  const e = new Error(`Tiempo máximo agotado (${Math.round(ms / 1000)} s)`);
  e.name = "TimeoutError";
  return e;
}

export interface WorkerOptions {
  pollMs?: number;
  log?: (msg: string) => void;
  /**
   * Cuánto se espera a que un manejador se detenga tras abortarlo (tiempo máximo o parada). Tiene que ser
   * menor que el margen del plazo de propiedad (30 s): así nunca hay dos ejecuciones del mismo trabajo.
   */
  stopGraceMs?: number;
  /**
   * Qué hacer si un manejador NO se detiene tras abortarlo (zombi). Por defecto, terminar el proceso: Docker
   * lo reinicia y el zombi muere con él; el trabajo, que sigue a nuestro nombre, vuelve a la cola al vencer
   * su plazo. Las pruebas lo sustituyen.
   */
  onZombie?: (jobId: string) => void;
}

const ZOMBIE = Symbol("zombi");
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Bucle del worker: varias colas, cada una con su límite. */
export class Worker {
  readonly id = `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  private queues: Registered[] = [];
  private stopping = false;
  private inFlight = new Set<Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private wake: (() => void) | null = null;
  /** Última vuelta COMPLETA del bucle: el latido sale de aquí (revisión PR 20, B3). */
  lastLoopAt = Date.now();

  constructor(private opts: WorkerOptions = {}) {}

  register<P>(q: QueueSpec<P>, handler: Handler<P>, onDead?: OnDead<P>) {
    this.queues.push({ q: q as QueueSpec<unknown>, handler: handler as Handler<unknown>, onDead: onDead as OnDead<unknown> | undefined, running: 0 });
    return this;
  }

  private log(msg: string) {
    (this.opts.log ?? ((m) => console.log(`[worker] ${m}`)))(msg);
  }

  /** Una vuelta: intenta tomar trabajo de cada cola con hueco. Devuelve cuántos ha arrancado. */
  async tick() {
    let started = 0;
    for (const r of this.queues) {
      while (!this.stopping && r.running < r.q.concurrency) {
        let job: ClaimedJob | null;
        try {
          job = await claim(r.q, this.id);
        } catch (e) {
          this.log(`No se pudo tomar trabajo de ${r.q.name}: ${shortError(e)}`);
          break;
        }
        if (!job) break;
        started++;
        r.running++;
        // El hueco se libera solo cuando el manejador ha terminado DE VERDAD (no al vencer el tiempo).
        const p = this.execute(r, job).finally(() => {
          r.running--;
          this.inFlight.delete(p);
          this.wake?.();
        });
        this.inFlight.add(p);
      }
    }
    this.lastLoopAt = Date.now();
    return started;
  }

  private async execute(r: Registered, job: ClaimedJob) {
    const t0 = Date.now();
    // Datos de una versión más nueva (vuelta atrás del worker): no se tocan, esperan a un worker que los entienda.
    const v = (job.payload as { v?: unknown } | null)?.v;
    if (typeof v === "number" && v > (r.q.version ?? 1)) {
      await release(job.id, this.id, 60_000, `Datos de la versión ${v}; este worker entiende hasta la ${r.q.version ?? 1}`);
      this.log(`[ALERTA] ${r.q.name} ${job.id}: datos de una versión más nueva (${v}); vuelve a la cola`);
      return;
    }
    let payload: unknown;
    try {
      payload = r.q.parse(job.payload);
    } catch (e) {
      await this.failed(r, job, new PermanentJobError(`Datos del trabajo no válidos: ${e instanceof Error ? e.name : "error"}`));
      return;
    }

    const ac = new AbortController();
    this.controllers.set(job.id, ac);
    const settled = Promise.resolve()
      .then(() => r.handler(payload, { jobId: job.id, attempt: job.attempts, maxAttempts: job.maxAttempts, signal: ac.signal, lastAttempt: job.attempts >= job.maxAttempts }))
      .then(() => ({ ok: true as const }), (e: unknown) => ({ ok: false as const, e }));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((res) => { timer = setTimeout(() => res("timeout"), r.q.timeoutMs); });
    try {
      let outcome = await Promise.race([settled, timedOut]);
      if (outcome === "timeout") {
        const reason = timeoutError(r.q.timeoutMs);
        ac.abort(reason);
        // Se espera a que el manejador se detenga de verdad antes de soltar el trabajo (revisión PR 20, B1).
        const after = await Promise.race([settled, sleepMs(this.opts.stopGraceMs ?? 20_000).then(() => ZOMBIE)]);
        if (after === ZOMBIE) {
          this.log(`[ALERTA] ${r.q.name} ${job.id}: el manejador no se detiene tras abortarlo; el proceso se reinicia`);
          (this.opts.onZombie ?? (() => process.exit(1)))(job.id);
          await settled; // (solo en pruebas): el hueco sigue ocupado hasta que termine de verdad
        }
        outcome = { ok: false, e: reason };
      }
      if (outcome.ok) {
        if (await complete(job.id, this.id)) this.log(`${r.q.name} ${job.id} hecho en ${Date.now() - t0} ms`);
        else this.log(`[ALERTA] ${r.q.name} ${job.id}: terminó, pero el trabajo ya no era nuestro (¿plazo demasiado corto?)`);
        return;
      }
      if (this.stopping && ac.signal.aborted && !(outcome.e instanceof Error && outcome.e.name === "TimeoutError")) {
        // Parada ordenada: vuelve a la cola sin gastar intento (revisión PR 20, M1).
        await release(job.id, this.id, 0, "Interrumpido por una parada ordenada del worker");
        this.log(`${r.q.name} ${job.id} devuelto a la cola por la parada`);
        return;
      }
      await this.failed(r, job, outcome.e);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(job.id);
    }
  }

  private async failed(r: Registered, job: ClaimedJob, e: unknown) {
    const { dead } = await fail(r.q, job, this.id, e).catch((err) => {
      this.log(`No se pudo anotar el fallo de ${job.id}: ${shortError(err)}`);
      return { dead: false };
    });
    this.log(`${r.q.name} ${job.id} intento ${job.attempts}/${job.maxAttempts} falló${dead ? " (DEFINITIVO)" : ""}: ${shortError(e)}`);
    if (dead && r.onDead) {
      try {
        await r.onDead(r.q.parse(job.payload), { jobId: job.id, error: shortError(e) });
      } catch (err) {
        this.log(`onDead de ${job.id} falló: ${shortError(err)}`);
      }
    }
  }

  /** Arranca el bucle. Termina con stop(). */
  async run() {
    const pollMs = this.opts.pollMs ?? 1000;
    this.log(`arrancado (${this.id}); colas: ${this.queues.map((r) => r.q.name).join(", ")}`);
    while (!this.stopping) {
      await this.tick();
      await new Promise<void>((res) => {
        const t = setTimeout(res, pollMs);
        this.wake = () => { clearTimeout(t); res(); };
      });
      this.wake = null;
    }
  }

  /**
   * Parada ordenada: no toma más trabajo; avisa a los manejadores (señal) y espera hasta graceMs. Lo que se
   * detiene vuelve a la cola sin gastar intento; lo que no, vuelve al vencer su plazo.
   */
  async stop(graceMs = 25_000) {
    this.stopping = true;
    this.wake?.();
    const all = Promise.allSettled([...this.inFlight]);
    // Primero se deja terminar lo que acaba solo; después se aborta lo que quede.
    await Promise.race([all, sleepMs(Math.max(0, graceMs - 5_000))]);
    for (const ac of this.controllers.values()) ac.abort(new Error("Parada ordenada del worker"));
    await Promise.race([all, sleepMs(Math.min(5_000, graceMs))]);
  }

  /** Para pruebas: espera a que terminen los trabajos en marcha. */
  async drain() {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }
}

/** Valores de `payload[field]` de los trabajos pendientes o en marcha de una cola (para conciliar estados). */
export async function openJobPayloadValues(queueName: string, field: string): Promise<Set<string>> {
  const rows = await db.$queryRaw<{ v: string | null }[]>`
    SELECT "payload"->>${field} AS v FROM "Job" WHERE "queue" = ${queueName} AND "status" IN ('QUEUED', 'RUNNING')`;
  return new Set(rows.map((r) => r.v).filter((v): v is string => !!v));
}

/** Resumen para métricas y alertas: pendientes, en marcha, muertos y el más antiguo esperando. */
export async function queueStats() {
  return db.$queryRaw<{ queue: string; queued: bigint; running: bigint; dead: bigint; oldest_wait_s: number | null }[]>`
    SELECT "queue",
           count(*) FILTER (WHERE "status" = 'QUEUED') AS queued,
           count(*) FILTER (WHERE "status" = 'RUNNING') AS running,
           count(*) FILTER (WHERE "status" = 'DEAD') AS dead,
           EXTRACT(EPOCH FROM now() - min("runAt") FILTER (WHERE "status" = 'QUEUED' AND "runAt" <= now()))::float AS oldest_wait_s
      FROM "Job" GROUP BY "queue" ORDER BY "queue"`;
}
