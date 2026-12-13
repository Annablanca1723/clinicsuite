// Las copias de seguridad se restauran enteras (revisión de la PR 22, C1). pg_restore y, desde PostgreSQL 17,
// también VACUUM/ANALYZE/autovacuum ejecutan las funciones de los índices con search_path = pg_catalog: una
// función de índice que llame a otra sin «public.» delante rompe la restauración (el índice no se crea) y el
// mantenimiento de la tabla. Esta prueba hace una copia de verdad (pg_dump) y la restaura (pg_restore).
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const base = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!);
const tag = `${process.pid}_${Date.now()}`;
const urlFor = (db: string) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); };
const SRC = `clinicsuite_copia_${tag}`, DST = `clinicsuite_restaurada_${tag}`;
const env = { ...process.env, PGPASSWORD: decodeURIComponent(base.password) };
const conn = ["-h", base.hostname, "-p", base.port || "5432", "-U", decodeURIComponent(base.username)];
const run = (cmd: string, args: string[], extra: Record<string, string> = {}) =>
  execFileSync(cmd, args, { env: { ...env, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
const psql = (db: string, sql: string) => run("psql", [...conn, "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", sql]).trim();

/**
 * pg_dump/pg_restore de la MISMA versión principal que el servidor, como en producción (una copia hecha con otra
 * versión puede llevar órdenes que el servidor no entiende, p. ej. «SET transaction_timeout» de la 17 en una 16).
 * Se buscan en PG_BIN o en /usr/lib/postgresql/<versión>/bin; si no están, la prueba falla (nunca se salta).
 */
function pgTool(name: "pg_dump" | "pg_restore"): string {
  const major = psql(base.pathname.slice(1) || "postgres", "SHOW server_version_num").slice(0, -4);
  const dirs = [process.env.PG_BIN, `/usr/lib/postgresql/${major}/bin`].filter(Boolean) as string[];
  for (const d of dirs) {
    const bin = path.join(d, name);
    if (!existsSync(bin)) continue;
    const v = /(\d+)\.\d+/.exec(run(bin, ["--version"]))?.[1];
    if (v === major) return bin;
  }
  throw new Error(`Falta ${name} ${major} (la versión del servidor). Instala postgresql-client-${major} o indica PG_BIN.`);
}
const dir = mkdtempSync(path.join(tmpdir(), "copia-"));

afterAll(() => {
  for (const db of [SRC, DST]) { try { run("dropdb", [...conn, "--if-exists", db]); } catch { /* ya no existe */ } }
  rmSync(dir, { recursive: true, force: true });
});

describe("copias de seguridad", () => {
  it("pg_dump + pg_restore: sin errores, con todos los índices, y la búsqueda funciona en la copia restaurada", () => {
    run("createdb", [...conn, SRC]);
    run("npx", ["prisma", "migrate", "deploy"], { DATABASE_URL: urlFor(SRC) });
    psql(SRC, `INSERT INTO "Clinic" ("id", "name") VALUES ('c1', 'Copia');
               INSERT INTO "Patient" ("id", "clinicId", "firstName", "lastName", "phone", "updatedAt") VALUES ('p1', 'c1', 'Jürg', 'Müller', '+41 79 123 45 67', now());`);
    const file = path.join(dir, "copia.dump");
    run(pgTool("pg_dump"), [...conn, "--no-owner", "-Fc", "-f", file, SRC]);
    run("createdb", [...conn, DST]);
    // --exit-on-error: cualquier objeto que no se pueda restaurar hace fallar la prueba (antes: el índice de búsqueda).
    run(pgTool("pg_restore"), [...conn, "--no-owner", "--exit-on-error", "-d", DST, file]);
    const indexes = (db: string) => psql(db, `SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public'`);
    expect(indexes(DST)).toBe(indexes(SRC));
    expect(indexes(DST)).toContain("Patient_search_trgm");
    // Mantenimiento con el search_path seguro (como el autovacuum de PostgreSQL 17).
    psql(DST, `SET search_path = pg_catalog; ANALYZE public."Patient"; REINDEX INDEX public."Patient_search_trgm";`);
    expect(psql(DST, `SELECT "lastName" FROM "Patient" WHERE public.cs_patient_search_text("firstName", "lastName", "email") LIKE '%muller%'`)).toBe("Müller");
  }, 180_000);
});
