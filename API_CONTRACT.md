# Curevie API contract (cases platform)

Base URL: `${NEXT_PUBLIC_API_URL}` = `https://api.curevie.net/api/v1`.
All bodies are JSON unless marked multipart. Errors are always `{ message, code }` with an HTTP status.
Money values are strings with 3 decimals (PostgreSQL NUMERIC), e.g. `"25.000"` — use `Number()`.
All timestamps are ISO-8601 with time zone.

**Removed for good** (do not call, delete client code): `/requests/**`, `/invoices/**` (top level),
`/payments/**`, `/chat/**` (top level), `/lab-results/**/culture`, `/files/secure-url`,
`/reports/financial`, `/reports/invoice/:id/pdf`, `/reports/requests/:id/medical/pdf`, `/reports/convert`,
`/patients/:id/points-log`, `/services/:id/rate|ratings`, `/lab/**` (whole lab catalog, ranges, ordinal scales).
Points, coupons, workflow stages/tasks, lab result entry and culture results no longer exist.

---

## 1. Auth

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/login` | `{ email, password, role: ADMIN\|PROVIDER\|PATIENT }` → `{ access_token, expires_in, user }`. Same 401 `INVALID_CREDENTIALS` for unknown email, wrong password, deleted or disabled account. |
| POST | `/auth/register` | patient: `{ full_name, email, password, phone, secondary_phone?, address?, area_id?, date_of_birth?, gender? }` → 201 same shape as login. |
| POST | `/auth/refresh` | **Header `X-Auth-Role: ADMIN\|PROVIDER\|PATIENT` is required.** Refresh token lives in an httpOnly cookie `refresh_token_<role>` scoped to `/api/v1/auth`; send with `withCredentials: true`. → `{ access_token }`. 401 codes: `NO_TOKEN`, `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_EXPIRED`, `TOKEN_REUSE_DETECTED`, `ACCOUNT_INACTIVE` → redirect to login. |
| POST | `/auth/logout` | Works with or without a valid access token; send `X-Auth-Role` + cookie. |
| POST | `/auth/logout-all` | auth required |
| PUT | `/auth/change-password` | `{ current_password, new_password, confirm_password }`. All sessions are revoked → log in again. 409 `NO_PASSWORD` for an account made from an order (it signs in with a phone code). |
| POST | `/auth/order-account/code` | guest, `{ tracking_token }` → `{ data: { expires_in, channel, phone_hint } }`. Sends a 6-digit code to the order's phone; the number itself is never returned (`phone_hint` like `079****567`). Same rate limit as register. |
| POST | `/auth/order-account` | guest, `{ tracking_token, code? }` → 201 (new account) or 200 (order joined an account that already uses this phone), login shape plus `existing_account`, refresh cookie set. The order moves onto the account and its tracking token stops working. Without `code`: allowed only for a new account whose phone was verified while ordering (last 30 min); otherwise 403 `CODE_REQUIRED` with `details.phone_hint`. Other codes: 404 `NOT_FOUND`, 409 `ALREADY_CLAIMED`, 409 `MULTIPLE_ACCOUNTS`, and the phone-code errors (`INVALID_CODE`, `CODE_EXPIRED`, `TOO_MANY_ATTEMPTS`). The new account has no email and no password; name, phone, area, address and an accepted ID check are copied from the order (the ID file is copied, never shared). |
| POST | `/auth/phone-login` | `{ phone, code }` (patients only; request the code with `POST /verification/phone/request`) → login shape, refresh cookie set. 404 `NO_ACCOUNT`, 409 `MULTIPLE_ACCOUNTS`, phone-code errors. Rate limited like login. |
| GET | `/auth/me` | current user (shape below) |

Ending sessions takes effect at once: change-password, logout-all, disabling or deleting a provider, and
deleting a patient reject every access token the account already holds (401 `TOKEN_REVOKED` on the next
request) and disconnect its sockets (`connect_error` "Token revoked" on reconnect). Clients then refresh,
which fails, and send the user to login.

`user` shapes:
- ADMIN `{ id, email, role, full_name }`
- PROVIDER `{ id, email, role, full_name, type, is_active, is_available, phone, avatar_url }`
- PATIENT `{ id, email, role, full_name, phone, secondary_phone, address, area_id, date_of_birth, gender, is_vip, vip_discount, avatar_url }`
  (`email` is `null` for accounts made from an order; `patients` has a CHECK that every account has an email or a verified phone)

`total_points` was removed. `avatar_url` / `image_url` are absolute URLs (or null) — use them directly as `src`.
They point to `GET /api/v1/media/<folder>/<uuid>.<ext>`: public, no auth, cached for a year (file names are never reused).

Access tokens live 5 minutes. On 401 `TOKEN_EXPIRED` call refresh once, then retry.
Do not persist the access token in `localStorage`; keep it in memory (zustand without persist) and
recover the session on page load by calling `/auth/refresh`.

---

## 2. Areas (service districts)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/areas` | public | `{ data: [{ id, slug, name_ar, name_en, city }] }` active areas, ordered. Admin token: also inactive with `?include_inactive=true`, plus `is_active, sort_order, providers_count`. |
| POST | `/areas` | admin | `{ slug, name_ar, name_en, city?, sort_order? }` |
| PUT | `/areas/:id` | admin | any of `name_ar, name_en, city, sort_order, is_active` |

The slugs match the patient site's `lib/amman-districts.ts` keys (abdoun, khalda, ...).

---

## 3. Catalog

There is one catalog: **services** (each with a kind) and **packages** (fixed-price bundles of services).
The old separate lab catalog (`/lab`, `/lab/panels`, `/lab/lab-packages`, `/lab/packages`, reference ranges,
ordinal scales) is gone: lab tests and lab panels are now services with `service_kind: "LAB"`, and lab packages and
comprehensive packages are both plain packages. Existing ids were kept.

Services — `/services`, `/services/:id`, `/services/categories` (public reads; admin CRUD as before):
- `service_kind`: `MEDICAL | NURSING | RADIOLOGY | LAB` (create/update accept it; list filter `?service_kind=`).
- Non-admins only ever see active items. Prices accept 3 decimals.

