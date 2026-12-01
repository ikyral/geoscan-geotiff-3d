import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");

describe("frontend Docker image", () => {
  it("copies public/ into the build, so the logo and the favicon are served", () => {
    const html = readFileSync(resolve(root, "index.html"), "utf8");
    const assets = [...html.matchAll(/(?:src|href)="\/(brand\/[^"]+)"/g)].map((m) => m[1]);
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) expect(existsSync(resolve(root, "public", asset))).toBe(true);

    // Vite copies public/ into dist only when it is next to index.html in the build stage.
    const dockerfile = readFileSync(resolve(root, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^COPY\s+public\s+\.\/public\s*$/m);
  });
});
