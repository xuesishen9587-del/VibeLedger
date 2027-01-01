"""Only signed-in household members using the web client can view model status."""
from fastapi import APIRouter, Depends, Response

from app.api.deps import get_db_connection, require_browser_auth
from app.services.gemini_monitor import ModelReport, current_report

router = APIRouter(tags=["Model status"])


@router.get("/api/v1/gemini/status", response_model=ModelReport)
def model_status(response: Response, actor=Depends(require_browser_auth), conn=Depends(get_db_connection)):
    # Authentication is complete. Do not hold a connection during metadata calls.
    conn.close()
    response.headers["Cache-Control"] = "private, no-store"
    return current_report()
