/**
 * Backward-compatible public entry point for need intelligence.
 * Domain implementations live in ./need-intelligence/ by responsibility.
 */
export { validateNeedSubmission } from "./need-intelligence/validation.js";
export { clusterUnfundedNeeds } from "./need-intelligence/clustering.js";
export { assessNeedReadiness, rankUnfundedNeeds } from "./need-intelligence/readiness.js";
export { rankFundingSignals } from "./need-intelligence/funding-signals.js";
export { createFundingProgramConcept } from "./need-intelligence/program-concept.js";
export { needIntelligenceLimits } from "./need-intelligence/limits.js";
export { rankDeliveryPartners } from "./need-intelligence/delivery-partners.js";
export { buildOpportunityFormationCandidates } from "./need-intelligence/opportunity-formation.js";
