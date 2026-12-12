# Cumplimiento legal: requisitos y cómo los cubre ClinicSuite

Documento de trabajo para revisar con especialistas (abogado/a de protección de datos y
derecho sanitario). **No es asesoramiento jurídico.** Cada fila indica la norma, qué pide,
qué hace hoy el programa y qué falta. Estado: ✅ hecho · 🟡 parcial · ⏳ pendiente · ⚖️ a decidir con especialista.

Última revisión: 11/12/2026.

## 0. Ediciones

Este documento trata de la **edición médica** (ClinicSuite).

La **edición estética** (SalonSuite, para institutos de estética y peluquerías) **no tiene módulos ni campos de salud**: ni historia clínica, anamnesis, alertas médicas, inyecciones, fotos clínicas o consentimientos médicos, ni AVS, caja de seguro o TARDOC. La base de datos lo impide con triggers, y una paciente no puede cambiar de clínica.

**Límite honesto: los textos libres no se pueden controlar técnicamente.** Son la nota de la cita, el nombre de un servicio, las líneas de factura, los productos y los motivos. Alguien puede escribir «alergia al tinte, embarazada», y ningún trigger lo distingue. Por eso:
- la pantalla avisa junto a la nota de la cita: «No anotes datos de salud»;
- el contrato del instituto prohíbe anotar datos de salud en el programa;
- si aun así se anotan, **son datos sensibles** (art. 5 lit. c nLPD) y el instituto responde de ellos. Las notas de cita van cifradas igualmente.

Con esa salvedad, a la edición estética no le aplican el secreto médico (art. 321 CP) ni la conservación clínica de 20 años. Sí le aplican:
- la nLPD general: datos personales de clientas, deber de información, derecho de acceso (exportación solo por dirección) y de supresión;
- el deber de discreción profesional del art. 62 nLPD (⚖️ mencionarlo en el contrato);
- las reglas de marketing (consentimiento para comunicaciones).

| Conservación en la edición estética | Plazo | Estado |
|---|---|---|
| Libros y justificantes contables, facturas incluidas (art. 958f CO; art. 70 LIVA) | 10 años desde el cierre del ejercicio (`retentionYears`, CHECK ≥ 10) | ✅ el plazo; ⏳ el proceso |
| Ficha, citas, notas y consentimiento de marketing de la clienta (art. 6 apdo. 4 nLPD) | Se borran o anonimizan cuando dejan de ser necesarios. ⚖️ Propuesta: 3 años desde la última visita, o antes si la clienta lo pide (art. 30 y 32 nLPD), conservando la factura | ⏳ **bloqueante antes de la primera clienta real de un instituto** (M1 de la revisión de la PR 9). Candado: en producción, `alta:direccion --edicion estetica` se rechaza hasta que exista |

⚖️ Para revisar: anotar alergias o contraindicaciones (p. ej. la prueba del tinte o de la cera) es tratar datos de salud. Si un instituto lo necesita, habrá que diseñarlo aparte, por ejemplo con una casilla «prueba de alergia hecha» sin detalle.

Producción (B1): los triggers solo protegen si el usuario de base de datos de la aplicación no es superusuario ni dueño de las tablas. Si lo fuera, podría desactivarlos. Lo mismo vale para el registro inalterable. Hay que comprobarlo al preparar el servidor.

