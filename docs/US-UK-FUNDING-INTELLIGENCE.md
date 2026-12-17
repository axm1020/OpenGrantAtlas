# US and UK Funding Intelligence

## Purpose

OpenGrantAtlas should turn fragmented grant information into evidence-backed funding decisions. This document records product requirements derived from identified US and UK public-sector research and standards. It does not claim that any individual capability is globally unique.

## Evidence-backed problem areas

### United States

- **Recipient capacity and administrative burden:** GAO-23-106797 identifies recipient capacity, burdensome grant administration, transparency, and oversight as recurring challenges.
- **Fragmented grant data:** GAO-24-106164 reports that agencies collect grant data inconsistently and that common data standards require further work.
- **Payment and compliance uncertainty:** Federal award administration can impose reporting, audit, cost allowability, and cash-management obligations that vary by programme.

### United Kingdom

- **Application burden and proportionality:** Government Functional Standard GovS 015 recommends proportionate competition and minimising applicant costs.
- **Due diligence and fraud prevention:** GovS 015 calls for ongoing, risk-proportionate checks across identity, legal status, operations, finances, governance, and bank details.
- **Duplicated grant portals and fragmented administration:** The National Audit Office has identified duplicated grant services and opportunities to improve consistency and reduce duplication.
- **Researcher administrative load:** The UK Research and Innovation workforce survey reports material time spent preparing applications and administering grants, alongside awareness and complexity barriers.

## Product capabilities to build

1. **Grant TrueValue / Economics Engine**
   - Estimate total applicant-side project costs by category.
   - Separate award amount, required match, residual funding gap, and unallocated award headroom.
   - Stress-test working-capital requirements under reimbursement delays.
   - Make assumptions visible; never describe unallocated award funds as profit.
2. **Compliance Burden Engine**
   - Initial deterministic engine implemented with versioned US federal and UK GovS 015 rule catalogues.
   - Converts catalogue obligations into evidence tasks with owner, due date, effort hours, and optional cost estimate.
   - Requires explicit US federal-award scope confirmation and preserves conditional applicability.
   - Separates UK grant-maker duties from recipient agreement obligations; general-grant detailed guidance is not misapplied to formula grants or grant-in-aid.
   - Persistent task workflow, regulator/agency deviations, complete change history, and legal validation remain future work.
3. **Funder and Programme Change Intelligence**
   - Track official-source snapshots and changes to deadlines, eligibility, budgets, reporting, payment terms, and programme status.
   - Preserve source URL, captured timestamp, content hash, extraction version, and human-review decision.
4. **Application Burden and Readiness**
   - Estimate applicant preparation effort and identify missing organisational evidence before application.
   - Surface barriers and explain the evidence behind every readiness gap.
5. **Cross-jurisdiction controls**
   - Keep US and UK rulesets separate and versioned.
   - Never infer legal eligibility or compliance from a generic AI answer.
   - Require official evidence and human approval for material legal, eligibility, and award facts.

## Trust and data rules

- Every extracted obligation is a candidate until verified against an official source.
- Every computed figure must expose inputs, formulas, currency, and assumptions.
- Missing values must remain unknown, not silently become zero where zero would change a decision.
- Distinguish award value, project budget, match funding, cash receipts, restricted funds, and applicant-side costs.
- Do not claim payment reliability or funder behaviour without sufficient dated evidence.
- Keep a complete audit trail for changes to source facts and reviewer decisions.

## Research references

- US GAO, [GAO-23-106797: Grants Management—Observations on Challenges with Access, Use, and Oversight](https://www.gao.gov/products/gao-23-106797).
- US GAO, [GAO-24-106164: Grants Management—Action Needed to Ensure Consistency and Usefulness of New Data Standards](https://www.gao.gov/products/gao-24-106164).
- UK Cabinet Office, [Government Functional Standard GovS 015: Grants](https://www.gov.uk/government/publications/government-functional-standard-govs-015-grants).
- UK National Audit Office, [Government's general grant schemes](https://www.nao.org.uk/reports/governments-general-grant-schemes/).
- UK Department for Science, Innovation and Technology, [Research and Innovation Workforce Survey 2024](https://www.gov.uk/government/publications/research-and-innovation-workforce-survey-2024-insights).

## Delivery status

The economics calculation module is an initial deterministic planning component. The compliance rulesets, source-backed obligation extraction, funder change intelligence, and production financial validation remain separate implementation and release gates.
