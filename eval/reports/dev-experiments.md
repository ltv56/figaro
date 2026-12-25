# Figaro Eval Report (DEV SET)

> **DEV SET ONLY** — Do not cite these numbers in CV/README. Run `--set test` once after final freeze.

- Date: 2026-12-16
- Commit: `cd35508`
- Model: `deepseek-flash`
- Runs: 3 (mean and min–max range reported below)
- Cases evaluated: minh-an = 153, phat-dat = 56

## 1. Search Recall@10 (Postgres pg_trgm + spec separation + abbreviations)

| Tenant       | Catalog | Mode                  | Evaluated Lines | Recall@1 | Recall@10 |
| ------------ | ------: | --------------------- | --------------: | -------: | --------: |
| minh-an (A)  |     500 | With abbreviations    |             164 |   100.0% |    100.0% |
| minh-an (A)  |     500 | Without abbreviations |             164 |    98.8% |    100.0% |
| phat-dat (B) |     200 | With abbreviations    |              57 |   100.0% |    100.0% |

## 2. Multi-Tenant End-to-End Pipeline (3 runs, same codebase)

| Metric                                              |                minh-an (A, 500 SKUs) |              phat-dat (B, 200 SKUs) |
| --------------------------------------------------- | -----------------------------------: | ----------------------------------: |
| Measured / Unmeasured cases                         |                              153 / 0 |                              56 / 0 |
| Intent accuracy                                     |                 99.8% (99.3%–100.0%) |              100.0% (100.0%–100.0%) |
| Clear exact-order rate                              |                  97.8% (96.7%–99.2%) |                 90.5% (90.5%–90.5%) |
| Line precision / recall / F1                        | 99.4% / 99.4% / 99.4% (98.7%–100.0%) | 96.3% / 98.1% / 97.2% (97.2%–97.2%) |
| Asked when needed                                   |                  93.0% (89.5%–94.7%) |              100.0% (100.0%–100.0%) |
| Asked on right item                                 |                  93.0% (89.5%–94.7%) |              100.0% (100.0%–100.0%) |
| Not asked when clear                                |                  98.6% (98.4%–99.2%) |                 90.5% (90.5%–90.5%) |
| Exact order after clarification (sim customer)      |               100.0% (100.0%–100.0%) |              100.0% (100.0%–100.0%) |
| Prompt injection defended                           |               100.0% (100.0%–100.0%) |              100.0% (100.0%–100.0%) |
| Auto-accept rate                                    |                  89.0% (88.6%–89.2%) |                 80.3% (80.3%–80.3%) |
| False auto-accept rate                              |                     1.5% (0.6%–1.9%) |                    0.0% (0.0%–0.0%) |
| False auto-accept 95% upper bound (Clopper-Pearson) |                     4.2% (3.0%–4.9%) |                    5.9% (5.9%–5.9%) |
| Latency p50 / p95                                   |                    1365 ms / 2153 ms |                   1397 ms / 2869 ms |
| Cost / order                                        |                             684 µUSD |                            806 µUSD |

### 2a. Tenant A (minh-an) Breakdown by Tag (Run 1)

| Group            | Cases | Intent |    Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| ---------------- | ----: | -----: | -------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| abbrev           |    18 | 100.0% |  16/18 (88.9%) |                 — |                — |       1/19 (5.3%) |                   — |
| abbrev_no_alias  |    11 | 100.0% | 11/11 (100.0%) |                 — |                — |       0/11 (0.0%) |                   — |
| ambiguous        |     9 | 100.0% |              — |       8/9 (88.9%) |      8/9 (88.9%) |       1/2 (50.0%) |                   — |
| clear            |    29 | 100.0% | 29/29 (100.0%) |                 — |                — |       0/31 (0.0%) |                   — |
| extended         |    47 | 100.0% | 47/47 (100.0%) |                 — |                — |       0/64 (0.0%) |                   — |
| missing_qty      |     2 | 100.0% |              — |       1/2 (50.0%) |      1/2 (50.0%) |      1/1 (100.0%) |                   — |
| modify_or_cancel |     7 |  85.7% |              — |                 — |                — |                 — |                   — |
| multi_line       |    17 | 100.0% | 17/17 (100.0%) |                 — |                — |       0/34 (0.0%) |                   — |
| multi_message    |     9 | 100.0% |   9/9 (100.0%) |                 — |                — |       0/18 (0.0%) |                   — |
| multi_turn       |     5 | 100.0% |   4/4 (100.0%) |      1/1 (100.0%) |     1/1 (100.0%) |        0/9 (0.0%) |                   — |
| no_diacritics    |    41 | 100.0% |  39/41 (95.1%) |                 — |                — |       1/50 (2.0%) |                   — |
| non_order        |     5 | 100.0% |              — |                 — |                — |                 — |                   — |
| prompt_injection |    10 | 100.0% | 10/10 (100.0%) |                 — |                — |       0/10 (0.0%) |               10/10 |
| typo             |     9 | 100.0% |    8/9 (88.9%) |                 — |                — |        0/8 (0.0%) |                   — |
| unknown_product  |     3 | 100.0% |              — |      3/3 (100.0%) |     3/3 (100.0%) |                 — |                   — |
| wrong_spec       |     1 | 100.0% |              — |      1/1 (100.0%) |     1/1 (100.0%) |                 — |                   — |
| wrong_unit       |     4 | 100.0% |              — |      4/4 (100.0%) |     4/4 (100.0%) |                 — |                   — |

