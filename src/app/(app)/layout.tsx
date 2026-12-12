import "@/modules/wiring";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireCtx, COOKIE } from "@/lib/session";
import { logout } from "@/lib/auth";
import { can, ROLE_LABEL, type Permission } from "@/lib/rbac";
import { EDITION_INFO } from "@/lib/edition";

const NAV: { href: string; label: string; perm: Permission }[] = [
  { href: "/", label: "Hoy", perm: "agenda.view" },
  { href: "/agenda", label: "Agenda", perm: "agenda.view" },
  { href: "/pacientes", label: "Pacientes", perm: "patient.view" },
  { href: "/stock", label: "Stock y lotes", perm: "stock.view" },
  { href: "/caja", label: "Caja y facturas", perm: "billing.view" },
  { href: "/auditoria", label: "Registro de accesos", perm: "audit.view" },
  { href: "/ajustes/usuarios", label: "Usuarios", perm: "settings.edit" },
  { href: "/ajustes/facturacion", label: "Datos de facturación", perm: "settings.edit" },
];

async function doLogout() {
  "use server";
  const jar = await cookies();
  const t = jar.get(COOKIE)?.value;
  if (t) await logout(t);
  jar.delete(COOKIE);
  redirect("/login");
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Las páginas exigen además el cambio de contraseña pendiente; el marco no, para poder mostrar /cuenta.
  const { user } = await requireCtx(undefined, { allowPasswordChangePending: true });
  const ed = EDITION_INFO[user.clinic.edition];
  return (
    <div className="flex min-h-screen">
      <aside className="no-print flex w-56 shrink-0 flex-col border-r border-stone-200 bg-white">
        <div className="px-5 py-5"><div className="text-lg font-semibold text-brand-900">{ed.brand}</div><div className="text-xs text-stone-500">{user.clinic.name}</div></div>
        <nav className="flex-1 space-y-0.5 px-2">
          {NAV.filter((n) => can({ role: user.role, edition: user.clinic.edition }, n.perm)).map((n) => (
            <Link key={n.href} href={n.href} className="block rounded-lg px-3 py-2 text-sm text-stone-700 hover:bg-brand-50 hover:text-brand-900">
              {n.href === "/pacientes" ? ed.clients : n.label}
            </Link>
          ))}
        </nav>
        <div className="border-t border-stone-200 p-4 text-sm">
          <div className="font-medium">{user.name}</div>
          <div className="text-xs text-stone-500">{ROLE_LABEL[user.role]}</div>
          <Link href="/cuenta" className="mt-1 block text-xs text-stone-500 underline hover:text-stone-800">Mi cuenta</Link>
          <form action={doLogout} className="mt-2">
            <button className="text-xs text-stone-500 underline hover:text-stone-800">Cerrar sesión</button>
          </form>
        </div>
      </aside>
      <main className="flex-1 overflow-x-auto p-8">{children}</main>
    </div>
  );
}
