"""INT-ANALYTICS HTTP API (LLD FR-010 §5, LLD FR-014 §4 AN-005; auth-matrix AUTH-AN-001..005, SR-SERVICE-SCOPE; TS-AN-AUTH-01).

Caller: kavach-api only (svc_kavach_api), `Authorization: Bearer <ANALYTICS_SERVICE_TOKEN>` compared in constant time;
missing / wrong → 401 AUTHENTICATION_REQUIRED. `GET /health` is public. Paths (areaPath / districtPath / nodePath)
and scopePaths come from kavach-api's verified caller scope or its state-level worker (SR-SERVICE-SCOPE); analytics
logs the acting user and scope for audit context and refuses a body whose path is not inside its own scopePaths.
Errors use the ENV-API-CORE envelope {error, message, statusCode[, reason]}; unhandled → 500 INTERNAL_ERROR (detail
in the log only). This module never opens the truth database (TC-029).
"""
from __future__ import annotations

import hmac
import logging
import time
import uuid
from contextlib import asynccontextmanager
from datetime import date, timedelta
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, model_validator
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import anomaly, evaluation_runs, hotspots, recommend, risk, telemetry, trends
from .common.heads import TOP_HEADS
from .common.registry import NoApprovedModel
from .config import ConfigError, Settings, fatal, load_settings, setup_logging
from .db import connect

log = logging.getLogger("kavach_analytics.app")

NodePath = Annotated[str, StringConstraints(pattern=r"^ap(\.[a-z0-9_]+)*$", max_length=255)]
TopHead = Literal["BOD", "PRP", "CAW", "ECO", "RTA", "OTH"]
assert set(TOP_HEADS) == {"BOD", "PRP", "CAW", "ECO", "RTA", "OTH"}


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, reason: str | None = None):
        super().__init__(message)
        self.status, self.code, self.message, self.reason = status, code, message, reason


def _envelope(status: int, code: str, message: str, reason: str | None = None) -> JSONResponse:
    body = {"error": code, "message": message, "statusCode": status}
    if reason:
        body["reason"] = reason
    return JSONResponse(body, status_code=status)


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actingUserId: Annotated[str, StringConstraints(min_length=1, max_length=200)]
    scopePaths: Annotated[list[NodePath], Field(min_length=1, max_length=64)]


class HotspotParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    eps_m: Annotated[int, Field(ge=100, le=2000)] | None = None
    min_pts: Annotated[int, Field(ge=3, le=50)] | None = None
    k_div: Annotated[int, Field(ge=10, le=200)] | None = None
    bandwidth_m: Annotated[int, Field(ge=100, le=2000)] | None = None


class HotspotRequest(_Body):
    areaPath: NodePath
    windowFrom: AwareDatetime
    windowTo: AwareDatetime
    method: Literal["DBSCAN", "KMEANS", "KDE"]
    crimeHead: TopHead | None = None
    params: HotspotParams | None = None

    @model_validator(mode="after")
    def _window(self):
        if not self.windowFrom < self.windowTo:
            raise ValueError("windowFrom must be before windowTo")
        if self.windowTo - self.windowFrom > timedelta(days=365):
            raise ValueError("window must not exceed 365 days")
        return self


class TrendsRequest(_Body):
    districtPath: NodePath | None = None
    crimeHead: TopHead | None = None


class AnomaliesRequest(_Body):
    weekStart: date | None = None

    @model_validator(mode="after")
    def _monday(self):
        if self.weekStart is not None and self.weekStart.weekday() != 0:
            raise ValueError("weekStart must be a Monday")
        return self


class RiskRequest(_Body):
    nodePath: NodePath


class RecommendationRequest(_Body):
    """AN-005 (LLD FR-014 §4): district + IST shift; topN 1..50 (default 10)."""
    districtPath: NodePath
    shiftDate: date
    shift: Literal["MORNING", "EVENING", "NIGHT"]
    topN: Annotated[int, Field(ge=1, le=recommend.MAX_TOP_N)] = recommend.DEFAULT_TOP_N


class EvaluationStart(BaseModel):
    """AN-006 body (LLD FR-013 §5.4): kavach-api generates evalRunId (D-1)."""
    model_config = ConfigDict(extra="forbid")
    evalRunId: uuid.UUID
    modelVersionId: uuid.UUID
    evalSetId: uuid.UUID
    triggeredBy: Annotated[str, StringConstraints(min_length=1, max_length=200)]


