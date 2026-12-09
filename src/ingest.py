"""Download raw data from three free public sources and load it into DuckDB.

Sources
- UN Comtrade public preview API: annual imports by partner country (HS 4-digit)
- World Bank API: GDP and Logistics Performance Index per country
- IMF PortWatch: daily ship transits through major maritime chokepoints

Raw responses are cached in data/raw/ so re-runs don't hit the APIs again.
Run:  python src/ingest.py
"""
from __future__ import annotations

import json
import time
from pathlib import Path

import duckdb
import pandas as pd
import requests

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
DB = ROOT / "data" / "meridian.duckdb"

REPORTERS = {699: "India", 392: "Japan"}          # importing countries we analyse
YEARS = list(range(2018, 2024))                    # Comtrade preview: one year per call
COMMODITIES = {
    "8541": "Semiconductor devices & solar cells",
    "8542": "Integrated circuits",
    "8507": "Lithium & other batteries",
    "2709": "Crude petroleum",
    "3004": "Packaged medicines",
    "1511": "Palm oil",
}
CHOKEPOINTS = ["Suez Canal", "Panama Canal", "Bab el-Mandeb Strait",
               "Malacca Strait", "Strait of Hormuz", "Cape of Good Hope"]

COMTRADE = "https://comtradeapi.un.org/public/v1/preview/C/A/HS"
PARTNERS = "https://comtradeapi.un.org/files/v1/app/reference/partnerAreas.json"
WB = "https://api.worldbank.org/v2/country/all/indicator/{ind}?format=json&date=2018:2023&per_page=20000"
PORTWATCH = ("https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/"
             "Daily_Chokepoints_Data/FeatureServer/0/query")


def cached_get(name: str, url: str, params: dict | None = None, pause: float = 1.2) -> dict:
    """GET a JSON URL once and cache it on disk; retry politely on rate limits."""
    path = RAW / f"{name}.json"
    if path.exists():
        return json.loads(path.read_text())
    for attempt in range(5):
        r = requests.get(url, params=params, timeout=60)
        if r.status_code == 429:
            time.sleep(5 * (attempt + 1))
            continue
        r.raise_for_status()
        data = r.json()
        path.write_text(json.dumps(data))
        time.sleep(pause)
        return data
    raise RuntimeError(f"Gave up on {url}")


def fetch_trade() -> pd.DataFrame:
    rows = []
    groups = [list(COMMODITIES)[:3], list(COMMODITIES)[3:]]   # keep each call under the 500-row cap
    for rep in REPORTERS:
        for year in YEARS:
            for gi, cmds in enumerate(groups):
                d = cached_get(f"comtrade_{rep}_{year}_{gi}", COMTRADE, {
                    "reporterCode": rep, "period": year, "flowCode": "M",
                    "cmdCode": ",".join(cmds), "partnerCode": ""})
                if d.get("error"):
                    raise RuntimeError(d["error"])
                if d.get("count", 0) >= 500:
                    raise RuntimeError(f"Row cap hit for {rep} {year} {cmds}; split the group")
                rows.extend(d["data"])
    df = pd.DataFrame(rows)
    # keep only the overall totals (no breakdown by customs regime / transport mode / 2nd partner)
    df = df[(df.customsCode == "C00") & (df.motCode == 0) & (df.partner2Code == 0)]
    return df[["reporterCode", "refYear", "cmdCode", "partnerCode", "primaryValue", "netWgt"]].rename(
        columns={"reporterCode": "reporter_code", "refYear": "year", "cmdCode": "hs4",
                 "partnerCode": "partner_code", "primaryValue": "value_usd", "netWgt": "net_kg"})


def fetch_partners() -> pd.DataFrame:
    d = cached_get("partner_areas", PARTNERS)
    df = pd.DataFrame(d["results"])
    return pd.DataFrame({"partner_code": df.PartnerCode, "name": df.PartnerDesc,
                         "iso3": df.PartnerCodeIsoAlpha3, "is_group": df.isGroup})


def fetch_worldbank() -> pd.DataFrame:
    out = []
    for ind, col in [("NY.GDP.MKTP.CD", "gdp_usd"), ("LP.LPI.OVRL.XQ", "lpi")]:
        d = cached_get(f"wb_{col}", WB.format(ind=ind))
        for r in d[1] or []:
            if r["value"] is not None and r["countryiso3code"]:
                out.append({"iso3": r["countryiso3code"], "year": int(r["date"]),
                            "indicator": col, "value": r["value"]})
    return pd.DataFrame(out)


def fetch_geo() -> pd.DataFrame:
    """Capital-city coordinates per country (World Bank), used to draw supply arcs on the map."""
    d = cached_get("wb_countries", "https://api.worldbank.org/v2/country?format=json&per_page=400")
    rows = [{"iso3": c["id"], "lat": float(c["latitude"]), "lon": float(c["longitude"])}
            for c in d[1] if c.get("latitude")]
    rows.append({"iso3": "S19", "lat": 25.03, "lon": 121.56})   # Comtrade code for Taiwan
    return pd.DataFrame(rows)


def fetch_chokepoints() -> pd.DataFrame:
    names = ",".join(f"'{n}'" for n in CHOKEPOINTS)
    rows, offset = [], 0
    while True:
        d = cached_get(f"portwatch_{offset}", PORTWATCH, {
            "where": f"portname IN ({names}) AND date >= DATE '2022-01-01'",
            "outFields": "date,portname,n_total,n_tanker,n_container,capacity",
            "orderByFields": "ObjectId", "resultOffset": offset,
            "resultRecordCount": 2000, "f": "json"}, pause=0.3)
        feats = [f["attributes"] for f in d.get("features", [])]
        rows.extend(feats)
        if not d.get("exceededTransferLimit") or not feats:
            break
        offset += len(feats)
    df = pd.DataFrame(rows)
    df["date"] = pd.to_datetime(df["date"])
    return df.rename(columns={"portname": "chokepoint"})


def main() -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    trade, partners = fetch_trade(), fetch_partners()
    wb, choke, geo = fetch_worldbank(), fetch_chokepoints(), fetch_geo()
    reporters = pd.DataFrame({"reporter_code": list(REPORTERS), "reporter": list(REPORTERS.values())})
    commodities = pd.DataFrame({"hs4": list(COMMODITIES), "commodity": list(COMMODITIES.values())})

    con = duckdb.connect(str(DB))
    for name, df in [("raw_trade", trade), ("dim_partner", partners), ("raw_worldbank", wb),
                     ("raw_chokepoint", choke), ("dim_reporter", reporters),
                     ("dim_commodity", commodities), ("dim_geo", geo)]:
        con.execute(f"CREATE OR REPLACE TABLE {name} AS SELECT * FROM df")
        print(f"{name:16s} {len(df):>7,} rows")
    con.close()


if __name__ == "__main__":
    main()
