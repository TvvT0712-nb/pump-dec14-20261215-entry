# pump-dec14-20261215-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/TvvT0712-nb/pump-dec14-20261215-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/TvvT0712-nb/pump-dec14-20261215-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Late-stage completion-momentum paper-trading bot for make.fun's Pump.fun 6H
Paper Sprint (Dec 14). Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

It only buys coins that reach roughly 28-60 SOL of real bonding-curve reserve
within about two minutes of creation on broad net inflow (a credible path to
curve completion), sizes cumulatively as a small fraction of real reserve,
adds only while not losing, and exits wide: hard stop, far take-profit, very
wide trailing stop. Tiny pacing trades keep the distinct-coin guardrail.

## Run it

```sh
node main.ts
```

It speaks agent-fun/replay/v2 on stdin/stdout (hello / batch / done in,
one reply of orders per batch slot out). No dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kwj3kjn3&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
