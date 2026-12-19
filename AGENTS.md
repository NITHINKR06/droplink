# DropLink Repository Guidelines

## Mandatory Pre-Commit / Pre-PR Verification
Before committing or opening a pull request, run and verify all of the following:
1. **Backend tests**:
   ```bash
   backend/.venv/bin/python -m unittest -v backend/test_main.py
   ```
2. **Frontend tests**:
   ```bash
   cd frontend && CI=true npm test -- --watchAll=false
   ```
3. **Production static bundle sync** (when `frontend/` changes):
   ```bash
   ./build.sh
   ```
4. **End-to-end smoke suite** (when changing HTTP/WebSocket/storage behavior):
   ```bash
   ./scripts/run_acceptance_suite.sh
   ```

## Git & PR Hygiene
- Always check `gh pr view <num> --json state` and `git fetch origin` before pushing follow-up commits to an existing branch; never push to an already-merged PR branch.
- **One issue per PR (AI Agent Rule):** Every issue must have its own dedicated branch and pull request tagged/linked to that issue (e.g., `Closes #<num>` or `Fixes #<num>`). Do not bundle multiple issues into a single all-in-one PR.
