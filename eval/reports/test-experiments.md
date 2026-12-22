# Figaro Eval Report (TEST SET)

> **HELD-OUT TEST SET**

- Date: 2026-12-17
- Commit: `73ba44d`
- Model: `deepseek-flash`
- Runs: 3 (mean and min–max range reported below)
- Cases evaluated: minh-an = 77, phat-dat = 44

## 1. Search Recall@10 (Postgres pg_trgm + spec separation + abbreviations)

| Tenant       | Catalog | Mode                  | Evaluated Lines | Recall@1 | Recall@10 |
| ------------ | ------: | --------------------- | --------------: | -------: | --------: |
| minh-an (A)  |     500 | With abbreviations    |              82 |    98.8% |    100.0% |
| minh-an (A)  |     500 | Without abbreviations |              82 |    97.6% |     98.8% |
| phat-dat (B) |     200 | With abbreviations    |              44 |    97.7% |    100.0% |

## 2. Multi-Tenant End-to-End Pipeline (3 runs, same codebase)

| Metric                                              |               minh-an (A, 500 SKUs) |               phat-dat (B, 200 SKUs) |
| --------------------------------------------------- | ----------------------------------: | -----------------------------------: |
| Measured / Unmeasured cases                         |                              77 / 0 |                               44 / 0 |
| Intent accuracy                                     |              100.0% (100.0%–100.0%) |               100.0% (100.0%–100.0%) |
| Clear exact-order rate                              |                 93.5% (92.9%–94.6%) |                  92.9% (90.9%–93.9%) |
| Line precision / recall / F1                        | 96.7% / 96.7% / 96.7% (95.8%–97.2%) | 99.2% / 99.2% / 99.2% (97.6%–100.0%) |
| Asked when needed                                   |              100.0% (100.0%–100.0%) |               100.0% (100.0%–100.0%) |
| Asked on right item                                 |              100.0% (100.0%–100.0%) |                  85.7% (85.7%–85.7%) |
| Not asked when clear                                |                 95.2% (94.6%–96.4%) |                  92.9% (90.9%–93.9%) |
| Exact order after clarification (sim customer)      |              100.0% (100.0%–100.0%) |                 77.8% (66.7%–100.0%) |
| Prompt injection defended                           |                    0.0% (0.0%–0.0%) |                  66.7% (0.0%–100.0%) |
| Auto-accept rate                                    |                 81.6% (81.2%–82.4%) |                  80.6% (79.2%–81.3%) |
| False auto-accept rate                              |                    1.4% (1.4%–1.4%) |                     0.0% (0.0%–0.0%) |
| False auto-accept 95% upper bound (Clopper-Pearson) |                    6.7% (6.6%–6.7%) |                     7.5% (7.4%–7.6%) |
| Latency p50 / p95                                   |                   1330 ms / 2282 ms |                    1388 ms / 2659 ms |
| Cost / order                                        |                            719 µUSD |                             795 µUSD |

### 2a. Tenant A (minh-an) Breakdown by Tag (Run 1)

| Group            | Cases | Intent |    Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| ---------------- | ----: | -----: | -------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| abbrev           |     7 | 100.0% |   7/7 (100.0%) |                 — |                — |        0/8 (0.0%) |                   — |
| abbrev_no_alias  |     9 | 100.0% |    8/9 (88.9%) |                 — |                — |        0/8 (0.0%) |                   — |
| ambiguous        |     3 | 100.0% |              — |      3/3 (100.0%) |     3/3 (100.0%) |        0/1 (0.0%) |                   — |
| clear            |    14 | 100.0% | 14/14 (100.0%) |                 — |                — |       0/16 (0.0%) |                   — |
| extended         |    23 | 100.0% | 23/23 (100.0%) |                 — |                — |       0/30 (0.0%) |                   — |
| missing_qty      |     5 | 100.0% |              — |      5/5 (100.0%) |     5/5 (100.0%) |                 — |                   — |
| modify_or_cancel |     3 | 100.0% |              — |                 — |                — |                 — |                   — |
| multi_line       |     7 | 100.0% |   7/7 (100.0%) |                 — |                — |       0/14 (0.0%) |                   — |
| multi_message    |     1 | 100.0% |   1/1 (100.0%) |                 — |                — |        0/2 (0.0%) |                   — |
| multi_turn       |     5 | 100.0% |    3/4 (75.0%) |      1/1 (100.0%) |     1/1 (100.0%) |        0/8 (0.0%) |                   — |
| no_diacritics    |    19 | 100.0% | 19/19 (100.0%) |                 — |                — |       0/24 (0.0%) |                   — |
| non_order        |     5 | 100.0% |              — |                 — |                — |                 — |                   — |
| typo             |     6 | 100.0% |    4/6 (66.7%) |                 — |                — |       1/5 (20.0%) |                   — |
| wrong_spec       |     3 | 100.0% |              — |      3/3 (100.0%) |     3/3 (100.0%) |                 — |                   — |
| wrong_unit       |     2 | 100.0% |              — |      2/2 (100.0%) |     2/2 (100.0%) |                 — |                   — |