## 1. Protección de datos (nLPD / revDSG, en vigor desde el 1/9/2023, y OPDo / DSV)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Número AVS (art. 153c LAVS) | Uso sistemático solo con base legal: la de la LAMal es facturar a la caja | La ficha solo guarda caja, nº de asegurado y AVS si está marcada «factura al seguro básico» (CHECK en base de datos); quitar la marca los borra; sin ella no hay factura TARDOC. Al emitir una factura TARDOC se copian en ella, cifrados, caja, nº de asegurado y AVS (trigger: obligatorios al emitir e inalterables después), para conservarla 10 años (art. 958f CO) aunque la ficha pierda la marca; esa copia se destruye con la factura al final de su plazo (⏳ proceso de destrucción de facturas) | ✅ ⚖️ confirmar con el abogado (también LAA/LAI/LAM) |
| Datos de salud = datos sensibles (art. 5 lit. c) | Protección reforzada | Cifrado AES-256-GCM de alertas, nº AVS, nº de asegurado, anamnesis, notas, firmas y secreto de doble factor, con clave separada | 🟡 falta: fotos, cifrado de disco de la base y copias, clave en gestor de claves (HSM/KMS) en Suiza |
| Seguridad adecuada (art. 8, OPDo art. 1-6) | Medidas técnicas y organizativas | Roles y permisos, doble factor obligatorio, sesiones revocables, bloqueo tras 5 intentos, cabeceras de seguridad, aislamiento entre clínicas probado | 🟡 falta: pruebas de intrusión externas, política de contraseñas revisada, caducidad por inactividad |
| Registro de accesos (OPDo art. 4) | Para datos sensibles a gran escala: registrar lectura, escritura y borrado | Registro inalterable (trigger en base de datos) de vistas de ficha e historia, exportaciones, inyecciones, firmas, facturas, inicios de sesión | ✅ ⚖️ confirmar plazo de conservación del propio registro (OPDo: al menos 1 año) |
| Privacidad desde el diseño y por defecto (art. 7) | Minimizar datos y accesos | Recepción no ve historia médica; esteticista no ve caja; sin borrado de historia; consentimientos de marketing y fotos desactivados por defecto | ✅ |
| Deber de informar (art. 19-21) | Informar al paciente al recoger sus datos | — | ⏳ texto de información al paciente (en recepción, web y app) |
| Derecho de acceso (art. 25) | Entregar todos sus datos, normalmente en 30 días | Exportación completa del paciente (JSON) con registro | 🟡 falta formato legible (PDF) |
| Portabilidad (art. 28) | Entrega en formato electrónico usual | Exportación JSON | 🟡 |
| Rectificación (art. 32) | Corregir datos inexactos | Ficha editable; anamnesis por versiones; notas firmadas no se alteran (se añade nota nueva) | ✅ ⚖️ confirmar que la nota de corrección es suficiente |
| Encargado del tratamiento (art. 9) | Contrato con quien trata datos por cuenta de la clínica | ClinicSuite actúa como encargado | ⏳ contrato de encargo (DPA) con cada clínica; lista de subencargados (alojamiento, email, WhatsApp, TARDOC) |
| Comunicación al extranjero (art. 16-17) | Solo a países con protección adecuada o con garantías | Diseño: todo alojado en Suiza | ⏳ elegir proveedor suizo; WhatsApp (Meta) y email implican transferencia: ⚖️ |
| Registro de actividades de tratamiento (art. 12) | Inventario de tratamientos | — | ⏳ redactar para ClinicSuite y modelo para clínicas |
| Evaluación de impacto (art. 22) | Obligatoria si hay alto riesgo (datos de salud a gran escala) | — | ⏳ ⚖️ hacerla antes del piloto con datos reales |
| Violaciones de seguridad (art. 24) | Avisar al PFPDT/EDÖB lo antes posible si hay alto riesgo | Registro de accesos permite investigar | ⏳ procedimiento de incidentes y responsable |

## 2. Secreto profesional médico

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Art. 321 CP (StGB) | El personal médico y sus auxiliares guardan secreto | Accesos nominales, mínimos por rol y registrados | 🟡 |
| Proveedores informáticos como auxiliares | El proveedor no debe poder leer los datos, o estar integrado y obligado por contrato de confidencialidad | Cifrado de campos con clave propia | ⏳ clave fuera del alcance del proveedor de alojamiento (HSM/KMS bajo control de ClinicSuite en Suiza); cláusula de secreto en contratos; ⚖️ |
| Sin proveedores sujetos a leyes extranjeras de acceso (p. ej. CLOUD Act) para datos sin cifrar | Recomendación de autoridades cantonales | Diseño: proveedor suizo | ⏳ elección de proveedor |

