import "@/modules/wiring";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireCtx, COOKIE } from "@/lib/session";
import { logout } from "@/lib/auth";
import { can, ROLE_LABEL, type Permission } from "@/lib/rbac";
import { EDITION_INFO } from "@/lib/edition";
import { MobileNav } from "@/components/mobile-nav";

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
    <div className="min-h-screen lg:flex">
      <MobileNav brand={ed.brand} clinic={user.clinic.name}>
        <div className="hidden px-5 py-5 lg:block"><div className="text-lg font-semibold text-brand-900">{ed.brand}</div><div className="text-xs text-stone-500">{user.clinic.name}</div></div>
        <nav className="flex-1 space-y-0.5 px-2 py-3 lg:py-0">
          {NAV.filter((n) => can({ role: user.role, edition: user.clinic.edition }, n.perm)).map((n) => (
            <Link key={n.href} href={n.href} className="block rounded-lg px-3 py-3 text-sm text-stone-700 hover:bg-brand-50 hover:text-brand-900 lg:py-2">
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
      </MobileNav>
      <main className="min-w-0 flex-1 p-4 md:p-6 lg:p-8">{children}</main>
    </div>
  );
}
