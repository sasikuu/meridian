# MERIDIAN: Global Trade & Supply-Chain Intelligence

MERIDIAN shows how dependent a country is on a few foreign suppliers for critical products, what happens if one of them stops shipping, and which countries could fill the gap. It combines three free public datasets in one interactive map.

![MERIDIAN screenshot](docs/screenshot.png)

## What it does

| Feature | How it works |
|---|---|
| **Supplier map** | Animated flows from every supplier country to the importer, sized by trade value |
| **Concentration score** | Herfindahl-Hirschman Index (HHI) per product and year; above 2,500 = highly concentrated |
| **Disruption simulator** | Cut a supplier by X% and see the trade at risk, the share of total imports, how much the next-largest supplier would need to grow, and the new HHI if others fill the gap |
| **Alternative suppliers** | Countries already exporting the product to the other importer in the dataset, but supplying under 5% here: proven exporters worth evaluating |
| **Trade alerts** | Supplier flows over $50M that doubled or halved year on year |
| **Shipping chokepoints** | Daily ship transits through Suez, Panama, Bab el-Mandeb, Hormuz, Malacca and the Cape, compared with the same weeks a year earlier |
| **Data quality** | Six checks run on every build and shown in the app |

## Findings from the data

- **India's lithium-battery imports** (HS 8507, 2023): **81%** from China, HHI **6,693**. A 50% cut from China puts **$1.55B (41%)** of imports at risk, and South Korea, the next-largest supplier, would need to grow **7.9×** to replace it.
- **India's crude imports from Russia** went from **$2.3B in 2021 to $25.5B in 2022** (about 11×), the biggest swing in the dataset.
- **Japan's palm oil**: **85%** from Malaysia, the most concentrated product-importer pair in the dataset.
- **Red Sea rerouting**: average daily transits through Bab el-Mandeb fell from **76 (Jun–Nov 2023) to 31 (Jun–Nov 2024)**, while Cape of Good Hope transits rose from **53 to 90**.
- **Strait of Hormuz**: PortWatch's latest data (week to 6 Dec 2026) shows about **3 transits/day, against about 60** in the same weeks of 2025.

## Architecture

```
UN Comtrade API ─┐
World Bank API ──┼─► src/ingest.py ──► DuckDB raw tables ──► src/models.sql ──► analytical tables
IMF PortWatch ───┘   (cached JSON)                          + src/build.py (quality checks)
                                                                           │
                                         src/analytics.py (query + simulation logic)
                                                                           │
                                         src/api.py (FastAPI, JSON endpoints)
                                                                           │
                                         web/ (MapLibre + deck.gl + ECharts front end)
```

- **Ingestion**: one request per importer, year and product group, with retries on rate limits and an on-disk cache. It fails loudly if the free API's 500-row cap would cut data off.
- **Modelling**: SQL in DuckDB builds a supplier fact table with shares, concentration per product and year, year-on-year changes, and 7-day chokepoint averages with a prior-year baseline.
- **Quality checks**: no duplicates; supplier totals match the reported world total within 0.1%; no unknown partner codes; no negative values; every importer × product × year present; no missing chokepoint days.
- **API**: `/api/overview`, `/api/simulate`, `/api/alerts`, `/api/chokepoints`, `/api/quality`, with input validation (404 for unknown inputs, 422 for out-of-range values).
- **Front end**: plain HTML, CSS and JavaScript with no build step. deck.gl draws the flows and chokepoints on a MapLibre basemap, and ECharts draws the charts.

## Run it

```bash
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
# stop the API server first if it is running (it holds the database open)
python src/ingest.py      # downloads data (about 1 min first time, cached afterwards)
python src/build.py       # builds tables and runs quality checks
pytest -q                 # 11 tests
uvicorn src.api:app --port 8511
# open http://localhost:8511
```

## Limits (stated honestly)

- Comtrade's free preview API allows one year and 500 rows per request, so the app covers **2 importers (India, Japan) × 6 products × 2018–2023**.
- The simulator measures exposure. It does **not** model prices, contracts, stockpiles or suppliers' spare capacity.
- Arcs connect capital cities to show trade relationships, not actual shipping routes.
- "Alternative suppliers" uses exports to the other importer as evidence of capacity. It is a starting list, not a recommendation.
- Comtrade reports Taiwan as "Other Asia, nes".

## Data sources

- [UN Comtrade](https://comtradeplus.un.org/): international merchandise trade statistics
- [World Bank Open Data](https://data.worldbank.org/): GDP, Logistics Performance Index, country coordinates
- [IMF PortWatch](https://portwatch.imf.org/): daily chokepoint transit counts
