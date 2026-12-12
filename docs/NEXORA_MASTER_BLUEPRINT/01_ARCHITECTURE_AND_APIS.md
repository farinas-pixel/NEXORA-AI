# 01 — Architecture, API Catalog & Cost Estimates

---

## 1. System Architecture

```mermaid
flowchart TB
    Client["Mobile APK (Android/iOS) & Web (GitHub Pages)"]
    Auth["Supabase Auth (JWT)"]
    Edge["Supabase Edge Function: ai-chat"]
    Render["Render Express + MCP Server (nexora-ai-mcp)"]
    DB["Supabase PostgreSQL + RLS (uofgekiydqcbigexeybz)"]
    Gemini["Google Gemini API (Primary)"]
    OpenRouter["OpenRouter API (Planned Fallback)"]

    Client -->|Sign In / Session| Auth
    Client -->|CRUD + RLS| DB
    Client -->|POST + Bearer JWT| Edge
    Client -->|Fallback /api/ai/chat or /mcp| Render
    Edge -->|Verify JWT| Auth
    Edge -->|Generate| Gemini
    Edge -.->|On 429/5xx Planned| OpenRouter
    Render -->|Verify JWT| Auth
    Render -->|Generate| Gemini
```

---

## 2. API & MCP Tool Catalog

| Endpoint / Tool | Transport | Auth Requirement | Purpose | Status |
| :--- | :--- | :--- | :--- | :--- |
| `POST /functions/v1/ai-chat` | HTTPS JSON | Bearer JWT (`supabase.auth.getUser()`) | Primary AI chat gateway | Deployed v5 (vulnerable); hardened locally |
| `POST /api/ai/chat` | HTTPS JSON | Bearer JWT (`verifyRequestIdentity`) | Express fallback AI endpoint | Deployed on Render (`GEMINI_API_KEY` missing) |
| `POST /mcp` & `GET /sse` | Streamable HTTP / SSE | Bearer JWT (`verifyRequestIdentity`) | Official MCP SDK `1.32.1` gateway | Deployed on Render (single-node) |
| MCP: `add_task`, `get_tasks`, `update_task`, `delete_task` | JSON-RPC 2.0 | `PRIVATE_TOOLS` (JWT required) | User-scoped task CRUD | Implemented (`server/src/mcpServer.ts`) |
| MCP: `save_memory`, `search_memory`, `get_decrypted_memory` | JSON-RPC 2.0 | `PRIVATE_TOOLS` (JWT required) | User-scoped AES-256-GCM memory vault | Implemented (`server/src/mcpServer.ts`) |
| MCP: `get_weather`, `control_smart_home` | JSON-RPC 2.0 | Public/Emulated | Weather & smart-home emulation | Tested (`verify-core.mjs` Suite 4) |

---

## 3. Failure Handling
- **Network / Timeout:** `aiService.ts:87` aborts after `15000ms`; `ai-chat/index.ts:223` aborts after `10000ms`; `server/src/index.ts:88` aborts after `20000ms`.
- **Auth Failures:** Hardened `ai-chat` returns `401` (missing/invalid JWT), `403` (`body.userId` mismatch), `500` (missing env / auth exception).
- **Offline:** Solo Mode (`sovereign_local`) or offline network state routes to local fallback without cloud calls.

---

## 4. Cost Estimates (Pay-As-You-Go Target)
- **Supabase:** Free tier (50k MAU, 500MB DB, 500k Edge Function invocations/mo).
- **GitHub Pages & EAS Free:** ₹0 / $0.
- **Render:** Free tier (spins down after 15m inactivity; 30–60s cold start).
- **Gemini Paid API (`gemini-2.5-flash-lite` / `flash`) + OpenRouter Fallback:** ~$0.03–$0.06 per active user/day at 100 messages/day (~$0.20–$1.80/user/month depending on volume).
