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
