# Fleet load balance

`bin/balance.mjs` recommends where the next build jobs should go. It uses measured capacity, not a fixed host list.

## Inputs

A hosts file is either a list or `{"hosts": [...]}`. Each host needs:

| Field | Meaning |
|---|---|
| `id` | Stable host id |
| `role` | Optional. `workstation` enables the memory guard |
| `reachable` | Optional, default true |
| `threads` or `cpuCount` | Logical CPUs. Required to score the host |
| `cores` | Optional physical cores. Displayed, not used as the spare-capacity base |
| `cpuPct` | CPU busy percent, 0–100 |
| `memPct` | Memory used percent, 0–100 |
| `jobs` | Integer, or `{"total": N}` |

Preferences live in `balance.prefs.example.json`. Copy that file and edit the copy. Defaults:

- Hold a host when CPU is at least 85% or memory is at least 90%.
- Memory begins to reduce spare capacity above 70%.
- Hold new work on a `workstation` when memory is at least 75%.
- Spare capacity starts from `threads * (1 - cpuPct/100)`.
- Job counts above one job per thread apply a mild penalty, capped at 35%. CPU remains the main load signal, because idle sessions inflate job counts.
- While a host is open, recommend at least one slot so every eligible machine keeps a steady feed.
- Rank by recommended slots, then spare capacity, then thread count.

Missing CPU percent or thread count fails closed: that host is held.

## Commands

```sh
node bin/balance.mjs check --prefs balance.prefs.example.json
node bin/balance.mjs recommend --hosts hosts.json --prefs balance.prefs.example.json --assign 8 --write balance.json
```

`balance.json` is the recommendation snapshot. Any live tracker panel that shows it belongs below the collapsible Live Gantt, which stays immediately under the hero.

## What this does not do

It does not start jobs, raise caps, or invent CPU or memory numbers. A missing sample stays unknown and the host is held.
