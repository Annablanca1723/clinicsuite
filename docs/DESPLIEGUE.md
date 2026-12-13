# Despliegue de ClinicSuite: alojamiento «lo más estable»

Decisión de anna (13/12/2026): «LO MÁS ESTABLE», la opción 🟢 de `revisiones/opciones-alojamiento.md`
(que amplía la sección 6 de la auditoría de estabilidad). Exoscale con la base de datos en **dos copias en
vivo** (Premium-4, 31 días de vuelta a cualquier minuto), copias **cada hora** en un segundo proveedor
suizo y un entorno de staging. Cuesta unos **670 CHF al mes** (sección 11).

Todo está descrito como código en `infra/`. Lo que **no** puede hacer el código, porque son firmas,
cuentas y pagos, lo hace anna una sola vez (sección 2). Nada de este repositorio contrata ni crea
cuentas.

```
Internet ─► Balanceador de red (Exoscale NLB) ──► web-1 ┐ grupo de máquinas en hosts físicos
                                               └─► web-2 ┘ distintos (Caddy TLS + Next.js)
            worker   copias cifradas, restauración de prueba semanal, migraciones, certificado TLS
                     (más adelante, la cola de trabajos pesados)
            monitor  Prometheus + Alertmanager + Grafana
            PostgreSQL 16 gestionado Premium-4: primario + 2 réplicas, vuelta a cualquier minuto (31 días)
            Almacén de objetos de Exoscale: fotos y documentos, ya cifrados por la aplicación, con versiones
Copias externas ─► cloudscale.ch (Rümlang), con bloqueo: cada hora (3 días) y cada noche (30 días)
Staging: lo mismo en pequeño (1 web, base Hobbyist), SOLO con datos sintéticos
```

| Carpeta | Qué hay |
|---|---|
| `infra/terraform/modulos/entorno` | Un entorno completo: red y cortafuegos, máquinas, balanceador, base, bucket y claves con permiso mínimo |
| `infra/terraform/produccion`, `staging` | Los dos entornos, con sus tamaños |
| `infra/terraform/copias-externas` | Buckets de cloudscale.ch con bloqueo de objetos |
| `infra/maquinas/*` | Configuración de cada máquina: web (Caddy, aplicación y vigilante), worker (copias, restauración y certificado TLS) y monitor |
| `infra/scripts` | `desplegar.sh`, `migrar.sh`, `configurar-worker.sh`, `configurar-monitor.sh` |
| `infra/sql` | Roles de la base (`roles.sql`) y la comprobación de citas solapadas previa a la PR 17 |
| `Dockerfile` | Imagen `web` (sin root, con hora suiza) e imagen `migraciones` |

El CI (`.github/workflows/infra.yml`) hace estas comprobaciones en cada cambio:
- valida Terraform y los scripts (shellcheck) y comprueba las alertas con promtool;
- construye la imagen y la arranca: comprueba que corre sin root, que responde «vivo» y que, sin base de datos, responde 503;
- en `main`, publica la imagen etiquetada con el commit.

---

## 1. Antes de firmar con los proveedores (legal)

Hay que pedir y revisar el **contrato de encargo** (DPA) a Exoscale y a cloudscale.ch. Lo que se compruebe se anota en `docs/CUMPLIMIENTO.md`:

- **Exoscale (Akenes SA, Lausana):**
  - cláusula de **auxiliar sujeto al secreto profesional** (art. 321 CP, «Hilfsperson»): Exoscale y su personal quedan obligados al secreto médico y su soporte **no accede** a máquinas, discos ni base sin autorización escrita de cada vez;
  - pertenece al grupo A1 Telekom Austria: revisar su exposición a leyes extranjeras de acceso;
  - lista de subencargados;
  - las copias de la base quedan en la zona suiza elegida;
  - certificación ISO 27001.
- **cloudscale.ch:**
  - las copias se guardan en Rümlang (RMA);
  - la retención es de 30 días;
  - las copias van cifradas con una clave que cloudscale no tiene.
