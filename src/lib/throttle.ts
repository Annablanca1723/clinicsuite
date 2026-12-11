// Límite de intentos ATÓMICO. Cada intento se reserva con un único UPDATE en PostgreSQL
// antes de comprobar nada: aunque lleguen 1.000 peticiones a la vez, como mucho MAX se evalúan.
// La clave es un hash (de email o usuario), exista o no la cuenta.
import { db } from "./db";
import { sha256 } from "./crypto";

export const MAX_ATTEMPTS = 5;
export const WINDOW_MINUTES = 15;

export const throttleKey = (scope: "pw" | "mfa" | "pwchange", id: string) => sha256(`${scope}:${id.toLowerCase().trim()}`);

/** Reserva un intento. Devuelve true si se puede evaluar; false si está bloqueado. */
export async function reserveAttempt(key: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ attempts: number }[]>`
    INSERT INTO "AuthThrottle" ("key", "attempts", "windowStart") VALUES (${key}, 1, now())
    ON CONFLICT ("key") DO UPDATE SET
      "attempts" = CASE WHEN "AuthThrottle"."windowStart" < now() - make_interval(mins => ${WINDOW_MINUTES}::int)
                        THEN 1 ELSE "AuthThrottle"."attempts" + 1 END,
      "windowStart" = CASE WHEN "AuthThrottle"."windowStart" < now() - make_interval(mins => ${WINDOW_MINUTES}::int)
                           THEN now() ELSE "AuthThrottle"."windowStart" END
    RETURNING "attempts"`;
  return rows[0].attempts <= MAX_ATTEMPTS;
}

/** Tras un acierto, se borran los intentos acumulados. */
export async function clearAttempts(key: string) {
  await db.authThrottle.deleteMany({ where: { key } });
}

/** Borra las ventanas caducadas para que la tabla no crezca con cada email probado. */
export async function purgeExpiredThrottles() {
  const { count } = await db.authThrottle.deleteMany({
    where: { windowStart: { lt: new Date(Date.now() - WINDOW_MINUTES * 60_000) } },
  });
  return count;
}
