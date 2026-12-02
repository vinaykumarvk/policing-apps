/** TC-020..TC-022 (LLD FR-001 FX-19): API geometry -> stored fence record. */
import { describe, it, expect } from "vitest";
import { toFenceRecord } from "../services/geofence";

describe("toFenceRecord", () => {
  it("TC-020 maps a Point with radius to a CIRCLE fence", () => {
    expect(toFenceRecord({ type: "Point", coordinates: [78.4867, 17.385] }, 500)).toEqual({
      fenceType: "CIRCLE",
      coordinates: { center: { lng: 78.4867, lat: 17.385 }, radius_m: 500 },
    });
  });

  it("TC-021 returns an error for invalid geometry", () => {
    expect(toFenceRecord({ type: "Point", coordinates: [78.4867, 17.385] })).toHaveProperty("error");
    expect(toFenceRecord({ type: "Polygon", coordinates: [78, 17, 78.1, 17, 78.1] })).toHaveProperty("error");
    expect(toFenceRecord({ type: "Point", coordinates: [78, 17, 1] }, 100)).toHaveProperty("error");
  });

  it("TC-022 maps a Polygon to [{lng, lat}] points", () => {
    expect(toFenceRecord({ type: "Polygon", coordinates: [78, 17, 78.1, 17, 78.1, 17.1] })).toEqual({
      fenceType: "POLYGON",
      coordinates: [{ lng: 78, lat: 17 }, { lng: 78.1, lat: 17 }, { lng: 78.1, lat: 17.1 }],
    });
  });
});