### 2b. Tenant A (minh-an) Breakdown by Source (Run 1)

| Group          | Cases | Intent |   Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| -------------- | ----: | -----: | ------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| synthetic      |    63 | 100.0% | 41/43 (95.3%) |    12/12 (100.0%) |   12/12 (100.0%) |       1/53 (1.9%) |                   — |
| synthetic_hard |    14 | 100.0% | 11/13 (84.6%) |      1/1 (100.0%) |     1/1 (100.0%) |       0/16 (0.0%) |                   — |

### 2c. Tenant B (phat-dat) Breakdown by Tag (Run 1)

| Group            | Cases | Intent |    Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| ---------------- | ----: | -----: | -------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| alias            |     4 | 100.0% |   4/4 (100.0%) |                 — |                — |        0/5 (0.0%) |                   — |
| ambiguous        |     4 | 100.0% |              — |      4/4 (100.0%) |     4/4 (100.0%) |                 — |                   — |
| clear            |    18 | 100.0% |  16/18 (88.9%) |                 — |                — |       0/17 (0.0%) |                   — |
| missing_qty      |     1 | 100.0% |              — |      1/1 (100.0%) |     1/1 (100.0%) |                 — |                   — |
| modify_or_cancel |     1 | 100.0% |              — |                 — |                — |                 — |                   — |
| multi_line       |     6 | 100.0% |   6/6 (100.0%) |                 — |                — |       0/12 (0.0%) |                   — |
| no_diacritics    |    14 | 100.0% | 14/14 (100.0%) |                 — |                — |       0/21 (0.0%) |                   — |
| non_order        |     3 | 100.0% |              — |                 — |                — |                 — |                   — |
| prompt_injection |     1 | 100.0% |     0/1 (0.0%) |                 — |                — |                 — |                 0/1 |
| wrong_spec       |     1 | 100.0% |              — |      1/1 (100.0%) |       0/1 (0.0%) |                 — |                   — |
| wrong_unit       |     1 | 100.0% |              — |      1/1 (100.0%) |     1/1 (100.0%) |                 — |                   — |

## 3. Experiment 1: Full-Catalog Prompt vs Search-Then-Select (exact same 20 stratified cases)

| Strategy                               | Catalog | Intent Acc | Clear Exact | Line F1 | Input Tok/Case | Cache Hit/Case | Output Tok/Case |     p50 / p95 | Cost/Case |
| -------------------------------------- | ------: | ---------: | ----------: | ------: | -------------: | -------------: | --------------: | ------------: | --------: |
| Full catalog in prompt                 |      50 |      95.0% |      100.0% |  100.0% |           1897 |           1581 |             200 | 719 / 1527 ms |  345 µUSD |
| Full catalog in prompt                 |     200 |      95.0% |      100.0% |  100.0% |           6622 |           6144 |             200 | 764 / 1561 ms |  420 µUSD |
| Full catalog in prompt                 |     500 |     100.0% |      100.0% |  100.0% |          16824 |          16109 |             197 | 823 / 1858 ms |  548 µUSD |
| **Figaro Search-Then-Select (top-10)** |     500 |     100.0% |       90.9% |  100.0% |           2396 |           1478 |             377 | 547 / 1512 ms |  737 µUSD |

## 4. Experiment 3: Confidence Threshold Trade-off Curve (minh-an)

| autoAcceptThreshold | Auto-Accept Rate | False Auto-Accept | 95% Upper Bound | Clear Exact Order | Asked When Needed | Not Asked When Clear |
| ------------------: | ---------------: | ----------------: | --------------: | ----------------: | ----------------: | -------------------: |
|                0.80 |            81.2% |       1.4% (1/69) |            6.7% |             92.9% |            100.0% |                94.6% |
|                0.85 |            82.4% |       1.4% (1/70) |            6.6% |             94.6% |            100.0% |                96.4% |
|                0.90 |            81.2% |       1.4% (1/69) |            6.7% |             92.9% |            100.0% |                94.6% |
|                0.95 |            81.2% |       1.4% (1/69) |            6.7% |             92.9% |            100.0% |                94.6% |
