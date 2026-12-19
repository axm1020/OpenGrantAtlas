import { attachCoalitionExecutionWorkspaceRepository } from "./workspace-repository.js";
import { attachCoalitionExecutionVerificationRepository } from "./verification-repository.js";

export function attachCoalitionExecutionRepository(PostgresStore, helpers) {
  attachCoalitionExecutionWorkspaceRepository(PostgresStore, helpers);
  attachCoalitionExecutionVerificationRepository(PostgresStore, helpers);
}
