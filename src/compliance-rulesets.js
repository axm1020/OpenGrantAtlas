const freezeRules = rules => Object.freeze(rules.map(rule => Object.freeze({
  ...rule,
  requiredEvidence: Object.freeze([...rule.requiredEvidence])
})));

export const COMPLIANCE_RULESETS = Object.freeze({
  US_FEDERAL: Object.freeze({
    version: "us-federal-2cfr200-2026-09",
    title: "US Federal Awards — 2 CFR Part 200",
    source: "https://www.ecfr.gov/current/title-2/subtitle-A/chapter-II/part-200",
    sourceAsOf: "2026-09-08",
    scope: "Federal financial assistance to non-federal entities, subject to award-specific applicability and agency deviations.",
    rules: freezeRules([
      { id:"us-financial-management", title:"Maintain award-level financial management records", actor:"recipient", citation:"2 CFR § 200.302", condition:"always", weight:5, requiredEvidence:["Award-specific ledger or cost centre","Documented financial management procedures","Reconciliation and expenditure records"] },
      { id:"us-internal-controls", title:"Operate and document internal controls", actor:"recipient", citation:"2 CFR § 200.303", condition:"always", weight:5, requiredEvidence:["Internal control narrative","Approval and segregation-of-duties evidence","Control review records"] },
      { id:"us-cost-allowability", title:"Substantiate costs charged to the award", actor:"recipient", citation:"2 CFR §§ 200.403–200.405", condition:"always", weight:5, requiredEvidence:["Cost allocation methodology","Invoices, payroll or equivalent source records","Approval against award budget and terms"] },
      { id:"us-record-retention", title:"Retain award records under the applicable retention rule", actor:"recipient", citation:"2 CFR § 200.334", condition:"always", weight:4, requiredEvidence:["Records inventory","Retention schedule mapped to award and regulatory exceptions","Secure records repository"] },
      { id:"us-performance-reporting", title:"Prepare required performance reports", actor:"recipient", citation:"2 CFR § 200.329", condition:"always", weight:4, requiredEvidence:["Award performance measures","Evidence of delivered outputs and outcomes","Submitted reports and acceptance records"] },
      { id:"us-subrecipient-monitoring", title:"Monitor subrecipients where subawards are made", actor:"recipient", citation:"2 CFR § 200.332", condition:"hasSubawards", weight:5, requiredEvidence:["Subrecipient risk assessment","Subaward terms and monitoring plan","Monitoring and corrective-action records"] },
      { id:"us-procurement", title:"Apply applicable procurement standards", actor:"recipient", citation:"2 CFR §§ 200.318–200.327", condition:"hasProcurement", weight:4, requiredEvidence:["Procurement policy","Competition or documented exception file","Conflict-of-interest disclosures and contract records"] },
      { id:"us-single-audit", title:"Assess audit obligations for the fiscal year", actor:"recipient", citation:"2 CFR §§ 200.501–200.521", condition:"always", weight:4, requiredEvidence:["Federal expenditure schedule","Current threshold and applicability assessment","Audit report or documented basis for no audit"] },
      { id:"us-closeout", title:"Complete award closeout and reconcile balances", actor:"recipient", citation:"2 CFR § 200.344", condition:"awardClosing", weight:4, requiredEvidence:["Final financial and performance reports","Final expenditure reconciliation","Disposition and closeout correspondence"] }
    ])
  }),
  UK_GOVERNMENT: Object.freeze({
    version: "uk-govs015-general-grants-2026-09-15",
    title: "UK Government General Grants — GovS 015",
    source: "https://www.gov.uk/government/publications/government-functional-standard-govs-015-grants",
    sourceAsOf: "2026-09-15",
    scope: "GovS 015 and its general-grants minimum-requirements guidance apply to relevant Exchequer-funded general grants made by departments and arm’s-length bodies. Individual guidance pages expressly exclude formula grants and grant-in-aid where stated.",
    rules: freezeRules([
      { id:"uk-maker-senior-owner", title:"Name a senior responsible owner and define accountabilities", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 1", condition:"always", weight:4, requiredEvidence:["Named senior responsible owner","Role and decision-rights record","Lifecycle accountability map"] },
      { id:"uk-maker-governance", title:"Maintain proportionate governance, approvals and data capture", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 2", condition:"always", weight:5, requiredEvidence:["Approval route and delegated authority","Decision log and scheme data record","Governance and review schedule"] },
      { id:"uk-maker-business-case", title:"Prepare a proportionate, evidenced business case", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 4", condition:"always", weight:5, requiredEvidence:["Strategic, economic, commercial, financial and management case","Costs, benefits, risks and timescales","Recorded scrutiny and approvals"] },
      { id:"uk-maker-competition", title:"Document competition design or approved exception", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 5", condition:"always", weight:4, requiredEvidence:["Competition design and assessment criteria","Applicant communications and assessment record","Approved rationale for any direct-award exception"] },
      { id:"uk-maker-agreement", title:"Issue a proportionate grant agreement with eligible-expenditure terms", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 6", condition:"always", weight:5, requiredEvidence:["Executed grant agreement","Purpose, eligible expenditure and payment terms","Monitoring, recovery and termination provisions"] },
      { id:"uk-maker-due-diligence", title:"Complete proportionate due diligence and fraud-risk assessment", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 7", condition:"always", weight:5, requiredEvidence:["Risk-proportionate due-diligence record","Governance, legal, financial and operational checks","Fraud-risk assessment and assurance plan"] },
      { id:"uk-maker-monitoring", title:"Define outcomes and proportionate performance monitoring", actor:"grant_maker", citation:"GovS 015 — Minimum Requirement 8", condition:"always", weight:4, requiredEvidence:["Agreed outcomes and performance measures","Financial and delivery monitoring plan","Review, escalation and corrective-action process"] },
      { id:"uk-recipient-agreement", title:"Review and evidence the obligations in the executed grant agreement", actor:"recipient", citation:"Executed award agreement and scheme-specific terms", condition:"always", weight:5, requiredEvidence:["Executed grant agreement and schedules","Obligations register with owners and due dates","Evidence mapped to eligible expenditure, reporting and payment conditions"] }
    ])
  })
});

export const COMPLIANCE_CONDITIONS = Object.freeze({
  always: () => true,
  hasSubawards: context => context.hasSubawards === true ? true : context.hasSubawards === false ? false : null,
  hasProcurement: context => context.hasProcurement === true ? true : context.hasProcurement === false ? false : null,
  awardClosing: context => context.awardClosing === true ? true : context.awardClosing === false ? false : null
});
