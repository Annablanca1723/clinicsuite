// La aplicación calcula «hoy», el cierre de caja y el año de las facturas en hora de Zúrich con funciones
// explícitas (src/lib/format.ts), pero algunas librerías y la demo usan la hora local del proceso. Si un
// proceso arranca sin TZ=Europe/Zurich, es un error de despliegue: mejor no arrancar que desplazar
// silenciosamente una o dos horas lo que se ve (revisión PR 37, C2).
export const REQUIRED_TIME_ZONE = "Europe/Zurich";

export function assertSwissTimeZone(resolved: string = Intl.DateTimeFormat().resolvedOptions().timeZone): void {
  if (resolved !== REQUIRED_TIME_ZONE) {
    throw new Error(`La zona horaria del proceso es «${resolved}» y tiene que ser ${REQUIRED_TIME_ZONE} (variable TZ).`);
  }
}