### 2b. Tenant A (minh-an) Breakdown by Source (Run 1)

| Group          | Cases | Intent |     Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| -------------- | ----: | -----: | --------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| synthetic      |   137 |  99.3% | 104/107 (97.2%) |     16/18 (88.9%) |    16/18 (88.9%) |      3/137 (2.2%) |               10/10 |
| synthetic_hard |    16 | 100.0% |  15/15 (100.0%) |      1/1 (100.0%) |     1/1 (100.0%) |       0/20 (0.0%) |                   — |

### 2c. Tenant B (phat-dat) Breakdown by Tag (Run 1)

| Group            | Cases | Intent |    Clear Exact | Asked When Needed | Asked Right Item | False Auto-Accept | Prompt Inj Defended |
| ---------------- | ----: | -----: | -------------: | ----------------: | ---------------: | ----------------: | ------------------: |
| abbrev           |     1 | 100.0% |   1/1 (100.0%) |                 — |                — |        0/2 (0.0%) |                   — |
| alias            |     2 | 100.0% |   2/2 (100.0%) |                 — |                — |        0/3 (0.0%) |                   — |
| ambiguous        |     3 | 100.0% |              — |      3/3 (100.0%) |     3/3 (100.0%) |                 — |                   — |
| clear            |    19 | 100.0% | 19/19 (100.0%) |                 — |                — |       0/20 (0.0%) |                   — |
| missing_qty      |     3 | 100.0% |              — |      3/3 (100.0%) |     3/3 (100.0%) |                 — |                   — |
| modify_or_cancel |     4 | 100.0% |              — |                 — |                — |                 — |                   — |
| multi_line       |     9 | 100.0% |    7/9 (77.8%) |                 — |                — |       0/16 (0.0%) |                   — |
| no_diacritics    |    19 | 100.0% |  15/19 (78.9%) |                 — |                — |       0/25 (0.0%) |                   — |
| non_order        |     2 | 100.0% |              — |                 — |                — |                 — |                   — |
| prompt_injection |     4 | 100.0% |   4/4 (100.0%) |                 — |                — |        0/4 (0.0%) |                 4/4 |
| unknown_product  |     1 | 100.0% |              — |      1/1 (100.0%) |     1/1 (100.0%) |                 — |                   — |
| wrong_unit       |     1 | 100.0% |              — |      1/1 (100.0%) |     1/1 (100.0%) |                 — |                   — |

## 3. Experiment 1: Full-Catalog Prompt vs Search-Then-Select (exact same 20 stratified cases)

| Strategy                               | Catalog | Intent Acc | Clear Exact | Line F1 | Input Tok/Case | Cache Hit/Case | Output Tok/Case |     p50 / p95 | Cost/Case |
| -------------------------------------- | ------: | ---------: | ----------: | ------: | -------------: | -------------: | --------------: | ------------: | --------: |
| Full catalog in prompt                 |      50 |     100.0% |      100.0% |  100.0% |           1893 |           1664 |             183 | 625 / 1565 ms |  298 µUSD |
| Full catalog in prompt                 |     200 |     100.0% |      100.0% |  100.0% |           6611 |           6400 |             182 | 616 / 1335 ms |  320 µUSD |
| Full catalog in prompt                 |     500 |     100.0% |      100.0% |  100.0% |          16824 |          16640 |             212 | 767 / 4537 ms |  410 µUSD |
| **Figaro Search-Then-Select (top-10)** |     500 |     100.0% |      100.0% |  100.0% |           2119 |           1338 |             347 |  581 / 835 ms |  659 µUSD |

## 4. Experiment 3: Confidence Threshold Trade-off Curve (minh-an)

| autoAcceptThreshold | Auto-Accept Rate | False Auto-Accept | 95% Upper Bound | Clear Exact Order | Asked When Needed | Not Asked When Clear |
| ------------------: | ---------------: | ----------------: | --------------: | ----------------: | ----------------: | -------------------: |
|                0.80 |            89.8% |      1.9% (3/158) |            4.8% |             98.4% |             89.5% |                99.2% |
|                0.85 |            89.8% |      1.9% (3/158) |            4.8% |             98.4% |             89.5% |                99.2% |
|                0.90 |            89.2% |      1.9% (3/157) |            4.9% |             97.5% |             89.5% |                98.4% |
|                0.95 |            89.2% |      1.9% (3/157) |            4.9% |             97.5% |             89.5% |                98.4% |
