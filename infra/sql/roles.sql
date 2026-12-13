-- Roles de PostgreSQL de ClinicSuite (auditoría O8 y revisión de PR 9).
-- Se ejecuta UNA vez por entorno con el usuario administrador del proveedor, ANTES de la primera migración:
--   psql "$(terraform output -raw bd_uri_admin)" -v ON_ERROR_STOP=1 \
--        -v pw_owner=... -v pw_app=... -v pw_copias=... -f infra/sql/roles.sql
-- Las contraseñas las genera quien despliega (gestor de contraseñas); no se guardan en el repositorio.
--
--   clinicsuite_owner   dueño de tablas y triggers. Solo lo usan las migraciones.
--   clinicsuite_app     la aplicación: leer y escribir filas. NO es dueño: no puede desactivar triggers,
--                       borrar tablas ni vaciarlas (TRUNCATE).
--   clinicsuite_copias  solo lectura, para la copia diaria a otro proveedor.

\set ON_ERROR_STOP 1

CREATE ROLE clinicsuite_owner LOGIN PASSWORD :'pw_owner';
CREATE ROLE clinicsuite_app LOGIN PASSWORD :'pw_app' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE clinicsuite_copias LOGIN PASSWORD :'pw_copias' NOSUPERUSER NOCREATEDB NOCREATEROLE;

-- PostgreSQL 16: quien crea un rol no puede actuar como él sin esta concesión (CREATE DATABASE … OWNER y
-- ALTER DEFAULT PRIVILEGES FOR ROLE la necesitan).
GRANT clinicsuite_owner TO CURRENT_USER;

CREATE DATABASE clinicsuite OWNER clinicsuite_owner;
\connect clinicsuite

-- Extensiones que usan las migraciones (en el proveedor solo las crea el administrador).
CREATE EXTENSION IF NOT EXISTS btree_gist;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO clinicsuite_owner;
GRANT USAGE ON SCHEMA public TO clinicsuite_app, clinicsuite_copias;

-- Lo que creen las migraciones (dueño clinicsuite_owner) recibe estos permisos automáticamente.
ALTER DEFAULT PRIVILEGES FOR ROLE clinicsuite_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO clinicsuite_app;
ALTER DEFAULT PRIVILEGES FOR ROLE clinicsuite_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO clinicsuite_app;
ALTER DEFAULT PRIVILEGES FOR ROLE clinicsuite_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO clinicsuite_copias;
ALTER DEFAULT PRIVILEGES FOR ROLE clinicsuite_owner IN SCHEMA public
  GRANT SELECT ON SEQUENCES TO clinicsuite_copias;

-- Tiempos máximos por rol (P0-7): una consulta colgada no bloquea la clínica.
ALTER ROLE clinicsuite_app SET statement_timeout = '15s';
ALTER ROLE clinicsuite_app SET lock_timeout = '5s';
ALTER ROLE clinicsuite_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE clinicsuite_owner SET lock_timeout = '5s';      -- una migración que espera un cerrojo falla en vez de parar la agenda
ALTER ROLE clinicsuite_copias SET statement_timeout = '0'; -- la copia completa puede tardar
ALTER ROLE clinicsuite_copias SET default_transaction_read_only = on;

-- La aplicación usa UTC; las fechas «del día suizo» las calcula con zona explícita.
ALTER DATABASE clinicsuite SET timezone = 'UTC';