def _within(path: str, scopes: list[str]) -> bool:
    return any(path == s or path.startswith(s + ".") for s in scopes)


def _check_scope(path: str | None, body: _Body) -> None:
    """The path (or, for a state-level call without a path, `ap`) must lie inside the body's scopePaths."""
    if not _within(path if path is not None else "ap", body.scopePaths):
        raise ApiError(400, "VALIDATION_ERROR", "path is outside the request's scopePaths")


def create_app(settings: Settings | None = None, start_scheduler: bool | None = None) -> FastAPI:
    state: dict = {"settings": settings}

    def get_settings() -> Settings:
        s = state.get("settings")
        if s is None:
            raise ApiError(500, "INTERNAL_ERROR", "service not configured")
        return s

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        setup_logging()
        if state.get("settings") is None:
            try:
                state["settings"] = load_settings().require("ANALYTICS_DATABASE_URL", "ANALYTICS_SERVICE_TOKEN")
            except ConfigError as e:
                fatal(e)
        sched = None
        run_sched = start_scheduler if start_scheduler is not None else settings is None
        if run_sched:
            from .scheduler import Scheduler

            sched = Scheduler(state["settings"])
            sched.start()
        try:
            yield
        finally:
            if sched is not None:
                await sched.stop()

    app = FastAPI(title="kavach-analytics", version="1", lifespan=lifespan, docs_url=None, redoc_url=None,
                  openapi_url=None)

    def _authenticated(request: Request) -> bool:
        s = state.get("settings")
        token = ((s.service_token if s else None) or "").encode()
        header = request.headers.get("authorization", "")
        presented = header[7:].encode() if header[:7].lower() == "bearer " else b""
        return bool(token) and bool(presented) and hmac.compare_digest(presented, token)

    @app.middleware("http")
    async def service_auth(request: Request, call_next):
        # every route except GET /health requires the service bearer — checked before body parsing or validation
        if request.url.path != "/health" and not _authenticated(request):
            return _envelope(401, "AUTHENTICATION_REQUIRED", "service authentication required")
        return await call_next(request)

    # ADR-006 D-P7-1: OpenTelemetry (FastAPIInstrumentor) and the X-Correlation-Id echo, outside service_auth
    telemetry.instrument(app)

    def require_service(request: Request) -> None:
        if not _authenticated(request):  # defence in depth (the middleware already refused)
            raise ApiError(401, "AUTHENTICATION_REQUIRED", "service authentication required")

    @app.exception_handler(ApiError)
    async def _api_error(_req: Request, e: ApiError):
        return _envelope(e.status, e.code, e.message, e.reason)

    @app.exception_handler(RequestValidationError)
    async def _validation(_req: Request, e: RequestValidationError):
        fields = sorted({".".join(str(p) for p in err.get("loc", ())[1:]) for err in e.errors()})
        return _envelope(400, "VALIDATION_ERROR", "invalid request: " + ", ".join(f for f in fields if f)[:300])

    @app.exception_handler(StarletteHTTPException)
    async def _http(_req: Request, e: StarletteHTTPException):
        if e.status_code in (404, 405):
            return _envelope(404, "NOT_FOUND", "not found")
        return _envelope(e.status_code, "INTERNAL_ERROR" if e.status_code >= 500 else "VALIDATION_ERROR", "request failed")

    @app.exception_handler(NoApprovedModel)
    async def _no_model(_req: Request, e: NoApprovedModel):
        log.warning("NO_APPROVED_MODEL", extra={"model_name": e.model_name})
        return _envelope(503, "ANALYTICS_UNAVAILABLE", "no approved model version", "NO_APPROVED_MODEL")

    @app.exception_handler(Exception)
    async def _unhandled(_req: Request, e: Exception):
        log.error("unhandled error", extra={"error_type": type(e).__name__})
        return _envelope(500, "INTERNAL_ERROR", "internal error")

    @app.get("/health")
    def health():
        return {"status": "ok"}

    def _audit_ctx(route: str, body: _Body, t0: float, **fields) -> None:
        # acting user + scope are logged for audit context only (never person references)
        log.info("analytics request", extra={"route": route, "acting_user": body.actingUserId,
                                             "scope_paths": body.scopePaths,
                                             "duration_ms": int((time.monotonic() - t0) * 1000), **fields})

    @app.post("/v1/hotspots/compute", dependencies=[Depends(require_service)])
    def compute_hotspots(body: HotspotRequest):
        t0 = time.monotonic()
        _check_scope(body.areaPath, body)
        s = get_settings()
        with connect(s) as conn:
            out = hotspots.run_compute(conn, body.areaPath, body.windowFrom, body.windowTo, body.method,
                                       body.crimeHead, body.params.model_dump() if body.params else None)
        _audit_ctx("AN-001", body, t0, model_version_id=out["modelVersionId"], rows_written=out["rows"])
        return {"modelVersionId": out["modelVersionId"], "resultIds": out["resultIds"], "computedAt": out["computedAt"]}

    @app.post("/v1/trends/compute", dependencies=[Depends(require_service)])
    def compute_trends(body: TrendsRequest):
        t0 = time.monotonic()
        _check_scope(body.districtPath, body)
        s = get_settings()
        with connect(s) as conn:
            out = trends.run_compute(conn, body.districtPath, body.crimeHead)
        _audit_ctx("AN-002", body, t0, model_version_id=out["modelVersionId"], series=out["series"])
        return {"modelVersionId": out["modelVersionId"], "series": out["series"], "computedAt": out["computedAt"]}

    @app.post("/v1/anomalies/compute", dependencies=[Depends(require_service)])
    def compute_anomalies(body: AnomaliesRequest):
        t0 = time.monotonic()
        _check_scope(None, body)  # state-level computation
        s = get_settings()
        with connect(s) as conn:
            out = anomaly.run_compute(conn, body.weekStart, s.artifact_dir)
        _audit_ctx("AN-003", body, t0, model_version_id=out["modelVersionId"], flagged=out["flagged"])
        return {"modelVersionId": out["modelVersionId"], "flagged": out["flagged"]}

    @app.post("/v1/risk/score", dependencies=[Depends(require_service)])
    def score_risk(body: RiskRequest):
        t0 = time.monotonic()
        _check_scope(body.nodePath, body)
        s = get_settings()
        with connect(s) as conn:
            out = risk.run_score(conn, body.nodePath, s.artifact_dir)
        _audit_ctx("AN-004", body, t0, model_version_id=out["modelVersionId"], rows_written=len(out["scores"]))
        return {"modelVersionId": out["modelVersionId"], "modelName": out["modelName"], "version": out["version"],
                "threshold": out["threshold"], "scores": out["scores"]}

    @app.post("/v1/recommendations/compute", dependencies=[Depends(require_service)])
    def compute_recommendations(body: RecommendationRequest):
        """AN-005 (LLD FR-014 §4): serving hotspot_kde only; allocations bounded by station strength."""
        t0 = time.monotonic()
        _check_scope(body.districtPath, body)
        s = get_settings()
        with connect(s) as conn:
            try:
                out = recommend.run_compute(conn, body.districtPath, body.shiftDate, body.shift, body.topN)
            except recommend.UnknownDistrict:
                raise ApiError(400, "VALIDATION_ERROR", "districtPath is not a district") from None
        _audit_ctx("AN-005", body, t0, model_version_id=out["modelVersionId"], areas=len(out["areas"]),
                   district_path=body.districtPath, shift=body.shift, shift_date=body.shiftDate.isoformat())
        return {"modelVersionId": out["modelVersionId"], "areas": out["areas"], "stations": out["stations"]}

    # ───────────── FR-013 evaluation (INT-ANALYTICS AN-006 / AN-007) ─────────────

    @app.post("/v1/evaluations", status_code=202, dependencies=[Depends(require_service)])
    def start_evaluation(body: EvaluationStart):
        s = get_settings()
        with connect(s) as conn:
            try:
                evaluation_runs.start(conn, str(body.evalRunId), str(body.modelVersionId), str(body.evalSetId),
                                      body.triggeredBy)
            except evaluation_runs.StartError as e:
                raise ApiError(e.status, e.code, e.message) from None
        evaluation_runs.submit(str(body.evalRunId))
        return {"evalRunId": str(body.evalRunId)}

    @app.get("/v1/evaluations/{eval_run_id}", dependencies=[Depends(require_service)])
    def get_evaluation(eval_run_id: uuid.UUID):
        s = get_settings()
        with connect(s, autocommit=True) as conn:
            out = evaluation_runs.read(conn, str(eval_run_id))
        if out is None:
            raise ApiError(404, "NOT_FOUND", "evaluation run not found")
        return out

    return app


app = create_app()
