import { randomInt } from "node:crypto";
import { sha256 } from "./crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O ni 1/I para dictarlos sin errores

/** Código aleatorio legible, en grupos de 4: «ABCD-EFGH-JKLM». */
export function readableCode(groups = 3) {
  return Array.from({ length: groups }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")).join("-");
}

export const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Los códigos tienen mucha entropía (60 bits o más): basta un hash sin sal para guardarlos. */
export const hashCode = (c: string) => sha256(`code:${normalizeCode(c)}`);
