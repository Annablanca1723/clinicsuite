import Link from "next/link";

// Dirección que no existe en el programa.
export default function NotFound() {
  return (
    <main className="mx-auto max-w-md space-y-3 py-24 text-center" data-testid="not-found">
      <h1 className="text-xl font-semibold">Página no encontrada</h1>
      <p className="text-sm text-stone-600">Esta dirección no existe. Puede que el enlace esté mal copiado.</p>
      <Link href="/" className="inline-block rounded-lg bg-stone-900 px-4 py-2 text-sm text-white">Volver al inicio</Link>
    </main>
  );
}