- Cuando se borre una paciente, sus datos pueden seguir en las copias como mucho 31 días más (Exoscale) y 30 días (cloudscale). Hay que ponerlo en el contrato con la clínica y en la información a pacientes.
- **Registro de imágenes:** GitHub (`ghcr.io`) solo guarda la imagen del programa, nunca datos. Hay que anotarlo igualmente.
- **Proveedor del KMS** (otro proveedor suizo, ver §3): el mismo tipo de contrato, con cláusula de auxiliar sujeto al secreto.
- **Abogado sanitario:** confirma por escrito que la clave en un KMS de otro proveedor (§3) más el contrato de auxiliar con Exoscale bastan para el secreto médico, o si hacen falta máquinas confidenciales. **Sin esa confirmación no entran datos reales.**

## 2. Lo que hace anna una vez (cuentas y claves)

1. **Exoscale.** Crear la organización y activar la facturación.
   - En *IAM*, crear una clave de API para Terraform. Se guarda en el gestor de contraseñas y nunca se envía por chat.
   - En *Compute › SSH keys*, subir su clave SSH pública.
2. **Bucket del estado de Terraform.** En la consola de Exoscale, en *Storage*, crear un bucket privado en `ch-gva-2`, por ejemplo `clinicsuite-estado-<algo>`.
   - Guarda el estado de Terraform, que contiene la contraseña del administrador de la base.
3. **cloudscale.ch.** Crear la cuenta y un token de API con permiso de escritura.
4. **Dominio.** Delegar el DNS del dominio (p. ej. `clinicsuite.ch`) a Exoscale DNS. Lo necesitan los certificados (reto DNS-01). La clave que los renueva solo puede tocar los registros TXT `_acme-challenge` de esa zona, y solo la tiene el worker.
5. **GitHub.**
   - Un token con permiso de solo lectura de paquetes (`read:packages`), para que las máquinas descarguen la imagen. Si el *fine-grained* no sirve con `ghcr.io`, uno clásico solo con `read:packages`.
   - En *Settings › Secrets › Actions* del repositorio: `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` (`openssl rand -base64 32`).
6. **Monitor externo y latidos.** Contratar un servicio de vigilancia de URL alojado en Suiza o en la UE.
   - Tres «latidos»: copia horaria (avisa a las 2 h), copia diaria (26 h) y restauración de prueba (8 días).
   - Una sonda de `https://<dominio>/api/health` cada minuto, desde fuera de Exoscale.

## 3. Carpeta de secretos (en el ordenador de quien despliega)

Va en `~/.clinicsuite/produccion/` y `~/.clinicsuite/staging/`, con permisos 0700. **Nunca va en el repositorio.** Además, hay una copia en el gestor de contraseñas.

| Fichero | Contenido | Cómo se genera |
|---|---|---|
| `secrets.env` | `DATABASE_URL=postgresql://clinicsuite_app:…@<bd_host>:21699/clinicsuite?sslmode=require` y la clave clínica (ver abajo) | `openssl rand -base64 32`. **Distinta por entorno** |
| `owner.env` | La conexión del dueño, solo para las migraciones: `DATABASE_URL=postgresql://clinicsuite_owner:…`, y además `PGHOST`, `PGPORT`, `PGDATABASE=clinicsuite`, `PGUSER=clinicsuite_owner`, `PGPASSWORD`, `PGSSLMODE=require` | `migrar.sh` la sube al worker, la usa sin ponerla en la línea de órdenes y la borra al terminar, también si falla |
| `copias.env` | Ver `infra/maquinas/worker/copias.env.ejemplo` | Usuario `clinicsuite_copias` y salida `rclone` de `copias-externas` |
| `copias-clave.txt` | La identidad de `age` | `age-keygen -o copias-clave.txt`. La línea `age1…` va como `AGE_DESTINATARIO`. Imprimirla y guardarla en la caja fuerte |
| `ghcr.token` | El token de GitHub del paso 2.5 | — |
| `alertmanager.yml` | El correo de alertas | Ver `infra/maquinas/monitor/alertmanager.yml.ejemplo` |
| `grafana.env` | `GF_SECURITY_ADMIN_PASSWORD=…` | `openssl rand -base64 24` |

### La clave de datos clínicos (secreto médico)

