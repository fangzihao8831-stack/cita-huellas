export class BookingCaseAlreadyExistsError extends Error {
  public constructor(id: string) {
    super(`booking case ${id} already exists`);
    this.name = "BookingCaseAlreadyExistsError";
  }
}

export class BookingCaseNotFoundError extends Error {
  public constructor(id: string) {
    super(`booking case ${id} was not found`);
    this.name = "BookingCaseNotFoundError";
  }
}

export class RevisionConflictError extends Error {
  public constructor(id: string, expected: number, actual: number) {
    super(
      `booking case ${id} revision conflict: expected ${expected}, actual ${actual}`,
    );
    this.name = "RevisionConflictError";
  }
}

export class BookingRunAlreadyExistsError extends Error {
  public constructor(id: string) {
    super(`booking run ${id} already exists`);
    this.name = "BookingRunAlreadyExistsError";
  }
}

export class BookingRunNotFoundError extends Error {
  public constructor(id: string) {
    super(`booking run ${id} was not found`);
    this.name = "BookingRunNotFoundError";
  }
}

export class SubmissionInvariantError extends Error {
  public constructor(message = "submission dispatch state is irreversible") {
    super(message);
    this.name = "SubmissionInvariantError";
  }
}
