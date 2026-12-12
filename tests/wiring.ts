// Se carga DESPUÉS de env.ts: los import se ejecutan antes que el resto del fichero, así que
// montar los módulos en env.ts crearía la conexión con la base de datos de desarrollo.
import "@/modules/wiring";
