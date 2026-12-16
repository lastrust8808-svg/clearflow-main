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

## December 13 — ERP HTTP reservation slice

Invoice export now requires a verified ClearFlow session, an unrevoked
server-provisioned invoice issuer grant and an invoice in that account's saved
snapshot. The grant and snapshot are locked while the existing reservation
primitive commits. Same saved revision retries return the original durable
queued job. Status counts are scoped to the authenticated account and actor.
This is reservation evidence, not a completed export or worker dispatch.
Owner-workspace-only invoices need a separately verified authoritative adapter.

The browser no longer invents successful ERP receipts on HTTP/network failure.
Queued delivery is not sent; reconciliation completion requires a durable
processed receipt. Legacy unbound SMTP, settlement dispatch, statement import
and reconciliation-close routes now fail closed until their authorized runtime
adapters and completion evidence are integrated. No live side effects are
enabled by this change. The proposed ERP schema is exercised in a named
loopback disposable PostgreSQL CI fixture; the hosted migration remains
unapproved and unverified.

The follow-up versioned migration 005 uses the independently tested ERP schema,
requires the tenant/idempotency and claim constraints before recording the
version, and is included in the staging runner and production readiness check.
Disposable CI runs the migration twice and verifies committed ERP reservation
retention through an actual server process restart. No hosted migration is
performed by this branch update.

## December 16 — owner, entity storage and customer accounting acceptance contract

The personal verified login is the owner identity; adding a business or trust
must not require changing that login. A single owner can have multiple entity
workspaces, each with a distinct durable entity ID and explicit authority grants.
An entity's email and Google Drive authorization are separate from the personal
login. The owner dashboard may assemble authorized views without uploading one
entity's private books or documents into another entity's Drive. The canonical
server records and versioned recovery manifests must identify the entity and
approved storage destination; repeated saves/retries must not create duplicate
files or mix scopes. Switching the active entity or revoking a Drive grant must
not modify or erase other entities. Legacy combined snapshots must be reconciled
before any migration; do not delete the original or change its storage
destination until partition completeness and recovery have been demonstrated.

Internal and member-to-member ERP activity must have a stable shared transaction
identifier, explicitly authorized sending and receiving entities, separate
balanced postings in their respective books when applicable, and idempotent
delivery/acceptance. Sharing an invoice, loan, collateral proposal, or transfer
does not authorize access to the counterparty's unrelated records; an approval
or document must not imply settlement or legal enforceability.

Every customer must affirmatively sign a versioned membership agreement.
ClearFlow must retain an authoritative copy independently of customer Drive
access: actual accepted terms, scope/authority evidence, signer and signed time,
price schedule and selected options, and a durable, replay-safe acceptance
receipt. Existing customers require a non-destructive reconciliation of
historical evidence and an explicit acceptance path where evidence is absent.
Do not infer signature or consent from a saved email or existing entity.

The membership contract reference value is the initial membership/setup fee
plus twelve months of the applicable $33 or $55 monthly service and the agreed
one-time/recurring storage and exclusive-option charges. The versioned approved
catalog must specify exact initial fees and option prices and applicability.
The older $150 fallback and $39/$89/$179 profile tiers are not evidence of
approved new economics; do not activate prices, retroactively reprice, or
charge an account from those legacy defaults. Contract reference value is
non-cash and is not automatically recognized income, a receivable, a funded
asset, or an entitlement. ClearFlow's separate customer subledger must retain
agreements, authority records, invoices, amounts due, credit/refund adjustments
and verified payment records, with a customer-visible statement and scoped
receipts. Preserve the existing entitlement and document workstream contracts;
server-side billing and evidence adapters must enforce these gates without
fabricating payments or overwriting an accepted agreement.

Immediate integration regression: retention package application no longer
deletes accounts, reserves, assets or instruments based on display names or
notes. New customer-facing membership copies prefer an existing personal
workspace; older package scope is preserved pending an audited migration.
For legacy workspaces lacking a personal entity the existing placement fallback
remains until migration. Four functional tests cover unrelated record survival,
repeat acceptance, terms-only acceptance, order-independent personal placement,
and legacy scope preservation.

Remaining release gates: real independently consented per-entity Drive routes
and isolation/recovery; server-side agreement custody and immutable signed
economics; approved pricing catalog and add-ons; customer-ledger billing and
verified payment/credit/refund ingestion; entity authorization and bilateral ERP
integration; synthetic end-to-end acceptance. No production migration,
deployment, credentials, payment or live customer changes are authorized here.
