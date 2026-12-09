"""MERIDIAN API: serves the analytics as JSON and hosts the web front end.

Run:  uvicorn src.api:app --port 8511     (from the project root)
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

sys.path.insert(0, str(Path(__file__).resolve().parent))
import analytics as a  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"

# Approximate positions of the chokepoints tracked by IMF PortWatch.
CHOKEPOINT_COORDS = {
    "Suez Canal": (30.6, 32.34), "Panama Canal": (9.1, -79.7),
    "Bab el-Mandeb Strait": (12.6, 43.3), "Malacca Strait": (2.5, 101.4),
    "Strait of Hormuz": (26.6, 56.4), "Cape of Good Hope": (-34.4, 18.5),
}

app = FastAPI(title="MERIDIAN", description="Global trade and supply-chain intelligence API")
con = a.connect()


def clean(records: list[dict]) -> list[dict]:
    """JSON can't hold NaN; turn it into null."""
    return [{k: (None if isinstance(v, float) and math.isnan(v) else v) for k, v in r.items()}
            for r in records]


def check_inputs(reporter: str, hs4: str, year: int) -> None:
    opt = a.options(con)
    if reporter not in opt["reporters"]:
        raise HTTPException(404, f"Unknown importer: {reporter}")
    if hs4 not in set(opt["commodities"].hs4):
        raise HTTPException(404, f"Unknown product: {hs4}")
    if year not in opt["years"]:
        raise HTTPException(404, f"No data for year {year}")


@app.get("/api/options")
def options():
    opt = a.options(con)
    return {"reporters": opt["reporters"], "years": opt["years"],
            "commodities": opt["commodities"].to_dict("records")}


@app.get("/api/overview")
def overview(reporter: str, hs4: str, year: int):
    check_inputs(reporter, hs4, year)
    sup = a.suppliers(con, reporter, hs4, year)
    trend = a.concentration_trend(con, reporter, hs4)
    cur = trend[trend.year == year].iloc[0]
    lat, lon = a.importer_location(con, reporter)
    return {
        "importer": {"name": reporter, "lat": lat, "lon": lon},
        "kpis": {"total_value": cur.total_value, "top_supplier": cur.top_supplier,
                 "top_share": cur.top_share, "hhi": cur.hhi, "n_suppliers": int(cur.n_suppliers)},
        "suppliers": clean(sup.to_dict("records")),
        "trend": clean(trend[["year", "hhi", "total_value", "top_share"]].to_dict("records")),
        "alternatives": clean(a.alternative_suppliers(con, reporter, hs4, year).to_dict("records")),
    }


@app.get("/api/simulate")
def simulate(reporter: str, hs4: str, year: int, supplier: str,
             cut: float = Query(0.5, ge=0, le=1)):
    check_inputs(reporter, hs4, year)
    sup = a.suppliers(con, reporter, hs4, year)
    try:
        return a.simulate_shock(sup, supplier, cut).__dict__
    except KeyError:
        raise HTTPException(404, f"{supplier} does not supply this product")


@app.get("/api/alerts")
def alerts(reporter: str | None = None):
    df = a.trade_anomalies(con)
    if reporter:
        df = df[df.reporter == reporter]
    return clean(df.head(40).to_dict("records"))


@app.get("/api/chokepoints")
def chokepoints():
    stat = a.chokepoint_status(con)
    stat["lat"] = stat.chokepoint.map(lambda c: CHOKEPOINT_COORDS[c][0])
    stat["lon"] = stat.chokepoint.map(lambda c: CHOKEPOINT_COORDS[c][1])
    stat["as_of"] = stat.as_of.dt.strftime("%Y-%m-%d")
    series = a.chokepoint_series(con, every_n_days=3)
    series["date"] = series.date.dt.strftime("%Y-%m-%d")
    return {"status": clean(stat.to_dict("records")),
            "series": {c: g[["date", "transits_7d"]].values.tolist()
                       for c, g in series.groupby("chokepoint")}}


@app.get("/api/quality")
def quality():
    return a.quality_checks(con).to_dict("records")


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")


app.mount("/", StaticFiles(directory=WEB), name="web")