Mientras la aplicación descifre en máquinas de Exoscale, ningún diseño deja la clave *técnicamente* fuera del alcance de quien controla el hipervisor. El estándar razonable con un proveedor suizo es:

1. **La clave nunca se guarda en el proveedor:** ni en disco, ni en instantáneas, ni en el estado de Terraform, ni en `user_data`. Cada servidor la pide al arrancar a un **KMS de otro proveedor suizo** con una credencial propia y revocable, la tiene solo en memoria, y cada entrega queda registrada fuera de Exoscale. Un KMS de Exoscale **no** sirve: la clave seguiría en Exoscale.
2. **Contrato de auxiliar sujeto al secreto** con Exoscale y con el proveedor del KMS (§1).
3. **Confirmación del abogado sanitario** (§1).

Hasta la PR del KMS, `desplegar.sh` **se niega a desplegar en producción** si `secrets.env` contiene `CLINICAL_DATA_KEY` o no contiene `CLINICAL_KEY_SOURCE=kms-externo`. En staging (solo datos sintéticos) sí se usa `CLINICAL_DATA_KEY=…` en `secrets.env`. Si se pierde la clave de producción, los datos clínicos no se pueden leer: el KMS debe tener copia de seguridad, y además en papel, en una caja fuerte.

## 4. Primera puesta en marcha (primero staging, después producción)

Hace falta: `terraform` 1.6 o superior, `jq`, `ssh`, `psql` 16 y `age`.

```bash
export EXOSCALE_API_KEY=… EXOSCALE_API_SECRET=…
export AWS_ACCESS_KEY_ID=$EXOSCALE_API_KEY AWS_SECRET_ACCESS_KEY=$EXOSCALE_API_SECRET
export CLOUDSCALE_API_TOKEN=…

# 4.1 Copias externas (una vez, para los dos entornos)
cd infra/terraform/copias-externas
cp backend.hcl.ejemplo backend.hcl     # poner el bucket de estado
terraform init -backend-config=backend.hcl
terraform apply -target=cloudscale_objects_user.copias
terraform apply
terraform output -raw rclone           # → copias.env

# 4.2 El entorno
cd ../staging                          # o ../produccion
cp backend.hcl.ejemplo backend.hcl && cp terraform.tfvars.ejemplo terraform.tfvars   # rellenar
terraform init -backend-config=backend.hcl
terraform apply
terraform output ip_balanceador        # → registro A del dominio en Exoscale DNS

# 4.3 Roles de la base (una vez). La aplicación NUNCA es dueña de las tablas: no puede desactivar triggers.
psql "$(terraform output -raw bd_uri_admin)" -v ON_ERROR_STOP=1 \
  -v pw_owner=… -v pw_app=… -v pw_copias=… -f ../../sql/roles.sql

# 4.4 Worker (certificado TLS, copias, restauración de prueba), primer despliegue y monitorización
cd ../../..
infra/scripts/configurar-worker.sh staging      # pide el certificado y hace ya las primeras copias y la restauración de prueba
infra/scripts/desplegar.sh staging <commit de main>   # migraciones, configuración, certificado y aplicación
infra/scripts/configurar-monitor.sh produccion  # solo producción tiene máquina de monitorización

# 4.5 Comprobar que los contenedores no leen los metadatos de la máquina (tiene que FALLAR):
ssh ubuntu@<ip web> "sudo docker exec clinicsuite-web-1 node -e \"fetch('http://169.254.169.254/1.0/user-data').then(()=>console.log('MAL: accesible'),()=>console.log('bien: bloqueado'))\""

# 4.6 Ficheros en el bucket (una vez por entorno, en staging antes que en producción):
#  a) Sube una foto de prueba (demo) y ábrela varias veces: tiene que verse siempre, la sirva un servidor web u otro.
#  b) La regla de versiones antiguas está puesta (tiene que salir «versiones-antiguas» y «marcas-de-borrado»):
exo storage bucket lifecycle show sos://$(terraform -chdir=infra/terraform/staging output -raw bucket_ficheros)
#  c) Pasados 31 días de borrar una foto de prueba, no queda ninguna versión suya:
#     exo storage list --versions sos://<bucket>/<clave de la foto>   → vacío
```

