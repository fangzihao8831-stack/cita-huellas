import type {
  AuthoritativeEmptyBaselineInput,
  AuthoritativeEmptyBaselineRecord,
  CommitConfirmationInput,
  CommitRecoveredExistingInput,
  CommitRecoveredExistingResult,
  CommitReconciledConfirmationInput,
  ConsumeSubmitPermitInput,
  IssueSubmitPermitInput,
  PrepareTakeoverInput,
  SubmitCoordinationStore,
  SubmitPermit,
  TakeoverDecision,
} from "./types.js";

/**
 * Narrow production facade: all irreversible coordination decisions are made
 * by the durable SQLite store in one fenced transaction.
 */
export class SubmitCoordinator {
  public constructor(private readonly store: SubmitCoordinationStore) {}

  public recordAuthoritativeEmptyBaseline(
    input: AuthoritativeEmptyBaselineInput,
  ): Promise<AuthoritativeEmptyBaselineRecord> {
    return this.store.recordAuthoritativeEmptyBaseline(input);
  }

  public commitRecoveredExisting(
    input: CommitRecoveredExistingInput,
  ): Promise<CommitRecoveredExistingResult> {
    return this.store.commitRecoveredExisting(input);
  }

  public issueSubmitPermit(input: IssueSubmitPermitInput): Promise<SubmitPermit> {
    return this.store.issueSubmitPermit(input);
  }

  public consumeSubmitPermit(
    permit: SubmitPermit,
    input: ConsumeSubmitPermitInput,
  ): Promise<void> {
    return this.store.consumeSubmitPermit(permit, input);
  }

  public markSubmitUncertain(
    permit: SubmitPermit,
    at: string,
    now: number,
  ): Promise<void> {
    return this.store.markSubmitUncertain(permit, at, now);
  }

  public commitConfirmation(
    permit: SubmitPermit,
    input: CommitConfirmationInput,
    now: number,
  ): Promise<void> {
    return this.store.commitConfirmation(permit, input, now);
  }

  public prepareTakeover(input: PrepareTakeoverInput): Promise<TakeoverDecision> {
    return this.store.prepareTakeover(input);
  }

  public commitReconciledConfirmation(
    input: CommitReconciledConfirmationInput,
  ): Promise<void> {
    return this.store.commitReconciledConfirmation(input);
  }
}
