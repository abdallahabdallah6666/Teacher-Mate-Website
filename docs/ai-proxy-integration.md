# Teacher Mate AI proxy

The desktop application sends the user's prompt and serial key to the website backend. The desktop application must **never** contain the shared Gemini API key.

## Request

`POST /api/ai/generate`

Content-Type: application/json

```json
{
  "serialKey": "TEACHER-MATE-SERIAL-KEY",
  "prompt": "Generate a worksheet about classroom objects for 3AP."
}
```

## Successful response

```json
{
  "success": true,
  "text": "Generated content...",
  "usage": {
    "dailyLimit": 30,
    "requestsToday": 1
  }
}
```

The response's `text` field contains Gemini's generated text. The app can parse JSON itself when its prompt requests JSON output.

## Rejections

- `400`: missing serial key or prompt.
- `403`: key not found, inactive, or expired.
- `413`: request exceeds the configured prompt/key size.
- `429`: daily per-license quota reached.
- `500`: generation service unavailable.

## Required server secrets

Configure these in the hosting provider's server-side environment/secret manager, never in Vite client variables:

- `GEMINI_API_KEY`
- `ADMIN_SESSION_SECRET` (unique random value, at least 32 characters)
- `ADMIN_EMAIL` (the existing administrator account email)
- `LICENSESEAT_SECRET_KEY`
- `LICENSESEAT_PRODUCT_SLUG`
- `LICENSESEAT_PLAN_KEY`
- Existing database and Chargily secrets

Optional limits: `AI_DAILY_REQUEST_LIMIT` (default 30), `AI_MAX_PROMPT_CHARS` (default 12000), and `GEMINI_MODEL` (default `gemini-2.5-flash`).

Usage counts are persisted in PostgreSQL table `teacher_mate_ai_usage`, managed via `src/db/schema.ts` and Cloud SQL schema updates.

## Security notes

- Serial-key validation uses the website's loaded PostgreSQL-backed license records.
- Do not use a client-supplied email or role as proof of license ownership.
- The server must reject inactive and expired licenses before contacting Gemini.
- The daily quota is incremented atomically in PostgreSQL.
- Keep all Gemini credentials server-side.
