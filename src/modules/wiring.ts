// Punto de montaje: aquí se conectan los módulos entre sí (suscripciones a eventos).
// Se importa una vez al arrancar (layout de la app y preparación de las pruebas).
// Para añadir un módulo nuevo que reaccione a algo, se registra aquí y no se toca el resto.
import { registerBillingSubscriptions } from "@/modules/billing";

registerBillingSubscriptions();
