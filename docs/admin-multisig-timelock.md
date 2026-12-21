# SupportMe Smart Contract Governance: Multi-Signature & Timelock Administration

This runbook documents the multi-signature (M-of-N) threshold and timelock governance mechanisms for managing sensitive administrative actions across the SupportMe Soroban smart contracts (`donation` and `creator-registry`).

---

## 1. Governance Overview

To protect user funds and creator registry records against single-key compromise or unauthorized parameter changes, high-risk administrative operations require:
1. **Multi-Signature Approval**: Proposals require a configurable threshold ($M$-of-$N$) of authorized admin signatures before execution.
2. **Timelock Delay**: A mandatory delay period ($\text{ETA} = \text{creation\_timestamp} + \text{delay\_secs}$) before an approved proposal can be executed on-chain.
3. **Emergency Circuit Breaker**: Any single authorized admin can execute an immediate `emergency_pause` to freeze contract state in response to an active threat.
4. **Proposal Expiry**: Proposals expire after 7 days (`ADMIN_PROPOSAL_TTL_SECONDS = 604,800` seconds). Expired proposals cannot be approved or executed.
5. **Proposal Cancellation**: A proposal's original creator can unilaterally cancel it via `cancel_admin_action`. Other admins can also cancel a proposal once a threshold of non-proposer admins approve cancellation. Cancelled proposals can never be executed.
6. **Dynamic Approval Recount**: Approvals are recounted against the current admin set at execution time. If an admin who approved a proposal is later removed via `RemoveAdmin`, their approval no longer counts toward the threshold.

The direct setters `set_executor`, `add_allowed_token`, `remove_allowed_token`,
`set_min_donation`, `set_max_donation`, and the registry's
`set_donation_contract` require threshold 1 and a zero timelock. Otherwise
they return `MultiSigRequired` and the equivalent proposal follows the
configured approvals and delay. The proposal creator supplies the first
approval, so a threshold-1 proposal needs only execution after its ETA.

---

## 2. High-Risk Administrative Actions

Administrative actions are divided by contract support:

### Actions Supported on Both Contracts
- `AddAdmin(Address)`: Adds a new trusted address to the contract admin list. JSON: `{"AddAdmin": "<NEW_ADMIN_ADDRESS>"}`
- `RemoveAdmin(Address)`: Revokes admin privileges from an address. JSON: `{"RemoveAdmin": "<ADMIN_ADDRESS>"}`
- `SetThreshold(u32)`: Adjusts the signature threshold ($M$). JSON: `{"SetThreshold": 2}`
- `SetTimelockDelay(u64)`: Raises or lowers the delay (in seconds) applied to future admin proposals. Must not exceed the 7-day proposal lifetime (`ADMIN_PROPOSAL_TTL_SECONDS`), otherwise proposals would expire before their ETA. JSON: `{"SetTimelockDelay": 86400}`. Emits `TimelockChangedEvent` (`timelock_chg`).
- `SetDonationContract(Address)`: On `creator-registry` only, updates the authorized donation contract address. JSON: `{"SetDonationContract": "<DONATION_CONTRACT_ADDRESS>"}`
- `SetRegistry(Address)`: On `donation` only, updates the creator-registry address used for donation recording. JSON: `{"SetRegistry": "<REGISTRY_CONTRACT_ADDRESS>"}`. The donation contract also accepts the legacy `SetDonationContract` variant when executing proposals stored before this naming correction.

### Donation-Contract-Only Actions
The following actions are supported exclusively by the `donation` contract (and rejected with `UnsupportedAction` by `creator-registry`):
- `SetExecutor(Address)`: Configures or rotates the off-chain auto-charge executor address. JSON: `{"SetExecutor": "<NEW_EXECUTOR_ADDRESS>"}`
- `Pause`: Suspends contract transfers and subscription operations. JSON: `"Pause"`
- `Unpause`: Resumes contract operations. JSON: `"Unpause"`
- `AddAllowedToken(Address)`: Adds a Stellar SAC token address to the donation allowlist. JSON: `{"AddAllowedToken": "<TOKEN_ADDRESS>"}`
- `RemoveAllowedToken(Address)`: Removes a token from the allowlist. JSON: `{"RemoveAllowedToken": "<TOKEN_ADDRESS>"}`
- `SetMinDonation(i128)`: Sets the minimum donation guardrail in stroops (0 disables). JSON: `{"SetMinDonation": 10000000}`
- `SetMaxDonation(i128)`: Sets the maximum donation guardrail in stroops (0 disables). JSON: `{"SetMaxDonation": 1000000000}`

### Creator Registry Username Revocation

`RevokeUsername(Address, String)` releases the specified creator's current
username. The proposal must supply the creator address and the exact name
that should be released. The registry checks both at proposal creation and
execution. A creator who renames while the proposal waits keeps the new name.

The released name is available for registration. The creator's donation totals,
registration timestamp, and funding goal stay with the original address. The
same creator can register an available name again. If an admin releases a name
for a key rotation, the new wallet must sign its own registration and the open
name can be claimed by another wallet first.

### Admin Set Size Limit (`MAX_ADMINS`)

Both contracts cap the admin set at `MAX_ADMINS = 20` (`contracts/common`). The cap is enforced in three places: the constructor (an oversized list fails with `TooManyAdmins`; `validate_admin_set` asserts it again as a backstop, before its quadratic duplicate scan), `AddAdmin` proposal validation, and the `AddAdmin` execution arm (the set can fill up between proposal and execution). `TooManyAdmins` is code 36 on `DonationError` and 31 on `RegistryError`; it was appended without renumbering.

