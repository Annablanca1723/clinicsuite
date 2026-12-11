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
| Caja | `src/modules/billing` | Invoice, InvoiceLine, Payment, InvoiceCounter | Pacientes |
| Clínico | `src/modules/clinical` | ClinicalNote, Consent, ConsentTemplate, InjectionRecord | Pacientes, Agenda, Stock |
| Protección de datos | `src/modules/privacy` | — | todos (solo lectura, por sus entradas públicas) |
| Plataforma | `src/lib` | Clinic, User, Session, AuditLog | — (no depende de ningún módulo) |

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

## Red de seguridad en cada cambio (CI)

Cada cambio pasa, antes de integrarse: comprobación de tipos, lint (incluye la regla de fronteras),
pruebas de reglas de negocio contra PostgreSQL real, pruebas de arquitectura, compilación y un
recorrido completo en navegador real (`e2e/`). Si algo falla, el cambio no entra.

## Añadir un módulo nuevo (p. ej. nóminas)

1. Crear `src/modules/payroll/` con su `index.ts`.
2. Declararlo en `ALLOWED_DEPS` y sus tablas en `OWNED_MODELS` (`tests/architecture.test.ts`).
3. Si reacciona a algo, suscribirse en `src/modules/wiring.ts`; no se modifica el módulo que publica.
4. Pruebas propias del módulo + ampliar el recorrido e2e si añade pantallas.