Packages — `/packages`:
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/packages?page&limit&search&category_id&is_active&is_vip_exclusive` | public | `{ data: [Package], pagination }` (non-admins: active only) |
| GET | `/packages/:id` | public | `Package` |
| POST | `/packages` | admin | `{ name, name_ar?, name_en?, description?, description_ar?, description_en?, total_cost, category_id?, is_vip_exclusive?, service_ids: uuid[] (ordered, ≥1) }` |
| PUT | `/packages/:id` | admin | any of the fields above + `is_active` |
| PUT | `/packages/:id/image` | admin | multipart `file` |
| DELETE | `/packages/:id` | admin | deactivates (ordered packages must stay readable) |

`Package = { id, name, name_ar, name_en, description, description_ar, description_en, total_cost, category_id, category_name,
is_vip_exclusive, is_active, times_ordered, image_url, services: [{ id, name, name_ar, name_en, price, service_kind, is_active }],
services_count, items_total, savings, created_at, updated_at }` — `savings = items_total − total_cost` (string, 3 decimals).

Orderable item types:

| `type` | ids from | price field |
|---|---|---|
| `SERVICE` | `/services` (any kind, lab tests included) | `price` |
| `PACKAGE` | `/packages` | `total_cost` |

Who can perform each kind (candidate ranking, best first): MEDICAL → DOCTOR; NURSING → NURSE, DOCTOR;
RADIOLOGY → RADIOLOGY_TECH, DOCTOR; LAB → LAB_TECH, NURSE, DOCTOR; PACKAGE → DOCTOR.

---

## 4. Ordering (cases)

A **case** is one order. It has **line items** (`services[]`, table `case_services`), each assigned to one provider.

Every case has `reference_number`: six digits (100000-999999), unique, never reused. Show it as `#123456`
wherever an order is named; patients write it in the CliQ transfer note so payments can be matched.
Admin search (`GET /cases?search=`) matches it with or without `#`.

Every case also says who the care is for: `recipient_gender` (`MALE` | `FEMALE`) and
`recipient_age_group` (`CHILD` = under 18 | `ADULT`). Both are `null` on orders placed before 2026-11-21.

### Status machine
Line item (`services[].status`):
`PENDING` (waiting for admin) → `ASSIGNED` (offered to a provider) → `ACCEPTED` (provider accepted) → `IN_PROGRESS` → `COMPLETED`;
`CANCELLED` (admin) at any point before completion. Provider **reject** returns the item to `PENDING` with no provider.

Case (`case.status`) is derived automatically from its items:
`PENDING` (nothing assigned) → `ACCEPTED` (some assigned/accepted) → `IN_PROGRESS` (work started) → `COMPLETED` (all active items done)
→ `CLOSED` (admin reviewed; invoice + report released). `CANCELLED` when cancelled or when every item is cancelled.

### Create
`POST /cases` (patient token) or `POST /cases/public` (guest; a patient token is honoured too):
```json
{
  "area_id": "uuid",                       // required, from GET /areas
  "address": "street, building, floor",    // required for guests; patients default to profile address
  "lat": 31.95, "lng": 35.91,              // optional: the point the visitor shared (both or neither); stored as
                                           // location_lat / location_lng and returned with the case
  "scheduled_for": "2026-11-01T09:00:00+03:00",  // optional, future
  "notes": "optional",
  "items": [ { "type": "SERVICE", "id": "uuid", "notes": "optional" } ],   // 1..10, unique type+id
  "recipient_gender": "MALE | FEMALE",     // who the care is for; optional in the API, always sent by the patient site
  "recipient_age_group": "CHILD | ADULT",  // CHILD = under 18
  "guest_name": "only /public", "guest_phone": "only /public"
}
```
Never send prices: they are computed on the server (VIP discount applied automatically).
Errors: `INVALID_AREA`, `ADDRESS_REQUIRED`, `ITEM_NOT_FOUND`, `ITEM_INACTIVE`, `VIP_ONLY` (403), `VALIDATION_ERROR`.
Response 201:
- patient: `{ data: <CaseView> }`
- guest: `{ data: { tracking_token, case: <TrackingView> } }` — show the token/link once, it is not retrievable later.
  Build the link as `/{locale}/track/{tracking_token}`.

### Guest tracking & claiming
- `GET /cases/track/:token` (public) → `{ data: TrackingView }`
  `TrackingView = { id, reference ("#123456"), reference_number, recipient_gender, recipient_age_group,
  status, created_at, scheduled_for, area_name_ar, area_name_en, cancel_reason,
  services: [{ id, item_type, item_name, service_kind, status, provider_name (first name), bundle_price }],
  appointments: [{ case_service_id, scheduled_at, type }], invoice: { final_amount, payment_status } | null }`
- `POST /cases/claim` (patient) `{ tracking_token }` → `{ data: CaseView }`. Attaches the guest order to the account (token is consumed).

### Read
- `GET /cases?page&limit(≤100)&status=A,B&service_status&patient_id&area_id&unassigned=true&search&from&to`
  → `{ data: { cases: [...], total, page, limit } }`.
  Row: `id, reference_number, recipient_gender, recipient_age_group,
  status, patient_id, area_id, area_name_ar, area_name_en, scheduled_for, created_at, updated_at,
  lead_provider_id, lead_provider_name, cancel_reason, is_guest, patient_name, patient_phone (not for patients),
  services_count, item_names[], pending_assignment_count, final_amount, total_paid, remaining_amount, payment_status, is_patient_visible`.
  Providers: no money fields, plus `my_services: [{ id, item_name, status }]`; `service_status` filters on their own items.
  Patients: only their cases; `total_paid/remaining_amount` are null until the invoice is released.
- `GET /cases/:id` → `{ data: CaseView }` (404 for cases you cannot access).

`CaseView`:
```
{
  case: { id, reference_number, recipient_gender, recipient_age_group,
          patient_id, is_guest, guest_name, guest_phone, guest_address, area_id, area_name_ar, area_name_en, address,
          scheduled_for, status, notes, lead_provider_id, lead_provider_name, cancelled_at, cancelled_by_role, cancel_reason,
          closed_at, admin_close_notes, created_at, updated_at,
          patient_name, patient_phone, patient_secondary_phone, patient_email, patient_dob, patient_gender,
          patient_allergies, patient_height, patient_weight },
  services: [{ id, case_id, item_type (SERVICE|PACKAGE), item_name, service_kind (MEDICAL|NURSING|RADIOLOGY|LAB|PACKAGE),
               service_id, package_id,
               status, original_price, bundle_price, provider_id, provider_name, provider_phone, provider_type,
               provider_avatar_url, provider_rating_avg, provider_rating_count, my_rating, my_rating_comment,
               chat_room_id, assigned_at, accepted_at, started_at, completed_at, cancelled_at, created_at,
               notes (admin/provider only),
               actions: { can_accept, can_reject, can_start, can_complete, can_upload, can_assign, can_cancel, can_rate } }],
  appointments: [{ id, case_service_id, service_name, provider_id, scheduled_at, type (INITIAL|FOLLOW_UP), notes, created_at }],
  provider_files: [{ id, case_service_id, service_name, provider_name, file_type (PDF|IMAGE), is_sick_leave,
                     original_name, mime_type, size_bytes, uploaded_by, created_at, download_path }],
  invoice: full invoice row | { is_patient_visible:false, original_amount, final_amount, payment_status } (patient before close) | null (non-lead provider),
  case_actions: { can_cancel, can_close, can_add_appointment },
  lifecycle: [{ id, case_service_id, actor_role, event_type, notes, created_at }]   // admin only
}
```
Use `actions` / `case_actions` to show or hide buttons instead of re-implementing the rules.
Providers who are not the lead only see their own line items. Patients see `provider_files` only after `CLOSED`.

