export class LeaseConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LeaseConflictError";
  }
}

export class LeaseLostError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LeaseLostError";
  }
}
