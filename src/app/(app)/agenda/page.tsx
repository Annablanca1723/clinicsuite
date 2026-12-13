import "@/modules/wiring";
import { pageFault } from "@/lib/blocks";
import Link from "next/link";
import type { AppointmentStatus } from "@prisma/client";
import { requireCtx } from "@/lib/session";
import { EDITION_INFO } from "@/lib/edition";
import { completeAppointment, createAppointment, listAppointments, listResources, moveAppointment, setAppointmentStatus } from "@/modules/scheduling";
import { invoiceForAppointment } from "@/modules/billing";
import { PatientPicker } from "@/components/patient-picker";
import { can } from "@/lib/rbac";
import { runOnce, str, optStr } from "@/lib/actions";
import { fDate, fTime, isoDay, nextIsoDay, parseIsoDay, STATUS_LABEL, zurichDateTime, zurichDayStart } from "@/lib/format";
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

async function move(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("agenda.edit");
  const day = str(form, "day");
  const to = str(form, "toDay");
  const version = Number(str(form, "version"));
  await runOnce(form, ctx, `/agenda?dia=${day}`, () =>
    moveAppointment(ctx, str(form, "id"), {
      startsAt: zurichDateTime(to, str(form, "toTime")) ?? invalidTime(),
      practitionerId: optStr(form, "toPractitionerId"),
      roomId: form.has("toRoomId") ? optStr(form, "toRoomId") : undefined,
      expectedVersion: Number.isInteger(version) ? version : null,
    }), () => `/agenda?dia=${parseIsoDay(to) ?? day}&ok=1&t=${Date.now()}`);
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
  // Día siempre en hora suiza; una fecha imposible en la URL vuelve a hoy.
  const day = parseIsoDay(sp.dia) ?? isoDay(new Date());
  const week = sp.vista === "semana";
  // La semana empieza el lunes.
  const weekDays = (() => {
    const dow = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
    let d = day;
    for (let i = 0; i < dow; i++) d = prevIsoDay(d);
    return Array.from({ length: 7 }, (_, i) => { let x = d; for (let j = 0; j < i; j++) x = nextIsoDay(x); return x; });
  })();
  const firstDay = week ? weekDays[0] : day;
  const lastDay = week ? weekDays[6] : day;
  const from = zurichDayStart(firstDay);
  const to = zurichDayStart(nextIsoDay(lastDay));
  const stepBack = week ? prevIsoDay(weekDays[0], 7) : prevIsoDay(day);
  const stepFwd = week ? nextIsoDay(weekDays[6]) : nextIsoDay(day);
  const q = (d: string) => `/agenda?dia=${d}${week ? "&vista=semana" : ""}`;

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
        <h1 className="h1">Agenda · {week ? `semana del ${fDate(zurichDayStart(weekDays[0]))} al ${fDate(zurichDayStart(weekDays[6]))}` : fDate(zurichDayStart(day))}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Link className="btn-secondary" href={q(stepBack)}>{week ? "← Semana anterior" : "← Día anterior"}</Link>
          <Link className="btn-secondary" href={week ? "/agenda?vista=semana" : "/agenda"}>Hoy</Link>
          <Link className="btn-secondary" href={q(stepFwd)}>{week ? "Semana siguiente →" : "Día siguiente →"}</Link>
          {/* Ir a una fecha concreta con el calendario del navegador (ronda de 117 pruebas, 62). */}
          <form action="/agenda" method="get" className="flex items-center gap-1" data-testid="go-to-date">
            <input type="date" name="dia" defaultValue={day} className="input w-40" aria-label="Ir a la fecha" />
            {week && <input type="hidden" name="vista" value="semana" />}
            <button className="btn-secondary">Ir</button>
          </form>
          <Link className="btn-secondary" href={week ? `/agenda?dia=${day}` : `/agenda?dia=${day}&vista=semana`} data-testid="toggle-week">{week ? "Ver día" : "Ver semana"}</Link>
        </div>
      </div>

      {week && (
        // Vista de semana (ronda de 117 pruebas, 63): un día por columna; al pulsar un día se abre su agenda.
        <div className="overflow-x-auto" data-testid="week-view">
          <div className="grid min-w-[900px] grid-cols-7 gap-2">
            {weekDays.map((d) => {
              const start = zurichDayStart(d), end = zurichDayStart(nextIsoDay(d));
              const dayAppts = appts.filter((a) => a.startsAt >= start && a.startsAt < end);
              return (
                <section key={d} className={`card p-2 ${d === isoDay(new Date()) ? "ring-2 ring-brand-300" : ""}`}>
                  <Link href={`/agenda?dia=${d}`} className="mb-1 block text-sm font-semibold text-brand-700 underline">
                    {start.toLocaleDateString("es-CH", { timeZone: "Europe/Zurich", weekday: "short", day: "2-digit", month: "2-digit" })}
                  </Link>
                  <div className="space-y-1">
                    {dayAppts.length === 0 && <div className="text-xs text-stone-400">Sin citas</div>}
                    {dayAppts.map((a) => (
                      <div key={a.id} className={`rounded border p-1 text-xs ${a.status === "CANCELLED" || a.status === "NO_SHOW" ? "border-stone-200 opacity-50" : "border-brand-100 bg-brand-50"}`}>
                        <div className="font-medium">{fTime(a.startsAt)} · {a.practitioner.name}</div>
                        <div>{a.patient.firstName} {a.patient.lastName}</div>
                        <div className="text-stone-500">{a.service.name}</div>
                      </div>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      )}

      {!week && <>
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
                  {edit && (a.status === "BOOKED" || a.status === "CONFIRMED") && (
                    // Mover sin anular (ronda de 117 pruebas, 64): otro día, hora, profesional o sala.
                    <details className="mt-2" data-testid="move-appointment">
                      <summary className="cursor-pointer text-xs text-brand-700 underline">Mover</summary>
                      <form action={move} className="mt-1 space-y-1">
                        <input type="hidden" name="id" value={a.id} />
                        <input type="hidden" name="day" value={day} />
                        <input type="hidden" name="version" value={a.version} />
                        <div className="flex gap-1">
                          <input type="date" name="toDay" defaultValue={isoDay(a.startsAt)} min={isoDay(new Date())} className="input text-xs" required aria-label="Nuevo día" />
                          <input type="time" name="toTime" step={300} min="06:00" max="21:55" defaultValue={fTime(a.startsAt)} className="input text-xs" required aria-label="Nueva hora" />
                        </div>
                        <select name="toPractitionerId" defaultValue={a.practitionerId} className="input text-xs" aria-label="Profesional">
                          {cols.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        </select>
                        <select name="toRoomId" defaultValue={a.roomId ?? ""} className="input text-xs" aria-label="Sala">
                          <option value="">Sin sala</option>
                          {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                        </select>
                        <button className="rounded bg-brand-600 px-2 py-0.5 text-xs text-white">Mover cita</button>
                      </form>
                    </details>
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
      </>}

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
          {week && <p className="text-xs text-stone-500 md:col-span-6">La cita se reserva para el día {fDate(zurichDayStart(day))}: para otro día, ábrelo desde la semana.</p>}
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

/** Día anterior (o n días antes) a «AAAA-MM-DD», sin depender de la zona horaria del servidor. */
function prevIsoDay(day: string, n = 1): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