### Admin
| Method | Path | Body |
|---|---|---|
| GET | `/cases/:id/services/:serviceId/candidates?include_all=false` | → `{ data: { service_kind, allowed_provider_types, area_id, recipient_gender, recipient_age_group, providers: [{ id, full_name, phone, type, avatar_url, is_available, gender, serves_children, serves_adults, type_match, gender_match, age_match, covers_area, open_jobs, average_rating, total_ratings }] } }` ranked best first: type, then gender, then age group, then area, availability, load, rating. `gender_match` / `age_match` are true when the order does not say. Ranking only: any provider can still be assigned. |
| POST | `/cases/:id/assign-team` | `{ assignments: [{ case_service_id, provider_id }], lead_provider_id?: uuid\|null }` → `{ data: CaseView }`. Reassigning is allowed until the item is started. |
| POST | `/cases/:id/appointments` | `{ case_service_id, scheduled_at, type?, notes? }` |
| POST | `/cases/:id/services/:serviceId/cancel` | `{ reason? }` → CaseView. 409 `REFUND_REQUIRED` if paid more than the new total. |
| POST | `/cases/:id/cancel` | `{ reason? }` (patient: only before work starts; admin: when nothing started) |
| POST | `/cases/:id/close` | `{ notes? }` — only from `COMPLETED` |

### Provider
`PUT /cases/:id/services/:serviceId/accept|start|complete` (no body) → `{ data: CaseView }`. Order is strict: accept (from ASSIGNED) → start (from ACCEPTED) → complete (from IN_PROGRESS).
`PUT /cases/:id/services/:serviceId/reject` `{ reason }` (required, 2–500 chars) → `{ data: { case_id, case_service_id, status: "PENDING" } }` (the provider loses access).
409 `INVALID_SERVICE_STATUS` on an illegal transition.

### Patient
`POST /cases/:id/services/:serviceId/rate` `{ rating: 1..5, comment? }` — once per completed item (409 `ALREADY_RATED`).

### Provider files (results, images, sick leave)
- `POST /cases/:id/services/:serviceId/files` multipart: `file` (PDF/JPEG/PNG/WEBP ≤ 20MB), `is_sick_leave` ("true"/"false"). Assigned provider, item `IN_PROGRESS` or `COMPLETED`.
- `GET /cases/:id/files/:fileId[?inline=true]` → file bytes. Fetch with the bearer token as a blob (`responseType: 'blob'`) and use `URL.createObjectURL`.
- `DELETE /cases/:id/files/:fileId` uploader (case open) or admin.

### Invoice
- `GET /cases/invoices?page&limit&payment_status&search` (admin) → `{ data: [invoice + case_status, patient_name, patient_phone], pagination }`
- `GET /cases/:id/invoice` → `{ invoice, payments, adjustments }` (patient after close; lead provider; admin)
- `GET /cases/:id/invoice/pdf` → PDF blob
- `POST /cases/:id/invoice/payments` admin `{ amount, method: CASH|CARD|INSURANCE|CLICK|OTHER, notes? }` → `{ payment, summary: { total_paid, remaining, payment_status, is_fully_paid } }`
- `DELETE /cases/:id/invoice/payments/:paymentId` admin
- `POST /cases/:id/invoice/adjustments` admin `{ amount, type: DISCOUNT|SURCHARGE, reason }`
- `PUT /cases/:id/invoice/finalize` admin (after this, no adjustments/payment deletions)

`payment_status`: `PENDING | PARTIAL | PAID | CANCELLED`. `final_amount = Σ active items + surcharges − discounts`.

### Medical report
- `POST /cases/:id/report/generate` admin (case `CLOSED`) → `{ data: Report }`
- `POST /cases/:id/sick-leave/generate` admin `{ file_id }` (a provider file with `is_sick_leave`)
- `GET /cases/:id/report` → `{ data: { id, case_id, status (DRAFT|PUBLISHED), has_pdf, has_sick_leave, published_at } }`
- `GET /cases/:id/report/download`, `GET /cases/:id/sick-leave/download` → PDF blob (patient: published + closed)

### Chat (patient ↔ assigned provider, per line item; guests have none)
- `GET /cases/chat/rooms?case_id=` → `{ data: [{ id, case_id, case_reference_number, case_service_id, service_name, service_status, case_status,
  patient_id, patient_name, provider_id, provider_name, provider_avatar_url, can_send, last_message_preview,
  last_message_file_name, last_message_sender_role, last_message_at, unread_count }] }`
- `GET /cases/:id/chat-rooms` → same rows for one case
- `GET /cases/chat/unread-count` → `{ unread_count }`
- `GET /cases/chat/rooms/:room_id/messages?limit&before` → `{ data: [Message], room }` (marks as read)
- `POST /cases/chat/rooms/:room_id/messages` multipart: `content?`, `file?` (image/pdf/video ≤ 25MB) → `{ data: Message }`
- `GET /cases/chat/rooms/:room_id/messages/:message_id/file` → blob

`Message = { id, room_id, sender_id, sender_role, content, has_file, file_name, file_mime, is_read, created_at }`
(no URL: download attachments through the file endpoint).

---

## 5. Patients / providers

Patients:
- `GET /patients` (admin) `?page&limit&search`, `GET /patients/combined` (admin, patients + guest contacts)
- `GET /patients/:id` (admin, self, or a provider who serves them) → `{ patient, history? (staff), history_total?, recent_cases? (admin/self), total_cases? }`
- `GET|POST /patients/:id/history` (admin or a provider serving them; POST needs an open case)
- `PUT /patients/:id/medical` (admin, self, provider with an open case) · `PUT /patients/:id/profile` (admin or self; accepts `area_id`)
- `PUT /patients/:id/avatar` multipart `file` · `PUT /patients/:id/vip` (admin) · `DELETE /patients/:id` (admin, soft delete)

Providers:
- `POST /providers` admin `{ full_name, email, password, phone?, type: DOCTOR|NURSE|LAB_TECH|RADIOLOGY_TECH, area_ids?: uuid[], gender?: MALE|FEMALE|null, serves_children?: boolean (default true), serves_adults?: boolean (default true) }`
- `GET /providers` admin `?page&limit&search&type&is_active&is_available&area_id`
- `GET /providers/me` provider · `PUT /providers/me/availability` `{ is_available, area_id?, lat?, lng? }` (online/offline toggle; going
  online may carry where the provider is working: `area_id` must be one of his coverage areas, else 400 `AREA_NOT_COVERED`;
  `lat`/`lng` together or not at all; `is_available` alone still works and leaves the place as it is; going offline keeps it)
- `PUT /providers/me/location` provider `{ area_id, lat?, lng? }` — change the place while online (`lat`/`lng` null or left out = no point)
- `PUT /providers/me/areas` provider `{ area_ids: uuid[] }` — the provider edits his own coverage: active areas only (400
  `INVALID_AREA`), at least one, effective at once; an area that leaves the coverage (here or by an admin) clears the place
- `GET /providers/:id` / `PUT /providers/:id` — admin: `full_name, phone, type, is_active, is_available, area_ids, gender, serves_children, serves_adults`; self: `full_name, phone, is_available` only (403 otherwise)
- `PUT /providers/:id/password` admin `{ password }` (the usual password rule, else 400) → `{ message }`. Gives the provider a new
  password: his sessions end (as after change-password) and the failed-login counters of his email are forgotten, so the new
  password works at once. A disabled account stays disabled. 404 `PROVIDER_NOT_FOUND` for an unknown or deleted provider.
