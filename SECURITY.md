# Security

Report vulnerabilities privately to the repository owner before public disclosure.

## Current controls

- Bounded JSON request bodies.
- Basic per-IP rate limiting.
- Strict project input allowlisting.
- HTTPS-only evidence references.
- Browser-supplied geography verification is ignored.
- Static path traversal and symlink escape checks.
- Security response headers and request correlation IDs.

## Known limitations

This baseline is not yet a multi-tenant production service. It has no user authentication, tenant isolation, maintainer write API, CSRF-protected sessions, or PostgreSQL backend. Do not deploy it with sensitive customer data or expose administrative operations. Rate limiting is in-memory and must be replaced with a shared store for multi-instance deployments.