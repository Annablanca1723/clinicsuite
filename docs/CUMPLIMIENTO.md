# Cumplimiento legal: requisitos y cómo los cubre ClinicSuite

Documento de trabajo para revisar con especialistas (abogado/a de protección de datos y
derecho sanitario). **No es asesoramiento jurídico ni sustituye a un abogado.** Cada fila indica
la norma, qué pide, qué hace hoy el programa y qué falta. Estado: ✅ hecho · 🟡 parcial ·
⏳ pendiente · ⚖️ a decidir con especialista · 🚫 bloquea la entrada de datos reales.

Última revisión: 11/12/2026 (revisión de especialista en protección de datos y derecho
sanitario, contrastada con el código de la rama `piloto-2fa-usuarios`).

## 0. Quién es quién (aclara todo lo demás)

- **La clínica es la responsable del tratamiento** (nLPD art. 5 lit. j). Le corresponden la
  información al paciente, la evaluación de impacto, el registro de actividades, el aviso de
  brechas al PFPDT y responder a los derechos del paciente.
- **ClinicSuite es encargado del tratamiento** (art. 9) y, a efectos del secreto médico,
  auxiliar (*Hilfsperson*) de la clínica (art. 321 CP). Sus obligaciones propias: contrato de
  encargo, seguridad (art. 8), no usar los datos para fines propios, no subcontratar sin
  autorización previa de la clínica (art. 9 al. 3), avisar a la clínica de cualquier brecha lo
  antes posible (art. 24 al. 3) y llevar su propio registro de actividades como encargado
  (art. 12 al. 2).
- **Riesgo penal personal**: la nLPD multa hasta 250 000 CHF a la persona física responsable
  por, entre otras cosas, no cumplir los requisitos mínimos de seguridad (art. 61 lit. c),
  subcontratar sin cumplir el art. 9 (art. 61 lit. b) o revelar datos personales secretos
  conocidos por su profesión (art. 62). Esto aplica también al personal de ClinicSuite.

## Bloqueantes antes de meter datos de pacientes reales 🚫

Ya resuelto en `main`: caducidad de sesión por inactividad (30 min), fotos cifradas, notas de cita y zona de inyección cifradas, y registro de lecturas de listados, agenda y facturas.
Mientras no estén todos resueltos, el piloto solo puede usar datos ficticios.

1. **Alojamiento y claves**: proveedor en Suiza elegido; base de datos y copias cifradas; la
   clave clínica (`CLINICAL_DATA_KEY`) fuera del alcance del proveedor de alojamiento.
   Ningún dato real en GitHub, CI, entornos de desarrollo, registros de errores ni capturas.
2. **Contrato de encargo + cláusula de secreto profesional** firmado con la clínica (modelo
   FMH como referencia), con la lista de subencargados aprobada por la clínica y la
   devolución de datos al terminar el contrato.
3. **Evaluación de impacto (DSFA)** del piloto hecha por la clínica con apoyo de ClinicSuite,
   o al menos el análisis escrito de por qué no es necesaria (art. 22).