## 3. Documentación clínica y conservación

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Deber de documentar (leyes cantonales de salud) | Historia completa, fechada y atribuible | Notas con autor y fecha; firma que bloquea (trigger en base de datos); anamnesis por versiones; consentimiento con copia del texto y huella sha256 | ✅ |
| Consentimiento informado antes del tratamiento (deber de información del médico; art. 28 CC y leyes cantonales de salud) | Informar y obtener el consentimiento antes de intervenir; poder probarlo | No se registra una inyección sin un consentimiento firmado en la tablet (PNG con trazo real), no revocado y vigente que cubra ese producto; el texto entero se muestra antes de firmar y se comprueba que el firmado es el mostrado. **Prueba inalterable (triggers):** un consentimiento no se borra ni se cambia, solo se revoca una vez; guarda copia del texto, de los productos y de la versión de la plantilla, y una huella sha256 de paciente + texto + nombre + fecha + firma, repetida en el registro inalterable. Una plantilla con firmas no se cambia: se crea una versión nueva. **Validez:** 12 meses por defecto, configurable por clínica (1–60, `Clinic.consentValidityMonths`); una versión nueva marcada como «cambio importante» obliga a firmar otra vez. **Vínculo:** cada inyección guarda su `consentId` y la base comprueba, con bloqueo de fila, que es de la paciente, cubre el producto, no está revocado ni caducado (una revocación simultánea espera o hace fallar la inyección). Al inyectar se ven la fecha de la última anamnesis (o «No hay anamnesis registrada»), la alerta de la ficha y las respuestas anotadas sobre alergias, anticoagulantes, medicación, embarazo, autoinmunes, herpes y tratamientos previos, y hay que marcar que se han revisado | ✅ ⚖️ plazo de 12 meses y textos de plantillas a confirmar con el médico del piloto y un abogado sanitario; firma del representante legal en menores ⏳; `VALIDATE CONSTRAINT` de firma e inyección antes del primer dato real ⏳ |
| Conservación mínima | 20 años desde el fin del tratamiento (art. 128a y 60 al. 1bis CO, en vigor desde 2020; FMH; EDÖB). Algunos cantones fijan 10, pero el plazo civil manda | `Clinic.retentionYears` por defecto 20 y la base de datos impide bajarlo (CHECK ≥ 20). El plazo se cuenta desde la ÚLTIMA actividad de la paciente de cualquier tipo: anamnesis, citas (cualquier estado), facturas y pagos, notas (creación, edición, firma), inyecciones, fotos, consentimientos | ✅ fotos · ⏳ resto de la historia |
| Bloqueo legal (reclamación, requerimiento) | No destruir nada mientras haya una reclamación o un requerimiento abiertos | `ClinicalHold`: se activa solo al consultar fotos retiradas por «reclamación» o «autoridad»; solo dirección lo levanta; cualquier bloqueo activo impide la destrucción | ✅ |
| Destrucción al vencer | Destruir o anonimizar, con registro, y sin errores irreversibles | `npm run conservacion`: primero lista por clínica las pacientes y fotos afectadas con una huella; solo destruye con `--clinica <id> --confirmar <huella>` y si la lista no ha cambiado. Marca y registra en la misma transacción (`photo.destroyed` con operador y plazo); borra el fichero después y reintenta si falla. Un error en una clínica no detiene las demás | ✅ fotos |
| Alcance actual de la destrucción (M3) | — | **Por ahora solo se destruyen las imágenes** de fotos clínicas. Notas, anamnesis, consentimientos, inyecciones y datos de la paciente se conservan; su destrucción o anonimización se hará en una fase posterior con la misma regla (última actividad + bloqueo legal + huella) | ⏳ |
| Copias de seguridad (M2) | La destrucción debe alcanzar también a las copias | Las copias de seguridad siguen conteniendo los ficheros destruidos hasta que caducan. Solución prevista antes de datos reales: una clave por fichero guardada fuera del almacén (KMS); al destruir se borra la clave y la copia queda ilegible («crypto-shredding»). Mientras tanto, la retención de las copias debe ser corta y documentada en el contrato de encargo | ⏳ antes de datos reales |
| Conservación de facturas y contabilidad (CO art. 958f) | 10 años | Facturas nunca se borran, solo se anulan | ✅ |
| Derecho del paciente a consultar su historia | Copia a petición | Exportación nLPD | 🟡 PDF legible |

## 4. Medicamentos e inyectables

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Trazabilidad (LPTh / HMG; obligaciones de vigilancia) | Saber qué lote recibió cada paciente y poder actuar ante una alerta o retirada | Punto de inyección con producto, lote, zona y dosis; lista de pacientes por lote; bloqueo de lotes caducados | ✅ |
| Toxina botulínica y rellenos: acto médico | Solo personal autorizado | Servicios marcados "requiere médico" solo se asignan a médicos; enfermería inyecta bajo delegación; esteticistas no pueden registrar inyecciones | ✅ ⚖️ confirmar delegación a enfermería por cantón |
| Ácido hialurónico como producto sanitario (MepV / MDR) | Vigilancia e incidencias | Trazabilidad por lote | 🟡 ⏳ registro de incidencias/efectos adversos y aviso a Swissmedic |

