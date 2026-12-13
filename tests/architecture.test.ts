// Pruebas de ARQUITECTURA: vigilan que los módulos sigan separados.
// Si alguien (persona o IA) añade código que se salta estas reglas, la prueba falla y el
// cambio no se puede integrar. Es lo que permite añadir módulos sin romper los existentes.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { subscribers } from "@/lib/events";

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");

/** Qué módulo puede usar a cuál. Añadir una flecha aquí es una decisión de diseño consciente. */
const ALLOWED_DEPS: Record<string, string[]> = {
  patients: [],
  inventory: [],
  scheduling: ["patients"],
  billing: ["patients"],
  clinical: ["patients", "scheduling", "inventory"],
  privacy: ["patients", "scheduling", "clinical", "billing"],
};

/** Cada tabla tiene un único dueño. Solo su dueño la consulta o modifica directamente. */
const OWNED_MODELS: Record<string, string[]> = {
  platform: ["clinic", "user", "session", "auditLog", "recoveryCode", "authThrottle", "formSubmission", "job"], // src/lib
  patients: ["patient", "anamnesis"],
  scheduling: ["appointment", "service", "room"],
  clinical: ["clinicalNote", "consent", "consentTemplate", "injectionRecord", "clinicalPhoto", "clinicalHold", "injectionVoid"],
  inventory: ["product", "lot", "stockMovement"],
  billing: ["invoice", "invoiceLine", "payment", "invoiceCounter", "creditNote", "creditNoteLine", "creditNoteCounter"],
  privacy: ["exportRequest"],
};
/** Tablas de la plataforma que los módulos pueden LEER (nunca escribir). */
const SHARED_READ = ["user"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
}
const all = files(SRC);
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");
const moduleOf = (f: string) => rel(f).match(/^modules\/([^/]+)\//)?.[1] ?? null;
const imports = (f: string) => [...readFileSync(f, "utf8").matchAll(/from\s+["']([^"']+)["']|import\s+["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]);
const lowerFirst = (s: string) => s[0].toLowerCase() + s.slice(1);

describe("arquitectura modular", () => {
  it("fuera de un módulo solo se importa su entrada pública", () => {
    const bad: string[] = [];
    for (const f of all) {
      const own = moduleOf(f);
      for (const imp of imports(f)) {
        const m = imp.match(/^@\/modules\/([^/]+)\/(.+)$/);
        if (m && m[1] !== own) bad.push(`${rel(f)} -> ${imp}`);
        if (own && imp.startsWith("..")) {
          const target = rel(path.resolve(path.dirname(f), imp) + ".ts");
          const tm = target.match(/^modules\/([^/]+)\//)?.[1];
          if (tm !== own) bad.push(`${rel(f)} -> ${imp}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("los módulos solo dependen de los permitidos, sin ciclos", () => {
    const bad: string[] = [];
    for (const f of all) {
      const own = moduleOf(f);
      for (const imp of imports(f)) {
        const target = imp.match(/^@\/modules\/([^/]+)/)?.[1];
        if (!target || target === "wiring" || target === own) continue;
        if (rel(f).startsWith("lib/")) bad.push(`la plataforma no puede depender de módulos: ${rel(f)} -> ${imp}`);
        else if (own && !ALLOWED_DEPS[own]?.includes(target)) bad.push(`${own} -> ${target} (${rel(f)})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("todos los módulos están declarados", () => {
    const dirs = readdirSync(path.join(SRC, "modules")).filter((d) => statSync(path.join(SRC, "modules", d)).isDirectory());
    expect(dirs.sort()).toEqual(Object.keys(ALLOWED_DEPS).sort());
    for (const d of dirs) expect(statSync(path.join(SRC, "modules", d, "index.ts")).isFile()).toBe(true);
  });

  it("cada tabla de la base de datos tiene exactamente un dueño", () => {
    const schema = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");
    const models = [...schema.matchAll(/^model\s+(\w+)/gm)].map((m) => lowerFirst(m[1])).sort();
    const owned = Object.values(OWNED_MODELS).flat().sort();
    expect(owned).toEqual(models);
  });

  it("cada módulo solo toca sus propias tablas", () => {
    const bad: string[] = [];
    for (const f of all) {
      const r = rel(f);
      const owner = moduleOf(f) ?? (r.startsWith("lib/") ? "platform" : r.startsWith("app/") ? "app" : null);
      if (!owner) continue;
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/\b(?:db|tx)\.(\w+)\.(\w+)\(/g)) {
        const [, model, op] = m;
        if (owner === "app") { bad.push(`${r}: las pantallas no acceden a la base de datos (${model})`); continue; }
        if (OWNED_MODELS[owner].includes(model)) continue;
        if (SHARED_READ.includes(model) && /^(find|count|aggregate)/.test(op)) continue;
        bad.push(`${r}: ${owner} usa ${model}.${op}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("las pantallas no importan la base de datos directamente", () => {
    const bad = all.filter((f) => rel(f).startsWith("app/") && imports(f).includes("@/lib/db")).map(rel);
    expect(bad).toEqual([]);
  });

  it("toda pantalla y ruta interna exige sesión completa (requireCtx)", () => {
    // Las páginas de login usan la sesión pendiente; la comprobación de salud es pública.
    const PUBLIC = ["app/api/health/route.ts"];
    const bad = all
      .filter((f) => /^app\/\(app\)\/.*\/?(page\.tsx|route\.ts)$|^app\/api\/.*route\.ts$/.test(rel(f)))
      .filter((f) => !PUBLIC.includes(rel(f)) && !/\brequireCtx\(/.test(readFileSync(f, "utf8")))
      .map(rel);
    expect(bad).toEqual([]);
  });

  it("cada acción de servidor de las pantallas internas exige sesión (requireCtx)", () => {
    // Única excepción: cerrar sesión, que tiene que funcionar aunque la sesión ya no sea válida.
    const EXEMPT = ["doLogout"];
    const bad: string[] = [];
    for (const f of all.filter((f) => rel(f).startsWith("app/(app)/"))) {
      const src = readFileSync(f, "utf8");
      // Cuerpo de cada función con "use server": desde su declaración hasta la siguiente función de primer nivel.
      const fns = [...src.matchAll(/^(?:export\s+)?async function (\w+)\([^)]*\)[^{]*\{\s*["']use server["'];([\s\S]*?)(?=^(?:export\s+(?:default\s+)?)?(?:async\s+)?function |(?![\s\S]))/gm)];
      for (const [, name, body] of fns) {
        if (!EXEMPT.includes(name) && !/\brequireCtx\(/.test(body)) bad.push(`${rel(f)}: ${name}`);
      }
      const declared = (src.match(/["']use server["']/g) ?? []).length;
      if (declared !== fns.length) bad.push(`${rel(f)}: acción de servidor con un formato que la prueba no reconoce`);
    }
    expect(bad).toEqual([]);
  });

  it("la sesión pendiente (currentSession) solo se usa en las páginas de inicio de sesión", () => {
    const bad = all
      .filter((f) => /\bcurrentSession\b/.test(readFileSync(f, "utf8")))
      .map(rel)
      .filter((r) => r !== "lib/session.ts" && !r.startsWith("app/login/"));
    expect(bad).toEqual([]);
  });

  it("los eventos obligatorios tienen quien los escuche", () => {
    expect(subscribers("appointment.completed")).toContain("billing");
  });
});

describe("entorno de pruebas", () => {
  it("cada sección del menú tiene su propia pantalla de error (un fallo no tumba las demás)", () => {
    const appDir = path.join(SRC, "app", "(app)");
    // Toda carpeta de primer nivel con alguna pantalla dentro, a cualquier profundidad (revisión PR 21, M3).
    const hasPage = (d: string) => readdirSync(d, { recursive: true }).some((f) => path.basename(String(f)) === "page.tsx");
    const missing = readdirSync(appDir)
      .filter((d) => statSync(path.join(appDir, d)).isDirectory())
      .filter((d) => hasPage(path.join(appDir, d)))
      .filter((d) => !readdirSync(path.join(appDir, d)).includes("error.tsx"));
    expect(missing).toEqual([]);
  });

  // Fallos simulados: imposibles en un servidor (revisión PR 21, B2). Además de esto, la app no arranca si el
  // interruptor está encendido en un entorno que no sea «pruebas» (tests/bloques.test.ts).
  const ROOT_DIR = path.join(SRC, "..");
  const filesUnder = (dir: string) =>
    readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => statSync(f).isFile());
  // Cualquier forma de nombrar el interruptor, también partida («CLINICSUITE_PERMITIR_${X}», «PERMITIR_FALLOS»).
  const MENTIONS_SWITCH = /PERMITIR_FALLOS|CLINICSUITE_PERMITIR|PERMITIR_\$|FALLOS_PERMIT/i;
  const ALLOWED_INFRA_LINE = /^\s*CLINICSUITE_PERMITIR_FALLOS: "0"\s*$/;
  const APP_COMPOSES = ["infra/maquinas/web/compose.yaml", "infra/maquinas/worker/app/compose.yaml"];

  it("en la infraestructura, el interruptor de fallos solo aparece forzado a «0»", () => {
    const bad: string[] = [];
    for (const f of [...filesUnder(path.join(ROOT_DIR, "infra")), path.join(ROOT_DIR, "Dockerfile")]) {
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (MENTIONS_SWITCH.test(line) && !ALLOWED_INFRA_LINE.test(line)) bad.push(`${path.relative(ROOT_DIR, f)}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it("cada compose de la aplicación fuerza el interruptor a «0» y declara su entorno", () => {
    for (const rel of APP_COMPOSES) {
      const lines = readFileSync(path.join(ROOT_DIR, rel), "utf8").split("\n");
      expect(lines.some((l) => ALLOWED_INFRA_LINE.test(l)), rel).toBe(true);
      expect(lines.some((l) => /^\s*CLINICSUITE_ENTORNO: \$\{ENTORNO:\?/.test(l)), rel).toBe(true);
    }
  });

  it("ningún workflow ni documento enciende el interruptor de fallos (solo playwright.config.ts, para e2e)", () => {
    const files = [...filesUnder(path.join(ROOT_DIR, ".github")), ...filesUnder(path.join(ROOT_DIR, "docs"))];
    const bad = files.filter((f) => /PERMITIR_FALLOS\s*[=:]\s*["']?1|CLINICSUITE_PERMITIR_\$/.test(readFileSync(f, "utf8")));
    expect(bad.map((f) => path.relative(ROOT_DIR, f))).toEqual([]);
    // En los workflows, ni siquiera nombrarlo: lo pone playwright.config.ts solo para el servidor de e2e.
    const wf = filesUnder(path.join(ROOT_DIR, ".github")).filter((f) => MENTIONS_SWITCH.test(readFileSync(f, "utf8")));
    expect(wf.map((f) => path.relative(ROOT_DIR, f))).toEqual([]);
  });

  it("las pruebas usan la base de datos de pruebas, nunca la de desarrollo", async () => {
    const { db } = await import("@/lib/db");
    const [{ current_database }] = await db.$queryRaw<{ current_database: string }[]>`SELECT current_database()`;
    expect(current_database).toMatch(/test/);
  });
});
