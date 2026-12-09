-- Analytical tables built from the raw tables. Run via src/build.py.

-- One row per importer x product x year x supplier country, with its share of that year's imports.
CREATE OR REPLACE TABLE fct_imports AS
WITH world AS (
    SELECT reporter_code, year, hs4, value_usd AS world_value
    FROM raw_trade WHERE partner_code = 0
)
SELECT r.reporter, t.reporter_code, t.year, t.hs4, c.commodity,
       t.partner_code, p.name AS supplier, p.iso3,
       t.value_usd, t.net_kg,
       t.value_usd / w.world_value AS share
FROM raw_trade t
JOIN world w USING (reporter_code, year, hs4)
JOIN dim_partner p USING (partner_code)
JOIN dim_reporter r USING (reporter_code)
JOIN dim_commodity c USING (hs4)
WHERE t.partner_code <> 0 AND t.value_usd > 0;

-- Supplier concentration per importer x product x year.
-- HHI = sum of squared shares (0-10,000). Above 2,500 counts as highly concentrated.
CREATE OR REPLACE TABLE fct_concentration AS
SELECT reporter, hs4, commodity, year,
       SUM(value_usd)                         AS total_value,
       COUNT(*)                               AS n_suppliers,
       ROUND(SUM(POWER(share * 100, 2)))      AS hhi,
       MAX(share)                             AS top_share,
       ARG_MAX(supplier, share)               AS top_supplier
FROM fct_imports
GROUP BY ALL;

-- Year-on-year change for each supplier (for anomaly flags).
CREATE OR REPLACE TABLE fct_supplier_yoy AS
SELECT *,
       value_usd / NULLIF(prev_value, 0) - 1 AS yoy_change
FROM (
    SELECT reporter, hs4, commodity, supplier, iso3, year, value_usd, share,
           LAG(value_usd) OVER (PARTITION BY reporter, hs4, supplier ORDER BY year) AS prev_value,
           LAG(year)      OVER (PARTITION BY reporter, hs4, supplier ORDER BY year) AS prev_year
    FROM fct_imports
);

-- Country attributes: latest GDP and Logistics Performance Index (1-5, higher is better).
CREATE OR REPLACE TABLE dim_country AS
SELECT iso3,
       ARG_MAX(value, year) FILTER (WHERE indicator = 'gdp_usd') AS gdp_usd,
       ARG_MAX(value, year) FILTER (WHERE indicator = 'lpi')     AS lpi
FROM raw_worldbank
GROUP BY iso3;

-- Daily chokepoint transits with a 7-day average and a same-period baseline from the year before.
CREATE OR REPLACE TABLE fct_chokepoint AS
SELECT chokepoint, date, n_total, n_tanker, n_container,
       AVG(n_total) OVER w7 AS transits_7d,
       AVG(n_total) OVER (PARTITION BY chokepoint ORDER BY date
                          RANGE BETWEEN INTERVAL 393 DAY PRECEDING AND INTERVAL 337 DAY PRECEDING) AS baseline_prev_year
FROM raw_chokepoint
WINDOW w7 AS (PARTITION BY chokepoint ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW);
