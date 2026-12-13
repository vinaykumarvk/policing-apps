"""ADR-006 D-P7-1 (p7-contract section 1): kavach-analytics OpenTelemetry. FastAPIInstrumentor records a SERVER span per
request that continues a valid inbound W3C traceparent and carries correlation_id = request.id; X-Request-Id and
X-Correlation-Id are echoed (401s included); no OTEL_EXPORTER_OTLP_ENDPOINT means no exporter."""
from __future__ import annotations

import json
import logging

import pytest
from fastapi.testclient import TestClient
from opentelemetry import trace
from opentelemetry.trace import SpanKind
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from kavach_analytics import app as app_module
from kavach_analytics import telemetry
from kavach_analytics.config import JsonFormatter, Settings

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
PARENT_ID = "00f067aa0ba902b7"
CORR = "kitcorr-0123456789abcdef01234567"

exporter = InMemorySpanExporter()
telemetry.tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))


@pytest.fixture()
def client():
    exporter.clear()
    s = Settings(database_url=None, truth_database_url=None, service_token="t" * 40, artifact_dir="/x", port=8000,
                 node_env="test")
    return TestClient(app_module.create_app(s, start_scheduler=False))


def _server_spans():
    return [s for s in exporter.get_finished_spans() if s.kind == SpanKind.SERVER]


def test_otlp_traces_url():
    assert telemetry.otlp_traces_url("http://collector:4318") == "http://collector:4318/v1/traces"
    assert telemetry.otlp_traces_url("http://collector:4318/") == "http://collector:4318/v1/traces"
    assert telemetry.otlp_traces_url(None) is None
    assert telemetry.otlp_traces_url("  ") is None


def test_inbound_traceparent_continued_and_correlation_id_on_the_span(client):
    r = client.get("/health", headers={"traceparent": f"00-{TRACE_ID}-{PARENT_ID}-01", "X-Correlation-Id": CORR})
    assert r.status_code == 200
    assert r.headers["x-correlation-id"] == CORR
    assert r.headers["x-request-id"] == CORR
    spans = [s for s in _server_spans() if format(s.context.trace_id, "032x") == TRACE_ID]
    assert spans, [s.name for s in exporter.get_finished_spans()]
    assert format(spans[0].parent.span_id, "016x") == PARENT_ID
    assert spans[0].attributes.get("correlation_id") == CORR


def test_x_request_id_wins_and_invalid_ids_are_replaced(client):
    r = client.get("/health", headers={"X-Request-Id": "edge-request-0001", "X-Correlation-Id": CORR})
    assert r.headers["x-correlation-id"] == "edge-request-0001"
    r = client.get("/health", headers={"X-Correlation-Id": "<script>"})
    rid = r.headers["x-correlation-id"]
    assert rid != "<script>" and telemetry.REQUEST_ID_PATTERN.match(rid)
    assert r.headers["x-request-id"] == rid


def test_401_and_404_echo_x_correlation_id(client):
    r = client.post("/v1/trends/compute", json={}, headers={"X-Correlation-Id": CORR})
    assert r.status_code == 401
    assert r.headers["x-correlation-id"] == CORR
    r = client.get("/nope", headers={"X-Correlation-Id": CORR, "authorization": "Bearer " + "t" * 40})
    assert r.status_code == 404
    assert r.headers["x-correlation-id"] == CORR


def test_log_lines_carry_trace_and_span_ids():
    tracer = trace.get_tracer("analytics-test")
    with tracer.start_as_current_span("work") as span:
        rec = logging.LogRecord("kavach_analytics", logging.INFO, __file__, 1, "msg", None, None)
        line = json.loads(JsonFormatter().format(rec))
        ctx = span.get_span_context()
    assert line["trace_id"] == format(ctx.trace_id, "032x")
    assert line["span_id"] == format(ctx.span_id, "016x")
    outside = json.loads(JsonFormatter().format(logging.LogRecord("kavach_analytics", logging.INFO, __file__, 1, "m", None, None)))
    assert "trace_id" not in outside


def test_no_endpoint_means_no_exporter(monkeypatch):
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    assert telemetry.otlp_traces_url(None) is None
    # the process provider was built without an endpoint in this test run: only the test's in-memory processor is attached
    processors = telemetry.tracer_provider()._active_span_processor._span_processors
    assert [type(p).__name__ for p in processors] == ["SimpleSpanProcessor"]
