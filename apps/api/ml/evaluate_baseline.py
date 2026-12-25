#!/usr/bin/env python3
"""
Compare a historically trained logistic win-probability model against the
resource-logistic-v2 heuristic baseline on a CHRONOLOGICAL held-out split.

Requires the same CSV schema as train_win_probability.py, additionally with
`balls_remaining`, `total_balls` (or derived), `target`, `current_run_rate`,
`required_run_rate`, `recent12_run_rate`, `partnership_runs`, `won`.

Usage:
  python evaluate_baseline.py --csv historical_t20_states.csv --out evaluation.json
"""
import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.metrics import log_loss, brier_score_loss, accuracy_score

FEATURES = [
    "innings", "runs", "wickets", "legal_balls", "balls_remaining",
    "target", "current_run_rate", "required_run_rate", "recent12_run_rate",
    "recent12_wickets", "partnership_runs", "pressure_index",
]


def sigmoid(x):
    return 1 / (1 + np.exp(-np.clip(x, -50, 50)))


def baseline_probs(df):
    """Python mirror of src/intelligence.ts resource-logistic-v2 (innings 2)."""
    out = []
    for r in df.itertuples():
        if r.wickets == 0 and getattr(r, "target", 0) is not None and r.runs >= r.target:
            out.append(0.999); continue
        if (10 - r.wickets) == 0 or r.balls_remaining == 0:
            out.append(0.001); continue
        wickets_left = 10 - r.wickets
        achievable = 8.5 * (wickets_left / 10) ** 0.6
        form_adj = float(np.clip((r.recent12_run_rate - r.current_run_rate) * 0.12, -1.2, 1.2))
        partner_adj = float(np.clip(r.partnership_runs / 40, 0, 0.8))
        late = 1.3 if r.balls_remaining <= 12 else 1.0
        z = (achievable + form_adj + partner_adj - r.required_run_rate * late) / 2.4
        out.append(float(sigmoid(z)))
    return np.array(out)


def calibration(y, p, bins=10):
    edges = np.linspace(0, 1, bins + 1)
    res = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi)
        res.append({
            "range": [round(float(lo), 2), round(float(hi), 2)],
            "count": int(m.sum()),
            "mean_predicted": round(float(p[m].mean()), 3) if m.any() else None,
            "observed": round(float(np.asarray(y)[m].mean()), 3) if m.any() else None,
        })
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True)
    ap.add_argument("--out", default="evaluation.json")
    args = ap.parse_args()

    df = pd.read_csv(args.csv)
    missing = [c for c in FEATURES + ["won", "match_id"] if c not in df.columns]
    if missing:
        raise SystemExit(f"Missing required columns: {missing}")
    df = df.sort_values("match_id", kind="stable")
    ids = list(dict.fromkeys(df["match_id"].tolist()))
    test_ids = set(ids[int(len(ids) * 0.8):])
    train, test = df[~df["match_id"].isin(test_ids)], df[df["match_id"].isin(test_ids)]
    if len(train) < 50 or len(test) < 10:
        raise SystemExit("Need at least 50 train rows and 10 held-out test rows")

    scaler = StandardScaler().fit(train[FEATURES].fillna(0))
    clf = LogisticRegression(max_iter=1000).fit(scaler.transform(train[FEATURES].fillna(0)), train["won"].astype(int))
    ml_p = clf.predict_proba(scaler.transform(test[FEATURES].fillna(0)))[:, 1]
    base_p = np.clip(baseline_probs(test), 0.001, 0.999)
    y = test["won"].astype(int).to_numpy()

    def metrics(p):
        return {
            "brier_score": round(float(brier_score_loss(y, p)), 4),
            "log_loss": round(float(log_loss(y, p)), 4),
            "accuracy": round(float(accuracy_score(y, (p >= 0.5).astype(int))), 4),
        }

    result = {
        "split": "chronological by match_id (last 20% held out)",
        "rows_train": len(train), "rows_test": len(test),
        "heuristic_baseline": metrics(base_p),
        "trained_logistic": metrics(ml_p),
        "trained_better_brier": brier_score_loss(y, ml_p) < brier_score_loss(y, base_p),
        "calibration_trained": calibration(y, ml_p),
        "calibration_baseline": calibration(y, base_p),
    }
    print(json.dumps(result, indent=2))
    Path(args.out).write_text(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
