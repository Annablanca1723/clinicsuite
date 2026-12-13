-- Búsqueda de pacientes entre miles (ronda de 117 pruebas, 108/109; auditoría P0 índices):
-- sin acentos ni diéresis («Muller» encuentra «Müller»), por nombre completo en cualquier orden, por teléfono
-- (solo cifras) y por email, con índices trigrama para que siga siendo rápida con 20 000+ fichas.
-- pg_trgm y unaccent son extensiones «trusted»: el dueño de la base puede crearlas (también en el PostgreSQL
-- gestionado de Exoscale).
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- unaccent() es STABLE (depende del diccionario por defecto); para indexar hace falta una versión IMMUTABLE con
-- el diccionario fijo. Es el patrón documentado por PostgreSQL.
CREATE OR REPLACE FUNCTION cs_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

-- Texto de búsqueda de una ficha: nombre, apellidos y email sin acentos y en minúsculas.
CREATE OR REPLACE FUNCTION cs_patient_search_text(first_name text, last_name text, email text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT lower(public.cs_unaccent(coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' || coalesce(email, ''))) $$;

-- Teléfono solo con cifras («+41 79 123 45 67» → «41791234567»).
CREATE OR REPLACE FUNCTION cs_digits(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT regexp_replace($1, '[^0-9]', '', 'g') $$;

CREATE INDEX "Patient_search_trgm" ON "Patient"
  USING gin (cs_patient_search_text("firstName", "lastName", "email") gin_trgm_ops);
CREATE INDEX "Patient_phone_digits_trgm" ON "Patient"
  USING gin (cs_digits("phone") gin_trgm_ops);
-- Orden de las listas (apellidos, nombre) dentro de cada clínica, para paginar sin ordenar miles de filas.
CREATE INDEX "Patient_clinic_name_idx" ON "Patient" ("clinicId", "lastName", "firstName", "id");
