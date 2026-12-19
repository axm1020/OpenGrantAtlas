import { attachNeedSubmissionRepository } from "./submission-repository.js";
import { attachNeedSharingConsentRepository } from "./sharing-consent-repository.js";
import { attachNeedConsortiumInvitationRepository } from "./consortium-invitation-repository.js";

/** Compatibility composition point for all need-domain persistence methods. */
export function attachNeedRepository(PostgresStore, dependencies) {
  attachNeedSubmissionRepository(PostgresStore, dependencies);
  attachNeedSharingConsentRepository(PostgresStore, dependencies);
  attachNeedConsortiumInvitationRepository(PostgresStore, dependencies);
}
