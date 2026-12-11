import { expect, test, type Page } from "@playwright/test";

const PASSWORD = process.env.DEMO_PASSWORD ?? "Lumen-demo-2026!";

async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.fill("#email", email);
  await page.fill("#password", PASSWORD);
  await Promise.all([page.waitForURL("/"), page.click("button:has-text('Entrar')")]);
}

/** Pulsa un botón de formulario y espera al resultado nuevo (Guardado o error). Falla si es un error. */
async function submitResult(page: Page, button: string) {
  // Cada acción deja un aviso con marca de tiempo propia; se espera a uno distinto del anterior.
  const any = page.locator('[data-testid="flash-ok"], [data-testid="flash-error"]');
  const before = (await any.count()) ? await any.first().getAttribute("data-ts") : null;
  await page.click(`button:has-text('${button}')`);
  const flash = before ? any.and(page.locator(`:not([data-ts="${before}"])`)) : any;
  await expect(flash).toHaveCount(1, { timeout: 15_000 });
  return (await flash.getAttribute("data-testid")) === "flash-ok" ? null : await flash.textContent();
}

async function submit(page: Page, button: string) {
  expect(await submitResult(page, button)).toBeNull();
}

test("la comprobación de salud responde", async ({ request }) => {
  const r = await request.get("/api/health");
  expect(r.status()).toBe(200);
  expect(await r.json()).toEqual({ status: "ok" });
});

test("sin sesión no se ve nada", async ({ page }) => {
  await page.goto("/pacientes");
  await expect(page).toHaveURL(/\/login/);
});

test("recorrido completo: médico trata, recepción factura y cobra", async ({ page }) => {
  // Médico: crea paciente, inyecta con lote, consentimiento firmado, nota firmada.
  await login(page, "medico@lumen.demo");
  const apellido = `Prueba${Date.now()}`;
  await page.goto("/pacientes");
  await page.fill("input[name=firstName]", "Eva");
  await page.fill("input[name=lastName]", apellido);
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.click("button:has-text('Crear ficha')")]);
  const fichaUrl = page.url().split("?")[0];

  await page.fill("input[name=alerts]", "Alergia a la lidocaína");
  await submit(page, "Guardar datos");
  await expect(page.locator("text=Alertas médicas:")).toBeVisible();

  // El lote de toxina que más tarde caduca tiene existencias de sobra para la prueba.
  const lotOption = page.locator("select[name=lotId] option", { hasText: "C4610B" });
  await page.selectOption("select[name=lotId]", (await lotOption.getAttribute("value"))!);
  await page.fill("input[name=zone]", "glabela");
  await page.fill("input[name=quantity]", "20");
  await submit(page, "Registrar punto de inyección");
  await expect(page.locator("td", { hasText: "glabela" })).toBeVisible();

  const canvas = page.locator("canvas");
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 40, { steps: 10 });
  await page.mouse.up();
  await submit(page, "Registrar consentimiento firmado");
  await expect(page.locator("text=con firma")).toBeVisible();

  await page.fill("textarea[name=body]", "Sin incidencias.");
  await submit(page, "Guardar nota");
  await submit(page, "Firmar y bloquear");
  await expect(page.locator("text=/Firmada \\d/")).toBeVisible();

  // Cita para hoy a una hora libre del médico (23:00), creada desde la agenda.
  // Busca un hueco libre de la esteticista hoy (la prueba se puede repetir sobre la misma base).
  let booked = false;
  for (let h = 6; h <= 22 && !booked; h++) {
    await page.goto("/agenda");
    await page.selectOption("select[name=patientId]", { label: `${apellido}, Eva` });
    await page.selectOption("select[name=serviceId]", { label: "HydraFacial (60 min)" });
    await page.selectOption("select[name=practitionerId]", { label: "Nina Rossi" });
    await page.fill("input[name=time]", `${String(h).padStart(2, "0")}:00`);
    booked = (await submitResult(page, "Reservar")) === null;
  }
  expect(booked).toBe(true);

  // Recepción: no ve las alertas médicas, cierra la cita, factura y cobra.
  await page.click("button:has-text('Cerrar sesión')");
  await login(page, "recepcion@lumen.demo");
  await page.goto(fichaUrl);
  await expect(page.locator("text=lidocaína")).toHaveCount(0);
  await expect(page.locator("text=tiene alertas médicas")).toBeVisible();

  await page.goto("/agenda");
  const card = page.locator("div.rounded-lg", { hasText: apellido });
  await Promise.all([page.waitForURL(/\/caja\/c/), card.locator("button:has-text('Cerrar y facturar')").click()]);
  await page.fill("input[name=description]", "Crema reparadora");
  await page.fill("input[name=price]", "39.00");
  await submit(page, "Añadir");
  await submit(page, "Emitir factura");
  await expect(page.locator("text=/Factura \\d{4}-\\d{5}/")).toBeVisible();
  await page.selectOption("select[name=method]", "TWINT");
  await submit(page, "Cobrado");
  await expect(page.locator(".badge", { hasText: "Pagada" })).toBeVisible();

  // Recepción no puede entrar en stock ni en el registro de accesos.
  await page.goto("/stock");
  await expect(page).toHaveURL(/denegado=1/);
});
