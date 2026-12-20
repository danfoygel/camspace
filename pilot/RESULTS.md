# Price pilot: Wayback Machine vs AI recall

Goal: decide how to fill launch prices for cameras announced before 2012, where no open
dataset has them.

The sample is 50 cameras from Open Product Data, drawn at random (`sample.csv`):
- **known**: 25 cameras from 2012 on that already have a DPReview launch price, used to score accuracy
- **gap**: 25 cameras from before 2012 with no price, used to measure yield (how many get a price)

## Method A: DPReview launch news in the Wayback Machine (`wayback_prices.py`)

Until 2011, DPReview news URLs carried the date. The script lists the archived articles for the
camera's announcement day (and the day after), keeps the ones whose slug names the model, and takes
the dollar amount from a price sentence nearest a mention of the model.

| | |
|---|---|
| Yield (gap set) | **8 / 25 (32%)** |
| Correct (each checked against the quoted sentence) | **8 / 8**, after two fixes (below) |
| Speed | about 15 s per archive.org request, 4–6 requests per camera: about 25 minutes for 25 cameras |

Two fixes were needed: sentences without a price word are now ignored (two early false hits came
from DPReview's "Latest news" sidebar), and "$279.99, $199.99 and $149.99 respectively" is mapped
by the camera's position in the article slug.

Why 17 found nothing: no archived article matched on the announcement date (5), or the
article had no US price (Europe- or Japan-only press releases, "pricing not announced").
Only cameras with an exact announcement date can be looked up, so the 1,256 cameras that
come only from digicamdb (year only) are out of reach for this method.

## Method B: AI recall (`ai_recall.csv`)

Claude wrote down a launch price and confidence for all 50 cameras from memory, before
seeing the known prices or the Wayback results. The Sony a7 IV is excluded from scoring
because its price had appeared earlier in the session.

| | known set (2012+, n = 24) | gap set, checked against Wayback (n = 8) |
|---|---|---|
| exact (within 1%) | 20 | 5 |
| within 15% | 24 | 7 |
| worst error | 9% | −25% (Toshiba PDR-5300: guessed $299, actual $399) |
| median error | 0% | 0% |

Caveats: the model's training data very likely includes DPReview, so it isn't an independent
source. Its accuracy will also drop for obscure early compacts, where most estimates were marked
low confidence. The two biggest misses were both low-confidence.

## Takeaways

- **Wayback is trustworthy but low-yield.** At 32% on the gap set, running it over all
  ~1,700 pre-2012 cameras that have announcement dates would add roughly 500 prices,
  each backed by a quoted source, in about 25–30 hours of polite crawling.
- **AI recall covers everything and is mostly right**, but it can't cite anything, and its
  misses are silent. If used, store it as a separate estimated field (`msrp_estimated`) with
  confidence, never mixed into `msrp_usd`.
- A combination works well: use Wayback where it hits, AI recall elsewhere flagged as an
  estimate, and the Wayback hits as a running accuracy check on the AI values.

The 8 verified Wayback prices have been added to `data/prices_extra.csv`.
