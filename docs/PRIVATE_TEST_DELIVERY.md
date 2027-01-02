## November 27 — FCM validation release DEPLOYED; execution remains unauthorized

Owner Render Live/sourcee265270 and exact full SHA independently confirmed.23 read-only
checks PASS at09:22:15.741Z. Both diagnostics + Operations deny anonymous GET401.
Earlier deployment instructions are COMPLETED; do not deploy again. Neither diagnostic
executed during release per owner; no consent boxes checked. Agent used GET/OPTIONS only.

Pending owner VIEW ONLY, same signed-in Samsung Chrome:
https://localeats-delivery-app.onrender.com/api/admin/fcm-permission-validation
Report ready/allowanceUsed/run, expected true/false/null. readytrue also requires push
sendingOFF and all diagnostic safeguards; no repeated label check is needed if confirmed.
This GET neither makes a provider request nor consumes the permanent one-shot allowance.
If not expected, stop/report; no new consent, Verify, Validate, Retry, reset or env edit.
After unused-ready confirmation, separate explicit approval is STILL required for fresh
OAuth +one FCM validation-only request. Prior successful OAuth approval is consumed;
FCM permission/device delivery remain unverified. No immediate credential/GPS changes.

## November 27 — FCM validation deployment approved, execution NOT approved

ONE exact e2652709a9d7a531ee8e711fc67d6c609fb9648b release to existing service is
approved. All3 source CI pass; livea428852 preflight23/23 PASS. No direct Render access.
1. Owner Chrome Operations -> confirm Provider push sendingdisabled/all gatesclosed.
2. Render existing LocalEats-Delivery-App -> Deploys -> confirm successfula428852 retained
   rollback availability. Agent cannot inspect retention; if not confirmed, stop/report.
3. Manual Deploy -> Deploy a specific commit -> FULL e2652709a9d7a531ee8e711fc67d6c609fb9648b.
   No latest docs HEAD, env edit/restart/new credentials/APK rebuild. Deploy once.
4. After Live, report actual SHA. Engineering runs23 read-only checks expectede265270;
   owner may GET https://localeats-delivery-app.onrender.com/api/admin/fcm-permission-validation
   in same signed-in Chrome. Expected readytrue, allowanceUsedfalse, runnull. Reading
   status never contacts Google/FCM. Report only sanitized fields and pushdisabled label.
5. STOP. Leave consent unchecked; do not press Verify Google OAuth only, Validate FCM
   permission only, Retry or send. New provider-execution approval is still required.
Rollback procedure only: retaineda428852 deploy -> Rollback (target build/env snapshot,
not DB restoration). Do not automatically execute extra deploy/rollback under this
one-release approval. One-shot/audit database state cannot reset through rollback.

## FCM validation-only permission diagnostic — CI verified, NOT deployed/authorized

Separate owner-only endpoint /api/admin/fcm-permission-validation and Operations panel
are implemented/tested; exact functional source
`e2652709a9d7a531ee8e711fc67d6c609fb9648b` passed all3 CI.
A separate deployment approval is still required; do not deploy newer docs HEAD.
The earlier OAuth-only approval is consumed and DOES NOT cover this new operation.
Actual execution requires separate authorization for ONE fresh OAuth token request
and ONE FCM messages:send request with literal validate_only:true. No delivery occurs;
no device enrollment/token is needed because target is fixed staging validation topic.
Official semantics: https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send

After owner approves deployment: existing Render LocalEats-Delivery-App -> Manual
Deploy -> Deploy a specific commit -> e2652709a9d7a531ee8e711fc67d6c609fb9648b.
Preserve variables/gates. No migration/APK change. Retained a428852 is rollback target.
This is a future approved action, not permission to deploy now.

After separately approved exact-commit release:
1. Engineering verifies23 read-only checks and owner uses Samsung Chrome staging
   Operations. Inspect Provider push sendingdisabled and validation readiness only.
   Loading/Refresh FCM validation status is GET-only and does not contact Google.
2. STOP until new provider-execution approval. Do NOT repeat Verify Google OAuth only.
3. With explicit validation-only approval, locate FCM permission validation — no delivery,
   check its consent box, then tap Validate FCM permission only ONCE. It never opens
   the global worker gate, permits a device target or falls back to real sending.
4. Report only sanitized result. Expected success: FCM permission validated without
   delivery. Device registration and actual notification receipt remain unverified.
5. Any failure/lost response: STOP. Refresh FCM validation status GET may recover report;
   allowance is permanently used after start, no reset/retry button. Unknown stays
   unconfirmed; do not change credentials/IAM or reset records to obtain a pass.

The new route requires active configured owner, dedicated identity and closed safety
gates; one-shot allowance/audit commits before I/O. Token never logged/cached/persisted/
returned. Only same-project valid HTTP200 FCM acknowledgement grants permission evidence.
Normal sending worker and existing OAuth-only code are not used for validation. Rollback
target is prior a428852; database allowance/audits survive release rollback intentionally.
Further one-device registration/actual OS delivery requires its own approval and review
of recipient restriction/outbox before any provider send window. No current sends allowed.

## November 27 — One authorized Google OAuth execution COMPLETED successfully

Owner reported exact success label at03:28:48EST/08:28:48Z; cooldown until03:38:48EST,
GET refresh same result. Provider push sendingdisabled/no notification. Google accepted
the credential in this real owner-initiated execution; FCM permissions/device delivery
are still unverified. Do NOT repeat the earlier execution instructions below. Approval
is consumed regardless of cooldown expiry. Evidence: verification/OAUTH_SUCCESS_OWNER_2026-11-27_a428852.json.

Next safest permission milestone is an owner-only fixed-topic FCM validate_only:true
check. It avoids device enrollment and promises no delivery per Google's API, but calls
messages:send; deployment and actual OAuth+validation requests need SEPARATE explicit
approval. Offline builder/tests prepared only; there is NO deployed permission button.
Do not use normal push/Retry or enable the global delivery gate as a substitute.
Future permission check must send the immutable literal true flag, never accept target/
flag overrides or fall back to actual delivery. Interpret only validated provider success
as permission evidence, never invalid-token/payload errors or OAuth success alone.
After that, separately approve one staging device/app enrollment (no token in chat),
then a controlled real notification/OS receipt test. No current phone action required.
Source: https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send

## November 27 — Final owner readiness confirmed; execution still forbidden

Owner supplied authenticated GET status on approved deployeda428852:
{"ready":true,"retryAfter":null,"lastRun":null}. Code inspection of exact deployed
revision confirms readytrue requires push deliveryOFF as well as other closed gates
and approved dedicated credential. This resolves the pending owner status/label check;
do not ask to repeat Operations solely for the same fact. No run/cooldown is recorded.
Owner states no OAuth executed/no notification sent. Agent made no provider call.
System is READY for separate explicit authorization of ONE OAuth-only check. Do not
check consent or press Verify until that authorization. Google acceptance is still
unverified; readiness is local validation, not OAuth, FCM permission or device delivery.
Previous read-only23/23 and401 evidence remains valid; no new release/config change.

## November 27 — OAuth diagnostic deployment completed, execution forbidden

Owner Render Live/sourcea428852 and exact full SHA independently confirmed.23 read-only
checks PASS at08:18:03.799Z; anonymous diagnostic/Operations/device-config GETs401.
The earlier diagnostic deployment procedure is COMPLETED; do not deploy again.

Pending owner VIEW ONLY: Operations Provider push sending label; in SAME Samsung Chrome
session open https://localeats-delivery-app.onrender.com/api/admin/firebase-oauth and
report only ready/retryAfter/lastRun. No credentials/private identity fields returned.
Expected before first execution: true/null/null and provider pushdisabled. If different,
stop/report without consent/Verify/Retry or modifying settings. Agent cannot access
protected owner status or prove historical provider absence from public GETs.
After that confirmation, separate one-time OAuth-only approval is still required.
No Google or FCM call has been made by this read-only verification. Google acceptance,
FCM permission and physical notification receipt remain distinct/unverified stages.

## November 27 — OAuth diagnostic deployment approved, execution NOT approved

One exact a4288526b668d71db0c519e621f543484e3afb11 existing-service deploy approved.
All3 source CI reconfirmed success. Currentff73741 passes23 read-only checks. No direct
Render capability; owner must perform manual deployment. The detailed procedure below
now has deployment approval, but still NO authorization to execute the OAuth diagnostic.

Samsung checklist:
1. Operations -> require Provider push sendingdisabled and existing closed gates.
2. Render -> existing LocalEats-Delivery-App -> Deploys -> confirm successful
   ff73741bb7a5e3ffcb0985b02d2355bb1fd99f48 retained rollback option. Do NOT click it.
   If unavailable, STOP/report before deploying. Agent cannot inspect this dashboard.
3. Manual Deploy -> Deploy a specific commit -> full a4288526b668d71db0c519e621f543484e3afb11.
   Deploy once. No latest-commit selection, env changes, restart, new keys or APK rebuild.
4. After Live, report source SHA/status; owner Chrome Operations can read local-credential,
   push-send and OAuth readiness labels. Do NOT check OAuth consent or press Verify.
