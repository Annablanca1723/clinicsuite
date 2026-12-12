import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, codeAt, generateSecret, verifyCode } from "@/lib/totp";

describe("TOTP (RFC 6238)", () => {
  it("cumple los vectores oficiales del RFC (SHA-1)", () => {
    const key = Buffer.from("12345678901234567890");
    const secret = base32Encode(key);
    // RFC 6238, apéndice B: T=59 -> 94287082 (8 dígitos); con 6 dígitos son los 6 últimos.
    expect(codeAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(codeAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(codeAt(secret, Math.floor(1234567890 / 30))).toBe("005924");
    expect(codeAt(secret, Math.floor(2000000000 / 30))).toBe("279037");
  });

  it("base32 ida y vuelta", () => {
    const b = Buffer.from("hola clínica");
    expect(base32Decode(base32Encode(b))).toEqual(b);
  });

  it("acepta el código actual y el del intervalo vecino, no otros", () => {
    const s = generateSecret();
    const now = Date.now();
    const step = Math.floor(now / 30000);
    expect(verifyCode(s, codeAt(s, step), now)).toBe(step);
    expect(verifyCode(s, codeAt(s, step - 1), now)).toBe(step - 1);
    expect(verifyCode(s, codeAt(s, step - 3), now)).toBeNull();
    expect(verifyCode(s, "12345", now)).toBeNull();
  });
});
