# Construct-O-Genie (`cog-export`) — Upgrade Roadmap (PTS Parity + UX Overhaul)

**Goal:** Make `COG` the primary multi-tenant platform by upgrading its rigid URL-driven UI/flows and porting the strongest workflows from `PTS` (Clients, Projects, Pre-Sales/CRM, Procurement/POs, Payments/Bills, Vendors, Overall UI/Design System) while preserving COG's clean monorepo boundaries (`packages/contracts` → `services/*` → `apps/*`) and PostgreSQL RLS isolation.

---

## Phase 1: Overall UI & Design System Upgrade (`@cog/design-system` + `apps/web` Shell)
- Upgrade `@cog/design-system` (`ListToolbar`, `ListTable`, `RecordPane`, `StatRow`, `Drawer`, `PageHeader`) for snappy interactive filtering, slide-over inspection drawers, KPI summary strips, and clean visual hierarchy (inspired by PTS's polished cards/drawers without losing server-truth invariants).
- Add responsive mobile navigation, command palette (`Ctrl+K`), toast notifications, and instant client-side transitions alongside URL state.

## Phase 2: Client Master, Onboarding & Full-App Client Wiring (`/clients` + `client-portal` + `services/projects` / `finance`)
- Add first-class **Clients** module in `apps/web` (`/clients`, `/clients/[clientId]`) with GSTIN, PAN, billing address, contacts, credit/payment terms, and client onboarding workflow (similar to PTS `ClientsView`).
- Wire `client_id` end-to-end across **CRM Leads → Projects → Estimation/BOQ → Client Billing → Retention → Client Portal**, replacing scattered text/portal-only links.

## Phase 3: Pre-Sales / CRM Flow & UI Overhaul (`/crm`, `/crm/board`, `/crm/[leadId]`)
- Rebuild Pre-Sales pipeline UI & flow: Lead Capture → Qualification & Site Recce → BOQ/Estimation link → Proposal/Quote Shared → Negotiation → **1-Click "Convert to Won Project + Client"** (auto-creating/linking Client & Project).
- Add interactive Kanban board drag/transition, follow-up reminders, activity timeline, and weighted pipeline KPIs.

## Phase 4: Projects Screen & Financial Cockpit Upgrade (`/projects`, `/projects/[projectId]`)
- Replace COG's bare list-only `/projects` view with a PTS-grade **Project Financial Cockpit**:
  - Contract Value vs Budget vs Committed (POs) vs Billed vs Paid vs Balance/Margin KPIs.
  - Project health badges, overrun warnings, client badge, quick drill-down tabs (POs, Bills, Payments, BOQ, Site, Documents), and sort/health filters.

## Phase 5: Procurement (POs) & Vendor Onboarding/Management (`/purchase-orders`, `/vendors`)
- Upgrade `/vendors` & `/vendors/[vendorId]`: bring in PTS's **Vendor Self-Onboarding invite & approval queue**, GSTIN/PAN/TDS section & bank verification status badges, and rate-contract quick-pick.
- Upgrade `/purchase-orders`: add PTS-style PO creation/edit drawer with live BOQ/item picker, CGST/SGST/IGST auto-split, vendor terms/number-series, PO balance tracking, and 1-click **Create Bill / Payment Request** from PO.

## Phase 6: Money, Bills (OCR) & Payments Workflow (`/money/bills`, `/money/payments`, `/money/tds`)
- Port PTS's **3-Way Match & Payment Request → Approval → Payment Execution** flow into COG's `/money/payments` & `/money/bills`:
  - Bill OCR auto-fill, live duplicate invoice check, PO remaining balance check, `Post / Posted` Tally voucher reconciliation + Tally GST CSV export, TDS auto-deduction preview, and bulk actions.

## Phase 7: HRMS & Free-Tier Operational Hardening (Optional / Post-Core)
- Port PTS's `HrmsView` / `MyAttendanceView` (geo-fenced selfie attendance, leaves, payroll) as a modular COG service (`services/hrms`) if required for Luxeworx parity.
