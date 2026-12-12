// Validaciones suizas de datos de facturación (IBAN, nº IVA/UID, códigos postales). Sin dependencias.

/** IBAN sin espacios y en mayúsculas. */
export const compactIban = (s: string) => s.replace(/\s+/g, "").toUpperCase();

/** IBAN suizo o de Liechtenstein (21 caracteres) con dígitos de control correctos (ISO 13616, mod 97). */
export function isValidSwissIban(input: string): boolean {
  const iban = compactIban(input);
  if (!/^(CH|LI)\d{2}[0-9A-Z]{17}$/.test(iban)) return false;
  return mod97(iban.slice(4) + iban.slice(0, 4)) === 1;
}

/** QR-IBAN: el número de institución (posiciones 5-9) está entre 30000 y 31999. Exige referencia QR. */
export function isQrIban(input: string): boolean {
  const iid = Number(compactIban(input).slice(4, 9));
  return iid >= 30000 && iid <= 31999;
}

/** IBAN en grupos de 4, como se imprime. */
export const formatIban = (s: string) => compactIban(s).replace(/(.{4})/g, "$1 ").trim();

/** Resto módulo 97 de una cadena alfanumérica (letras A=10 … Z=35). */
export function mod97(s: string): number {
  let rest = 0;
  for (const ch of s) {
    const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest;
}

/**
 * Número de IVA suizo: UID «CHE-123.456.789» con dígito de control (módulo 11, pesos 5 4 3 2 7 6 5 4)
 * seguido de MWST, TVA o IVA. Devuelve la forma normalizada o null si no es válido.
 */
export function normalizeVatNumber(input: string): string | null {
  const m = input.trim().toUpperCase().match(/^CHE[-\s.]?(\d{3})[.\s]?(\d{3})[.\s]?(\d{3})\s*(MWST|TVA|IVA)$/);
  if (!m) return null;
  const digits = m[1] + m[2] + m[3];
  const weights = [5, 4, 3, 2, 7, 6, 5, 4];
  const sum = weights.reduce((s, w, i) => s + w * Number(digits[i]), 0);
  const check = (11 - (sum % 11)) % 11;
  if (check === 10 || check !== Number(digits[8])) return null;
  return `CHE-${m[1]}.${m[2]}.${m[3]} ${m[4]}`;
}

/** Código postal: 4 cifras en Suiza y Liechtenstein; en otros países, hasta 16 caracteres. */
export function isValidPostalCode(code: string, country: string): boolean {
  return country === "CH" || country === "LI" ? /^\d{4}$/.test(code) : /^[0-9A-Z -]{2,16}$/i.test(code);
}
