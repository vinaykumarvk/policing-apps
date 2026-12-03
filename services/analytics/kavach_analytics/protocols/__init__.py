"""Evaluation protocols (LLD FR-010 §7) — executed by the FR-013 harness (evaluate.py, P17) and, on the train
profile only, by train.py for parameter selection / validation reports. Every protocol is time-ordered
(splits.assert_time_ordered) and returns a ProtocolResult."""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class MetricRow:
    metric: str
    value: float
    baseline_value: float
    threshold: float | None
    series_key: str = "ALL"
    passed: bool | None = None


@dataclass
class FairnessRow:
    group_dimension: str
    group_value: str
    metric: str
    value: float
    support: int


@dataclass
class ProtocolResult:
    metrics: list[MetricRow]
    fairness: list[FairnessRow] = field(default_factory=list)
    failure_modes: list[str] = field(default_factory=list)
    method: str = ""
    passed: bool | None = None

    def metric(self, name: str, series_key: str = "ALL") -> MetricRow:
        for m in self.metrics:
            if m.metric == name and m.series_key == series_key:
                return m
        raise KeyError(f"{name}/{series_key}")

    def as_dict(self) -> dict:
        return {
            "passed": self.passed,
            "metrics": [m.__dict__ for m in self.metrics],
            "fairness": [f.__dict__ for f in self.fairness],
            "failure_modes": list(self.failure_modes),
        }