- `PUT /providers/:id/avatar` multipart `file` · `DELETE /providers/:id` admin (409 `PROVIDER_HAS_OPEN_JOBS`)
- `GET /providers/:id/ratings?page&limit` (admin or self) → `{ summary: { total_ratings, average_rating }, data: [{ rating, comment, service_name, patient_name, created_at, case_id, case_reference_number }], pagination }`

Provider object: `{ id, full_name, email, phone, type, is_active, is_available, avatar_url, gender, serves_children, serves_adults, areas: [{ id, slug, name_ar, name_en }], current_area: { id, slug, name_ar, name_en } | null, current_lat, current_lng, current_place_at, open_jobs, average_rating, total_ratings, created_at }`.
`current_area` / `current_lat` / `current_lng` = where the provider last said he is working (R-018): information only, case assignment does not use it.
`is_active` = account enabled by admin (login); `is_available` = provider is online and accepting jobs.

Hiring system feed (R-016), read only, not for the frontends:
- `GET /integrations/hiring/online-providers[?include=offline]` with `Authorization: Bearer <HIRING_SYNC_TOKEN>` (its own fixed key of at
  least 32 characters; unset, short or wrong = 401 `NO_TOKEN`; an admin token is not accepted)
  → `{ data: [{ id, full_name, phone, type, is_available, online, connected, last_seen_at, areas: [{ slug, name_ar, name_en }], current_area: { slug, name_ar, name_en } | null, location: { lat, lng, at } | null, place_at }], generated_at, grace_seconds }`.
  With `include=offline` every enabled provider is listed (`online: false` for the rest), so the last place of someone who left is still known.
- `GET /integrations/hiring/cases[?days=14]` (same key; `days` 1-90) → `{ data: [{ id, reference_number, status, created_at, updated_at, scheduled_for, closed_at, cancelled_at, is_guest, patient_name, patient_phone, address, location: { lat, lng } | null, area: { slug, name_ar, name_en } | null, lead_provider: { id, full_name } | null, services: [{ id, name, status, provider: { id, full_name, phone } | null }] }], generated_at, days, limit }`:
  every case that is not `CLOSED`/`CANCELLED`, plus those changed in the last `days`, newest first, at most 2000. Patient contact details are included on the owner's request. `location` is the point the patient shared when ordering (R-019), null when he shared none.
  Lists enabled providers whose app has a live socket now (`connected: true`, `last_seen_at` = now) or had one within
  `grace_seconds` (120; the socket is reopened each time the access token expires). `last_seen_at` is stamped on
  `service_providers` when a provider's socket connects and when it disconnects. `Cache-Control: no-store`.

---

## 6. Notifications & reports

- `GET /notifications?page&limit&unread_only` → `{ data, pagination, unread_count }`; `PUT /notifications/read-all`; `PUT /notifications/:id/read`; `DELETE /notifications/:id`.
  Notification `type`: `CASE_CREATED, CASE_ASSIGNED, CASE_UPDATED, CASE_COMPLETED, CASE_CANCELLED, CASE_CLOSED, APPOINTMENT_SCHEDULED, SERVICE_RATED, PAYMENT_RECEIVED, PAYMENT_PARTIAL, INVOICE_PAID, VIP_GRANTED, REPORT_PUBLISHED, CONTACT_MESSAGE, EARNINGS_PAID, ID_CHECK_HELP`; `data.case_id` links to the case.
- `GET /reports/cases/financial?period=daily|monthly|yearly&year&month&from=YYYY-MM-DD&to=YYYY-MM-DD` (admin) →
  `{ period, summary: { total_invoices, paid_invoices, partial_invoices, pending_invoices, cancelled_invoices, gross_revenue, net_revenue, pending_revenue, total_discounts, collected_revenue, payments_count }, cases: {...counts by status}, payment_methods, top_services: [{ service_name, item_type, service_kind, count, revenue }], daily_breakdown: [{ date, cases, revenue, collected }], case_register: [{ case_id, case_reference_number, case_service_id, invoice_id, provider_id, provider_name, patient_name, service_name, item_type, service_kind, amount, service_status, payment_status, ... }] }`.
  Dates are Amman local days; `collected_revenue` counts payments received in the window.

---

## 6a. Settings, CliQ and provider earnings

Settings — `/settings`:
- `GET /settings/public` → `{ data: { cliq: { alias, beneficiary_name, bank_name, note } | null } }` (null while CliQ is off or has no alias).
- `GET /settings` (admin) → `{ data: { "payments.cliq": {...}, "earnings.default_share": {...} } }`
- `PUT /settings/payments.cliq` (admin) `{ enabled, alias, beneficiary_name, bank_name?, note? }` (alias required while enabled)
- `PUT /settings/earnings.default_share` (admin) `{ type: PERCENT|FIXED, value }` (PERCENT ≤ 100)

Provider share on the catalog: services and packages accept `provider_share_type: PERCENT|FIXED|null` and
`provider_share_value` (set or clear both together; null = default share). Only admins ever receive these two fields.
The base is the line price the patient pays (`bundle_price`, after VIP discount); a FIXED share is capped at it.

Earnings are locked when the provider completes a line and never change with later catalog edits.
Case views add `services[].provider_earning` (admin, every line) and `services[].my_earning` (provider, own lines):
`{ amount, locked, status: PENDING|PAID|null, share_type, share_value, share_source: ITEM|DEFAULT }` (estimate while `locked` is false).
The provider case list adds `my_services[].my_earning` and `my_earning_total`.

