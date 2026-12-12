import Link from "next/link";
import { redirect } from "next/navigation";
import { requireCtx } from "@/lib/session";
import { clearNotice, readNotice, setNotice } from "@/lib/auth";
import { activeLegalHold, assertRetractedViewer, listRetractedPhotos, releaseLegalHold, RETRACT_REASONS, RETRACTED_ACCESS_REASONS } from "@/modules/clinical";
import { BusinessError } from "@/lib/errors";
import { run, str } from "@/lib/actions";
import { fDate, fDateTime } from "@/lib/format";
import { Flash } from "@/components/flash";
import { isPhysician } from "@/lib/rbac";

// Fotos retiradas: no se muestran en la ficha, pero se conservan. Solo dirección o un médico las
// consultan, indicando el motivo; la consulta y su motivo quedan en el registro de accesos.
const PREFIX = "retiradas";

async function open(form: FormData) {
  "use server";
  const { ctx, sessionId } = await requireCtx("clinical.view");
  const id = str(form, "id");
  const reason = str(form, "reason").trim();
  await run(`/pacientes/${id}/fotos-retiradas`, async () => {
    await assertRetractedViewer(ctx, id);
    if (!Object.hasOwn(RETRACTED_ACCESS_REASONS, reason)) throw new BusinessError("Indica el motivo de la consulta");
    await setNotice(sessionId, `${PREFIX}|${id}|${reason}`);
  }, `/pacientes/${id}/fotos-retiradas`);
}

async function release(form: FormData) {
  "use server";
  const { ctx } = await requireCtx("clinical.view");
  const id = str(form, "id");
  await run(`/pacientes/${id}/fotos-retiradas`, () => releaseLegalHold(ctx, id));
}

async function close(form: FormData) {
  "use server";
  const { sessionId } = await requireCtx("clinical.view");
  await clearNotice(sessionId);
  redirect(`/pacientes/${str(form, "id")}`);
}

export default async function RetractedPhotos({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) {
  const { ctx, sessionId } = await requireCtx("clinical.view");
  const { id } = await params;
  const sp = await searchParams;
  if (!isPhysician(ctx)) {
    await assertRetractedViewer(ctx, id).catch(() => undefined); // deja el intento en el registro
    return <p className="text-sm text-stone-600">Solo un médico puede consultar fotos retiradas.</p>;
  }
  const hold = await activeLegalHold(ctx, id);
  const notice = await readNotice(sessionId);
  const [prefix, patientId, ...rest] = notice?.split("|") ?? [];
  const reason = prefix === PREFIX && patientId === id ? rest.join("|") : null;
  const photos = reason ? await listRetractedPhotos(ctx, id, reason) : null;

  return (
    <div className="space-y-4">
      <Flash sp={sp} />
      <Link href={`/pacientes/${id}`} className="text-sm underline">← Volver a la ficha</Link>
      <h1 className="h1">Fotos retiradas</h1>
      {hold && (
        <div className="card max-w-lg space-y-2 border-amber-300 bg-amber-50 text-sm">
          <p><b>Bloqueo legal activo</b> desde {fDate(hold.createdAt)} ({RETRACTED_ACCESS_REASONS[hold.reason as "CLAIM" | "AUTHORITY"]}). No se destruirá ningún dato de esta paciente mientras dure.</p>
          {ctx.role === "OWNER" && (
            <form action={release}><input type="hidden" name="id" value={id} /><button className="btn-secondary">Levantar el bloqueo (reclamación o requerimiento cerrado)</button></form>
          )}
        </div>
      )}
      {!photos ? (
        <form action={open} className="card max-w-lg space-y-2">
          <p className="text-sm text-stone-600">Solo dirección o un médico. Indica para qué las consultas: quedará en el registro de accesos.</p>
          <input type="hidden" name="id" value={id} />
          <select name="reason" required className="input" defaultValue="">
            <option value="" disabled>Motivo de la consulta</option>
            {Object.entries(RETRACTED_ACCESS_REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <button className="btn">Consultar</button>
        </form>
      ) : (
        <>
          <p className="text-sm text-stone-600">Motivo registrado: <b>{RETRACTED_ACCESS_REASONS[reason as keyof typeof RETRACTED_ACCESS_REASONS]}</b>. {photos.length} foto(s).</p>
          <div className="flex flex-wrap gap-3">
            {photos.map((p) => (
              <figure key={p.id} className="w-56">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={p.image} alt="Foto retirada" className="h-56 w-56 rounded-lg border border-stone-200 object-cover" />
                <figcaption className="mt-1 text-xs text-stone-600">{RETRACT_REASONS[p.retractReason]} · tomada {fDate(p.takenAt)} · retirada {fDateTime(p.retractedAt)}{p.zone ? ` · ${p.zone}` : ""}{p.note ? ` · ${p.note}` : ""}</figcaption>
              </figure>
            ))}
          </div>
          <form action={close}><input type="hidden" name="id" value={id} /><button className="btn-secondary">Cerrar la consulta</button></form>
        </>
      )}
    </div>
  );
}
