"""Build analytical tables from raw tables and run data-quality checks.

Run:  python src/build.py
"""
from pathlib import Path

import duckdb
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / "data" / "meridian.duckdb"

# Each check returns the number of offending rows; 0 means pass.
CHECKS = {
    "duplicate trade rows":
        """SELECT COUNT(*) FROM (SELECT 1 FROM raw_trade
           GROUP BY reporter_code, year, hs4, partner_code HAVING COUNT(*) > 1)""",
    "suppliers don't add up to world total (>0.1% off)":
        """SELECT COUNT(*) FROM (
             SELECT SUM(value_usd) FILTER (WHERE partner_code <> 0) AS s,
                    MAX(value_usd) FILTER (WHERE partner_code = 0)  AS w
             FROM raw_trade GROUP BY reporter_code, year, hs4)
           WHERE w IS NULL OR ABS(s / w - 1) > 0.001""",
    "trade rows with unknown partner code":
        """SELECT COUNT(*) FROM raw_trade t LEFT JOIN dim_partner p USING (partner_code)
           WHERE p.partner_code IS NULL""",
    "negative trade values":
        "SELECT COUNT(*) FROM raw_trade WHERE value_usd < 0",
    "importer-product-years with no data":
        """SELECT COUNT(*) FROM dim_reporter r, dim_commodity c, range(2018, 2024) y(year)
           WHERE NOT EXISTS (SELECT 1 FROM raw_trade t WHERE t.reporter_code = r.reporter_code
                             AND t.hs4 = c.hs4 AND t.year = y.year AND t.partner_code = 0)""",
    "chokepoint days missing since 2022-01-01":
        """SELECT COALESCE(SUM(date_diff('day', DATE '2022-01-01', last_day) + 1 - n), 0) FROM (
             SELECT chokepoint, MAX(date)::DATE AS last_day, COUNT(DISTINCT date) AS n
             FROM raw_chokepoint GROUP BY 1)""",
}


def main() -> None:
    con = duckdb.connect(str(DB))
    con.execute((ROOT / "src" / "models.sql").read_text())
    for t in ["fct_imports", "fct_concentration", "fct_supplier_yoy", "dim_country", "fct_chokepoint"]:
        n = con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        print(f"{t:18s} {n:>7,} rows")

    results = []
    for name, sql in CHECKS.items():
        bad = con.execute(sql).fetchone()[0]
        results.append((name, bad))
        print(f"[{'PASS' if bad == 0 else 'FAIL'}] {name}: {bad}")
    checks_df = pd.DataFrame(results, columns=["check_name", "failing_rows"])
    con.execute("CREATE OR REPLACE TABLE quality_checks AS SELECT * FROM checks_df")
    con.close()


if __name__ == "__main__":
    main()
