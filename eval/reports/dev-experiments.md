# Figaro Eval Report (DEV SET)

> **DEV SET ONLY** — Do not cite these numbers in CV/README. Run `--set test` once after human review.

- Date: 2026-12-16
- Commit: `28f7c6b`
- Model: `deepseek-flash`
- Data source: synthetic (generated catalogs + Vietnamese chat cases)

## 1. Search Recall@10 (Postgres pg_trgm + spec separation + abbreviations)

| Tenant       | Catalog | Mode                  | Evaluated Lines | Recall@1 | Recall@10 |
| ------------ | ------: | --------------------- | --------------: | -------: | --------: |
| minh-an (A)  |     500 | With abbreviations    |             144 |   100.0% |    100.0% |
| minh-an (A)  |     500 | Without abbreviations |             144 |    99.3% |    100.0% |
| phat-dat (B) |     200 | With abbreviations    |              57 |   100.0% |    100.0% |

## 2. Multi-Tenant End-to-End Pipeline (Same Codebase, Different Industry Data)

| Tenant                 | Cases | Unmeasured | Intent Acc | Exact Order | Auto-Accept Rate |       False Auto-Accept | p50 Latency | Cost / Order |
| ---------------------- | ----: | ---------: | ---------: | ----------: | ---------------: | ----------------------: | ----------: | -----------: |
| minh-an (A, 500 SKUs)  |    20 |          0 |     100.0% |      100.0% |           100.0% | 0.0% (95% upper: 12.5%) |     1254 ms |     437 µUSD |
| phat-dat (B, 200 SKUs) |    20 |          0 |     100.0% |       90.0% |            92.3% | 0.0% (95% upper: 12.5%) |     1928 ms |     953 µUSD |

## 3. Full-Catalog Prompt vs Search-Then-Select (10 cases, deepseek-flash)

| Strategy                               | Catalog Size | Input Tokens / Case | Cache Hit Tokens / Case | Output Tokens / Case | Avg Latency | Cost / Case |
| -------------------------------------- | -----------: | ------------------: | ----------------------: | -------------------: | ----------: | ----------: |
| Full catalog in prompt                 |           50 |                1848 |                    1498 |                  144 |      689 ms |    287 µUSD |
| Full catalog in prompt                 |          200 |                6599 |                    5888 |                  165 |      816 ms |    447 µUSD |
| Full catalog in prompt                 |          500 |               16803 |                   15578 |                  154 |      743 ms |    646 µUSD |
| **Figaro Search-Then-Select (top-10)** |          500 |                1376 |                       — |                  246 |     1254 ms |    437 µUSD |