`/earnings`:
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/earnings/me?status&from&to&page&limit` | provider | `{ data: [Earning], summary: { pending_total, pending_count, paid_total, lifetime_total, jobs_count }, payouts, pagination }` |
| GET | `/earnings?provider_id&status&from&to&page&limit` | admin | `{ data, summary, pagination }` |
| GET | `/earnings/balances` | admin | `[{ provider_id, full_name, type, pending_total, pending_count, paid_total, jobs_count, last_payout_at }]` |
| GET | `/earnings/payouts?provider_id` | admin | payouts with `earnings_count` |
| POST | `/earnings/payouts` | admin | `{ provider_id, earning_ids?: uuid[] (default: all pending), method: CASH|BANK_TRANSFER|CLICK|OTHER, reference?, notes? }` |
| PATCH | `/earnings/:id` | admin | `{ amount, reason }`, pending only; `calculated_amount` keeps the original value |

Earning: `{ id, provider_id, provider_name, case_id, case_service_id, item_name, base_amount, share_type, share_value,
share_source, amount, calculated_amount, adjustment_reason, adjusted_at, status, payout_id, paid_at, created_at, patient_name, area_name_ar, area_name_en }`.
A payout notifies the provider (`EARNINGS_PAID`) and emits `earnings:updated` to them.

---

## 6b. Lab partner, insurance, provider additions, expenses, verification (2026-11-21)

### Catalog: groups, order, most-requested
- `GET /services/categories?service_kind=LAB&is_specialized=false&page&limit` (public) → `{ data: [{ id, name, name_ar, name_en,
  description_ar, description_en, slug, service_kind, sort_order, is_specialized, active_count }], pagination }`, ordered by `sort_order`.
  Lab groups have slugs `lab-blood`, `lab-diabetes`, `lab-kidney`, ... `lab-genetic_specialized` (is_specialized) and
  `lab-drugs_toxicology` (is_specialized). Specialised groups belong behind a separate "more specialised tests" entry.
- `GET /services?service_kind=LAB&category_id=&is_popular=true&search=&page&limit` (public) — `limit` default 10; never load a whole
  group at once. Rows now include `sort_order, is_popular, requires_fasting, source_name, category_name_ar, category_name_en`.
  Search matches `name`, `name_ar`, `name_en`, `description`. Ordered by `sort_order` (admin order).
  System items (the home-visit fee, the insurance placeholder) never appear in lists, counts, or `GET /services/:id` (404).
- Admin: `PUT /services/reorder { ids: [uuid…] }` and `PUT /services/categories/reorder { ids }` → `{ data: { updated } }`;
  `sort_order` = position (1-based) of each id. Send the whole visible list in its new order.
- Admin create/update service also accepts `is_popular`, `requires_fasting`. Categories accept `name_ar, name_en, description_ar,
  description_en, service_kind, is_specialized` (create/update; `name` is still required by the category schema).

### Partner accounts and the lab home-visit fee (settings)
- `PUT /settings/routing.partners { lab_provider_id: uuid|null, radiology_provider_id: uuid|null }` (admin). The provider must be
  active and of a suitable type (lab: LAB_TECH, NURSE, DOCTOR; radiology: RADIOLOGY_TECH, DOCTOR) else 400 `INVALID_PARTNER`.
  When set, every new LAB / RADIOLOGY line goes straight to that account (status ASSIGNED, provider notified).
- `PUT /settings/lab.home_visit_fee { amount }` (admin, default 5). Added once to any order that contains lab tests (and every
  insurance order), never discounted, assigned to the lab, paid in full to the lab. Cancelled automatically with the last lab test.
- `GET /settings/public` now → `{ data: { cliq, lab_home_visit_fee: number, verification: { require_id, require_phone } } }`.
- Line items now carry `service_system_key`: `'lab_home_visit'` (the fee line), `'lab_insurance_tests'` (insurance placeholder) or null.

### Lab results
- Files a provider uploads on a LAB line are visible to the patient (in `provider_files` and via `GET /cases/:id/files/:fileId`) as
  soon as they are uploaded. Other files keep the old rule (after the case is CLOSED).

### Insurance lab requests
- `POST /cases/insurance` (patient, multipart): `file` (insurance card, jpg/png/webp/pdf ≤20 MB) + `area_id`, `address?`,
  `scheduled_for?`, `notes?`, `recipient_gender` (required), `recipient_age_group` (required). No items. → 201 `{ data: CaseView }`.
  Verification rules apply (403 `VERIFICATION_REQUIRED`).
- CaseView of an insurance order: `case.is_insurance = true` and `insurance`:
  - patient: `{ status: SUBMITTED|QUOTED|APPROVED|DECLINED|CANCELLED, tests_description, patient_amount, home_visit_fee,
    amount_to_pay (patient_amount + fee, null until quoted), quote_notes, quoted_at, decided_at, card_file_name, created_at }`
  - provider/admin also: `card_download_path` (`/cases/:id/insurance/card`), `lab_owes_amount`, `receivable_status`
    (PENDING|RECEIVED|WAIVED), `receivable_updated_at`; admin also `receivable_notes`.
- `case_actions` adds `can_quote_insurance` (the lab on the order, status SUBMITTED/QUOTED) and `can_decide_insurance` (patient,
  status QUOTED).
- `PUT /cases/:id/insurance/quote` (the provider assigned to the insurance line) `{ tests_description, patient_amount, lab_owes_amount,
  notes? }` → `{ data: CaseView }`. Re-quoting is allowed until the patient approves. The lab cannot START work before approval
  (409 `INSURANCE_NOT_APPROVED`).
- `POST /cases/:id/insurance/approve` (patient) / `POST /cases/:id/insurance/decline { reason? }` (patient; cancels the order).
- `GET /cases/:id/insurance/card` — the card file (admin, the patient, providers on the order).
- `GET /cases/insurance/requests?status&receivable_status&provider_id&page&limit` (admin) → `{ data: [{ case_id, reference_number,
  case_status, status, tests_description, patient_amount, lab_owes_amount, receivable_status, receivable_updated_at,
  receivable_notes, quoted_at, decided_at, created_at, patient_name, lab_provider_id, lab_provider_name, final_amount,
  total_paid, payment_status }], summary: { receivable_pending, receivable_received }, pagination }`.
- `PATCH /cases/:id/insurance/receivable { status: PENDING|RECEIVED|WAIVED, notes? }` (admin).
- Money: the patient pays Curevie (CliQ, as usual) their amount + the fee; the lab earns that (PENDING earning, paid only by an
  admin payout). `lab_owes_amount` is what the lab pays Curevie after the insurer pays the lab.

### Providers add services to their order
- `POST /cases/:id/services` (a provider with an active line on the order) `{ items: [{ type, id, notes? }], notes? }` → 201
  `{ data: CaseView }`. Items of the provider's own kind (DOCTOR→MEDICAL, NURSE→NURSING, LAB_TECH→LAB, RADIOLOGY_TECH→RADIOLOGY)
  are assigned to them (ACCEPTED); LAB/RADIOLOGY items go to the partner when set; everything else waits for the admin (PENDING).
  No patient approval; the invoice is updated; patient and admins are notified. `case_actions.can_add_services` tells the app.

### Provider expenses (reimbursed by Curevie, never billed to or shown to the patient)
- `POST /cases/:id/expenses` (provider on the order, multipart): `file` (receipt image/PDF), `amount`, `description` → 201
  `{ data: Expense }`. `case_actions.can_add_expense`.
- `GET /cases/:id/expenses` (admin: all; provider: own) → `{ data: [Expense], summary }`. CaseView also has `expenses` for
  admin (all) and provider (own); patients never.
- `Expense = { id, case_id, case_reference_number, provider_id, provider_name, amount, description, receipt_file_name,
  receipt_mime, status: PENDING|APPROVED|REJECTED|PAID, review_reason, reviewed_at, reviewed_by_name, payout_id, paid_at,
  created_at, patient_name, receipt_path }`.
- `GET /earnings/expenses?status&provider_id&page&limit` (admin), `GET /earnings/expenses/me` (provider) →
  `{ data, summary: { awaiting_review_total, awaiting_review_count, approved_unpaid_total, paid_total }, pagination }`.
- `PATCH /earnings/expenses/:id { action: approve|reject, reason? (required to reject) }` (admin; only PENDING, else 409).
- `GET /earnings/expenses/:id/receipt` (admin, or the provider who sent it).
- Payouts: `POST /earnings/payouts` also accepts `expense_ids`. With no ids it pays every PENDING earning AND every APPROVED expense.
  Response adds `expenses_count`. `GET /earnings/balances` rows add `expenses_pending_total`, `expenses_pending_count`,
  `expenses_awaiting_review`, `owed_total` (= pending_total + expenses_pending_total). Payout rows add `expenses_count`.

### Identity document, phone verification, messages
- Setting `verification { require_id, require_phone }` (admin `PUT /settings/verification`; `require_phone: true` is refused while no
  WhatsApp/SMS provider is configured). Defaults: ID required, phone off.
- Registered patients verify once: `POST /verification/id-document` (patient, multipart `file`) → 201 `{ data: { uploaded_at } }`;
  phone: `POST /verification/phone/request { phone }` then `POST /verification/phone/confirm { phone, code }` with the profile
  phone → `account_verified: true`. `GET /verification/status` (patient) → `{ data: { require_id, require_phone, phone,
  phone_verified, id_document_uploaded, id_document_uploaded_at } }`.
- Guests verify on every order: `POST /verification/id-document` (no token) → `{ data: { id_document_token, expires_at } }`;
  `POST /verification/phone/request { phone }` → `{ data: { expires_in, channel, dev_code? } }` (`dev_code` only outside production
  when no provider is configured); `POST /verification/phone/confirm { phone, code }` → `{ data: { verification_token, expires_in,
  account_verified } }`. Then `POST /cases/public` with `id_document_token` and `phone_verification_token`.
- Errors: 403 `VERIFICATION_REQUIRED` with `details: { missing: ['id_document' | 'phone', ...] }`; `INVALID_PHONE` (Jordanian mobile
  only, e.g. 07XXXXXXXX), `TOO_MANY_CODES` (429, 3 per 10 min), `CODE_EXPIRED`, `INVALID_CODE`, `TOO_MANY_ATTEMPTS` (429),
  `CODE_NOT_SENT` (502), `ID_DOCUMENT_EXPIRED` (an uploaded guest ID serves one order, 24 h).
- After every order the patient/guest gets the second message: order number + link (guest: `/ar/track/{token}`; patient:
  `/ar/requests/{id}`). Channel: WhatsApp, else SMS, else logged only.
- Admin CaseView has `identity: { phone_verified, id_document_path | null, messages_path }`; open the ID with
  `GET /verification/id-documents/patients/:id` or `/verification/id-documents/cases/:id`; messages via
  `GET /verification/cases/:id/messages` → `[{ id, kind: PHONE_CODE|ORDER_TRACKING, channel: WHATSAPP|SMS|LOG, recipient, status:
  SENT|FAILED|LOGGED, error, created_at }]`.

### Order numbers in more places
- `GET /cases/invoices` rows: `case_reference_number` (search matches it); earnings rows: `case_reference_number`;
  patient detail `recent_cases[].reference_number`; socket `case:created` payload: `{ case_id, reference_number, at }`.

---

## 6c. WhatsApp channels (admin) (2026-12-04)

Two channels can send the patient messages (phone code; "we received your order" with the order number and
tracking link):
- `QR` — the company number linked by scanning a QR code from the admin (WhatsApp → Linked devices). Plain text.
- `OFFICIAL` — the official WhatsApp (Meta) account; uses Meta-approved templates.
The admin picks the primary one; if it fails the other one tries, then SMS (if configured), else the message
is only recorded (`LOG`). Every attempt is in the message log. In visible UI text, call them "ربط بالـ QR" and
"واتساب الرسمي (Meta)" — never "API".

All routes: admin only, under `/whatsapp`.
- `GET /whatsapp/status` → `{ data: Status }` where
  `Status = { primary: 'QR'|'OFFICIAL', can_deliver: boolean, sms_configured: boolean,
    qr: { status: DISCONNECTED|CONNECTING|QR|CONNECTED|ERROR, qr_data_url: string|null (PNG data URL, only while
          status = QR), qr_expires_in: seconds|null, phone_number, account_name,
          last_error: null|QR_EXPIRED|LOGGED_OUT|CONNECTION_REPLACED|SESSION_REJECTED|CONNECTION_UNSTABLE },
    official: { status: DISCONNECTED|CONNECTED|ERROR, phone_number, account_name, phone_number_id, waba_id,
          has_token, template_code, template_order, language, from_environment, last_error } }`.
  While linking, poll this every 2 s; show `qr_data_url` as an image with the countdown `qr_expires_in`.
  A new QR replaces the old one every ~20 s (first one lasts 60 s); after ~2 minutes without a scan linking
  stops with `last_error = QR_EXPIRED` (offer "show a new code").
- `POST /whatsapp/qr/connect { fresh?: boolean }` → `{ data: Status }` (waits up to ~8 s for the first QR).
  `fresh: true` forgets the saved login first (use it to link a different number).
- `POST /whatsapp/qr/disconnect` → `{ data: Status }` (unlinks on WhatsApp too).
- `PUT /whatsapp/official { phone_number_id, access_token?, waba_id?, template_code?, template_order?, language? }`
  → `{ data: Status }`. The details are checked with Meta before saving; 400 `OFFICIAL_REJECTED` (message says
  why) or `TOKEN_REQUIRED` (first save). The token is never returned (`has_token`); leave it empty to keep it.
- `DELETE /whatsapp/official` → `{ data: Status }`.
- `PUT /whatsapp/primary { provider: QR|OFFICIAL }` → `{ data: Status }`.
- `POST /whatsapp/test { phone, provider? }` → `{ data: { channel, provider, status } }`. With `provider` the
  test uses only that channel and fails with 502 `TEST_NOT_SENT` when it cannot send.
- `GET /whatsapp/messages?page&limit&status&kind&provider` → `{ data: [{ id, kind: PHONE_CODE|ORDER_TRACKING,
  channel: WHATSAPP|SMS|LOG, provider: QR|OFFICIAL|null, recipient, status: SENT|DELIVERED|READ|FAILED|LOGGED,
  error, created_at, status_updated_at, case_id, case_reference_number }], pagination }`. Codes are never stored.
  Filters: `status`, `kind`, `provider` = QR | OFFICIAL | LOG (LOG = messages that were only recorded).
- Phone verification can be required (`PUT /settings/verification { require_phone: true }`) only while
  `can_deliver` is true; otherwise 400 `VALIDATION_ERROR` ("Configure WhatsApp or SMS before requiring phone
  verification...").

---

## 6d. Automatic ID check, "contact the admin", admin alerts, push notifications (2026-12-04)

### ID check (patients and guests)
- `POST /verification/id-document` multipart `file` (photo only: JPEG/PNG/WebP, else 400 `ID_PHOTO_REQUIRED`; guests may add
  `full_name`). The photo's machine-readable lines (back of the Jordanian ID card, or the passport photo page) are read and
  checked. Response 201 `{ data: { uploaded_at | id_document_token + expires_at, id_check: IdCheck } }` where
  `IdCheck = { id, status, reasons: Reason[], contact_requested: boolean,
               document: { document_type: ID_CARD|PASSPORT, given_names, surname, expiry_date } | null }`.
  - `status`: `VERIFIED` (accepted) | `FAILED` (not accepted: retake the photo or contact the admin) | `UNCHECKED` (the reader
    was unavailable; accepted, the admin can look) | `APPROVED` (accepted by an admin after failing).
  - `Reason`: `NOT_AN_ID` (lines not found/unreadable), `INVALID_DOCUMENT` (numbers do not add up), `EXPIRED`,
    `BIRTH_DATE_MISMATCH`, `SEX_MISMATCH` (patients: compared with the account when filled in), `NAME_MISMATCH` (only when the
    name was typed in Latin letters), `UNDERAGE` (guests must be 18+).
  - The photo is stored even when the check fails (the admin may need it).
- `GET /verification/status` (patient) adds `id_document_accepted: boolean` and `id_check: IdCheck | null`.
  Ordering with `require_id` needs `id_document_accepted` (uploads made before checks existed count as accepted).
- Guest order with a FAILED upload while the ID is required → 403 `VERIFICATION_REQUIRED`,
  `details: { missing: ['id_document'], id_check: 'FAILED' }`.
- `POST /verification/id-check/contact` (patient token, or guest) body `{ note? }` for patients;
  `{ id_document_token, name, phone, note? }` for guests (else 400 `VALIDATION_ERROR`). Only for a FAILED check (else 409
  `ID_CHECK_NOT_FAILED`; none → 404 `ID_CHECK_NOT_FOUND`). → 201 `{ data: { sent: true, already_sent: false } }`, or 200
  `{ data: { sent: false, already_sent: true } }` on a repeat. Effects: a contact message (`source: 'ID_CHECK'`), an admin
  notification `ID_CHECK_HELP` (bell + push) and a WhatsApp alert to the admin number (setting `admin.alerts`).

### Admin
- `GET /contact` rows add `source: FORM|ID_CHECK`, `id_check_id`, `id_check: AdminIdCheck | null`; `email` can be null.
  `AdminIdCheck = { id, status, reasons, contact_requested_at, reviewed_at, created_at, document_path, document_type,
  document_number, national_number (10 digits or null), surname, given_names, nationality, issuing_state, birth_date,
  expiry_date, sex }`.
- `GET {document_path}` = `GET /verification/id-checks/:id/document` → the photo (404 `NOT_FOUND` when the patient replaced it).
- `POST /verification/id-checks/:id/approve` → `{ data: AdminIdCheck }` (status APPROVED); 409 `ID_CHECK_NOT_FAILED` otherwise.
- Admin CaseView `identity.id_check: AdminIdCheck | null` (guest: the upload sent with the order; patient: their current ID).
- Setting `admin.alerts { whatsapp_phone }` (`PUT /settings/admin.alerts`, digits/+/spaces 7–20 or ''): the admin's own WhatsApp
  number for alerts. Message kind `ADMIN_ALERT` in the WhatsApp log (`kind` filter accepts it). Official account template:
  `curevie_admin_alert` (body `{{1}}` name, `{{2}}` phone).

### Push notifications (any signed-in user; used by the admin panel)
- `GET /notifications/push/key` → `{ data: { public_key: string | null } }` (null = push not set up on the server).
- `POST /notifications/push/subscriptions` body = `PushSubscription.toJSON()` (`{ endpoint (https), keys: { p256dh, auth } }`)
  → 201; 503 `PUSH_NOT_CONFIGURED` when the server has no keys.
- `DELETE /notifications/push/subscriptions { endpoint }` → 200.
- `POST /notifications/push/test` → `{ data: { sent } }`; 409 `PUSH_NO_DEVICE`; 503 `PUSH_NOT_CONFIGURED`.
- Every stored notification is also pushed to the recipient's devices. Push payload (JSON):
  `{ title, body, url, tag }`, `url` = panel path without language prefix: `/cases/:id`, `/contact` or `/notifications`.

---

## 6e. Voice assistant settings (admin) (2026-12-19, R-013 phase 1b)

All routes are admin-only, under `/api/v1/assistant`. Provider keys are write-only: no response ever carries a key,
only `hint` (last 4 characters). Key fields are named `api_token` so the request sanitizer keeps them byte-exact.

- `GET /assistant/admin` -> `{ data: Overview }`
  `Overview = { config, keys: Key[6], readiness: { ready, missing: Missing[] }, spend, catalog }`.
  - `config` (app_settings `assistant.config`, merged over defaults): `enabled` (kill switch),
    `stt { mode: soniox|elevenlabs|soniox+elevenlabs, soniox_model, elevenlabs_model }`,
    `llm { primary: {provider: ANTHROPIC|OPENAI|GOOGLE, model}, fallback: {...} | null }`,
    `tts { model, fallback_model|null, voice_id, voice_name, speed 0.7-1.2, stability 0-1 }`,
    `persona { name, tone: warm|simple|formal, greeting, instructions }`,
    `limits { daily_usd, monthly_usd, max_minutes_per_session, max_concurrent, sessions_per_ip_per_hour }`.
  - `Key = { provider: SONIOX|ELEVENLABS|ANTHROPIC|OPENAI|GOOGLE|LIVEKIT, configured, hint?, status?: UNTESTED|OK|FAILED,
    models?: {model_id: boolean}, last_tested_at?, last_error? ("REASON: short text"), url?, api_key? (LIVEKIT), updated_at? }`.
  - `Missing = { item: KEY_MISSING|KEY_NOT_TESTED|KEY_FAILED|MODEL_UNAVAILABLE|VOICE_MISSING|BUDGET_ZERO, provider?, model? }`.
  - `spend = { today_usd, month_usd, active_sessions, daily_cap_usd, monthly_cap_usd }` (days and months in Asia/Amman).
  - `catalog = { providers, llm_providers, llm_models, stt_models, tts_models: {provider,id,label}[], stt_modes, tones }`.
- `PUT /assistant/admin/config` body = the whole `config` -> `{ data: Overview }`. Fallback must differ from primary,
  `daily_usd <= monthly_usd`, `voice_id` matches `^[A-Za-z0-9]{10,40}$` or is empty.
  `enabled: true` while not ready -> 400 `ASSISTANT_NOT_READY`, `details.missing: Missing[]`.
- `PUT /assistant/admin/keys/:provider` body `{ api_token, api_key?, url? }` (LIVEKIT needs `api_key` and a `wss://`/`https://`
  `url`). The key is tested with the provider first; refused -> 400 `KEY_TEST_FAILED`,
  `details: { reason: INVALID_KEY|UNREACHABLE|PROVIDER_ERROR|MODEL_MISSING, detail, models }`, nothing saved.
  OK -> `{ data: Overview & { saved: Key, voice: {id, found, name?} | null } }` (ElevenLabs reports the chosen voice).
