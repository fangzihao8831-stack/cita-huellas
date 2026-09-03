export type AdsPowerApiOperation =
  | "list"
  | "create"
  | "update"
  | "start"
  | "active"
  | "stop"
  | "delete";

export class AdsPowerApiError extends Error {
  readonly operation: AdsPowerApiOperation;
  /** Stable error category without exposing AdsPower's response text. */
  readonly kind: string;
  readonly code: number | undefined;
  readonly httpStatus: number | undefined;
  readonly retryable: boolean;
  /** The remote mutation may have been applied even though its response failed. */
  readonly ambiguous: boolean;

  constructor(
    operation: AdsPowerApiOperation,
    kind: string,
    options: {
      readonly code?: number;
      readonly httpStatus?: number;
      readonly retryable?: boolean;
      readonly ambiguous?: boolean;
    } = {},
  ) {
    // Never include the AdsPower message or request body. Both may contain
    // proxy credentials supplied in user_proxy_config.
    super(kind.startsWith("ADSPOWER_") ? kind : `ADSPOWER_API_${kind}`);
    this.name = "AdsPowerApiError";
    this.operation = operation;
    this.kind = kind;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? false;
    this.ambiguous = options.ambiguous ?? false;
  }
}
