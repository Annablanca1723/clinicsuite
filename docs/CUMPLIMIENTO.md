# Cumplimiento legal: requisitos y cómo los cubre ClinicSuite

Documento de trabajo para revisar con especialistas (abogado/a de protección de datos y
derecho sanitario). **No es asesoramiento jurídico ni sustituye a un abogado.** Cada fila indica
la norma, qué pide, qué hace hoy el programa y qué falta. Estado: ✅ hecho · 🟡 parcial ·
⏳ pendiente · ⚖️ a decidir con especialista · 🚫 bloquea la entrada de datos reales.

Última revisión: 12/12/2026 (revisión de especialista en protección de datos y derecho
sanitario, contrastada con el código de `main` en el commit 2af5840, PR #2 a #10 incluidas).

## 0. Quién es quién (aclara todo lo demás)

- **La clínica es la responsable del tratamiento** (nLPD art. 5 lit. j). Le corresponden la
  información al paciente, la evaluación de impacto, el registro de actividades, el aviso de
  brechas al PFPDT y responder a los derechos del paciente.
- **ClinicSuite es encargado del tratamiento** (art. 9) y, a efectos del secreto médico,
  auxiliar (*Hilfsperson*) de la clínica (art. 321 CP). Sus obligaciones propias: contrato de
  encargo, seguridad (art. 8), no usar los datos para fines propios, no subcontratar sin
  autorización previa de la clínica (art. 9 al. 3), avisar a la clínica de cualquier brecha lo
  antes posible (art. 24 al. 3) y llevar su propio registro de actividades como encargado
  (art. 12 al. 3).
- **Riesgo penal personal**: la nLPD multa hasta 250 000 CHF a la persona física responsable
  por, entre otras cosas, no cumplir los requisitos mínimos de seguridad (art. 61 lit. c),
  subcontratar sin cumplir el art. 9 (art. 61 lit. b) o revelar datos personales secretos
  conocidos por su profesión (art. 62). Son delitos dolosos y perseguibles a instancia de parte.
  Esto aplica también al personal de ClinicSuite. Además, la **empresa** puede ser multada con
  hasta 50 000 CHF cuando identificar a la persona responsable exigiría una investigación
  desproporcionada (art. 64).

## 0 bis. Ediciones

Este documento trata de la **edición médica** (ClinicSuite).

La **edición estética** (SalonSuite, para institutos de estética y peluquerías) **no tiene módulos ni campos de salud**: ni historia clínica, anamnesis, alertas médicas, inyecciones, fotos clínicas o consentimientos médicos, ni AVS, caja de seguro o TARDOC. La base de datos lo impide con triggers, y una paciente no puede cambiar de clínica.

**Límite honesto: los textos libres no se pueden controlar técnicamente.** Son la nota de la cita, el nombre de un servicio, las líneas de factura, los productos y los motivos. Alguien puede escribir «alergia al tinte, embarazada», y ningún trigger lo distingue. Por eso:
- la pantalla avisa junto a la nota de la cita: «No anotes datos de salud»;
- el contrato del instituto prohíbe anotar datos de salud en el programa;
- si aun así se anotan, **son datos sensibles** (art. 5 lit. c nLPD) y el instituto responde de ellos. Las notas de cita van cifradas igualmente.

Con esa salvedad, a la edición estética no le aplican el secreto médico (art. 321 CP) ni la conservación clínica de la historia. Sí le aplican:
- la nLPD general: datos personales de clientas, deber de información, derecho de acceso (exportación solo por dirección) y de supresión;
- el deber de discreción profesional del art. 62 nLPD (⚖️ mencionarlo en el contrato);
- las reglas de marketing (consentimiento para comunicaciones).

| Conservación en la edición estética | Plazo | Estado |
|---|---|---|
| Libros y justificantes contables, facturas incluidas (art. 958f CO; art. 70 LIVA) | 10 años desde el cierre del ejercicio (`retentionYears`, CHECK ≥ 10) | ✅ el plazo; ⏳ el proceso |
| Ficha, citas, notas y consentimiento de marketing de la clienta (art. 6 apdo. 4 nLPD) | Se borran o anonimizan cuando dejan de ser necesarios. ⚖️ Propuesta: 3 años desde la última visita, o antes si la clienta lo pide (art. 30 y 32 nLPD), conservando la factura | ⏳ 🚫 **bloqueante antes de la primera clienta real de un instituto** (M1 de la revisión de la PR 9). Candado: en producción, `alta:direccion --edicion estetica` se rechaza hasta que exista |

⚖️ Para revisar: anotar alergias o contraindicaciones (p. ej. la prueba del tinte o de la cera) es tratar datos de salud. Si un instituto lo necesita, habrá que diseñarlo aparte, por ejemplo con una casilla «prueba de alergia hecha» sin detalle.

Producción (B1): los triggers solo protegen si el usuario de base de datos de la aplicación no es superusuario ni dueño de las tablas. Si lo fuera, podría desactivarlos. Lo mismo vale para el registro inalterable. Hay que comprobarlo al preparar el servidor.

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
   (PR #7); falta copiar el registro fuera del sistema principal, conservarlo al menos un año
   y limitar su consulta a quien controla la protección de datos o la seguridad.
5. **Información al paciente y consentimientos** listos (información nLPD, consentimiento
   para enviar datos al servicio de facturación o a la caja, fotos, marketing).
6. **Procedimiento de brechas de seguridad** escrito, con responsables en ClinicSuite y en la
   clínica.
7. **Acceso del personal de ClinicSuite a datos de producción** prohibido por defecto; solo
   con autorización de la clínica, nominal y registrado. Acuerdos de confidencialidad firmados
   por todo el personal y proveedores con acceso.
8. ~~Texto libre sin cifrar~~ ✅ hecho: notas de cita, zona de inyección y motivos de stock cifrados (PR #7).
9. ~~Caducidad de sesión por inactividad~~ ✅ hecho (30 minutos, PR #2).
10. **Usuario de base de datos sin privilegios** (B1 de la revisión de la PR 9): el usuario con
    el que se conecta la aplicación no puede ser superusuario ni dueño de las tablas. Si lo fuera,
    podría desactivar los triggers que protegen el registro, las notas firmadas y las ediciones.
11. **Seguros de responsabilidad civil profesional y de ciberriesgos** contratados por ClinicSuite.
    No es una obligación legal, pero el contrato de encargo y la responsabilidad sin límite por
    negligencia grave (art. 100 CO) lo hacen imprescindible antes del piloto.
12. **Copias de seguridad alcanzadas por la destrucción** (clave por fichero en KMS) o, mientras
    tanto, retención corta y documentada en el contrato (ver sección 3).

Bloqueante de la edición estética, antes de la primera clienta real de un instituto:

13. **Plazo y proceso de borrado de los datos de clientas** (M1 de la revisión de la PR 9, ver
    sección 0 bis). Hoy un candado impide dar de alta institutos en producción hasta que exista.

## 1. Protección de datos (nLPD / revDSG, en vigor desde el 1/9/2023, y OPDo / DSV)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Datos de salud = datos sensibles (art. 5 lit. c) | Protección reforzada | Cifrado AES-256-GCM de alertas, nº AVS, nº de asegurado, anamnesis, notas clínicas, firmas, secreto de doble factor y fotos clínicas (sin metadatos EXIF/GPS, zona cifrada), con clave separada | 🟡 **en claro también revelan salud**: nombre y contacto del paciente junto a servicios de la agenda (p. ej. «toxina botulínica»), dosis de inyecciones, líneas de factura (las notas de cita y la zona de inyección ya van cifradas). Falta: cifrado de disco de base y copias, clave en KMS/HSM en Suiza 🚫, almacén de fotos en Suiza |
| Seguridad adecuada (art. 8, OPDo art. 1-3) | Medidas técnicas y organizativas según el riesgo: confidencialidad, disponibilidad, integridad, trazabilidad | Roles y permisos, doble factor obligatorio, sesiones revocables, bloqueo 15 min tras 5 intentos, contraseña mínima de 12 caracteres (bcrypt), cabeceras de seguridad, aislamiento entre clínicas probado | 🟡 hecho: caducidad por inactividad (30 min), IP del registro solo de proxies de confianza (`TRUSTED_PROXY_HOPS`). Falta: copias de seguridad probadas y plan de recuperación; errores desconocidos se escriben en el log del servidor (`console.error`) y podrían contener datos; pruebas de intrusión externas antes de producción |
| Registro de accesos (OPDo art. 4, versión en vigor desde el 1/12/2025) | Para datos sensibles a gran escala: registrar como mínimo las operaciones y los accesos. Contenido mínimo (al. 4): quién, qué operación, fecha, hora y, si procede, destinatario. **Guardar al menos 1 año, separado del sistema**, y solo consultable para fines de control | Registro de solo inserción (trigger) de lecturas y vista de ficha e historia, exportaciones, inyecciones, firmas, facturas, usuarios e inicios de sesión | 🟡 **corregido**: antes figuraba ✅. Hecho (PR #7): lecturas de listado de pacientes, agenda, facturas, anamnesis y fotos, guardando solo identificadores. Falta: copia fuera del sistema principal 🚫 (el trigger impide cambios desde la aplicación, pero no a un administrador de la base); acceso al registro limitado a quien controla; ⚖️ si el piloto es «gran escala» (si no lo es, mantenerlo igualmente) |
| Reglamento de tratamiento (OPDo art. 5) | Responsable y encargado privados con datos sensibles a gran escala: documento con organización interna, procedimientos y medidas de seguridad | — | ⏳ **faltaba en la lista**. ⚖️ aceptable sin él en un piloto con una sola clínica; obligatorio para ClinicSuite en cuanto haya varias clínicas. Redactarlo ya |
| Privacidad desde el diseño y por defecto (art. 7) | Minimizar datos y accesos | Recepción no ve historia médica; esteticista no ve caja; marketing desactivado por defecto; fotos solo con consentimiento firmado y no revocado | 🟡 dirección (OWNER) **sin GLN** no ve historias, anamnesis, alertas, fotos ni retiradas de lote, no inyecta, no recoge consentimientos ni exporta datos de salud; con GLN (médico-director) sí. **Parcial:** el GLN no prueba el título y dirección puede crearse otra cuenta (ver sección 4). Levantar un bloqueo legal no muestra datos de salud: lo hace cualquier dirección desde la ficha. Recepción ve la agenda con el servicio (dato de salud): ⚖️ aceptable por necesidad; **nº AVS**: ver fila propia |
| Número AVS (art. 153c LAVS) | Uso sistemático solo con base legal: la de la LAMal es facturar a la caja | La ficha solo guarda caja, nº de asegurado y AVS si está marcada «factura al seguro básico» (CHECK en base de datos); quitar la marca los borra; sin ella no hay factura TARDOC. Al emitir una factura TARDOC se copian en ella, cifrados, caja, nº de asegurado y AVS (trigger: obligatorios al emitir e inalterables después), para conservarla 10 años (art. 958f CO) aunque la ficha pierda la marca; esa copia se destruye con la factura al final de su plazo (⏳ proceso de destrucción de facturas) | ✅ ⚖️ confirmar con el abogado (también LAA/LAI/LAM) |
| Deber de informar (art. 19-21) | Informar al recoger los datos: identidad de la clínica, finalidad, destinatarios (incl. ClinicSuite, servicio de facturación, caja), países extranjeros | — | ⏳ 🚫 texto de información al paciente (recepción, web y app) |
| Consentimiento para comunicar a terceros (art. 6 al. 7, art. 321 CP) | Si el servicio de facturación trabaja **como encargado** de la clínica (solo envío técnico), la base es el art. 9 nLPD más un contrato con cláusula de secreto. Si actúa **por su cuenta** (factoring, cobro, cesión del crédito), hace falta el consentimiento previo del paciente | — | ⏳ 🚫 ⚖️ **nuevo**: determinar qué caso es el servicio de la clínica piloto; si hace falta, formulario de consentimiento (modelo PFPDT/FMH) y registrar en la ficha que se firmó y para qué |
| Derecho de acceso (art. 25, OPDo art. 16-19) | Entregar los datos y la información del art. 25 al. 2 (finalidad, plazo, destinatarios…), en 30 días, en principio gratis | Exportación completa en ZIP (`datos.json` + fotos), preparada en segundo plano y cifrada en el almacén; se borra a los 7 días; pedirla, prepararla, cada descarga y su borrado quedan en el registro; quien la pidió debe seguir teniendo permiso cuando se prepara | 🟡 falta: formato legible (PDF), autor de cada nota, carta con la información del art. 25 al. 2 |
| Portabilidad (art. 28) | Entrega en formato electrónico usual | Exportación JSON | 🟡 |
| Rectificación y supresión (art. 32) | Corregir datos inexactos; suprimir salvo obligación legal de conservar | Ficha editable; anamnesis por versiones; notas firmadas no se alteran (se añade nota nueva) | ✅ ⚖️ confirmar que la nota de corrección es suficiente y cómo responder a peticiones de borrado dentro del plazo de conservación |
| Encargado del tratamiento (art. 9) | Contrato; subencargados solo con autorización previa de la clínica | ClinicSuite actúa como encargado | ⏳ 🚫 contrato de encargo y cláusula de secreto con cada clínica; lista de subencargados (alojamiento, copias, email, SMS, WhatsApp, TARDOC); devolución completa de datos de la clínica al terminar (hoy solo existe exportación por paciente) |
| Comunicación al extranjero (art. 16-17, OPDo anexo 1) | Solo a países con protección adecuada o con garantías. EE. UU.: solo empresas certificadas en el Swiss-US DPF (desde el 15/9/2024) | Diseño: todo alojado en Suiza | ⏳ elegir proveedor suizo; WhatsApp (Meta), email y SMS: ⚖️ incluso con DPF, el secreto médico exige además que el proveedor no conozca la relación paciente-clínica sin consentimiento |
| Registro de actividades (art. 12, OPDo art. 24) | Inventario; exentas las empresas de menos de 250 empleados salvo datos sensibles a gran escala | — | ⏳ el de ClinicSuite como encargado (art. 12 al. 3) y un modelo para la clínica |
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
| Consentimiento informado antes del tratamiento (deber de información del médico; art. 28 CC y leyes cantonales de salud) | Informar y obtener el consentimiento antes de intervenir; poder probarlo | No se registra una inyección sin un consentimiento firmado en la tablet (PNG con trazo real), no revocado y vigente que cubra ese producto; el texto entero se muestra antes de firmar y se comprueba que el firmado es el mostrado. **Prueba inalterable (triggers, también contra TRUNCATE):** un consentimiento no se borra ni se cambia, solo se revoca una vez (la pantalla pide confirmarlo); la base fija el texto y su huella desde la plantilla y rechaza fechas futuras; en los de tratamiento consta el **médico que informó** a la paciente, aunque recoja la firma recepción; guarda copia del texto, de los productos y de la versión de la plantilla, y una huella sha256 de paciente + texto + nombre + fecha + firma, repetida en el registro inalterable. Una plantilla con firmas no se cambia y ninguna se borra (solo se desactiva); la versión, la familia y el «cambio importante» no cambian nunca: se crea una versión nueva. **Validez:** 12 meses por defecto, configurable por clínica (1–60, `Clinic.consentValidityMonths`); una versión nueva marcada como «cambio importante» obliga a firmar otra vez. **Vínculo:** cada inyección guarda su `consentId` y la base comprueba, con bloqueo de fila, que es de la paciente, cubre el producto, no está revocado ni caducado (una revocación simultánea espera o hace fallar la inyección). Una inyección registrada no se cambia ni se borra. **Corrección (F14):** se corrige lo que se anotó, no el tratamiento: el original queda tachado (`InjectionVoid` inalterable, motivo de lista cerrada y explicación cifrada) y se anota el registro bueno con la misma paciente, fecha de administración, profesional, médico responsable, cita y consentimiento; el consentimiento se evalúa en la fecha de la inyección y tiene que cubrir el producto bueno (si no, es un incidente, no una corrección). Hasta 7 días corrige quien la registró o un médico; después, y para anular sin registro bueno o con un lote caducado ese día, solo un médico comprobado (aplicación y base). Paciente equivocada: se anula en una ficha y se anota en la otra con su consentimiento de esa fecha, revisando sus avisos; no sale en la exportación de la primera. Si inyecta alguien que no es médico (enfermería por delegación, LPTh y leyes cantonales), consta el **médico responsable**. Al inyectar se ven la fecha de la última anamnesis (o «No hay anamnesis registrada»), la alerta de la ficha y las respuestas anotadas sobre alergias, anticoagulantes, medicación, embarazo, autoinmunes, herpes y tratamientos previos, y hay que marcar que se han revisado | ✅ ⚖️ plazo de 12 meses y textos de plantillas a confirmar con el médico del piloto y un abogado sanitario; firma del representante legal en menores ⏳; `VALIDATE CONSTRAINT` de firma e inyección antes del primer dato real ⏳ |
| Conservación mínima | El mínimo legal lo fija la ley de salud del cantón (a menudo 10 años). ClinicSuite aplica **20 años por prudencia**: es el plazo de prescripción por daños corporales (art. 128a y 60 al. 1bis CO, desde 2020) y lo recomienda la FMH, pero no es un deber legal de conservar | `Clinic.retentionYears` por defecto 20; la base de datos impide bajarlo de 20 en la edición médica y de 10 en la estética (CHECK). El plazo se cuenta desde la ÚLTIMA actividad de la paciente de cualquier tipo: anamnesis, citas (cualquier estado), facturas y pagos, notas (creación, edición, firma), inyecciones, fotos, consentimientos | ✅ fotos · ⏳ resto de la historia · ⚖️ confirmar el plazo del cantón de la clínica piloto y que no fija un máximo inferior a 20 años |
| Bloqueo legal (reclamación, requerimiento) | No destruir nada mientras haya una reclamación o un requerimiento abiertos | `ClinicalHold`: se activa solo al consultar fotos retiradas por «reclamación» o «autoridad»; solo dirección lo levanta; cualquier bloqueo activo impide la destrucción | ✅ |
| Destrucción al vencer (nLPD art. 6 al. 4) | Destruir o anonimizar, con registro, y sin errores irreversibles | `npm run conservacion`: primero lista por clínica las pacientes y fotos afectadas con una huella; solo destruye con `--clinica <id> --confirmar <huella>` y si la lista no ha cambiado. Marca y registra en la misma transacción (`photo.destroyed` con operador y plazo); borra el fichero después y reintenta si falla. En el bucket S3 (con versiones para deshacer errores), la versión borrada desaparece del todo a los 30 días como mucho (regla de ciclo de vida «versiones-antiguas»). Un error en una clínica no detiene las demás | ✅ fotos |
| Alcance actual de la destrucción (M3) | — | **Por ahora solo se destruyen las imágenes** de fotos clínicas. Notas, anamnesis, consentimientos, inyecciones y datos de la paciente se conservan; su destrucción o anonimización se hará en una fase posterior con la misma regla (última actividad + bloqueo legal + huella) | ⏳ |
| Copias de seguridad (M2) | La destrucción debe alcanzar también a las copias | Las copias de seguridad siguen conteniendo los ficheros destruidos hasta que caducan. Solución prevista antes de datos reales: una clave por fichero guardada fuera del almacén (KMS); al destruir se borra la clave y la copia queda ilegible («crypto-shredding»). Mientras tanto, la retención de las copias debe ser corta y documentada en el contrato de encargo | ⏳ 🚫 antes de datos reales |
| Conservación de facturas (CO art. 958f; LIVA art. 70) | 10 años | Facturas nunca se borran, solo se anulan | ✅ |
| Derecho del paciente a consultar su historia (leyes cantonales) | Copia a petición | Exportación nLPD | 🟡 PDF legible |

## 4. Medicamentos e inyectables

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Trazabilidad (LPTh / HMG) | Saber qué lote recibió cada paciente y actuar ante una alerta o retirada | Punto de inyección con producto, lote, zona, dosis y fecha de administración; lista de pacientes por lote, con las inyecciones anuladas o corregidas marcadas (no desaparecen); bloqueo de lotes caducados | ✅ |
| Farmacovigilancia (LPTh art. 59) | Los profesionales deben notificar a Swissmedic efectos adversos graves o desconocidos (p. ej. toxina botulínica) | — | ⏳ **nuevo**: registrar efectos adversos en la historia y procedimiento de aviso |
| Toxina botulínica y rellenos: acto médico | Solo personal autorizado | Servicios «requiere médico» solo se asignan a médicos en la agenda; esteticistas, recepción y dirección no sanitaria no pueden registrar inyecciones. Dirección solo tiene permisos clínicos si su cuenta tiene GLN (`isPhysician()` y `is_physician()` en la base). Si inyecta enfermería (por delegación), consta obligatoriamente el **médico responsable** (aplicación y base). El programa no comprueba el alcance de la delegación: de eso responde la clínica | 🟡 **parcial.** Riesgo residual: (1) el GLN **no prueba el título de médico**: Refdata lo asigna también a enfermería, instituciones y personal auxiliar, y hoy solo se comprueba que tenga 13 cifras; lo que acredita a un médico es el registro MedReg; (2) dirección gestiona los usuarios y puede **crearse una cuenta de enfermería o de médico** y entrar con ella. Es minimización por defecto, con todo en el registro de accesos, no una barrera contra dirección. ⏳ Pendiente: dígito de control GS1 del GLN, comprobar el MedReg al dar de alta a un médico (con constancia en el registro) y que el alta de una cuenta clínica la confirme un médico (cuatro ojos) o se avise a los médicos. ⚖️ delegación a enfermería en el cantón del piloto |
| Ácido hialurónico (MepV / ODim, incluye productos sin finalidad médica del anexo XVI MDR) | Notificar incidentes graves a Swissmedic y al proveedor | Trazabilidad por lote | 🟡 ⏳ registro de incidencias y aviso |

## 5. Facturación y seguro básico

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| TARDOC y **tarifas ambulatorias por forfait** (desde el 1/1/2026, sustituyen a TARMED) y envío electrónico (Forum Datenaustausch) | Facturación correcta a las cajas | Validación mínima (códigos, GLN, caja) y preparación; envío por servicio existente | 🟡 ⏳ conector con el servicio de la clínica; contemplar forfaits, no solo TARDOC |
| Copia de la factura al paciente (LAMal art. 42 al. 3) | En tercero pagador, el paciente recibe copia | — | ⏳ ⚖️ **nuevo**: confirmar quién la envía (clínica o servicio de facturación) |
| Estética no cubierta por LAMal/KVG | No facturar a la caja tratamientos estéticos | Tipo de factura por servicio (privada o TARDOC) | ✅ ⚖️ revisar catálogo con la clínica |
| IVA (LIVA / MWSTG) | Tratamientos curativos excluidos del IVA (art. 21 al. 2 núm. 3); los solo estéticos, excluidos únicamente si los hace **personalmente** un médico (art. 34 al. 3 a OIVA), si no 8,1 %; el IVA que figura en una factura se debe aunque no correspondiera (art. 27 al. 2); datos obligatorios en factura (art. 26 al. 2 LIVA: nombre y lugar de quien factura con nº IVA y de quien recibe, fecha de la prestación, prestación, importe, tipo e IVA) | Ajustes › Facturación: «No sujeto a IVA» (sin inscripción, p. ej. < 100 000 CHF/año, art. 10 LIVA) o «Inscripción en el IVA» con nº IVA (CHECK en la base). Sin inscripción, todas las líneas van al 0 % y la base rechaza líneas con IVA (el IVA facturado se debería igual, art. 27 al. 2). IVA por línea y desglose por tipo. Servicios con regla `AESTHETIC`: sin IVA si la cita la hace un médico (DOCTOR o dirección con GLN), 8,1 % si la hace enfermería o esteticista (también con supervisión, mientras la fiduciaria no diga otra cosa). Al emitir, con la factura bloqueada (FOR UPDATE), se exige: dirección e IBAN de la clínica, nº IVA (UID con dígito de control) si alguna línea lleva IVA (también en la base), total > 0 y dirección de la paciente si el total supera 400 CHF (tique de caja simplificado, art. 26 al. 3 LIVA + art. 57 OIVA). Se guardan inmutables la fecha de la prestación y el profesional que hizo el tratamiento (nunca quien emite). En la base: solo DRAFT→ISSUED/CANCELLED e ISSUED→PAID/CANCELLED; solo se borran borradores; líneas atadas a su factura; cobros inmutables; sin TRUNCATE. Impresa en el idioma del cantón con **QR-factura** (SIX v2.3), «von der Steuer ausgenommen» en lo excluido, sin columna de IVA si la clínica no tiene nº IVA, y «STORNIERT» si está anulada | 🟡 ⚖️ revisión de menciones por fiduciario; ⚖️ regla de IVA de cada servicio por la fiduciaria del piloto; ⏳ abonos (documento de corrección con su número, art. 41 LIVA) |
| Secreto en la factura | Mínimo de datos clínicos en facturas privadas y en lo que se envía al servicio de cobro | — | ⏳ ⚖️ **nuevo**: qué detalle de tratamiento poner en facturas privadas |
| Expediente electrónico del paciente (EPD) | Médicos admitidos a la LAMal desde el 1/1/2022 deben afiliarse a una comunidad EPD | — | ⏳ ⚖️ comprobar si afecta al médico del piloto; integración en fase posterior |

## 6. Comunicación y marketing

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Publicidad por email/SMS/WhatsApp (LCD/UWG art. 3 lit. o) | Consentimiento previo y baja fácil | Casilla de consentimiento, desactivada por defecto | 🟡 ⏳ registrar fecha, origen y texto del consentimiento; baja en cada mensaje; ⚖️ segmentar por tratamientos usa datos de salud: consentimiento expreso |
| Recordatorios de cita | Comunicación de servicio sin datos de salud; el proveedor de SMS/email es subencargado | — | ⏳ plantillas sin servicio ni datos clínicos; proveedor suizo |
| Publicidad de medicamentos con receta (LPTh art. 32) | Prohibida la publicidad al público de medicamentos sujetos a receta: los mensajes no pueden nombrar la toxina botulínica (ni marcas como Botox) | — | ⏳ **nuevo**: plantillas de recordatorio y marketing sin nombres de medicamentos con receta; aviso al redactar campañas. Bloqueante cuando existan recordatorios o campañas |
| Envío de documentos | Historia, exportaciones o facturas con datos clínicos no por email sin cifrar | — | ⏳ **nuevo**: entrega en mano, portal seguro o email cifrado (p. ej. HIN) |
| Fotos clínicas | Consentimiento específico para cualquier uso fuera de la historia | Fotos solo con consentimiento firmado (plantilla de fotos), cifradas, sin metadatos, visibles solo para personal clínico y con registro de cada vista; retirar no borra | 🟡 ⏳ separación uso clínico/publicidad (consentimiento aparte para publicidad); almacén suizo |

## 7. Software y producto sanitario

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| ¿Es producto sanitario? (MedDO / MepV, MDCG 2019-11) | Software con finalidad médica (diagnóstico, cálculo de dosis, detección de contraindicaciones…) requiere conformidad | **Finalidad prevista: documentación y gestión. No da apoyo a decisiones diagnósticas ni terapéuticas. Los avisos reproducen, sin interpretarlo, lo que ha registrado el personal clínico** (esta frase va también en el contrato). La casilla de revisión es un acuse de lectura que aparece siempre, sin depender del producto ni de la gravedad. **No añadir sin nueva valoración:** cruce producto-alergia, semáforos o puntuaciones de riesgo, dosis máximas o recomendadas, intervalos mínimos como bloqueo, interacciones, palabras como «contraindicado» o «apto» | ✅ calificación revisada por especialista en la PR 11 (mostrar sin interpretar) · cualquier otra función de ayuda clínica o IA necesita su propia revisión antes de integrarse |

## 8. Pacientes de la UE (RGPD)

| Requisito | Qué pide | Cómo lo cubre ClinicSuite | Estado |
|---|---|---|---|
| Aplicabilidad (art. 3.2 RGPD) | Solo si se ofrecen servicios dirigidos a personas en la UE o se las monitoriza | Clínica en Suiza tratando en Suiza: en principio nLPD. La nacionalidad o residencia del paciente no basta | ⚖️ revisar si la web, la app o el marketing se dirigen a la UE (idioma, moneda, anuncios) |

## Preguntas concretas para los especialistas humanos

Abogado/a de protección de datos y derecho sanitario:

1. ¿El piloto (una clínica, pocos médicos) es «gran escala» a efectos de OPDo art. 4 y 5 y de
   la evaluación de impacto? ¿Basta con un análisis escrito o hay que hacer la DSFA completa?
   Con varias clínicas, ClinicSuite como encargado sí trataría datos de salud a gran escala.
2. ¿Es suficiente el cifrado de campos con clave en un KMS suizo para que el proveedor de
   alojamiento no sea un riesgo de secreto profesional, o hace falta cifrar también nombres y
   agenda?
3. ¿Qué cláusulas mínimas debe tener el contrato de encargo con la clínica (responsabilidad,
   auditoría, subencargados, devolución y borrado al terminar)? ¿Sirven los modelos FMH?
4. ¿Puede la clínica guardar el número AVS de pacientes privados? ¿Y de pacientes del seguro
   básico?
5. El servicio de facturación de la clínica piloto (p. ej. Ärztekasse), ¿actúa como encargado
   (basta el contrato) o por su cuenta, con cesión o cobro (hace falta consentimiento)? En el
   segundo caso, ¿basta el modelo del PFPDT/FMH?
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