- `POST /assistant/admin/keys/:provider/test` -> `{ data: Overview & { test: { ok, reason|null, voice|null } } }`.
  No key -> 404 `KEY_NOT_FOUND`; a key the server can no longer decrypt -> `reason: KEY_UNREADABLE`.
- `DELETE /assistant/admin/keys/:provider` -> `{ data: Overview & { switched_off: boolean } }`; the assistant is switched
  off when the current settings needed that provider. No key -> 404 `KEY_NOT_FOUND`.
- `GET /assistant/admin/sessions?page&limit` -> `{ data: Session[], pagination }`,
  `Session = { id, status: ACTIVE|ENDED|FAILED, end_reason, page, providers, started_at, ended_at, duration_seconds,
  cost_usd, patient_id, patient_name, case_id, case_reference }`. Rows are written by the voice engine (phase 1c).
- Audit: `ASSISTANT_CONFIG_UPDATED`, `ASSISTANT_KEY_SAVED`, `ASSISTANT_KEY_TESTED`, `ASSISTANT_KEY_REMOVED` (never a key).

## 6f. Voice assistant calls (2026-12-19, R-013 phase 1c)

Audio runs on the self-hosted LiveKit (`wss://api.curevie.net`, see architecture/backend.md §16-17). Under `/api/v1/assistant`.

