import "@/modules/wiring";
import { pageFault } from "@/lib/blocks";
import Link from "next/link";
import type { AppointmentStatus } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { EDITION_INFO } from "@/lib/edition";
import { completeAppointment, createAppointment, listAppointments, listResources, setAppointmentStatus } from "@/modules/scheduling";
import { invoiceForAppointment } from "@/modules/billing";
import { PatientPicker } from "@/components/patient-picker";
import { can } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { fDate, fTime, isoDay, STATUS_LABEL, zurichDateTime } from "@/lib/format";
import { ConfirmSubmit } from "@/components/confirm-submit";
import { Flash } from "@/components/flash";
import { BusinessError } from "@/lib/errors";

const invalidTime = (): never => { throw new BusinessError("Fecha u hora de la cita no válida"); };

async function create(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("agenda.edit");
  const day = str(form, "day");
  await runOnce(form, ctx, `/agenda?dia=${day}`, () =>
    createAppointment(ctx, {
      patientId: str(form, "patientId"),
      practitionerId: str(form, "practitionerId"),
      serviceId: str(form, "serviceId"),
      roomId: optStr(form, "roomId"),
      // Hora suiza siempre, aunque el servidor esté en otra zona horaria.
      startsAt: zurichDateTime(day, str(form, "time")) ?? invalidTime(),
      backdated: form.get("backdated") === "on",
      notes: optStr(form, "notes"),
    }),
  );
}

async function status(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("agenda.edit");
  await runOnce(form, ctx, `/agenda?dia=${str(form, "day")}`, () => setAppointmentStatus(ctx, str(form, "id"), str(form, "status") as AppointmentStatus));
}

async function complete(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("agenda.edit");
  const day = str(form, "day");
  const id = str(form, "id");
  await runOnce(form, ctx, `/agenda?dia=${day}`, async () => {
    await completeAppointment(ctx, id);
    return can(ctx, "billing.view") ? invoiceForAppointment(ctx, id) : null;
  }, (inv) => (inv ? `/caja/${inv.id}` : `/agenda?dia=${day}&ok=1&t=${Date.now()}`));
}

