// Cifrado de campos clínicos con AES-256-GCM.
// La clave clínica (CLINICAL_DATA_KEY) es distinta de cualquier otra credencial
// y en producción debe venir de un gestor de claves (KMS/HSM en Suiza).
// Formato guardado: "v1:<iv b64>:<tag b64>:<datos b64>" (el prefijo permite rotar claves).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const PREFIX = "v1";

function key(): Buffer {
  const raw = process.env.CLINICAL_DATA_KEY;
  if (!raw) throw new Error("Falta CLINICAL_DATA_KEY");
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("CLINICAL_DATA_KEY debe tener 32 bytes en base64");
  return buf;
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
}

export function decrypt(stored: string): string {
  const [prefix, iv, tag, data] = stored.split(":");
  if (prefix !== PREFIX || !iv || !tag || data === undefined) throw new Error("Formato cifrado desconocido");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export const encryptOpt = (v?: string | null) => (v ? encrypt(v) : null);
export const decryptOpt = (v?: string | null) => (v ? decrypt(v) : null);

export const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
