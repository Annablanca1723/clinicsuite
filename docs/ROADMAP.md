# ClinicSuite: plan de fases

Objetivo: piloto en la clínica estética (con médicos) de un conocido, que factura también por
TARDOC. Plan único todo incluido (~299 CHF/mes, fundador 249). Sin hardware ni procesamiento de pagos.

## Fase 1a — Base del MVP (hecha)
- Agenda por profesional y sala, con control de solapes y servicios que exigen médico.
- Pacientes: ficha, alertas médicas, anamnesis con versiones, consentimientos con firma en tablet
  (copia del texto y huella sha256), notas clínicas con firma que bloquea.
- Inyectables: punto de inyección con producto, lote, zona y dosis; descuenta el lote; impide
  lotes caducados o sin existencias; lista de pacientes por lote para retiradas.
- Stock: productos, lotes con caducidad, entradas, ajustes con motivo, avisos de mínimo y caducidad.
- Caja: cerrar cita genera factura en borrador; líneas con IVA 8,1 % / 2,6 % / exento; numeración
  correlativa; cobros por método (efectivo, tarjeta, TWINT, transferencia); anulación sin borrar;
  cierre de caja del día. Facturas TARDOC validadas y preparadas para envío.
- Seguridad: roles, cifrado de campos clínicos, registro de accesos inalterable, exportación nLPD.
- Base estable: módulos separados con fronteras vigiladas por pruebas, avisos por eventos con
  transacción todo-o-nada, recorrido e2e en navegador y comprobación de salud (ver docs/ARQUITECTURA.md).

## Fase 1b — Listo para datos reales (antes del piloto)
- ✅ Doble factor obligatorio (TOTP) y gestión de usuarios desde la propia aplicación.
- Cumplimiento legal: cerrar los pendientes de [CUMPLIMIENTO.md](CUMPLIMIENTO.md) (DSFA, contratos,
  textos para pacientes, conservación por cantón, procedimiento de incidentes).
- Cada paso que pueda comprometer seguridad, datos, cumplimiento o estabilidad pasa por una revisión
  de especialista antes de integrarse.
- Alojamiento en Suiza (p. ej. Exoscale o Infomaniak), base de datos cifrada, copias en otro centro suizo,
  clave clínica en gestor de claves.
- ✅ Fotos clínicas (antes/después) cifradas antes de guardarse, sin metadatos, visibles solo para personal clínico
  y con cada visualización registrada. Falta el almacén de objetos en Suiza para producción.
- Factura privada con **QR-factura suiza** y envío por email.
- Importación de pacientes desde el programa actual de la clínica.
- **Estabilidad (requisito de anna: el sistema no puede caerse).** Objetivo 99,9 % o más de disponibilidad:
  - Al menos dos servidores de aplicación detrás de un balanceador, en dos zonas de un proveedor suizo;
    si uno cae, el otro sigue atendiendo. Comprobación de salud en `/api/health` (ya hecha).
  - Base de datos gestionada con réplica en espera y conmutación automática.
  - Copias de seguridad automáticas cifradas con recuperación a cualquier minuto (PITR) de los últimos
    30 días, copia diaria en un segundo centro suizo y prueba de restauración cada mes.
  - Monitorización 24/7 desde fuera (disponibilidad, errores, lentitud) con alertas por SMS/email,
    y página de estado para las clínicas.
  - Actualizaciones sin cortes (despliegue gradual con vuelta atrás automática) y en horario sin citas;
    pruebas automáticas obligatorias antes de cada despliegue (ya en CI).
  - Plan de contingencia: si se cae internet en la clínica, la agenda del día y las alertas médicas
    se pueden consultar en un resumen imprimible/descargado cada mañana.
  - Prueba de carga antes del piloto y ensayo de caída (apagar un servidor y comprobar que no se nota).
  - En el balanceador: límite de peticiones por IP al inicio de sesión, `TRUSTED_PROXY_HOPS` según los
    proxies reales y alerta si se repite `auth.login_blocked` (bloqueos de cuentas por terceros).
- Revisión con especialistas: nLPD, secreto médico, conservación por cantón, contrato de tratamiento
  de datos, y consulta Swissmedic sobre producto sanitario.

## Fase 2a — Comunicación con pacientes (pedido de anna, 11/12/2026)

Se construye **poco a poco, una función por PR**, después de cerrar la seguridad del acceso (PR 2)
y los bloqueantes legales de `docs/CUMPLIMIENTO.md`. Todo lo que envía mensajes a pacientes o lee
sus respuestas pasa antes por **revisión de especialista** (seguridad y legal).

### Pieza común: módulo `messaging` (se hace primero)
- Módulo nuevo y separado. Escucha eventos (`appointment.created`, `appointment.cancelled`,
  `appointment.completed`…) y **nunca** toca las tablas de agenda ni de pacientes directamente.
- **Cola de envíos en la base de datos** (tabla `OutboundMessage`): cada mensaje se guarda primero
  y un proceso aparte lo envía. Si WhatsApp o el email fallan, se reintenta con espera creciente y,
  tras varios fallos, pasa a la otra vía (WhatsApp → email → SMS). Nada se pierde y la agenda no
  se bloquea nunca por un envío. Clave única por mensaje para no mandar nada dos veces.
- **Consentimiento por canal** en la ficha (WhatsApp, email, SMS, cumpleaños/marketing por separado),
  con fecha y origen; baja con una palabra («BAJA») o un enlace.
- **Plantillas** en es/de/fr/it con el mínimo de datos: nunca el tratamiento ni datos de salud en el
  mensaje («Tienes cita mañana a las 10:30 en Clínica Lumen»). Las de WhatsApp se aprueban antes en Meta.
