# Integrated development candidate (not approved for deployment)

Base: Google session restoration draft PR #33. Selected imports are copied into a
development branch with no merges/deployments or provider execution.

- Banking #24: reconciliation close validation is used by the existing accounting
  views; feed replay, atomic checkpoint and transfer candidate adapters are now
  in the candidate. The proposed migration is tested only in disposable CI.
  Provider routes still need authenticated checkpoint adapter wiring.
- Membership #26: entitlement and signed webhook fixture contracts and tests
  imported. Do not replace the newer server-backed AuthContext. Production
  billing webhook and entitlement enforcement remain outstanding.
- Trusts/documents #27: reserve journal, governance, document signing/QR evidence
  policy and tests imported. They are projections, not authenticated signatures,
  authoritative durable evidence, or external asset/payment proof.
- ERP #25: durable job reservation primitive, proposed schema and database
  tests imported; existing authenticated route/client code is preserved pending
  safe durable completion and entity authorization. No job has been sent.
- Security #23: dependency audit workflow imported; account-storage path changes
  need separate legacy data compatibility review. Do not apply path encoding
  changes or use a production database to test them.

The current session-backed HTTP test exercises real storage, ERP, B2B, Plaid and
Mercury route boundaries against an expressly named local CI database. No
provider requests, money movement or email delivery are authorized. Positive
fixture checks are not live provider acceptance. All integration checks are
separate from production and do not establish release readiness.

Required before promotion: reconcile incomplete runtime adapters, migrations and
durable recovery; obtain authorized isolated hosted staging; verify actual
Google login and session restoration in browser; validate tenant/entity
permissions, provider sandbox behavior, delivery and billing without initiating
payments; independently approve production changes and exact deployment.