5. Engineering verifies23 checks expectinga428852, preserving closed safeguards. STOP
   pending separate actual Google-execution authorization. Readiness is not OAuth proof.

Rollback identified: retained successfulff73741 -> Rollback -> confirm exact prior
release. Reuses target build/service-specific environment snapshot, not DB restore;
current saved settings persist for later standard deploys. Availability is owner-only
unverified until step2. This is not an instruction to execute an extra rollback now.

## Owner-only Firebase OAuth diagnostic release — CI verified, November 27

GET/POST /api/admin/firebase-oauth and Operations -> Firebase OAuth authentication
are implemented in repository, NOT yet deployed. No production/Google execution is
authorized. Implementation/test approval does not authorize release or pressing Verify.
The feature uses the existing credential; no new variable, migration, key or APK needed.
Exact implementation a4288526b668d71db0c519e621f543484e3afb11 passed all3 CI.
Deploy that source only after separate approval, not any newer documentation HEAD.

After exact-source CI and separate deployment approval, owner Samsung sequence:
1. Render existing LocalEats-Delivery-App -> Manual Deploy -> Deploy a specific commit
   -> `a4288526b668d71db0c519e621f543484e3afb11`.
   Do not deploy latest docs HEAD, edit env values or enable push. Rollback target is
   retained successful ff73741bb7a5e3ffcb0985b02d2355bb1fd99f48; no DB reversal.
2. Wait Live; engineering verifies exactSHA/23 read-only checks. Owner uses Samsung Chrome
   on https://localeats-delivery-app.onrender.com/ and opens Operations
   -> Service health and recovery. Require Provider push sendingdisabled and other
   closed gates. Loading/Refresh OAuth status uses GET only and never contacts Google.
3. STOP unless a one-time OAuth-only run is separately approved. With run authorization,
   check the explicit OAuth-only consent box and tap Verify Google OAuth only ONCE.
   Do not use any other Verify/Retry/send button. No private values enter this form.
4. Expected success label: Google OAuth authenticated; FCM permissions and device
   delivery remain unverified. Report only that label/code/time; never tokens/keys.
   The diagnostic calls Google OAuth only, not FCM messages:send, and discards its token.
5. Failed/lost response: do not repeat automatically. Refresh OAuth status (GET) to
   recover sanitized audit outcome. Ten-minute durable cooldown prevents duplicates;
   an unconfirmed started run stays unconfirmed, never manufacture provider acceptance.
   Further manual execution needs agreed authorization. Push stays OFF throughout.

Server access: active admin + configured owner (ordinary admins excluded), private
staging/closed ordering/payouts/retention/municipal and StripeTEST guards. Identity is
bound to dedicated staging account/project. Global DB-clock cooldown committed before
OAuth. Sanitized audit start/outcome only; no token/key/JWT/provider body persistence.
HTTP/body processing10s bound, fixed Google origin, redirects forbidden. OAuth proof is
NOT effective FCM project permission, matching device enrollment or notification receipt.

## November 27 — Approved FCM release successfully deployed

Render Live ff73741bb7a5e3ffcb0985b02d2355bb1fd99f48 confirmed by owner and exact SHA
independently verified.23 read-only checks PASS at07:40:19.980Z; evidence file
verification/STAGING_HTTP_2026-11-27_ff73741.json. Owner Operations confirms pushOFF,
Android locallyvalid/providerunverified, iOS configurationrequired, retention/payoutsOFF.
No Verify/Retry/send used. Public/private ordering/live/municipal gates independentlyOFF.
The earlier one-release instructions below are COMPLETED; do not deploy again.

Local JSON/RSA validity is not Google OAuth acceptance. There is no deployed OAuth-only
button; never use message sending/retry or Stripe verification as a substitute. Next
safe preparation is a tested configured-owner-only manual OAuth diagnostic that keeps
the access token server-side only, discards it and reports sanitized outcome without
calling FCM messages:send. Deployment and actual OAuth execution need separate explicit
approval after the concrete implementation is reviewable. OAuth success will not prove
project permissions or device receipt. No owner action or provider call is requested now.

## One approved FCM staging release — November 27 (not deployed)

Candidate FULL SHA: `ff73741bb7a5e3ffcb0985b02d2355bb1fd99f48`.
All three exact-source CI workflows SUCCESS; credential-validation fix included, no
migration/startup/native changes. Newer documentation commits are NOT release targets.
Agent has no Render deployment capability. Pre-release live644e038 read-only23/23 PASS;
post-release verification cannot be claimed until owner actually deploys and reports Live.

Samsung procedure within existing one-deployment authorization:
1. View Administrator -> Operations -> Service health and recovery. Require Provider
   push sending: disabled. No Verify/Retry/send buttons. If not disabled, STOP/report;
   no environment changes are authorized. Confirm other known closed gates remain closed.
2. Render -> EXISTING LocalEats-Delivery-App. Confirm branch feature/rocoeats-launch-
   readiness and current successful644e038 release. In Deploys, confirm its retained
   rollback artifact is available. Do not change environment, build/start settings,
   plans or databases. If rollback unavailable, stop/report before deploying.
3. Manual Deploy -> Deploy a specific commit. Paste the FULL ff73741 SHA above;
   verify selected source, then deploy once. Do not use Deploy latest commit,
   restart, clear-cache rebuild or save environment variables again.
4. Wait for Live/succeeded. Report source SHA/status only; no credential/log dump.
   View Operations and report Android push local-credential label plus Provider push
   sendingdisabled. Expected newer code label: credentials locally valid; provider
   delivery unverified. If invalid/missing, STOP/report without edits or test sends.
5. Engineering then runs the existing23 read-only suite with expected FULL ff73741.
   Check exact SHA, health/DB/auth/native contracts/headers and closed gates. This
   does not test a private user's authenticated workflow or actual FCM authentication.
   No sends, enrollment, financial operation, or second deploy is implied.

Rollback plan (procedure only): Deploys -> prior successful644e038 release -> Rollback
-> confirm target. Uses retained build and target service-specific environment snapshot;
current saved settings persist for future standard deploys. Does not restore DB data.
Do not deploy old SHA with current configuration as a substitute. Do not automatically
execute another deployment/rollback if scope is unclear; report the failure first.
Official reference: https://render.com/docs/rollbacks (reviewed November27).

## Current verified deployment — November24

Owner deployed **644e038b4532936a6db2e954e34a8bf558166c24**. Render Live/source644e038;
all23 independent read-only checks passed at07:39:49Z. Owner authenticated Operations
confirms provider sendsOFF, Android/iOS configurationrequired, payouts/retentionOFF,
public orderingOFF/TEST MODE. Private ordering/live/municipal gates also verifiedOFF.
No additional deployment or GPS test is requested. Protected provider credentials,
real sends/test records and signed physical iOS still require separate authorization.
See engineering checkpoint and preserved sanitized verification report for evidence.

## Earlier verified staging release — November24

Owner deployed **8aa903bdccbe1da30f7f5fcba8841019c29e5619**. Render Live and exact
revision independently verified;23 read-only checks passed. Owner authenticated
Operations confirms provider push sendingdisabled, Android/iOS configurationrequired,
payoutsdisabled and retentiondisabled. Public/private ordering, live charges and
municipal enforcement remainOFF. Migration0029 was already approved/deployed; no
repeat migration or new hosted setting is authorized. Later repository corrections
are NOT deployed and need separate release approval.

## Render storage-only approval — November 27 (owner confirmed complete)

Owner reports Save only succeeded and no deployment started. Do not repeat entry.
The saved value is not yet applied to the running service. Separate explicit exact-SHA
deployment approval is required before activation/read-only runtime checks. No key
read-back, provider authentication, enrollment or delivery acceptance has occurred.
The following instructions are retained as history, not a request to repeat them.

Only FIREBASE_SERVICE_ACCOUNT_JSON entry in existing LocalEats-Delivery-App service
is approved. Render docs confirm the exact Save only option stores without deploying;
it does not apply to the current running service until a later deploy. Inspect save
dropdown before entering data; do not use Save and deploy or Save, rebuild, and deploy.
If Save only is absent/ambiguous, stop without saving. Do not edit environment groups,
other variables, create keys, restart, deploy or enable sends. Paste full original JSON
privately into Value (not .env import), preserving escaped newlines, no outer quotes,
base64, filename or client configuration. Use only an already available trusted local
viewer; if phone cannot copy privately, stop rather than uploading to a public tool.
Clear clipboard/history after saving without removing the sole retained local key.
Owner reports only storage success and no deployment; do not request screenshots or
contents. This approval does not yet authorize activation or read-back of the key.

## Latest credential milestone — November 27

Owner explicitly approved and confirms exactly one dedicated rocoeats-staging-fcm
JSON key generated/downloaded and retained privately on Samsung. Do NOT repeat the
conditional key-generation steps below. Agent has not received/read the file or key.
Render entry/save/deployment, enrollment and sends remain unauthorized pending separate
explicit approval. No provider acceptance is established by downloading a credential.

## FCM server authentication decision — November 27 (planning only)

