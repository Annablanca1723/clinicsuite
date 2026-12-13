import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { codeAt, currentStep } from "../src/lib/totp";

const PASSWORD = process.env.DEMO_PASSWORD ?? "Lumen-demo-2026!";
const DEMO_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"; // ver prisma/seed.ts

/** Elige una ficha en el buscador de los formularios (escribe y pulsa en el resultado). */
async function pickPatient(page: Page, search: string, label: string) {
  const input = page.getByTestId("patient-picker");
  await input.fill(search);
  await page.getByRole("option", { name: label }).first().click();
  await expect(input).toHaveValue(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
}

/**
 * Escribe un código de la app. Cada código vale una sola vez: si otra prueba ya gastó el del intervalo actual y
 * el siguiente, espera al primer intervalo sin usar (como haría una persona: esperar al código nuevo).
 */
async function enterCode(page: Page, secret: string, button: string) {
  const start = currentStep();
  for (const step of [start, start + 1, start + 2]) {
    while (currentStep() < step - 1) await page.waitForTimeout(1000); // se acepta ±1 intervalo
    await page.fill("input[name=code]", codeAt(secret, step));
    // Se espera a una URL distinta de la actual (tras un primer intento fallido, la actual ya lleva «error»).
    const before = page.url();
    await Promise.all([page.waitForURL((u) => u.href !== before && (!u.pathname.startsWith("/login") || u.search.includes("error"))), page.click(`button:has-text('${button}')`)]);
    if (!page.url().includes("/login")) return;
  }
  throw new Error("No se aceptó el código del doble factor");
}

async function login(page: Page, email: string, password = PASSWORD) {
  await page.goto("/login");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await Promise.all([page.waitForURL(/\/login\/(codigo|configurar)/), page.click("button:has-text('Continuar')")]);
}

async function loginDemo(page: Page, email: string) {
  await login(page, email);
  await expect(page).toHaveURL(/\/login\/codigo/);
  await enterCode(page, DEMO_TOTP_SECRET, "Entrar");
  await expect(page).toHaveURL("/");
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

/** Firma con el dedo en la tablet (trazo sobre el lienzo). */
async function signOnCanvas(page: Page) {
  const canvas = page.locator("canvas");
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 40, { steps: 10 });
  await page.mouse.up();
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

test("la contraseña sola no da acceso: falta el código", async ({ page }) => {
  // Usuario que no se usa en otras pruebas: los códigos incorrectos cuentan para el bloqueo.
  await login(page, "estetica@lumen.demo");
  await page.goto("/pacientes");
  await expect(page).toHaveURL(/\/login\/codigo/);
  await page.fill("input[name=code]", "000000");
  await page.click("button:has-text('Entrar')");
  await expect(page.getByTestId("flash-error")).toContainText("Código incorrecto");
});

test("alta de usuario: contraseña inicial, doble factor y cambio de contraseña", async ({ page }) => {
  await loginDemo(page, "direccion@lumen.demo");
  await page.goto("/ajustes/usuarios");
  const email = `nueva-${Date.now()}@lumen.demo`;
  const form = page.locator("form:has(input[name=initialPassword])");
  await form.locator("input[name=name]").fill("Nueva Enfermera");
  await form.locator("input[name=email]").fill(email);
  await form.locator("select[name=role]").selectOption("NURSE");
  await form.locator("input[name=initialPassword]").fill("Inicial-provisional-1");
  await submit(page, "Crear usuario");
  await expect(page.locator("td", { hasText: email })).toBeVisible();
  // El código de activación se muestra una sola vez a dirección.
  const activation = (await page.getByTestId("activation-code").textContent())!.trim();
  expect(activation).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await page.click("button:has-text('Ya lo he anotado')");
  await expect(page.getByTestId("activation-code")).toHaveCount(0);
  await Promise.all([page.waitForURL(/\/login$/), page.click("button:has-text('Cerrar sesión')")]); // esperar a que la sesión se cierre

  await login(page, email, "Inicial-provisional-1");
  await expect(page).toHaveURL(/\/login\/configurar/);
  await page.click("summary");
  const secret = (await page.getByTestId("totp-secret").textContent())!.trim();
  // Sin el código de activación, la contraseña sola no registra el móvil.
  await page.fill("input[name=activation]", "AAAA-BBBB-CCCC");
  await page.fill("input[name=code]", codeAt(secret, currentStep()));
  await Promise.all([page.waitForURL(/error=/), page.click("button:has-text('Activar y entrar')")]);
  await expect(page.getByText(/activación incorrecto/)).toBeVisible();
  await page.goto("/login/configurar");
  await page.fill("input[name=activation]", activation);
  await enterCode(page, secret, "Activar y entrar");
  // Códigos de recuperación: se ven una vez.
  await expect(page).toHaveURL(/\/cuenta\/recuperacion/);
  await expect(page.getByTestId("recovery-codes").locator("li")).toHaveCount(10);
  // Esperar a salir de /cuenta/recuperacion (el patrón /cuenta/ ya coincidía antes de pulsar).
  await Promise.all([page.waitForURL((u) => !u.pathname.endsWith("/recuperacion")), page.click("button:has-text('Los he guardado')")]);
  await expect(page).toHaveURL(/\/cuenta/);
  await page.goto("/cuenta/recuperacion");
  await expect(page.getByTestId("recovery-codes")).toHaveCount(0);
  // Con contraseña inicial, cualquier página lleva a cambiarla.
  await page.goto("/pacientes");
  await expect(page).toHaveURL(/\/cuenta/);
  await page.fill("input[name=current]", "Inicial-provisional-1");
  await page.fill("input[name=next]", "Mi-contraseña-definitiva");
  await page.fill("input[name=repeat]", "Mi-contraseña-definitiva");
  await submit(page, "Cambiar contraseña");
  await page.goto("/pacientes");
  await expect(page).toHaveURL(/\/pacientes/);
});

test("recorrido completo: médico trata, recepción factura y cobra", async ({ page }) => {
  // Médico: crea paciente, inyecta con lote, consentimiento firmado, nota firmada.
  await loginDemo(page, "medico@lumen.demo");
  const apellido = `Prueba${Date.now()}`;
  await page.goto("/pacientes");
  await page.fill("input[name=firstName]", "Eva");
  await page.fill("input[name=lastName]", apellido);
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.click("button:has-text('Crear ficha')")]);
  const fichaUrl = page.url().split("?")[0];

  await page.fill("input[name=alerts]", "Alergia a la lidocaína");
  await submit(page, "Guardar datos");
  await expect(page.locator("text=Alertas médicas:")).toBeVisible();

  // Sin consentimiento de fotos firmado no se pueden subir fotos.
  await expect(page.getByTestId("photo-consent-missing")).toBeVisible();
  await expect(page.locator("input[name=photo]")).toHaveCount(0);
  // El texto entero del consentimiento está a la vista antes de firmar.
  await page.click("a:has-text('Uso de fotografías clínicas')");
  await expect(page.getByTestId("consent-text")).toContainText("Autorizo la toma de fotografías");
  await signOnCanvas(page);
  await submit(page, "Registrar consentimiento firmado");
  await expect(page.getByTestId("photo-consent-missing")).toHaveCount(0);

  // Foto clínica de «antes»: se sube, se ve en la galería y se sirve descifrada solo con sesión.
  const jpeg = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 210, g: 160, b: 140 } } }).jpeg().toBuffer();
  await page.setInputFiles("input[name=photo]", { name: "antes.jpg", mimeType: "image/jpeg", buffer: jpeg });
  await page.fill("form:has(input[name=photo]) input[name=zone]", "labios");
  await submit(page, "Guardar foto");
  const img = page.locator("figure img").first();
  await expect(img).toBeVisible();
  const src = (await img.getAttribute("src"))!;
  const photoRes = await page.request.get(src);
  expect(photoRes.status()).toBe(200);
  expect(photoRes.headers()["cache-control"]).toContain("no-store");
  const anon = await page.context().browser()!.newContext();
  const anonRes = await anon.request.get(new URL(src, page.url()).toString(), { maxRedirects: 0 });
  expect(anonRes.status()).not.toBe(200);
  await anon.close();

  // Retirar la foto: deja de verse en la ficha; el médico la consulta aparte indicando el motivo.
  await page.locator("figure details summary", { hasText: "Retirar" }).first().click();
  await page.locator("figure select[name=reason]").first().selectOption("WRONG_PATIENT");
  await submit(page, "OK");
  await expect(page.locator("figure img")).toHaveCount(0);
  await page.click("a:has-text('Fotos retiradas')");
  await page.selectOption("select[name=reason]", "CORRECTION");
  await page.click("button:has-text('Consultar')");
  await expect(page.locator("text=Motivo registrado")).toBeVisible();
  await expect(page.locator("figure img")).toHaveCount(1);
  await expect(page.locator("figcaption", { hasText: "Es de otra paciente" })).toBeVisible();
  await Promise.all([page.waitForURL(fichaUrl), page.click("button:has-text('Cerrar la consulta')")]);

  // El lote de toxina que más tarde caduca tiene existencias de sobra para la prueba.
  const fillInjection = async () => {
    const lotOption = page.locator("select[name=lotId] option", { hasText: "C4610B" });
    await page.selectOption("select[name=lotId]", (await lotOption.getAttribute("value"))!);
    await page.fill("form:has(select[name=lotId]) input[name=zone]", "glabela");
    await page.fill("input[name=quantity]", "20");
  };
  // Sin consentimiento firmado para la toxina, no se puede inyectar.
  await expect(page.getByTestId("valid-consents")).toContainText("Sin consentimiento de tratamiento vigente");
  await page.check("input[name=warningsReviewed]");
  await fillInjection();
  expect(await submitResult(page, "Registrar punto de inyección")).toMatch(/Falta el consentimiento/);
  await page.click("a:has-text('Tratamiento con toxina botulínica')");
  await expect(page.getByTestId("consent-text")).toContainText("ptosis");
  await signOnCanvas(page);
  await submit(page, "Registrar consentimiento firmado");
  await expect(page.locator("li", { hasText: "Tratamiento con toxina botulínica" }).locator("text=con firma")).toBeVisible();
  // Se ve en qué consentimiento se basa la inyección y hasta cuándo vale.
  await expect(page.getByTestId("valid-consents")).toContainText(/Tratamiento con toxina botulínica» \(v1\) firmado el .* vale hasta el/);
  // Tiene alergia a la lidocaína: el aviso aparece y hay que marcar que se ha revisado.
  await expect(page.getByTestId("injection-warnings")).toContainText("lidocaína");
  await page.check("input[name=warningsReviewed]");
  await fillInjection();
  await submit(page, "Registrar punto de inyección");
  await expect(page.locator("td", { hasText: "glabela" })).toBeVisible();

  // F14: la zona se anotó mal. Se corrige: el registro queda tachado, con motivo, y se anota el bueno.
  const fix = page.getByTestId("fix-injection").first();
  await fix.locator("summary").click();
  await fix.locator("input[value=ZONA_ERRONEA]").check();
  await fix.locator("input[name=zone]").fill("entrecejo");
  await fix.locator("textarea[name=detail]").fill("Se escribió la zona de la sesión anterior");
  await submit(page, "Guardar corrección");
  await expect(page.getByTestId("injection-voided")).toContainText("zona equivocada");
  await expect(page.locator("td", { hasText: "entrecejo" })).toBeVisible();

  // Retirada de lote (alerta de Swissmedic): la paciente aparece con la zona descifrada,
  // y los movimientos del lote (con sus motivos cifrados) se leen sin error.
  await page.goto("/stock");
  await page.click("a:has-text('C4610B')");
  await expect(page.locator("h2", { hasText: "Pacientes tratados con este lote" })).toBeVisible();
  await expect(page.locator("tr", { hasText: apellido }).locator("td", { hasText: "glabela" })).toBeVisible();
  // La anulada sigue en la lista, marcada; la buena, válida.
  await expect(page.locator("tr", { hasText: "glabela" }).getByTestId("recall-status")).toContainText("Anulada: corregida (zona equivocada)");
  await expect(page.locator("tr", { hasText: "entrecejo" }).getByTestId("recall-status")).toHaveText("Válida");
  // La lista se descarga en CSV para avisar a las pacientes (ronda de 117 pruebas, 87).
  const csvRes = await page.request.get(await page.getByTestId("recall-csv").getAttribute("href") as string);
  expect(csvRes.headers()["content-type"]).toContain("text/csv");
  const csvText = await csvRes.text();
  expect(csvText).toContain(apellido);
  expect(csvText).toContain("Anulada: corregida (zona equivocada)");
  // Sin zona ni dosis (minimización): la cabecera es la fijada y la zona no aparece.
  expect(csvText.split("\r\n")[0]).toBe("\uFEFFFecha de la inyección;Estado;Apellidos;Nombre;Teléfono;Email;Profesional");
  expect(csvText).not.toContain("entrecejo");
  await expect(page.locator("td", { hasText: "Distribuidor X" }).first()).toBeVisible();
  // Un lote de la demo con inyección sembrada (C4521A) también se abre.
  await page.goto("/stock");
  await page.click("a:has-text('C4521A')");
  await expect(page.locator("h2", { hasText: "Pacientes tratados con este lote" })).toBeVisible();
  await page.goto(fichaUrl);

  await page.fill("textarea[name=body]", "Sin incidencias.");
  await submit(page, "Guardar nota");
  await submit(page, "Firmar y bloquear");
  await expect(page.locator("text=/Firmada \\d/")).toBeVisible();

  // Cita para hoy a una hora libre del médico (23:00), creada desde la agenda.
  // Busca un hueco libre de la esteticista hoy (la prueba se puede repetir sobre la misma base).
  let booked = false;
  for (let h = 6; h <= 22 && !booked; h++) {
    await page.goto("/agenda");
    await pickPatient(page, `Eva ${apellido}`, `${apellido}, Eva`);
    await page.selectOption("select[name=serviceId]", { label: "HydraFacial (60 min)" });
    await page.selectOption("select[name=practitionerId]", { label: "Nina Rossi" });
    await page.fill("input[name=time]", `${String(h).padStart(2, "0")}:00`);
    booked = (await submitResult(page, "Reservar")) === null;
  }
  expect(booked).toBe(true);

  // Recepción: no ve las alertas médicas, cierra la cita, factura y cobra.
  await Promise.all([page.waitForURL(/\/login$/), page.click("button:has-text('Cerrar sesión')")]); // esperar a que la sesión se cierre
  await loginDemo(page, "recepcion@lumen.demo");
  await page.goto(fichaUrl);
  await expect(page.locator("text=lidocaína")).toHaveCount(0);
  await expect(page.locator("text=tiene alertas médicas")).toBeVisible();

  await page.goto("/agenda");
  const card = page.locator("div.rounded-lg", { hasText: apellido });
  await Promise.all([page.waitForURL(/\/caja\/c/), card.locator("button:has-text('Cerrar y facturar')").click()]);
  // Un precio mal escrito no se guarda como 0 CHF (F7).
  await page.fill("input[name=description]", "Crema reparadora");
  await page.fill("input[name=price]", "abc");
  expect(await submitResult(page, "Añadir")).toMatch(/Importe no válido/);
  await page.fill("input[name=description]", "Crema reparadora");
  await page.fill("input[name=price]", "39.00");
  await submit(page, "Añadir");
  await submit(page, "Emitir factura");
  await expect(page.locator("text=/Factura \\d{4}-\\d{5}/")).toBeVisible();
  await expect(page.getByTestId("due-date")).toBeVisible();
  // Impresa: factura en alemán (cantón ZH) con QR-factura y referencia QR (la demo usa un QR-IBAN).
  await page.emulateMedia({ media: "print" });
  await expect(page.getByTestId("qr-code").locator("svg").first()).toBeVisible();
  await expect(page.getByTestId("qr-receipt")).toContainText("Empfangsschein");
  await expect(page.getByTestId("qr-receipt")).toContainText("CH44 3199 9123 0008 8901 2");
  // Fecha de la prestación y quien hizo el tratamiento (la esteticista de la cita, no recepción).
  await expect(page.getByTestId("service-date")).toContainText("Leistungsdatum");
  await expect(page.locator(".print-only")).toContainText("Leistungserbringer: Nina Rossi");
  if (process.env.INVOICE_PDF) await page.pdf({ path: process.env.INVOICE_PDF, format: "A4", printBackground: true, preferCSSPageSize: true });
  await page.emulateMedia({ media: "screen" });
  await page.selectOption("select[name=method]", "TWINT");
  await submit(page, "Cobrado");
  await expect(page.locator(".badge", { hasText: "Pagada" })).toBeVisible();

  // Recepción no puede entrar en stock ni en el registro de accesos.
  await page.goto("/stock");
  await expect(page).toHaveURL(/denegado=1/);
});

