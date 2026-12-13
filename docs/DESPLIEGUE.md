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
            worker   copia diaria cifrada, restauración de prueba semanal, migraciones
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
| `infra/maquinas/*` | Configuración de cada máquina: web (Caddy y aplicación), worker (copias) y monitor |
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

## 2. Lo que hace anna una vez (cuentas y claves)

1. **Exoscale.** Crear la organización y activar la facturación.
   - En *IAM*, crear una clave de API para Terraform. Se guarda en el gestor de contraseñas y nunca se envía por chat.
   - En *Compute › SSH keys*, subir su clave SSH pública.
2. **Bucket del estado de Terraform.** En la consola de Exoscale, en *Storage*, crear un bucket privado en `ch-gva-2`, por ejemplo `clinicsuite-estado-<algo>`.
   - Guarda el estado de Terraform, que contiene la contraseña del administrador de la base.
3. **cloudscale.ch.** Crear la cuenta y un token de API con permiso de escritura.
4. **Dominio.** Delegar el DNS del dominio (p. ej. `clinicsuite.ch`) a Exoscale DNS. Lo necesitan los certificados (reto DNS-01).
5. **GitHub.** Crear un token *fine-grained* con permiso de solo lectura de paquetes, para que las máquinas descarguen la imagen.
6. **Monitor externo y latidos.** Contratar un servicio de vigilancia de URL alojado en Suiza o en la UE.
   - Tres «latidos»: copia horaria (avisa a las 2 h), copia diaria (26 h) y restauración de prueba (8 días).
   - Una sonda de `https://<dominio>/api/health` cada minuto, desde fuera de Exoscale.

## 3. Carpeta de secretos (en el ordenador de quien despliega)

Va en `~/.clinicsuite/produccion/` y `~/.clinicsuite/staging/`, con permisos 0700. **Nunca va en el repositorio.** Además, hay una copia en el gestor de contraseñas.

| Fichero | Contenido | Cómo se genera |
|---|---|---|
| `secrets.env` | `DATABASE_URL=postgresql://clinicsuite_app:…@<bd_host>:21699/clinicsuite?sslmode=require` y `CLINICAL_DATA_KEY=…` | `openssl rand -base64 32` para la clave. **Una distinta por entorno.** Si se pierde la de producción, los datos clínicos no se pueden leer: guardarla también en papel, en una caja fuerte |
| `owner.url` | La misma conexión, con `clinicsuite_owner` (solo para las migraciones) | — |
| `copias.env` | Ver `infra/maquinas/worker/copias.env.ejemplo` | Usuario `clinicsuite_copias` y salida `rclone` de `copias-externas` |
| `copias-clave.txt` | La identidad de `age` | `age-keygen -o copias-clave.txt`. La línea `age1…` va como `AGE_DESTINATARIO`. Imprimirla y guardarla en la caja fuerte |
| `ghcr.token` | El token de GitHub del paso 2.5 | — |
| `alertmanager.yml` | El correo de alertas | Ver `infra/maquinas/monitor/alertmanager.yml.ejemplo` |
| `grafana.env` | `GF_SECURITY_ADMIN_PASSWORD=…` | `openssl rand -base64 24` |

> Hoy la clave de datos clínicos vive en `secrets.env`, dentro de las máquinas web. El paso siguiente pendiente (`CUMPLIMIENTO.md`) es moverla a un KMS. Exoscale ya ofrece «KMS Key» en Terraform: hay que evaluarlo, junto con la rotación y el *crypto-shredding*.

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

