# Instrucciones para trabajar en ClinicSuite

- Idioma del producto y de la documentación: español. Identificadores de código en inglés.
- Lee `docs/ARQUITECTURA.md` antes de cambiar nada. Las reglas de módulos son obligatorias:
  entrada pública única, dependencias declaradas, cada tabla con un dueño, pantallas sin acceso
  directo a la base de datos, avisos entre módulos por eventos.
- Nunca relajes `tests/architecture.test.ts` para que pase un cambio; cambia el diseño.
- Todo cambio va en una rama y PR; no se integra si CI no está en verde (tipos, lint, pruebas,
  arquitectura, build, e2e).
- Seguridad: datos clínicos siempre cifrados con `encrypt()`, toda operación sensible con `assertCan` y `audit`.
- Importes en céntimos (Rappen) enteros; IVA en puntos básicos.
- Pruebas: `npm test` (necesita base `clinicsuite_test`), `npm run test:e2e` (necesita demo y build).