test("edición estética: sin nada médico en pantalla", async ({ page }) => {
  await loginDemo(page, "direccion@aura.demo");
  await expect(page.locator("aside")).toContainText("SalonSuite");
  await page.click("aside a:has-text('Clientas')");
  await expect(page.locator("h1")).toHaveText("Clientas");
  await page.click("a:has-text('Steiner')");
  await expect(page.locator("h1")).toContainText("Julia Steiner");
  for (const medical of ["Anamnesis", "Inyectables", "Consentimientos", "Nº AVS", "Alertas médicas", "Fotos"]) {
    await expect(page.locator(`text=${medical}`)).toHaveCount(0);
  }
  await expect(page.locator("a:has-text('Exportar datos')")).toBeVisible();
  // Una pantalla médica, pedida directamente, no se abre.
  await page.goto(page.url() + "/fotos-retiradas");
  await expect(page).toHaveURL(/denegado=1/);

  // Ningún texto de clínica en las demás pantallas (2ª ronda S14).
  const MEDICAL_WORDS = /paciente|clínica|toxina|rellenos|tratamiento médico|médic|enfermería/i;
  for (const url of ["/", "/agenda", "/caja", "/stock", "/ajustes/facturacion", "/ajustes/usuarios"]) {
    await page.goto(url);
    await expect(page.locator("main"), url).not.toContainText(MEDICAL_WORDS);
  }

  // Un centro no sujeto a IVA factura sin bloquearse y sin marcar nada como médico (2ª ronda N1).
  await page.goto("/ajustes/facturacion");
  await expect(page.getByTestId("vat-registration").locator("input[value=no]")).toBeChecked();
  await page.goto("/caja");
  await pickPatient(page, "julia steiner", "Steiner, Julia");
  await Promise.all([page.waitForURL(/\/caja\/c/), page.click("button:has-text('Crear borrador')")]);
  await expect(page.getByTestId("no-vat")).toBeVisible();
  await page.fill("input[name=description]", "Corte y peinado");
  await page.fill("input[name=price]", "80");
  await submit(page, "Añadir");
  await submit(page, "Emitir factura");
  await expect(page.locator("text=/Factura \\d{4}-\\d{5}/")).toBeVisible();
  await expect(page.locator("main")).not.toContainText(MEDICAL_WORDS);
});

