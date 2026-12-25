#!/usr/bin/env python3
"""
Train and calibrate a genuine win-probability model on HISTORICAL T20/ODI ball
or innings-state CSV data. No synthetic or fabricated data is generated here.

Expected CSV columns (one row per ball/match state):
  match_id, innings, runs, wickets, legal_balls, balls_remaining,
  target, current_run_rate, required_run_rate, recent12_run_rate,
  recent12_wickets, partnership_runs, pressure_index, won  (1 if batting team won)

Usage:
  pip install pandas scikit-learn numpy
  python train_win_probability.py --csv historical.csv --out model.json

Chronological split: last 20% of match_ids (by first appearance order) is the
held-out test set, preventing leakage from the same match across splits.
Produces: log loss, Brier score, accuracy, calibration bins, and model.json
containing standardized logistic coefficients loadable by src/intelligence.ts.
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


def calibration_bins(y_true, probs, bins=10):
    bins = np.linspace(0, 1, bins + 1)
    out = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        mask = (probs >= lo) & (probs < hi)
        out.append({
            "range": [round(float(lo), 2), round(float(hi), 2)],
            "count": int(mask.sum()),
            "mean_predicted": round(float(probs[mask].mean()), 3) if mask.any() else None,
            "observed_win_rate": round(float(np.asarray(y_true)[mask].mean()), 3) if mask.any() else None,
        })
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True, help="Historical match-state CSV (see docstring)")
    ap.add_argument("--out", default="model.json", help="Output model JSON")
    args = ap.parse_args()

    df = pd.read_csv(args.csv)
    missing = [c for c in FEATURES + ["won", "match_id"] if c not in df.columns]
    if missing:
        raise SystemExit(f"Missing required columns: {missing}")

    df = df.sort_values("match_id", kind="stable")
    match_order = list(dict.fromkeys(df["match_id"].tolist()))
    test_ids = set(match_order[int(len(match_order) * 0.8):])
    train = df[~df["match_id"].isin(test_ids)]
    test = df[df["match_id"].isin(test_ids)]

    if len(train) < 50 or len(test) < 10:
        raise SystemExit("Need at least 50 training rows and 10 held-out test rows")

    X_train = train[FEATURES].fillna(0).to_numpy(dtype=float)
    y_train = train["won"].astype(int).to_numpy()
    X_test = test[FEATURES].fillna(0).to_numpy(dtype=float)
    y_test = test["won"].astype(int).to_numpy()

    scaler = StandardScaler().fit(X_train)
    clf = LogisticRegression(max_iter=1000, C=1.0).fit(scaler.transform(X_train), y_train)
    probs = clf.predict_proba(scaler.transform(X_test))[:, 1]

    metrics = {
        "rows_train": int(len(train)),
        "rows_test": int(len(test)),
        "log_loss": round(float(log_loss(y_test, probs)), 4),
        "brier_score": round(float(brier_score_loss(y_test, probs)), 4),
        "accuracy": round(float(accuracy_score(y_test, (probs >= 0.5).astype(int))), 4),
        "calibration": calibration_bins(y_test, probs),
    }
    print(json.dumps(metrics, indent=2))

    # Export standardized coefficients so the Node service can run inference
    # directly without a Python runtime on the live path.
    weights = {name: round(float(w / scaler.scale_[i]), 6) for i, (name, w) in enumerate(zip(FEATURES, clf.coef_[0]))}
    intercept = round(float(clf.intercept_[0] - sum(clf.coef_[0][i] * scaler.mean_[i] / scaler.scale_[i] for i in range(len(FEATURES)))), 6)
    model = {
        "name": "trained-logistic-v1",
        "trained_on": "historical CSV (chronological split)",
        "features": FEATURES,
        "intercept": intercept,
        "weights": weights,
        "evaluation": metrics,
    }
    out = Path(args.out)
    out.write_text(json.dumps(model, indent=2))
    print(f"Wrote {out} — copy to apps/api/ml/model.json to activate trained inference")


if __name__ == "__main__":
    main()