Why 20: `execute_admin_action` and `cancel_admin_action` recount votes with one persistent read per admin, `is_admin` scans the whole admin vector, and that vector lives in instance storage, which is loaded on every invocation. Soroban limits the ledger entries a transaction may read or footprint, so an unbounded set could make governance (including `RemoveAdmin`) unexecutable. At 20 admins the worst-case execution (every admin has approved) measures about 1.1M CPU instructions, 0.43M bytes of memory and 45 ledger read entries in the test host. The `test_execute_at_max_admins_stays_within_budget` tests in each contract assert ceilings of 2.5M CPU, 1M memory and 70 read entries (the network limit is 100 read entries), so a regression shows up in CI. To make room for a new admin once at the cap, propose `RemoveAdmin` first.

---

## 3. Operations Runbook

### Step 1: Propose an Administrative Action
An authorized admin constructs and submits a proposal transaction using `stellar contract invoke`:

```bash
stellar contract invoke \
  --id <DONATION_CONTRACT_ID> \
  --source-account <ADMIN_1_KEY> \
  --network testnet \
  -- \
  propose_admin_action \
  --proposer <ADMIN_1_ADDRESS> \
  --action '{"SetExecutor": "<NEW_EXECUTOR_ADDRESS>"}'
```

*Output:* Returns the `proposal_id` (e.g. `0`) and emits a `ProposalCreatedEvent`.

The action is checked against the contract's current state before it is stored, so an invalid payload fails here instead of after the approvals and the timelock. Nothing is stored when a check fails:

| Proposed action | Rejected when | Error |
| --- | --- | --- |
| `SetThreshold(n)` | `n` is 0 or above the current admin count | `InvalidThreshold` |
| `AddAdmin(a)` | `a` is already an admin | `AdminAlreadyExists` |
| `AddAdmin(a)` | the admin set already holds `MAX_ADMINS` (20) admins | `TooManyAdmins` |
| `RemoveAdmin(a)` | `a` is not an admin | `AdminNotFound` |
| `RemoveAdmin(a)` | `a` is the last admin | `CannotRemoveAllAdmins` |
| `RemoveAdmin(a)` | the remaining admins would be fewer than the threshold | `ThresholdExceedsAdmins` |
| `SetMinDonation(x)` / `SetMaxDonation(x)` (donation only) | `x` is negative | `InvalidAmount` |
| `SetMinDonation(x)` / `SetMaxDonation(x)` (donation only) | the new bound would put the minimum above a non-zero maximum | `InvalidDonationLimits` |
| `SetTimelockDelay(x)` | `x` is longer than the 7-day proposal lifetime (`ADMIN_PROPOSAL_TTL_SECONDS`) | `InvalidTimelockDelay` |

Execution still enforces these conditions, because the admin set, threshold, donation limits or proposal lifetime can change while a proposal waits. An `AddAdmin` or `RemoveAdmin` that would change nothing by then fails with `AdminAlreadyExists`, `AdminNotFound` or (for `AddAdmin` when other proposals already filled the set) `TooManyAdmins` and stays unexecuted, so it can be cancelled.

---

### Step 2: Co-Signers Approve the Proposal
Additional admins review the proposal on-chain and submit approvals until the required signature threshold ($M$) is reached:

```bash
stellar contract invoke \
  --id <DONATION_CONTRACT_ID> \
  --source-account <ADMIN_2_KEY> \
  --network testnet \
  -- \
  approve_admin_action \
  --admin <ADMIN_2_ADDRESS> \
  --proposal_id 0
```

---

### Step 3: Execute the Proposal After Timelock
Once the threshold is satisfied, the ledger timestamp reaches $\ge \text{ETA}$, and the proposal has not expired ($\le \text{expires\_at}$):

```bash
stellar contract invoke \
  --id <DONATION_CONTRACT_ID> \
  --source-account <ADMIN_1_KEY> \
  --network testnet \
  -- \
  execute_admin_action \
  --executor <ADMIN_1_ADDRESS> \
  --proposal_id 0
```

---

### Step 4: Cancel a Proposal (Optional)
The proposer can unilaterally cancel their own proposal before execution. Other admins can also cancel once $M$ current admins call `cancel_admin_action`:

```bash
stellar contract invoke \
  --id <DONATION_CONTRACT_ID> \
  --source-account <ADMIN_1_KEY> \
  --network testnet \
  -- \
  cancel_admin_action \
  --caller <ADMIN_1_ADDRESS> \
  --proposal_id 0
```

---

## 4. Emergency Procedures

### Immediate Emergency Pause
In the event of a suspected security event or anomaly, any single authorized admin can immediately pause the donation contract:
```bash
stellar contract invoke \
  --id <DONATION_CONTRACT_ID> \
  --source-account <ANY_ADMIN_KEY> \
  --network testnet \
  -- \
  emergency_pause \
  --admin <ADMIN_ADDRESS>
```

### Unpausing the Contract
Resuming operations requires the full multi-sig proposal and execution flow (`propose_admin_action` with `"Unpause"`), but **`Unpause` proposals skip the timelock delay**: their `eta` is set to the proposal's creation time, so execution only waits on reaching the approval `threshold`, not on `timelock_delay`. This is intentional asymmetry: `emergency_pause` lets a single admin halt the contract instantly, so the rest of the admin set must be able to recover just as fast once enough of them agree, rather than being locked out for the full timelock by one compromised or mistaken key. A single admin still cannot unpause alone — the threshold check in `execute_admin_action` applies to `Unpause` exactly as it does to every other action.

Calling `emergency_pause` while the contract is already paused is a no-op: it does not re-set `PAUSED_KEY` and does not publish a second `PauseChangedEvent`, so indexers don't see duplicate pause events for repeated calls.