Current official Render documentation supports managed Google Cloud OIDC, but requires
**Pro workspace or higher**: https://render.com/docs/oidc (reviewed November 27).
A Free service instance does not prove the workspace plan. No upgrade/billing change
is authorized. Next Samsung step is VIEW ONLY: Render -> workspace -> Settings or
Billing -> read workspace plan (not service instance type). Report plan name only;
do not change a plan, add billing, enter variables or deploy. This supersedes any
instruction to generate a service-account key immediately.

Owner result: workspace plan **Hobby**, confirmed view only November 27. No upgrade
is authorized. Managed OIDC is not currently usable; do not repeat the plan check.
Proceed with the conditional dedicated-key procedure below ONLY after explicit key
creation/download approval. No key, IAM, Render, deployment or send action has occurred.
The keyless path below is retained as a future option, not the current setup instruction.

If Pro or higher already exists: prefer short-lived managed OIDC + Google Workload
Identity Federation, scoped to the exact staging service subject and Render workspace
issuer, not an entire pool/workspace wildcard. Reuse dedicated sender, permitting only
that federated principal to impersonate it via service-account-scoped Workload Identity
User; keep its existing project FCM role. Requires separately approved pool/provider,
API/IAM/environment changes and verified ADC backend implementation before deployment.
Render sets GOOGLE_APPLICATION_CREDENTIALS after approved GCP provider configuration;
our current FCM sender does NOT support that credential format/ADC. Merely setting
GCP_WORKLOAD_IDENTITY_PROVIDER or supplying external_account JSON will not work.
No speculative ADC integration or Google API/IAM changes have been made. Official
reference: https://docs.cloud.google.com/iam/docs/workload-identity-federation

If workspace does not include OIDC and owner declines paid changes: the supported
existing approach is one exportable RSA key for ONLY rocoeats-staging-fcm. Google
OAuth access tokens last at most one hour in the implementation, but the private key
is long-lived until expiry/revocation; token lifetime does not remove that risk. Key
compromise could allow out-of-app FCM sends despite our application's OFF gate.
Keep it solely in protected Render server environment, never chat/GitHub/APKs. Do
not distribute short-lived tokens through scheduled GitHub workflows, use personal
OAuth refresh tokens, or add a public token broker as a keyless workaround.

Conditional Samsung key procedure, NOT authorized now:
1. Obtain explicit approval for creating/downloading one dedicated sender JSON key.
   Render entry/deployment and real sends remain separately approval-gated.
2. Google Cloud -> rocoeats-3bd55 -> IAM & Admin -> Service Accounts ->
   rocoeats-staging-fcm. Confirm identity and only FCM API Admin project role.
3. Keys -> Add key -> Create new key -> JSON -> Create. Download directly to the
   owner's device; do not email/share/upload or open in public JSON tools. If blocked
   by organization policy, stop; do not disable security controls or upgrade billing.
4. Keep the full unmodified JSON private. Locally confirm type service_account and
   project_id rocoeats-3bd55 without sharing contents. Do not use the broader Firebase
   Admin SDK account. No keys belong in either protected Android CLIENT secret.
5. STOP after download and report only completion. Do not paste a key into chat or
   Render until protected Render entry/deployment is separately approved for an exact
   verified source. Preserve JSON newline escapes when that later handoff is approved.
6. After approved handoff, verify closed gates and local credential diagnostics.
   Local validity does not prove project compatibility, IAM, revocation state, Google
   authentication or notification receipt. No send/verify action is implied.

Repository correction prepared November 27: new backend locally validates JSON fields
and RSA key before reporting Android configured. It exposes only missing/invalid/
locally_valid status, never raw values or JSON/OpenSSL errors, and performs no network
request. Existing deployed644e038 still reports presence only until separately approved
deployment. No migration required; Customer257/Driver258 APKs need no rebuild.

## Protected Android FCM server setup plan — November 25 (NOT authorized to execute)

Owner approved requirements/procedure planning only. No credential creation, IAM/API
changes, Render environment save/deploy, enrollment or provider send is authorized.
Configured Customer v257 and Driver v258 artifacts already exist; do not rebuild them.
Their build/static verification is separate from physical acceptance and FCM delivery.

Requirements confirmed against `artifacts/api-server/src/lib/fcm.ts`:
- One complete SERVER service-account JSON in protected Render variable
  `FIREBASE_SERVICE_ACCOUNT_JSON`; not either Android google-services.json, a legacy
  FCM server key, an OAuth token or a filename/base64 string. Both Android apps use it.
- Expected project: `rocoeats-3bd55`. Required parser fields: `type=service_account`,
  `project_id`, `client_email` ending `.iam.gserviceaccount.com`, and RSA `private_key`.
  Use Google's unmodified downloaded JSON; preserve escaped newlines inside strings.
- Firebase Cloud Messaging HTTP v1 API must be enabled in that same project.
  Prefer a dedicated staging sender account, e.g. `rocoeats-staging-fcm`, with
  Firebase Cloud Messaging API Admin (`roles/firebasecloudmessaging.admin`) only.
  Required send permission is `cloudmessaging.messages.create`. Do not grant Owner,
  Editor, broad Firebase Admin, service-agent roles or unrelated database permissions.
- Backend signs short-lived OAuth assertions with scope
  `https://www.googleapis.com/auth/firebase.messaging` and uses fixed Google OAuth/
  FCM HTTPS origins. Credential URL fields cannot redirect it to another host.
  No native SDK/auth/GPS/90-second-expiry change is needed; no migration is required.

Next owner action NOW (Samsung, view only): Firebase Console -> RoCoEats -> gear ->
Project settings. Confirm project ID `rocoeats-3bd55` and Spark. Open Cloud Messaging
and read Firebase Cloud Messaging API (V1) status. Then open Service accounts, and if
needed its Manage service account permissions link to Google Cloud, inspect existing
accounts and their roles. Report only V1 Enabled/Disabled/Not shown and whether a
 dedicated FCM-only sender exists. Do not enable APIs, create accounts/keys, assign
roles, press Generate new private key, or add billing. No key/JSON/account IDs needed.

Owner IAM result (November 25): existing SDK account has Firebase Admin SDK
Administrator Service Agent and Service Account Token Creator; personal owner has
Owner (Legacy). No separately listed FCM API Admin. Do not infer effective send denial
from a missing role label. Prefer a dedicated FCM-only sender over exporting this broad
SDK credential; do not remove its roles or alter owner access. Next approval should
cover only dedicated account creation and the FCM API Admin project role, with keys,
Render changes/deployment and provider sends excluded. No Token Creator grant needed.

Completed owner milestone (November 25): dedicated `rocoeats-staging-fcm` now exists
in `rocoeats-3bd55` with ONLY `roles/firebasecloudmessaging.admin`. No keys generated.
The earlier account/role creation approval is fulfilled; it does not authorize keys,
Render entry/deployment or provider sends. Skip account creation in future steps.

Future protected sequence, ONLY after separate explicit authorization:
1. Approve any needed dedicated sender/IAM/API changes and JSON key creation. Use
   Google Cloud IAM & Admin -> Service Accounts -> selected dedicated sender -> Keys
   -> Add key -> Create new key -> JSON. Keep the download private on the owner's
   device; never upload it to chat, GitHub/client secrets, an APK or public JSON tools.
   If Google blocks key creation, stop; do not weaken organization security policy.
2. Separately approve existing Render service credential entry and deployment with an
   exact verified source SHA. Privately enter full JSON in Environment, preserving
   all other values. Keep `ROCOEATS_PUSH_DELIVERY_ENABLED` absent/false. Review Save
   choices first: Save/rebuild/redeploy behavior must be checked in the current Render
   dialog; do not assume it preserves the deployed revision or deploy latest HEAD.
   Do not click any Save/Deploy option under the present planning-only approval.
3. After approved deployment, verify SHA/health/closed gates. Operations Android push
   configured is only Boolean credential presence in `pushConfiguration()`, NOT
   parsing/IAM/provider acceptance. Do not press any send/verify button without a
   separately authorized provider operation. Actual receipt requires scoped enrollment
   and one controlled notification test, as described below, with ordering closed.
4. After verified secure storage, remove unnecessary local copies using the owner's
   normal secure file handling. Never delete/revoke the active provider key as routine
   test cleanup; revocation/rotation is a separate coordinated protected action.

Official references reviewed November 25, 2026:
https://firebase.google.com/docs/cloud-messaging/send/v1-api
https://firebase.google.com/docs/projects/iam/roles-predefined-product
https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages.send
FCM preparation requires no Blaze upgrade, paid messaging service or billing change.

## Notification-only acceptance preparation (NOT authorized to run yet)

This can use the existing general support workflow without a payment/new order or
changing the completed delivery. It still creates nonfinancial support/notification
records and performs provider sends, so requires separate explicit owner approval.