## 5. Facturación y seguro básico

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| TARDOC (tarifa ambulatoria desde 1/1/2026) y envío electrónico (Forum Datenaustausch) | Facturación correcta a las cajas | Validación mínima (códigos, GLN, caja) y preparación; envío por servicio existente | 🟡 ⏳ conector con el servicio de la clínica |
| Estética no cubierta por LAMal/KVG | No facturar a la caja tratamientos estéticos | Tipo de factura por servicio (privada o TARDOC) | ✅ ⚖️ revisar catálogo de servicios con la clínica |
| IVA (LIVA / MWSTG) | Tratamientos médicos exentos; estéticos al 8,1 %; datos obligatorios en factura | IVA por línea, desglose por tipo, nº IVA de la clínica | 🟡 ⏳ QR-factura y revisión de menciones obligatorias |
| Expediente electrónico del paciente (EPD) | Médicos admitidos a la LAMal desde el 1/1/2022 deben estar afiliados a una comunidad EPD (art. 37 al. 3 LAMal) | — | ⏳ ⚖️ comprobar si afecta al médico del piloto; integración EPD en fase posterior |

## 6. Comunicación y marketing

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Publicidad por email/SMS/WhatsApp (LCD/UWG art. 3 lit. o) | Consentimiento previo y baja fácil | Casilla de consentimiento de marketing, desactivada por defecto | 🟡 ⏳ registro de fecha/origen del consentimiento y baja en cada mensaje |
| Recordatorios de cita | Comunicación de servicio, sin datos de salud en el texto | — | ⏳ plantillas sin datos clínicos |
| Fotos clínicas | Consentimiento específico para cualquier uso fuera de la historia | Casilla de uso de fotos; plantilla de consentimiento de fotos | 🟡 ⏳ almacenamiento cifrado y separación uso clínico/publicidad |

## 7. Software y producto sanitario

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| ¿Es producto sanitario? (MedDO / MepV, MDCG 2019-11) | Software con finalidad médica (diagnóstico, cálculo de dosis, detección de contraindicaciones…) requiere conformidad | **Finalidad prevista: documentación y gestión. No da apoyo a decisiones diagnósticas ni terapéuticas. Los avisos reproducen, sin interpretarlo, lo que ha registrado el personal clínico** (esta frase va también en el contrato). La casilla de revisión es un acuse de lectura que aparece siempre, sin depender del producto ni de la gravedad. **No añadir sin nueva valoración:** cruce producto-alergia, semáforos o puntuaciones de riesgo, dosis máximas o recomendadas, intervalos mínimos como bloqueo, interacciones, palabras como «contraindicado» o «apto» | ✅ revisión PR 11 · mantener esta línea en el diseño |

## 8. Pacientes de la UE (RGPD)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Aplicabilidad (art. 3.2 RGPD) | Solo si se ofrecen servicios dirigidos a personas en la UE o se las monitoriza | Clínica en Suiza tratando en Suiza: en principio nLPD | ⚖️ revisar si la web/marketing se dirige a la UE |

## Próximos pasos sugeridos para la revisión

1. Evaluación de impacto (DSFA) del piloto.
2. Contrato de encargo y cláusula de secreto profesional; lista de subencargados.
3. Elección del alojamiento suizo y gestión de claves.
4. Textos: información al paciente, consentimientos (tratamiento, fotos, marketing), política de privacidad.
5. Confirmar con el asesor legal el plazo de 20 años y el procedimiento de destrucción de fotos; clave por fichero (KMS) para que la destrucción alcance a las copias de seguridad.
6. Procedimiento de incidentes de seguridad.

## Fuentes consultadas

- Cantón de Zúrich, «Datenschutz, Berufsgeheimnis und die Cloud»: https://www.zh.ch/de/wirtschaft-arbeit/wirtschaftsstandort/innovation-sandbox/phase-ii/medizinische-dokumentation/2-datenschutz-berufsgeheimnis-und-die-cloud.html
- FMH, «Leitfaden für die Aufbewahrung und Archivierung»: https://www.fmh.ch/files/pdf28/leitfaden-fuer-die-aufbewahrung-und-archivierung.pdf
- eHealth Suisse, «Wer muss ein EPD anbieten»: https://www.e-health-suisse.ch/upload/documents/Factsheet_Wer_muss_ein_EPD_anbieten.pdf
- PFPDT/EDÖB, guía de notificación de violaciones de seguridad (art. 24 DSG): https://www.edoeb.admin.ch/dam/de/sd-web/T64CAUyvAMcF/1_2%20Leitfaden%20des%20ED%C3%96B%20betreffend%20die%20Meldung%20von%20Datensicherheitsverletzungen%20und%20Information%20der%20Betroffenen%20nach%20Art.%2024%20DSG_DE.pdf