**Staging solo con datos sintéticos:** se carga con `npm run db:seed` (demo) y con el generador de volumen, que todavía hay que guardar en el repositorio. Nunca se copian datos reales a staging.

## 5. Publicar una versión

1. La PR se integra en `main` con el CI en verde y la aprobación del especialista. El CI publica `ghcr.io/annablanca1723/clinicsuite:<commit>`.
2. `infra/scripts/desplegar.sh staging <commit>`. Después se pasa el recorrido e2e contra staging.
3. `infra/scripts/desplegar.sh produccion <commit>`. **La misma imagen**, nunca una reconstruida.

Qué hace `desplegar.sh`:
1. Comprueba el candado de producción: la clave clínica tiene que venir de un KMS externo.
2. Aplica las migraciones pendientes desde el worker, con el rol dueño.
3. Después, servidor a servidor:
   - copia la configuración (`compose.yaml`, `Caddyfile`, vigilante) y el certificado, para que todos los servidores estén siempre iguales;
   - descarga la imagen;
   - el servidor responde 503 en `/api/health`, así que el balanceador lo retira;
   - espera 20 s a que terminen las peticiones;
   - cambia la versión y comprueba que responde;
   - espera a que vuelva al balanceador antes de seguir con el siguiente.

Si un servidor no arranca con la versión nueva, el script le vuelve a poner la anterior, se detiene, y el resto sigue con la anterior. Durante el despliegue, el balanceador envía cada clínica (por su IP) siempre al mismo servidor, y todos usan la misma imagen, así que comparten la clave de las acciones de Next.js (el secreto `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` del CI la mantiene además entre versiones). Así un formulario abierto no falla al cambiar de versión. Si aun así pasa, la pantalla se recarga sola una vez.

**Volver atrás** (en menos de 5 minutos):

```bash
infra/scripts/desplegar.sh produccion "$(cat ~/.clinicsuite/produccion/version-anterior)" --sin-migrar
```

Por eso las migraciones siempre son compatibles con la versión anterior: primero se amplía, y se recorta en una versión posterior (auditoría O2).

## 6. Migraciones

- Se ejecutan **antes** de desplegar, como paso propio (`migrar.sh`), con `clinicsuite_owner` y `lock_timeout=5s`. Si una migración espera un cerrojo, falla en lugar de parar la agenda.
- **Paso obligatorio de la PR 17 (concurrencia).** Antes de aplicar `20261213000500_concurrencia` sobre una base que ya tenga citas, `migrar.sh` ejecuta `infra/sql/solapes-citas.sql`.
  - Si encuentra citas solapadas, se detiene sin tocar nada. Hay que anular a mano la cita que sobre en cada pareja y repetir.
  - Si la comprobación misma falla (red, contraseña, base cambiando de nodo), `migrar.sh` **aborta**: nunca migra sin haber comprobado.
  - Se puede ejecutar a mano en el worker con las variables de `owner.env` y `psql -f infra/sql/solapes-citas.sql`, que no debe devolver ninguna fila.
- **Si una migración falla,** Prisma la marca como fallida (error P3009) y bloquea todas las siguientes. Se corrige la causa y, desde el worker:

  ```bash
  # con owner.env subido a mano (y borrado después): sudo shred -u /etc/clinicsuite/owner.env
  sudo docker run --rm --env-file /etc/clinicsuite/owner.env \
    ghcr.io/annablanca1723/clinicsuite-migraciones:<commit> npx prisma migrate resolve --rolled-back <migración>
  ```

## 7. Copias y restauración

| Capa | Qué | Recuperación |
|---|---|---|
| Exoscale (Premium-4) | Dos réplicas en espera y copias con vuelta a cualquier minuto, 31 días | Si cae el nodo, el cambio es automático. Ante un error humano, se restaura a un minuto concreto en una base nueva (consola o `exo dbaas`) |
| cloudscale.ch | `pg_dump` **cada hora** (se guarda 3 días) y **cada noche** a las 02:30 (se guarda 30 días), cifrado con `age` antes de salir, con el recuento de filas por tabla hecho en la misma instantánea que el volcado. Nadie puede borrarlo antes de tiempo | Se descarga, se descifra con `copias-clave.txt` y se hace `pg_restore` en una base nueva |
| Restauración de prueba | Los domingos a las 05:00, el worker restaura la última copia externa en un PostgreSQL desechable. Comprueba la huella, que cada tabla tiene exactamente las filas del recuento y los triggers de protección, y después lo borra todo | Si falla, salta una alerta. Una copia que nunca se ha restaurado no cuenta |

