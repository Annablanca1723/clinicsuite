# Arquitectura: cómo se mantiene estable al crecer

ClinicSuite es un **monolito modular**: un solo programa, dividido en módulos con fronteras
estrictas. Es la opción más estable para esta etapa: menos piezas que se puedan caer que con
microservicios, pero con la misma separación. Si un módulo necesita escalar o desplegarse aparte
(p. ej. nóminas), se puede sacar más adelante sin reescribir, porque ya solo se habla por contratos.

## Módulos

| Módulo | Carpeta | Tablas propias | Puede usar |
|---|---|---|---|
| Pacientes | `src/modules/patients` | Patient, Anamnesis | — |
| Stock | `src/modules/inventory` | Product, Lot, StockMovement | — |
| Agenda | `src/modules/scheduling` | Appointment, Service, Room | Pacientes |
| Caja | `src/modules/billing` | Invoice, InvoiceLine, Payment, InvoiceCounter, CreditNote, CreditNoteLine, CreditNoteCounter | Pacientes |
| Clínico | `src/modules/clinical` | ClinicalNote, Consent, ConsentTemplate, InjectionRecord, ClinicalPhoto, ClinicalHold, InjectionVoid | Pacientes, Agenda, Stock |
| Protección de datos | `src/modules/privacy` | ExportRequest | todos (solo lectura, por sus entradas públicas) |
| Plataforma | `src/lib` | Clinic, User, Session, AuditLog, Job (cola) | — (no depende de ningún módulo) |

## Reglas (vigiladas por `tests/architecture.test.ts`)

1. **Entrada pública única.** Desde fuera de un módulo solo se importa `@/modules/<nombre>` (su `index.ts`).
2. **Dependencias declaradas y sin ciclos.** Un módulo solo usa los módulos de la tabla de arriba.
3. **Cada tabla tiene un dueño.** Solo el dueño la lee o escribe directamente; los demás piden los datos
   a su entrada pública. Toda tabla nueva tiene que asignarse a un dueño o la prueba falla.
4. **Las pantallas no tocan la base de datos.** Pasan siempre por los módulos (permisos, auditoría y reglas).
5. **Avisos entre módulos por eventos** (`src/lib/events.ts`), con contratos tipados. Ejemplo: la agenda
   publica `appointment.completed` y la caja crea la factura; nóminas podrá escuchar el mismo evento para
   las comisiones sin tocar la agenda. Los suscriptores corren en la misma transacción: si uno falla,
   no se guarda nada. Las conexiones se montan en `src/modules/wiring.ts`.

## Dos procesos: web y worker («en bloques»)

Lo que puede tardar más de unos segundos, gastar mucha memoria o hablar con un servicio de fuera **no se hace en la petición**:
se encola y lo hace el **worker** (`src/worker/main.ts`), otro contenedor con su propio límite de memoria.

- **Cola** (`src/lib/jobs.ts`, tabla `Job`): se encola con `enqueue(cola, datos, opciones, tx)` **dentro de la misma transacción**
  que el cambio que lo origina (si el cambio no se guarda, el trabajo no existe; si se guarda, no se pierde).
- Cada cola se declara con `defineQueue`: tiempo máximo por intento, intentos, espera creciente, cuántos a la vez en total y por clínica,
  y la forma de sus datos (zod). Agotados los intentos queda `DEAD`, visible y con alerta; nunca se pierde en silencio.
- Los manejadores tienen que poder **repetirse** sin efectos dobles (si el worker muere a mitad, otro lo retoma al vencer el plazo).
- El worker vuelve a leer los permisos de quien pidió el trabajo **al ejecutarlo** (`ctxForBackgroundUser`).
- Si el worker cae, la web sigue: los trabajos esperan. Si cae la web, el worker sigue.
- **Compatibilidad entre versiones:** el worker se despliega antes que la web y puede volver a la versión anterior.
  Un cambio en los datos de un trabajo tiene que poder leerlo también el worker anterior (añadir campos opcionales;
  nunca renombrar ni quitar). Para un cambio incompatible: cola nueva con otro nombre.

## Red de seguridad en cada cambio (CI)

Cada cambio pasa, antes de integrarse: comprobación de tipos, lint (incluye la regla de fronteras),
pruebas de reglas de negocio contra PostgreSQL real, pruebas de arquitectura, compilación y un
recorrido completo en navegador real (`e2e/`). Si algo falla, el cambio no entra.

## Ediciones: una sola base, dos productos

Cada clínica tiene una edición (`Clinic.edition`), y con ella se decide qué módulos y permisos existen. No hay código duplicado.

| | MEDICAL (ClinicSuite, clínicas con médico) | BEAUTY (SalonSuite, institutos de estética y peluquerías) |
|---|---|---|
| Módulos | todos | agenda, clientas, stock, caja, privacidad (sin `clinical`) |
| Roles | dirección, médico, enfermería, esteticista, recepción | dirección, esteticista/estilista, recepción |
| Datos de salud | sí: historia, anamnesis, inyecciones, fotos, consentimientos, alertas, AVS y caja | **ninguno** |
| Facturación | privada con IVA + TARDOC | privada con IVA |
| Conservación mínima | 20 años por prudencia (prescripción del art. 128a CO; el mínimo legal lo fija el cantón, a menudo 10) | 10 años (art. 958f CO) |

Cómo se impone, en tres capas:
1. **Permisos** (`src/lib/rbac.ts`). `can(ctx, permiso)` exige que el permiso lo tengan a la vez el rol y la edición. Toda función de negocio ya llama a `assertCan`, así que un módulo médico no responde en una clínica estética aunque alguien llame directamente a la acción.
2. **Reglas de negocio**: AVS, alertas y caja de seguro en la ficha; TARDOC; inyectables; roles.
3. **Base de datos** (migración `ediciones`). Los triggers rechazan cualquier escritura de datos de salud en una clínica BEAUTY, y que una clínica médica pase a estética. Aunque la aplicación tuviera un fallo, la edición estética no puede guardar datos de salud.

La edición se elige al dar de alta la clínica (`npm run alta:direccion -- --edicion medica|estetica`) y no tiene valor por defecto en el script. Una estética puede ampliarse a médica. Una médica no puede pasar a estética.

Un módulo nuevo indica en qué ediciones existe añadiendo sus permisos a `MEDICAL_ONLY` en `rbac.ts` si es solo médico.

## Añadir un módulo nuevo (p. ej. nóminas)

1. Crear `src/modules/payroll/` con su `index.ts`.
2. Declararlo en `ALLOWED_DEPS` y sus tablas en `OWNED_MODELS` (`tests/architecture.test.ts`).
3. Si reacciona a algo, suscribirse en `src/modules/wiring.ts`; no se modifica el módulo que publica.
4. Pruebas propias del módulo + ampliar el recorrido e2e si añade pantallas.
