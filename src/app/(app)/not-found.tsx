import Link from "next/link";

// Ficha, factura o lote que no existe (o es de otra clínica): mensaje claro, dentro del programa.
export default function NotFound() {
  return (
    <div className="mx-auto max-w-md space-y-3 py-16 text-center" data-testid="not-found">
      <h1 className="h1">No encontrado</h1>
      <p className="text-sm text-stone-600">Lo que buscas no existe o ya no está disponible. Puede que el enlace esté mal copiado.</p>
      <Link href="/" className="btn inline-block">Volver al inicio</Link>
    </div>
  );
}