Objetivos del piloto: **RPO ≤ 5 min** (cuánto se puede perder) y **RTO ≤ 4 h** (cuánto se tarda en volver). Si se perdiera el centro de datos entero de Exoscale, como mucho **1 hora** de datos (última copia horaria). Una vez al trimestre se hace un simulacro completo con cronómetro y se anota.

Comprobado en local (13/12/2026): la copia y la restauración de prueba funcionan sobre la base de la demo, también con filas borrándose y creándose sin parar durante la copia. La restauración rechaza una copia alterada («Huella distinta»).

## 8. Monitorización y alertas

La máquina `monitor` vigila con Prometheus:
- cada máquina (CPU, memoria y disco);
- la entrada pública, `https://<dominio>/api/health` vista como la ve una clínica;
- **cada servidor web por separado** (con dos servidores, la entrada sigue en verde aunque uno esté caído);
- la edad de la última copia y de la última restauración buenas.

En cada servidor web y en el worker, un vigilante (`reiniciar-colgados.timer`, cada minuto) reinicia el contenedor de la aplicación si su comprobación «vivo» falla tres veces: Docker por sí solo no reinicia un proceso colgado. En el worker, «vivo» quiere decir que el bucle de trabajos dio una vuelta hace menos de 60 s; un worker con el bucle bloqueado deja de escribir el latido y las métricas, y el vigilante lo reinicia. Solo toca los proyectos `clinicsuite` y `clinicsuite-app`, nunca la monitorización ni las copias.

Alertmanager envía un correo. Las S1 se repiten cada 30 min. Grafana no está abierto a internet: se entra por túnel SSH (`ssh -L 3000:localhost:3000 ubuntu@<ip monitor>` y `http://localhost:3000`).

| Alerta | Cuándo | Gravedad |
|---|---|---|
| EntradaCaida | Las clínicas no pueden entrar durante 2 min | S1 |
| ServidorWebFuera | Un servidor web lleva 5 min sin responder «listo» | S2 |
| CopiaDiariaAntigua | La última copia diaria externa tiene más de 26 h | S1 |
| CopiaHorariaAntigua | La última copia horaria externa tiene más de 2 h | S2 |
| RestauracionDePruebaAntigua | No hay restauración buena en 8 días | S2 |
| CertificadoCaducaPronto | Quedan menos de 14 días | S2 |
| MaquinaNoResponde / DiscoCasiLleno (> 80 %) / MemoriaAgotandose | — | S2 |

Antes del piloto, **cada alerta se dispara a propósito una vez en staging** y se comprueba que llega.

Faltan las alertas de 5xx, latencia, cola y outbox: necesitan que la aplicación publique métricas (P0-13).

## 9. Qué hacer si… (manuales cortos)

- **Salta ServidorWebFuera.** Un servidor no responde «listo». El vigilante de cada servidor reinicia en 1-3 min un contenedor colgado. Si sigue fuera:
  1. `ssh` al servidor: `sudo docker compose -p clinicsuite ps`, `sudo docker compose -p clinicsuite logs --tail 100 web`.
  2. Si es una máquina nueva del grupo (Exoscale la recreó), su IP no está en el filtro de la base: `terraform apply` del entorno y después `desplegar.sh` con la versión actual.
- **Salta EntradaCaida.**
  1. `curl https://<dominio>/api/health`. Si responde `db_unavailable`, es la base (siguiente punto).
  2. Si no responde: `ssh` a cada web y ejecutar `docker compose -p clinicsuite ps` y `logs --tail 100 web`.
  3. Volver atrás si coincide con un despliegue.
