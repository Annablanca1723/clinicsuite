// CSV para abrir en Excel (configuración suiza): separador «;», BOM UTF-8 y fin de línea CRLF.
// Cualquier celda que empiece por = + - @ (o tabulador/retorno) se precede de «'» para que Excel no la
// ejecute como fórmula (inyección de fórmulas: un nombre como «=HYPERLINK(...)» no debe convertirse en un enlace).

export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";
}
