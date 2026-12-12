# ClinicSuite

Software todo-en-uno para clínicas estéticas en Suiza: agenda, pacientes con historia clínica
y consentimientos, inyectables con trazabilidad por lote, stock, caja y facturas (privadas con IVA
y TARDOC mediante un servicio externo). Nóminas Swissdec y contabilidad suiza llegan en fases
posteriores (ver [docs/ROADMAP.md](docs/ROADMAP.md)).

Estado: **base del MVP para el piloto**. No usar con datos reales de pacientes hasta completar
la fase 1b (doble factor, alojamiento en Suiza, revisión de protección de datos).

## Pila tecnológica y por qué

| Pieza | Elección | Motivo |
|---|---|---|
| Aplicación web | Next.js 15 (React, TypeScript) | Una sola base de código para pantallas y servidor; funciona en ordenador y tablet; muy fácil encontrar desarrolladores. |
| Base de datos | PostgreSQL 16 | Fiable, gratuita, disponible en proveedores suizos (Exoscale, Infomaniak, Swisscom); triggers para reglas que nadie puede saltarse. |
| Acceso a datos | Prisma | Esquema legible en un solo fichero ([prisma/schema.prisma](prisma/schema.prisma)) y migraciones versionadas. |
| Pruebas | Vitest contra una base de datos real | Las reglas importantes (stock, IVA, permisos, auditoría) se prueban de verdad, no con simulaciones. |

## Seguridad desde el diseño

- **Datos clínicos cifrados** (AES-256-GCM) con una clave separada: alertas médicas, nº AVS,
  nº de asegurado, anamnesis, notas médicas y firmas. Ver [src/lib/crypto.ts](src/lib/crypto.ts).
- **Permisos por rol** (dirección, médico, enfermería, esteticista, recepción). Recepción no ve
  la historia médica; esteticista no ve la caja. Ver [src/lib/rbac.ts](src/lib/rbac.ts).
- **Registro de accesos inalterable**: cada vista de ficha, historia, exportación, inyección,
  firma o factura queda registrada; un trigger de PostgreSQL impide modificarlo o borrarlo.
- **Notas médicas firmadas bloqueadas** también a nivel de base de datos.
- **Aislamiento entre clínicas**: toda consulta filtra por clínica (probado).
- **Doble factor obligatorio** (app de códigos) y gestión de usuarios por dirección.
- **Sesiones en servidor** revocables, contraseñas con bcrypt, bloqueo tras 5 intentos,
  cabeceras de seguridad (CSP, HSTS, sin iframes).
- **Exportación de datos del paciente** (derecho de acceso de la nLPD).
- Requisitos legales y cómo se cubren: [docs/CUMPLIMIENTO.md](docs/CUMPLIMIENTO.md).

## Arrancar en local

```bash
cp .env.example .env            # y rellena CLINICAL_DATA_KEY con: openssl rand -base64 32
docker compose up -d            # PostgreSQL local
npm install
npm run db:migrate
npm run db:seed                 # clínica de demostración «Clínica Lumen»
npm run dev                     # http://localhost:3000
```

Usuarios de demostración (contraseña `Lumen-demo-2026!`; doble factor: añade la clave
`JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP` en Google o Microsoft Authenticator): `direccion@lumen.demo`,
`medico@lumen.demo`, `enfermeria@lumen.demo`, `estetica@lumen.demo`, `recepcion@lumen.demo`.
Edición estética (Instituto Aura, sin datos médicos): `direccion@aura.demo`, `estetica@aura.demo`,
`recepcion@aura.demo`, con la misma contraseña y la misma clave. Ver «Ediciones» en docs/ARQUITECTURA.md.

Pruebas: crea una base `clinicsuite_test` y ejecuta `npm test`; recorrido en navegador: `npm run test:e2e`.

Cómo se mantiene estable al añadir módulos: [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md).

## Alta de una clínica nueva (operaciones)

La primera persona de dirección se crea desde el servidor, nunca desde la web:

```bash
npm run alta:direccion -- --clinica "Clínica X" --edicion medica --canton ZH --nombre "Dra. Ana Pérez" --email ana@clinica.ch --operador "Quien hace el alta"
```

El script muestra **una vez** la contraseña inicial y el código de activación (caducan en 72 h).
Se entregan en persona. Al entrar, la persona activa el doble factor y cambia la contraseña; desde ahí
da de alta al resto del equipo en *Ajustes › Usuarios*. Si nadie de dirección puede entrar (móvil y
códigos de recuperación perdidos), `--reemitir email --operador "…"` genera credenciales nuevas.
Ambas acciones quedan en el registro de accesos de la clínica con el nombre del operador.

**Antes de reemitir el acceso de dirección (procedimiento obligatorio):**
1. Solo se atiende una petición que llegue por un canal ya conocido (teléfono de la clínica que
   figura en el contrato, no el que diga quien llama).
2. Se verifica la identidad: devolver la llamada al número del contrato **y** comprobar un documento
   de identidad en persona o por videollamada con la persona que firmó el contrato.
3. Si es posible, un segundo operador confirma antes de ejecutar el script (cuatro ojos).
4. Las credenciales nuevas se entregan en persona o por dos canales distintos (contraseña por uno,
   código de activación por otro); nunca juntas por email.
5. Se informa por escrito a la clínica (email a la dirección del contrato) de que se ha reemitido el
   acceso, con fecha y operador. *(Cuando exista el módulo de mensajes, el aviso será automático.)*
6. Se anota la petición y la verificación en el registro interno de soporte.

`--reemitir` solo funciona con cuentas de dirección y solo si no queda otra persona de dirección activa;
cualquier otro caso se resuelve desde la aplicación.

## Fin del plazo de conservación de fotos (operaciones)

Una vez al mes, en el servidor:

```bash
npm run conservacion -- --operador "Quien lo ejecuta"            # revisión: no destruye nada
npm run conservacion -- --operador "…" --clinica <id> --confirmar <huella>
```

La primera orden lista, por clínica, las pacientes y fotos sin ninguna actividad en los últimos
`retentionYears` años (mínimo 20) y sin bloqueo legal, y una huella. Revisa la lista; la segunda orden
destruye exactamente esa lista (si ha cambiado algo, la huella no coincide y no hace nada). Solo se
destruyen imágenes; las copias de seguridad las conservan hasta que caducan (ver docs/CUMPLIMIENTO.md).

## Estructura

```
prisma/schema.prisma           modelo de datos
prisma/migrations/             migraciones (incluye triggers de auditoría y bloqueo de notas)
src/modules/                   módulos (pacientes, agenda, clínico, stock, caja, protección de datos)
src/lib/                       plataforma común (sesión, permisos, cifrado, auditoría, eventos)
src/modules/billing/tardoc.ts  conector TARDOC (de momento: preparación para envío manual)
src/app/(app)/                 pantallas
tests/                         pruebas de negocio y de arquitectura
e2e/                           recorrido completo en navegador
```
