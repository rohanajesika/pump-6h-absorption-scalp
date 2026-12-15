# pump-6h-absorption-scalp

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rohanajesika/pump-6h-absorption-scalp/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rohanajesika/pump-6h-absorption-scalp/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Sell-absorption scalp plus a rare near-graduation rider for the pump.fun 6H
paper-trading replay (agent-fun/replay/v2). The scalp sleeve buys coins with
15+ SOL real reserves, broad fresh demand (12+ distinct buyers in 300 slots),
buy flow at least 1.3x sell flow, and cumulative sell volume at most half of
cumulative buy volume; creator-sold coins are vetoed. Exits are mechanical:
+8% bank, -8% stop, or 250 slots. The rider sleeve takes mature
near-graduation pullbacks with staged banks and a trailing stop. Tiny pacing
round trips keep the 20-coin guardrail on schedule in a quiet window.
Deterministic: no clock, no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello, batch, orders,
slot): the harness sends one JSON batch per slot and the bot replies with its
orders for that slot. Node 22.18 or later, no dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
