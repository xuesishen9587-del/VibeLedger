from datetime import date, datetime
from typing import Any, Literal, Optional
from uuid import UUID
from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ConfigDict, field_validator
from app.api.deps import get_db_connection, require_device_auth, require_browser_auth
from app.repositories import expense_learning
from app.api.routes.transactions import get_fx_provider
from app.domain.capture_images import MAX_ENCODED
from app.services import expense_capture, capture_receipts
from app.services.gemini_service import GeminiService

router = APIRouter(prefix="/api/v1/expenses", tags=["Expense capture"])


class LearningSummary(BaseModel):
    since: date
    corrected: int
    account: int
    category: int


@router.get("/learning", response_model=LearningSummary)
def learning_summary(response: Response, actor=Depends(require_browser_auth), conn=Depends(get_db_connection)):
    response.headers["Cache-Control"] = "private, no-store"
    examples = expense_learning.corrections(conn, actor.household_id)
    return LearningSummary(since=expense_learning.SINCE, corrected=len(examples),
                           account=sum(bool(row["account_id"]) for row in examples),
                           category=sum(bool(row["category_id"]) for row in examples))

def get_capture_model():
    return GeminiService()

class ImagePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mime_type: str = "image/jpeg"
    base64: str = Field(min_length=1, max_length=MAX_ENCODED)

class CreateExpenseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotency_key: str = Field(min_length=8, max_length=200)
    captured_at: datetime
    client_version: Optional[str] = Field(None, max_length=120)
    image: ImagePayload
    note: Optional[str] = Field(None, max_length=2000)

    @field_validator("captured_at")
    @classmethod
    def timezone_required(cls, value):
        if value.tzinfo is None:
            raise ValueError("Capture timestamp requires a timezone.")
        return value


class ExpenseCaptureResponse(BaseModel):
    """Additive presentation contract; facts remain in draft and durable results."""
    model_config = ConfigDict(extra="allow")
    status: Literal["processing", "needs_confirmation", "committed", "rejected", "failed"]
    request_id: UUID
    display_summary: str
    confirmation_ready: bool = Field(description="Whether the current draft passes confirm saving checks; not an AI confidence score. Confirm still checks current versions and data.")
    next_action: Literal["confirm", "supplement", "review_in_web", "recover", "done"]
    supplement_prompt: str
    row_version: Optional[int] = None
    draft: Optional[dict[str, Any]] = None
    warnings: list[dict[str, Any]] = Field(default_factory=list)

def capture_response(result):
    payload, status = result
    return JSONResponse(payload, status_code=status, headers={"Retry-After": "2"} if status == 202 else None)

@router.post("", responses={200: {"model": ExpenseCaptureResponse}, 202: {"model": ExpenseCaptureResponse}})
def create_expense(payload: CreateExpenseRequest, actor=Depends(require_device_auth),
                   conn=Depends(get_db_connection), model=Depends(get_capture_model), provider=Depends(get_fx_provider)):
    factory = capture_receipts.connection_factory(conn)
    return capture_response(expense_capture.process(factory, actor, payload.model_dump(), model, provider))


@router.post("/preview", responses={200: {"model": ExpenseCaptureResponse}, 202: {"model": ExpenseCaptureResponse}})
def preview_expense(payload: CreateExpenseRequest, actor=Depends(require_browser_auth),
                    conn=Depends(get_db_connection), model=Depends(get_capture_model)):
    """Recognize one screenshot for browser review. Only a separate confirmation may post it."""
    factory = capture_receipts.connection_factory(conn)
    data = {**payload.model_dump(), "client_version": "web-batch-v1"}
    result, status = expense_capture.process(factory, actor, data, model, review_only=True)
    return JSONResponse(result, status_code=status, headers={"Cache-Control": "private, no-store",
                        **({"Retry-After": "2"} if status == 202 else {})})