# 4.4 Primer despliegue (aplica las migraciones y arranca la web), copias y monitorización
cd ../../..
infra/scripts/desplegar.sh staging <commit de main>
infra/scripts/configurar-worker.sh staging      # hace ya las primeras copias y la primera restauración de prueba
infra/scripts/configurar-monitor.sh produccion  # solo producción tiene máquina de monitorización
```

**Staging solo con datos sintéticos:** se carga con `npm run db:seed` (demo) y con el generador de volumen, que todavía hay que guardar en el repositorio. Nunca se copian datos reales a staging.

## 5. Publicar una versión

1. La PR se integra en `main` con el CI en verde y la aprobación del especialista. El CI publica `ghcr.io/annablanca1723/clinicsuite:<commit>`.
2. `infra/scripts/desplegar.sh staging <commit>`. Después se pasa el recorrido e2e contra staging.
3. `infra/scripts/desplegar.sh produccion <commit>`. **La misma imagen**, nunca una reconstruida.

Qué hace `desplegar.sh`:
1. Aplica las migraciones pendientes desde el worker, con el rol dueño.
2. Después, servidor a servidor:
   - descarga la imagen;
   - el servidor responde 503 en `/api/health`, así que el balanceador lo retira;
   - espera 20 s a que terminen las peticiones;
   - cambia la versión y comprueba que responde;
   - espera a que vuelva al balanceador antes de seguir con el siguiente.

Si un servidor no arranca, el script se detiene y el resto sigue con la versión anterior.

**Volver atrás** (en menos de 5 minutos):

```bash
infra/scripts/desplegar.sh produccion "$(cat ~/.clinicsuite/produccion/version-anterior)" --sin-migrar
```

Por eso las migraciones siempre son compatibles con la versión anterior: primero se amplía, y se recorta en una versión posterior (auditoría O2).

## 6. Migraciones

- Se ejecutan **antes** de desplegar, como paso propio (`migrar.sh`), con `clinicsuite_owner` y `lock_timeout=5s`. Si una migración espera un cerrojo, falla en lugar de parar la agenda.
- **Paso obligatorio de la PR 17 (concurrencia).** Antes de aplicar `20261213000500_concurrencia` sobre una base que ya tenga citas, `migrar.sh` ejecuta `infra/sql/solapes-citas.sql`.
  - Si encuentra citas solapadas, se detiene sin tocar nada. Hay que anular a mano la cita que sobre en cada pareja y repetir.
  - Se puede ejecutar a mano con `psql "<owner.url>" -f infra/sql/solapes-citas.sql`, que no debe devolver ninguna fila.
- **Si una migración falla,** Prisma la marca como fallida (error P3009) y bloquea todas las siguientes. Se corrige la causa y, desde el worker:

  ```bash
  docker run --rm -e DATABASE_URL="$(sudo cat /etc/clinicsuite/owner.url)" \
    ghcr.io/annablanca1723/clinicsuite-migraciones:<commit> npx prisma migrate resolve --rolled-back <migración>
  ```

## 7. Copias y restauración

| Capa | Qué | Recuperación |
|---|---|---|
| Exoscale (Premium-4) | Dos réplicas en espera y copias con vuelta a cualquier minuto, 31 días | Si cae el nodo, el cambio es automático. Ante un error humano, se restaura a un minuto concreto en una base nueva (consola o `exo dbaas`) |
| cloudscale.ch | `pg_dump` **cada hora** (se guarda 3 días) y **cada noche** a las 02:30 (se guarda 30 días), cifrado con `age` antes de salir, con manifiesto de filas por tabla. Nadie puede borrarlo antes de tiempo | Se descarga, se descifra con `copias-clave.txt` y se hace `pg_restore` en una base nueva |
| Restauración de prueba | Los domingos a las 05:00, el worker restaura la última copia externa en un PostgreSQL desechable. Comprueba la huella, las filas por tabla y los triggers de protección, y después lo borra todo | Si falla, salta una alerta. Una copia que nunca se ha restaurado no cuenta |

Objetivos del piloto: **RPO ≤ 5 min** (cuánto se puede perder) y **RTO ≤ 4 h** (cuánto se tarda en volver). Si se perdiera el centro de datos entero de Exoscale, como mucho **1 hora** de datos (última copia horaria). Una vez al trimestre se hace un simulacro completo con cronómetro y se anota.

Comprobado en local (13/12/2026): la copia y la restauración de prueba funcionan sobre la base de la demo. La restauración rechaza una copia alterada («Huella distinta»).

## 8. Monitorización y alertas

La máquina `monitor` vigila con Prometheus:
- cada máquina (CPU, memoria y disco);
- la entrada pública, `https://<dominio>/api/health` vista como la ve una clínica;
- la edad de la última copia y de la última restauración buenas.

Alertmanager envía un correo. Las S1 se repiten cada 30 min.

| Alerta | Cuándo | Gravedad |
|---|---|---|
| EntradaCaida | Las clínicas no pueden entrar durante 2 min | S1 |
| CopiaDiariaAntigua | La última copia diaria externa tiene más de 26 h | S1 |
| CopiaHorariaAntigua | La última copia horaria externa tiene más de 2 h | S2 |
| RestauracionDePruebaAntigua | No hay restauración buena en 8 días | S2 |
| CertificadoCaducaPronto | Quedan menos de 14 días | S2 |
| MaquinaNoResponde / DiscoCasiLleno (> 80 %) / MemoriaAgotandose | — | S2 |

Antes del piloto, **cada alerta se dispara a propósito una vez en staging** y se comprueba que llega.

Faltan las alertas de 5xx, latencia, cola y outbox: necesitan que la aplicación publique métricas (P0-13).

## 9. Qué hacer si… (manuales cortos)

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
- **Despliegue malo.** Volver atrás (sección 5). Si la migración ya se aplicó, la versión anterior sigue funcionando, porque las migraciones son compatibles con ella.

## 10. Antes de abrir al piloto (lo que esta infraestructura todavía no cubre)

Lo bloquean estos puntos del código, que van en sus propias PR con revisión:

1. **Ficheros en el bucket.** Hoy la aplicación guarda fotos y documentos en el disco de la máquina (`LocalDiskStore`). Con **dos** servidores web, una foto subida a uno no se vería desde el otro.
   - Hace falta la implementación S3 de `BlobStore`, que use `bucket_ficheros` y las claves `ficheros_clave`/`ficheros_secreto`.
   - Hasta entonces, staging funciona con un solo servidor y producción no se abre a datos reales.
2. **Worker con cola** (P0-6): exportaciones, fotos y conservación fuera del proceso web.
3. **Métricas y logs estructurados** de la aplicación (P0-13 y O4) y sus alertas.
4. **Clave de datos clínicos en un KMS**, con rotación (`CUMPLIMIENTO.md`).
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
