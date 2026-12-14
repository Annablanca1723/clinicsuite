// Proceso «worker»: ejecuta la cola de trabajos (src/lib/jobs.ts) FUERA del servidor web, en su propio
// contenedor y con su propio límite de memoria. Si se cae o se queda sin memoria, las pantallas siguen
// funcionando; los trabajos esperan en la cola y se retoman al volver («en bloques»).
//   npm run worker        (en local)
//   node worker.mjs       (en la imagen, target «worker»)
import { readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import "@/modules/wiring";
import { db } from "@/lib/db";
import { assertFaultSwitchSafe } from "@/lib/fault-switch";
import { assertSwissTimeZone } from "@/lib/timezone";
import { Worker, queueStats } from "@/lib/jobs";
import { safeErrorSummary } from "@/lib/safe-error";
import { exportGaveUp, exportMaintenance, exportQueue, runExport } from "@/modules/privacy";

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/clinicsuite-worker-latido";
const MAINTENANCE_MS = 5 * 60_000;
/** Carpeta del «textfile collector» de node_exporter (montada en el contenedor): métricas para las alertas. */
const METRICS_DIR = process.env.WORKER_METRICS_DIR;

/** Métricas en formato Prometheus: latido y estado de cada cola. Escritura atómica (tmp + rename). */
export async function writeMetrics(dir: string, now = Date.now()) {
  const stats = await queueStats();
  const esc = (v: string) => v.replace(/[\\"\n]/g, "_");
  const lines = [
    "# HELP clinicsuite_worker_latido_timestamp Último latido del worker (con base de datos accesible).",
    "# TYPE clinicsuite_worker_latido_timestamp gauge",
    `clinicsuite_worker_latido_timestamp ${Math.floor(now / 1000)}`,
  ];
  // Formato de texto de Prometheus: todas las muestras de una métrica, juntas tras su HELP y TYPE.
  const families: [string, string, (q: (typeof stats)[number]) => number][] = [
    ["clinicsuite_cola_pendientes", "Trabajos esperando (incluye los que esperan para reintentar).", (q) => Number(q.queued)],
    ["clinicsuite_cola_en_marcha", "Trabajos en marcha.", (q) => Number(q.running)],
    ["clinicsuite_cola_muertos", "Trabajos dados por perdidos (agotaron los intentos).", (q) => Number(q.dead)],
    ["clinicsuite_cola_espera_max_segundos", "Espera del trabajo listo más antiguo.", (q) => Math.round(q.oldest_wait_s ?? 0)],
  ];
  for (const [name, help, value] of families) {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const q of stats) lines.push(`${name}{cola="${esc(q.queue)}"} ${value(q)}`);
  }
  const f = path.join(dir, "clinicsuite_cola.prom");
  await writeFile(`${f}.tmp`, lines.join("\n") + "\n");
  await rename(`${f}.tmp`, f);
}

/** El bucle ha completado una vuelta en el último minuto. */
export const LOOP_STALE_MS = 60_000;
export const loopIsAlive = (w: { lastLoopAt: number }, now = Date.now()) => now - w.lastLoopAt < LOOP_STALE_MS;

/** Restos de exportaciones de un worker que murió a mitad (cifrados, pero no deben quedarse). */
export async function cleanLeftovers(dir = tmpdir(), olderThanMs = 3600_000) {
  let removed = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith("exportacion-")) continue;
    const p = path.join(dir, name);
    const st = await stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > olderThanMs) {
      await rm(p, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

export function buildWorker(log?: (m: string) => void) {
  return new Worker({ pollMs: Number(process.env.WORKER_POLL_MS ?? 1000), log })
    .register(exportQueue, (p, info) => runExport(p.requestId, info.signal, `${info.jobId}-${info.attempt}`), (p) => exportGaveUp(p.requestId));
}

/** Tareas periódicas. Cada una aislada: si una falla, las demás siguen. */
export async function maintenance(log: (m: string) => void = console.log) {
  const tasks: [string, () => Promise<unknown>][] = [
    ["exportaciones", () => exportMaintenance()],
    ["restos temporales", () => cleanLeftovers()],
  ];
  for (const [name, fn] of tasks) {
    try {
      const r = await fn();
      log(`[mantenimiento] ${name}: ${JSON.stringify(r)}`);
    } catch (e) {
      log(`[mantenimiento] ${name} falló: ${safeErrorSummary(e)}`);
    }
  }
  try {
    const stats = await queueStats();
    log(`[cola] ${JSON.stringify(stats, (_k, v) => (typeof v === "bigint" ? Number(v) : v))}`);
  } catch { /* solo informativo */ }
}

async function main() {
  assertSwissTimeZone(); // sin TZ=Europe/Zurich no arranco (revisión PR 37, C2)
  assertFaultSwitchSafe(process.env); // interruptor de fallos encendido en un servidor → no arranco (PR 21, B2)
  const worker = buildWorker();
  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${sig}: termino los trabajos en marcha (máx. 25 s)…`);
    await worker.stop(25_000);
    await db.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  // Latido: el healthcheck del contenedor comprueba que el BUCLE de trabajos sigue dando vueltas (no solo que
  // el proceso vive) y que llega a la base. Si el bucle se cuelga, el latido se para, el contenedor pasa a
  // «unhealthy» y reiniciar-colgados lo reinicia (revisión PR 20, B3).
  const beat = async () => {
    if (!loopIsAlive(worker)) {
      console.error(`[ALERTA] el bucle de trabajos no da vueltas desde hace ${Math.round((Date.now() - worker.lastLoopAt) / 1000)} s: sin latido`);
      return;
    }
    try {
      await db.$queryRaw`SELECT 1`;
      await writeFile(HEARTBEAT_FILE, String(Date.now()));
      if (METRICS_DIR) await writeMetrics(METRICS_DIR);
    } catch (e) {
      console.error(`[worker] sin conexión con la base: ${safeErrorSummary(e)}`);
    }
  };
  await beat();
  setInterval(() => void beat(), 15_000).unref();
  setInterval(() => void maintenance(), MAINTENANCE_MS).unref();
  void maintenance();
  await worker.run();
}

if (process.env.WORKER_NO_MAIN !== "1") {
  main().catch((e) => {
    console.error(`[worker] error fatal: ${safeErrorSummary(e)}`);
    process.exit(1);
  });
}
