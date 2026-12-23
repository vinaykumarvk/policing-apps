"""ADR-006 D-P7-1 (p7-contract section 1): OpenTelemetry for kavach-analytics under the same env contract as the Node
APIs.

- OTEL_EXPORTER_OTLP_ENDPOINT: OTLP/HTTP base URL (/v1/traces is appended). Unset or empty: no exporter, nothing is
  sent and no connection is attempted; spans still exist so trace context is continued and logs carry trace ids.
- OTEL_SERVICE_NAME: resource service.name (default kavach-analytics, the deployable name).
- OTEL_TRACES_SAMPLER / _ARG: SDK default parentbased_always_on.

FastAPIInstrumentor records a SERVER span per request that continues a valid inbound W3C traceparent. The correlation
middleware takes request.id from a valid X-Request-Id, else a valid X-Correlation-Id (^[A-Za-z0-9-]{8,64}$), else a
fresh UUID, sets it as the span attribute correlation_id and echoes X-Request-Id and X-Correlation-Id on every reply.
"""

from __future__ import annotations

import os
import re
import uuid

from fastapi import FastAPI, Request
from opentelemetry import trace
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.environment_variables import OTEL_EXPORTER_OTLP_ENDPOINT
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter

REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{8,64}$")
DEFAULT_SERVICE_NAME = "kavach-analytics"

_provider: TracerProvider | None = None


def otlp_traces_url(endpoint: str | None) -> str | None:
    base = (endpoint or "").strip().rstrip("/")
    return f"{base}/v1/traces" if base else None


def tracer_provider(exporter: SpanExporter | None = None) -> TracerProvider:
    """The process tracer provider (created once). `exporter` replaces the OTLP exporter (tests)."""
    global _provider
    if _provider is not None:
        return _provider
    # The OTEL_* variables are the SDK's standard ones (not kavach env-contract entries): Resource.create reads
    # OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES itself; without them service.name falls back to the deployable name.
    resource = Resource.create()
    if str(resource.attributes.get("service.name", "")).startswith("unknown_service"):
        resource = resource.merge(Resource({"service.name": DEFAULT_SERVICE_NAME}))
    provider = TracerProvider(resource=resource)
    url = otlp_traces_url(os.environ.get(OTEL_EXPORTER_OTLP_ENDPOINT))
    if exporter is None and url:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        exporter = OTLPSpanExporter(endpoint=url)
    if exporter is not None:
        provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    _provider = provider
    return provider


def request_id_of(request: Request) -> str:
    for header in ("x-request-id", "x-correlation-id"):
        value = request.headers.get(header)
        if value and REQUEST_ID_PATTERN.match(value):
            return value
    return str(uuid.uuid4())


def instrument(app: FastAPI) -> None:
    """Register the correlation middleware (outermost of the app's own middleware, so 401s carry the echo too) and the
    FastAPI instrumentation. Call after the app's other middleware are added."""

    @app.middleware("http")
    async def correlation(request: Request, call_next):
        rid = request_id_of(request)
        request.state.request_id = rid
        trace.get_current_span().set_attribute("correlation_id", rid)
        response = await call_next(request)
        response.headers["X-Request-Id"] = rid
        response.headers["X-Correlation-Id"] = rid
        return response

    FastAPIInstrumentor.instrument_app(app, tracer_provider=tracer_provider())
