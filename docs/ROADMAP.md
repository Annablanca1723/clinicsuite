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

## Fase 2 — Piloto en marcha
- Conector TARDOC real con el servicio que use la clínica (Ärztekasse, MediData u otro).
- Recordatorios por WhatsApp Business API y email; SMS solo como reserva. Solo con consentimiento.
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
