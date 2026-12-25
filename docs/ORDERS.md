# Orders: operator-set spending guard

`src/orders.js` lets the operator allow the agent to place orders and bookings through the remote worker's logged-in browser, with a per-order limit and a per-day limit the operator chooses.

## What this is, honestly

This is an **accounting and consent guard that the model is told to use**. It is not a technical block. A browser that is already logged in to a shop can pay without ever calling this module, and nothing here can stop it. The guard only works while the model follows its tool instructions: call `order_authorize` before any checkout, and do not submit if it throws.

**The hard limit on real spend is the payment method's own limit.** Use a virtual card or a prepaid card with a spend cap, set at or below the limits below. If you need a real guarantee, that cap is the guarantee.

This module never stores payment card details and never gives them to the model. It records only merchant, amount in cents, a short description, status and times. Tool calls that include extra fields (such as a card number) are rejected.

## Config

| Name | Meaning | Default |
|---|---|---|
| `ordersPerOrderLimitUsd` | Largest single order, USD | `0` |
| `ordersDailyLimitUsd` | Largest total reserved or spent per local day, USD | `0` |
| `ordersAllowedMerchants` | Array or comma list of domains or names; a domain also allows its subdomains. Empty means any merchant | empty |

Purchases are disabled until **both** limits are above zero. USD only; other currencies are rejected. The day is the local calendar day of the machine running the agent.

## Behaviour

- `authorize({merchant, amountUsd, description, key?})` checks the limits, records the reservation in `orders.json` (atomic write), and only then returns `{id, merchant, amountUsd, authorizedAt}`. A crash cannot lose a reservation.
- Amounts are handled in integer cents; more than two decimals, zero, negative or non-finite amounts are refused.
- A repeated `key` for the same merchant and amount returns the original approval instead of reserving twice.
- `report({id, outcome})`: `completed` keeps the amount counted; `failed` releases it. `release(id)` does the same for an order that never went through.
- Only the newest 500 records are kept. `list({days})`, `totals()` and `status()` give the operator a view.
- A corrupt `orders.json` is renamed `orders.json.corrupt-<time>` and the guard starts empty (see `loadError`). Note that this resets today's total, so check the quarantined file if it happens.

## Model tools

`order_authorize({merchant, amountUsd, description, key?})` and `order_report({id, outcome: 'completed'|'failed', note?})`, via `createOrders(...).tools()`, which returns `{definitions, handlers, execute}`.
