# Backend API Reference

This document provides a comprehensive reference for all backend API routes in the SupportMe platform.

## Base URL

```
http://localhost:4000 (development)
https://your-api-domain.com (production)
```

## Authentication

Most API endpoints require authentication via a JWT token in the `Authorization` header:

```
Authorization: Bearer <token>
```

Tokens are obtained through the authentication endpoints (`/api/auth/challenge` and `/api/auth/verify` for wallet-based auth, `/api/auth/magic-link` for email-based auth).

## Response Format

All endpoints return JSON responses. Successful responses typically follow this structure:

```json
{
  "data": { ... },
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

Error responses follow this structure:

```json
{
  "error": "Error message",
  "code": "ERROR_CODE"
}
```

---

## Authentication

### POST /api/auth/challenge

Request a sign-in challenge for a wallet address (SEP-0043/SEP-0053).

**Auth Required:** No

**Request Body:**
```json
{
  "walletAddress": "G..."
}
```

**Response:**
```json
{
  "message": "Sign in to SupportMe\n\nAddress: G...\nNonce: abc123...\nIssued At: 2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- The challenge message is valid for 5 minutes
- The message must be signed by the wallet's private key
- Use the signed message in `/api/auth/verify`

---

### POST /api/auth/verify

Verify the signed challenge and sign in (wallet-based authentication).

**Auth Required:** No

**Request Body:**
```json
{
  "walletAddress": "G...",
  "signedMessage": "base64-encoded-signature"
}
```

**Response:**
```json
{
  "user": {
    "id": 1,
    "walletAddress": "G..."
  },
  "token": "jwt-token-here",
  "hasProfile": true,
  "username": "creatorname"
}
```

**Notes:**
- Returns a JWT token valid for 7 days
- Creates a user account if one doesn't exist
- `hasProfile` indicates whether the user has created a creator profile

---

### POST /api/auth/magic-link

Request a magic link for email-only sign-in.

**Auth Required:** No

**Request Body:**
```json
{
  "email": "user@example.com"
}
```

**Response:**
```json
{
  "message": "If that email is valid, a sign-in link has been sent."
}
```

**Notes:**
- Rate-limited to prevent email enumeration
- Same response for new and existing emails for privacy
- Magic link is sent to the provided email address

---

### POST /api/auth/magic-link/verify

Verify a magic link token and complete sign-in.

**Auth Required:** No

**Request Body:**
```json
{
  "token": "magic-link-token"
}
```

**Response:**
```json
{
  "user": {
    "id": 1,
    "walletAddress": null,
    "email": "user@example.com"
  },
  "token": "jwt-token-here",
  "hasProfile": false,
  "username": null
}
```

---

### GET /api/auth/twitter

Initiate Twitter/X OAuth sign-in.

**Auth Required:** No

**Response:**
```json
{
  "redirectUrl": "https://twitter.com/oauth/authorize?..."
}
```

**Notes:**
- Returns the Twitter OAuth authorization URL
- Frontend should redirect the user to this URL

---

### GET /api/auth/twitter/callback

Complete Twitter/X OAuth sign-in after redirect.

**Auth Required:** No

**Query Parameters:**
- `code`: OAuth authorization code
- `state`: OAuth state parameter

**Response:**
```json
{
  "user": {
    "id": 1,
    "walletAddress": null,
    "twitterId": "123456789"
  },
  "token": "jwt-token-here",
  "hasProfile": false,
  "username": null
}
```

---

### POST /api/auth/logout

Clear the auth session cookie.

**Auth Required:** No

**Response:**
```json
{
  "message": "Logged out successfully"
}
```

---

### GET /api/auth/me

Return the currently authenticated user, resolved from the `Authorization` header or the auth cookie.

**Auth Required:** Yes

**Response:**
```json
{
  "user": {
    "id": 1,
    "walletAddress": "GABC...XYZ"
  }
}
```

---

## Creators

### GET /api/creators

List all creators with search and pagination. Each item uses the public creator
allowlist described below, plus `_count.donations`. Internal account IDs and
relations are never included.

**Auth Required:** No

**Query Parameters:**
- `q` (optional): Search query for username or display name
- `sort` (optional): Sort order - `newest` (default) or `most-supported`
- `page` (optional): Page number (default: 1)
- `limit` (optional): Items per page (default: 20, max: 100)

**Response:**
```json
{
  "items": [
    {
      "id": 1,
      "username": "creatorname",
      "displayName": "Creator Name",
      "bio": "Creator bio",
      "avatarUrl": "https://...",
      "walletAddress": "G...",
      "acceptsXlm": true,
      "acceptsUsdc": true,
      "acceptsUsdt": false,
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z",
      "_count": {
        "donations": 42
      }
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

---

### GET /api/creators/me

Get the current user's creator profile.

**Auth Required:** Yes

**Response:**
```json
{
  "id": 1,
  "username": "creatorname",
  "displayName": "Creator Name",
  "bio": "Creator bio",
  "avatarUrl": "https://...",
  "walletAddress": "G...",
  "acceptsXlm": true,
  "acceptsUsdc": true,
  "acceptsUsdt": false,
  "socialLinks": {
    "twitter": "username",
    "github": "username"
  },
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

---

### GET /api/creators/me/stats

Aggregate donation stats for the current user's own creator profile,
broken down per currency plus an overall total.

**Auth Required:** Yes

**Response:**
```json
{
  "donationCount": 128,
  "uniqueSupporters": 94,
  "currencies": [
    {
      "currency": "XLM",
      "total": 1250.5,
      "donationCount": 100,
      "uniqueSupporters": 80,
      "average": 12.505,
      "largest": 200
    },
    {
      "currency": "USDC",
      "total": 300,
      "donationCount": 28,
      "uniqueSupporters": 20,
      "average": 10.71,
      "largest": 50
    }
  ]
}
```

**Notes:**
- Only counts verified donations.
- 404s with `NOT_FOUND` if the signed-in user has no creator profile yet.

---

### GET /api/creators/leaderboard

Get leaderboard for creators or supporters by currency and time period.

**Auth Required:** No

**Query Parameters:**
- `type`: Leaderboard type - `creators` or `supporters`
- `currency`: Currency code (e.g., `XLM`, `USDC`, `USDT`)
- `period` (optional): Donation period - `all` (default), `month` (current UTC calendar month), or `week` (current UTC week, Monday through Sunday)
- `page` (optional): Page number (default: 1)
- `limit` (optional): Items per page (default: 20)

**Response (creators):**
```json
{
  "items": [
    {
      "rank": 1,
      "total": 1000.5,
      "donationCount": 42,
      "creator": {
        "id": 1,
        "username": "creatorname",
        "displayName": "Creator Name",
        "avatarUrl": "https://..."
      }
    }
  ],
  "currency": "XLM",
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

**Response (supporters):**
```json
{
  "items": [
    {
      "rank": 1,
      "total": 500.25,
      "donationCount": 25,
      "senderAddress": "G..."
    }
  ],
  "currency": "XLM",
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

**Notes:**
- Leaderboard is cached for 30 seconds
- Returns top creators by total received or top supporters by total given

---

### GET /api/creators/:username

Get a creator by username. The response is an explicit public allowlist:
`id`, `username`, `walletAddress`, `displayName`, `bio`, `avatarUrl`, `socialLinks`,
`acceptsXlm`, `acceptsUsdc`, `acceptsUsdt`, `donationGoal`, `presetAmounts`, `theme`,
`createdAt`, and `updatedAt`. `presetAmounts` contains JSON numbers.

The creator `id` remains available for stable discovery keys. The owning account's
`userId`, account relations, and other internal fields are not exposed, including
on cached responses or database fallback. Authenticated owner endpoints retain
their existing response contract.

**Auth Required:** No

**Response:**
```json
{
  "id": 1,
  "username": "creatorname",
  "displayName": "Creator Name",
  "bio": "Creator bio",
  "avatarUrl": "https://...",
  "walletAddress": "G...",
  "acceptsXlm": true,
  "acceptsUsdc": true,
  "acceptsUsdt": false,
  "socialLinks": {
    "twitter": "username",
    "github": "username"
  },
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

---

### POST /api/creators/:username/create

Create a creator profile after sign-in (wallet, Twitter, or magic link).

`walletAddress` defaults to the authenticated user's wallet, or `null` if none
is connected. Legacy empty strings are normalized to `null`. Walletless
profiles remain available by username, but are excluded from Discover/search
and creator leaderboards until a payout wallet is connected.

On both creation and update, `avatarUrl` must use HTTPS on
`res.cloudinary.com/<CLOUDINARY_CLOUD_NAME>/...`, matching the backend's
configured cloud name. Avatar writes are rejected if that setting is absent.
Social-link updates accept only the keys `twitter`, `instagram`, `youtube`,
`tiktok`, `github`, `linkedin`, `telegram`, and `website`, with absolute HTTP(S)
URLs or platform handles (LinkedIn: `in/username`; website: full URL required).
Handles are stored as expanded platform URLs. Invalid hosts/schemes or unknown
keys return HTTP 400 with `VALIDATION_ERROR`. An empty social-links object
clears all links.

**Auth Required:** Yes

**Request Body:**
```json
{
  "walletAddress": "G...",
  "displayName": "Creator Name",
  "bio": "Creator bio",
  "avatarUrl": "https://..."
}
```

**Response:**
```json
{
  "id": 1,
  "userId": 1,
  "username": "creatorname",
  "displayName": "Creator Name",
  "bio": "Creator bio",
  "avatarUrl": "https://...",
  "walletAddress": "G...",
  "acceptsXlm": true,
  "acceptsUsdc": true,
  "acceptsUsdt": false,
  "socialLinks": null,
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- Username must be unique
- Each user can only have one creator profile
- `walletAddress` defaults to the signed-in wallet. Using any other payout wallet requires proof of control: request a message from `POST /api/auth/challenge` for that wallet, sign it, and send the base64 signature as `walletSignature` (single use; `403` without it, `401` if invalid or expired)
- A wallet can be linked to only one creator profile (`409` if already taken)
- Called after wallet sign-in when `hasProfile` is false

---

### PUT /api/creators/:username

Update a creator profile.

**Auth Required:** Yes

**Request Body:**
```json
{
  "displayName": "Updated Name",
  "bio": "Updated bio",
  "avatarUrl": "https://...",
  "walletAddress": "G...",
  "acceptsXlm": true,
  "acceptsUsdc": true,
  "acceptsUsdt": false,
  "socialLinks": {
    "twitter": "username",
    "github": "username"
  }
}
```

**Response:**
```json
{
  "id": 1,
  "username": "creatorname",
  "displayName": "Updated Name",
  "bio": "Updated bio",
  "avatarUrl": "https://...",
  "walletAddress": "G...",
  "acceptsXlm": true,
  "acceptsUsdc": true,
  "acceptsUsdt": false,
  "socialLinks": {
    "twitter": "username",
    "github": "username"
  },
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-02T00:00:00.000Z"
}
```

**Notes:**
- Only the profile owner can update their profile
- `walletAddress` may be changed to the signed-in wallet, or to another wallet only with proof of control: request a message from `POST /api/auth/challenge` for that wallet, sign it, and send the base64 signature as `walletSignature` (single use; `403` without it, `401` if invalid or expired)
- A wallet can be linked to only one creator profile (`409` if already taken)
- All fields are optional; only provided fields are updated

---

### PATCH /api/creators/:username/theme

Save (or clear) the creator's public-profile theme.

**Auth Required:** Yes (must be the profile owner — `403 FORBIDDEN` otherwise)

**Request Body:**
```json
{
  "theme": {
    "backgroundColor": "#fdfcf7",
    "accentColor": "#7c3aed",
    "font": "sans",
    "layout": "default"
  }
}
```

Send `"theme": null` to clear a custom theme and fall back to the visitor's
light/dark mode default.

**Response:** The updated creator object, in the same shape as
`PUT /api/creators/:username` above.

---

## Donations

### GET /api/donations

List donations with filtering and pagination.

**Auth Required:** No

**Query Parameters:**
- `creatorUsername` (optional): Filter by creator username
- `page` (optional): Page number (default: 1)
- `limit` (optional): Items per page (default: 20, max: 100)

**Response:**
```json
{
  "items": [
    {
      "id": 1,
      "creatorId": 1,
      "senderAddress": "G...",
      "amount": 10.5,
      "currency": "XLM",
      "message": "Great work!",
      "transactionHash": "abc123...",
      "verified": true,
      "eventId": "abc123...:0:0",
      "createdAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

**Notes:**
- Only returns verified donations by default
- `eventId` is the on-chain event identifier for deduplication

---

### POST /api/donations

Record a donation (requires `Idempotency-Key` header).

**Auth Required:** No

**Headers:**
- `Idempotency-Key`: Unique key for idempotency (retained for 24 hours)

**Request Body:**
```json
{
  "creatorUsername": "creatorname",
  "senderAddress": "G...",
  "amount": 10.5,
  "currency": "XLM",
  "message": "Great work!",
  "transactionHash": "abc123..."
}
```

`creatorUsername`, `senderAddress`, `amount` and `transactionHash` are
required; omitting `transactionHash` returns `400 VALIDATION_ERROR`. A report
without a transaction hash cannot be corroborated on-chain, so the API rejects
it rather than recording an unverifiable donation (issue #258).

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "senderAddress": "G...",
  "amount": 10.5,
  "currency": "XLM",
  "message": "Great work!",
  "transactionHash": "abc123...",
  "verified": false,
  "onChainEventId": "abc123...:0:0",
  "operationIndex": 0,
  "eventIndex": 0,
  "createdAt": "2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- Idempotent on `Idempotency-Key` header
- `transactionHash` is required; the report is upserted on its on-chain identity
- Client-reported rows are always stored `verified: false` — only server-side
  verification (the event listener / subscription executor) can set
  `verified: true`, and unverified rows are excluded from the verified-only
  feed (`GET /api/donations`)
- A client report alone sends no email and does not change goal progress;
  notifications are sent after on-chain verification by the event listener

---

## Subscriptions

### GET /api/subscriptions

List subscriptions with filtering.

**Auth Required:** Yes. Ownership is enforced:
- With no `supporterAddress` and no `creatorUsername`, results are scoped to
  the caller's own subscriptions (as supporter).
- With `supporterAddress` equal to the caller's own wallet, same as above.
- With `supporterAddress` set to someone else's wallet, the request is only
  allowed if `creatorUsername` names a creator the caller owns (`403`
  otherwise) — a creator viewing their own subscribers.
- With only `creatorUsername` set (no `supporterAddress`), the caller must be
  that creator (`403` otherwise).

**Query Parameters:**
- `creatorUsername` (optional): Filter by creator username
- `supporterAddress` (optional): Filter by supporter wallet address

**Response:**
```json
[
  {
    "id": 1,
    "creatorId": 1,
    "supporterAddress": "G...",
    "token": "USDC",
    "amount": 5.0,
    "intervalSecs": 604800,
    "onChainId": 1,
    "subscribeTxHash": "abc123...",
    "nextChargeAt": "2024-01-08T00:00:00.000Z",
    "active": true,
    "lastChargeTxHash": null,
    "lastChargedAt": null,
    "lastError": null,
    "failureCount": 0,
    "failureNotifiedAt": null,
    "claimedAt": null,
    "createdAt": "2024-01-01T00:00:00.000Z",
    "updatedAt": "2024-01-01T00:00:00.000Z",
    "creator": {
      "username": "creatorname",
      "displayName": "Creator Name",
      "avatarUrl": "https://..."
    }
  }
]
```

---

### POST /api/subscriptions

Record a subscription started on-chain.

**Auth Required:** Yes — the caller may only report a subscription under
their own wallet address as `supporterAddress` (`403` otherwise).

**Request Body:**
```json
{
  "creatorUsername": "creatorname",
  "supporterAddress": "G...",
  "token": "USDC",
  "amount": 5.0,
  "intervalSecs": 604800,
  "onChainId": 1,
  "subscribeTxHash": "abc123..."
}
```

`token` must be one of `XLM`, `USDC`, or `USDT` — not a contract address.

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "supporterAddress": "G...",
  "token": "USDC",
  "amount": 5.0,
  "intervalSecs": 604800,
  "onChainId": 1,
  "subscribeTxHash": "abc123...",
  "nextChargeAt": "2024-01-08T00:00:00.000Z",
  "active": true,
  "lastChargeTxHash": null,
  "lastChargedAt": null,
  "lastError": null,
  "failureCount": 0,
  "failureNotifiedAt": null,
  "claimedAt": null,
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- Idempotent on `onChainId` (globally unique)
- Only the supporter who signed the transaction can record it
- Caller's wallet must match `supporterAddress`

---

### POST /api/subscriptions/:id/cancel

Mark a subscription cancelled after on-chain cancellation.

**Auth Required:** Yes

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "supporterAddress": "G...",
  "token": "CD6T563YCSYQHDMXC7VCFTKMWMXWHFHAU4NO7EAMFK57QLFI7SSXICYY",
  "amount": 5.0,
  "intervalSecs": 604800,
  "onChainId": 1,
  "subscribeTxHash": "abc123...",
  "nextChargeAt": "2024-01-08T00:00:00.000Z",
  "active": false,
  "lastChargeTxHash": "def456...",
  "lastChargedAt": "2024-01-01T00:00:00.000Z",
  "lastError": null,
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-02T00:00:00.000Z"
}
```

**Notes:**
- Only the subscription owner can cancel it
- Reflects the on-chain cancellation (allowance revocation)

---

## Goals

### GET /api/goals/:username

Get a creator's goals.

**Auth Required:** No

**Query Parameters:**
- `status` (optional): Filter by status - `ACTIVE`, `COMPLETED`, or `EXPIRED` (`EXPIRED` is a manual closed status set via `PUT /api/goals/:id`; goals are not automatically expired)

**Response:**
```json
{
  "items": [
    {
      "id": 1,
      "creatorId": 1,
      "title": "Monthly Goal",
      "targetAmount": 100.0,
      "currentAmount": 50.0,
      "currency": "XLM",
      "status": "ACTIVE",
      "recurring": true,
      "recurrenceInterval": "MONTHLY",
      "currentPeriodEnd": "2024-02-01T00:00:00.000Z",
      "createdAt": "2024-01-01T00:00:00.000Z",
      "updatedAt": "2024-01-01T00:00:00.000Z"
    }
  ]
}
```

---

### GET /api/goals/:id/periods

Get a recurring goal's finished periods, newest first.

**Auth Required:** No

**Response:**
```json
{
  "items": [
    {
      "id": 1,
      "goalId": 1,
      "start": "2024-01-01T00:00:00.000Z",
      "end": "2024-02-01T00:00:00.000Z",
      "raised": 120.0,
      "targetAmount": 100.0,
      "reached": true,
      "createdAt": "2024-02-01T00:05:00.000Z"
    }
  ]
}
```

**Notes:**
- A row is written each time a recurring goal resets, just before `currentAmount` is zeroed
- `targetAmount` is the target that applied when the period ended; `reached` is `raised >= targetAmount`
- Period ends follow the goal's schedule: the next `currentPeriodEnd` is one interval after the previous end (calendar months for `MONTHLY`, clamped to the last day of shorter months)

---

### POST /api/goals/:username

Create a goal for a creator.

**Auth Required:** Yes

**Request Body:**
```json
{
  "title": "Monthly Goal",
  "targetAmount": 100.0,
  "currency": "XLM",
  "recurring": true,
  "recurrenceInterval": "MONTHLY"
}
```

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "title": "Monthly Goal",
  "targetAmount": 100.0,
  "currentAmount": 0.0,
  "currency": "XLM",
  "status": "ACTIVE",
  "recurring": true,
  "recurrenceInterval": "MONTHLY",
  "currentPeriodEnd": "2024-02-01T00:00:00.000Z",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- Only the creator can create goals for their profile
- `recurrenceInterval` is required if `recurring` is true

---

### PUT /api/goals/:id

Update a goal.

**Auth Required:** Yes

**Request Body:**
```json
{
  "title": "Updated Goal",
  "targetAmount": 150.0,
  "status": "ACTIVE",
  "recurring": true,
  "recurrenceInterval": "WEEKLY"
}
```

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "title": "Updated Goal",
  "targetAmount": 150.0,
  "currentAmount": 50.0,
  "currency": "XLM",
  "status": "ACTIVE",
  "recurring": true,
  "recurrenceInterval": "WEEKLY",
  "currentPeriodEnd": "2024-01-08T00:00:00.000Z",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-02T00:00:00.000Z"
}
```

**Notes:**
- Only the goal owner can update it
- Changing recurrence settings recomputes the period end

---

### DELETE /api/goals/:id

Delete a goal.

**Auth Required:** Yes (must be the goal's creator — `403 FORBIDDEN`
otherwise, `404 NOT_FOUND` if the goal doesn't exist)

**Response:** `204 No Content`

---

## Withdrawals

### GET /api/withdrawals

List withdrawals with filtering.

**Auth Required:** Yes — always scoped to the authenticated caller's own
creator profile. `creatorUsername` only narrows further within that scope; it
cannot be used to view another creator's withdrawals.

**Query Parameters:**
- `creatorUsername` (optional): Filter by creator username (must be the caller's own)

**Response:**
```json
[
  {
    "id": 1,
    "creatorId": 1,
    "amountIn": 100.0,
    "amountOut": 95.0,
    "fee": 5.0,
    "currency": "USDC",
    "anchorTxId": "anchor-tx-123",
    "stellarTxId": "stellar-tx-456",
    "status": "pending_anchor",
    "verified": false,
    "createdAt": "2024-01-01T00:00:00.000Z"
  }
]
```

---

### POST /api/withdrawals

Record a withdrawal after cash-out via anchor.

**Auth Required:** Yes — only the owner of the creator profile named by
`creatorUsername` may record a withdrawal for it (`403` otherwise).

**Request Body:**
```json
{
  "creatorUsername": "creatorname",
  "amountIn": 100.0,
  "amountOut": 95.0,
  "fee": 5.0,
  "currency": "USDC",
  "anchorTxId": "anchor-tx-123",
  "stellarTxId": "stellar-tx-456",
  "status": "completed"
}
```

`currency` defaults to `"USDC"` if omitted. `status` accepts any SEP-24
withdraw transaction status (`incomplete`, `pending_user_transfer_start`,
`pending_anchor`, `pending_stellar`, `pending_external`, `completed`,
`refunded`, `expired`, `no_market`, `too_small`, `too_large`, `error`) and
defaults to `"completed"` if omitted — but see the response note below.

**Response:**
```json
{
  "id": 1,
  "creatorId": 1,
  "amountIn": 100.0,
  "amountOut": 95.0,
  "fee": 5.0,
  "currency": "USDC",
  "anchorTxId": "anchor-tx-123",
  "stellarTxId": "stellar-tx-456",
  "status": "pending_anchor",
  "verified": false,
  "createdAt": "2024-01-01T00:00:00.000Z"
}
```

**Notes:**
- Idempotent on `anchorTxId`
- Only the owner of the creator profile can record withdrawals for it; `GET`
  is likewise always scoped to the caller's own profile
- A withdrawal is always stored `verified: false` — self-reported withdrawals
  are never trusted as real until an independent anchor/Horizon verification
  path exists
- A client-reported `status: "completed"` is rewritten to `"pending_anchor"`
  on write, since nothing here has confirmed the cash-out actually completed;
  every other status is stored as reported
- Used after SEP-24 cash-out completion

---

## Admin

### GET /api/admin/overview

View platform-wide earnings and user data.

**Auth Required:** Yes (Admin only)

**Response:**
```json
{
  "totalSignups": 100,
  "totalCreators": 50,
  "earningsByCurrency": {
    "XLM": 1234.5,
    "USDC": 500.0
  },
  "users": [
    {
      "id": 1,
      "walletAddress": "G...",
      "joinedAt": "2024-01-01T00:00:00.000Z",
      "username": "creatorname",
      "displayName": "Creator Name",
      "earningsByCurrency": {
        "XLM": 100.0,
        "USDC": 50.0
      }
    }
  ]
}
```

**Notes:**
- Requires wallet in `ADMIN_WALLETS` environment variable
- Shows all users and their earnings by currency
- Earnings are never normalized to USD (no price oracle)

---

### GET /api/admin/audit-logs

View recent privileged admin actions. `GET /api/admin/audit-log` (singular) is an alias for the same handler.

**Auth Required:** Yes (Admin only)

**Query Parameters:**
- `page` (optional): Page number (default: 1)
- `limit` (optional): Items per page (default: 20)

**Response:**
```json
{
  "items": [
    {
      "id": 1,
      "adminId": 1,
      "adminWalletAddress": "G...",
      "action": "admin.overview.viewed",
      "targetType": "admin",
      "targetId": "overview",
      "before": null,
      "after": null,
      "requestId": "req-123",
      "createdAt": "2024-01-01T00:00:00.000Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```

**Notes:**
- Requires wallet in `ADMIN_WALLETS` environment variable
- Records all privileged admin actions with before/after snapshots
- `adminId` is nullable (an action recorded without a resolvable user still keeps `adminWalletAddress`)
- Append-only log for audit trail

---

### POST /api/admin/network-resync

Recover after a Stellar testnet reset: drop the stale on-chain event cursor, deactivate subscriptions that only existed on the old chain, clear the reset checkpoint, and resume the background workers (Soroban event listener, subscription executor) against the redeployed contracts.

**Auth Required:** Yes (Admin only)

**Response:**
```json
{
  "ok": true,
  "deactivatedSubscriptions": 3
}
```

**Notes:**
- Intended to run only after the contracts have been redeployed, the new contract IDs are in the env, and the backend has been restarted
- If a background worker fails to restart (e.g. the env wasn't updated), the failure is logged but the resync still completes and clears state, so it can be retried
- Deactivated subscriptions get a `lastError` explaining the network reset, prompting re-subscription from the creator's page
- Recorded in the admin audit log as `admin.network.resync`

---

## Account

### GET /api/account/export

Export all user data (GDPR compliance).

**Auth Required:** Yes

**Response:**
```json
{
  "exportedAt": "2024-01-01T00:00:00.000Z",
  "user": {
    "id": 1,
    "walletAddress": "G...",
    "email": "user@example.com",
    "createdAt": "2024-01-01T00:00:00.000Z",
    "updatedAt": "2024-01-01T00:00:00.000Z",
    "deletedAt": null
  },
  "creator": {
    "id": 1,
    "username": "creatorname",
    "displayName": "Creator Name",
    "bio": "Creator bio",
    "avatarUrl": "https://...",
    "walletAddress": "G...",
    "createdAt": "2024-01-01T00:00:00.000Z"
  },
  "donations": {
    "sent": [...],
    "received": [...]
  },
  "subscriptions": {
    "asSupporter": [...],
    "asCreator": [...]
  },
  "withdrawals": [...]
}
```

**Notes:**
- Returns a downloadable JSON file
- Includes all user-associated data
- Used for GDPR data export requests

---

### POST /api/account/delete

Delete user account (GDPR compliance).

**Auth Required:** Yes (recent authentication within 5 minutes, or a fresh wallet challenge signature)

**Rate Limit:** 5 requests per hour per user (`429 TOO_MANY_REQUESTS` with `Retry-After`)

**Request Body:**
```json
{
  "confirm": "DELETE",
  "challengeId": "optional-challenge-id-for-wallet-reauth",
  "signedMessage": "optional-base64-signature-for-wallet-reauth"
}
```

**Response:**
```json
{
  "deleted": true,
  "deletedAt": "2024-01-01T00:00:00.000Z",
  "alreadyDeleted": false,
  "anonymized": [
    "email",
    "profile.displayName",
    "profile.bio",
    "profile.avatarUrl",
    "profile.socialLinks",
    "donationMessages.sent",
    "activeSubscriptions.deactivated"
  ],
  "preserved": [
    "walletAddress",
    "onChainDonationRecords",
    "onChainSubscriptionRecords",
    "withdrawalRecords",
    "creator.username"
  ]
}
```

**Notes:**
- Requires exact confirmation string `"DELETE"`
- Rejects sessions older than 5 minutes with `401 REAUTH_REQUIRED` unless a fresh single-use `/api/auth/challenge` signature is provided for a wallet account
- Per-user rate limiter (5 requests/hour) returns `429` with `Retry-After`
- Anonymizes personal data while preserving on-chain references
- Deactivates active subscriptions
- Account can be soft-deleted only once

---

## Activity

### GET /api/activity/overview

Aggregate, platform-wide activity numbers for public display (e.g. a landing-page counter).

**Auth Required:** No

**Response:**
```json
{
  "totalSignups": 100,
  "totalCreators": 50,
  "earningsByCurrency": {
    "XLM": 1234.5,
    "USDC": 500.0
  }
}
```

**Notes:**
- Deliberately aggregate-only, no per-user or per-creator data (no PII)
- Cached for 30 seconds server-side; response sets `Cache-Control: public, max-age=30`
- Distinct from `GET /api/admin/overview`, which requires admin auth and includes per-user detail

---

## Webhooks

### POST /api/webhooks/email/resend

Receives delivery-status webhooks from Resend (email provider) and records them against the matching `EmailEvent`.

**Auth Required:** No (verified via webhook signature instead)

**Headers:**
- Standard Svix/Resend webhook signature headers (`svix-id`, `svix-timestamp`, `svix-signature`), verified with the `standardwebhooks` package

**Request Body:** Raw Resend webhook payload (parsed as raw bytes, not JSON, so the signature can be verified against the exact bytes sent)

**Response:**
```json
{
  "received": true
}
```

**Notes:**
- Returns `503 SERVICE_UNAVAILABLE` if `RESEND_WEBHOOK_SECRET` is not configured
- Returns `401` if the signature doesn't verify
- Handles `email.delivered`, `email.bounced`, and `email.complained` event types
- Mounted ahead of the global JSON body parser so the raw body is available for signature verification

---

## SEO

### GET /sitemap.xml

Sitemap index/first page for search engine crawlers.

**Auth Required:** No

**Response:** `application/xml`, cached server-side for 10 minutes

---

### GET /sitemap-:page.xml

Paginated sitemap pages (1-indexed), each listing up to 10,000 URLs.

**Auth Required:** No

**Response:** `application/xml`, cached server-side for 10 minutes

---

### GET /robots.txt

Static robots policy.

**Auth Required:** No

**Response:** `text/plain`

**Notes:**
- Disallows `/app`, `/dashboard`, `/settings`, `/auth`, `/admin`, `/api/`
- Allows `/`, `/discover`, `/activity`

---

## Real-Time Events

### GET /api/events

Server-Sent Events stream of on-chain contract events: `donation`,
`subscription_created`, `subscription_cancelled`, `goal_updated`, and
`donation_recorded`.

**Auth Required:** No. Authenticated streams (Authorization header or the
`token` httpOnly cookie) get extra data scoped to their own wallet — see
below.

**Query Parameters:**
- `creator` (optional): filter the stream to events for one creator's wallet
  address. If omitted on an authenticated connection, the token's own wallet
  address is used as the filter instead.

**Rate Limiting:** 429 with `Retry-After: 30` and
`{ "error": "...", "code": "TOO_MANY_REQUESTS" }` once either limit is hit:
- 50 concurrent connections globally
- 5 concurrent connections per IP

**Auth and the `memo` field:** the `donation` event's `memo` is only included
when the connection is authenticated **and** the token's wallet matches the
`creator` filter in effect (i.e. a creator watching their own stream) —
every other connection gets the event with `memo` stripped.

**Event Formats:**
```
event: donation
data: {
  "donor": "G...",
  "creator": "G...",
  "token": "C...",
  "amount": "10.5000000",
  "memo": "Great work!",
  "timestamp": 1704067200000,
  "ledger": 123456,
  "txHash": "abc123...",
  "eventId": "abc123...:0:0",
  "currency": "XLM",
  "donationId": 42
}
```
```
event: subscription_created
data: {
  "supporter": "G...",
  "creator": "G...",
  "subscriptionId": 7,
  "token": "C...",
  "amount": "5.0000000",
  "intervalSecs": 2592000,
  "nextChargeAt": 1706659200000,
  "ledger": 123456,
  "txHash": "abc123..."
}
```
```
event: subscription_cancelled
data: {
  "supporter": "G...",
  "creator": "G...",
  "subscriptionId": 7,
  "ledger": 123456,
  "txHash": "abc123..."
}
```
```
event: goal_updated
data: {
  "creator": "G...",
  "goalAmount": "500.0000000",
  "updatedAt": 1704067200000,
  "ledger": 123456,
  "txHash": "abc123..."
}
```
```
event: donation_recorded
data: {
  "creator": "G...",
  "amount": "10.5000000",
  "totalDonations": "1250.0000000",
  "donationCount": 48,
  "ledger": 123456,
  "txHash": "abc123..."
}
```

**Notes:**
- Use `EventSource` in frontend to subscribe (it can't set the `Authorization`
  header — pass the cookie instead, with `withCredentials: true`).
- Sends a `: ping\n\n` comment every 30 seconds to keep the connection alive
  through idle-timing proxies.
- `donation` events are indexed idempotently by transaction hash, operation
  index, and event index (`eventId`).
- Frontend dashboard and profile pages use this for live updates.

---

## Health

All three routes are rate-limited per IP by a shared health-probe limiter.
Unauthorized callers (the common case — monitors have no user session)
always get just `{ "status": "..." }`; the full dependency breakdown is
operator-only (see below).

### GET /health/live

Cheap liveness probe: never touches a dependency, just confirms the process
is up and responding.

**Auth Required:** No

**Response:**
```json
{ "status": "ok" }
```

### GET /health

Aggregate operational status across Soroban RPC, the subscription-charge
executor, the on-chain event listener, and testnet-reset detection.

**Auth Required:** No for the aggregate status. The dependency breakdown
requires the `X-Health-Detail-Key` header to match the server's
`HEALTH_DETAIL_SECRET` (compared with a constant-time check); with no secret
configured, nobody — not even a correct guess — gets the detail.

**Response (no/invalid `X-Health-Detail-Key`):**
```json
{ "status": "ok" }
```

**Response (valid `X-Health-Detail-Key`):**
```json
{
  "status": "ok",
  "timestamp": "2024-01-01T00:00:00.000Z",
  "network": "ok",
  "dependencies": {
    "sorobanRpc": { "status": "ok", "...": "..." },
    "subscriptionExecutor": { "status": "ok", "...": "..." },
    "eventListener": { "status": "ok", "gapDetected": false, "...": "..." },
    "network": { "status": "ok", "...": "..." }
  }
}
```

**`status` values:** `ok`, `degraded` (Soroban RPC down, executor degraded, or
an event-listener cursor gap was detected and recovered from), or `unhealthy`
(executor unhealthy, or a testnet reset was detected — see
`docs/testnet-troubleshooting.md`).

### GET /health/executor

Subscription-charge executor status in isolation.

**Auth Required:** No for the aggregate status; same `X-Health-Detail-Key`
header as above for the balance/error detail.

**Response (no/invalid key):**
```json
{ "status": "ok" }
```

**Response (valid key):**
```json
{
  "status": "ok",
  "timestamp": "2024-01-01T00:00:00.000Z",
  "subscriptionExecutor": {
    "status": "ok",
    "lastRunAt": "2024-01-01T00:00:00.000Z",
    "recentCharges": { "success": 10, "failure": 0 }
  }
}
```

**Notes:**
- `subscriptionExecutor.status` of `disabled` is reported as `ok` here, for
  backward compatibility with existing monitors.

---

## Error Codes

Common error codes returned by the API:

- `UNAUTHORIZED`: Authentication required or failed (HTTP 401)
- `FORBIDDEN`: Insufficient permissions (HTTP 403)
- `NOT_FOUND`: Resource not found (HTTP 404)
- `CONFLICT`: Resource already exists or conflict with current state (HTTP 409)
- `BAD_REQUEST`: Invalid request parameters (HTTP 400)
- `UNPROCESSABLE_ENTITY`: Request is well-formed but semantically invalid, e.g. fails a business-rule check the schema can't express (HTTP 422)
- `VALIDATION_ERROR`: Malformed JSON body or failed schema validation
- `PAYLOAD_TOO_LARGE`: JSON body exceeds the explicit 100kb limit (HTTP 413)
- `UNSUPPORTED_CHARSET` / `UNSUPPORTED_ENCODING`: Body encoding is not accepted (HTTP 415)
- `TOO_MANY_REQUESTS`: Rate limit exceeded (HTTP 429)
- `BAD_GATEWAY`: An upstream service (e.g. Soroban RPC) failed (HTTP 502)
- `SERVICE_UNAVAILABLE`: Service temporarily unavailable, e.g. a webhook whose signing secret isn't configured (HTTP 503)
- `INTERNAL_ERROR`: Server error (HTTP 500)

Client-side body-parser errors (4xx) include `requestId` when available and are
not reported to Sentry.

---

## Rate Limiting

Several endpoints are rate-limited to prevent abuse, each with its own per-IP
and (where relevant) per-account budget. All limits are in-memory and
per-process, and each is independently configurable via environment
variables (see `getRateLimitConfig()` in `backend/src/config.ts`); the
defaults below apply unless overridden.

| Endpoint(s) | Per-IP max | Per-account max | Window | Env override prefix |
| --- | --- | --- | --- | --- |
| `POST /api/auth/challenge` | 30 | 5 (per wallet) | 60s | `AUTH_RATE_LIMIT_*`, `AUTH_CHALLENGE_RATE_LIMIT_ACCOUNT_MAX` |
| `POST /api/auth/verify` | 30 | 10 (per wallet) | 60s | `AUTH_RATE_LIMIT_*`, `AUTH_VERIFY_RATE_LIMIT_ACCOUNT_MAX` |
| `GET /api/auth/twitter`, `GET /api/auth/twitter/callback` | 30 each | — | 60s | `AUTH_RATE_LIMIT_*` |
| `POST /api/auth/magic-link` | 30 | 5 (per email) | 15 min | `MAGIC_LINK_RATE_LIMIT_*` |
| `POST /api/donations` | 60 | 20 (per sender wallet) | 60s | `DONATION_RATE_LIMIT_*` |
| `GET /health`, `/health/live`, `/health/executor` | 60 | — | 60s | `HEALTH_RATE_LIMIT_*` |
| `POST /api/account/export` | — | 5 (per authenticated user) | 60 min | not configurable via env |

Admin endpoints (`/api/admin/*`) have no rate limiting beyond the global body
and auth checks; the admin allowlist, not a limiter, is what restricts them.

A request over its limit gets `429 TOO_MANY_REQUESTS` with a `Retry-After`
header (seconds until the window clears) and a message naming the wait. There
are no `X-RateLimit-*` headers — the only rate-limit signal is the
`Retry-After` header on a `429`.

---

## Pagination

List endpoints support pagination via `page` and `limit` query parameters:
- `page`: Page number (1-indexed, default: 1)
- `limit`: Items per page (default: 20, maximum: 100)

Pagination metadata is included in responses:
```json
{
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 100,
    "totalPages": 5
  }
}
```
