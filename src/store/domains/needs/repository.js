import { attachNeedRecordRepository } from "./need-repository.js";
import { attachNeedConsortiumInvitationRepository } from "./consortium-invitation-repository.js";

export function attachNeedRepository(PostgresStore, helpers) {
  attachNeedRecordRepository(PostgresStore, helpers);
  attachNeedConsortiumInvitationRepository(PostgresStore, helpers);
}
