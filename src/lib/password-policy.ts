import { BusinessError } from "./errors";

export const PASSWORD_MIN = 12;
const MAX_BYTES = 72; // bcrypt ignora lo que pasa de 72 bytes: mejor rechazarlo que truncarlo en silencio

// Muestra de contraseñas y patrones muy comunes (en producción: comprobar además contra
// una lista de contraseñas filtradas, p. ej. con k-anonimato).
const COMMON = [
  "123456789012", "password1234", "passwort1234", "contraseña12", "qwertzuiop12", "qwertyuiop12",
  "000000000000", "111111111111", "abcdefghijkl", "iloveyou1234", "welcome12345", "willkommen12",
  "letmein12345", "admin1234567", "clinica12345", "klinik123456", "praxis123456", "switzerland1",
  "schweiz12345", "zuerich12345", "sommer2026!!", "winter2026!!", "passw0rd1234",
];

export function checkPassword(pw: string, context: string[] = []) {
  if (pw.length < PASSWORD_MIN) throw new BusinessError(`La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`);
  if (Buffer.byteLength(pw, "utf8") > MAX_BYTES) throw new BusinessError("La contraseña es demasiado larga (máximo 72 bytes)");
  const low = pw.toLowerCase();
  if (COMMON.some((c) => low.includes(c)) || /^(.)\1+$/.test(pw)) throw new BusinessError("Esa contraseña es demasiado común");
  for (const c of context) {
    const part = c.toLowerCase().split("@")[0];
    if (part.length >= 4 && low.includes(part)) throw new BusinessError("La contraseña no puede contener tu nombre o tu email");
  }
}
