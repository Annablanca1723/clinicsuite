// Cortacircuitos para servicios externos (almacén de ficheros; más adelante TARDOC y mensajería).
// Si un servicio falla varias veces seguidas, dejamos de llamarlo durante un rato y fallamos al
// instante: así una caída fuera no deja peticiones colgadas que acaben tumbando el servidor web
// entero («en bloques»: si falla una pieza, falla solo esa pieza).

export class CircuitOpenError extends Error {
  constructor(public readonly service: string) {
    super(`${service}: en pausa tras varios fallos seguidos`);
    this.name = "CircuitOpenError";
  }
}

export interface CircuitOptions {
  /** Fallos seguidos que abren el circuito. */
  failures: number;
  /** Milisegundos que el circuito queda abierto antes de dejar pasar una llamada de prueba. */
  openMs: number;
  /** Reloj (inyectable en las pruebas). */
  now?: () => number;
}

export class CircuitBreaker {
  private consecutive = 0;
  private openUntil = 0;
  private probing = false;
  private readonly now: () => number;

  constructor(public readonly service: string, private readonly opts: CircuitOptions) {
    this.now = opts.now ?? Date.now;
  }

  get state(): "closed" | "open" | "half-open" {
    if (this.consecutive < this.opts.failures) return "closed";
    return this.now() < this.openUntil ? "open" : "half-open";
  }

  /**
   * Ejecuta `fn`. `isFailure` decide qué errores cuentan como caída del servicio (un «no existe»
   * no es una caída). Con el circuito abierto lanza CircuitOpenError sin llamar a nada.
   */
  async run<T>(fn: () => Promise<T>, isFailure: (e: unknown) => boolean): Promise<T> {
    const st = this.state;
    if (st === "open") throw new CircuitOpenError(this.service);
    // Medio abierto: solo una llamada de prueba a la vez; el resto sigue fallando rápido.
    if (st === "half-open") {
      if (this.probing) throw new CircuitOpenError(this.service);
      this.probing = true;
    }
    try {
      const out = await fn();
      this.consecutive = 0;
      return out;
    } catch (e) {
      if (isFailure(e)) {
        this.consecutive++;
        if (this.consecutive >= this.opts.failures) this.openUntil = this.now() + this.opts.openMs;
      } else {
        this.consecutive = 0; // el servicio respondió (aunque fuera con un «no existe»)
      }
      throw e;
    } finally {
      if (st === "half-open") this.probing = false;
    }
  }
}
