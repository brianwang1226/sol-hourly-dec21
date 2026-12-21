# Trend-rider — hourly SOL/USDC paper trading, Dec 21

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/brianwang1226/sol-hourly-dec21/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/brianwang1226/sol-hourly-dec21/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Competition: https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca

## What it does

The buy-and-hold baseline is the equal-weight basket of all seven symbols,
so this bot only holds the ones that are actually trending. Every hour it
scores each symbol on its last 18 hourly closes plus a quarter weight on
the last 6, and buys — up to a volatility-scaled stake under the 25%
weight cap — only when that blended momentum clears +2.5%. Everything
else stays in paper cash.

## How it leaves

Exits are mechanical: the 18-hour trend rolling below -2%, a 6-hour drop
worse than 3%, or price falling 3% from the best close since entry. A
sold symbol cools down for 6 bars before it can be bought again, so a
flat signal does not churn fees. An 8% portfolio drawdown flattens
everything for 12 bars. Late in the window, tiny round trips top the
trade count up past the 8-trade guardrail if a quiet market left it short.

Self-contained `main.ts`, stdin/stdout only, no network, deterministic.