- **Base caída.** El cambio a la réplica es automático y tarda minutos. Si no vuelve, se abre una incidencia S1 con Exoscale y se valora restaurar a un minuto concreto (sección 7).
- **Disco lleno.** En la web: `docker system prune` (imágenes viejas). En el worker: `/var/lib/clinicsuite/copias`.
- **Sospecha de brecha.**
  1. Seguir `docs/CUMPLIMIENTO.md`: aviso al EDÖB «lo antes posible», art. 24 nLPD.
  2. Rotar todas las claves de la sección 3 y las de Terraform.
  3. Revisar el registro de accesos.
- **Worker caído (alerta TrabajosSinWorker) o cola atascada (ColaAtascada).** La web sigue funcionando; las exportaciones esperan en la cola.
  1. `ssh ubuntu@<ip worker> "cd /opt/clinicsuite/app && sudo docker compose ps && sudo docker compose logs --tail 200 worker"`.
  2. Si está «unhealthy», el vigilante lo reinicia solo en 1-3 min. Si está parado o sigue mal: `sudo docker compose up -d --force-recreate` (con los dos `--env-file` de `desplegar.sh`). Lo que estaba a medias vuelve a la cola solo.
  3. Trabajos dados por perdidos (TrabajosFallidos): `SELECT queue, "lastError", count(*) FROM "Job" WHERE status='DEAD' GROUP BY 1,2;`. Las exportaciones fallidas ya se ven en la pantalla como «No se pudo preparar»; la persona puede volver a pedirla.
- **Despliegue malo.** Volver atrás (sección 5). **Orden: primero la web, después el worker.** Al revés, la web nueva podría encolar trabajos con campos que el worker antiguo no conoce; esos trabajos no se pierden (esperan en la cola, con aviso en el registro), pero no avanzan hasta que vuelva un worker que los entienda. Si la migración ya se aplicó, la versión anterior sigue funcionando, porque las migraciones son compatibles con ella.

## 10. Antes de abrir al piloto (lo que esta infraestructura todavía no cubre)

Lo bloquean estos puntos del código, que van en sus propias PR con revisión:

1. ~~**Ficheros en el bucket.**~~ Hecho: la aplicación guarda fotos y documentos en el bucket S3 (`STORAGE_BACKEND=s3`, `src/lib/storage-s3.ts`), cifrados antes de salir, con tiempos máximos y cortacircuitos (si el bucket cae, solo fallan las fotos). `desplegar.sh` pone el acceso en `/etc/clinicsuite/almacen.env` desde `terraform output`. Falta la comprobación 4.6 en staging y decidir la **copia externa de los ficheros** (hoy solo están en SOS, con versiones 30 días; la copia horaria/diaria en cloudscale es de la base de datos).
2. ~~**Worker con cola** (P0-6)~~ Hecho para las **exportaciones** (cola en PostgreSQL `Job`, contenedor `worker` en la máquina worker, desplegado antes que la web y con vuelta atrás; alertas TrabajosSinWorker, ColaAtascada y TrabajosFallidos). Faltan, en sus PR: procesado de fotos en el worker, conservación programada, salida transaccional (outbox) para TARDOC y mensajes, y rol de base de datos propio del worker (`statement_timeout` 5 min).
3. **Métricas y logs estructurados** de la aplicación (P0-13 y O4) y sus alertas.
4. **Clave de datos clínicos en un KMS de otro proveedor suizo** (§3), con rotación y *crypto-shredding* (`CUMPLIMIENTO.md`), más el contrato de auxiliar y la confirmación del abogado (§1). **Bloquea los datos reales**, y `desplegar.sh` no despliega producción sin ella.
5. **E2E automático contra staging** tras cada despliegue, pruebas de carga y los dos simulacros (base caída y brecha).
6. **Generador de datos de volumen** guardado en el repositorio, para staging.

## 11. Coste mensual estimado

Es la opción 🟢 de `revisiones/opciones-alojamiento.md`: tarifas públicas de Exoscale (por hora × 730, misma cifra en CHF que en EUR) y de cloudscale.ch, sin IVA, consultadas el 13/12/2026. Hay que confirmarlas en la calculadora al abrir la cuenta.

