"""Tests for the analytics logic and the API.  Run:  pytest -q"""
import sys
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT))

import analytics as a  # noqa: E402
from src.api import app  # noqa: E402

client = TestClient(app)


def toy_market():
    return pd.DataFrame({"supplier": ["A", "B", "C"], "value_usd": [60.0, 30.0, 10.0]})


# ---------- pure logic ----------
def test_hhi_known_values():
    assert a.hhi(pd.Series([100.0])) == pytest.approx(10_000)        # monopoly
    assert a.hhi(pd.Series([1.0] * 4)) == pytest.approx(2_500)        # four equal suppliers
    assert a.hhi(pd.Series([60.0, 30.0, 10.0])) == pytest.approx(4_600)


def test_shock_exposure_math():
    s = a.simulate_shock(toy_market(), "A", 0.5)
    assert s.lost_value == pytest.approx(30)
    assert s.lost_share == pytest.approx(0.30)
    assert s.hhi_before == pytest.approx(4_600)
    # B must cover its own 30 plus the 30 lost from A -> 2x
    assert s.replacement_needed_from_top_alt == pytest.approx(2.0)


def test_shock_redistribution_keeps_total():
    # A loses 30; B and C gain 22.5 and 7.5 -> shares 30/52.5/17.5
    s = a.simulate_shock(toy_market(), "A", 0.5)
    assert s.hhi_after_replaced == pytest.approx(30**2 + 52.5**2 + 17.5**2)


def test_zero_cut_changes_nothing():
    s = a.simulate_shock(toy_market(), "B", 0)
    assert s.lost_value == 0 and s.hhi_after_replaced == pytest.approx(s.hhi_before)


def test_shock_rejects_bad_input():
    with pytest.raises(ValueError):
        a.simulate_shock(toy_market(), "A", 1.5)
    with pytest.raises(KeyError):
        a.simulate_shock(toy_market(), "Z", 0.5)


# ---------- against the real database ----------
@pytest.fixture(scope="module")
def con():
    return a.connect()


def test_all_quality_checks_pass(con):
    q = a.quality_checks(con)
    assert len(q) >= 6
    assert (q.failing_rows == 0).all(), q[q.failing_rows > 0]


def test_supplier_shares_sum_to_one(con):
    sup = a.suppliers(con, "India", "8507", 2023)
    assert sup.share.sum() == pytest.approx(1, abs=1e-3)


def test_alternatives_exclude_importer_and_big_suppliers(con):
    alt = a.alternative_suppliers(con, "India", "8507", 2023)
    assert "IND" not in set(alt.iso3)
    assert (alt.current_share_here < 0.05).all()


# ---------- API ----------
def test_overview_endpoint():
    r = client.get("/api/overview", params={"reporter": "Japan", "hs4": "2709", "year": 2023})
    assert r.status_code == 200
    body = r.json()
    assert body["kpis"]["n_suppliers"] == len(body["suppliers"])
    assert body["importer"]["name"] == "Japan"


def test_simulate_endpoint_and_validation():
    ok = client.get("/api/simulate", params={"reporter": "India", "hs4": "8507", "year": 2023,
                                             "supplier": "China", "cut": 0.25})
    assert ok.status_code == 200 and 0 < ok.json()["lost_share"] < 0.25
    assert client.get("/api/simulate", params={"reporter": "India", "hs4": "8507", "year": 2023,
                                               "supplier": "China", "cut": 2}).status_code == 422
    assert client.get("/api/overview", params={"reporter": "Mars", "hs4": "8507",
                                               "year": 2023}).status_code == 404


def test_chokepoints_endpoint():
    body = client.get("/api/chokepoints").json()
    assert len(body["status"]) == 6
    assert all(-90 <= c["lat"] <= 90 for c in body["status"])
