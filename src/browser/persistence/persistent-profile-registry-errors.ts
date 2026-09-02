export class AdsPowerProfileInUseError extends Error {
  readonly code = "PERSISTENT_PROFILE_IN_USE";

  constructor() {
    super("PERSISTENT_PROFILE_IN_USE");
    this.name = "AdsPowerProfileInUseError";
  }
}

export class AdsPowerProfileUnknownStateError extends Error {
  readonly code = "PERSISTENT_PROFILE_STATE_UNKNOWN";

  constructor() {
    super("PERSISTENT_PROFILE_STATE_UNKNOWN");
    this.name = "AdsPowerProfileUnknownStateError";
  }
}

export class AdsPowerProfileReleaseUnprovenError extends Error {
  readonly code = "PERSISTENT_PROFILE_RELEASE_UNPROVEN";

  constructor() {
    super("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
    this.name = "AdsPowerProfileReleaseUnprovenError";
  }
}

/** Fatal batch-level error: no remote profile can safely be evicted. */
export class AdsPowerProfileCapacityError extends Error {
  readonly code = "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED";
  readonly fatal = true;

  constructor() {
    super("PERSISTENT_PROFILE_CAPACITY_EXHAUSTED");
    this.name = "AdsPowerProfileCapacityError";
  }
}

export { AdsPowerProfileCapacityError as PersistentProfileCapacityError };
export { AdsPowerProfileCapacityError as ProfileCapacityError };
