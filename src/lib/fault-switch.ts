// Interruptor de fallos simulados (solo pruebas; ver src/lib/blocks.ts). Revisión PR 21, B2: tiene que ser
// IMPOSIBLE de activar en un servidor, no solo «no estar escrito» en la infraestructura.
//
// - Los compose de la web y del worker fijan CLINICSUITE_PERMITIR_FALLOS="0" en `environment`, que en Compose
//   gana a `env_file`: una línea «=1» en secrets.env o almacen.env queda anulada.
// - También fijan CLINICSUITE_ENTORNO (produccion, staging…). Si el interruptor está encendido y el entorno es
//   otro que «pruebas», el proceso NO arranca (instrumentation.ts en la web, main() en el worker): el
//   healthcheck falla y el despliegue vuelve atrás solo.
// - Y cada consulta del interruptor vuelve a comprobarlo (por si alguien cambia el entorno en caliente).

type Env = Record<string, string | undefined>;

export const FAULTS_ENV = "CLINICSUITE_PERMITIR_FALLOS";
export const STAGE_ENV = "CLINICSUITE_ENTORNO";

/** ¿Están permitidos los fallos simulados? Solo con el interruptor a «1» y fuera de cualquier servidor. */
export function faultInjectionAllowed(env: Env = process.env): boolean {
  if (env[FAULTS_ENV] !== "1") return false;
  const stage = env[STAGE_ENV];
  return stage === undefined || stage === "" || stage === "pruebas";
}

/** Configuración peligrosa detectada al arrancar (mensaje sin datos: se puede registrar tal cual). */
export class UnsafeConfigError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "UnsafeConfigError";
  }
}

/** Al arrancar: interruptor encendido en un servidor = configuración peligrosa → no arrancar. */
export function assertFaultSwitchSafe(env: Env = process.env): void {
  const stage = env[STAGE_ENV];
  if (env[FAULTS_ENV] === "1" && stage && stage !== "pruebas") {
    throw new UnsafeConfigError(`${FAULTS_ENV}=1 en el entorno «${stage}»: los fallos simulados solo existen en pruebas. No arranco.`);
  }
}
