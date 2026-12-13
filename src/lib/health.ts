import { existsSync } from "node:fs";
import { db } from "./db";

/** ¿Responde la base de datos? Lo usa /api/health (balanceador y monitorización). */
export async function checkDatabase(): Promise<boolean> {
  try {
    await db.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * Despliegue escalonado: antes de parar este servidor, el script de despliegue crea este fichero.
 * /api/health responde 503, el balanceador deja de enviarle peticiones y las que están en curso terminan.
 */
export const DRAIN_FILE = process.env.DRAIN_FILE ?? "/tmp/clinicsuite-drain";
export const isDraining = () => existsSync(DRAIN_FILE);