4. **Registro de accesos guardado aparte** (OPDo art. 4 al. 5): las lecturas ya se registran
   (PR #7); falta copiar el registro fuera del sistema principal y conservarlo al menos un año.
5. **Información al paciente y consentimientos** listos (información nLPD, consentimiento
   para enviar datos al servicio de facturación o a la caja, fotos, marketing).
6. **Procedimiento de brechas de seguridad** escrito, con responsables en ClinicSuite y en la
   clínica.
7. **Acceso del personal de ClinicSuite a datos de producción** prohibido por defecto; solo
   con autorización de la clínica, nominal y registrado. Acuerdos de confidencialidad firmados
   por todo el personal y proveedores con acceso.
8. ~~Texto libre sin cifrar~~ ✅ hecho: notas de cita, zona de inyección y motivos de stock cifrados (PR #7).
9. ~~Caducidad de sesión por inactividad~~ ✅ hecho (30 minutos, PR #2).

## 1. Protección de datos (nLPD / revDSG, en vigor desde el 1/9/2023, y OPDo / DSV)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Datos de salud = datos sensibles (art. 5 lit. c) | Protección reforzada | Cifrado AES-256-GCM de alertas, nº AVS, nº de asegurado, anamnesis, notas clínicas, firmas, secreto de doble factor y fotos clínicas (sin metadatos EXIF/GPS, zona cifrada), con clave separada | 🟡 **en claro también revelan salud**: nombre y contacto del paciente junto a servicios de la agenda (p. ej. «toxina botulínica»), dosis de inyecciones, líneas de factura (las notas de cita y la zona de inyección ya van cifradas). Falta: cifrado de disco de base y copias, clave en KMS/HSM en Suiza 🚫, almacén de fotos en Suiza |
| Seguridad adecuada (art. 8, OPDo art. 1-3) | Medidas técnicas y organizativas según el riesgo: confidencialidad, disponibilidad, integridad, trazabilidad | Roles y permisos, doble factor obligatorio, sesiones revocables, bloqueo 15 min tras 5 intentos, contraseña mínima de 12 caracteres (bcrypt), cabeceras de seguridad, aislamiento entre clínicas probado | 🟡 hecho: caducidad por inactividad (30 min), IP del registro solo de proxies de confianza (`TRUSTED_PROXY_HOPS`). Falta: copias de seguridad probadas y plan de recuperación; errores desconocidos se escriben en el log del servidor (`console.error`) y podrían contener datos; pruebas de intrusión externas antes de producción |
| Registro de accesos (OPDo art. 4) | Para datos sensibles a gran escala: registrar como mínimo las operaciones y los accesos (quién, qué, fecha y hora, destinatario). **Guardar al menos 1 año, separado del sistema**, y solo consultable para fines de control | Registro de solo inserción (trigger) de lecturas y vista de ficha e historia, exportaciones, inyecciones, firmas, facturas, usuarios e inicios de sesión | 🟡 **corregido**: antes figuraba ✅. Hecho (PR #7): lecturas de listado de pacientes, agenda, facturas, anamnesis y fotos, guardando solo identificadores. Falta: copia fuera del sistema principal 🚫 (el trigger impide cambios desde la aplicación, pero no a un administrador de la base); acceso al registro limitado a quien controla; ⚖️ si el piloto es «gran escala» (si no lo es, mantenerlo igualmente) |
| Reglamento de tratamiento (OPDo art. 5) | Responsable y encargado privados con datos sensibles a gran escala: documento con organización interna, procedimientos y medidas de seguridad | — | ⏳ **faltaba en la lista**. ⚖️ aplicabilidad al piloto; redactar el de ClinicSuite de todos modos |
| Privacidad desde el diseño y por defecto (art. 7) | Minimizar datos y accesos | Recepción no ve historia médica; esteticista no ve caja; marketing desactivado por defecto; fotos solo con consentimiento firmado y no revocado | 🟡 recepción sí ve la agenda con el servicio (dato de salud): ⚖️ aceptable por necesidad; **nº AVS**: ver fila propia |
| Número AVS (LAVS/AHVG art. 153b-153d) | Su uso sistemático fuera de la AVS solo está permitido a quien una ley autoriza | Campo cifrado y opcional en la ficha | ⏳ ⚖️ **nuevo**: no recogerlo para pacientes privados; solo si hace falta para facturar al seguro básico y con base legal confirmada |
| Deber de informar (art. 19-21) | Informar al recoger los datos: identidad de la clínica, finalidad, destinatarios (incl. ClinicSuite, servicio de facturación, caja), países extranjeros | — | ⏳ 🚫 texto de información al paciente (recepción, web y app) |
| Consentimiento para comunicar a terceros (art. 6 al. 7, art. 321 CP) | La clínica solo puede enviar datos a un servicio de facturación o cobro con consentimiento previo del paciente (salvo obligación legal) | — | ⏳ 🚫 **nuevo**: formulario de consentimiento (modelo PFPDT/FMH) y registrar en la ficha que se firmó y para qué |
| Derecho de acceso (art. 25, OPDo art. 16-19) | Entregar los datos y la información del art. 25 al. 2 (finalidad, plazo, destinatarios…), en 30 días, en principio gratis | Exportación completa (JSON) con registro | 🟡 falta: formato legible (PDF), autor de cada nota, carta con la información del art. 25 al. 2 |
| Portabilidad (art. 28) | Entrega en formato electrónico usual | Exportación JSON | 🟡 |
| Rectificación y supresión (art. 32) | Corregir datos inexactos; suprimir salvo obligación legal de conservar | Ficha editable; anamnesis por versiones; notas firmadas no se alteran (se añade nota nueva) | ✅ ⚖️ confirmar que la nota de corrección es suficiente y cómo responder a peticiones de borrado dentro del plazo de conservación |
| Encargado del tratamiento (art. 9) | Contrato; subencargados solo con autorización previa de la clínica | ClinicSuite actúa como encargado | ⏳ 🚫 contrato de encargo y cláusula de secreto con cada clínica; lista de subencargados (alojamiento, copias, email, SMS, WhatsApp, TARDOC); devolución completa de datos de la clínica al terminar (hoy solo existe exportación por paciente) |
| Comunicación al extranjero (art. 16-17, OPDo anexo 1) | Solo a países con protección adecuada o con garantías. EE. UU.: solo empresas certificadas en el Swiss-US DPF (desde el 15/9/2024) | Diseño: todo alojado en Suiza | ⏳ elegir proveedor suizo; WhatsApp (Meta), email y SMS: ⚖️ incluso con DPF, el secreto médico exige además que el proveedor no conozca la relación paciente-clínica sin consentimiento |
| Registro de actividades (art. 12, OPDo art. 24) | Inventario; exentas las empresas de menos de 250 empleados salvo datos sensibles a gran escala | — | ⏳ el de ClinicSuite como encargado (art. 12 al. 2) y un modelo para la clínica |
| Evaluación de impacto (art. 22-23) | Si hay alto riesgo; si el riesgo residual sigue alto, consultar al PFPDT | — | ⏳ 🚫 hacerla (o documentar por qué no) antes del piloto |
| Violaciones de seguridad (art. 24) | Clínica: avisar al PFPDT lo antes posible si hay alto riesgo. **ClinicSuite: avisar a la clínica lo antes posible** (al. 3) | El registro de accesos permite investigar | ⏳ 🚫 procedimiento, responsable y plazo interno (p. ej. 24 h a la clínica) |

## 2. Secreto profesional médico

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Art. 321 CP (StGB) | El personal médico y sus auxiliares guardan secreto. Ya el hecho de ser paciente de la clínica es secreto | Accesos nominales, mínimos por rol y registrados | 🟡 |
| Proveedores informáticos como auxiliares | Contrato de encargo + confidencialidad; el proveedor no debe poder leer los datos o debe estar obligado al secreto | Cifrado de campos con clave propia | ⏳ 🚫 clave fuera del alcance del alojamiento; cláusula de secreto; acceso de soporte solo autorizado y registrado; acuerdos de confidencialidad del personal |
| Sin proveedores sujetos a leyes extranjeras de acceso (p. ej. CLOUD Act) para datos sin cifrar | Recomendación de autoridades cantonales (Zúrich) | Diseño: proveedor suizo | ⏳ elección de proveedor; también para copias de seguridad, email y monitorización |
| Desarrollo y soporte | Nada de datos reales fuera de producción | Datos de demostración ficticios (Clínica Lumen) | ✅ mantener como regla escrita; GitHub y CI están en EE. UU. |

## 3. Documentación clínica y conservación

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Deber de documentar (leyes cantonales de salud) | Historia completa, fechada y atribuible | Notas con autor y fecha; firma que bloquea (trigger); anamnesis por versiones; consentimiento con copia del texto y huella sha256 | ✅ |
| Conservación mínima | 20 años desde el fin del tratamiento (art. 128a y 60 al. 1bis CO, en vigor desde 2020; FMH; PFPDT). Algunos cantones fijan 10, pero el plazo civil manda | `Clinic.retentionYears` por defecto 20 y la base de datos impide bajarlo (CHECK ≥ 20). El plazo se cuenta desde la ÚLTIMA actividad de la paciente de cualquier tipo: anamnesis, citas (cualquier estado), facturas y pagos, notas (creación, edición, firma), inyecciones, fotos, consentimientos | ✅ fotos · ⏳ resto de la historia · ⚖️ confirmar con el cantón de la clínica piloto que no exige otro plazo |
| Bloqueo legal (reclamación, requerimiento) | No destruir nada mientras haya una reclamación o un requerimiento abiertos | `ClinicalHold`: se activa solo al consultar fotos retiradas por «reclamación» o «autoridad»; solo dirección lo levanta; cualquier bloqueo activo impide la destrucción | ✅ |
| Destrucción al vencer (nLPD art. 6 al. 4) | Destruir o anonimizar, con registro, y sin errores irreversibles | `npm run conservacion`: primero lista por clínica las pacientes y fotos afectadas con una huella; solo destruye con `--clinica <id> --confirmar <huella>` y si la lista no ha cambiado. Marca y registra en la misma transacción (`photo.destroyed` con operador y plazo); borra el fichero después y reintenta si falla. Un error en una clínica no detiene las demás | ✅ fotos |
| Alcance actual de la destrucción (M3) | — | **Por ahora solo se destruyen las imágenes** de fotos clínicas. Notas, anamnesis, consentimientos, inyecciones y datos de la paciente se conservan; su destrucción o anonimización se hará en una fase posterior con la misma regla (última actividad + bloqueo legal + huella) | ⏳ |
| Copias de seguridad (M2) | La destrucción debe alcanzar también a las copias | Las copias de seguridad siguen conteniendo los ficheros destruidos hasta que caducan. Solución prevista antes de datos reales: una clave por fichero guardada fuera del almacén (KMS); al destruir se borra la clave y la copia queda ilegible («crypto-shredding»). Mientras tanto, la retención de las copias debe ser corta y documentada en el contrato de encargo | ⏳ 🚫 antes de datos reales |
| Conservación de facturas (CO art. 958f; LIVA art. 70) | 10 años | Facturas nunca se borran, solo se anulan | ✅ |
| Derecho del paciente a consultar su historia (leyes cantonales) | Copia a petición | Exportación nLPD | 🟡 PDF legible |

## 4. Medicamentos e inyectables

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Trazabilidad (LPTh / HMG) | Saber qué lote recibió cada paciente y actuar ante una alerta o retirada | Punto de inyección con producto, lote, zona y dosis; lista de pacientes por lote; bloqueo de lotes caducados | ✅ |
| Farmacovigilancia (LPTh art. 59) | Los profesionales deben notificar a Swissmedic efectos adversos graves o desconocidos (p. ej. toxina botulínica) | — | ⏳ **nuevo**: registrar efectos adversos en la historia y procedimiento de aviso |
| Toxina botulínica y rellenos: acto médico | Solo personal autorizado | Servicios «requiere médico» solo se asignan a médicos; enfermería inyecta bajo delegación; esteticistas no pueden registrar inyecciones | ✅ ⚖️ confirmar delegación a enfermería en el cantón del piloto |
| Ácido hialurónico (MepV / ODim, incluye productos sin finalidad médica del anexo XVI MDR) | Notificar incidentes graves a Swissmedic y al proveedor | Trazabilidad por lote | 🟡 ⏳ registro de incidencias y aviso |

## 5. Facturación y seguro básico

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| TARDOC y **tarifas ambulatorias por forfait** (desde el 1/1/2026, sustituyen a TARMED) y envío electrónico (Forum Datenaustausch) | Facturación correcta a las cajas | Validación mínima (códigos, GLN, caja) y preparación; envío por servicio existente | 🟡 ⏳ conector con el servicio de la clínica; contemplar forfaits, no solo TARDOC |
| Copia de la factura al paciente (LAMal art. 42 al. 3) | En tercero pagador, el paciente recibe copia | — | ⏳ ⚖️ **nuevo**: confirmar quién la envía (clínica o servicio de facturación) |
| Estética no cubierta por LAMal/KVG | No facturar a la caja tratamientos estéticos | Tipo de factura por servicio (privada o TARDOC) | ✅ ⚖️ revisar catálogo con la clínica |
| IVA (LIVA / MWSTG) | Tratamientos médicos exentos (art. 21 al. 2 ch. 3); estéticos al 8,1 %; datos obligatorios en factura | IVA por línea, desglose por tipo, nº IVA | 🟡 ⏳ QR-factura y revisión de menciones; ⚖️ frontera exento/gravado por servicio |
| Secreto en la factura | Mínimo de datos clínicos en facturas privadas y en lo que se envía al servicio de cobro | — | ⏳ ⚖️ **nuevo**: qué detalle de tratamiento poner en facturas privadas |
| Expediente electrónico del paciente (EPD) | Médicos admitidos a la LAMal desde el 1/1/2022 deben afiliarse a una comunidad EPD | — | ⏳ ⚖️ comprobar si afecta al médico del piloto; integración en fase posterior |

## 6. Comunicación y marketing

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Publicidad por email/SMS/WhatsApp (LCD/UWG art. 3 lit. o) | Consentimiento previo y baja fácil | Casilla de consentimiento, desactivada por defecto | 🟡 ⏳ registrar fecha, origen y texto del consentimiento; baja en cada mensaje; ⚖️ segmentar por tratamientos usa datos de salud: consentimiento expreso |
| Recordatorios de cita | Comunicación de servicio sin datos de salud; el proveedor de SMS/email es subencargado | — | ⏳ plantillas sin servicio ni datos clínicos; proveedor suizo |
| Envío de documentos | Historia, exportaciones o facturas con datos clínicos no por email sin cifrar | — | ⏳ **nuevo**: entrega en mano, portal seguro o email cifrado (p. ej. HIN) |
| Fotos clínicas | Consentimiento específico para cualquier uso fuera de la historia | Fotos solo con consentimiento firmado (plantilla de fotos), cifradas, sin metadatos, visibles solo para personal clínico y con registro de cada vista; retirar no borra | 🟡 ⏳ separación uso clínico/publicidad (consentimiento aparte para publicidad); almacén suizo |

## 7. Software y producto sanitario

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| ¿Es producto sanitario? (ODim / MepV, MDR) | Software con finalidad médica (diagnóstico, cálculo de dosis…) requiere conformidad | Solo gestión y documentación; no calcula dosis ni sugiere diagnósticos | ⚖️ confirmar y mantener esta línea; cualquier función de ayuda clínica o IA reabre la cuestión |

## 8. Pacientes de la UE (RGPD)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Aplicabilidad (art. 3.2 RGPD) | Solo si se ofrecen servicios dirigidos a personas en la UE o se las monitoriza | Clínica en Suiza tratando en Suiza: en principio nLPD. La nacionalidad o residencia del paciente no basta | ⚖️ revisar si la web, la app o el marketing se dirigen a la UE (idioma, moneda, anuncios) |

## Preguntas concretas para los especialistas humanos

Abogado/a de protección de datos y derecho sanitario:

1. ¿El piloto (una clínica, pocos médicos) es «gran escala» a efectos de OPDo art. 4 y 5 y de
   la evaluación de impacto? ¿Basta con un análisis escrito o hay que hacer la DSFA completa?
2. ¿Es suficiente el cifrado de campos con clave en un KMS suizo para que el proveedor de
   alojamiento no sea un riesgo de secreto profesional, o hace falta cifrar también nombres y
   agenda?
3. ¿Qué cláusulas mínimas debe tener el contrato de encargo con la clínica (responsabilidad,
   auditoría, subencargados, devolución y borrado al terminar)? ¿Sirven los modelos FMH?
4. ¿Puede la clínica guardar el número AVS de pacientes privados? ¿Y de pacientes del seguro
   básico?
5. ¿Qué consentimiento exacto necesita el paciente para que la clínica envíe datos al servicio
   de facturación (p. ej. Ärztekasse) y a las cajas? ¿Basta el modelo del PFPDT/FMH?
6. ¿Se pueden usar WhatsApp, SMS o email para recordatorios y marketing? ¿Con qué consentimiento
   y qué proveedores?
7. ¿Cómo se responde a una petición de borrado dentro del plazo de conservación?
8. ¿Es suficiente la nota de corrección para rectificar una nota clínica firmada?
9. ¿Hay que informar a los pacientes actuales de la clínica cuando se migren sus datos?

Especialista sanitario / cantón de la clínica piloto (confirmar primero el cantón):

10. Si el cantón exige un plazo de conservación distinto de los 20 años que aplica el programa, o un plazo máximo.
11. Qué actos estéticos puede delegar el médico en enfermería y con qué supervisión.
12. Si el médico del piloto está obligado a afiliarse a una comunidad EPD.
13. Si hay requisitos cantonales propios sobre alojamiento de datos de salud o subcontratación.
14. Tratamiento de menores (capacidad de discernimiento, consentimiento de los padres).

Fiscal / facturación:

15. Qué servicios de la clínica son tratamiento médico exento de IVA y cuáles estéticos al 8,1 %.
16. Qué detalle del tratamiento debe y puede figurar en las facturas privadas.

Seguridad informática:

17. Prueba de intrusión externa y revisión de la configuración de alojamiento antes de producción.

## Fuentes consultadas

- nLPD (RS 235.1) y OPDo (RS 235.11): texto oficial en Fedlex, https://www.fedlex.admin.ch (buscar por número RS)
- OPDo art. 4 (journalisation), texto: https://juriup.ch/lois/opdo/art-4/
- PFPDT, recomendación sobre el registro según la OPDo: https://www.edoeb.admin.ch/dam/edoeb/fr/Dokumente/datenschutz/Empfehlung%20Protokollierung%20nach%20DSV_FR.pdf.download.pdf/Empfehlung%20Protokollierung%20nach%20DSV_FR.pdf
- PFPDT, informe 2023/24 sobre información y consentimiento en consultas médicas: https://steigerlegal.ch/wp-content/uploads/2025/10/edoeb-taetigkeitsbericht-31-2023-2024-arzt-information-einwilligung-auszug.pdf
- PFPDT, guía de notificación de brechas (art. 24): https://www.edoeb.admin.ch/dam/de/sd-web/T64CAUyvAMcF/1_2%20Leitfaden%20des%20ED%C3%96B%20betreffend%20die%20Meldung%20von%20Datensicherheitsverletzungen%20und%20Information%20der%20Betroffenen%20nach%20Art.%2024%20DSG_DE.pdf
- Consejo Federal, Swiss-US Data Privacy Framework: https://www.admin.ch/gov/de/start/dokumentation/medienmitteilungen.msg-id-102054.html
- Cantón de Friburgo, uso sistemático del número AVS: https://www.fr.ch/de/staat-und-recht/transparenz-und-datenschutz/systematische-verwendung-der-ahv-nummer-durch-behoerden
- Cantón de Zúrich, «Datenschutz, Berufsgeheimnis und die Cloud»: https://www.zh.ch/de/wirtschaft-arbeit/wirtschaftsstandort/innovation-sandbox/phase-ii/medizinische-dokumentation/2-datenschutz-berufsgeheimnis-und-die-cloud.html
- FMH, guía del acuerdo de confidencialidad y de encargo de tratamiento: https://www.fmh.ch/files/pdf29/leitfaden-geheimhaltungs--und-auftragsbearbeitungsvereinbarung.pdf
- FMH, «Leitfaden für die Aufbewahrung und Archivierung»: https://www.fmh.ch/files/pdf28/leitfaden-fuer-die-aufbewahrung-und-archivierung.pdf
- OFSP, TARDOC y forfaits ambulatorios desde el 1/1/2026: https://www.bag.admin.ch/de/tardoc-und-ambulante-pauschalen
- eHealth Suisse, «Wer muss ein EPD anbieten»: https://www.e-health-suisse.ch/upload/documents/Factsheet_Wer_muss_ein_EPD_anbieten.pdf
