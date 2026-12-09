# Answer-quality evaluation (LLM as judge)

`judge.mjs` drives the **running app** over HTTP exactly like the chat page (new session → consent → upload
policy → upload reports → ask), then a judge model that is *not* the answering model (Groq `openai/gpt-oss-120b`;
`JUDGE_MODEL` overrides) scores each answer against the ground truth in `cases.json`, reading the full text of the
documents (`reference/`, written by `samples/make_samples.py`).

```bash
npm run ocr & npm start                                   # the app must be running
node --env-file=.env eval/judge.mjs                       # all cases → eval/results/<time>.md and .json
node --env-file=.env eval/judge.mjs --case B              # one case
node --env-file=.env eval/judge.mjs --rejudge eval/results/<run>.json   # score saved answers again (no app calls)
```

Each answer gets relevance, correctness (ground-truth facts present), faithfulness (nothing beyond the documents),
language and "must not" checks (e.g. giving the customer's own mobile as the helpline, applying a co-pay to the wrong
member). **Pass** = all three scores ≥ 4, right language, no must-not violated. A retrieval check (no LLM) also
records whether the passages sent to the model contained the words the answer needs.

Uses the real Gemini / Groq free tiers: a full run is ~26 chat calls + 26 judge calls. On a free tier the first
Gemini model may be out of daily quota; the app then answers with the next model in its chain (shown per answer).

## Cases (fictional documents in `samples/`)
| Case | Documents | What it probes |
|---|---|---|
| A | 1-page health policy, discharge + bill PDF, lab report image | room-rent limit, estimate, exclusions list, missing helpline, Telugu, refusal |
| B | 4-page family floater (tables), knee replacement PDF, dengue bill **phone photo**, **scanned** discharge | waiting period vs dates, member-specific co-pay, ICU limit, proportionate deduction, claim documents, Hindi |
| C | **Life** policy + hospital bill | not treating a life policy as hospital cover |
| D | scheme card **photo + PDF as one policy**, **scanned** cataract discharge | photo next to a PDF, scheme rules, Kannada, Tamil |

## Results on 2026-12-09 (before → after the fixes)
Free-tier daily caps meant no single judge could score every run, so each comparison uses one judge for both sides.

| Judge | Before | After |
|---|---|---|
| `openai/gpt-oss-120b` (strictest) | 13/26 | — (daily cap reached) |
| `qwen/qwen3.8-27b` | 18/26 | 20/26 (3 of the 6 failures were answers cut off by Gemini 503s, since fixed) |
| `openai/gpt-oss-20b` | 20/26 | **23/26** |

Retrieval check (the passages the answer needs were sent to the model): 10/22 → 21/22.

Now right that were wrong: the exclusions list (one was missing), the knee replacement inside the 24-month waiting
period, the 20% co-pay wrongly applied to a 56-year-old, the scheme card's validity (the card photo was dropped when
uploaded with a PDF), and Kannada / Tamil answers (not supported before).
Of the 3 remaining "fails" with gpt-oss-20b, 2 are judge mistakes (the answers contain the facts it says are missing);
the third, the dengue estimate, applied the proportionate deduction to medicines and was fixed afterwards (rule 10:
go through the bill item by item); two re-runs then gave ₹51,900 with medicines paid in full.
The user's own 33-page life policy (not in the repo) was also checked by hand: the maturity date, yearly income and
premium term were answered "not in the documents" before, and are now answered from the schedule on page 6.
