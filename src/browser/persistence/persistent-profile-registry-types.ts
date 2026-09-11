import type {
  AdsPowerCreatedProfile,
  AdsPowerCreateProfileInput,
  AdsPowerProfile,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerStartOptions,
  AdsPowerStartResult,
} from "../adspower/index.js";
import type {
  PendingProfileOperation,
  ProfileRegistryRecord,
  RegistryData,
  RegistryLifecycleState,
  RegistryProfileAction,
} from "./persistent-profile-registry-codec.js";

/** The narrow AdsPower surface used by the local profile lifecycle. */
export interface AdsPowerProfileClient {
  listAllProfiles(): Promise<readonly AdsPowerProfile[]>;
  createProfile(input?: AdsPowerCreateProfileInput): Promise<AdsPowerCreatedProfile>;
  updateProfile(profileId: string, proxy?: AdsPowerProxyInput): Promise<void>;
  startProfile(profileId: string, options?: AdsPowerStartOptions): Promise<AdsPowerStartResult>;
  getProfileStatus(profileId: string): Promise<AdsPowerProfileStatus>;
  stopProfile(profileId: string): Promise<void>;
  deleteProfile(profileId: string): Promise<void>;
  /** Absence is authoritative only after a successful, complete trash query. */
  findTrashedProfile?(profileId: string): Promise<{ profileId: string; groupId: string } | null>;
  restoreProfile?(profileId: string, groupId: string): Promise<void>;
}

/** Local metadata paths. No browser data is stored below this root. */
export interface ProfileStore {
  readonly root: string;
  readonly registryPath: string;
  readonly secretPath: string;
}

export interface ReadyPersistentProfileLease {
  /** Logical profile identity derived from the stable route/proxy identity. */
  readonly logicalProfileId: string;
  /** Transitional alias for logicalProfileId. */
  readonly profileId: string;
  readonly exitIpHash: string;
  readonly adsPowerProfileId: string;
  readonly profileAction: RegistryProfileAction;
  /** Kept while Task 4 replaces the old phase-based runtime boundary. */
  readonly phase: "ready";
  readonly requiresReset: false;
  readonly lifecycle: RegistryLifecycleState;
  readonly state: RegistryLifecycleState;
  /** True only while this lease owns the underlying OS profile endpoint. */
  readonly isActuallyHeld?: boolean;
  /** Starts the owned AdsPower profile and returns its CDP endpoint. */
  readonly start: (options?: AdsPowerStartOptions) => Promise<AdsPowerStartResult>;
  /** Stops the owned AdsPower profile and proves it is inactive. */
  readonly stop: () => Promise<void>;
  /** Releases only after the profile was never started or is proven inactive. */
  readonly release: () => Promise<void>;
  /** Alias useful to runtime owners. */
  readonly close: () => Promise<void>;
  /**
   * Atomically changes a newly-created profile's logical identity after the
   * AdsPower browser proves its actual public exit address.
   */
  readonly rekeyToExitAddress?: (
    exitAddress: string,
  ) => Promise<ProfileIdentityRekeyResult>;
  /** Deletes a newly-created profile that has not entered the business site. */
  readonly discardIfUnused?: () => Promise<void>;
  /**
   * Deletes the current route's profile after a definitive site rejection or
   * verified Shadow Ban; the name is retained for compatibility with callers.
   */
  readonly discardForRejection?: () => Promise<void>;
}

export type ProfileIdentityRekeyResult =
  | Readonly<{
      readonly kind: "REKEYED";
      readonly logicalProfileId: string;
      readonly exitIpHash: string;
    }>
  | Readonly<{
      readonly kind: "CONFLICT";
      readonly existingLogicalProfileId?: string;
      readonly existingAdsPowerProfileId?: string;
    }>;

export type PersistentProfileLease = ReadyPersistentProfileLease;

/** Narrow callbacks shared by lifecycle helpers without importing the registry. */
export type ProfileState = "active" | "inactive" | "unknown";
export type ObserveProfileState = Promise<{
  readonly state: ProfileState;
  readonly cdpUrl?: string;
}>;
