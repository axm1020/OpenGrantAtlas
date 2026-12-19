import { attachPartnerProfileCapacityRepository } from "./profile-capacity-repository.js";
import { attachPartnerInvitationRepository } from "./invitation-repository.js";
import { attachPartnerScopeAgreementRepository } from "./scope-agreement-repository.js";
import { attachPartnerCapacityReservationRepository } from "./capacity-reservation-repository.js";

export function attachPartnerRepository(PostgresStore, helpers) {
  attachPartnerProfileCapacityRepository(PostgresStore, helpers);
  attachPartnerInvitationRepository(PostgresStore, helpers);
  attachPartnerScopeAgreementRepository(PostgresStore, helpers);
  attachPartnerCapacityReservationRepository(PostgresStore, helpers);
}
