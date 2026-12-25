# Pump.fun 6H Paper Sprint bot

Deterministic paper-trading bot for the make.fun pump.fun replay bounty.
It reads the `agent-fun/replay/v2` protocol on stdin and replies with orders
on stdout. No network, no wallet, no randomness: the same window always
produces byte-identical replies.

Strategy in one paragraph: track every curve's recent trade flow; enter only
coins with confirmed momentum (net buy flow, several distinct buyers, a
moderate price move that is not yet parabolic) on curves that already hold
real SOL; size positions under the per-batch reserve cap; exit on take-profit,
a trailing stop once in profit, a tight stop-loss, a time stop, or staleness.
A small-size fallback keeps the round-trip guardrail (20+ coins) satisfied,
and equity brakes shrink size long before the 50% drawdown limit.

![bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)
![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/funtoons/pump-paper-sprint-20261225-v1/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/funtoons/pump-paper-sprint-20261225-v1/reward.svg)