test("doble clic no duplica, y lo que no existe dice «No encontrado» en español (2ª ronda N2, N3)", async ({ page }) => {
  await loginDemo(page, "direccion@lumen.demo"); // otra persona: el código de recepción ya se usó en este intervalo
  const apellido = `Doble${Date.now()}`;
  await page.goto("/pacientes");
  await page.fill("input[name=firstName]", "Carla");
  await page.fill("input[name=lastName]", apellido);
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.dblclick("button:has-text('Crear ficha')")]);
  await page.goto(`/pacientes?q=${apellido}`);
  await expect(page.locator(`a:has-text('${apellido}')`)).toHaveCount(1);

  // Doble clic en «Crear borrador»: una sola factura en borrador para esa paciente.
  await page.goto("/caja");
  await pickPatient(page, apellido, `${apellido}, Carla`);
  await Promise.all([page.waitForURL(/\/caja\/c/), page.dblclick("button:has-text('Crear borrador')")]);
  await page.goto("/caja?estado=DRAFT");
  await expect(page.locator(`tr:has-text('${apellido}')`)).toHaveCount(1);

  for (const url of ["/pacientes/noexiste", "/caja/noexiste", "/stock/lote/noexiste"]) {
    await page.goto(url);
    await expect(page.getByTestId("not-found"), url).toContainText("No encontrado");
    await expect(page.locator("body"), url).not.toContainText(/Application error|server-side exception/);
  }
  const r = await page.goto("/esto-no-existe");
  expect(r?.status()).toBe(404);
  await expect(page.getByTestId("not-found")).toContainText("Página no encontrada");
});

