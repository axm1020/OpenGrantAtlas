import { attachFundingProgramConceptRepository } from "./concept-repository.js";
import { attachFundingProgramSourceAmendmentRepository } from "./source-amendment-repository.js";

export function attachFundingProgramRepository(PostgresStore, helpers) {
  attachFundingProgramConceptRepository(PostgresStore, helpers);
  attachFundingProgramSourceAmendmentRepository(PostgresStore, helpers);
}
