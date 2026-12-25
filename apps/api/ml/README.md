# Win probability ML pipeline

Krikbuzz Live ships with a transparent heuristic (`resource-logistic-v2`) so the demo works with **no fabricated historical dataset**. When you supply a real historical CSV, this pipeline trains and calibrates a logistic model on chronological match splits and exports `model.json` for live inference.

## Train on real historical data

```bash
pip install pandas scikit-learn numpy
python train_win_probability.py --csv historical_t20_states.csv --out model.json
cp model.json apps/api/ml/model.json
```

Required CSV columns (one row per delivery state):

`match_id, innings, runs, wickets, legal_balls, balls_remaining, target, current_run_rate, required_run_rate, recent12_run_rate, recent12_wickets, partnership_runs, pressure_index, won`

`won` is `1` if the batting team won that match, else `0`. Rows are split chronologically by `match_id` order (last 20% held out) to prevent data leakage.

The script reports **log loss, Brier score, accuracy and calibration bins** on the unseen matches. `src/intelligence.ts` loads `ml/model.json` on startup and blends trained inference (60%) with the resource model (40%), reporting `trained-logistic-v1+blend` in `/api/config` and `/api/matches/:id/win-probability`.

To go further with gradient boosting, train XGBoost/LightGBM in Python on the same features, evaluate with the same chronological split and calibration curve, and serve it via a small FastAPI inference service called by `src/intelligence.ts`. Keep the heuristic as fallback when the model service is unavailable.