test("móvil y tablet: menú plegable y nada se sale de la pantalla (2ª ronda S1)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginDemo(page, "estetica@lumen.demo");
  const menu = page.getByTestId("app-menu");
  await expect(menu).toBeHidden();
  await page.getByTestId("menu-button").click();
  await expect(menu).toBeVisible();
  await menu.locator("a:has-text('Pacientes')").click();
  await expect(page).toHaveURL(/\/pacientes$/);
  await expect(menu).toBeHidden();
  for (const [w, h] of [[390, 844], [820, 1180]] as const) {
    await page.setViewportSize({ width: w, height: h });
    const ficha = await page.goto("/pacientes").then(() => page.locator("table a").first().getAttribute("href"));
    for (const url of ["/", "/agenda", "/pacientes", ficha!, "/cuenta"]) {
      await page.goto(url);
      if (process.env.MOBILE_SHOTS) await page.screenshot({ path: `${process.env.MOBILE_SHOTS}/${w}${url.replace(/\//g, "_")}.png`, fullPage: false });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${w}px ${url}`).toBeLessThanOrEqual(0);
    }
  }
  // En escritorio el menú está siempre a la vista.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(menu).toBeVisible();
  await expect(page.getByTestId("menu-button")).toBeHidden();
});

test("exportación nLPD: se prepara en segundo plano (worker) y se descarga el ZIP", async ({ page }) => {
  test.setTimeout(120_000);
  await loginDemo(page, "medico@lumen.demo");
  await page.goto("/pacientes");
  await page.fill("input[name=firstName]", "Lea");
  await page.fill("input[name=lastName]", `Exporta${Date.now()}`);
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.click("button:has-text('Crear ficha')")]);
  await page.click("a:has-text('Exportar datos')");
  await expect(page).toHaveURL(/\/exportaciones/);
  await page.click("[data-testid=export-prepare]");
  await expect(page.getByTestId("export-status").first()).toHaveText(/En cola|Preparándose/);

  // Sin worker la petición espera (la pantalla sigue funcionando). Arrancamos el worker como en producción.
  const { spawn } = await import("node:child_process");
  // Directamente con node (no con npx): así al pararlo no queda un proceso huérfano.
  const worker = spawn(process.execPath, ["--import", "tsx", "src/worker/main.ts"], { env: { ...process.env, WORKER_POLL_MS: "300" }, stdio: "inherit" });
  try {
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("export-status").first()).toHaveText("Lista");
    }).toPass({ timeout: 60_000, intervals: [1000, 2000] });
    const href = (await page.getByTestId("export-download").first().getAttribute("href"))!;
    const res = await page.request.get(href);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toBe("application/zip");
    const body = await res.body();
    expect(body.subarray(0, 2).toString()).toBe("PK");
    expect(body.includes(Buffer.from("datos.json"))).toBe(true);
    // Sin sesión no se descarga.
    const anon = await page.context().browser()!.newContext();
    const anonRes = await anon.request.get(new URL(href, page.url()).toString(), { maxRedirects: 0 });
    expect(anonRes.status()).not.toBe(200);
    await anon.close();
  } finally {
    worker.kill("SIGTERM");
    await new Promise((r) => worker.once("exit", r));
  }
});

test("en bloques: si falla una parte, el resto funciona; sin avisos clínicos no se ofrece inyectar", async ({ page, context }) => {
  await loginDemo(page, "medico@lumen.demo");
  await page.goto("/pacientes");
  await page.fill("input[name=firstName]", "Bea");
  await page.fill("input[name=lastName]", `Bloques${Date.now()}`);
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.click("button:has-text('Crear ficha')")]);
  const ficha = page.url().split("?")[0];
  const fallos = async (list: string) => {
    await context.addCookies([{ name: "clinicsuite_fallos", value: encodeURIComponent(list).replace(/%2C/g, ","), url: new URL("/", ficha).toString() }]);
    await page.goto(ficha);
  };

  // Fallan las citas y las fotos: avisos en su sitio, y los datos de la paciente se siguen guardando.
  await fallos("citas,fotos");
  await expect(page.locator("[data-testid=block-error][data-section=citas]")).toBeVisible();
  await expect(page.locator("[data-testid=block-error][data-section=fotos]")).toBeVisible();
  await expect(page.locator("h1")).toContainText("Bea");
  await page.fill("input[name=phone]", "+41 79 123 45 67");
  await submit(page, "Guardar datos");
  await expect(page.locator("input[name=phone]")).toHaveValue("+41 79 123 45 67");

  // Fallan los avisos clínicos: el formulario de inyección NO se ofrece (seguridad clínica).
  await fallos("avisos clínicos");
  await expect(page.locator("[data-testid=blocked-action]")).toContainText("Registrar una inyección");
  await expect(page.locator("button:has-text('Registrar punto de inyección')")).toHaveCount(0);
  await expect(page.getByTestId("injection-warnings")).toHaveCount(0);

  // Falla la anamnesis: no se ofrece guardarla (se guardaría una versión en blanco).
  await fallos("anamnesis");
  await expect(page.locator("[data-testid=block-error][data-section=anamnesis]")).toBeVisible();
  await expect(page.locator("button:has-text('Guardar como nueva versión')")).toHaveCount(0);
  // …y tampoco inyectar: la casilla «He revisado la anamnesis» no se puede marcar sin verla (revisión clínica A1).
  await expect(page.locator("[data-testid=blocked-action]")).toContainText("Registrar una inyección");
  await expect(page.locator("button:has-text('Registrar punto de inyección')")).toHaveCount(0);

  // Una pantalla entera que falla (Caja) se queda en su sección: el menú y la Agenda siguen.
  await fallos("pantalla:caja");
  await page.goto("/caja");
  await expect(page.locator("[data-testid=error-page][data-section=Caja]")).toBeVisible();
  await expect(page.locator("aside a:has-text('Agenda')")).toBeVisible();
  await page.click("aside a:has-text('Agenda')");
  await expect(page.locator("[data-testid=error-page]")).toHaveCount(0);
  await expect(page).toHaveURL(/\/agenda/);

  // Sin fallos simulados todo vuelve a la normalidad.
  await context.clearCookies({ name: "clinicsuite_fallos" });
  await page.goto(ficha);
  await expect(page.locator("[data-testid=block-error]")).toHaveCount(0);
  await expect(page.locator("button:has-text('Registrar punto de inyección')")).toHaveCount(1);
});

test("caja: totales de todo el filtro, páginas y vencidas (ronda de 117 pruebas, 110)", async ({ page }) => {
  await loginDemo(page, "recepcion@lumen.demo");
  await page.goto("/caja?estado=ISSUED");
  await expect(page.getByTestId("invoice-totals")).toContainText("facturas");
  await page.click("a:has-text('Vencidas')");
  await expect(page).toHaveURL(/estado=VENCIDAS/);
  await expect(page.getByTestId("invoice-totals")).toBeVisible();
  // Fechas: filtrar y quitar el filtro sin perder el estado elegido.
  await page.fill("input[name=desde]", "2000-01-01");
  await page.fill("input[name=hasta]", "2000-01-31");
  await page.click("button:has-text('Filtrar')");
  await expect(page).toHaveURL(/estado=VENCIDAS.*desde=2000-01-01/);
  await expect(page.getByText("No hay facturas con este filtro.")).toBeVisible();
  await page.click("a:has-text('Quitar fechas')");
  await expect(page).toHaveURL(/estado=VENCIDAS$/);
});

test("agenda: ir a una fecha, mover una cita sin anularla y ver la semana (ronda de 117 pruebas, 62-64)", async ({ page }) => {
  await loginDemo(page, "recepcion@lumen.demo");
  const day = new Date(Date.now() + 9 * 86400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
  // 62: ir a una fecha concreta con el calendario.
  await page.goto("/agenda");
  await page.getByTestId("go-to-date").locator("input[name=dia]").fill(day);
  await Promise.all([page.waitForURL(new RegExp(`dia=${day}`)), page.getByTestId("go-to-date").locator("button").click()]);
  await pickPatient(page, "sofia keller", "Keller, Sofia");
  await page.selectOption("select[name=serviceId]", { label: "HydraFacial (60 min)" });
  await page.selectOption("select[name=practitionerId]", { label: "Nina Rossi" });
  await page.fill("input[name=time]", "10:00");
  await submit(page, "Reservar");
  // 64: mover la cita a las 15:00 sin anularla.
  const card = page.locator("div.rounded-lg", { hasText: "Sofia Keller" });
  await card.getByTestId("move-appointment").locator("summary").click();
  await card.locator("input[name=toTime]").fill("15:00");
  await submit(page, "Mover cita");
  await expect(page.locator("div.rounded-lg", { hasText: "Sofia Keller" })).toContainText("15:00–16:00");
  await expect(page.locator("div.rounded-lg", { hasText: "Sofia Keller" })).not.toContainText("10:00–");
  // 63: vista de semana con la cita.
  await page.getByTestId("toggle-week").click();
  await expect(page.getByTestId("week-view")).toContainText("Sofia Keller");
  await expect(page.getByTestId("week-view")).toContainText("15:00");
});

test("idioma de la factura: se elige en el borrador y la factura y la QR salen en ese idioma (ronda de 117 pruebas, 72)", async ({ page }) => {
  await loginDemo(page, "recepcion@lumen.demo");
  await page.goto("/caja");
  await pickPatient(page, "andrea baumann", "Baumann, Andrea");
  await Promise.all([page.waitForURL(/\/caja\/c/), page.click("button:has-text('Crear borrador')")]);
  await page.fill("input[name=description]", "Sérum");
  await page.fill("input[name=price]", "40");
  await page.selectOption("select[name=kind]", "PRODUCT");
  await page.selectOption("select[name=vat]", "810");
  await submit(page, "Añadir");
  await expect(page.getByTestId("language-form").locator("select")).toContainText("Alemán (el del cantón)");
  await page.getByTestId("language-form").locator("select").selectOption("fr");
  await submit(page, "Guardar idioma");
  await submit(page, "Emitir factura");
  await expect(page.locator(".print-only")).toContainText(/Facture \d{4}-\d{5}/);
  await expect(page.getByTestId("qr-receipt")).toContainText("Récépissé");
});

test("abono de una factura cobrada: número propio, devolución y factura sin cambiar (ronda de 117 pruebas, 75)", async ({ page }) => {
  await loginDemo(page, "direccion@lumen.demo");
  await page.goto("/caja");
  await pickPatient(page, "mia schmid", "Schmid, Mia");
  await Promise.all([page.waitForURL(/\/caja\/c/), page.click("button:has-text('Crear borrador')")]);
  await page.fill("input[name=description]", "Crema hidratante");
  await page.fill("input[name=quantity]", "2");
  await page.fill("input[name=price]", "50");
  await page.selectOption("select[name=kind]", "PRODUCT");
  await page.selectOption("select[name=vat]", "810");
  await submit(page, "Añadir");
  await submit(page, "Emitir factura");
  await expect(page.locator("text=/Factura \\d{4}-\\d{5}/")).toBeVisible();
  await page.fill("input[name=amount]", "108.10");
  await submit(page, "Cobrado");
  await expect(page.locator("text=Pagada").first()).toBeVisible();
  // Devuelve una crema: abono de 1 unidad; sin decir cómo se devuelve, no se hace.
  const form = page.getByTestId("credit-form");
  await form.locator("input[name^=q_]").fill("1");
  await form.locator("input[name=reason]").fill("Devuelve una crema sin abrir");
  await form.locator("button:has-text('Emitir abono')").click();
  expect(await submitResult(page, "Sí, emitir abono")).toMatch(/hay que devolver/);
  await form.locator("input[name^=q_]").fill("1");
  await form.locator("input[name=reason]").fill("Devuelve una crema sin abrir");
  await form.locator("select[name=refundMethod]").selectOption("CASH");
  await form.locator("button:has-text('Emitir abono')").click();
  await submit(page, "Sí, emitir abono");
  const notes = page.getByTestId("credit-notes");
  await expect(notes).toContainText(/C-\d{4}-\d{5}/);
  await expect(notes).toContainText("devuelto CHF 54.05");
  // El documento del abono: referencia a la factura, en el idioma del cantón, sin el motivo en el papel.
  await notes.locator("a").first().click();
  await expect(page.getByTestId("credit-ref")).toContainText(/Rechnung \d{4}-\d{5}/);
  await expect(page.getByTestId("credit-note")).toContainText("Gutschrift");
  await expect(page.getByTestId("credit-note")).not.toContainText("sin abrir");
});

test("registro de accesos legible, con filtro por fecha y persona (ronda de 117 pruebas, 107 y 115)", async ({ page }) => {
  await loginDemo(page, "direccion@lumen.demo");
  await page.goto("/pacientes");
  // Abre la ficha (y espera a que se abra: es lo que queda en el registro).
  await Promise.all([page.waitForURL(/\/pacientes\/c/), page.click("a:has-text('Meier')")]);
  await expect(page.locator("h1")).toContainText("Meier");
  await page.goto("/auditoria");
  await expect(page.locator("input[type=date][name=desde]")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("patient.view");
  // Otras pruebas usan la app a la vez: se filtra por hoy, por la persona y por fichas.
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
  await page.fill("input[name=desde]", today);
  await page.fill("input[name=hasta]", today);
  await page.selectOption("select[name=usuario]", { label: "Dra. Elena Brunner" });
  await page.selectOption("select[name=accion]", { label: "Fichas de pacientes" });
  await page.click("button:has-text('Filtrar')");
  await expect(page).toHaveURL(/desde=\d{4}-\d{2}-\d{2}/);
  await expect(page.getByTestId("audit-row").first()).toContainText("Dra. Elena Brunner");
  await expect(page.getByTestId("audit-row").filter({ hasText: "abrió la ficha" }).filter({ hasText: "Meier, Laura" }).first()).toBeVisible();
});

