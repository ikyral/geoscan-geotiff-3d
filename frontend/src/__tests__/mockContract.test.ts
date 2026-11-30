import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import type { LayerDetail } from "../types/api";

// Read at run time: the Docker build context is frontend/ only, a static import would break it.
const contract = JSON.parse(
  // npm test runs in frontend/; jsdom gives import.meta.url an http scheme, so no URL here.
  readFileSync(path.resolve(process.cwd(), "../contracts/examples/layers.json"), "utf8"),
) as LayerDetail[];

/** `crs_wkt` in the contract example is a shortened placeholder (`...`), not real WKT. */
function comparable(layer: LayerDetail) {
  return { ...layer, crs_wkt: null };
}

describe("mock data", () => {
  it("matches contracts/examples/layers.json, so demo mode shows what the API returns", () => {
    expect(MOCK_LAYERS.map(comparable)).toEqual(contract.map(comparable));
  });
});