- `GET /assistant/status` (public) -> `{ data: { available, max_minutes } }`. `available` = switched on, every needed key
  tested OK, budget left, and LiveKit configured on the server. The patient site shows its voice button only then.
- `POST /assistant/sessions` (guest or patient token; guest rate limit; browsers from our own origins only, else 403
  `CORS_BLOCKED`) body `{ consent: true, page?, language?: ar|en, page_tools?: 0-9 }` -> 201 `{ data: { session_id, url, token, max_minutes } }`.
  `token` is a LiveKit join ticket for room `cv-<session_id>` (microphone only, valid 5 min; a session nobody joins is closed after 2 min) that also dispatches the
  agent `curevie-voice`. A signed-in patient's session (and order) belongs to the account.
  `page_tools` is the version of the page tools the page understands (patient site `lib/voice/page-tools.ts`): with 1+
  and a guest, the assistant fills the booking popup on the visitor's screen and the visitor sends the order; without
  it (or signed in) the assistant takes the order by voice.
  Errors: 400 without `consent: true`; 503 `ASSISTANT_UNAVAILABLE` (off, not ready, or the daily/monthly cap reached);
  503 `ASSISTANT_BUSY` (concurrent calls cap); 429 `TOO_MANY_SESSIONS` (calls per device per hour).
