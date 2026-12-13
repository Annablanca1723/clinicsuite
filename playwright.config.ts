import { defineConfig } from "@playwright/test";

// Pruebas de extremo a extremo: un navegador real recorre el programa como lo haría la clínica.
// Requiere la base de datos con la demo (npm run db:seed) y la aplicación compilada (npm run build).
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3100",
    locale: "es-CH",
    timezoneId: "Europe/Zurich",
    launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run start -- -p 3100",
    url: "http://localhost:3100/api/health",
    reuseExistingServer: false,
    timeout: 120_000,
    // `next start` corre en modo producción, que exige elegir almacén: en las pruebas, disco.
    // Fallos simulados por cookie (src/lib/blocks.ts): solo aquí, nunca en un despliegue.
    env: { ...(process.env as Record<string, string>), STORAGE_BACKEND: process.env.STORAGE_BACKEND ?? "disco", CLINICSUITE_PERMITIR_FALLOS: "1" },
  },
});
