export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} no encontrado`);
    this.name = "NotFoundError";
  }
}
export class BusinessError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "BusinessError";
  }
}
