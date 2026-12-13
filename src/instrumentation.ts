// Comprobaciones al arrancar el servidor web (Next.js llama a register() una vez, antes de atender nada).
// Si la configuración es peligrosa, el proceso sale: el healthcheck falla y el despliegue vuelve atrás.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertFaultSwitchSafe } = await import("./lib/fault-switch");
  try {
    assertFaultSwitchSafe(process.env);
  } catch (e) {
    console.error(`[ARRANQUE] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