export default async function Agenda({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const { ctx } = await requireCtx("agenda.view");
  await pageFault("agenda");
  const sp = await searchParams;
  const day = sp.dia ?? isoDay(new Date());
  const from = new Date(`${day}T00:00`);
  const to = new Date(from); to.setDate(to.getDate() + 1);
  const prev = new Date(from); prev.setDate(prev.getDate() - 1);

  const [appts, { practitioners, services, rooms }] = await Promise.all([
    listAppointments(ctx, from, to),
    listResources(ctx),
  ]);
  const edit = can(ctx, "agenda.edit");
  const billing = can(ctx, "billing.view");
  const cols = practitioners.filter((p) => p.role !== "OWNER" || p.gln || appts.some((a) => a.practitionerId === p.id));

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="h1">Agenda · {fDate(from)}</h1>
        <div className="flex flex-wrap gap-2">
          <Link className="btn-secondary" href={`/agenda?dia=${isoDay(prev)}`}>← Día anterior</Link>
          <Link className="btn-secondary" href="/agenda">Hoy</Link>
          <Link className="btn-secondary" href={`/agenda?dia=${isoDay(to)}`}>Día siguiente →</Link>
        </div>
      </div>

      {/* Móvil: un profesional debajo de otro. Tablet y escritorio: una columna por profesional, con
          desplazamiento lateral si no caben (p. ej. 5 o más). */}
      <div className="overflow-x-auto">
      <div className="grid gap-4 md:[grid-template-columns:var(--cols)]" style={{ "--cols": `repeat(${Math.max(cols.length, 1)}, minmax(220px, 1fr))` } as React.CSSProperties}>
        {cols.map((p) => (
          <section key={p.id} className="card p-3">
            <h2 className="mb-2 text-sm font-semibold">{p.name}</h2>
            <div className="space-y-2">
              {appts.filter((a) => a.practitionerId === p.id).map((a) => (
                <div key={a.id} className={`rounded-lg border p-2 text-sm ${a.status === "CANCELLED" || a.status === "NO_SHOW" ? "border-stone-200 opacity-50" : "border-brand-100 bg-brand-50"}`}>
                  <div className="flex justify-between">
                    <span className="font-medium">{fTime(a.startsAt)}–{fTime(a.endsAt)}</span>
                    <span className="text-xs text-stone-500">{STATUS_LABEL[a.status]}</span>
                  </div>
                  <Link href={`/pacientes/${a.patient.id}`} className="text-brand-700 hover:underline">
                    {a.patient.firstName} {a.patient.lastName}
                  </Link>
                  <div className="text-xs text-stone-500">{a.service.name}{a.room ? ` · ${a.room.name}` : ""}</div>
                  {a.notes && <div className="text-xs italic text-stone-500">{a.notes}</div>}
                  {edit && a.status !== "DONE" && a.status !== "CANCELLED" && a.status !== "NO_SHOW" && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {a.status === "BOOKED" && <StatusBtn id={a.id} day={day} s="CONFIRMED" label="Confirmar" />}
                      {a.status !== "ARRIVED" && <StatusBtn id={a.id} day={day} s="ARRIVED" label="Llegó" />}
                      <form action={complete}>
                        <input type="hidden" name="id" value={a.id} />
                        <input type="hidden" name="day" value={day} />
                        <button className="rounded bg-brand-600 px-2 py-0.5 text-xs text-white">Cerrar y facturar</button>
                      </form>
                      <StatusBtn id={a.id} day={day} s="NO_SHOW" label="No vino" confirm="¿Seguro que no vino?" />
                      <StatusBtn id={a.id} day={day} s="CANCELLED" label="Anular" confirm="¿Seguro que anulas la cita?" />
                    </div>
                  )}
                  {a.invoice && billing && (
                    <Link href={`/caja/${a.invoice.id}`} className="mt-1 block text-xs text-brand-700 underline">Ver factura</Link>
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
      </div>

      {edit && (
        <form action={create} className="card grid gap-3 md:grid-cols-6">
          <h2 className="h2 md:col-span-6">Nueva cita</h2>
          <input type="hidden" name="day" value={day} />
          <div className="md:col-span-2">
            {/* Buscador, no desplegable: con miles de fichas, el desplegable solo tenía las 100 primeras. */}
            <PatientPicker label={EDITION_INFO[ctx.edition].client} />
          </div>
          <div className="md:col-span-2">
            <label className="label">Servicio</label>
            <select name="serviceId" className="input" required>
              {services.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.durationMin} min)</option>)}
            </select>
          </div>
          <div>
            <label className="label">Profesional</label>
            <select name="practitionerId" className="input" required>
              {cols.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Sala</label>
            <select name="roomId" className="input">
              <option value="">—</option>
              {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Hora</label>
            <input type="time" name="time" step={300} min="06:00" max="21:55" defaultValue="09:00" className="input" required />
          </div>
          {day < isoDay(new Date()) && (
            <label className="flex items-center gap-2 text-sm md:col-span-6">
              <input type="checkbox" name="backdated" /> Es una cita ya hecha (este día ya pasó): la registro para facturarla
            </label>
          )}
          <div className="md:col-span-4">
            <label className="label">Nota interna</label>
            <input name="notes" className="input" />
            {ctx.edition === "BEAUTY" && <p className="mt-1 text-xs text-amber-800">No anotes datos de salud (alergias, embarazo, medicación…).</p>}
          </div>
          <div className="flex items-end"><button className="btn w-full">Reservar</button></div>
        </form>
      )}
    </div>
  );
}

function StatusBtn({ id, day, s, label, confirm }: { id: string; day: string; s: AppointmentStatus; label: string; confirm?: string }) {
  const cls = "rounded border border-stone-300 bg-white px-2 py-0.5 text-xs";
  return (
    <form action={status}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="day" value={day} />
      <input type="hidden" name="status" value={s} />
      {/* «No vino» y «Anular» no se deshacen: piden confirmar (ronda de 117 pruebas, 59 y 60). */}
      {confirm ? <ConfirmSubmit label={label} question={confirm} className={cls} /> : <button className={cls}>{label}</button>}
    </form>
  );
}