- **Worker routes** `POST /assistant/worker/sessions/:id/...`: only for the voice worker inside Docker, with
  `Authorization: Bearer <ASSISTANT_WORKER_TOKEN>` (at least 32 characters; otherwise 401 `NO_TOKEN`). nginx answers 404 to
  them from outside.
  - `/claim` -> `{ data: Brain }` once per session (then 409 `SESSION_NOT_CLAIMABLE`). `Brain = { version, session_id,
    language, greeting, prompt, stt, llm, tts, limits: { max_seconds }, texts, emergency_words, keys, sha256 }`;
    `sha256` is over `JSON.stringify` of the rest. `keys` holds only the provider keys this session uses.
  - `/tools/:name` body `{ args }` -> `{ data: { ok: true, data } | { ok: false, status, guidance, data? } }`, plus `page`
    for the screen only (`send_order`: `{ reference, track_url }`). Tools: `get_booking_rules`, `search_services`,
    `find_area`, `update_order`, `get_order`, `request_phone_code`, `check_phone_code`, `set_id_document`,
    `order_summary`, `send_order`. 409 `SESSION_NOT_ACTIVE` before the claim or after the end.
    `send_order` args `{ summary_id, summary_heard: true, yes_text, yes_confidence? }`: refused unless the draft still
    matches the summary (`SUMMARY_OUTDATED`) and `yes_text` is a clear yes (`CONFIRMATION_UNCLEAR`); one order per call
    (`ALREADY_SENT`). The order goes through the normal `createCase` with all its checks.
  - `/usage` body `{ items: [{ provider, kind: STT|LLM|TTS|ROOM, model?, quantity, unit }] }` (max 200) ->
    `{ data: { recorded_usd, stop, reason: BUDGET|SWITCHED_OFF|null } }`. Priced on the server from its catalog.
  - `/end` body `{ reason, failed?, transcript?: [{ role: user|assistant, text, at? }] }` -> `{ data: { ended } }`.
    Transcripts are cleared after 30 days; the phone and ID tokens are removed from the draft at the end.

## 6g. Health library and search visibility (2026-12-30, R-048)

Public:
- `GET /health-articles` → `{ data: [...] }`, `GET /health-articles/:slug` → `{ data }` or 404. Approved copies only.

Admin:
- `GET /health-articles/admin`, `GET /health-articles/admin/:id`, `POST /health-articles/admin`, `PUT /health-articles/admin/:id` (draft only).
- `POST /health-articles/admin/:id/publish` `{ reviewer_name, reviewer_title, reviewed_on, review_due_on, reviewer_confirmed: true, updated_at }`.
- `POST /health-articles/admin/:id/withdraw`.
- `GET|POST /visibility/questions`, `PATCH /visibility/questions/:id` `{ is_active }`.
- `GET /visibility/checks?days=`, `POST /visibility/checks` `{ checks: [...] }` (all or nothing), `DELETE /visibility/checks/:id`.
- `GET /visibility/report?days=`, `POST /visibility/site-check`.

Errors: `SLUG_TAKEN`, `ARTICLE_INCOMPLETE`, `ARTICLE_CHANGED`, `NOT_PUBLISHED`, `QUESTION_EXISTS`, `UNKNOWN_QUESTION`, `SITE_UNREACHABLE`.

## 7. Real-time (socket.io)

Connect to the API origin (`https://api.curevie.net`, path `/socket.io`) with `auth: { token: <access token> }`.
Use the `socket.io-client` npm package (v4) — not a CDN script. The server disconnects when the access token
expires: on `disconnect`, refresh the token and reconnect with the new one.

Server → client:
| event | payload | who |
|---|---|---|
| `case:created` | `{ case_id, at }` | admins |
| `case:updated` | `{ case_id, status, event, case_service_id, service_status, at }` | admins, the case patient, involved providers |
| `case:assigned` | `{ case_id, case_service_id }` | the assigned provider |
| `earnings:updated` | `{ payout_id }`, `{ earning_id }` or `{ expense_id }` (expense reviewed) | the provider |
| `notification_unread_updated` | `{ unread_count }` | recipient |
| `chat_unread_updated` | `{ unread_count, room_id, case_id }` | chat participants |
| `new_message` | `Message` | sockets that joined the room |
| `user_typing` | `{ room_id, user_id, role }` | room |
| `joined_room` / `error` | `{ room_id }` / `{ message }` | caller |

Client → server: `join_room { room_id }`, `leave_room { room_id }`, `send_message { room_id, content }` (text only; files go through REST), `typing { room_id }`.
On `case:updated` / `case:created` / `case:assigned`, invalidate the React Query caches for the case list and that case.
