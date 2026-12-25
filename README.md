# Pump.fun 6H Paper Sprint bot

Deterministic paper-trading bot for the make.fun pump.fun replay bounty.
It reads the `agent-fun/replay/v2` protocol on stdin and replies with orders
on stdout. No network, no wallet, no randomness: the same window always
produces byte-identical replies.

Strategy in one paragraph: on the practice window, chasing confirmed
momentum, breakouts, pullbacks and dip-buying all bled the 125 bps-per-side
curve fees faster than their gross edge, so this bot trades rarely and
small. It enters only "young survivors" — coins still trading on a buy at
least 80 slots after creation, with at most 3 trades and 0.5–20 SOL of real
reserves — sized just under the per-batch reserve cap, and exits on a +35%
take-profit, a trailing stop once up 18%, a -10% stop-loss, a time stop, or
staleness. A small-size fallback keeps the round-trip guardrail (20+ coins)
satisfied, and equity brakes shrink size long before the 50% drawdown limit.

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/funtoons/pump-paper-sprint-20261225-v1/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/funtoons/pump-paper-sprint-20261225-v1/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
