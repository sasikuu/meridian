"""Query functions used by the app and the tests. All numbers come from the DuckDB tables."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import duckdb
import pandas as pd

DB = Path(__file__).resolve().parents[1] / "data" / "meridian.duckdb"

# Comtrade reports Taiwan as "Other Asia, nes"; show both so readers aren't confused.
DISPLAY_NAMES = {"Other Asia, nes": "Other Asia, nes (Taiwan)"}
REPORTER_ISO3 = {"India": "IND", "Japan": "JPN"}


def connect(path: Path | str = DB) -> duckdb.DuckDBPyConnection:
    return duckdb.connect(str(path), read_only=True)


def _q(con, sql: str, params: list | None = None) -> pd.DataFrame:
    # A cursor per query keeps this safe when the API serves requests on several threads.
    cur = con.cursor()
    try:
        df = cur.execute(sql, params or []).df()
    finally:
        cur.close()
    for col in ("supplier", "top_supplier"):
        if col in df:
            df[col] = df[col].replace(DISPLAY_NAMES)
    return df


def options(con) -> dict:
    return {
        "reporters": _q(con, "SELECT reporter FROM dim_reporter ORDER BY 1").reporter.tolist(),
        "commodities": _q(con, "SELECT hs4, commodity FROM dim_commodity ORDER BY hs4"),
        "years": _q(con, "SELECT DISTINCT year FROM fct_imports ORDER BY 1").year.tolist(),
    }


def suppliers(con, reporter: str, hs4: str, year: int) -> pd.DataFrame:
    return _q(con, """
        SELECT supplier, i.iso3, value_usd, share, c.lpi, g.lat, g.lon
        FROM fct_imports i LEFT JOIN dim_country c USING (iso3) LEFT JOIN dim_geo g USING (iso3)
        WHERE reporter = ? AND hs4 = ? AND year = ?
        ORDER BY value_usd DESC""", [reporter, hs4, year])


def concentration_trend(con, reporter: str, hs4: str) -> pd.DataFrame:
    return _q(con, """SELECT * FROM fct_concentration
                      WHERE reporter = ? AND hs4 = ? ORDER BY year""", [reporter, hs4])


def hhi(shares: pd.Series) -> float:
    """Herfindahl-Hirschman index on a 0-10,000 scale from fractional shares."""
    s = shares / shares.sum()
    return float(((s * 100) ** 2).sum())


@dataclass
class Shock:
    supplier: str
    cut: float                 # fraction of that supplier's volume lost, 0-1
    lost_value: float          # USD of imports no longer arriving
    lost_share: float          # fraction of total imports lost
    hhi_before: float
    hhi_after_replaced: float  # if other suppliers make up the gap pro rata
    replacement_needed_from_top_alt: float | None  # x-fold growth needed from the largest other supplier


def simulate_shock(sup: pd.DataFrame, supplier: str, cut: float) -> Shock:
    """Remove `cut` of one supplier's imports and report the exposure.

    Deliberately simple and transparent: it measures how much trade is at risk and how
    concentrated the market becomes if others fill the gap in proportion to their current size.
    It does not model prices, contracts or spare capacity.
    """
    if not 0 <= cut <= 1:
        raise ValueError("cut must be between 0 and 1")
    if supplier not in set(sup.supplier):
        raise KeyError(supplier)
    total = sup.value_usd.sum()
    row = sup.loc[sup.supplier == supplier].iloc[0]
    lost = row.value_usd * cut

    after = sup.set_index("supplier").value_usd.copy()
    after[supplier] -= lost
    others = after.drop(supplier)
    if others.sum() > 0:
        after[others.index] += lost * others / others.sum()

    rest = sup[sup.supplier != supplier]
    top_alt = rest.value_usd.max() if len(rest) else None
    return Shock(
        supplier=supplier, cut=cut, lost_value=float(lost), lost_share=float(lost / total),
        hhi_before=hhi(sup.value_usd), hhi_after_replaced=hhi(after),
        replacement_needed_from_top_alt=(float((top_alt + lost) / top_alt) if top_alt else None),
    )


def alternative_suppliers(con, reporter: str, hs4: str, year: int, max_share: float = 0.05) -> pd.DataFrame:
    """Countries that already export this product to the *other* importer in the dataset
    but supply little or nothing to this one: proven exporters worth looking at."""
    return _q(con, """
        WITH here AS (SELECT iso3, share FROM fct_imports WHERE reporter = ? AND hs4 = ? AND year = ?),
             there AS (SELECT reporter AS other_market, supplier, iso3, value_usd, share
                       FROM fct_imports WHERE reporter <> ? AND hs4 = ? AND year = ?)
        SELECT t.supplier, t.iso3, t.other_market,
               t.value_usd AS value_to_other_market, t.share AS share_of_other_market,
               COALESCE(h.share, 0) AS current_share_here, c.lpi, g.lat, g.lon
        FROM there t LEFT JOIN here h USING (iso3) LEFT JOIN dim_country c USING (iso3)
             LEFT JOIN dim_geo g USING (iso3)
        WHERE COALESCE(h.share, 0) < ? AND t.iso3 <> ?   -- skip the importer's own re-imports
        ORDER BY t.value_usd DESC
        LIMIT 15""", [reporter, hs4, year, reporter, hs4, year, max_share, REPORTER_ISO3.get(reporter, "")])


def trade_anomalies(con, min_value: float = 50e6) -> pd.DataFrame:
    """Supplier flows that at least doubled or at least halved year on year, among sizeable flows."""
    return _q(con, """
        SELECT reporter, commodity, supplier, prev_year, year, prev_value, value_usd, yoy_change
        FROM fct_supplier_yoy
        WHERE prev_year = year - 1
          AND GREATEST(value_usd, prev_value) >= ?
          AND (yoy_change >= 1 OR yoy_change <= -0.5)
        ORDER BY ABS(value_usd - prev_value) DESC""", [min_value])


def chokepoint_status(con) -> pd.DataFrame:
    """Latest 7-day average transits vs the same weeks one year earlier."""
    return _q(con, """
        SELECT chokepoint, date AS as_of, transits_7d, baseline_prev_year,
               transits_7d / NULLIF(baseline_prev_year, 0) - 1 AS change_vs_last_year
        FROM fct_chokepoint
        QUALIFY date = MAX(date) OVER (PARTITION BY chokepoint)
        ORDER BY change_vs_last_year""")


def chokepoint_series(con, every_n_days: int = 1) -> pd.DataFrame:
    return _q(con, """SELECT chokepoint, date, transits_7d FROM fct_chokepoint
                      WHERE date_diff('day', DATE '2022-01-01', date::DATE) % ? = 0
                      ORDER BY date""", [every_n_days])


def importer_location(con, reporter: str) -> tuple[float, float]:
    row = _q(con, "SELECT lat, lon FROM dim_geo WHERE iso3 = ?", [REPORTER_ISO3[reporter]]).iloc[0]
    return float(row.lat), float(row.lon)


def quality_checks(con) -> pd.DataFrame:
    return _q(con, "SELECT * FROM quality_checks")