1. After separate credential-setup approval, configure protected provider credentials with
   `ROCOEATS_PUSH_DELIVERY_ENABLED` absent/false. Never put keys in chat. Use the
   existing phone instructions in ANDROID_STAGING_TEST.md; no paid service is needed
   for Android FCM. Build matching Firebase-client APKs only after protected client
   JSON is supplied. iOS additionally requires owner Apple signing/team/provisioning
   and a physical iOS device; unsigned builds/simulator results do not prove APNs.
2. Explicitly enroll only approved test-account/app installations. For current
   shared owner identity, Customer and Driver apps may register separately. Confirm
   account/app ownership and notification permission; existing Android on-duty
   notification permission alone is not push enrollment. New token recovery requires
   explicit current-client consent; legacy registrations need explicit Enable again.
3. Confirm the deployed revision includes the private staging delivery-ID gate.
   Keep sending disabled while creating the separately approved fixture.
   Keep all ordering, payment, payout and municipal gates closed. Driver workspace → **Get support**
   (general section, not an existing delivery) -> subject "Push acceptance TEST" ->
   message "Controlled notification check only; no financial action requested." ->
   **Send support request**. Its admin-recipient notification can reach the enrolled
   owner Driver/Customer apps without an order, refund or reconciliation operation.
   In **Operations → Notification delivery recovery → Awaiting provider**,
   privately match the intended notification to a single device delivery.
   Use one enrolled test installation for this exercise and stop if the
   delivery identity or remaining lifetime is ambiguous. With separate send
   approval, set `ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID` to that exact
   delivery ID and `ROCOEATS_PUSH_DELIVERY_ENABLED=true` together. The worker
   can send only that row in private staging, within its existing five-minute
   lifetime. Other queued alerts stay untouched by the provider sender.
4. Record separately: saved in-app notification, provider-accepted outbox receipt,
   actual background/lock-screen OS notification and tap into the authenticated
   current-account inbox. A visible foreground inbox item alone can be polling and
   is NOT provider-delivery proof. Exercise task dismissal only where OS permits;
   Android explicit Force stop blocks push until relaunch and is not equivalent to
   backgrounding. Do not retry alerts older than the existing five-minute lifetime
   or modify timestamps/allowance to manufacture acceptance.
5. Disable provider sending and clear the scoped delivery ID afterward.
   Verify Operations reports Disabled, and opt
   out of test device registrations as agreed. Retain support/outbox evidence; do
   not delete records to hide failed/unknown delivery. No financial action belongs
   to this test. Offers/order-specific push and each other recipient role require
   their own authorized acceptance; a general support alert does not prove them.

# Real private TEST delivery acceptance

Use https://localeats-delivery-app.onrender.com/ with real Clerk sessions and the
persistent staging database. This procedure must not be replaced with the old demo
or the component fixtures. Keep live keys, real bank details and paid services out.

## Current closed-gate acceptance

Render deployed `31110efc84ffe790732b62c4670f52fcd4738829` on December 31
after the owner approved the exact release. All 23 public readiness checks
and both native backend contract checks passed with both ordering gates
closed. Use the existing owner session for protected acceptance. A new order
or payment is unnecessary.

Group the next authenticated and physical checks in one owner session.
Use the owner's own Chrome and devices. Keep hosted write, provider send,
and deployment approvals separate.

- Read the Restaurant profile and opening hours and switch between tabs
  without saving. For the completed December TEST order, use the original
  private receipt to open **Inspect saved Stripe TEST payment**, then read
  **Verify Stripe TEST charge**. Confirm the scoped order, source match,
  balance availability, gross, fee and net. If a fee entry is already
  recorded, compare it with the exact provider transaction. Report only
  sanitized results. The cancelled checkout and its two recovery rows
  stay held, and the already reconciled November payment needs no repeat.
  Recording the new fee evidence is a separate approval after the read.
