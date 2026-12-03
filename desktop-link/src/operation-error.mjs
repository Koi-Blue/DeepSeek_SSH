export class OperationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
