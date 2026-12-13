// Números suizos de 13 cifras con dígito de control GS1 (módulo 10, pesos 3/1 desde la derecha):
// - GLN de un profesional sanitario (registro MedReg/RefData), 13 cifras que empiezan por 760.
// - Nº AVS/AHV de 13 cifras (756.XXXX.XXXX.XC), que usa el mismo dígito EAN-13.
// Ronda de 117 pruebas, 12 y 27: un número con una cifra cambiada se aceptaba y la caja rechazaría la factura.

export function gs1CheckDigitOk(digits: string): boolean {
  if (!/^\d{8,18}$/.test(digits)) return false;
  const body = digits.slice(0, -1);
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const d = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

export const GLN_INVALID = "El GLN no es válido: son 13 cifras que empiezan por 760; revisa la última, que es de control (lo tienes en MedReg)";
export const GLN_ONLY_DOCTOR = "El GLN solo se pone a un médico. El de dirección (médico-director) lo pone operaciones después de comprobarlo en MedReg";
export const DOCTOR_NEEDS_GLN = "Un médico necesita su GLN (13 cifras, lo tienes en MedReg): sin él no puede firmar ni facturar como médico";
export const AHV_INVALID = "El nº AVS no es válido: son 13 cifras que empiezan por 756 (p. ej. 756.1234.5678.97); revisa la última, que es de control";

/** GLN suizo: 13 cifras que empiezan por 760, con dígito de control correcto (igual que User_gln_valid en la base). */
export function isValidGln(gln: string): boolean {
  return /^760\d{10}$/.test(gln) && gs1CheckDigitOk(gln);
}

/** Nº AVS: admite puntos y espacios; devuelve «756.XXXX.XXXX.XX» o null si no es válido. */
export function normalizeAhv(input: string): string | null {
  const d = input.replace(/[\s.]/g, "");
  if (!/^756\d{10}$/.test(d) || !gs1CheckDigitOk(d)) return null;
  return `${d.slice(0, 3)}.${d.slice(3, 7)}.${d.slice(7, 11)}.${d.slice(11)}`;
}