- The signed Android [Customer v444](https://github.com/pcorey922-bit/LocalEats-Delivery-App/actions/runs/52921950295/artifacts/18312002003)
  and [Driver v440](https://github.com/pcorey922-bit/LocalEats-Delivery-App/actions/runs/52919551119/artifacts/18310699135)
  artifacts are available until January 30 UTC. Use the normal [phone
  installer](ANDROID_STAGING_TEST.md#download-and-installation-on-samsung-galaxy-s22-ultra).
  Verify the correct app and version, real sign-in return, the expected
  workspace, and reopening with Driver availability and sharing off.
  Reuse the recorded delivery and GPS evidence for the earlier signed
  version. Start no new order, payment, or location-sharing exercise here.
- iOS needs the owner's Apple development team, development profiles for
  both audience identifiers in `config/native-audiences.json`, and a
  registered physical device. Use the approved private staging config and
  development signing in Xcode, verify app identity and auth return on the
  signed build, and record the scope. Keep APNs sandbox credentials and
  actual sending under separate approval. Simulator launch and unsigned
  device compilation leave this step open.

1. Reuse the owner-confirmed Galaxy S22 Ultra Chrome pass for Operations
   polling stability and the completed TEST order's ledger filter on
   `c384895`. On `31110ef` the owner confirmed provider push sending,
   TEST payouts and processed checkout retention were disabled and all
   seven worker types reported recent progress. Reuse those checks. Focus
   new UI acceptance on the changed Restaurant workspace. Preserve the
   saved schedule and keep money and ordering controls untouched.
2. Reuse the recorded physical Android pickup, handoff, tracking and
   assignment closure evidence for its original versions. For a new
   signed build, match the source SHA, audience, signing certificate and
   approved backend revision before installation. Follow the
   [phone installation procedure](ANDROID_STAGING_TEST.md#download-and-installation-on-samsung-galaxy-s22-ultra).
   Signed iOS installation, provisioning and actual-device verification
   remain open. Simulators cover only the documented smoke checks.
3. Use separate invited role sessions for any outstanding access review.
   Keep hosted denied-write testing, provider push delivery and any
   financial evidence write separate from this read-only session. The
   completed order's internal ledger and pending driver earnings have
   already passed. Any further fee recording requires approval after
   the owner previews the exact Stripe TEST charge and balance evidence.

## Consolidated owner acceptance

The December 21 signed Driver v258 acceptance on the Galaxy S22 Ultra covered
authentication, availability, foreground and native background tracking,
reconnection, and restart with sharing and availability off on `3d8f95f`.
Dispatch showed fresh GPS during a 4-minute 40-second lock. Reuse that evidence
in steps 2 and 3. [Device evidence and open checks](ENGINEERING_CHECKPOINT.md#december-21--signed-driver-v258-physical-acceptance)

The next owner action is the read-only role preflight in step 1 using the
existing invited non-owner sessions with ordering closed. Verify each expected
workspace and confirm an invited non-admin is denied Operations. Hosted
unauthorized-write rejection remains a separate open check. The highest-priority
delivery acceptance is step 5, which requires explicit approval for one
supervised private TEST delivery window.

On December 14, the owner deployed `d27d982764a48b1cb2f771851947757d41c3bc36`
to the existing staging service, and the strict hosted verifier passed all 23
checks. The owner confirmed that Render offers the prior verified SHA
`4458f46f659645c7b72bb4c83f33fc3268d3ed2d` for rollback. The rollback control
was left untouched and `d27d982` remained Live.
[Latest hosted preflight](ENGINEERING_CHECKPOINT.md#december-14--verify-the-privacy-release-on-render-staging)

On `4458f46`, the owner verified hosted driver presence, GPS visibility, expiry, and
location clearing, and reconciled the historical $19.19 Stripe TEST charge.
The provider fee journal was posted and the trial balance remained balanced.
Skip those completed checks on this revision. The previously confirmed rollback
revision was `c59c45e7862281bcb4e6d92c588814fe2a248327`. Reconfirm rollback before
any further separately approved deployment.
[Hosted acceptance evidence](ENGINEERING_CHECKPOINT.md#december-14--hosted-owner-driver-and-stripe-test-reconciliation-passed)

The December 14 authenticated Operations review is complete for its displayed
rows and filters. On `d27d982`, invited restaurant and customer role isolation,
restaurant Incoming orders, and customer history and expanded receipt passed.
The owner reports the invited non-owner driver reached account-type selection
and opened the driver application on `d27d982`. The form reset while typing.
Subsequent releases passed independent driver submission, approval, and the
foreground Chrome checks listed in step 1. Use the approved signed apps for the
device scopes still open. Separate approvals are
required for a controlled push, a private TEST delivery, or any new financial
evidence write. Keep these windows closed during read-only checks.

Run public and read-only checks directly. For protected checks, reuse only
already authorized sessions. If none is accessible, hand off sign-in in the
shared browser and resume after the owner or invited tester returns control.
Keep credentials and codes out of chat. Consolidate device and separate
execution approvals after completing all available checks. Record the full API
SHA and each app's source, audience, version and signing identity. Reuse the
Android 15 signed Customer callback and iOS 26.5 Customer startup results for
the builds already tested. Reuse the owner-reported Driver240 Samsung
screen-lock and recovery evidence for that build. Open a new device check
when a build or backend change affects its behavior, or to close a documented
physical or authenticated gap. [Existing evidence](ENGINEERING_CHECKPOINT.md#december-6--android-customer-callback-and-ios-restart-capture)

1. **Confirm the backend and hosted role access.** If the exercise needs a new
   release, get exact revision approval, confirm the retained Render rollback,
   and follow the [existing service procedure](#website-release-to-the-existing-service-approval-required).
   Run the strict verifier for the new SHA. Reuse the verified public preflight
   when staying on `d27d982` with the same configuration. Require ready dependencies and
   workers, restricted private staging, Stripe TEST and closed public/private
   ordering. Keep live charges, TEST payouts, push sending and geographic
   enforcement disabled. In separate invited sessions verify the customer,
   restaurant, driver and owner workspaces. Confirm an invited non-admin is
   denied Operations. Reuse the recorded Operations review. Refresh worker and
   queue evidence after a release, after a material state change, or before an
   approved test window. Require recent progress for each required worker type.
   Stop on an unexpected release, open safeguard, missing recent progress or unexplained
   queue item. Capture the evidence before refreshing or taking recovery action.
   Reuse the owner-observed Galaxy S22 Ultra Chrome evidence on `4e1f6e1` for
   stable scroll, expanded sections and unsaved inputs during automatic refresh,
   and recent progress in all seven required workers on that release. The
   telephone queue button also passed physical polling acceptance on deployed
   `84b0d32`. On deployed `7e67e1a`, the owner confirmed HTTP 200 health checks,
   administrator access and receipt-mode controls on the Galaxy S22 Ultra,
   unchanged electronic receipt mode, and recent progress from all seven
   workers. Hosted unauthorized-write rejection remains open.
   On December 20, the owner confirmed hosted recovery sections were accessible
   on `ad7b25b`, both held queues were empty, and all seven workers reported recent
   progress. On December 21, the Galaxy S22 Ultra passed read-only acceptance
   on `3d8f95f`, including HTTP 200 health checks, administrator dashboard
   access and recent progress from all seven workers. Unauthorized hosted writes
   and actual provider push delivery remain unverified.
   [Telephone administrator acceptance](ENGINEERING_CHECKPOINT.md#telephone-dispatch-rechecks-administrator-authority-at-commit)
   **Independent driver on Android Chrome.** Use the existing invited account
   in a separate browser session. On `5e9633e`, the owner confirmed that the
   application retains entered fields, displays pending review, and denies
   administrator access. Reuse that evidence and the existing pending application.
   The owner confirmed submission and approval on `792a9cd`. Reuse the
   approved account for GPS acceptance. To exercise a new applicant review,
   open **Operations → Manage Drivers** and select
   **Review application** from the driver's dispatch access row. Confirm that
   the row shows pending review and that Go online is disabled in the driver's
   session. Complete and attest to the genuine identity, license, screening and
   insurance checks. Add the evidence reference without private identifiers.
   With owner authorization, select **Approve driver** in **Driver applications**
   and confirm **Application approved. Dispatch access granted.** Return to the
   driver tab and allow one refresh interval. Confirm Account Access shows
   Driver access and no owner match or administrator access. Confirm explicit
   online and offline actions work. Use step 5 for assignment, customer
   address, tracking and handoff in a separately approved TEST delivery.
   **Foreground GPS acceptance.** Reuse the owner-observed Galaxy S22 Ultra
   Chrome evidence on `a9d8321` for online/offline/online without a reload,
   automatic recovery after backgrounding Chrome, and persistence of explicit
   offline state. For the remaining checks, use the approved independent driver
   on the owner-authorized release. Observe an actual GPS timeout and confirm
   **Go online** becomes available and succeeds on retry without refreshing.
   Verify separately in authenticated Dispatch or sanitized server evidence
   that going offline clears the recorded position and no later location
   upload is accepted from that session. Check the installed Driver app in the
   separately consented background procedure below.
   [Physical Chrome evidence](ENGINEERING_CHECKPOINT.md#samsung-galaxy-s22-ultra-foreground-acceptance)
2. **Physical apps and Maps.** Use the approved signed apps and existing tester
   identities. iOS requires the owner's existing Apple team and device
   provisioning. In each open OS and audience scope, verify system-browser
   approval returns to the intended workspace, session restoration after a
   relaunch, and recovery after reconnecting to the network. Confirm that
   declining a permission leaves the corresponding sharing or enrollment off.
   In the signed-in driver’s system browser, use **Return to mobile app** on
   the website earnings page and confirm RoCoEats Driver opens its earnings
   page. Use an existing session and leave payout setup untouched.
   For Maps, use an authorized fixture destination and compare the displayed
   address to the destination in Google Maps and, on iOS, Apple Maps. Return to
   the app and confirm the assignment is still current. Record package/version,
   OS, permission choice and observed screen. [Device instructions](ANDROID_STAGING_TEST.md#acceptance-evidence-still-required-on-actual-devices)
3. **Background GPS.** For Driver v258 on `3d8f95f`, the remaining duration
   check is one lock of at least five minutes with a fresh accepted position
   in Dispatch before reopening Driver. Reuse the completed outage, recovery
   and restart evidence. For an open device scope, go online and enable sharing
   explicitly. Observe advancing accepted GPS timestamps in authenticated
   Dispatch. Background the driver app and lock the screen for at least five
   minutes. Inspect Dispatch before reopening the app and require an accepted
   fix during the locked interval. Then stop sharing and go offline. Confirm
   Dispatch clears the position, and relaunch requires explicit reconnect and
   fresh sharing consent. If updates stop, collect the sanitized diagnostics
   before reconnecting. [Android procedure](ANDROID_STAGING_TEST.md#native-owned-driver-candidate--controlled-samsung-acceptance)
4. **Push receipt.** Keep sending closed during provider and enrollment checks.
   Use separate approval for FCM or APNs execution and a controlled send. In the
   approved window verify the durable inbox item, provider acknowledgement,
   background OS notification and tap through to the matching item in the
   authenticated inbox. Confirm the tap leaves the item unread until the tester
   chooses **Mark read**. Record each result for each authorized app and device,
   then close the sending window. Restore test enrollment to its agreed state.
   [Notification-only procedure](#notification-only-acceptance-preparation-not-authorized-to-run-yet)
5. **Dispatch tracking and handoff.** Exercise a new delivery only during the
   separately approved [single TEST delivery window](#supervised-single-delivery-checklist).
   Verify one active assignment and a fresh on-order GPS fix. Open navigation
   from the active assignment, verify the destination in the supported
   external Maps app, and confirm the assignment is still current on return.
   Embedded Google Maps configuration remains incomplete. After release or
   reassignment, confirm the old location clears and the replaced courier loses
   tracking access.
   Require a fresh fix for the new assignment. Use **Share delivery location**
   in the driver's active delivery, then confirm the accepted upload and the
   customer’s tracking link. At handoff, verify the code disappears at its
   15-minute deadline if exercising expiry, then generate a fresh code. Confirm
   one delivery event, the proof timestamp, expected earnings, and removal of
   the delivery sharing control and customer tracking link. On a lost response,
   reload the order and recover the recorded state before taking another action.
   If a retry is needed, keep the
   same order and check for duplicate completion events or earnings. The
   post-refund replay is covered by the disposable regression. Close the test
   ordering window and verify the closed gates again.
6. **Commercial sign-off.** Confirm production hosting and recovery, approved
   service geography, and public contact and legal content. Any settlement or
   payout acceptance and any commercial activation require separate approvals.

The historical Stripe TEST charge and fee journal are complete on `4458f46`.
Reuse that evidence. For an approved new order, inspect its scoped ledger and
Stripe TEST charge as part of that delivery exercise. Obtain separate approval
for any evidence write, then record it once and confirm the balanced journal.
[Read-only verification details](#inspect-the-existing-1919-test-payment)

Keep timestamped pass, fail or blocked evidence for each exercised item. Use
sanitized screenshots and error codes. Keep identities, locations, handoff
codes, guest links, signing materials and provider identifiers private. An
ambiguous result stays open until its exact scope is verified.

## Inspect the existing $19.19 TEST payment

The owner authorized this read-only review and reported the original Stripe
sandbox balance entry as a `charge` in USD with 1,919 cents gross, 86 cents fee,
1,833 cents net and status `available`. The order was reported delivered on
November 13 UTC, with a processed signed webhook and a balanced operational
ledger. The owner subsequently matched the saved PaymentIntent to the paid
TEST payment and found its charge. The linked balance transaction's
**Description** matched the charge ID and the dashboard did not display
**Source**. A revision with **Verify Stripe TEST charge** can verify the API
source without recording. The owner confirmed the all-orders ledger was balanced with
zero missing payment baselines. The hosted order filter still needs distinct
scope evidence. Keep both ordering switches closed while gathering evidence.

1. On the owner's laptop, use two browser tabs for the authorized staging and
   Stripe sessions. Sign in to staging as the configured owner. In
   **Operations → Manage Orders** (`/operations#orders`), locate the historical
   delivered order using its original private order ID or receipt. Check that
   the saved total is **$19.19 USD**. On a revision with the owner inspection
   panel, select **Inspect saved payment** on the order card or enter its ID in
   **Inspect saved Stripe TEST payment**. The panel shows the saved
   PaymentIntent and any recorded charge, balance transaction and fee journal.
   An empty evidence section means the charge evidence has yet to be recorded
   in RoCoEats. Use the Stripe sandbox tab to inspect the provider's records.
   On earlier revisions, open the authenticated same-origin
   `GET /api/orders/<ORDER_ID>/payment` in that browser to read
   `payment.orderId`, `provider`, `providerPaymentId`, `checkoutSessionId`,
   `amountCents`, `currency`, `status` and `processedAt`. Confirm the original
   collected payment is `stripe_test` and belongs to that order. If access is
   denied or records are ambiguous, stop and recover the original receipt or
   reference through the authorized owner session.
2. Open the Stripe Dashboard in the **same TEST sandbox** used for that order.
   In **Payments**, search the exact recorded PaymentIntent ID (`pi_…`) and
   open its details. Use the original Checkout session (`cs_…`) and order
   metadata as a cross-check. Require a succeeded TEST PaymentIntent for the
   exact order with **1,919 USD cents received**, and open its linked paid
   charge (`ch_…`). The charge must reference that PaymentIntent and have the
   same gross amount and currency. RoCoEats stores the payment currency as
   `USD` and Stripe displays `usd`. The dollar amount alone cannot identify
   the payment.
3. From the charge details, open its linked balance transaction (`txn_…`). If
   Stripe shows the reference separately, open the corresponding entry in
   **Balances → Transactions** using that exact reference. Record the
   transaction ID, source charge, gross amount, fee, net, currency and current
   availability status with the observation time. Check the source if the
   dashboard displays it. For this charge, require gross to be **1,919 USD
   cents**, fee to be a nonnegative integer number of cents, and
   `netCents = 1919 − feeCents`.
   Use Stripe's reported fee and net. Keep exact order, session, payment,
   charge and balance transaction references together in private acceptance
   notes. If the dashboard omits **Source**, preserve the observation and use
   **Verify Stripe TEST charge** in the owner inspection on a revision with
   that button. Compare the charge and balance transaction privately, confirm
   Stripe reports the API source match and available balance, and compare the
   amounts. A matching **Description** alone is corroborating evidence.
4. Require Stripe to show the balance entry as **available** before proposing
   settlement evidence for recording. For pending evidence, note Stripe's
   indicated availability date and leave the item open until its actual status
   changes. For missing, ambiguous or mismatched evidence, record the gap and
   stop. Leave the original order and its payment intact. In **Operations →
   Payments and Earnings → Operational ledger**, confirm the report shows the
   exact applied order ID before recording its trial balance and missing
   payment baselines. The all-orders result and identical totals do not
   establish which scope was applied.
5. In the same authenticated staging tab, check **Fee journal** in the owner
   panel when the charge is already recorded. On earlier revisions, open
   `GET /api/admin/orders/<ORDER_ID>/provider-balances` with the same order ID.
   This endpoint lists already recorded evidence. If a charge entry exists,
   compare its `id` and `sourceId` against the Stripe balance transaction and
   charge and check currency and gross, fee and net. An empty list means this
   order has no recorded provider balance entries. Treat access denial as a
   verification blocker. Report only whether each link matched, whether any
   charge entry was present, and the amounts and status. Keep full identifiers
   and screenshots in the owner's private records.

After verifying the actual provider source and receiving separate approval to
record available evidence, enter a **Review reason**
of at least ten characters for that same order and select **Reconcile Stripe
test charge** in Operations.
This action checks Stripe's actual balance-transaction source against the paid
charge linked to the order's saved TEST PaymentIntent. A missing or mismatched
source blocks the write. On success it writes an immutable provider balance
entry and an audit record. A nonzero fee adds one provider-fee journal. Match
the recorded fee and net to the original Stripe balance transaction and check the order's
ledger report. On staging revision `09ac98d`, reopen the inspection panel and
use the ledger's **Refresh** button if either view was already open.
This approval is separate from dashboard inspection, payouts,
refunds, and Stripe connection diagnostics.
[Stripe balance transaction fields](https://docs.stripe.com/api/balance_transactions/object)

## Supervised single-delivery checklist

Use an approved exact staging revision and one bounded private TEST window.
The supervising owner keeps the existing Render service accessible. The server
enforces the configured UTC deadline without a timer or manual alarm. Reuse
the recorded invited-customer Operations denial and signed-driver acceptance
when the relevant release and permissions are unchanged.
[Engineering checkpoint](ENGINEERING_CHECKPOINT.md)

- **Preflight.** Verify all required CI for the approved SHA, then confirm it
  on `/livez` and run the existing read-only staging verifier with both
  ordering switches closed. Confirm the invited customer, restaurant,
  administrator acting as dispatcher, and eligible driver can sign in and
  have the expected roles.
  Review the existing Test Kitchen menu, stock, hours and approved service
  address. Use the existing Stripe TEST account and credentials.
  Record the existing order and recovery queue baseline by category. Preserve
  any historical held item. A newly unresolved item prevents a clean result.
- **Open only for the authorized run.** Apply
  `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=true` and
  `ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT` with the approved absolute UTC
  deadline together on the verified revision. Confirm the local date, Eastern
  time, and UTC conversion for this run. Use a fresh deadline approved for
  this window. Run the staging verifier with
  `--private-test-window` and compare `privateTestOrderingExpiresAt` with that
  exact cutoff. Confirm an uninvited identity is denied. Keep public ordering,
  live charges, TEST payouts and push sending disabled. Start Stripe checkout
  at least 31 minutes before the deadline. Stripe requires at least 30 minutes
  of remaining session lifetime. A private checkout uses card only and expires
  at Stripe no later than the configured deadline.
- **Place and pay once.** Save the exact quote and order ID. Complete one
  Stripe TEST checkout using test payment details. Match the saved session,
  PaymentIntent, amount and currency to the processed signed webhook and
  collected payment in RoCoEats. If preparation or payment is interrupted,
  recover the same order through Orders and check its saved operation and
  Stripe TEST evidence before taking another action. A held checkout needs
  support review. An expired or cancelled order ends the run.
- **Fulfill one order.** Restaurant accepts, prepares and marks ready.
  Dispatcher assigns one eligible online driver or confirms a single driver
  claim. In the assignment, open external navigation while stationary, verify
  the destination against the approved test fixture and return to the active
  assignment. Simulate arrival and pickup for fictional addresses. Customer
  and dispatcher confirm current tracking. Use the customer handoff code at
  completion and verify
  the delivered receipt and expected restaurant and driver earnings.
- **Close and check.** On completion, failure, loss of supervision or cutoff,
  restore `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=false` immediately and
  restore the previous deadline setting. The server automatically closes at the
  cutoff. A previously issued Stripe link can remain valid until its provider
  expiration if the local gate closes early. Stop all checkout activity and
  inspect the saved session before taking any recovery action. Run the
  strict verifier without `--private-test-window` and confirm the expected
  SHA and closed runtime safeguards. Stop sharing, take the driver offline
  and restore any approved temporary fixture settings. Preserve any saved
  order, including one with an uncertain checkout response. Inspect it after
  closure. Reconcile only the authorized order against exact Stripe TEST
  evidence. Verify one RoCoEats order, one matching Stripe TEST Checkout
  Session, one successful PaymentIntent and one charge for the amount and
  currency saved on the order. Match the signed webhook and Stripe fee and net
  to the posted entries. Require a balanced ledger with zero missing baselines
  and compare the recovery queues against preflight. Record pending or
  mismatched evidence and avoid repeat checkout, refund, transfer or provider
  sends.

### Resume a paid pickup after the cutoff

Keep both ordering gates closed. In authenticated Operations, confirm that
the same TEST order is paid, out for delivery and still assigned to the same
driver, with pickup already recorded. Confirm the current driver sharing state.
Get explicit approval for completion of that assignment before generating a
handoff code. The customer generates the code in Orders and shares it only
with the assigned driver through the supervised handoff. Keep the code out of
the engineering record. The driver submits the code once. On an unclear
response, read the saved order, driver status and receipt before another
action. Verify that delivery completion removed customer location tracking
and recorded both earnings. Any provider evidence recording still follows the
separate reconciliation approval procedure above.

## December 31 closed-gate deployment approval

Request explicit approval to deploy
`31110efc84ffe790732b62c4670f52fcd4738829` to the existing Render staging
service only. Both Validate workflows and all four native compile jobs
passed on this revision. It includes the role workspace UI updates, keyboard
Restaurant tabs, restaurant-hours authorization and recovery, and immutable
Stripe TEST reconciliation evidence validation. There are no new database
migrations, dependency changes, or Render configuration changes.

The planned rollback target is the currently healthy
`c384895ee6b44abc231289db9a9b051c00f378a4`. Confirm Render retains that
release before using **Manual Deploy → Deploy a specific commit**. Preserve
private staging, both closed ordering gates, Stripe TEST mode and disabled
live charges, payouts, and provider push sending. Verify the protected push
setting in the existing Operations session before deploying. Leave the database
and provider configuration in place. After the release is Live, run the strict
23-check verifier below against the exact candidate. Confirm recent
authenticated worker progress and the protected push status. Stop if any
gate or check fails, capture the failure, and obtain explicit authorization
before using rollback. No new TEST order, payment, or reconciliation write
is part of this approval.

## Website release to the existing service (approval required)

Do not create another service, deploy the paid root `render.yaml`, reset Neon,
change existing credentials, or enable ordering as part of this release.

1. Confirm every GitHub workflow for the chosen full commit SHA has finished with
   conclusion **success**. A queued/running/missing result is not a pass; skipped
   signing/device jobs do not verify those capabilities. Keep PR #1 draft/unmerged.
2. After deployment approval, open the **existing** Render service for
   `localeats-delivery-app.onrender.com`. Confirm branch
   `feature/rocoeats-launch-readiness`, Dockerfile `./Dockerfile`, Docker Command
   `node --enable-source-maps scripts/start-free-staging.mjs`, `/livez` health
   check, auto-deploy off, and the existing Neon database. Use **Manual Deploy →
   Deploy a specific commit** with the approved full SHA. Preserve all environment
   values, including `ROCOEATS_PRIVATE_STAGING=true`, `PAYMENT_PROVIDER=stripe_test`,
   `ROCOEATS_ORDERING_ENABLED=false`, and
   `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=false`.
3. Wait for migrations and Render **Live**, then run from this repository (replace
   the placeholder with the approved 40-character GitHub SHA):

   ```sh
   node scripts/verify-staging-http.mjs https://localeats-delivery-app.onrender.com/ APPROVED_FULL_COMMIT_SHA --require-ready
   ```

   The `--require-ready` option exits nonzero unless all checks pass on the
   exact revision with dependencies ready and ordering closed. Require
   `verificationPassed: true`, `revisionMatches: true`,
   `dependenciesReady: true`, and empty `missingConfiguration`,
   `unverifiedDependencies`, `unverifiedSafeguards`, and `failures` arrays. The
   report must confirm Render CDN client identity and explicit closure of TEST
   payouts, webhook retention and municipal enforcement. The verifier uses only
   GET and OPTIONS requests. A wrong release still reports the observed SHA and all
   independent checks. Missing configuration is distinct from unavailable health
   evidence. Reports contain no keys, cookies, guest capabilities or provider
   payloads. HTTP 200 for a website route verifies its HTML shell, not a Clerk
   login or completed business action. A 503 readiness response can be diagnosed
   with ordering closed; it is not acceptance readiness.
4. In separate private browser sessions, use homepage **Sign In** with the invited
   customer, restaurant, driver and administrator accounts. Confirm server roles
   at `/account/access` and the authorized workspace destinations. The owner must
   be able to switch Administrator → Driver → Administrator without losing admin
   access. A non-admin must be denied `/operations`. Test guest browsing using
   **Private guest test access** from Operations in a separate signed-out session;
   ordinary anonymous visitors cannot create staging guest access.
5. Review `/operations` → **Stripe TEST setup** and **Verify Stripe TEST connection**
   using the existing configuration. Both provider TEST mode and the exact enabled
   webhook URL/version/events must be verified. Review saved test pricing, ZIPs,
   restaurant hours/stock/approval, and driver approval/availability. Do not replace
   existing settings simply because this procedure mentions setup below.
6. Stop with both ordering switches off. Only a **separate explicit approval**
   authorizes the private acceptance window described below. During that window,
   run the same verifier with `--private-test-window` after the approved SHA; after
   closing it, rerun the command without that option.

The acceptance below is a supervised website exercise: no Android/iOS build,
installation or device-signing step is required. A signed Stripe sample event
checks intake only. Actual payment acceptance requires the Checkout transaction,
matching processed signed event, delivery receipt and per-order reconciliation.

## Set up RoCoEats Test Kitchen with both ordering switches off

1. Use separate browser sessions for the customer, restaurant operator and owner.
   Sign the customer and operator into staging. At `/account/access`, copy each
   Clerk User ID. Add those IDs, comma-separated, to the existing
   `ROCOEATS_STAGING_TESTER_CLERK_USER_IDS` in Render and apply the changes.
   Preserve existing invitees. Keep both ordering switches false. If using a
   separate driver rather than the owner-driver, invite that account too.
2. In the operator session, select **Restaurant** during account setup. Open
   `/restaurant`, enter **RoCoEats Test Kitchen**, description
   **Fictional staging test only**, and a fictional address such as
   **100 Test Kitchen Way, Kingston, TN 37854**. Leave phone blank and select
   **Submit for review**. This account owns the listing automatically.
3. In the administrator session, open `/admin` → **Restaurants**, find the
   Test Kitchen, verify the displayed owner, and select **approved**.
4. In the operator session, open **Menu management** → **Add category** and
   name it **Test Menu**. Use **Add item** three times with prices in dollars.
   Add Cheeseburger at 8.99, French Fries at 3.49, and Soda at 2.00. A visible
   item has a **Hide** button. In **Menu inventory**, enter 5 available units
   and reason **Initial staging test stock** for each item, then **Save stock**.
5. Under **Business profile** → **Ordering and opening hours**, set the test
   day's hours to cover the supervised run (Eastern time), clear **Closed**
   for that day, select **Accept test orders during opening hours**, set
   **Maximum open orders** to 1, and select **Save opening hours**.
6. Use the owner account at `/driver` to **Go online** or **Reconnect on this
   device**. Check Operations dispatch shows that driver available with no
   active assignment. If blocked, check owner-driver access at
   `/account/access`. A separate ordinary driver must have an approved
   application before going online.
7. As the invited customer, open the menu and review a quote using a fictional
   address in an enabled ZIP. One of each item should show a $14.48 food
   subtotal before fees, tax and tip. Ordering should still be disabled.
   Leave the gates closed until the owner verifies these prerequisites.
   Simulate arrival and handoff without traveling to the fictional address.

## Owner setup before an order

Rockwood launch restriction: new quotes and checkout require restaurant and delivery
address locality Rockwood, state TN/Tennessee, ZIP 37854 (or a valid 37854 ZIP+4), and 37854 enabled in
the saved service policy. Do not change historical test records to make them pass.
An older Kingston/locality test address can still be read and reconciled but cannot
start another checkout under this policy. Postal/locality checks are not physical
city-limit verification; approve trusted geocoding and a municipal boundary check
before public launch. Existing order/payment/receipt access remains unchanged.

1. Deploy the latest verified branch in Render. Leave
   `ROCOEATS_ORDERING_ENABLED=false` throughout and leave
   `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=false` during setup. Confirm owner access at
   `/account/access`; Google sign-in must match the configured owner identity.
2. Open `/operations`. **Stripe TEST setup** shows the exact webhook URL, installed
   SDK's snapshot event API version, required subscriptions, and whether the
   signing secret/pricing are present. **Verify Stripe TEST connection** makes only
   server-side read requests to Stripe Balance and Webhook Endpoints APIs. It does
   not create charges, endpoints, recipient accounts or transfers. Both the actual
   TEST-mode result and endpoint configuration result must be Yes. Authentication,
   permission and network failures are redacted; no key or provider payload returns
   to the browser. A restricted/mismatched account key may fail these read checks.
   The app also saves a `payment.setup_checked` audit entry when this button is
   used. Although Stripe calls are read-only, the button is not a strictly
   read-only hosted-data operation; obtain approval for that audit write first.
3. Reuse the existing Stripe destination if step 2 passes. Only if the destination
   is missing or mismatched, and after owner approval, in Stripe's **same sandbox**
   as the platform secret key use **Workbench →
   Webhooks → Add destination → Your account → Webhook endpoint**. Use the URL/API
   version/events shown in the app. This is a snapshot endpoint, not a thin event
   destination or connected-account-only destination. Copy that endpoint's signing
   secret into Render **Environment → STRIPE_WEBHOOK_SECRET**, save and redeploy.
   Never paste keys into chat or app forms. Stripe publishable keys are not needed
   by the existing hosted Checkout integration. Full setup is also in
   FREE_STAGING_ANDROID.md and RENDER_STAGING_ANDROID.md's TEST webhook section.
4. Review the saved **test** delivery fee, service percentage, tax rate/base,
   restaurant commission, driver share and service ZIPs in `/operations` →
   **Pricing and service policy**. There is no automatic business tax default.
   Preserve existing reviewed settings. Save changes only after owner approval.
   These settings are server-validated; existing orders retain their snapshots.
5. Create separate safe customer, restaurant and driver Clerk test identities.
   Admit their IDs through Render's protected
   `ROCOEATS_STAGING_TESTER_CLERK_USER_IDS`, not either owner list. Each signs in and
   selects its role. The restaurant submits business information; the owner approves
   it and the driver application using genuine sandbox verification records.
   Publish menu categories/items/modifiers, stock, accepting status and seven-day
   operating hours. The ordinary driver still needs approval and explicit duty/GPS
   consent. The owner may drive using the separately configured owner exception.
6. Verify signed webhook delivery in Stripe and the app's inbox. A Stripe sample
   event can test the signature/HTTP route only; it is not a real customer payment
   and may be quarantined because its order metadata does not belong to this DB.
   Historical accepted-event time does not verify a newly changed signing secret.
   Real payment evidence comes from the actual Checkout transaction below.
7. Once the owner has authorized the test and verified the safeguards, set
   `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=true` and the approved future
   `ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT` UTC deadline in the existing
   Render service and deploy the revision that supports both settings. Keep
   `ROCOEATS_ORDERING_ENABLED=false`, `ROCOEATS_PRIVATE_STAGING=true` and
   `PAYMENT_PROVIDER=stripe_test`. Leave all credentials as configured. Before
   submitting, verify `/api/mobile/readiness` reports `privateTestStaging: true`,
   `publicOrderingEnabled: false`, `privateTestOrderingEnabled: true` and
   `liveChargesEnabled: false`. Verify an uninvited identity is denied. The read-only
   staging verifier accepts `--private-test-window` after the exact deployment SHA
   to check this state without credentials or test transactions.

## Complete the actual business workflow

- Customer chooses an approved available restaurant, selects real menu items and
  modifiers, saves a service-area delivery address and reviews the server quote.
  Click **Calculate test total**, review every amount, then **Create order** →
  **Prepare secure test payment** → **Open Stripe test checkout**. For the initial
  successful card test use Stripe's documented TEST Visa `4242 4242 4242 4242`,
  a future expiry and any three-digit CVC, only on Stripe's TEST checkout page.
  Confirm stock/capacity and all fees/tip before submitting. Do not
  submit real card information or claim a simulated return page proves payment.
- Stripe's signed event must match the saved session, order, total and currency.
  Confirm collected payment and a processed inbox event. When the latest signed
  event in Operations matches the Stripe event ID, its state distinguishes
  receipt from processing. If a later event supersedes it, use the relevant event
  in the Stripe dashboard and the matching order payment record. A browser redirect alone
  cannot mark an order paid. Record the real test payment/order IDs privately.
- Restaurant accepts the paid order, prepares it and marks it ready. Owner dispatch
  assigns an eligible online driver, or the driver claims the offer. Confirm there
  is only one active delivery and the other driver cannot claim the same order.
- Driver launches Google/Apple navigation where supported, confirms arrival and
  pickup, and uses authorized foreground GPS. Check customer/restaurant tracking
  and admin stale-location behavior. Do not infer background/native reliability
  from browser foreground location or deep-link generation.
- On handoff, the customer uses **Generate handoff code** only after receiving the
  order; the driver enters it to complete delivery. Do not post the handoff code
  in chat. Confirm the customer receipt, completion event, earnings/tip allocations,
  restaurant/driver dashboards and administrator financial records.
- Administrator: in `/operations`, find this order, enter a **Review reason**
  of at least ten characters and select **Reconcile Stripe test charge**. Verify
  the returned charge, fee and net evidence against that payment in Stripe.
  In **Operational ledger**, enter the order ID in **Filter by order ID**, select
  **Apply filter**, and require **Trial balance is balanced** with zero missing
  payment baselines. Compare the saved quote/charged total and pricing snapshot
  with the restaurant and driver earnings, including tip. Record discrepancies;
  a balanced ledger alone does not prove correct allocations or provider evidence.
  If balance evidence is missing or pending, leave this order and its payment
  intact. Stripe can supply the balance transaction after asynchronous capture,
  and its funds can remain pending afterward. Review the existing transaction's
  status/availability in Stripe; retry reconciliation manually only when available.
  A reported availability date is informational, not proof of settlement. Invalid
  or mismatched evidence requires investigation; never estimate fees, override
  the guard, repeat payment or create a replacement order to clear reconciliation.
  Recipient
  hosted Connect onboarding and transfers are separate TEST exercises. A transfer
  into a connected balance is not proof of bank payout or live banking readiness.

## Close the private acceptance window

When the test or any failed attempt ends, restore `ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=false`
on the same private Render service and wait for the redeploy. Keep the Stripe TEST
provider and existing credentials. Confirm `/livez` still reports the expected
revision and `/api/mobile/readiness` reports private staging, closed ordering and
disabled live charges. The public ordering switch stays false throughout. Leave existing test records available for reconciliation.

Record the order ID and the Stripe TEST Checkout/payment/event references privately.
For the order, compare the displayed and stored subtotal, delivery/service fees,
tip, tax and charged total. Compare the restaurant commission and driver
allocation against the order pricing snapshot, including the tip. Check the
settlement recipients and the balanced administrator ledger. Confirm the signed
webhook inbox entry is processed and compare the Stripe fee and net balance
transaction to the reconciliation report. Record each stage separately and
mark any missing provider evidence or mismatched cents as an open item.

## Failure acceptance and evidence

Exercise decline/abandoned checkout, duplicate submission/webhooks, restaurant
rejection, no drivers, stale GPS, reconnect, reservation expiry, cancellation,
delivered-order platform-funded partial credit and remaining full refund. Verify
stock releases exactly once before acceptance and paid/unknown outcomes remain
recoverable. Test refunds/Connect only against sandbox transactions you own.

Record date, deployed SHA, role, actual order/payment/event references, expected
versus observed state and UI/DB/provider evidence. Keep actual-device, provider,
owner-assisted, HTTP, automated and simulated-component results distinct in
PRODUCTION_BACKLOG.md. No complete delivery is verified until all real steps pass.
Free Render sleeps and pauses workers; keep the browser active during a supervised
test, without adding keep-alive services. Never reset Neon to resolve a failure.

## Guest and telephone-managed restaurant acceptance (November 9)

These are real shared application workflows, not the old interactive demo. They
still require deployed/provider/device acceptance. Keep ordering closed until the
existing private-test safeguards are reviewed and explicitly authorized.

In Operations, create **Private guest test access** with safe test contact details.
Copy the link and open it in a separate private browser with no Clerk session.
The capability is in the fragment (not an HTTP query); the app strips it and saves
it on that device. It expires after seven days. Anyone holding it can access and
request permitted changes to that single order. Do not post it publicly. Revoke
it when done. Guest cart storage is separate from every registered account. Do
not delete browser/app storage during an active test without saving the link.
Email alone never retrieves or associates orders. Optional account association
requires both authenticated customer access and possession of the live capability.

Guest API authentication does not authorize restaurant/driver/admin APIs. Private
staging accepts guest capabilities only on listed customer/browsing routes. Normal
anonymous visitors cannot mint sessions in private staging. In-app support and
tracking do not depend on push. Guest email-link delivery and verified receipt mail
remain external setup work; no mail/SMS subscription was activated. Stripe receives
the guest receipt email, but actual receipt delivery needs owner/provider testing.
Android/iOS use the same guest screens and saved app-webview access. After hosted
Stripe checkout use **Return to mobile app**; the existing `rocoeats://orders` route
returns to guest tracking when saved guest access exists. This requires real device
verification, including suspended/restarted apps. No native success is inferred
from the browser fixture or CI typecheck.

For a restaurant preferring phone orders, save its real test contact phone in the
restaurant profile, then use Operations → Telephone restaurant confirmation →
Configure restaurant receipt modes. The switch affects future orders only.
Existing orders retain their original mode. Electronic confirmation stays intact.

Telephone orders reserve stock and enter the durable queue **before payment**.
Dispatch must call and record contact, verify every item/quantity/modifier and the
exact approved food subtotal, then record genuine acceptance plus preparation
estimate. Tell the kitchen to wait for verified payment before preparation. The
customer sees pending/contacting messages until that action. Checkout is blocked
server-side until acceptance. Once payment is verified, the same order enters
accepted → preparing → ready → driver pickup/delivery. Operators may use existing
order controls for preparation/readiness and normal cancellation/refund recovery.

This implementation deliberately requests no card authorization or capture before
the phone confirmation. It does not claim Stripe manual-capture authorization,
funds reservation or automatic authorization extension. Existing TEST hosted Checkout
captures only after genuine confirmation. If a restaurant cannot wait for payment,
do not represent that restaurant's workflow as supported without an agreed policy.
Price discrepancies/unavailable items must be noted and the unpaid order rejected;
the customer must approve a fresh quote/order. No silent substitution or increased
charge is supported. Rejection releases reserved stock once and records no payment;
late payments on cancelled orders retain existing refund recovery. After acceptance
use existing cancellation controls, never overwrite the confirmation decision.

Pending-call ages, contact/decision timestamps, dispatcher identity, command versions
and audit records persist. Conflicting actions return 409; identical last-command
retries replay safely. Existing restaurant-response escalation now includes unpaid
pending phone confirmation, and ordinary reservation expiry releases unconfirmed
orders. Render Free sleeping delays workers and alerts: this remains private testing,
not always-on production telephone dispatch. Keep the queue open and reconcile it
on wake. No proprietary tablets, automated paid calls or SMS are required.

After rejection, expiry or delivery, use **Start another guest order** on the guest
tracking page. Save the previous private link first, then enter contact details for
the next order. The new token cannot retrieve the previous order; the previous link
remains valid for support/refund updates. Active orders must finish or cancel before
restarting. This does not create a charge, enable ordering or reopen a cancelled order.