- Proveedores: WhatsApp Business Cloud API de Meta (o un proveedor suizo/UE que la revenda),
  email por un servicio con servidores en Suiza/UE, SMS suizo solo como reserva. Coste aproximado por
  recordatorio de WhatsApp: unos céntimos (plantilla de «utilidad»); desde el 1/10/2026 Meta cobra
  también los mensajes dentro de la ventana de 24 h, por eso se cuentan en el panel de la clínica.
- Registro de cada envío (cuándo, canal, estado), sin guardar el texto con datos personales más de lo necesario.

### 1. Recordatorios automáticos
- Por defecto, **el día anterior a una hora fija** (p. ej. 10:00) y otro opcional 2 h antes.
- El médico puede **programar** recordatorios propios desde la cita o la ficha
  («revisión en 2 semanas», «retoque en 4 meses»): se guardan como envío programado en la cola.
- Si la cita se mueve o se anula, los recordatorios pendientes se recalculan o se cancelan solos.
- Ajustes por clínica: horas, canales, idioma, días sin envíos (domingos/festivos).

### 2. Confirmar o anular con un toque
- El recordatorio lleva botones «Confirmo» / «No puedo ir» (WhatsApp) o un enlace firmado de un
  solo uso que caduca con la cita (email/SMS). La agenda muestra la cita como confirmada.
- «No puedo ir» libera el hueco y dispara la lista de espera.

### 3. Lista de espera que ofrece el hueco
- El paciente se apunta (recepción o, más adelante, reserva online) con servicio, profesional
  preferido y franjas posibles.
- Al cancelarse una cita, el sistema busca en la lista a quien encaje y le ofrece el hueco
  **uno a uno, por orden**, con un plazo (p. ej. 30 min). El primero que acepta se lo queda
  (bloqueo atómico en la base de datos: nunca dos personas en el mismo hueco). Si nadie acepta
  antes de X horas de la cita, se avisa a recepción.
- Recepción puede ver y saltarse la lista a mano.

### 4. Pequeñas cosas del día a día
- **Seguimiento tras el tratamiento**: mensaje al día siguiente («¿Cómo te encuentras?») con aviso
  a la clínica si responde con un problema.
- **Recordatorio de retoque**: p. ej. bótox a los 4 meses, rellenos a los 9–12 meses (configurable por servicio),
  con enlace para pedir cita.
- **Reserva de la siguiente cita** al cerrar la actual (sugerida según el servicio).
- **Cumpleaños**: felicitación (y regalo opcional) solo con consentimiento de marketing.
- **Encuesta de satisfacción** de 1 pregunta tras la visita; las muy buenas reciben el enlace a reseñas de Google.
- **Depósito o tarjeta para ausencias**: política de cancelación en el recordatorio, marca de
  «no se presentó» y cobro por enlace de pago de un proveedor externo (la clínica no guarda tarjetas;
  ClinicSuite no procesa pagos).
- **Anamnesis y consentimientos antes de la cita** por enlace seguro.
- Cada una se puede activar o desactivar por clínica.

### 5. Agente de atención por WhatsApp
- **Ámbito cerrado**: horarios, precios orientativos, ubicación, preparar la cita, pedir/mover/anular cita
  y apuntarse a la lista de espera. **Nunca** da consejo médico: ante cualquier pregunta clínica,
  urgencia o duda, pasa a una persona de la clínica (y en urgencias da el número de emergencias 144).
  Es lo que permite la política de Meta desde 2026 (asistentes al servicio de un negocio, no chatbots generales).
- Antes de mostrar o cambiar una cita, verifica que el número de WhatsApp es el de la ficha.
- Usa un modelo de IA con proveedor y contrato aceptables para datos de salud (encargo de tratamiento,
  sin uso para entrenar, preferiblemente Suiza/UE); solo recibe lo imprescindible.
- Todo queda en una **bandeja de conversaciones** para recepción, que puede intervenir en cualquier momento.
- Se lanza **detrás de un interruptor**: primero solo sugiere respuestas que recepción aprueba;
  después responde solo a preguntas frecuentes; las acciones sobre citas, al final.
- Requiere revisión de especialista (seguridad, nLPD/secreto médico y política de Meta) antes de activarse.

### Orden de construcción
1. Módulo `messaging` + consentimientos por canal + email (sin WhatsApp todavía).
2. Recordatorios del día anterior y programados por el médico.
3. Confirmar/anular con un toque.
4. Lista de espera.
5. WhatsApp Business (plantillas aprobadas) para todo lo anterior.
6. Pequeñas cosas, una a una.
7. Agente de WhatsApp en modo sugerencia → respuestas → acciones.

## Fase 2 — Piloto en marcha
- Conector TARDOC real con el servicio que use la clínica (Ärztekasse, MediData u otro).
- Reserva online en la web de la clínica y en Google.
- Bonos, suscripciones, tarjetas regalo y presupuestos.
- Envío de anamnesis y consentimiento al paciente antes de la cita.

## Fase 3 — El diferencial
- Fichaje, ausencias y comisiones a partir de citas cerradas.
- **Nóminas Swissdec** (certificación ELM).
- **Contabilidad suiza**: asientos automáticos desde caja, nómina y stock; conciliación bancaria
  ISO 20022 (camt.053); declaración de IVA.

## Fase 4 — Crecimiento
- App para pacientes (iOS/Android) con la marca de cada clínica.
- Web de la clínica generada desde el programa, reseñas de Google, campañas y automatizaciones.
- Informes y cuadro de mando; varias sedes.
- Perfiles para institutos de estética sin médico y, más adelante, dental.
