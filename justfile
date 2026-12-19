set shell := ["bash", "-euo", "pipefail", "-c"]

# Start backend dev server
dev-backend:
  cd backend && .venv/bin/uvicorn main:app --host 0.0.0.0 --port 8000 --reload

# Start frontend dev server
dev-frontend:
  cd frontend && npm start

# Run backend + frontend test suites
test:
  backend/.venv/bin/python -m unittest -v backend/test_main.py
  cd frontend && CI=true npm test -- --watchAll=false

# Build frontend into backend/static/
build:
  ./build.sh

# Run full end-to-end acceptance suite
smoke:
  ./scripts/run_acceptance_suite.sh

# Run Locust load benchmark against running server
bench:
  ./scripts/run_benchmarks.sh