| Pieza | Plan | CHF/mes |
|---|---|---|
| 2 servidores web | standard.large × 2 | ≈ 136 |
| Worker | standard.medium | ≈ 34 |
| Discos | — | ≈ 15 |
| Balanceador | NLB | ≈ 25 |
| PostgreSQL | **premium-4** (2 réplicas, 31 días) | ≈ 284 |
| Almacén de objetos | 100-200 GB | ≈ 4 |
| Copias en cloudscale.ch | horaria (3 días) + diaria (30 días) | ≈ 15 |
| Clave de cifrado fuera de Exoscale (KMS) | estimado, pendiente de elegir | ≈ 50 |
| Monitorización | standard.small | ≈ 17 |
| **Staging** | 1 web medium + worker small + NLB + hobbyist-2 | ≈ 76-95 |
| Varios (dominio, DNS, monitor externo) | — | ≈ 10 |
| **Total** | | **≈ 670-690 CHF** |

El staging de este código lleva su propio worker y balanceador, para ser la misma arquitectura en pequeño. Por eso puede costar unos 20 CHF más que en el documento de opciones. Para ahorrar, el worker de staging se puede apagar fuera de las pruebas.

## GLN: acceso de médico (secreto médico)

Un GLN de 13 cifras con el dígito de control bien calculado se puede inventar, y el GLN es lo que da acceso a
las historias clínicas. Por eso **solo cuenta un GLN comprobado en MedReg** (https://www.healthreg-public.admin.ch/medreg).
Las reglas para el piloto (revisión de la PR 29):

1. **Solo soporte de ClinicSuite comprueba**, nunca la clínica. Se hace con el script en el servidor, que la aplicación no ofrece.
2. Dirección da de alta al médico en Ajustes › Usuarios con su GLN. La cuenta queda «pendiente de comprobar en MedReg» y no ve datos de salud.
3. Soporte busca el GLN en MedReg y comprueba tres cosas: que existe, que la profesión es «Médico/a» y que el nombre coincide. Después concede el acceso con la **nota en formato fijo**, que la aplicación valida:
   `npm run verificar:gln -- --email medico@clinica.ch --operador "Nombre" --medreg "MedReg 2026-12-13: Weber Marc, Médico, autorización ZH"`
   La nota lleva la fecha de la consulta (de los últimos 7 días), el nombre tal como sale en MedReg, «Médico» o «Médica», y el cantón de la autorización de ejercicio («ninguna» si MedReg no la muestra).
   Para un médico-director (dirección con GLN) se añade `--gln 760…`. Al dar de alta con `alta:direccion`, se usan `--gln` y `--medreg` con el mismo formato.
4. **La comprobación caduca a los 365 días.** Pasado ese plazo, la cuenta deja de ver historias hasta que soporte la repite. Una vez al mes, soporte ejecuta `npm run verificar:gln -- --revisar`, que lista las pendientes, las caducadas y las que caducan en los próximos 30 días. Además, antes de cargar datos reales lista las fichas con un AVS que no cumple (solo los ids).
5. **Si dirección restablece la contraseña o el doble factor de un médico**, la cuenta pierde el acceso de médico (`user.physician_suspended`). Soporte llama al médico a un número conocido, nunca al que dé quien pidió el restablecimiento, confirma que es él quien va a usar la cuenta y repite el paso 3.
6. **Reemitir el acceso de dirección** (`alta:direccion -- --reemitir`, cuando no queda nadie más de dirección): la contraseña inicial y el código de activación se entregan **en persona y comprobando un documento de identidad** (o por videollamada con el documento, si no hay otra opción). No se envían nunca por email ni por chat. Si es médico-director, la cuenta pierde también el acceso de médico (`user.physician_suspended`) hasta que soporte repita el paso 3 con la persona ya identificada.
7. **Cuando un médico deja la clínica**, dirección lo desactiva **el mismo día** en Ajustes › Usuarios. Esto va en el contrato con la clínica.
8. Todo queda en el registro de accesos (`user.physician_granted` y `user.physician_suspended`). Dirección y los médicos lo ven durante 30 días en la página de inicio.

La migración `20261213001200_gln_verificado` se detiene si hay usuarios con un GLN no válido o médicos sin GLN, y dice cuáles son. Hay que corregirlos a mano y volver a migrar.
